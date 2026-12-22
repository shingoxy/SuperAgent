import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LedgerStore } from './db.js';
import type { DeckLiveState, MediaItem, MediaRequest, MediaResponse, ProjectInfo, TicketRecord } from './types.js';
import { decodeFileUriToPath, getTranscriptPath } from './paths.js';
import { parseTranscriptLine } from './transcript.js';
import { reportAttachments } from './media-links.js';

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

// 只打开真实本地媒体，不通过命令解释器，也不将项目外文件内容传给前端。
export async function openLocalMedia(file: string) {
  if (process.platform !== 'win32' || !/^[A-Za-z]:\\/.test(file) ||
      /[:\x00-\x1f<>"|?*]/.test(file.slice(2))) throw new Error('仅支持本机媒体文件');
  const mime = formats.get(path.extname(file).toLowerCase());
  if (!mime || !fs.existsSync(file)) throw new Error('未找到媒体文件，请确认文件已同步且没有移动');
  const real = fs.realpathSync.native(file);
  if (real.toLowerCase() !== file.toLowerCase() || !fs.statSync(real).isFile()) {
    throw new Error('不支持目录或重定向链接');
  }
  const fd = fs.openSync(real, 'r');
  try {
    const header = Buffer.alloc(16);
    fs.readSync(fd, header, 0, header.length, 0);
    if (!matches(header, mime)) throw new Error('媒体文件头与扩展名不符');
  } finally { fs.closeSync(fd); }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe'), [real],
      { windowsHide: true, stdio: 'ignore', shell: false });
    child.once('error', () => reject(new Error('无法启动系统查看器')));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

function inside(root: string, file: string) {
  const rel = path.relative(root, file);
  return rel !== '' && !path.isAbsolute(rel) && !rel.split(path.sep).includes('..');
}

// 客户端只能传成果 ID。登记和每次分块读取都按项目根目录重新校验，拒绝跨目录链接、网络路径和替代数据流。
function inspect<T>(project: ProjectInfo | undefined, input: string, use: (meta: {
  file: string; mime: string; fingerprint: string; bytes: number;
}, fd: number) => T): T {
  if (!project || project.isSystem) throw new Error('请先将会话关联到本地项目');
  const value = decodeFileUriToPath(input);
  const mime = formats.get(path.extname(value).toLowerCase());
  if (!mime || /^[\\/]{2}/.test(value) || /[:\0]/.test(value.replace(/^[A-Za-z]:[\\/]/, ''))) {
    throw new Error('仅支持项目内 PNG、JPEG、WebP、GIF、MP4、MOV 或 WebM');
  }
  for (const dir of project.folderPaths) {
    if (!path.isAbsolute(dir) || /^[\\/]{2}/.test(dir) || !fs.existsSync(dir)) continue;
    const root = fs.realpathSync.native(dir);
    const target = path.resolve(dir, value);
    if (!inside(path.resolve(dir), target) || !fs.existsSync(target)) continue;
    const file = fs.realpathSync.native(target);
    if (!inside(root, file) || !fs.statSync(file).isFile()) continue;
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const bytes = Number(stat.size);
      if (!stat.isFile() || !inside(root, fs.realpathSync.native(file)) || stat.nlink !== 1n) {
        throw new Error('文件已移动或不是独立的常规文件');
      }
      if (bytes > (mime.startsWith('video/') ? 128 : 24) * 1024 * 1024) {
        throw new Error('预览上限为图片 24 MiB、视频 128 MiB，请导出较小的审阅副本');
      }
      const header = Buffer.alloc(16);
      fs.readSync(fd, header, 0, header.length, 0);
      if (!matches(header, mime)) throw new Error('媒体文件头与扩展名不符');
      const fingerprint = createHash('sha256').update([stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':')).digest('hex');
      return use({ file, mime, bytes, fingerprint }, fd);
    } finally {
      fs.closeSync(fd);
    }
  }
  throw new Error('文件不存在或不在允许的目录内，请确认文件已同步或将副本放在项目目录内');
}

async function thumbnail(file: string, mime: string) {
  const format = mime === 'image/gif' ? 'gif' : mime === 'video/webm' ? 'matroska' : mime.startsWith('video/') ? 'mov' : 'image2';
  const { stdout } = await run('ffmpeg', [
    '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
    '-f', format, ...(format === 'image2' ? ['-pattern_type', 'none'] : []), '-i', file,
    '-frames:v', '1', '-vf', 'scale=160:112:force_original_aspect_ratio=decrease',
    '-threads', '1', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
  ], { timeout: 8000, windowsHide: true, encoding: 'buffer', maxBuffer: 128 * 1024 });
  return stdout.toString('base64');
}

// 仅对当前项目报告里的显式链接开放额外交付目录，不修改派单、文件登记或审核的项目边界。
export function reportProject(project: ProjectInfo | undefined, dataDir: string) {
  if (!project || project.isSystem || project.isOutsideProject) return project;
  const config = path.join(dataDir, 'report-media-roots.json');
  if (!fs.existsSync(config)) return project;
  try {
    const roots: unknown = JSON.parse(fs.readFileSync(config, 'utf8'));
    if (!roots || typeof roots !== 'object' || !Object.hasOwn(roots, project.id)) return project;
    const dir = (roots as Record<string, unknown>)[project.id];
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir) ||
        path.resolve(dir) === path.parse(dir).root || !fs.statSync(dir).isDirectory()) return project;
    const real = fs.realpathSync.native(dir);
    if (path.relative(path.resolve(dir), real) !== '') return project;
    return { ...project, folderPaths: [...project.folderPaths, real] };
  } catch {
    return project;
  }
}

export async function reportAttachment(project: ProjectInfo | undefined, body: string, index: number,
  action: 'thumbnail' | 'attachment', offset?: number, fingerprint?: string) {
  const link = reportAttachments(body)[index];
  if (!link) throw new Error('本轮答复未引用该媒体');
  const meta = inspect(project, link.file, m => m);
  if (action === 'thumbnail') {
    const data = await thumbnail(meta.file, meta.mime);
    if (inspect(project, link.file, m => m.fingerprint) !== meta.fingerprint) throw new Error('媒体已变化，请刷新');
    return { data };
  }
  if (offset === undefined) {
    return { attachment: { mime: meta.mime, bytes: meta.bytes, fingerprint: meta.fingerprint } };
  }
  return inspect(project, link.file, (m, fd) => {
    if (m.fingerprint !== fingerprint) throw new Error('媒体已变化，请重新打开');
    if (offset >= m.bytes) throw new Error('媒体读取位置越界');
    const buf = Buffer.alloc(Math.min(384 * 1024, m.bytes - offset));
    if (fs.readSync(fd, buf, 0, buf.length, offset) !== buf.length) throw new Error('媒体读取不完整');
    return { data: buf.toString('base64') };
  });
}

export function prepareMedia(project: ProjectInfo | undefined, input: ArtifactInput) {
  return inspect(project, input.path, (meta) => {
    if (input.type && !meta.mime.startsWith(input.type + '/')) throw new Error('成果类型不符');
    return { ...meta, title: input.title || path.basename(meta.file), version: input.version, requiresReview: input.requiresReview !== false };
  });
}

export function registerMedia(store: LedgerStore, ticket: TicketRecord, conversationId: string,
  input: ReturnType<typeof prepareMedia>, candidate = false) {
  const db = store.raw;
  const args = [ticket.id, conversationId, input.file, input.fingerprint] as const;
  const row = db.prepare('SELECT id,state FROM media_reviews WHERE ticket_id=? AND conversation_id=? AND file_path=? AND fingerprint=?').get(...args);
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

export async function mediaAction(store: LedgerStore, projects: readonly ProjectInfo[], args: Exclude<MediaRequest, {action:'openChat'}>, brainDir: string): Promise<MediaResponse> {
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
  const read = (offset: number, length: number) => inspect(project, file, (meta, fd) => {
    if (meta.fingerprint !== source.fingerprint) throw new Error('文件已被覆盖，请让原会话用新版本重新上报');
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
    const { stdout } = await run('ffprobe', ['-v','error','-protocol_whitelist','file',
      '-f',item.mime === 'video/webm' ? 'matroska' : 'mov','-select_streams','v:0',
      '-read_intervals','%+#10000','-show_entries','packet=pts_time','-of','csv=p=0',file],
      { timeout: 8000, windowsHide: true, maxBuffer: 512 * 1024 });
    const times = stdout.split(/\r?\n/).map(parseFloat).filter(Number.isFinite).sort((a,b) => a-b);
    const start = times[0] ?? 0;
    return { frames: times.map((t) => t - start) };
  }
  if (args.action === 'open') {
    read(0, 1);
    await openLocalMedia(file);
    return {};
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
