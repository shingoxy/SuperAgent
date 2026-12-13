import { classifyModifiedFile, evaluateAuditRisk } from './audit-risk.js';
import type { LedgerStore } from './db.js';
import { getTranscriptPath } from './paths.js';
import { extractAuditEvidence, extractTurnDigestFromReply } from './transcript.js';
import type {
  AuditEvidence,
  AuditRecord,
  AuditRiskAssessment,
  AuditVerdict,
  AutoAuditPolicy,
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
  readonly autoAuditPolicy?: AutoAuditPolicy;
  readonly maxAutoAuditsPerHour?: number;
  readonly autoAuditsLastHour?: number;
  readonly ticketId?: string | null;
  readonly nowMs: number;
  readonly recentWindowMs?: number;
}

export interface AutoLlmAuditDecision {
  readonly trigger: boolean;
  readonly skipReason?:
    | 'disabled'
    | 'policy_off'
    | 'not_ready'
    | 'already_audited'
    | 'low_risk'
    | 'quota_exceeded';
  readonly risk: AuditRiskAssessment | null;
}

// 兼容既有复杂度判定导出，内部统一委托确定性风险评估器
export function isComplexAuditCandidate(
  audit: AuditRecord,
  ticketId: string | null = null,
): boolean {
  return evaluateAuditRisk(audit.evidence, { ticketId }).shouldAutoDeepAudit;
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

// 综合三档二审策略、风险分级、SQLite 持久化状态与小时配额，返回可解释调度决策
export function evaluateAutoLlmAuditDecision(
  input: AutoLlmAuditTriggerInput,
): AutoLlmAuditDecision {
  if (!input.hasLsEndpoint || input.memoryConsent !== 'granted') {
    return { trigger: false, skipReason: 'disabled', risk: null };
  }

  const effectivePolicy: AutoAuditPolicy =
    input.autoAuditPolicy ?? (input.autoLlmAudit === false ? 'off' : 'risk_based');
  if (effectivePolicy === 'off' || input.autoLlmAudit === false) {
    return { trigger: false, skipReason: 'policy_off', risk: null };
  }

  const { conv } = input;
  if (!conv || conv.notFullyIdle || conv.stepCount < 2) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }
  if (
    input.projectIsSystem ||
    input.projectIsOutsideProject ||
    !conv.projectId ||
    conv.projectId === 'outside-of-project'
  ) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }
  if (input.masterConversationId && conv.conversationId === input.masterConversationId) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }
  if (input.isAuditorConversation || input.isInFlight) {
    return { trigger: false, skipReason: 'already_audited', risk: null };
  }

  const windowMs = input.recentWindowMs ?? DEFAULT_RECENT_WINDOW_MS;
  if (input.nowMs - conv.lastModifiedMs > windowMs) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }
  if (conv.lastModifiedMs <= input.ackMs || input.lastDispatchedMs >= conv.lastModifiedMs) {
    return { trigger: false, skipReason: 'already_audited', risk: null };
  }

  const audit = input.latestAudit;
  if (!audit || audit.conversationId !== conv.conversationId) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }
  if (
    audit.auditTier === 'deep_ai' ||
    audit.deepStatus === 'running' ||
    audit.deepStatus === 'queued' ||
    audit.deepStatus === 'completed' ||
    audit.notes.startsWith('[独立二审')
  ) {
    return { trigger: false, skipReason: 'already_audited', risk: null };
  }

  const auditedMs = Date.parse(audit.auditedAt) || 0;
  if (auditedMs < conv.lastModifiedMs) {
    return { trigger: false, skipReason: 'not_ready', risk: null };
  }

  const risk = evaluateAuditRisk(audit.evidence, { ticketId: input.ticketId ?? null });

  if (effectivePolicy === 'all_code_changes') {
    const hasAnyCodeChange = (audit.evidence.modifiedFiles ?? []).some((f) => {
      const cat = classifyModifiedFile(f);
      return cat !== 'doc_or_asset';
    });
    if (!hasAnyCodeChange && risk.riskLevel !== 'high') {
      return { trigger: false, skipReason: 'low_risk', risk };
    }
  } else if (!risk.shouldAutoDeepAudit) {
    return { trigger: false, skipReason: 'low_risk', risk };
  }

  const maxPerHour = Math.max(1, input.maxAutoAuditsPerHour ?? 8);
  if (typeof input.autoAuditsLastHour === 'number' && input.autoAuditsLastHour >= maxPerHour) {
    return { trigger: false, skipReason: 'quota_exceeded', risk };
  }

  return { trigger: true, risk };
}

// 判定近期刚结束或进入待审的任务是否应自动拉起独立 LLM 二审
export function shouldTriggerAutoLlmAudit(input: AutoLlmAuditTriggerInput): boolean {
  return evaluateAutoLlmAuditDecision(input).trigger;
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

// 方案 A：零 Token 确定性自动对拍引擎，按工单起始步号切片抽取客观证据、评估风险并落库
export function runAutoEvidenceAudit(
  store: LedgerStore,
  paths: ResolvedPaths,
  input: RunAutoAuditInput,
): { readonly audit: AuditRecord; readonly evidence: AuditEvidence } {
  const asg = input.ticketId ? store.getAssignmentByConversation(input.conversationId) : null;
  const extractOpts =
    asg && asg.ticketId === input.ticketId && typeof asg.startStepIndex === 'number'
      ? { sinceStepIndex: asg.startStepIndex }
      : input.trigger === 'conv_turn_finished'
        ? { latestTurnOnly: true }
        : {};
  const evidence = extractAuditEvidence(
    input.conversationId,
    getTranscriptPath(paths.brainDir, input.conversationId),
    extractOpts,
  );

  let verdict: AuditVerdict = evidence.suggestedVerdict;
  if (verdict === 'pass_offline' && (input.pendingExternal?.length ?? 0) > 0) {
    verdict = 'pass_with_pending';
  }

  const risk = evaluateAuditRisk(
    { ...evidence, suggestedVerdict: verdict },
    { ticketId: input.ticketId, pendingExternal: input.pendingExternal },
  );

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
    auditTier: 'rule_auto',
    deepStatus: 'none',
    riskLevel: risk.riskLevel,
    riskScore: risk.riskScore,
    riskReasons: risk.riskReasons,
  });

  store.insertActivityEvent(input.conversationId, input.projectId, 'audit', {
    auditId: audit.id,
    verdict: audit.verdict,
    notes: audit.notes,
    auditTier: 'rule_auto',
    riskLevel: risk.riskLevel,
    riskScore: risk.riskScore,
    auto: true,
    trigger: input.trigger,
  });

  return { audit, evidence };
}
