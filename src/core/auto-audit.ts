import type { LedgerStore } from './db.js';
import { getTranscriptPath } from './paths.js';
import { extractAuditEvidence, extractTurnDigestFromReply } from './transcript.js';
import type {
  AuditEvidence,
  AuditRecord,
  AuditVerdict,
  ConversationSummary,
  MemoryConsentStatus,
  ReportRecord,
  ResolvedPaths,
  TicketRecord,
} from './types.js';

export type AutoAuditTrigger = 'worker_ready' | 'stop_hook_ready' | 'conv_turn_finished';

export interface AutoLlmAuditTriggerInput {
  readonly conv: ConversationSummary | null;
  readonly projectIsSystem?: boolean;
  readonly projectIsOutsideProject?: boolean;
  readonly latestAudit: AuditRecord | null;
  readonly ackMs: number;
  readonly lastDispatchedMs: number;
  readonly masterConversationId?: string | null;
  readonly isAuditorConversation?: boolean;
  readonly isInFlight?: boolean;
  readonly hasLsEndpoint: boolean;
  readonly memoryConsent: MemoryConsentStatus;
  readonly autoLlmAudit?: boolean;
  readonly ticketId?: string | null;
  readonly nowMs: number;
  readonly recentWindowMs?: number;
}

const DOC_OR_ASSET_RE = /\.(md|mdx|txt|rst|adoc|png|jpe?g|webp|gif|svg|ico|log)$/i;
const STYLE_ONLY_RE = /\.(css|scss|less)$/i;

// 复杂度与风险门禁：跳过纯文档、纯样式或已验证单文件微调，仅对复杂/易错/高风险任务放行独立 LLM 二审
export function isComplexAuditCandidate(
  audit: AuditRecord,
  ticketId: string | null = null,
): boolean {
  const ev = audit.evidence;
  const modifiedFiles = ev?.modifiedFiles ?? [];
  const commands = ev?.commands ?? [];
  const lastCmd = commands.length > 0 ? commands[commands.length - 1] : undefined;
  const lastCmdFailed = lastCmd !== undefined && lastCmd.exitCode !== null && lastCmd.exitCode !== 0;

  const codeFiles = modifiedFiles.filter((f) => !DOC_OR_ASSET_RE.test(f.trim()));
  const isDocOrAssetOnly = modifiedFiles.length > 0 && codeFiles.length === 0;
  if (
    isDocOrAssetOnly &&
    !lastCmdFailed &&
    audit.verdict !== 'contradiction' &&
    audit.verdict !== 'failed'
  ) {
    return false;
  }

  const hasHardRisk =
    audit.verdict === 'contradiction' ||
    audit.verdict === 'failed' ||
    audit.verdict === 'incomplete' ||
    (ev?.claimRisks?.length ?? 0) > 0 ||
    lastCmdFailed;
  if (hasHardRisk) return true;

  if (codeFiles.length === 0) return false;

  const logicFiles = codeFiles.filter((f) => !STYLE_ONLY_RE.test(f.trim()));
  if (codeFiles.length >= 3) return true;
  if (logicFiles.length >= 2) return true;
  if ((ev?.errors?.length ?? 0) >= 2) return true;
  if (logicFiles.length >= 1 && commands.length === 0) return true;
  if (logicFiles.length >= 1 && commands.length >= 6) return true;
  if (Boolean(ticketId) && logicFiles.length >= 1) return true;
  return false;
}

export interface RunAutoAuditInput {
  readonly ticketId: string | null;
  readonly projectId: string | null;
  readonly conversationId: string;
  readonly trigger: AutoAuditTrigger;
  readonly pendingExternal?: readonly string[];
}

// 严格门禁与幂等判定：仅当受管工单处于待审 (person/review) 且最新 ready 汇报尚无后续审核记录时才自动对拍
export function shouldAutoAuditReadyTicket(
  ticket: TicketRecord | null,
  latestReport: ReportRecord | null,
  latestAudit: AuditRecord | null,
): boolean {
  if (!ticket || !latestReport) return false;
  if (ticket.stage !== 'person/review') return false;
  if (latestReport.kind !== 'ready') return false;
  if (!latestAudit) return true;
  return latestAudit.auditedAt < latestReport.createdAt;
}

const DEFAULT_RECENT_WINDOW_MS = 30 * 60 * 1000;

// 判定近期刚结束一轮的普通（未建单）项目对话是否需要自动触发方案 A 对拍
export function shouldAutoAuditFinishedConversation(
  conv: ConversationSummary | null,
  latestAudit: AuditRecord | null,
  ackMs: number,
  nowMs: number,
  recentWindowMs = DEFAULT_RECENT_WINDOW_MS,
): boolean {
  if (!conv || conv.notFullyIdle || conv.stepCount < 2) return false;
  if (nowMs - conv.lastModifiedMs > recentWindowMs) return false;
  if (conv.lastModifiedMs <= ackMs) return false;
  if (!latestAudit || latestAudit.conversationId !== conv.conversationId) return true;
  const auditedMs = Date.parse(latestAudit.auditedAt) || 0;
  return auditedMs < conv.lastModifiedMs;
}

// 判定近期刚结束代码变更或命中硬风险的普通项目对话，是否应自动拉起独立 LLM 二审
export function shouldTriggerAutoLlmAudit(input: AutoLlmAuditTriggerInput): boolean {
  if (!input.hasLsEndpoint) return false;
  if (input.memoryConsent !== 'granted') return false;
  if (input.autoLlmAudit === false) return false;

  const { conv } = input;
  if (!conv || conv.notFullyIdle || conv.stepCount < 2) return false;
  if (
    input.projectIsSystem ||
    input.projectIsOutsideProject ||
    !conv.projectId ||
    conv.projectId === 'outside-of-project'
  ) {
    return false;
  }
  if (input.masterConversationId && conv.conversationId === input.masterConversationId) {
    return false;
  }
  if (input.isAuditorConversation || input.isInFlight) return false;

  const windowMs = input.recentWindowMs ?? DEFAULT_RECENT_WINDOW_MS;
  if (input.nowMs - conv.lastModifiedMs > windowMs) return false;
  if (conv.lastModifiedMs <= input.ackMs) return false;
  if (input.lastDispatchedMs >= conv.lastModifiedMs) return false;

  const audit = input.latestAudit;
  if (!audit || audit.conversationId !== conv.conversationId) return false;
  if (audit.notes.startsWith('[独立二审')) return false;
  const auditedMs = Date.parse(audit.auditedAt) || 0;
  if (auditedMs < conv.lastModifiedMs) return false;

  return isComplexAuditCandidate(audit, input.ticketId ?? null);
}

function formatLastCommandHint(evidence: AuditEvidence): string {
  if (evidence.commands.length === 0) return '';
  const last = evidence.commands[evidence.commands.length - 1]!;
  const raw = (last.command || last.summary || last.toolName).replace(/\s+/g, ' ').trim();
  const snippet = raw.length > 32 ? `${raw.slice(0, 32)}…` : raw;
  const exitText =
    last.exitCode !== null ? `exit=${last.exitCode}` : last.status || (last.isError ? 'err' : 'ok');
  return `（末条: ${snippet} ${exitText}）`;
}

// 方案 A：零 Token 确定性自动对拍引擎，从 transcript.jsonl 抽取客观证据并落库 audits + activity_events
export function runAutoEvidenceAudit(
  store: LedgerStore,
  paths: ResolvedPaths,
  input: RunAutoAuditInput,
): { readonly audit: AuditRecord; readonly evidence: AuditEvidence } {
  const evidence = extractAuditEvidence(
    input.conversationId,
    getTranscriptPath(paths.brainDir, input.conversationId),
    input.trigger === 'conv_turn_finished' ? { latestTurnOnly: true } : {},
  );

  let verdict: AuditVerdict = evidence.suggestedVerdict;
  if (verdict === 'pass_offline' && (input.pendingExternal?.length ?? 0) > 0) {
    verdict = 'pass_with_pending';
  }

  const digestFields = extractTurnDigestFromReply(evidence.lastAssistantReply, {
    modifiedFiles: evidence.modifiedFiles,
    commands: evidence.commands,
    errors: evidence.errors,
    suggestedVerdict: verdict,
  });

  const prefix =
    input.trigger === 'stop_hook_ready'
      ? '[自动对拍·Stop兜底]'
      : input.trigger === 'conv_turn_finished'
        ? '[自动对拍·普通会话]'
        : '[自动对拍]';
  const factSummary = `改 ${evidence.modifiedFiles.length} 文件 · 跑 ${evidence.commands.length} 命令${formatLastCommandHint(evidence)}`;
  let notes: string;
  if (evidence.claimRisks.length > 0) {
    notes = `${prefix} 硬风险(${evidence.claimRisks.length})：${evidence.claimRisks.join('；')}｜${factSummary}`;
  } else if (!evidence.fileExists) {
    notes = `${prefix} 未找到 transcript.jsonl，无法核验命令记录`;
  } else if (verdict === 'info_only') {
    notes = `${prefix} 只读方案/调研产出（0 文件改动）${digestFields.needsUserAction ? '，含待你确认/拍板项' : ''}`;
  } else {
    const suffix = verdict === 'pass_with_pending' ? '｜含外部/真机待验项' : '';
    notes = `${prefix} ${factSummary}${suffix}`;
  }

  const audit = store.insertAudit({
    ticketId: input.ticketId,
    conversationId: input.conversationId,
    verdict,
    evidence,
    notes,
  });

  store.insertActivityEvent(input.conversationId, input.projectId, 'audit', {
    auditId: audit.id,
    verdict: audit.verdict,
    notes: audit.notes,
    auto: true,
    trigger: input.trigger,
  });

  return { audit, evidence };
}
