import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LedgerStore } from './db.js';
import type { DeckLiveState, LocalMediaAction, MediaItem, MediaRequest, MediaResponse, ProjectInfo, TicketRecord } from './types.js';
import { decodeFileUriToPath, getTranscriptPath } from './paths.js';
import { parseTranscriptLine } from './transcript.js';
import { recordIoMetric } from './io-metrics.js';
import { reportAttachments } from './media-links.js';
import { assertMacLocalPath, macMediaAction, mediaToolPath, type MacExec } from './mac-media.js';

const run = promisify(execFile);
const formats = new Map([
  ['.png', 'image/png'], ['.jpeg', 'image/jpeg'], ['.jpg', 'image/jpeg'],
  ['.webp', 'image/webp'], ['.gif', 'image/gif'], ['.mp4', 'video/mp4'],
  ['.mov', 'video/quicktime'], ['.webm', 'video/webm'],
]);
export interface ArtifactInput {
  path: string;
  title?: string;
  version?: number;
  type?: 'image' | 'video';
  requiresReview?: boolean;
}

function matches(header: Buffer, mime: string) {
  switch (mime) {
    case 'image/png': return header.subarray(0, 8).toString('hex') === '89504e470d0a1a0a';
    case 'image/jpeg': return header.subarray(0, 3).toString('hex') === 'ffd8ff';
    case 'image/webp': return header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP';
    case 'image/gif': return /^GIF8[79]a/.test(header.toString('ascii', 0, 6));
    case 'video/webm': return header.subarray(0, 4).toString('hex') === '1a45dfa3';
    default: return header.toString('ascii', 4, 8) === 'ftyp';
  }
}

export interface LocalMediaActionDeps {
  readonly execMac?: MacExec;
  readonly spawnImpl?: typeof spawn;
  readonly execPowershell?: (script: string, env: Record<string, string>) => Promise<void>;
  readonly renderWebpToPng?: (srcFile: string, destPng: string) => Promise<void>;
}

const LOCAL_ACTION_NOTICE: Readonly<Record<LocalMediaAction, string>> = {
  open: '已请求系统打开文件',
  reveal: '已在资源管理器中定位文件',
  copy_path: '已复制路径',
  copy_file: '已复制文件',
  copy_image: '已复制图片',
};

function validateLocalMediaPath(file: string): { normalized: string; mime: string } {
  let normalized = file;
  if (process.platform !== 'darwin') {
    normalized = path.win32.normalize(file);
    if (process.platform !== 'win32' || !/^[A-Za-z]:\\/.test(normalized) ||
        /[:\x00-\x1f<>"|?*]/.test(normalized.slice(2))) {
      throw new Error('仅支持本机媒体文件');
    }
  }
  assertLocalPath(normalized);
  const mime = formats.get(path.extname(normalized).toLowerCase());
  if (!mime) throw new Error('仅支持 PNG、JPEG、WebP、GIF、MP4、MOV 或 WebM');
  return { normalized, mime };
}

export function inspectExistingLocalMedia(file: string): { real: string; mime: string } {
  const { mime } = validateLocalMediaPath(file);
  try {
    const real = fs.realpathSync.native(file);
    assertLocalPath(real);
    if (formats.get(path.extname(real).toLowerCase()) !== mime || !fs.statSync(real).isFile()) {
      throw new Error('仅支持实际类型匹配的本机媒体文件');
    }
    const fd = fs.openSync(real, 'r');
    try {
      const header = Buffer.alloc(16);
      fs.readSync(fd, header, 0, header.length, 0);
      if (!matches(header, mime)) throw new Error('媒体文件头与扩展名不符');
    } finally { fs.closeSync(fd); }
    return { real, mime };
  } catch (error) {
    return mapPreviewReadError(error);
  }
}

async function defaultExecPowershell(script: string, extraEnv: Record<string, string>): Promise<void> {
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  try {
    await run(shell, ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
      windowsHide: true,
      timeout: 8000,
      env: { ...process.env, ...extraEnv },
    });
  } catch {
    throw new Error('无法写入剪贴板，请改用「在资源管理器中定位」或「用系统打开」');
  }
}

async function defaultRenderWebpToPng(srcFile: string, destPng: string): Promise<void> {
  try {
    await run(mediaToolPath('ffmpeg'), [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
      '-f', 'image2', '-pattern_type', 'none', '-i', srcFile,
      '-frames:v', '1', '-f', 'image2', '-vcodec', 'png', '-y', destPng,
    ], { timeout: 10000, windowsHide: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error('未找到 FFmpeg，无法转换 WebP 画面，请使用复制文件');
    }
    throw new Error('无法解码 WebP 图片，请改用复制文件');
  }
}

// 两个平台复用路径、扩展名和文件头校验。系统命令只接收独立参数或环境变量。
export async function performLocalMediaAction(
  file: string,
  op: LocalMediaAction,
  deps: LocalMediaActionDeps = {},
): Promise<string> {
  if (op === 'copy_path') {
    const { normalized } = validateLocalMediaPath(file);
    if (fs.existsSync(normalized)) assertLocalPath(fs.realpathSync.native(normalized));
    if (process.platform === 'darwin') {
      await macMediaAction(normalized, op, deps.execMac);
      return LOCAL_ACTION_NOTICE.copy_path;
    }
    const execPs = deps.execPowershell ?? defaultExecPowershell;
    await execPs('Set-Clipboard -Value $env:SA_CLIP_VALUE', { SA_CLIP_VALUE: normalized });
    return LOCAL_ACTION_NOTICE.copy_path;
  }

  const { real, mime } = inspectExistingLocalMedia(file);
  if (op === 'copy_image' && !mime.startsWith('image/')) {
    throw new Error('仅支持复制图片画面，视频请使用复制文件');
  }
  if (process.platform === 'darwin') {
    await macMediaAction(real, op, deps.execMac);
    return op === 'reveal' ? '已在 Finder 中定位文件' : LOCAL_ACTION_NOTICE[op];
  }

  if (op === 'open' || op === 'reveal') {
    const explorerArgs = op === 'reveal' ? ['/select,' + real] : [real];
    const spawnFn = deps.spawnImpl ?? spawn;
    await new Promise<void>((resolve, reject) => {
      const child = spawnFn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), explorerArgs,
        { windowsHide: true, stdio: 'ignore', shell: false });
      child.once('error', () => reject(new Error('无法启动系统文件管理器')));
      child.once('spawn', () => { child.unref(); resolve(); });
    });
    return LOCAL_ACTION_NOTICE[op];
  }

  const execPs = deps.execPowershell ?? defaultExecPowershell;
  if (op === 'copy_file') {
    await execPs('Set-Clipboard -LiteralPath $env:SA_CLIP_PATH', { SA_CLIP_PATH: real });
    return LOCAL_ACTION_NOTICE.copy_file;
  }

  const setImageScript =
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing; ' +
    '$img = [System.Drawing.Image]::FromFile($env:SA_CLIP_IMAGE); ' +
    'try { [System.Windows.Forms.Clipboard]::SetImage($img) } finally { if ($img) { $img.Dispose() } }';

  if (mime === 'image/webp') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-clip-'));
    try {
      const tempPng = path.join(tmpDir, 'image.png');
      const renderPng = deps.renderWebpToPng ?? defaultRenderWebpToPng;
      await renderPng(real, tempPng);
      await execPs(setImageScript, { SA_CLIP_IMAGE: tempPng });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    return LOCAL_ACTION_NOTICE.copy_image;
  }

  await execPs(setImageScript, { SA_CLIP_IMAGE: real });
  return LOCAL_ACTION_NOTICE.copy_image;
}

// 系统打开单独校验，不把报告预览授权用于启动任意文件。
export async function openLocalMedia(file: string) {
  await performLocalMediaAction(file, 'open');
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && !rel.split(path.sep).includes('..');
}

export function normalizeAllowedRoots(roots: readonly string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of roots ?? []) {
    const trimmed = raw?.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || /^[\\/]{2}/.test(trimmed)) continue;
    try {
      assertLocalPath(trimmed);
      if (!fs.existsSync(trimmed)) continue;
      const real = fs.realpathSync.native(trimmed);
      assertLocalPath(real);
      const key = process.platform === 'win32' ? real.toLowerCase() : real;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(real);
    } catch {
      // 忽略无效或离线目录
    }
  }
  return out;
}

export function isInsideAllowedRoots(realPath: string, allowedRoots: readonly string[]): boolean {
  return allowedRoots.some((root) => inside(root, realPath));
}

const MAX_VISUAL_SNAPSHOT_CONCURRENCY = 4;
const MAX_VISUAL_SNAPSHOT_TOTAL_BYTES = 160 * 1024 * 1024;
let activeVisualSnapshotCount = 0;
let activeVisualSnapshotBytes = 0;

export function getVisualSnapshotStats(): { readonly activeCount: number; readonly activeBytes: number } {
  return { activeCount: activeVisualSnapshotCount, activeBytes: activeVisualSnapshotBytes };
}

export interface VerifiedVisualMediaSnapshot {
  readonly snapshotPath: string;
  readonly real: string;
  readonly mime: string;
  readonly bytes: number;
  readonly fingerprint: string;
  readonly cleanup: () => void;
}

// 视觉先审专用稳定文件快照：在同一只读 fd 内校验身份并流式复制，彻底消除 FFmpeg 二次按路径打开的 TOCTOU 窗口。
export function createVerifiedVisualMediaSnapshot(
  file: string,
  opts: {
    readonly allowedRoots: readonly string[];
    readonly expectedFingerprint?: string | null;
    readonly reportSnapshot?: { readonly files: string | null; readonly index: number } | null;
  },
): VerifiedVisualMediaSnapshot {
  const roots = normalizeAllowedRoots(opts.allowedRoots);
  if (roots.length === 0) {
    throw new Error('文件位于项目与白名单授权目录之外，已禁止自动发送给视觉模型');
  }
  return readMedia(file, null, (meta, fd) => {
    if (!isInsideAllowedRoots(meta.file, roots)) {
      throw new Error('文件位于项目与白名单授权目录之外，已禁止自动发送给视觉模型');
    }
    let expectedContentHash: string | null = null;
    if (opts.expectedFingerprint) {
      if (opts.expectedFingerprint !== meta.fingerprint && opts.expectedFingerprint !== meta.legacyFingerprint) {
        throw new Error('已登记媒体文件已变化，无法发送给视觉模型');
      }
    } else if (opts.reportSnapshot) {
      if (!opts.reportSnapshot.files) {
        throw new Error('原报告未记录有效附件指纹，已禁止自动发送给视觉模型');
      }
      const saved = parseSavedReportEntry(opts.reportSnapshot.files, opts.reportSnapshot.index);
      if (!saved) {
        throw new Error('原报告快照未记录有效文件版本，无法自动发送给视觉模型');
      }
      if (typeof saved.contentHash === 'string' && SHA256_HEX_RE.test(saved.contentHash)) {
        expectedContentHash = saved.contentHash;
      }
      verifySavedEntry(saved, meta, (use) => use(meta, fd));
    }

    if (activeVisualSnapshotCount >= MAX_VISUAL_SNAPSHOT_CONCURRENCY) {
      throw new Error('视觉先审快照并发已达上限，请稍后重试');
    }
    if (activeVisualSnapshotBytes + meta.bytes > MAX_VISUAL_SNAPSHOT_TOTAL_BYTES) {
      throw new Error('视觉先审临时快照总容量已达上限，请稍后重试');
    }

    const ext = path.extname(meta.file).toLowerCase() || (meta.mime.startsWith('video/') ? '.mp4' : '.png');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-vis-'));
    const snapshotPath = path.join(tmpDir, `snap${ext}`);
    const reservedBytes = meta.bytes;
    activeVisualSnapshotCount += 1;
    activeVisualSnapshotBytes += reservedBytes;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeVisualSnapshotCount = Math.max(0, activeVisualSnapshotCount - 1);
      activeVisualSnapshotBytes = Math.max(0, activeVisualSnapshotBytes - reservedBytes);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // 清理失败不覆盖主流程错误
      }
    };

    let destFd: number | null = null;
    try {
      destFd = fs.openSync(snapshotPath, 'wx', 0o600);
      const hash = createHash('sha256');
      const buf = Buffer.alloc(Math.min(Math.max(meta.bytes, 1), CONTENT_HASH_CHUNK_BYTES));
      let offset = 0;
      while (offset < meta.bytes) {
        const toRead = Math.min(buf.length, meta.bytes - offset);
        const got = fs.readSync(fd, buf, 0, toRead, offset);
        if (got <= 0) throw new Error('媒体快照复制不完整，文件可能被截断');
        const chunk = buf.subarray(0, got);
        hash.update(chunk);
        let written = 0;
        while (written < got) {
          const w = fs.writeSync(destFd, chunk, written, got - written);
          if (w <= 0) throw new Error('媒体快照写入失败');
          written += w;
        }
        offset += got;
      }
      const extra = Buffer.alloc(1);
      if (fs.readSync(fd, extra, 0, 1, offset) > 0) {
        throw new Error('媒体快照复制期间文件体积增长，已中止');
      }
      if (!sameFileVersion(fd, meta)) {
        throw new Error('媒体快照复制期间原文件版本发生变化，已中止');
      }
      const pathStat = fs.statSync(meta.file, { bigint: true });
      const fdStat = fs.fstatSync(fd, { bigint: true });
      if (
        fs.realpathSync.native(meta.file) !== meta.file ||
        pathStat.dev !== fdStat.dev ||
        pathStat.ino !== fdStat.ino ||
        pathStat.nlink !== 1n ||
        pathStat.size !== fdStat.size ||
        pathStat.mtimeNs !== fdStat.mtimeNs ||
        pathStat.ctimeNs !== fdStat.ctimeNs
      ) {
        throw new Error('媒体快照复制期间原文件被替换或出现硬链接，已中止');
      }
      const digest = hash.digest('hex');
      if (expectedContentHash && digest !== expectedContentHash) {
        throw new Error(REPORT_CHANGED_ERROR);
      }
      rememberContentHash(meta, digest);
      // 先关闭写入句柄，确保 Windows 上 FFmpeg/FFprobe 可无锁读取快照。
      fs.closeSync(destFd);
      destFd = null;
      return { snapshotPath, real: meta.file, mime: meta.mime, bytes: meta.bytes, fingerprint: meta.fingerprint, cleanup };
    } catch (err) {
      if (destFd !== null) {
        try { fs.closeSync(destFd); } catch { /* 忽略关闭错误 */ }
      }
      cleanup();
      throw err;
    }
  });
}

// 视觉先审统一复用正式媒体的路径、硬链接、体积、魔数与版本指纹检查，禁止未授权外部路径自动发送给视觉模型。
export function inspectAuthorizedVisualMedia(
  file: string,
  opts: {
    readonly allowedRoots: readonly string[];
    readonly expectedFingerprint?: string | null;
    readonly reportSnapshot?: { readonly files: string | null; readonly index: number } | null;
  },
): { real: string; mime: string; bytes: number; fingerprint: string } {
  const roots = normalizeAllowedRoots(opts.allowedRoots);
  if (roots.length === 0) {
    throw new Error('文件位于项目与白名单授权目录之外，已禁止自动发送给视觉模型');
  }
  return readMedia(file, null, (meta, fd) => {
    if (!isInsideAllowedRoots(meta.file, roots)) {
      throw new Error('文件位于项目与白名单授权目录之外，已禁止自动发送给视觉模型');
    }
    if (opts.expectedFingerprint) {
      if (opts.expectedFingerprint !== meta.fingerprint && opts.expectedFingerprint !== meta.legacyFingerprint) {
        throw new Error('已登记媒体文件已变化，无法发送给视觉模型');
      }
    } else if (opts.reportSnapshot) {
      if (!opts.reportSnapshot.files) {
        throw new Error('原报告未记录有效附件指纹，已禁止自动发送给视觉模型');
      }
      const saved = parseSavedReportEntry(opts.reportSnapshot.files, opts.reportSnapshot.index);
      if (!saved) {
        throw new Error('原报告快照未记录有效文件版本，无法自动发送给视觉模型');
      }
      verifySavedEntry(saved, meta, (use) => use(meta, fd));
    }
    return { real: meta.file, mime: meta.mime, bytes: meta.bytes, fingerprint: meta.fingerprint };
  });
}

type ReportFile = { fingerprint: string; bytes: number; modifiedMs: number; contentHash?: string; legacyFingerprint?: string };
type MediaMeta = { file: string; mime: string; bytes: number; fingerprint: string; legacyFingerprint: string; modifiedMs: number };
type MediaReader<T> = (meta: MediaMeta, fd: number) => T;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CONTENT_HASH_CACHE_LIMIT = 256;
const CONTENT_HASH_CHUNK_BYTES = 1024 * 1024;
const verifiedContentHashes = new Map<string, string>();
const REPORT_CHANGED_ERROR = '原报告附件已变化，无法确认原版本，请让原会话重新交付';

// 以流式分块计算文件 SHA-256，避免为大视频一次性分配整块内存；同时检测读取期间的文件截断或追加。
function hashFdSha256(fd: number, bytes: number): string {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(Math.min(Math.max(bytes, 1), CONTENT_HASH_CHUNK_BYTES));
  let offset = 0;
  while (offset < bytes) {
    const toRead = Math.min(buf.length, bytes - offset);
    const n = fs.readSync(fd, buf, 0, toRead, offset);
    if (n <= 0) throw new Error('媒体读取不完整');
    recordIoMetric('mediaHashBytes', n);
    hash.update(buf.subarray(0, n));
    offset += n;
  }
  const extra = Buffer.alloc(1);
  if (fs.readSync(fd, extra, 0, 1, offset) > 0) throw new Error('媒体读取不完整');
  return hash.digest('hex');
}

// 缓存键同时包含稳定指纹与旧版指纹（含 ctimeNs），任一元数据变动即失效重算。
function getContentHashKey(meta: MediaMeta): string {
  return `${meta.fingerprint}:${meta.legacyFingerprint}`;
}

function rememberContentHash(meta: MediaMeta, hash: string): void {
  const key = getContentHashKey(meta);
  if (verifiedContentHashes.has(key)) verifiedContentHashes.delete(key);
  verifiedContentHashes.set(key, hash);
  if (verifiedContentHashes.size > CONTENT_HASH_CACHE_LIMIT) {
    const oldest = verifiedContentHashes.keys().next().value;
    if (oldest !== undefined) verifiedContentHashes.delete(oldest);
  }
}

function cachedHash(meta: MediaMeta) {
  const hash = verifiedContentHashes.get(getContentHashKey(meta));
  if (hash) recordIoMetric('mediaHashCacheHits');
  return hash;
}

function sameFileVersion(fd: number, meta: MediaMeta) {
  const s = fs.fstatSync(fd, {bigint:true});
  return createHash('sha256').update([s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':')).digest('hex') === meta.legacyFingerprint;
}

function readCachedContentHash(meta: MediaMeta, read: <T>(use: MediaReader<T>) => T): string {
  const cached = cachedHash(meta);
  if (cached !== undefined) return cached;
  return read((m, fd) => {
    const hash = hashFdSha256(fd, m.bytes);
    if (m.fingerprint !== meta.fingerprint || m.legacyFingerprint !== meta.legacyFingerprint ||
        !sameFileVersion(fd, m)) {
      throw new Error('媒体已变化，请重新打开');
    }
    rememberContentHash(m, hash);
    return hash;
  });
}

function isValidSavedEntry(value: unknown): value is ReportFile {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.fingerprint === 'string' &&
    SHA256_HEX_RE.test(candidate.fingerprint) &&
    typeof candidate.bytes === 'number' &&
    Number.isFinite(candidate.bytes) &&
    typeof candidate.modifiedMs === 'number' &&
    Number.isFinite(candidate.modifiedMs)
  );
}

// 核验当前文件与入库快照是否匹配：快验指纹 -> 新报告内容哈希兜底 -> 旧报告 bytes+mtime 兼容。
function verifySavedEntry(
  entry: ReportFile,
  current: MediaMeta,
  read: <T>(use: MediaReader<T>) => T,
): { unverified: boolean } {
  // 新记录同时核对 ctime，避免等长覆盖并还原 mtime 后误用旧的内容证据。
  if (entry.fingerprint === current.legacyFingerprint ||
      (entry.fingerprint === current.fingerprint && (!entry.legacyFingerprint || entry.legacyFingerprint === current.legacyFingerprint))) {
    return { unverified: false };
  }
  if (typeof entry.contentHash === 'string' && SHA256_HEX_RE.test(entry.contentHash)) {
    if (entry.bytes !== current.bytes) throw new Error(REPORT_CHANGED_ERROR);
    if (readCachedContentHash(current, read) !== entry.contentHash) throw new Error(REPORT_CHANGED_ERROR);
    return { unverified: false };
  }
  if (entry.bytes === current.bytes && entry.modifiedMs === current.modifiedMs) {
    return { unverified: true };
  }
  throw new Error(REPORT_CHANGED_ERROR);
}

let localDrives = '';
let drivesExpire = 0;

// Windows 上盘符也可能映射到网络共享。固定命令只枚举驱动器类型，不接收报告里的路径。
export function assertLocalPath(file: string) {
  if (process.platform === 'darwin') return assertMacLocalPath(file);
  if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) ||
      /[:\x00-\x1f<>|"?*]/.test(file.replace(/^[a-z]:[\\/]/i, '')) ||
      /(?:^|[\\/])(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:[ .]|$)/i.test(file)) {
    throw new Error('仅支持本机普通媒体路径');
  }
  if (process.platform !== 'win32') return;
  if (!/^[a-z]:[\\/]/i.test(file)) throw new Error('缺少本机盘符');
  if (Date.now() >= drivesExpire) {
    const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    localDrives = execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command',
      "[IO.DriveInfo]::GetDrives() | Where-Object { [int]$_.DriveType -in 2,3,5,6 } | ForEach-Object { $_.Name }"],
      { encoding:'utf8', windowsHide:true, timeout:4000 }).toUpperCase();
    drivesExpire = Date.now() + 60000;
  }
  if (!localDrives.includes(file.slice(0,2).toUpperCase())) throw new Error('网络驱动器或不可用的盘符不支持预览');
}

// 只读打开并核对真实文件。项目审核额外传入真实根目录，报告预览不获得任何登记权限。
function readMedia<T>(target: string, root: string | null, use: MediaReader<T>): T {
  return withPreviewFileErrors(() => readCheckedMedia(target, root, use));
}

function readCheckedMedia<T>(target: string, root: string | null, use: MediaReader<T>): T {
  assertLocalPath(target);
  const mime = formats.get(path.extname(target).toLowerCase());
  if (!mime) throw new Error('仅支持 PNG、JPEG、WebP、GIF、MP4、MOV 或 WebM');
  const file = fs.realpathSync.native(target);
  assertLocalPath(file);
  if (root && !inside(root, file)) throw new Error('文件链接指向未授权目录，无法登记');
  if (formats.get(path.extname(file).toLowerCase()) !== mime || !fs.statSync(file).isFile()) {
    throw new Error('媒体路径没有指向匹配类型的普通文件');
  }
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    const bytes = Number(stat.size);
    if (!stat.isFile() || fs.realpathSync.native(file) !== file || stat.nlink !== 1n) {
      throw new Error('文件已移动或不是独立的常规文件');
    }
    if (bytes > (mime.startsWith('video/') ? 128 : 24) * 1024 * 1024) {
      throw new Error('预览上限为图片 24 MiB、视频 128 MiB，请导出较小的审阅副本');
    }
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, header.length, 0);
    if (!matches(header, mime)) throw new Error('媒体文件头与扩展名不符');
    // 稳定指纹移除易被 OneDrive/杀软属性刷新改动的 ctimeNs；legacyFingerprint 仅用于兼容历史记录。
    const fingerprint = createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':')).digest('hex');
    const legacyFingerprint = createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')).digest('hex');
    return use({ file, mime, bytes, fingerprint, legacyFingerprint, modifiedMs: Number(stat.mtimeMs) }, fd);
  } finally {
    fs.closeSync(fd);
  }
}

function inspectPreviewMedia<T>(file: string, use: MediaReader<T>) {
  return readMedia(file, null, use);
}

// 登记保存真实路径，项目配置可能使用软链或 Junction。每次操作重新解析，避免改绑后沿用旧授权。
function projectMediaRoot(dir: string, target: string, mode: 'read' | 'copy_path'): string | null {
  if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) return null;
  const configured = path.resolve(dir);
  try {
    assertLocalPath(dir);
    const realDir = fs.realpathSync.native(dir);
    assertLocalPath(realDir);
    return inside(configured, target) || inside(realDir, target) ? realDir : null;
  } catch (error) {
    // 整个目录已移走时，只允许复制原配置目录下的旧路径文本。
    if (mode === 'copy_path' && (error as NodeJS.ErrnoException).code === 'ENOENT' && inside(configured, target)) {
      return configured;
    }
    return null;
  }
}

function inspectProjectMedia<T>(project: ProjectInfo | undefined, input: string, use: MediaReader<T>) {
  if (!project || project.isSystem) throw new Error('请先将会话关联到本地项目');
  const value = decodeFileUriToPath(input);
  if (/^[\\/]{2}/.test(value) || /[:\0]/.test(value.replace(/^[A-Za-z]:[\\/]/, ''))) throw new Error('非法项目媒体路径');
  for (const dir of project.folderPaths) {
    const target = path.resolve(dir, value);
    const realDir = projectMediaRoot(dir, target, 'read');
    if (!realDir) continue;
    assertLocalPath(target);
    if (!fs.existsSync(target)) continue;
    return readMedia(target, realDir, use);
  }
  throw new Error('成果文件不存在或不在项目授权目录内');
}

async function thumbnail(file: string, mime: string) {
  const format = mime === 'image/gif' ? 'gif' : mime === 'video/webm' ? 'matroska' : mime.startsWith('video/') ? 'mov' : 'image2';
  const { stdout } = await run(mediaToolPath('ffmpeg'), [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
    '-f', format, ...(format === 'image2' ? ['-pattern_type', 'none'] : []), '-i', file,
    '-frames:v', '1', '-vf', 'scale=160:112:force_original_aspect_ratio=decrease',
    '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { timeout: 8000, windowsHide: true, encoding: 'buffer', maxBuffer: 128 * 1024 });
  return stdout.toString('base64');
}

// 每轮收录共享同步预算。超出预算的文件只记录元数据，交给进程内单队列分块补全。
export function createHashBudget() {
  return { remaining: CONTENT_HASH_CHUNK_BYTES };
}

export function captureReportMedia(body: string, budget = createHashBudget(), deferred: MediaMeta[] = []) {
  return reportAttachments(body).map(link => {
    try {
      return inspectPreviewMedia(link.file, (meta, fd): ReportFile => {
        const {fingerprint, bytes, modifiedMs} = meta;
        let contentHash = cachedHash(meta);
        if (!contentHash && bytes <= budget.remaining) {
          budget.remaining -= bytes;
          contentHash = hashFdSha256(fd, bytes);
          if (!sameFileVersion(fd, meta)) throw new Error('读取期间媒体已变化');
          rememberContentHash(meta, contentHash);
        }
        if (!contentHash) deferred.push(meta);
        return {fingerprint, bytes, modifiedMs, contentHash, legacyFingerprint: meta.legacyFingerprint};
      });
    } catch { return null; }
  });
}

let hashQueue = Promise.resolve();

async function backgroundHash(meta: MediaMeta, store: LedgerStore) {
  const cached = cachedHash(meta);
  if (cached) return cached;
  const handle = await fs.promises.open(meta.file, 'r');
  try {
    if (!sameFileVersion(handle.fd, meta)) return;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(Math.min(CONTENT_HASH_CHUNK_BYTES, meta.bytes));
    for (let pos = 0; pos < meta.bytes;) {
      if (!store.raw.isOpen) return;
      const {bytesRead} = await handle.read(buf, 0, Math.min(buf.length, meta.bytes - pos), pos);
      if (!bytesRead) return;
      recordIoMetric('mediaHashBytes', bytesRead);
      hash.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
      if (pos < meta.bytes) await new Promise(resolve => setTimeout(resolve, 25));
    }
    if (!sameFileVersion(handle.fd, meta)) return;
    const result = hash.digest('hex');
    rememberContentHash(meta, result);
    return result;
  } finally { await handle.close(); }
}

export type DeferredMedia = MediaMeta;

// 只补全本次登记的精确快照，不因重命名、替换、并发改写或切换账本覆盖历史证据。
export function queueReportHashes(store: LedgerStore, key: string, snapshot: string, files: MediaMeta[]) {
  hashQueue = hashQueue.then(async () => {
    if (!store.raw.isOpen || store.getMetaValue(key) !== snapshot) return;
    const entries: (ReportFile | null)[] = JSON.parse(snapshot);
    for (const meta of files) {
      if (!store.raw.isOpen) return;
      try {
        const hash = await backgroundHash(meta, store);
        if (hash) for (const entry of entries) {
          if (entry?.legacyFingerprint === meta.legacyFingerprint && entry.fingerprint === meta.fingerprint &&
              !entry.contentHash) entry.contentHash = hash;
        }
      } catch { /* 文件离线时保留已有指纹，不把当前文件冒充原件。 */ }
    }
    const next = JSON.stringify(entries);
    if (next !== snapshot && store.raw.isOpen) {
      store.raw.prepare('UPDATE schema_meta SET value=? WHERE key=? AND value=?').run(next,key,snapshot);
    }
  }).catch(() => { /* 账本关闭或锁冲突不阻塞后续报告。 */ });
  return hashQueue;
}

// 仅转换文件权限和缺失错误，保留授权、类型、指纹校验及调用方的其他异常。
export function withPreviewFileErrors<T>(read: () => T, missingMessage?: string): T {
  try { return read(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' && missingMessage) throw new Error(missingMessage);
    if (code === 'EPERM' || code === 'EACCES' || code === 'ENOENT') return mapPreviewReadError(error);
    throw error;
  }
}

function mapPreviewReadError(error: unknown): never {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EPERM' || code === 'EACCES') throw new Error('系统拒绝读取该文件，请检查本机访问权限');
  if (code === 'ENOENT') throw new Error('文件已移动或删除，请核对报告链接');
  if (code) throw new Error('本机无法读取文件（' + code + '），请检查云盘同步状态或文件占用后重试');
  throw error;
}

function readPreviewWithFriendlyError<T>(file: string, use: MediaReader<T>): T {
  try { return inspectPreviewMedia(file, use); }
  catch (error) { return mapPreviewReadError(error); }
}

function parseSavedReportEntry(files: string, index: number): ReportFile | null {
  let saved: unknown;
  try { saved = JSON.parse(files); } catch { throw new Error('报告附件记录损坏'); }
  if (!Array.isArray(saved) || index >= saved.length) throw new Error('报告附件记录不完整');
  if (saved[index] === null) return null;
  if (!isValidSavedEntry(saved[index])) throw new Error(REPORT_CHANGED_ERROR);
  return saved[index];
}

export async function performReportMediaAction(
  body: string,
  index: number,
  op: LocalMediaAction,
  original?: { files: string | null; finishedAt: string },
  deps?: LocalMediaActionDeps,
): Promise<{ notice: string }> {
  const link = reportAttachments(body)[index];
  if (!link) throw new Error('本轮答复未引用该媒体');
  if (op === 'copy_path') {
    return { notice: await performLocalMediaAction(link.file, 'copy_path', deps) };
  }
  if (original) {
    if (original.files === null) {
      let modifiedMs: number;
      try {
        const { real } = inspectExistingLocalMedia(link.file);
        modifiedMs = fs.statSync(real).mtimeMs;
      } catch (error) {
        mapPreviewReadError(error);
      }
      if (!(modifiedMs < Date.parse(original.finishedAt) + 1000)) {
        throw new Error('文件在报告生成后被修改，无法确认旧报告原版本');
      }
    } else {
      const savedEntry = parseSavedReportEntry(original.files, index);
      if (savedEntry !== null) {
        const read = <T>(use: MediaReader<T>) => readPreviewWithFriendlyError(link.file, use);
        const meta = read(m => m);
        verifySavedEntry(savedEntry, meta, read);
      }
    }
  }
  return { notice: await performLocalMediaAction(link.file, op, deps) };
}

export async function reportAttachment(body: string, index: number,
  action: 'thumbnail' | 'attachment', offset?: number, fingerprint?: string,
  original?: { files: string | null; finishedAt: string }): Promise<Pick<import('./types.js').ResultResponse, 'attachment' | 'data' | 'unverified'>> {
  const link = reportAttachments(body)[index];
  if (!link) throw new Error('本轮答复未引用该媒体');
  const read = <T>(use: MediaReader<T>) => readPreviewWithFriendlyError(link.file, use);
  let meta = read(m => m);
  let unverified = false;
  let savedEntry: ReportFile | null | undefined;
  if (original) {
    if (original.files === null) {
      // 无登记记录的旧版报告保留原来的时间限制。
      if (!(meta.modifiedMs < Date.parse(original.finishedAt) + 1000)) {
        throw new Error('文件在报告生成后被修改，无法确认旧报告原版本');
      }
      unverified = true;
    } else {
      // 只有明确登记失败的项可恢复，不回填、替换或伪造历史指纹。
      const entry = parseSavedReportEntry(original.files, index);
      if (entry === null) {
        savedEntry = null;
        unverified = true;
      } else {
        savedEntry = entry;
        unverified = verifySavedEntry(savedEntry, meta, read).unverified;
      }
    }
  }
  if (action === 'thumbnail') {
    // 云盘初次读取可能改变文件元数据。仅无历史指纹或新元数据仍通过原版本校验时允许重试一次。
    for (let attempt = 0; ; attempt++) {
      const data = await thumbnail(meta.file, meta.mime).catch(error => {
        if (error?.code === 'ENOENT') throw new Error('未找到 FFmpeg，无法生成缩略图，可点击查看原件');
        throw new Error('缩略图生成失败，请检查文件是否已同步并可解码');
      });
      const current = read(m => m);
      if (current.legacyFingerprint === meta.legacyFingerprint) return { data, unverified };
      if (attempt === 0) {
        if (savedEntry === null) {
          meta = current;
          continue;
        }
        if (savedEntry !== undefined) {
          unverified = verifySavedEntry(savedEntry, current, read).unverified;
          meta = current;
          continue;
        }
      }
      throw new Error('生成缩略图时文件发生变化，请等待同步完成再刷新');
    }
  }
  if (offset === undefined) {
    return { attachment: { mime: meta.mime, bytes: meta.bytes, fingerprint: meta.fingerprint, unverified } };
  }
  return read((m, fd) => {
    if (m.fingerprint !== fingerprint || m.legacyFingerprint !== meta.legacyFingerprint) throw new Error('媒体已变化，请重新打开');
    if (offset >= m.bytes) throw new Error('媒体读取位置越界');
    const buf = Buffer.alloc(Math.min(384 * 1024, m.bytes - offset));
    if (fs.readSync(fd, buf, 0, buf.length, offset) !== buf.length) throw new Error('媒体读取不完整');
    return { data: buf.toString('base64') };
  });
}

export function prepareMedia(project: ProjectInfo | undefined, input: ArtifactInput) {
  return inspectProjectMedia(project, input.path, (meta) => {
    if (input.type && !meta.mime.startsWith(input.type + '/')) throw new Error('成果类型不符');
    return { ...meta, title: input.title || path.basename(meta.file), version: input.version, requiresReview: input.requiresReview !== false };
  });
}

export function registerMedia(store: LedgerStore, ticket: TicketRecord, conversationId: string,
  input: ReturnType<typeof prepareMedia>, candidate = false) {
  const db = store.raw;
  const args = [ticket.id, conversationId, input.file, input.fingerprint] as const;
  const row = db.prepare('SELECT id,state FROM media_reviews WHERE ticket_id=? AND conversation_id=? AND file_path=? AND fingerprint IN (?, ?)')
    .get(ticket.id, conversationId, input.file, input.fingerprint, input.legacyFingerprint);
  if (row) {
    if (!candidate && input.requiresReview && ['candidate', 'reference', 'dismissed'].includes(String(row.state))) {
      db.prepare("UPDATE media_reviews SET state='pending',title=?,version=COALESCE(?,version) WHERE id=?")
        .run(input.title, input.version ?? null, row.id!);
    }
    return { id: String(row.id), inserted: false };
  }
  const previous = db.prepare('SELECT MAX(version) AS v FROM media_reviews WHERE ticket_id=? AND conversation_id=? AND title=?')
    .get(ticket.id, conversationId, input.title);
  const id = randomUUID();
  const state = candidate ? 'candidate' : input.requiresReview ? 'pending' : 'reference';
  db.prepare("INSERT INTO media_reviews(ticket_id,conversation_id,file_path,fingerprint,id,project_id,title,mime,bytes,version,state,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(...args, id, ticket.projectId, input.title, input.mime, input.bytes, input.version ?? Number(previous?.v ?? 0) + 1, state, new Date().toISOString());
  return { id, inserted: true };
}

export function pendingMedia(store: LedgerStore): DeckLiveState['mediaPending'] {
  // 同一会话可能先后绑定多张工单，验收按工单隔离，封面额度按项目共享。
  type Group = NonNullable<DeckLiveState['mediaPending']>[number];
  const groups = new Map<string, Group>();
  const counts = new Map<string, number>();
  const rows = store.raw.prepare(
    "SELECT project_id,ticket_id,conversation_id,id,mime FROM media_reviews WHERE state='pending' ORDER BY rowid DESC",
  ).iterate();
  for (const row of rows) {
    const projectId = String(row.project_id);
    const conversationId = String(row.conversation_id);
    const id = String(row.id);
    const mime = String(row.mime);
    const ticketId = String(row.ticket_id);
    const key = JSON.stringify([projectId, ticketId, conversationId]);
    let group = groups.get(key);
    if (!group) {
      group = { projectId, ticketId, conversationId, images: 0, videos: 0, firstId: id, firstMime: mime, covers: [] };
      groups.set(key, group);
    }
    if (mime.startsWith('video/')) group.videos++;
    else group.images++;
    const order = counts.get(projectId) ?? 0;
    if (order < 4) group.covers!.push({ id, mime, order });
    counts.set(projectId, order + 1);
  }
  return [...groups.values()];
}

export function hasPendingMedia(store: LedgerStore, ticketId: string): boolean {
  return Boolean(store.raw.prepare("SELECT 1 FROM media_reviews WHERE ticket_id=? AND state='pending' LIMIT 1").get(ticketId));
}

const selectMedia = "SELECT m.id,m.project_id AS projectId,t.project_name AS projectName,m.ticket_id AS ticketId,t.title AS ticketTitle,m.conversation_id AS conversationId,m.title,m.mime,m.bytes,m.version,m.state,m.created_at AS createdAt,m.decided_at AS decidedAt,m.note,m.seconds,m.analysis,d.status AS delivery,p.status AS precheck FROM media_reviews m JOIN tickets t ON t.id=m.ticket_id LEFT JOIN bridge_deliveries d ON d.dedupe_key='media:decision:'||m.id LEFT JOIN bridge_deliveries p ON p.dedupe_key='media:precheck:'||m.id ";

// 限量读取受管会话尾部，只识别完整的模型回复，不采集工具日志、用户输入或正在写入的半行。
function recentOutputs(brainDir: string, conversationId: string) {
  if (!/^[\w-]+$/.test(conversationId)) return '';
  const fd = fs.openSync(getTranscriptPath(brainDir, conversationId), 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tail = Buffer.alloc(Math.min(size, 128 * 1024));
    const count = fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    const lines = tail.toString('utf8', 0, count).split('\n').slice(size > tail.length ? 1 : 0, -1);
    return lines.reverse().map(parseTranscriptLine)
      .filter((s) => s?.type === 'PLANNER_RESPONSE' && s.source === 'MODEL' && s.status === 'DONE')
      .map((s) => s?.content).join('\n');
  } finally { fs.closeSync(fd); }
}

function discover(store: LedgerStore, projects: readonly ProjectInfo[], brainDir: string) {
  const reports = store.raw.prepare("SELECT ticket_id,conversation_id,summary,next_step,pending_external FROM reports ORDER BY rowid DESC LIMIT 150").all();
  const sessions = store.raw.prepare("SELECT ticket_id,conversation_id FROM assignments ORDER BY started_at DESC LIMIT 30").all();
  for (const s of sessions) {
    try {
      const summary = recentOutputs(brainDir, String(s.conversation_id));
      if (summary) reports.push({ ...s, summary, pending_external: '[]' });
    } catch { /* 归档会话可能没有本地轨迹。 */ }
  }
  let discovered = 0;
  const checked = new Set<string>();
  for (const r of reports) {
    const ticket = store.getTicket(String(r.ticket_id));
    const conv = String(r.conversation_id);
    if (!ticket || store.getAssignmentByConversation(conv)?.ticketId !== ticket.id) continue;
    const project = projects.find((p) => p.id === ticket.projectId);
    let extra: unknown;
    try { extra = JSON.parse(String(r.pending_external)); } catch { extra = []; }
    const text = [r.summary, r.next_step, ...(Array.isArray(extra) ? extra : [])].join('\n').slice(0, 10000);
    for (const m of text.matchAll(/(?:^|[\s("'\x60：])((?:file:\/\/\/|[A-Za-z]:[\\/]|\.{0,1}[\\/]|[\w.-]+[\\/]|(?=[^()\[\]\s\\/]+\.[a-z]+\b))[^<>"'\x60\r\n|*?]{1,500}?\.(?:png|jpe?g|webp|gif|mp4|mov|webm))(?=$|[\s)"'\x60,，。])/gim)) {
      const key = conv + ':' + m[1];
      if (checked.has(key)) continue;
      checked.add(key);
      if (checked.size > 60) return discovered;
      let input;
      try { input = prepareMedia(project, { path: m[1]! }); } catch { continue; }
      if (registerMedia(store, ticket, conv, input, true).inserted) discovered++;
    }
  }
  return discovered;
}

export async function mediaAction(
  store: LedgerStore,
  projects: readonly ProjectInfo[],
  args: Exclude<MediaRequest, {action:'openChat'}>,
  brainDir: string,
  deps?: LocalMediaActionDeps,
): Promise<MediaResponse> {
  const db = store.raw;
  if (args.action === 'discover') return { discovered: discover(store, projects, brainDir) };
  if (args.action === 'list') {
    const filter = args.pendingOnly ? "m.state='pending'" : "m.state!='dismissed'";
    const where = filter + (args.projectId ? ' AND m.project_id=?' : '') + (args.ticketId ? ' AND m.ticket_id=?' : '');
    const rows = db.prepare(selectMedia + "WHERE " + where + " ORDER BY m.rowid DESC LIMIT 61 OFFSET ?")
      .all(...(args.projectId ? [args.projectId] : []), ...(args.ticketId ? [args.ticketId] : []), args.offset ?? 0) as unknown as MediaItem[];
    return { items: rows.slice(0, 60), more: rows.length > 60 };
  }

  const item = db.prepare(selectMedia + 'WHERE m.id=?').get(args.id) as unknown as MediaItem | undefined;
  if (!item) throw new Error('成果已不存在，请刷新');
  const source = db.prepare('SELECT file_path,fingerprint FROM media_reviews WHERE id=?').get(item.id)!;
  const project = projects.find((p) => p.id === item.projectId);
  const file = String(source.file_path);
  const read = (offset: number, length: number) => inspectProjectMedia(project, file, (meta, fd) => {
    if (meta.fingerprint !== source.fingerprint && meta.legacyFingerprint !== source.fingerprint) {
      throw new Error('文件已被覆盖，请让原会话用新版本重新上报');
    }
    if (offset >= item.bytes) throw new Error('读取位置超出文件范围');
    const buf = Buffer.alloc(Math.min(length, item.bytes - offset));
    if (fs.readSync(fd, buf, 0, buf.length, offset) !== buf.length) throw new Error('媒体读取不完整');
    return buf;
  });
  if (args.action === 'read') return { data: read(args.offset, 384 * 1024).toString('base64') };
  if (args.action === 'thumbnail') {
    // 仅为明确打开的成果库解码一帧，前后校验文件版本，不写缩略图缓存。
    read(0, 1);
    const data = await thumbnail(file, item.mime);
    read(0, 1);
    return { data };
  }
  if (args.action === 'frames') {
    read(0, 1);
    if (!item.mime.startsWith('video/')) throw new Error('请选择视频');
    const { stdout } = await run(mediaToolPath('ffprobe'), ['-v','error','-protocol_whitelist','file',
      '-f',item.mime === 'video/webm' ? 'matroska' : 'mov','-select_streams','v:0',
      '-read_intervals','%+#10000','-show_entries','packet=pts_time','-of','csv=p=0',file],
      { timeout: 8000, windowsHide: true, maxBuffer: 512 * 1024 });
    const times = stdout.split(/\r?\n/).map(parseFloat).filter(Number.isFinite).sort((a,b) => a-b);
    const start = times[0] ?? 0;
    return { frames: times.map((t) => t - start) };
  }
  if (args.action === 'open') {
    read(0, 1);
    await performLocalMediaAction(file, 'open', deps);
    return {};
  }
  if (args.action === 'local') {
    if (args.op === 'copy_path') {
      if (!project || project.isSystem) throw new Error('请先将会话关联到本地项目');
      const authorized = project.folderPaths.some((dir) => {
        const realDir = projectMediaRoot(dir, file, 'copy_path');
        if (!realDir) return false;
        // 允许复制已删除成果的原路径，但现存文件不能借项目内的二级链接跳出授权根。
        try {
          return inside(realDir, fs.realpathSync.native(file));
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ENOENT';
        }
      });
      if (!authorized) throw new Error('成果文件不在项目授权目录内');
      const notice = await performLocalMediaAction(file, 'copy_path', deps);
      return { notice };
    }
    read(0, 1);
    const notice = await performLocalMediaAction(file, args.op, deps);
    return { notice };
  }
  if (args.action === 'adopt' || args.action === 'dismiss') {
    if (args.action === 'adopt') {
      if (store.getAssignmentByConversation(item.conversationId)?.ticketId !== item.ticketId) {
        throw new Error('原会话已改绑，不能将此历史成果加入待审');
      }
      read(0, 1);
    }
    const change = db.prepare("UPDATE media_reviews SET state=? WHERE id=? AND state='candidate'")
      .run(args.action === 'adopt' ? 'pending' : 'dismissed', item.id);
    if (!change.changes) throw new Error('候选状态已变化');
    return {};
  }
  if (item.state !== 'pending') throw new Error('此版本已处理，请刷新');
  const assignment = store.getAssignmentByConversation(item.conversationId);
  if (assignment?.ticketId !== item.ticketId || assignment.projectId !== item.projectId) {
    throw new Error('原会话已改绑，无法向其他工单发送审核意见');
  }
  const precheck = args.action === 'precheck';
  const note = 'note' in args ? args.note.trim() : '';
  const seconds = 'seconds' in args ? args.seconds : undefined;
  if (seconds != null && !item.mime.startsWith('video/')) throw new Error('图片不能标记视频时间');
  if (args.action === 'revise' && !note) throw new Error('请填写修改意见');
  if (args.action !== 'revise') read(0, 1);
  const decision = precheck ? '请求视觉预审' : args.action === 'approve' ? '此版本通过' : '退回修改';
  const label = item.title + ' · V' + item.version + (seconds == null ? '' : ' · ' + seconds.toFixed(2) + ' 秒');
  const payload = [
    '【媒体审核】' + decision + ' · ' + label,
    '成果 ID ' + item.id + '，文件 ' + file,
    note,
    precheck ? '只用当前已获授权的本地视觉能力检查图片或视频关键帧。不得外传或调用付费服务。无能力时如实说明。单独调用 worker_report(kind="progress", summary="视觉预审", mediaAnalysis={id:成果ID, summary:建议})，不可替代人审。' :
      args.action === 'revise' ? '请按意见修改，保留旧文件，用新路径和版本号重新上报 artifacts。' : '仅确认此文件，其他待审项与工单验收仍独立处理。',
  ].filter(Boolean).join('\n');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!precheck) {
      const change = db.prepare("UPDATE media_reviews SET state=?,note=?,seconds=?,decided_at=? WHERE id=? AND state='pending'")
        .run(args.action === 'approve' ? 'approved' : 'revise', note, seconds ?? null, new Date().toISOString(), item.id);
      if (!change.changes) throw new Error('已处理，请刷新');
    }
    const { record } = store.enqueueBridgeDelivery({
      dedupeKey: 'media:' + (precheck ? 'precheck:' : 'decision:') + item.id,
      direction: 'to_worker', triggerType: 'media_review', targetConversationId: item.conversationId,
      sourceTicketId: item.ticketId, payloadText: payload, payloadPreview: decision + ' · ' + label,
    });
    db.exec('COMMIT');
    return { delivery: record.status };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
