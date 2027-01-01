import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { mediaToolPath } from './mac-media.js';
import { createVerifiedVisualMediaSnapshot, type VerifiedVisualMediaSnapshot } from './media.js';
import type { DeliverableKind, MessageAttachmentInput } from './types.js';

const run = promisify(execFile);
const MAX_VISUAL_INPUTS = 5;
const MAX_IMAGE_BUFFER_BYTES = 2 * 1024 * 1024;

export interface VisualAuditTarget {
  readonly key: string;
  readonly name: string;
  readonly path: string;
  readonly kind: 'image' | 'video';
  readonly expectedFingerprint?: string | null;
  readonly reportSnapshot?: { readonly files: string | null; readonly index: number } | null;
}

export interface PreparedVisualInput {
  readonly key: string;
  readonly name: string;
  readonly kind: 'image' | 'video';
  readonly fingerprint?: string;
  readonly attachment: MessageAttachmentInput;
  readonly frameTimestampsSec?: readonly number[];
  readonly durationSec?: number;
}

export interface UnavailableVisualInput {
  readonly key: string;
  readonly name: string;
  readonly kind: DeliverableKind;
  readonly reason: string;
}

export interface VisualAuditDeps {
  readonly allowedRoots?: readonly string[];
  readonly createSnapshot?: (target: VisualAuditTarget) => VerifiedVisualMediaSnapshot;
  readonly inspectMedia?: (
    target: VisualAuditTarget,
  ) => { readonly real: string; readonly mime: string; readonly fingerprint: string };
  readonly probeDurationSec?: (file: string, mime: string) => Promise<number | null>;
  readonly extractImageJpeg?: (file: string, mime: string) => Promise<Buffer>;
  readonly extractVideoSheetJpeg?: (
    file: string,
    mime: string,
    durationSec: number | null,
  ) => Promise<{ readonly jpeg: Buffer; readonly timestampsSec: readonly number[] }>;
}

// 计算精确目标采样时间点：短片按可用时长缩减帧数，长片取 6 个均分中点并逐点定位抽帧，避免黑格与时间漂移。
export function computeVideoSampleTimestamps(durationSec: number | null): number[] {
  if (!durationSec || !Number.isFinite(durationSec) || durationSec <= 0.3) {
    return [0];
  }
  const frameCount = durationSec <= 1.5 ? Math.min(6, Math.max(1, Math.round(durationSec * 2))) : 6;
  const maxSafeTs = Math.max(0, durationSec - 0.05);
  return Array.from({ length: frameCount }, (_, i) => {
    const raw = ((i + 0.5) / frameCount) * durationSec;
    return Number(Math.min(maxSafeTs, Math.max(0, raw)).toFixed(2));
  });
}

async function defaultProbeDurationSec(file: string, mime: string): Promise<number | null> {
  const format = mime === 'video/webm' ? 'matroska' : 'mov';
  const { stdout } = await run(
    mediaToolPath('ffprobe'),
    [
      '-v', 'error',
      '-protocol_whitelist', 'file',
      '-f', format,
      '-show_entries', 'format=duration',
      '-of', 'csv=p=0',
      file,
    ],
    { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 },
  );
  const parsed = Number.parseFloat(String(stdout).trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function defaultExtractImageJpeg(file: string, mime: string): Promise<Buffer> {
  const format = mime === 'image/gif' ? 'gif' : 'image2';
  const { stdout } = await run(
    mediaToolPath('ffmpeg'),
    [
      '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
      '-f', format, ...(format === 'image2' ? ['-pattern_type', 'none'] : []),
      '-i', file,
      '-frames:v', '1',
      '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease',
      '-q:v', '4',
      '-threads', '1',
      '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ],
    { timeout: 10000, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_IMAGE_BUFFER_BYTES },
  );
  if (!stdout.length) throw new Error('未能解码图片');
  return stdout;
}

// 逐时间点精确 seek 抽帧并按真实有效帧数排布（1 帧直接返回，2 帧 2x1，3-4 帧 2x2，5-6 帧 3x2），杜绝黑格与重复时间戳。
async function defaultExtractVideoSheetJpeg(
  file: string,
  mime: string,
  durationSec: number | null,
): Promise<{ readonly jpeg: Buffer; readonly timestampsSec: readonly number[] }> {
  const format = mime === 'video/webm' ? 'matroska' : 'mov';
  const targets = computeVideoSampleTimestamps(durationSec);
  const frames: Array<{ readonly buf: Buffer; readonly ts: number }> = [];
  const seenHashes = new Set<string>();

  for (const ts of targets) {
    try {
      const { stdout } = await run(
        mediaToolPath('ffmpeg'),
        [
          '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
          ...(ts > 0 ? ['-ss', ts.toFixed(2)] : []),
          '-f', format, '-i', file,
          '-frames:v', '1',
          '-vf', 'scale=480:320:force_original_aspect_ratio=decrease',
          '-q:v', '4',
          '-threads', '1',
          '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
        ],
        { timeout: 10000, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_IMAGE_BUFFER_BYTES },
      );
      if (!stdout.length) continue;
      const hash = createHash('sha256').update(stdout).digest('hex');
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      frames.push({ buf: stdout, ts });
    } catch {
      // 跳过无法解码的时间点，最终仅保留真实有效帧。
    }
  }

  if (frames.length === 0) throw new Error('未能抽取任何有效视频关键帧');
  if (frames.length === 1) {
    return { jpeg: frames[0]!.buf, timestampsSec: [frames[0]!.ts] };
  }

  const cols = frames.length <= 4 ? 2 : 3;
  const rows = frames.length === 2 ? 1 : 2;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-sheet-'));
  try {
    frames.forEach((f, idx) => {
      const name = `f_${String(idx + 1).padStart(2, '0')}.jpg`;
      fs.writeFileSync(path.join(tmpDir, name), f.buf);
    });
    const { stdout } = await run(
      mediaToolPath('ffmpeg'),
      [
        '-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-threads', '1',
        '-f', 'image2', '-i', 'f_%02d.jpg',
        '-vf', `scale=480:320:force_original_aspect_ratio=decrease,pad=480:320:(ow-iw)/2:(oh-ih)/2,tile=${cols}x${rows}`,
        '-frames:v', '1',
        '-q:v', '4',
        '-threads', '1',
        '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
      ],
      { cwd: tmpDir, timeout: 12000, windowsHide: true, encoding: 'buffer', maxBuffer: MAX_IMAGE_BUFFER_BYTES },
    );
    if (!stdout.length) throw new Error('未能合成视频关键帧宫格图');
    return { jpeg: stdout, timestampsSec: frames.map((f) => f.ts) };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function friendlyVisualError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return '未找到 FFmpeg/FFprobe 或文件缺失，无法执行视觉先审';
  return err instanceof Error ? err.message : String(err);
}

// 为独立审核会话准备压缩图片和精确视频关键帧图；未授权/变更/失败项一律如实落入 unavailable，绝不伪造“已看图”。
export async function prepareVisualAuditInputs(
  targets: readonly VisualAuditTarget[],
  deps: VisualAuditDeps = {},
): Promise<{
  readonly prepared: readonly PreparedVisualInput[];
  readonly unavailable: readonly UnavailableVisualInput[];
}> {
  const prepared: PreparedVisualInput[] = [];
  const unavailable: UnavailableVisualInput[] = [];
  const selected = targets.slice(0, MAX_VISUAL_INPUTS);
  const probe = deps.probeDurationSec ?? defaultProbeDurationSec;
  const extractImg = deps.extractImageJpeg ?? defaultExtractImageJpeg;
  const extractSheet = deps.extractVideoSheetJpeg ?? defaultExtractVideoSheetJpeg;
  const snapshotFactory =
    deps.createSnapshot ??
    (deps.inspectMedia
      ? (target: VisualAuditTarget) => {
          const info = deps.inspectMedia!(target);
          return {
            snapshotPath: info.real,
            real: info.real,
            mime: info.mime,
            bytes: 0,
            fingerprint: info.fingerprint,
            cleanup: () => {},
          };
        }
      : (target: VisualAuditTarget) =>
          createVerifiedVisualMediaSnapshot(target.path, {
            allowedRoots: deps.allowedRoots ?? [],
            expectedFingerprint: target.expectedFingerprint,
            reportSnapshot: target.reportSnapshot,
          }));

  for (const target of selected) {
    let snapshot: VerifiedVisualMediaSnapshot | null = null;
    try {
      snapshot = snapshotFactory(target);
      const { snapshotPath, mime, fingerprint } = snapshot;
      if (target.kind === 'image') {
        const jpeg = await extractImg(snapshotPath, mime);
        prepared.push({
          key: target.key,
          name: target.name,
          kind: 'image',
          fingerprint,
          attachment: {
            name: `audit_${prepared.length + 1}_${target.name.replace(/\.[^.]+$/, '')}.jpg`,
            mimeType: 'image/jpeg',
            dataBase64: jpeg.toString('base64'),
            sizeBytes: jpeg.length,
          },
        });
      } else {
        const durationSec = await probe(snapshotPath, mime).catch(() => null);
        const { jpeg, timestampsSec } = await extractSheet(snapshotPath, mime, durationSec);
        prepared.push({
          key: target.key,
          name: target.name,
          kind: 'video',
          fingerprint,
          durationSec: durationSec ?? undefined,
          frameTimestampsSec: timestampsSec,
          attachment: {
            name: `audit_${prepared.length + 1}_${target.name.replace(/\.[^.]+$/, '')}_sheet.jpg`,
            mimeType: 'image/jpeg',
            dataBase64: jpeg.toString('base64'),
            sizeBytes: jpeg.length,
          },
        });
      }
    } catch (err) {
      unavailable.push({
        key: target.key,
        name: target.name,
        kind: target.kind,
        reason: friendlyVisualError(err),
      });
    } finally {
      snapshot?.cleanup();
    }
  }

  for (const extra of targets.slice(MAX_VISUAL_INPUTS)) {
    unavailable.push({
      key: extra.key,
      name: extra.name,
      kind: extra.kind,
      reason: `超出单次视觉先审上限（最多 ${MAX_VISUAL_INPUTS} 项），待人工目视复核`,
    });
  }

  return { prepared, unavailable };
}

// 生成双场景视觉先审提示段落：如实标明实际抽帧数与静态关键帧抽查边界。
export function buildVisualAuditPromptSection(
  prepared: readonly PreparedVisualInput[],
  unavailable: readonly UnavailableVisualInput[],
): string {
  if (prepared.length === 0 && unavailable.length === 0) return '';
  const lines: string[] = [
    ``,
    `## 图片与视频视觉先审要求（重要）`,
    `请先识别每个附件的场景类型（\`character\` 人物/写实画面 vs \`graphic\` 常规配图/UI/图表/海报），再严格按对应标准核验：`,
    `- **人物 / 写实 / 视频关键帧（\`character\`）**：优先检查明显生成瑕疵——多手、多脚、多指/少指/手指粘连融合、双臂或关节连接违背解剖、物体穿模/悬浮、五官崩坏/斜视重影、视频跨帧换脸/背景撕裂闪烁；发现问题必须标出所在区域与对应帧时间点。`,
    `- **常规配图 / UI / 图表 / 文档截图（\`graphic\`）**：**不要误判非写实风格为瑕疵**，重点检查图文逻辑/数据关系是否自洽、中英文字体是否清晰无乱码/错别字/伪字、对齐/遮挡/裁切/留白与对比度是否合格。`,
    `- **诚实边界**：视频仅随附静态抽帧，不能代替连续运动流畅度与闪烁验收；如果你当前模型无法真正看到所附图像，请将该项 \`status\` 设为 \`"visual_unavailable"\` 并如实说明，严禁编造“画面正常”。`,
  ];

  if (prepared.length > 0) {
    lines.push(``, `### 本次随附可审视觉材料（共 ${prepared.length} 项）`);
    for (const item of prepared) {
      if (item.kind === 'video') {
        const count = item.frameTimestampsSec?.length ?? 0;
        const tsText = count > 0
          ? `实际有效 ${count} 帧（${item.frameTimestampsSec!.map((t) => `${t}s`).join(' / ')}）`
          : '静态关键帧';
        lines.push(`- targetKey=\`${item.key}\` · 视频 \`${item.name}\`（${tsText}${item.durationSec ? `，总长 ${item.durationSec.toFixed(1)}s` : ''}）· 附件 \`${item.attachment.name}\``);
      } else {
        lines.push(`- targetKey=\`${item.key}\` · 图片 \`${item.name}\` · 附件 \`${item.attachment.name}\``);
      }
    }
  }
  if (unavailable.length > 0) {
    lines.push(``, `### 未能自动抽帧/压缩或未授权的项（严禁伪造为已目视通过）`);
    for (const u of unavailable) {
      lines.push(`- targetKey=\`${u.key}\` · \`${u.name}\`：${u.reason}`);
    }
  }
  lines.push(
    ``,
    `调用 \`ticket_audit_evidence\` 时，请一并传入 \`deliverableReviews\` 数组，每项包含：`,
    `\`{ targetKey, targetName, kind: "image"|"video", sceneType: "character"|"graphic"|"document", status: "pass"|"warning"|"defect"|"visual_unavailable", summary, issues: [{ severity: "high"|"medium"|"low", location?, detail, suggestion? }] }\`；如发现 \`defect\`，请将整体 \`recommendation\` 设为 \`"revise"\` 或 \`"needs_human"\`。`,
  );
  return lines.join('\n');
}
