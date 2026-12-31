import fs from 'node:fs';
import { mediaReply } from './media-links.js';
import type {
  AuditEvidence,
  AuditVerdict,
  CommandEvidence,
  ConversationDispatchLink,
  ConversationMessageItem,
  ConversationProjectTag,
  DispatchLinkKind,
  ErrorEvidence,
  LiveActionSnapshot,
  TranscriptCursorRecord,
  TranscriptStep,
  TranscriptToolCall,
} from './types.js';
import { classifyModifiedFile } from './audit-risk.js';
import { parseAntigravityTimestamp } from './paths.js';

export interface IncrementalReadResult {
  readonly fileExists: boolean;
  readonly reset: boolean;
  readonly newSteps: readonly TranscriptStep[];
  readonly nextCursor: TranscriptCursorRecord;
}

export interface TailSummary {
  readonly fileExists: boolean;
  readonly lastStepIndex: number;
  readonly lastToolName: string | null;
  readonly lastError: string | null;
  readonly lastAssistantReply: string;
  readonly hasCommandRun: boolean;
}

const DEFAULT_STALL_THRESHOLD_SEC = 180;

// 解包 Antigravity transcript 中双重 JSON 编码的工具参数值
export function unwrapTranscriptArg(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  const first = trimmed[0];
  const looksJson =
    first === '"' ||
    first === '{' ||
    first === '[' ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d+(\.\d+)?$/.test(trimmed);
  if (!looksJson) return val;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return val;
  }
}

function unwrapArgsObject(rawArgs: unknown): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
    out[k] = unwrapTranscriptArg(v);
  }
  return out;
}

// 解析单行 transcript JSONL（损坏行返回 null，不中断整体解析）
export function parseTranscriptLine(line: string): TranscriptStep | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  if (typeof obj.type !== 'string' || typeof obj.step_index !== 'number') {
    return null;
  }

  const createdAt = typeof obj.created_at === 'string' ? obj.created_at : '';
  const toolCallsRaw = Array.isArray(obj.tool_calls) ? obj.tool_calls : undefined;
  const toolCalls: TranscriptToolCall[] | undefined = toolCallsRaw
    ? toolCallsRaw
        .filter((tc): tc is Record<string, unknown> => Boolean(tc && typeof tc === 'object'))
        .map((tc) => ({
          name: String(tc.name ?? ''),
          args: unwrapArgsObject(tc.args),
        }))
        .filter((tc) => tc.name.length > 0)
    : undefined;

  const truncatedFields = Array.isArray(obj.truncated_fields)
    ? obj.truncated_fields.filter((f): f is string => typeof f === 'string')
    : undefined;

  return {
    stepIndex: obj.step_index,
    source: typeof obj.source === 'string' ? obj.source : '',
    type: obj.type,
    status: typeof obj.status === 'string' ? obj.status : '',
    createdAt,
    createdMs: parseAntigravityTimestamp(createdAt),
    ...(typeof obj.content === 'string' ? { content: obj.content } : {}),
    ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
    ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
    ...(typeof obj.input_tokens === 'number' ? { inputTokens: obj.input_tokens } : {}),
    ...(typeof obj.cache_read_tokens === 'number'
      ? { cacheReadTokens: obj.cache_read_tokens }
      : {}),
    ...(typeof obj.output_tokens === 'number' ? { outputTokens: obj.output_tokens } : {}),
    ...(typeof obj.thinking === 'string' ? { thinking: obj.thinking } : {}),
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
    ...(truncatedFields && truncatedFields.length > 0 ? { truncatedFields } : {}),
  };
}

function emptyCursor(conversationId: string): TranscriptCursorRecord {
  return {
    conversationId,
    byteOffset: 0,
    fileSize: 0,
    mtimeMs: 0,
    lastStepIndex: -1,
    lastToolName: null,
    lastToolSummary: null,
    lastStepAt: null,
    snapshot: null,
  };
}

// 增量字节尾读 transcript.jsonl：未以 \n 结尾的半行绝不推进游标，文件缩小时自动归零
export function readTranscriptIncremental(
  filePath: string,
  prevCursor: TranscriptCursorRecord | null,
  conversationId: string,
): IncrementalReadResult {
  const baseCursor = prevCursor ?? emptyCursor(conversationId);
  if (!fs.existsSync(filePath)) {
    return {
      fileExists: false,
      reset: false,
      newSteps: [],
      nextCursor: baseCursor,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return {
      fileExists: false,
      reset: false,
      newSteps: [],
      nextCursor: baseCursor,
    };
  }

  const mtimeMs = Math.trunc(stat.mtimeMs);
  if (
    prevCursor &&
    prevCursor.fileSize === stat.size &&
    prevCursor.mtimeMs === mtimeMs &&
    prevCursor.byteOffset === stat.size
  ) {
    return {
      fileExists: true,
      reset: false,
      newSteps: [],
      nextCursor: prevCursor,
    };
  }

  const reset = !prevCursor || stat.size < prevCursor.byteOffset;
  const startOffset = reset ? 0 : prevCursor.byteOffset;
  const bytesToRead = stat.size - startOffset;

  if (bytesToRead <= 0) {
    return {
      fileExists: true,
      reset,
      newSteps: [],
      nextCursor: {
        ...baseCursor,
        byteOffset: startOffset,
        fileSize: stat.size,
        mtimeMs,
      },
    };
  }

  const buf = Buffer.allocUnsafe(bytesToRead);
  let totalRead = 0;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    while (totalRead < bytesToRead) {
      const n = fs.readSync(fd, buf, totalRead, bytesToRead - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略文件描述符关闭异常
      }
    }
  }

  const slice = totalRead === bytesToRead ? buf : buf.subarray(0, totalRead);
  const lastNewlineIdx = slice.lastIndexOf(0x0a);

  // 末尾尚未落盘完整换行符时保持游标原地不动，待下次轮询再解析完整行
  if (lastNewlineIdx === -1) {
    return {
      fileExists: true,
      reset,
      newSteps: [],
      nextCursor: {
        ...(reset ? emptyCursor(conversationId) : baseCursor),
        byteOffset: startOffset,
        fileSize: startOffset,
        mtimeMs: 0,
      },
    };
  }

  const completeText = slice.subarray(0, lastNewlineIdx + 1).toString('utf8');
  const nextByteOffset = startOffset + lastNewlineIdx + 1;
  const newSteps: TranscriptStep[] = [];
  for (const line of completeText.split(/\r?\n/)) {
    const step = parseTranscriptLine(line);
    if (step) newSteps.push(step);
  }

  const fullyConsumed = nextByteOffset === stat.size;
  const lastStep = newSteps[newSteps.length - 1];

  return {
    fileExists: true,
    reset,
    newSteps,
    nextCursor: {
      conversationId,
      byteOffset: nextByteOffset,
      fileSize: fullyConsumed ? stat.size : nextByteOffset,
      mtimeMs: fullyConsumed ? mtimeMs : 0,
      lastStepIndex: lastStep ? lastStep.stepIndex : reset ? -1 : baseCursor.lastStepIndex,
      lastToolName: reset ? null : baseCursor.lastToolName,
      lastToolSummary: reset ? null : baseCursor.lastToolSummary,
      lastStepAt: lastStep
        ? lastStep.createdAt || baseCursor.lastStepAt
        : reset
          ? null
          : baseCursor.lastStepAt,
      snapshot: reset ? null : baseCursor.snapshot,
    },
  };
}

function cleanUserRequestText(raw: string): string {
  const match = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  const body = match?.[1] ?? raw;
  return body.trim();
}

function summarizeToolCall(tc: TranscriptToolCall): string {
  const args = tc.args;
  const summaryArg = typeof args.toolSummary === 'string' ? args.toolSummary.trim() : '';
  if (summaryArg) return summaryArg;

  switch (tc.name) {
    case 'run_command': {
      const cmd = typeof args.CommandLine === 'string' ? args.CommandLine.trim() : '';
      return cmd ? `运行命令: ${cmd.slice(0, 72)}` : '运行终端命令';
    }
    case 'read_file': {
      const p = typeof args.Path === 'string' ? args.Path : '';
      return p ? `读取文件: ${p}` : '读取文件';
    }
    case 'edit_file':
    case 'write_file': {
      const p = typeof args.Path === 'string' ? args.Path : '';
      return p ? `修改文件: ${p}` : `执行 ${tc.name}`;
    }
    case 'update_focus': {
      const f = typeof args.focus === 'string' ? args.focus : '';
      return f || '更新阶段焦点';
    }
    default:
      return `调用 ${tc.name}`;
  }
}

// 从新增步骤与历史快照推导最新实时动作与 stall 静默告警
export function extractLiveActionSnapshot(
  conversationId: string,
  newSteps: readonly TranscriptStep[],
  prevSnapshot: LiveActionSnapshot | null,
  opts: {
    readonly isConversationActive?: boolean;
    readonly hostStatus?: string;
    readonly hostStepCount?: number;
    readonly hasActiveChild?: boolean;
    readonly nowMs?: number;
    readonly stallThresholdSec?: number;
  } = {},
): LiveActionSnapshot {
  const nowMs = opts.nowMs ?? Date.now();
  const thresholdSec = opts.stallThresholdSec ?? DEFAULT_STALL_THRESHOLD_SEC;

  let snapshot: LiveActionSnapshot = prevSnapshot ?? {
    conversationId,
    stepIndex: -1,
    stepType: '',
    toolName: null,
    summary: '等待步骤输出',
    status: 'IDLE',
    lastStepAt: null,
    lastStepMs: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    model: null,
    isStalled: false,
    silentSeconds: 0,
  };

  let pendingCalls: TranscriptToolCall[] = [];
  const background = new Set(prevSnapshot?.backgroundSteps);

  for (const step of newSteps) {
    // 后台工具启动后主会话还会继续写步骤，完成通知按本会话的任务号逐个消除。
    // 未收到结束通知的旧任务不能替新一轮提供存活证据。
    if (step.type === 'USER_INPUT') background.clear();
    if (step.type === 'GENERIC' && step.status === 'RUNNING' &&
        step.content?.includes(`Tool is running as a background task with task id: ${conversationId}/task-${step.stepIndex}`)) {
      background.add(step.stepIndex);
    } else if (step.type === 'SYSTEM_MESSAGE') {
      for (const m of (step.content ?? '').matchAll(/Task id "([\w-]+)\/task-(\d+)" (?:finished|failed|cancelled|canceled)\b/gi)) {
        if (m[1] === conversationId) background.delete(Number(m[2]));
      }
    }
    const lastStepMs = step.createdMs || snapshot.lastStepMs;
    const lastStepAt = step.createdAt || snapshot.lastStepAt;

    if (step.type === 'PLANNER_RESPONSE') {
      pendingCalls = step.toolCalls ? [...step.toolCalls] : [];
      const firstCall = pendingCalls[0];
      const summary = firstCall
        ? summarizeToolCall(firstCall)
        : step.content
          ? '生成阶段结论'
          : '模型思考中';
      snapshot = {
        ...snapshot,
        stepIndex: step.stepIndex,
        stepType: step.type,
        toolName: firstCall?.name ?? null,
        summary,
        status: step.status,
        lastStepAt,
        lastStepMs,
        inputTokens: step.inputTokens ?? snapshot.inputTokens,
        cacheReadTokens: step.cacheReadTokens ?? snapshot.cacheReadTokens,
        outputTokens: step.outputTokens ?? snapshot.outputTokens,
        model: step.model ?? snapshot.model,
      };
    } else if (step.type === 'GENERIC') {
      const matched = pendingCalls.shift();
      const toolName = matched?.name ?? snapshot.toolName;
      let summary = matched ? summarizeToolCall(matched) : snapshot.summary;
      if (step.status === 'ERROR' && step.error) {
        summary = `步骤异常: ${step.error.slice(0, 72)}`;
      } else if (!matched && step.content) {
        const exitMatch = step.content.match(/Command exited with code (\d+)\./);
        if (exitMatch) {
          summary = `命令完成 (exit ${exitMatch[1]})`;
        }
      }
      snapshot = {
        ...snapshot,
        stepIndex: step.stepIndex,
        stepType: step.type,
        toolName,
        summary,
        status: step.status,
        lastStepAt,
        lastStepMs,
      };
    } else if (step.type === 'USER_INPUT') {
      pendingCalls = [];
      const req = cleanUserRequestText(step.content ?? '');
      snapshot = {
        ...snapshot,
        stepIndex: step.stepIndex,
        stepType: step.type,
        toolName: null,
        summary: req ? `收到指令: ${req.slice(0, 64)}` : '收到用户输入',
        status: step.status,
        lastStepAt,
        lastStepMs,
      };
    } else {
      snapshot = {
        ...snapshot,
        stepIndex: step.stepIndex,
        stepType: step.type,
        status: step.status,
        lastStepAt,
        lastStepMs,
      };
    }
  }

  const silentSeconds =
    snapshot.lastStepMs > 0 ? Math.max(0, Math.floor((nowMs - snapshot.lastStepMs) / 1000)) : 0;
  // 静默只用作异常去抖。运行中、无新输出和缺少证据均不能推断为卡死。
  const active = opts.isConversationActive;
  const quiet = snapshot.lastStepMs > 0 && silentSeconds >= thresholdSec;
  const current = !opts.hostStepCount || snapshot.stepIndex >= opts.hostStepCount - 1;
  const approval = /^(?:WAITING_FOR_APPROVAL|PENDING_APPROVAL|AWAITING_APPROVAL)$/.test(snapshot.status);
  const pending = snapshot.status === 'PENDING' && Boolean(snapshot.toolName);
  const failed = snapshot.status === 'ERROR' || snapshot.status === 'FAILED';
  const child = opts.hasActiveChild;
  const tool = snapshot.status === 'RUNNING' || background.size > 0;
  const isStalled = Boolean(active && current && (approval || (quiet && (failed || (!child && !tool && pending)))));
  let runtimeHint: string | undefined;
  if (active) {
    if (isStalled) runtimeHint = approval ? '等待工具审批' : failed ? '步骤报错后尚未恢复' : '工具仍在等待启动';
    else if (child) runtimeHint = '子 Agent 执行中';
    else if (tool) runtimeHint = '后台工具执行中';
    else if (quiet) runtimeHint = opts.hostStatus === 'CASCADE_RUN_STATUS_RUNNING'
      ? 'Agent 运行中，暂无新输出' : '等待后台回报，尚无新输出';
  }

  return {
    ...snapshot,
    silentSeconds,
    isStalled,
    runtimeHint,
    backgroundSteps: active ? [...background].slice(-32) : [],
  };
}

// 专供 Stop Hook 使用的快速末尾摘要读取（仅读最后 maxBytes 字节，确保耗时 < 10ms）
export function readTailSummary(filePath: string, maxBytes = 65536): TailSummary {
  if (!fs.existsSync(filePath)) {
    return {
      fileExists: false,
      lastStepIndex: -1,
      lastToolName: null,
      lastError: null,
      lastAssistantReply: '',
      hasCommandRun: false,
    };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return {
      fileExists: false,
      lastStepIndex: -1,
      lastToolName: null,
      lastError: null,
      lastAssistantReply: '',
      hasCommandRun: false,
    };
  }

  if (stat.size === 0) {
    return {
      fileExists: true,
      lastStepIndex: -1,
      lastToolName: null,
      lastError: null,
      lastAssistantReply: '',
      hasCommandRun: false,
    };
  }

  const readStart = Math.max(0, stat.size - maxBytes);
  const length = stat.size - readStart;
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, readStart + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }

  let text = buf.subarray(0, totalRead).toString('utf8');
  if (readStart > 0) {
    const firstNewline = text.indexOf('\n');
    // 长工具输出可能独占整个尾窗。逐步扩大窗口，避免把旧任务从第零步重新纳入。
    if (firstNewline < 0 || !text.slice(firstNewline + 1).trim()) {
      if (maxBytes < 8 * 1024 * 1024) return readTailSummary(filePath, Math.max(1024, maxBytes * 2));
    }
    text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  }

  let lastStepIndex = -1;
  let lastToolName: string | null = null;
  let lastError: string | null = null;
  let lastAssistantReply = '';
  let hasCommandRun = false;

  for (const line of text.split(/\r?\n/)) {
    const step = parseTranscriptLine(line);
    if (!step) continue;
    lastStepIndex = step.stepIndex;
    if (step.type === 'PLANNER_RESPONSE') {
      if (step.toolCalls && step.toolCalls.length > 0) {
        const lastCall = step.toolCalls[step.toolCalls.length - 1]!;
        lastToolName = lastCall.name;
        if (lastCall.name === 'run_command' || lastCall.name === 'mcp_agy-fast_fast_run_checks') {
          hasCommandRun = true;
        }
      }
      if (step.content) {
        lastAssistantReply = step.content;
      }
    } else if (step.type === 'GENERIC') {
      if (step.status === 'ERROR' && step.error) {
        lastError = step.error;
      }
      if (step.content && /Command exited with code \d+\./.test(step.content)) {
        hasCommandRun = true;
      }
    }
  }

  return {
    fileExists: true,
    lastStepIndex,
    lastToolName,
    lastError,
    lastAssistantReply,
    hasCommandRun,
  };
}

function extractExitCode(content: string | undefined): number | null {
  if (!content) return null;
  const match = content.match(/Command exited with code (\d+)\./i);
  if (match) return Number(match[1]);
  return null;
}

interface ModifiedCallResult {
  readonly touched: boolean;
  readonly hasNonDocChange: boolean;
}

function collectModifiedFilesFromCall(tc: TranscriptToolCall, out: Set<string>): ModifiedCallResult {
  const args = tc.args;
  if (
    tc.name === 'edit_file' ||
    tc.name === 'write_file' ||
    tc.name === 'replace_file_content' ||
    tc.name === 'multi_replace_file_content'
  ) {
    const p = args.Path ?? args.TargetFile ?? args.path;
    if (typeof p === 'string' && p.trim()) {
      const trimmed = p.trim();
      out.add(trimmed);
      return {
        touched: true,
        hasNonDocChange: classifyModifiedFile(trimmed) !== 'doc_or_asset',
      };
    }
    return { touched: false, hasNonDocChange: false };
  }

  if (tc.name === 'mcp_agy-fast_fast_apply_edits' && Array.isArray(args.edits)) {
    let touched = false;
    let hasNonDocChange = false;
    for (const item of args.edits) {
      if (item && typeof item === 'object') {
        const p = (item as Record<string, unknown>).path;
        if (typeof p === 'string' && p.trim()) {
          const trimmed = p.trim();
          out.add(trimmed);
          touched = true;
          if (classifyModifiedFile(trimmed) !== 'doc_or_asset') {
            hasNonDocChange = true;
          }
        }
      }
    }
    return { touched, hasNonDocChange };
  }

  return { touched: false, hasNonDocChange: false };
}

function isCommandTool(name: string): boolean {
  return (
    name === 'run_command' ||
    name === 'mcp_agy-fast_fast_run_checks' ||
    name === 'run_checks'
  );
}

const STRONG_CLAIM_RE =
  /(已完成|已通过|全部通过|测试通过|验证通过|已修复|全部完成|构建通过|all tests pass|tests passed|verified|completed|passed all)/i;
const CODE_CLAIM_RE =
  /(全部通过|测试通过|验证通过|构建通过|已修复|all tests pass|tests passed|passed all|verified)/i;
const PENDING_EXTERNAL_RE =
  /(待(?:.{0,12}?(?:实机|真机|硬件|验收|测试|验证|目视))|真机未测|实机未验|需要真机|手动验证|人工目视|GPU|hardware|on-device|pending external|manual verification)/i;
const DIRECT_USER_ACTION_RE =
  /(请(?:你|您)?(?:确认|拍板|选择|决定|告知|回复|批准|提供)|需要(?:你|您)(?:确认|拍板|选择|决定|提供|授权)|(?:你|您)(?:更倾向|希望|觉得|想先)|请(?:回复|选择|选)\s*(?:选项|方案)|(?:选项|方案)\s*[123ABC一二三].{0,24}(?:还是|或).{0,24}[？?]|(?:是否|要不要|先做|还是)[^。！!]{1,36}[？?]\s*$|please\s+(?:confirm|choose|approve|let me know)|which\s+option|would\s+you\s+like)/i;
const NARRATIVE_STATEMENT_PREFIX_RE =
  /^(?:\d+[.、)\s]+)?(?:修复|新增|实现|支持|更新|补齐|优化|已|说明|根因|本次)/;
const REAL_QUESTION_END_RE = /[？?]\s*$/;

function stripUrlsAndCode(raw: string): string {
  return raw
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .trim();
}

function cleanMarkdownLine(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#+\s*/, '')
    .replace(/^[-*•]\s+/, '')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 从对话末轮文本轻量提炼「生成了什么」与「真正需要用户拍板/确认的问题」，过滤代码/标题/陈述句误报
export function extractTurnDigestFromReply(
  reply: string,
  opts: {
    readonly title?: string;
    readonly modifiedFiles?: readonly string[];
    readonly commands?: readonly CommandEvidence[];
    readonly errors?: readonly ErrorEvidence[];
    readonly suggestedVerdict?: AuditVerdict;
  } = {},
): {
  readonly whatGenerated: string;
  readonly actionNeeded: string;
  readonly needsUserAction: boolean;
  readonly recoveredErrorCount: number;
} {
  interface DigestLineEntry {
    readonly text: string;
    readonly rawSanitized: string;
    readonly allowActionCheck: boolean;
  }

  const entries: DigestLineEntry[] = [];
  let inCodeFence = false;
  for (const rawLine of reply.split(/\r?\n/)) {
    const trimmedRaw = rawLine.trim();
    if (/^\s*```/.test(rawLine)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence || !trimmedRaw || /^[-=_*]{3,}$/.test(trimmedRaw)) {
      continue;
    }
    if (/^\|.*\|$/.test(trimmedRaw)) {
      continue;
    }
    const isHeading = /^#+\s/.test(trimmedRaw);
    const text = cleanMarkdownLine(trimmedRaw);
    if (text.length < 4) {
      continue;
    }
    entries.push({
      text,
      rawSanitized: cleanMarkdownLine(stripUrlsAndCode(trimmedRaw)),
      allowActionCheck: !isHeading,
    });
  }

  const tailStart = Math.max(0, entries.length - 8);
  const questionWindowStart = Math.max(0, entries.length - 4);
  const actionLines: string[] = [];
  const summaryLines: string[] = [];

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    let isAction = false;
    if (i >= tailStart && entry.allowActionCheck) {
      const endsWithRealQuestion = REAL_QUESTION_END_RE.test(entry.rawSanitized);
      const matchesDirectAction =
        DIRECT_USER_ACTION_RE.test(entry.text) &&
        (endsWithRealQuestion || !NARRATIVE_STATEMENT_PREFIX_RE.test(entry.text));
      const isTailQuestion = i >= questionWindowStart && endsWithRealQuestion;
      isAction = matchesDirectAction || isTailQuestion;
    }

    if (isAction) {
      if (actionLines.length < 3 && !actionLines.includes(entry.text)) {
        actionLines.push(entry.text);
      }
    } else if (summaryLines.length < 3 && !summaryLines.includes(entry.text)) {
      summaryLines.push(entry.text);
    }
  }

  const modCount = opts.modifiedFiles?.length ?? 0;
  const cmds = opts.commands ?? [];
  const errs = opts.errors ?? [];
  // 若客观证据裁决已达通过/只读安全态，说明过程报错已在后续重试/验证中消化，不再升级打扰用户
  const resolvedByVerdict =
    opts.suggestedVerdict === 'pass_offline' ||
    opts.suggestedVerdict === 'pass_with_pending' ||
    opts.suggestedVerdict === 'info_only';
  const unresolvedErrors = resolvedByVerdict
    ? []
    : errs.filter(
        (err) =>
          !cmds.some(
            (cmd) => cmd.stepIndex > err.stepIndex && cmd.exitCode === 0 && !cmd.isError,
          ),
      );
  const recoveredErrorCount = Math.max(0, errs.length - unresolvedErrors.length);
  const prefixParts: string[] = [];
  if (modCount > 0) prefixParts.push(`修改 ${modCount} 文件`);
  if (cmds.length > 0) prefixParts.push(`执行 ${cmds.length} 命令`);
  const prefix = prefixParts.length > 0 ? `${prefixParts.join(' · ')} · ` : '';

  const coreText = (
    summaryLines.join('；') ||
    entries[0]?.text ||
    opts.title ||
    '本轮已完成响应'
  ).slice(0, 170);
  const whatGenerated = `${prefix}${coreText}`.slice(0, 200);

  let actionNeeded = actionLines.join('；').slice(0, 200);
  if (!actionNeeded && unresolvedErrors.length > 0) {
    actionNeeded = `检测到 ${unresolvedErrors.length} 处未恢复的执行报错，需要你查看并决定下一步处理`;
  }

  return {
    whatGenerated,
    actionNeeded,
    needsUserAction: Boolean(actionNeeded),
    recoveredErrorCount,
  };
}

// 从完整 transcript.jsonl 抽取客观证据（命令、退出码、文件修改、报错与口头宣称风险）
export function extractAuditEvidence(
  conversationId: string,
  filePath: string,
  opts: {
    readonly maxCommands?: number;
    readonly sinceStepIndex?: number;
    readonly latestTurnOnly?: boolean;
  } = {},
): AuditEvidence {
  if (!fs.existsSync(filePath)) {
    return {
      conversationId,
      fileExists: false,
      totalSteps: 0,
      lastStepIndex: -1,
      commands: [],
      modifiedFiles: [],
      errors: [],
      truncatedStepsCount: 0,
      lastUserInput: '',
      lastAssistantReply: '',
      claimRisks: ['未找到该对话的 transcript.jsonl 文件，无法独立核验执行证据'],
      suggestedVerdict: 'incomplete',
    };
  }

  const rawText = fs.readFileSync(filePath, 'utf8');
  const parsedSteps: TranscriptStep[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const step = parseTranscriptLine(line);
    if (!step) continue;
    if (opts.sinceStepIndex !== undefined && step.stepIndex < opts.sinceStepIndex) continue;
    parsedSteps.push(step);
  }

  let steps = parsedSteps;
  if (opts.latestTurnOnly === true && opts.sinceStepIndex === undefined) {
    let lastUserIdx = -1;
    for (let i = parsedSteps.length - 1; i >= 0; i -= 1) {
      if (parsedSteps[i]?.type === 'USER_INPUT') {
        lastUserIdx = i;
        break;
      }
    }
    if (lastUserIdx >= 0) {
      steps = parsedSteps.slice(lastUserIdx);
    }
  }

  const commands: CommandEvidence[] = [];
  const modifiedSet = new Set<string>();
  const errors: ErrorEvidence[] = [];
  let truncatedStepsCount = 0;
  let lastModifyStepIndex = -1;
  let lastUserInput = '';
  let lastAssistantReply = '';

  let pendingCalls: TranscriptToolCall[] = [];

  for (const step of steps) {
    if (step.truncatedFields && step.truncatedFields.length > 0) {
      truncatedStepsCount += 1;
    }

    if (step.type === 'USER_INPUT') {
      pendingCalls = [];
      lastUserInput = cleanUserRequestText(step.content ?? '');
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      pendingCalls = step.toolCalls ? [...step.toolCalls] : [];
      for (const tc of pendingCalls) {
        const res = collectModifiedFilesFromCall(tc, modifiedSet);
        // 仅写文档/静态资源文件（如 RESULT.md）不再推进末次代码修改游标，消除文末落盘总结的 L1 误报
        if (res.hasNonDocChange) {
          lastModifyStepIndex = step.stepIndex;
        }
      }
      if (step.content) {
        lastAssistantReply = step.content;
      }
      continue;
    }

    if (step.type === 'GENERIC') {
      const matched = pendingCalls.shift();
      const toolName = matched?.name ?? null;
      const exitCode = extractExitCode(step.content);
      const isCmd =
        (toolName !== null && isCommandTool(toolName)) ||
        (toolName === 'mcp_agy-fast_fast_apply_edits' && typeof matched?.args.verify === 'string') ||
        exitCode !== null;

      const isErr = step.status === 'ERROR' || (exitCode !== null && exitCode !== 0);

      if (isCmd) {
        const rawCmd =
          typeof matched?.args.CommandLine === 'string'
            ? matched.args.CommandLine
            : typeof matched?.args.verify === 'string'
              ? matched.args.verify
              : Array.isArray(matched?.args.commands)
                ? matched.args.commands
                    .map((c) =>
                      c && typeof c === 'object'
                        ? String((c as Record<string, unknown>).command ?? '')
                        : '',
                    )
                    .filter(Boolean)
                    .join(' && ')
                : '(command)';

        const summary =
          typeof matched?.args.toolSummary === 'string'
            ? matched.args.toolSummary
            : rawCmd.slice(0, 80);

        commands.push({
          stepIndex: step.stepIndex,
          toolName: toolName ?? 'command',
          command: rawCmd.slice(0, 240),
          summary,
          exitCode,
          status: step.status,
          isError: isErr,
          truncated: Boolean(step.truncatedFields && step.truncatedFields.length > 0),
          createdAt: step.createdAt,
          outputPreview: (step.content ?? '').slice(0, 320),
        });
      }

      if (isErr) {
        errors.push({
          stepIndex: step.stepIndex,
          toolName,
          status: step.status,
          message: (step.error ?? step.content ?? 'Step error').slice(0, 240),
          createdAt: step.createdAt,
        });
      }
    }
  }

  const claimRisks: string[] = [];
  const hasStrongClaim = STRONG_CLAIM_RE.test(lastAssistantReply);
  const lastCmd = commands[commands.length - 1];
  const isReadOnlyAdvisory =
    modifiedSet.size === 0 &&
    commands.length === 0 &&
    errors.length === 0 &&
    lastAssistantReply.trim().length > 0 &&
    !CODE_CLAIM_RE.test(lastAssistantReply);

  if (!isReadOnlyAdvisory && hasStrongClaim && commands.length === 0) {
    claimRisks.push(
      modifiedSet.size > 0
        ? '对话存在文件修改且口头宣称完成/通过，但轨迹中未发现任何命令或测试执行记录'
        : '对话口头宣称完成/通过，但轨迹中未发现任何命令验证记录',
    );
  }

  if (hasStrongClaim && lastCmd && lastCmd.isError) {
    claimRisks.push(
      `最后一次命令执行失败 (exit=${lastCmd.exitCode ?? 'ERROR'})，但最终回复仍宣称完成或通过`,
    );
  }

  const modifiedAfterLastCmd =
    lastModifyStepIndex >= 0 && lastCmd !== undefined && lastCmd.stepIndex < lastModifyStepIndex;
  if (modifiedAfterLastCmd) {
    claimRisks.push('最后一次修改文件后未再执行验证命令，请重新运行构建或测试确认最终修改');
  }

  let suggestedVerdict: AuditVerdict;
  if (steps.length === 0) {
    suggestedVerdict = 'incomplete';
  } else if (isReadOnlyAdvisory) {
    suggestedVerdict = 'info_only';
  } else if (hasStrongClaim && ((lastCmd && lastCmd.isError) || modifiedAfterLastCmd)) {
    suggestedVerdict = 'contradiction';
  } else if (hasStrongClaim && commands.length === 0) {
    suggestedVerdict = 'incomplete';
  } else if (commands.length > 0 && commands.every((c) => c.isError)) {
    suggestedVerdict = 'failed';
  } else if (modifiedAfterLastCmd) {
    suggestedVerdict = 'incomplete';
  } else if (commands.some((c) => !c.isError && (c.exitCode === 0 || c.exitCode === null))) {
    suggestedVerdict = PENDING_EXTERNAL_RE.test(lastAssistantReply)
      ? 'pass_with_pending'
      : 'pass_offline';
  } else {
    suggestedVerdict = 'incomplete';
  }

  const maxCommands = opts.maxCommands ?? 30;
  const trimmedCommands =
    commands.length > maxCommands ? commands.slice(commands.length - maxCommands) : commands;

  return {
    conversationId,
    fileExists: true,
    totalSteps: steps.length,
    lastStepIndex: steps[steps.length - 1]?.stepIndex ?? -1,
    commands: trimmedCommands,
    modifiedFiles: [...modifiedSet],
    errors: errors.slice(-20),
    truncatedStepsCount,
    lastUserInput: lastUserInput.slice(0, 400),
    lastAssistantReply: lastAssistantReply.slice(0, 1600),
    claimRisks,
    suggestedVerdict,
  };
}

export interface ReadConversationThreadResult {
  readonly fileExists: boolean;
  readonly turnCount: number;
  readonly messages: readonly ConversationMessageItem[];
  readonly dispatchLinks: readonly ConversationDispatchLink[];
  readonly linkedProjectIds: readonly string[];
  readonly inferredRole: 'superagent' | 'auditor' | null;
}

interface PendingThreadCall {
  readonly call: TranscriptToolCall;
  readonly stepIndex: number;
  readonly timestamp: string | null;
}

const DISPATCH_TOOL_RE = /(?:^|_)(?:ticket_dispatch|ui_send_message)$/;

export function stripThreadPromptWrappers(raw: string): string {
  let body = cleanUserRequestText(raw);
  body = body.replace(/^\[背景项目：[^\]]*\]\s*\r?\n?/, '').trim();
  if (
    body.startsWith('[SuperAgent 自由沟通模式') ||
    body.startsWith('[SuperAgent 实时态势与记忆快照')
  ) {
    const sepMatch = body.match(/\r?\n---\r?\n([\s\S]*)$/);
    if (sepMatch) {
      body = sepMatch[1]!.trim();
    }
    body = body.replace(/^\[背景项目：[^\]]*\]\s*\r?\n?/, '').trim();
  } else if (body.startsWith('[独立只读证据审核模式')) {
    body = body
      .replace(/^\[独立只读证据审核模式[^\n]*\](?:\r?\n目标项目：[^\n]*)?(?:\r?\n){1,2}/, '')
      .trim();
  }
  body = body.replace(/\r?\n---\r?\n\[SuperAgent (?:总控统筹工单|Deck 工单契约)[\s\S]*$/, '').trim();
  const attachMatch = body.match(/\r?\n\r?\n\[附带图片\/附件\]\r?\n([\s\S]*)$/);
  if (attachMatch) {
    const lines = attachMatch[1]!
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const base = body.slice(0, attachMatch.index).trim();
    body = lines.length > 0 ? `${base}\n📎 附带 ${lines.length} 个图片/文件` : base;
  }
  return body.trim();
}

function tryParseToolOutputJson(content: string | undefined): Record<string, unknown> | null {
  if (!content) return null;
  const trimmed = content.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asNullableString(val: unknown): string | null {
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractDispatchErrorText(
  resultObj: Record<string, unknown> | null,
  rawContent: string | undefined,
): string | null {
  if (resultObj) {
    if (resultObj.queued === true) return null;
    const explicitErr =
      asNullableString(resultObj.deliveryError) ?? asNullableString(resultObj.error);
    if (explicitErr) return explicitErr.slice(0, 240);
    if (
      resultObj.mode === 'unavailable' ||
      resultObj.targetBusy === true ||
      resultObj.delivered === false ||
      resultObj.deliveredToConversation === false
    ) {
      return resultObj.targetBusy === true
        ? '目标会话正在执行中，派发已拦截'
        : '目标会话当前不可达，未能投递';
    }
    return null;
  }
  const trimmed = (rawContent ?? '').trim();
  if (!trimmed) return null;
  if (
    /^(?:ticket_dispatch|ui_send_message)\s*失败[:：]?/i.test(trimmed) ||
    /^(?:Error|失败|MCP error)\b[:：]?/i.test(trimmed)
  ) {
    return trimmed.replace(/\s+/g, ' ').slice(0, 240);
  }
  return null;
}

function buildDispatchLinkFromCall(
  pending: PendingThreadCall,
  resultObj: Record<string, unknown> | null,
  resultStepIndex: number,
  resultTimestamp: string | null,
  resolveProjectName?: (projectId: string) => string | null,
  rawResultContent?: string,
): ConversationDispatchLink {
  const args = pending.call.args;
  const isTicketDispatch = pending.call.name.endsWith('ticket_dispatch');
  const ticketObj = asRecord(resultObj?.ticket);
  const projectObj = asRecord(resultObj?.project);
  const assignmentObj = asRecord(resultObj?.assignment);

  const projectId =
    asNullableString(resultObj?.projectId) ??
    asNullableString(projectObj?.id) ??
    asNullableString(args.projectId) ??
    null;
  const ticketId =
    asNullableString(resultObj?.ticketId) ??
    asNullableString(ticketObj?.id) ??
    asNullableString(args.ticketId) ??
    asNullableString(args.bindTicketId) ??
    null;
  const assignmentId =
    asNullableString(resultObj?.assignmentId) ??
    asNullableString(assignmentObj?.id) ??
    null;
  const rawTargetConvId =
    asNullableString(resultObj?.conversationId) ??
    asNullableString(assignmentObj?.conversationId) ??
    asNullableString(args.targetConversationId) ??
    asNullableString(args.conversationId) ??
    null;
  const mode =
    asNullableString(resultObj?.mode) ??
    asNullableString(args.mode) ??
    (isTicketDispatch ? 'ticket_dispatch' : 'ui_send_message');
  const title =
    asNullableString(resultObj?.title) ??
    asNullableString(ticketObj?.title) ??
    asNullableString(args.title) ??
    (isTicketDispatch
      ? '跨项目派发工单'
      : mode === 'new_superagent_chat'
        ? '新建 SuperAgent 对话'
        : '继续投递消息');
  const projectName =
    asNullableString(resultObj?.projectName) ??
    asNullableString(projectObj?.name) ??
    (projectId ? resolveProjectName?.(projectId) ?? null : null);

  const errorText = extractDispatchErrorText(resultObj, rawResultContent);
  let targetConversationId = rawTargetConvId;
  let dispatchKind: DispatchLinkKind | null = null;
  if (errorText) {
    dispatchKind = 'failed';
    if (!resultObj && !asNullableString(args.bindTicketId)) {
      targetConversationId = asNullableString(args.targetConversationId) ?? null;
    }
  } else if (
    resultObj?.queued === true ||
    mode === 'queued' ||
    (mode === 'shell_fallback' && !targetConversationId)
  ) {
    dispatchKind = 'queued';
  } else if (
    mode === 'bound' ||
    (isTicketDispatch && Boolean(asNullableString(args.bindTicketId) && targetConversationId))
  ) {
    dispatchKind = 'bound';
  } else if (
    mode === 'sent_existing' ||
    (isTicketDispatch && Boolean(asNullableString(args.targetConversationId)))
  ) {
    dispatchKind = 'reuse';
  } else if (
    targetConversationId ||
    mode === 'direct_rpc' ||
    mode === 'created_conversation'
  ) {
    dispatchKind = 'new';
  }

  return {
    ticketId,
    projectId,
    projectName,
    title,
    targetConversationId,
    mode,
    stepIndex: resultStepIndex,
    timestamp: resultTimestamp ?? pending.timestamp,
    ...(assignmentId ? { assignmentId } : {}),
    ...(dispatchKind ? { dispatchKind } : {}),
    ...(errorText ? { error: errorText } : {}),
  };
}

function matchMessageProjectTags(
  text: string,
  turnDispatchProjIds: readonly string[],
  knownProjects: readonly { readonly id: string; readonly name: string }[],
  resolveProjectName?: (projectId: string) => string | null,
): readonly ConversationProjectTag[] {
  const tagMap = new Map<string, string>();
  for (const pid of turnDispatchProjIds) {
    if (!pid || pid === 'outside-of-project') continue;
    const matchedName =
      knownProjects.find((p) => p.id === pid)?.name ?? resolveProjectName?.(pid) ?? pid;
    tagMap.set(pid, matchedName);
  }
  // 二审正文会引用其它项目的回归样例，归属只取回传头部。
  const header = /^\s*\[独立审核 Agent 二审回传 · ([^\]\r\n]+)\]/u.exec(text);
  if (header) return knownProjects.filter(p => p.name === header[1]).map(({ id, name }) => ({ id, name }));
  // 实际派单的项目优先。比较路由分数时提及的候选项目不表示派单或跟进。
  if (tagMap.size) return [...tagMap].map(([id, name]) => ({ id, name }));
  let lower = text.toLowerCase();
  if (/[>=]/.test(lower) && /\d/.test(lower)) {
    // 优先按完整项目名匹配评分串，保留普通句子中的明确项目引用。
    const names = knownProjects.map(p => p.name).filter(Boolean).sort((a, b) => b.length - a.length)
      .map(name => name.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'));
    const score = '(?:' + [...names, '[\\w\\p{Script=Han}.-]+'].join('|') +
      ')(?:[(（]\\s*\\d+\\s*分?[)）]|[ \\t]+\\d+分?)';
    lower = lower.replace(new RegExp(score + '(?:\\s*[>=]\\s*' + score + ')+', 'giu'), '');
  }
  for (const p of knownProjects) {
    if (!p.id || !p.name || p.name.length < 3 || /^\d+$/.test(p.name)) continue;
    if (lower.includes(p.name.toLowerCase())) {
      tagMap.set(p.id, p.name);
    }
  }
  return [...tagMap.entries()].map(([id, name]) => ({ id, name }));
}

// 从完整 transcript.jsonl 抽取清晰的多轮对话上下文与 SuperAgent 派单关联链路（自动折叠同轮中间工具步）
export function readConversationThreadMessages(
  filePath: string,
  opts: {
    readonly maxMessages?: number;
    readonly resolveProjectName?: (projectId: string) => string | null;
    readonly knownProjects?: readonly { readonly id: string; readonly name: string }[];
  } = {},
): ReadConversationThreadResult {
  if (!fs.existsSync(filePath)) {
    return {
      fileExists: false,
      turnCount: 0,
      messages: [],
      dispatchLinks: [],
      linkedProjectIds: [],
      inferredRole: null,
    };
  }

  const rawText = fs.readFileSync(filePath, 'utf8');
  const messages: ConversationMessageItem[] = [];
  const dispatchLinks: ConversationDispatchLink[] = [];
  const linkedProjectIdSet = new Set<string>();
  const knownProjects = opts.knownProjects ?? [];
  let inferredRole: 'superagent' | 'auditor' | null = null;
  let pendingCalls: PendingThreadCall[] = [];
  let turnCount = 0;

  // 单轮折叠态：把同轮内调工具前的碎碎念并入工具步折叠区，仅展示干净的最终回答
  let turnToolCount = 0;
  let turnNotes: string[] = [];
  let turnDispatchProjIds: string[] = [];
  let pendingIntermediateReply: {
    readonly text: string;
    readonly stepIndex: number;
    readonly timestamp: string | null;
  } | null = null;

  const pushTurnNote = (note: string): void => {
    const clean = note.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (!clean || turnNotes.length >= 5) return;
    if (!turnNotes.includes(clean)) {
      turnNotes.push(clean);
    }
  };

  const resetTurnBuffer = (): void => {
    turnToolCount = 0;
    turnNotes = [];
    turnDispatchProjIds = [];
    pendingIntermediateReply = null;
  };

  const flushIntermediateReply = (): void => {
    if (!pendingIntermediateReply) {
      resetTurnBuffer();
      return;
    }
    const tags = matchMessageProjectTags(
      pendingIntermediateReply.text,
      turnDispatchProjIds,
      knownProjects,
      opts.resolveProjectName,
    );
    messages.push({
      id: `a-${pendingIntermediateReply.stepIndex}`,
      role: 'assistant',
      ...mediaReply(pendingIntermediateReply.text),
      stepIndex: pendingIntermediateReply.stepIndex,
      timestamp: pendingIntermediateReply.timestamp,
      isIntermediate: true,
      ...(turnToolCount > 0 ? { toolStepsCount: turnToolCount } : {}),
      ...(turnNotes.length > 0 ? { intermediateNotes: [...turnNotes] } : {}),
      ...(tags.length > 0 ? { projectTags: tags } : {}),
    });
    resetTurnBuffer();
  };

  const pushDispatchLink = (link: ConversationDispatchLink): void => {
    if (link.projectId) {
      linkedProjectIdSet.add(link.projectId);
      turnDispatchProjIds.push(link.projectId);
    }
    dispatchLinks.push(link);
    const targetLabel = link.projectName || link.projectId || '全局/跨项目';
    const refParts = [
      `目标：${targetLabel}`,
      link.ticketId ? `工单：${link.ticketId}` : null,
      link.targetConversationId ? `会话：${link.targetConversationId.slice(0, 8)}` : null,
      link.error ? `失败：${link.error}` : null,
    ].filter(Boolean);
    messages.push({
      id: `d-${link.stepIndex}-${dispatchLinks.length}`,
      role: 'dispatch',
      text: `${link.title}${refParts.length > 0 ? `（${refParts.join(' · ')}）` : ''}`,
      stepIndex: link.stepIndex,
      timestamp: link.timestamp,
      dispatchLink: link,
    });
  };

  const flushUnmatchedDispatches = (): void => {
    for (const pending of pendingCalls) {
      if (DISPATCH_TOOL_RE.test(pending.call.name)) {
        pushDispatchLink(
          buildDispatchLinkFromCall(
            pending,
            null,
            pending.stepIndex,
            pending.timestamp,
            opts.resolveProjectName,
          ),
        );
      }
    }
    pendingCalls = [];
  };

  for (const line of rawText.split(/\r?\n/)) {
    const step = parseTranscriptLine(line);
    if (!step) continue;

    if (step.type === 'USER_INPUT') {
      flushUnmatchedDispatches();
      flushIntermediateReply();
      const rawContent = step.content ?? '';
      if (rawContent.includes('[独立只读证据审核模式')) {
        inferredRole = inferredRole ?? 'auditor';
      } else if (
        rawContent.includes('[SuperAgent 自由沟通模式') ||
        rawContent.includes('[SuperAgent 实时态势与记忆快照') ||
        rawContent.includes('[SuperAgent 总控统筹工单')
      ) {
        inferredRole = 'superagent';
      }
      const cleaned = stripThreadPromptWrappers(rawContent);
      if (cleaned) {
        turnCount += 1;
        const userTags = matchMessageProjectTags(
          cleaned,
          [],
          knownProjects,
          opts.resolveProjectName,
        );
        for (const t of userTags) linkedProjectIdSet.add(t.id);
        messages.push({
          id: `u-${step.stepIndex}`,
          role: 'user',
          text: cleaned.slice(0, 1600),
          stepIndex: step.stepIndex,
          timestamp: step.createdAt || null,
          ...(userTags.length > 0 ? { projectTags: userTags } : {}),
        });
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      flushUnmatchedDispatches();
      const calls = step.toolCalls ?? [];
      for (const call of calls) {
        if (DISPATCH_TOOL_RE.test(call.name)) {
          inferredRole = 'superagent';
        }
      }
      pendingCalls = calls.map((call) => ({
        call,
        stepIndex: step.stepIndex,
        timestamp: step.createdAt || null,
      }));
      const reply = (step.content ?? '').trim();

      if (calls.length > 0) {
        turnToolCount += calls.length;
        for (const call of calls) {
          pushTurnNote(summarizeToolCall(call));
        }
        if (reply) {
          pushTurnNote(reply);
          pendingIntermediateReply = {
            text: reply,
            stepIndex: step.stepIndex,
            timestamp: step.createdAt || null,
          };
        }
      } else if (reply) {
        const tags = matchMessageProjectTags(
          reply,
          turnDispatchProjIds,
          knownProjects,
          opts.resolveProjectName,
        );
        for (const t of tags) linkedProjectIdSet.add(t.id);
        messages.push({
          id: `a-${step.stepIndex}`,
          role: 'assistant',
          ...mediaReply(reply),
          stepIndex: step.stepIndex,
          timestamp: step.createdAt || null,
          ...(turnToolCount > 0 ? { toolStepsCount: turnToolCount } : {}),
          ...(turnNotes.length > 0 ? { intermediateNotes: [...turnNotes] } : {}),
          ...(tags.length > 0 ? { projectTags: tags } : {}),
        });
        resetTurnBuffer();
      }
      continue;
    }

    if (step.type === 'GENERIC') {
      const matched = pendingCalls.shift();
      if (matched && DISPATCH_TOOL_RE.test(matched.call.name)) {
        const resultObj = tryParseToolOutputJson(step.content);
        const link = buildDispatchLinkFromCall(
          matched,
          resultObj,
          step.stepIndex,
          step.createdAt || null,
          opts.resolveProjectName,
          step.content,
        );
        pushDispatchLink(link);
      }
    }
  }

  flushUnmatchedDispatches();
  flushIntermediateReply();

  const maxMessages = Math.max(1, opts.maxMessages ?? 40);
  const trimmedMessages =
    messages.length > maxMessages ? messages.slice(messages.length - maxMessages) : messages;

  return {
    fileExists: true,
    turnCount,
    messages: trimmedMessages,
    dispatchLinks,
    linkedProjectIds: [...linkedProjectIdSet],
    inferredRole,
  };
}

// 流式分块按消息 ID（a-<stepIndex> 或 u-<stepIndex>）读取原文切片，避免整文件 readFileSync 与 64k 二次静默截断。
export function readFullThreadMessage(
  filePath: string,
  messageId: string,
  opts: number | { readonly offset?: number; readonly maxChars?: number } = 64_000,
): {
  readonly id: string;
  readonly text: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly truncated: boolean;
  readonly totalChars: number;
} | null {
  const match = /^([au])-(\d+)$/.exec(messageId.trim());
  if (!match || !fs.existsSync(filePath)) return null;
  const maxChars = Math.max(1024, Math.min(256_000, typeof opts === 'number' ? opts : (opts.maxChars ?? 64_000)));
  const offset = typeof opts === 'number' ? 0 : Math.max(0, Math.floor(opts.offset ?? 0));
  const expectedType = match[1] === 'u' ? 'USER_INPUT' : 'PLANNER_RESPONSE';
  const targetStep = Number(match[2]);
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let carry: Buffer = Buffer.alloc(0);
    while (true) {
      const readBytes = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (readBytes <= 0) break;
      const combined = carry.length > 0 ? Buffer.concat([carry, chunkBuf.subarray(0, readBytes)]) : chunkBuf.subarray(0, readBytes);
      let start = 0;
      while (true) {
        const nl = combined.indexOf(10, start);
        if (nl < 0) {
          carry = Buffer.from(combined.subarray(start));
          break;
        }
        const line = combined.toString('utf8', start, nl);
        start = nl + 1;
        const step = parseTranscriptLine(line);
        if (!step || step.stepIndex !== targetStep || step.type !== expectedType) continue;
        const raw = step.type === 'USER_INPUT' ? stripThreadPromptWrappers(step.content ?? '') : (step.content ?? '');
        const text = raw.trim();
        const safeOffset = Math.min(offset, text.length);
        const slice = text.slice(safeOffset, safeOffset + maxChars);
        const nextOffset = safeOffset + slice.length;
        return {
          id: messageId,
          text: slice,
          offset: safeOffset,
          nextOffset,
          truncated: nextOffset < text.length,
          totalChars: text.length,
        };
      }
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// 为切换「新篇章」抽取上一 SuperAgent 对话末尾 1-2 轮精简交接摘要
export function extractChapterHandoffSummary(filePath: string): string {
  const parsed = readConversationThreadMessages(filePath, { maxMessages: 8 });
  if (!parsed.fileExists || parsed.messages.length === 0) return '';
  const tail = parsed.messages.slice(-4);
  const lines: string[] = [];
  for (const m of tail) {
    const clean = m.text.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const prefix = m.role === 'user' ? '用户' : m.role === 'dispatch' ? '派单' : '结论';
    lines.push(`- ${prefix}: ${clean.slice(0, 120)}`);
  }
  return lines.join('\n').slice(0, 420);
}
