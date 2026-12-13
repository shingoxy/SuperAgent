import fs from 'node:fs';
import type {
  AuditEvidence,
  AuditVerdict,
  CommandEvidence,
  ErrorEvidence,
  LiveActionSnapshot,
  TranscriptCursorRecord,
  TranscriptStep,
  TranscriptToolCall,
} from './types.js';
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

  for (const step of newSteps) {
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
  const isStalled = Boolean(
    opts.isConversationActive && snapshot.lastStepMs > 0 && silentSeconds >= thresholdSec,
  );

  return {
    ...snapshot,
    silentSeconds,
    isStalled,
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

function collectModifiedFilesFromCall(tc: TranscriptToolCall, out: Set<string>): boolean {
  const args = tc.args;
  if (
    tc.name === 'edit_file' ||
    tc.name === 'write_file' ||
    tc.name === 'replace_file_content' ||
    tc.name === 'multi_replace_file_content'
  ) {
    const p = args.Path ?? args.TargetFile ?? args.path;
    if (typeof p === 'string' && p.trim()) {
      out.add(p.trim());
      return true;
    }
    return false;
  }

  if (tc.name === 'mcp_agy-fast_fast_apply_edits' && Array.isArray(args.edits)) {
    let touched = false;
    for (const item of args.edits) {
      if (item && typeof item === 'object') {
        const p = (item as Record<string, unknown>).path;
        if (typeof p === 'string' && p.trim()) {
          out.add(p.trim());
          touched = true;
        }
      }
    }
    return touched;
  }

  return false;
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
        if (collectModifiedFilesFromCall(tc, modifiedSet)) {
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

  if (truncatedStepsCount > 0) {
    claimRisks.push(`轨迹中有 ${truncatedStepsCount} 个步骤输出发生截断 (truncated_fields)`);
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
