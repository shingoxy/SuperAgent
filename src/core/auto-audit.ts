import type { LedgerStore } from './db.js';
import { getTranscriptPath } from './paths.js';
import { extractAuditEvidence } from './transcript.js';
import type {
  AuditEvidence,
  AuditRecord,
  AuditVerdict,
  ReportRecord,
  ResolvedPaths,
  TicketRecord,
} from './types.js';

export type AutoAuditTrigger = 'worker_ready' | 'stop_hook_ready';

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

// 方案 A：零 Token 确定性自动对拍引擎，从 transcript.jsonl 抽取客观证据并落库 audits + activity_events
export function runAutoEvidenceAudit(
  store: LedgerStore,
  paths: ResolvedPaths,
  input: RunAutoAuditInput,
): { readonly audit: AuditRecord; readonly evidence: AuditEvidence } {
  const evidence = extractAuditEvidence(
    input.conversationId,
    getTranscriptPath(paths.brainDir, input.conversationId),
  );

  let verdict: AuditVerdict = evidence.suggestedVerdict;
  if (verdict === 'pass_offline' && (input.pendingExternal?.length ?? 0) > 0) {
    verdict = 'pass_with_pending';
  }

  const prefix = input.trigger === 'stop_hook_ready' ? '[自动对拍·Stop兜底]' : '[自动对拍]';
  let notes: string;
  if (evidence.claimRisks.length > 0) {
    notes = `${prefix} 发现 ${evidence.claimRisks.length} 条风险：${evidence.claimRisks.join('；')}`;
  } else if (!evidence.fileExists) {
    notes = `${prefix} 未找到 transcript.jsonl，无法核验命令记录`;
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
