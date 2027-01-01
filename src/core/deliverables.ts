import fs from 'node:fs';
import path from 'node:path';
import { assertLocalPath, isInsideAllowedRoots, normalizeAllowedRoots, withPreviewFileErrors } from './media.js';
import { fileKey, macFilePattern, reportAttachments } from './media-links.js';
import { isMacLocalPath } from './mac-media.js';
import { decodeFileUriToPath } from './paths.js';
import type {
  AuditEvidence,
  CompletionStatus,
  DeliverableItem,
  DeliverableKind,
  DeliverableReviewRecord,
  DocPreviewPayload,
  ReportRecord,
  StructuredResultDigest,
  TextResultDecision,
  TicketStage,
} from './types.js';

const DOCUMENT_EXT_RE = /\.(?:md|mdx|txt|html?|csv|json|log|ya?ml|pdf|docx?|xlsx?|pptx?)$/i;
const PREVIEWABLE_DOC_EXT_RE = /\.(?:md|mdx|txt|csv|json|log|ya?ml)$/i;
const ARTIFACT_EXT_RE = /\.(?:bin|exe|msi|apk|zip|tar|gz|7z|whl|vsix|hex|elf)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm)$/i;
const MAX_DELIVERABLES = 24;
const MAX_CODE_DELIVERABLES = 12;
const MAX_DOC_PREVIEW_BYTES = 128 * 1024;

function normalizeLocalFileRef(raw: string): string | null {
  try {
    const decoded = decodeFileUriToPath(raw);
    if (process.platform === 'darwin' && !isMacLocalPath(decoded)) return null;
    const file = path.normalize(decoded);
    if (
      !path.isAbsolute(file) ||
      /^[\\/]{2}/.test(file) ||
      /[:\x00-\x1f<>"|?*\u202a-\u202e\u2066-\u2069]/.test(file.replace(/^[a-z]:[\\/]/i, '')) ||
      file.split(/[\\/]/).includes('..')
    ) {
      return null;
    }
    return file;
  } catch {
    return null;
  }
}

// 从答复正文与轨迹改动文件中统一抽取全类型交付物（图片/视频/文档/产物/代码），绝不遍历目录。
export function extractReportDeliverables(
  body: string,
  modifiedFiles: readonly string[] = [],
  reviews: readonly DeliverableReviewRecord[] = [],
): readonly DeliverableItem[] {
  const reviewByKey = new Map<string, DeliverableReviewRecord>();
  const reviewByName = new Map<string, DeliverableReviewRecord>();
  for (const r of reviews) {
    if (!reviewByKey.has(r.targetKey)) reviewByKey.set(r.targetKey, r);
    const nKey = r.targetName.toLowerCase();
    if (!reviewByName.has(nKey)) reviewByName.set(nKey, r);
  }

  const out: DeliverableItem[] = [];
  const seen = new Set<string>();

  const rawItems: Array<Omit<DeliverableItem, 'review'>> = [];

  // 1. 图片与视频（复用 reportAttachments 保持 index 与缩略图/原件接口完全一致）
  const mediaLinks = reportAttachments(body);
  mediaLinks.forEach((link, idx) => {
    const normKey = fileKey(link.file);
    if (seen.has(normKey)) return;
    seen.add(normKey);
    const kind: DeliverableKind = VIDEO_EXT_RE.test(link.name) ? 'video' : 'image';
    rawItems.push({
      key: `${kind}:${idx}:${link.name}`,
      kind,
      name: link.name,
      path: link.file,
      attachmentIndex: idx,
    });
  });

  // 2. 文档与构建产物路径
  const docOrArtPattern =
    /(?:^|[\s(<\x60"'：])((?:file:\/\/\/(?:[a-z](?::|%3a)[\\/])?|[a-z]:[\\/])[^<>"|\r\n\x60*?]{1,512}?\.(?:md|mdx|txt|html?|csv|json|log|ya?ml|pdf|docx?|xlsx?|pptx?|bin|exe|msi|apk|zip|tar|gz|7z|whl|vsix|hex|elf))(?=$|[>\s)\]，。；、,;！"'\x60])/gi;
  const mac = process.platform === 'darwin';
  for (const match of body.matchAll(mac ? macFilePattern : docOrArtPattern)) {
    if (rawItems.length >= MAX_DELIVERABLES) break;
    const target = mac ? match[2]! : match[1]!;
    if (mac && !DOCUMENT_EXT_RE.test(target) && !ARTIFACT_EXT_RE.test(target)) continue;
    const normalized = normalizeLocalFileRef(target);
    if (!normalized) continue;
    const normKey = fileKey(normalized);
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    const name = path.basename(normalized);
    const kind: DeliverableKind = DOCUMENT_EXT_RE.test(name)
      ? 'document'
      : ARTIFACT_EXT_RE.test(name)
        ? 'artifact'
        : 'document';
    rawItems.push({
      key: `${kind}:${normKey}`,
      kind,
      name,
      path: normalized,
    });
  }

  // 3. 轨迹中修改过的代码/配置文件（去重后作为 code 交付物列出）
  let codeCount = 0;
  for (const mod of modifiedFiles) {
    if (codeCount >= MAX_CODE_DELIVERABLES || rawItems.length >= MAX_DELIVERABLES + MAX_CODE_DELIVERABLES) break;
    const trimmed = mod.trim();
    if (!trimmed) continue;
    const normKey = fileKey(trimmed);
    if (seen.has(normKey)) continue;
    seen.add(normKey);
    codeCount += 1;
    const name = path.basename(trimmed);
    rawItems.push({
      key: `code:${normKey}`,
      kind: 'code',
      name,
      path: trimmed,
    });
  }

  const nameCounts = new Map<string, number>();
  for (const item of rawItems) {
    const nKey = item.name.toLowerCase();
    nameCounts.set(nKey, (nameCounts.get(nKey) ?? 0) + 1);
  }
  // 优先按精确 targetKey 匹配；仅当文件名在当前报告中唯一时才允许按文件名兼容历史记录，杜绝同名跨目录串台。
  for (const item of rawItems) {
    const nKey = item.name.toLowerCase();
    const review = reviewByKey.get(item.key) ?? (nameCounts.get(nKey) === 1 ? reviewByName.get(nKey) : undefined) ?? null;
    out.push({ ...item, review });
  }

  return out;
}

export function countDeliverablesByKind(
  items: readonly DeliverableItem[],
): Readonly<Record<DeliverableKind, number>> {
  const counts: Record<DeliverableKind, number> = {
    image: 0,
    video: 0,
    document: 0,
    code: 0,
    artifact: 0,
  };
  for (const item of items) counts[item.kind] += 1;
  return counts;
}

const VALID_COMPLETION_STATUS = new Set<CompletionStatus>([
  'completed',
  'completed_with_pending',
  'partial',
  'needs_decision',
  'failed',
]);

function normalizeStringArray(raw: unknown, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.replace(/\s+/g, ' ').trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed.slice(0, 180));
    if (out.length >= maxLen) break;
  }
  return out;
}

// 稳健解析轻量模型输出的结构化整理 JSON（兼容 ```json 围栏或前后夹杂简短说明）。
export function parseStructuredDigest(rawText: string, model?: string): StructuredResultDigest | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? (() => {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    return start >= 0 && end > start ? trimmed.slice(start, end + 1) : '';
  })();
  if (!candidate) return null;
  try {
    const obj = JSON.parse(candidate) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const statusRaw = typeof obj.completionStatus === 'string' ? obj.completionStatus.trim() : '';
    const headlineRaw = typeof obj.headline === 'string' ? obj.headline.replace(/\s+/g, ' ').trim() : '';
    const completed = normalizeStringArray(obj.completed, 5);
    const pending = normalizeStringArray(obj.pending, 4);
    const nextDecision =
      typeof obj.nextDecision === 'string' && obj.nextDecision.trim()
        ? obj.nextDecision.replace(/\s+/g, ' ').trim().slice(0, 180)
        : null;
    const decisionOptions = normalizeStringArray(obj.decisionOptions, 3);
    // 完成状态缺失或非法时采取保守兜底，绝不误标为 completed。
    const completionStatus: CompletionStatus = VALID_COMPLETION_STATUS.has(statusRaw as CompletionStatus)
      ? (statusRaw as CompletionStatus)
      : nextDecision
        ? 'needs_decision'
        : pending.length > 0
          ? 'completed_with_pending'
          : 'partial';
    if (!headlineRaw && completed.length === 0) return null;
    return {
      completionStatus,
      headline: (headlineRaw || completed[0] || '已完成本轮处理').slice(0, 100),
      completed,
      pending,
      nextDecision,
      ...(decisionOptions.length > 0 ? { decisionOptions } : {}),
      ...(model ? { model } : {}),
      source: 'llm',
    };
  } catch {
    return null;
  }
}

// 零 Token 确定性兜底摘要：优先使用 Worker 主动汇报，其次使用结论摘录与客观证据，不截取开头寒暄。
export function deriveHeuristicDigest(params: {
  readonly excerpt: string;
  readonly needsAction: boolean;
  readonly actionNeeded?: string | null;
  readonly decision?: TextResultDecision | null;
  readonly report?: ReportRecord | null;
  readonly evidence?: AuditEvidence | null;
  readonly ticketStage?: TicketStage | null;
}): StructuredResultDigest {
  const { excerpt, needsAction, actionNeeded, decision, report, evidence, ticketStage } = params;
  const approved = ticketStage === 'completed' || decision === 'approved' || decision === 'replied';
  const rejected = decision === 'rejected';
  if (report) {
    const hasPending = report.pendingExternal.length > 0;
    const status: CompletionStatus = approved
      ? 'completed'
      : rejected
        ? 'partial'
        : report.kind === 'blocked' || report.kind === 'failed'
          ? 'failed'
          : report.kind === 'waiting'
            ? 'needs_decision'
            : hasPending
              ? 'completed_with_pending'
              : report.kind === 'ready'
                ? 'completed'
                : 'partial';
    return {
      completionStatus: status,
      headline: report.summary.replace(/\s+/g, ' ').trim().slice(0, 100) || excerpt.slice(0, 100),
      completed: report.verifiedOffline.slice(0, 4),
      pending: report.pendingExternal.slice(0, 4),
      nextDecision:
        approved || rejected
          ? null
          : report.nextStep || (needsAction ? actionNeeded?.trim() || '请确认是否验收通过或继续调整' : null),
      source: 'worker_report',
      updatedAt: report.createdAt,
    };
  }

  let status: CompletionStatus = approved
    ? 'completed'
    : rejected
      ? 'partial'
      : needsAction
        ? 'needs_decision'
        : 'completed';
  if (!approved && !rejected) {
    if (evidence?.suggestedVerdict === 'failed' || evidence?.suggestedVerdict === 'contradiction') {
      status = 'failed';
    } else if (evidence?.suggestedVerdict === 'pass_with_pending') {
      status = 'completed_with_pending';
    } else if (evidence?.suggestedVerdict === 'incomplete') {
      status = 'partial';
    }
  }

  const completed: string[] = [];
  if (evidence && evidence.modifiedFiles.length > 0) {
    completed.push(`修改 ${evidence.modifiedFiles.length} 个文件`);
  }
  if (evidence && evidence.commands.length > 0) {
    const failed = evidence.commands.filter((c) => c.isError || (c.exitCode !== null && c.exitCode !== 0)).length;
    completed.push(`执行 ${evidence.commands.length} 条命令${failed > 0 ? `（${failed} 条异常）` : '（全部通过）'}`);
  }
  const cleanExcerpt = excerpt.replace(/\s+/g, ' ').trim();
  const headline = cleanExcerpt.slice(0, 100) || completed.join(' · ') || '已完成本轮输出';
  if (completed.length === 0 && cleanExcerpt) completed.push(cleanExcerpt.slice(0, 160));

  return {
    completionStatus: status,
    headline,
    completed,
    pending: evidence?.claimRisks?.slice(0, 3) ?? [],
    nextDecision:
      approved || rejected
        ? null
        : needsAction
          ? actionNeeded?.trim() || '原答复末尾包含待确认事项，请展开完整原文查看'
          : null,
    source: 'heuristic',
  };
}

export function isPreviewableDocumentPath(filePath: string): boolean {
  return PREVIEWABLE_DOC_EXT_RE.test(filePath);
}

// 安全只读预览本地文本类文档（最多 128 KiB），校验项目/白名单授权目录并拒绝二进制内容。
export function readLocalDocumentPreview(
  filePath: string,
  allowedRoots: readonly string[] = [],
): DocPreviewPayload {
  const normalized = normalizeLocalFileRef(filePath);
  if (!normalized || !PREVIEWABLE_DOC_EXT_RE.test(normalized)) {
    throw new Error('仅支持预览本地 Markdown/文本/JSON/CSV/YAML/日志文档');
  }
  assertLocalPath(normalized);
  return withPreviewFileErrors(() => readCheckedDocument(normalized, allowedRoots), '未找到文档文件，请确认文件没有移动或删除');
}

function readCheckedDocument(normalized: string, allowedRoots: readonly string[]): DocPreviewPayload {
  const real = fs.realpathSync.native(normalized);
  assertLocalPath(real);
  const roots = normalizeAllowedRoots(allowedRoots);
  if (!isInsideAllowedRoots(real, roots)) {
    throw new Error('文档位于项目与白名单授权目录之外，已拒绝内置预览（请用系统打开查看）');
  }
  if (!PREVIEWABLE_DOC_EXT_RE.test(real)) {
    throw new Error('文档真实路径扩展名不支持只读预览');
  }
  const fd = fs.openSync(real, 'r');
  try {
    const statBefore = fs.fstatSync(fd, { bigint: true });
    if (!statBefore.isFile() || statBefore.nlink !== 1n || fs.realpathSync.native(real) !== real) {
      throw new Error('文档路径不是独立的普通文件或已发生链接切换');
    }
    const totalBytes = Number(statBefore.size);
    const toRead = Math.min(totalBytes, MAX_DOC_PREVIEW_BYTES);
    const buf = Buffer.alloc(toRead);
    const got = fs.readSync(fd, buf, 0, toRead, 0);
    const statAfter = fs.fstatSync(fd, { bigint: true });
    if (
      statAfter.dev !== statBefore.dev ||
      statAfter.ino !== statBefore.ino ||
      statAfter.size !== statBefore.size ||
      statAfter.mtimeNs !== statBefore.mtimeNs ||
      statAfter.ctimeNs !== statBefore.ctimeNs
    ) {
      throw new Error('文档在读取期间发生变化，请重试预览');
    }
    const slice = buf.subarray(0, got);
    if (slice.includes(0)) {
      throw new Error('检测到二进制内容，不支持纯文本预览');
    }
    return {
      name: path.basename(real),
      text: slice.toString('utf8'),
      truncated: totalBytes > MAX_DOC_PREVIEW_BYTES,
      bytes: totalBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}
