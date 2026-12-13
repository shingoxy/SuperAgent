import type { LedgerStore } from './db.js';
import { getTranscriptPath } from './paths.js';
import { extractAuditEvidence, extractTurnDigestFromReply } from './transcript.js';
import type {
  AuditEvidence,
  AuditRecord,
  AuditVerdict,
  ConversationSummary,
  ReportRecord,
  ResolvedPaths,
  TicketRecord,
} from './types.js';

export type AutoAuditTrigger = 'worker_ready' | 'stop_hook_ready' | 'conv_turn_finished';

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
  let notes: string;
  if (evidence.claimRisks.length > 0) {
    notes = `${prefix} 发现 ${evidence.claimRisks.length} 条风险：${evidence.claimRisks.join('；')}`;
  } else if (!evidence.fileExists) {
    notes = `${prefix} 未找到 transcript.jsonl，无法核验命令记录`;
  } else if (verdict === 'info_only') {
    notes = `${prefix} 只读方案/调研产出（0 文件改动）${digestFields.needsUserAction ? '，含待你确认/拍板项' : ''}`;
  } else {
    const suffix = verdict === 'pass_with_pending' ? '（含外部/真机待验项）' : '';
    notes = `${prefix} 已核对 ${evidence.commands.length} 条命令与 ${evidence.modifiedFiles.length} 个变更文件${suffix}`;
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
