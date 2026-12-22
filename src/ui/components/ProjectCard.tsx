import { Glyph } from './DeckArt';
import React, { useRef, useState } from 'react';
import { isOpenStage } from '../../core/ticket-stage.js';
import type {
  AuditVerdict,
  LiveActionSnapshot,
  MessageAttachmentInput,
  PipelineStepState,
  ProjectDeckCard,
  ProjectStatus,
  TicketControlAction,
} from '../../core/types.js';
import {
  extractFilesFromClipboard,
  readFilesToAttachments,
  toAttachmentPayloads,
  type UiAttachmentItem,
} from '../attachments';
import type { DeckSurface, HostCapabilitiesSummary } from '../bridge.js';

export interface ProjectCardProps {
  readonly mediaNotice?: React.ReactNode;
  readonly card: ProjectDeckCard;
  readonly surface: DeckSurface;
  readonly capabilities: HostCapabilitiesSummary;
  readonly selected: boolean;
  readonly located?: boolean;
  readonly locatedConversationId?: string | null;
  readonly controlBusy?: boolean;
  readonly mediaPending?: boolean;
  readonly compact?: boolean;
  readonly branchColor?: string;
  readonly threadLinked?: boolean;
  readonly threadFiltered?: boolean;
  readonly linkedThreadTitle?: string;
  readonly onToggleThreadFilter?: (projectId: string) => void;
  readonly onQuickAssign?: (projectId: string) => void;
  readonly onSuperAgentTriage?: (card: ProjectDeckCard) => void;
  readonly onQuickReply?: (
    conversationId: string,
    text: string,
    projectId: string,
    attachments?: readonly MessageAttachmentInput[],
  ) => Promise<void>;
  readonly onSelect: (card: ProjectDeckCard, conversationId?: string) => void;
  readonly onControl: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
  readonly onDeepAudit?: (card: ProjectDeckCard, conversationId?: string) => void;
  readonly onSendMessage: (text: string) => void;
  readonly onAttachContext: (label: string, text: string) => void;
  readonly onOpenWorkspace: (localPath: string) => void;
}

interface WorkerNodeItem {
  readonly key: string;
  readonly badge: string;
  readonly title: string;
  readonly summary: string;
  readonly workerStatus: ProjectStatus;
  readonly stateLabel: string;
  readonly stateTone: '' | 'warn' | 'crit' | 'done';
  readonly toolName: string | null;
  readonly lastActivityMs: number;
  readonly conversationId?: string;
  readonly isFinished?: boolean;
}

const STATUS_LABELS: Readonly<Record<ProjectStatus, string>> = {
  attention: '待拍板',
  blocked: '受阻告警',
  stalled: '执行待查',
  review: '待验收',
  working: '执行中',
  idle: '空闲',
};

const VERDICT_LABELS: Readonly<Record<AuditVerdict, string>> = {
  pass_offline: '离线验证 ✓',
  pass_with_pending: '真机待验 ⚠',
  info_only: '方案/调研 ✓',
  incomplete: '待补证',
  contradiction: '证据矛盾 !',
  failed: '验证失败 ✕',
};

function formatRelativeTime(ms: number): string {
  if (!ms) return '暂无活动';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s 前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h 前`;
  return `${Math.floor(diffHour / 24)}d 前`;
}

function stepSegClass(st: PipelineStepState): string {
  if (st === 'done') return 'seg done';
  if (st === 'active') return 'seg active';
  if (st === 'blocked') return 'seg blocked';
  return 'seg';
}

function countDoneSteps(card: ProjectDeckCard): number {
  const { execute, summarize, auditSubmit, verified } = card.pipelineSteps;
  return [execute, summarize, auditSubmit, verified].filter((s) => s === 'done').length;
}

function workerStateForStatus(
  status: ProjectStatus,
  overdue: boolean,
): { readonly label: string; readonly tone: '' | 'warn' | 'crit' | 'done' } {
  if (status === 'attention') return { label: '待拍板', tone: 'warn' };
  if (status === 'stalled') return { label: '执行待查', tone: 'crit' };
  if (status === 'blocked') return { label: '失联/受阻', tone: 'crit' };
  if (overdue) return { label: '汇报逾期', tone: 'warn' };
  if (status === 'review') return { label: '待验收', tone: '' };
  if (status === 'working') return { label: '执行中', tone: '' };
  return { label: '已完成', tone: 'done' };
}

function runtimeSummary(snap: LiveActionSnapshot | null | undefined, summary: string) {
  const hint = snap?.runtimeHint || (snap?.isStalled ? '执行待查' : '');
  return hint ? `${hint} · ${summary}` : summary;
}

// 从真实工单、活跃对话与轨迹快照中萃取子 Worker 节点，供卡片与 SVG 连线复用
export function extractProjectWorkers(card: ProjectDeckCard): WorkerNodeItem[] {
  const openTickets = card.tickets.filter((t) => isOpenStage(t.stage));
  const primaryTickets =
    openTickets.length > 0 ? openTickets : card.activeTicket && isOpenStage(card.activeTicket.stage) ? [card.activeTicket] : [];

  const workers: WorkerNodeItem[] = [];
  const usedConvIds = new Set<string>();
  const {
    heartbeatOverdue,
    latestReport,
    liveSnapshots,
    activeConversations,
    recentConversations,
    turnDigest,
  } = card;

  for (let i = 0; i < primaryTickets.length; i += 1) {
    const ticket = primaryTickets[i]!;
    // 工单、活跃列表与快照的排序独立，不能按下标配对。
    const report = latestReport?.ticketId === ticket.id ? latestReport : null;
    const convId =
      card.ticketConversations?.find((item) => item.ticketId === ticket.id)?.conversationId ??
      (card.pendingAttention?.ticketId === ticket.id ? card.pendingAttention.conversationId : undefined) ??
      (report && (!ticket.activeAssignmentId || report.assignmentId === ticket.activeAssignmentId)
        ? report.conversationId : undefined) ??
      (!card.ticketConversations && primaryTickets.length === 1 && activeConversations.length === 0 && liveSnapshots.length === 1
        ? liveSnapshots[0]?.conversationId : undefined);
    const snap = liveSnapshots.find((item) => item.conversationId === convId);
    const conv = activeConversations.find((item) => item.conversationId === convId);
    if (convId) usedConvIds.add(convId);

    const st: ProjectStatus = snap?.isStalled
      ? 'stalled'
      : ticket.stage === 'person/attention'
        ? 'attention'
        : ticket.stage === 'person/blocked'
          ? 'blocked'
          : ticket.stage === 'person/review'
            ? 'review'
            : 'working';
    const isTicketFinished =
      !conv && ticket.stage === 'person/review';
    const meta = workerStateForStatus(st, i === 0 && heartbeatOverdue);

    const summary = snap?.summary && (snap.isStalled || snap.lastStepMs > (report ? Date.parse(report.createdAt) : 0))
        ? snap.summary
        : (report?.conversationId === convId && report?.summary) ||
          snap?.summary || conv?.preview || ticket.goal || '等待子 Agent 汇报进展';

    workers.push({
      key: `tkt_${ticket.id}`,
      badge: `AG / 0${workers.length + 1}`,
      title: ticket.title,
      summary: runtimeSummary(snap, summary),
      workerStatus: ticket.dispatchState === 'waiting' ? 'idle' : st,
      stateLabel: ticket.dispatchState === 'waiting' ? '写入排队中'
        : ticket.dispatchState === 'sending' ? '派发中'
        : ticket.accessMode === 'read' ? '只读 · ' + meta.label : meta.label,
      stateTone: meta.tone,
      toolName: snap?.toolName ?? null,
      lastActivityMs: snap?.lastStepMs ?? card.lastActivityMs,
      conversationId: convId,
      isFinished: isTicketFinished,
    });
  }

  for (const conv of activeConversations) {
    if (usedConvIds.has(conv.conversationId)) continue;
    usedConvIds.add(conv.conversationId);

    const snap = liveSnapshots.find((s) => s.conversationId === conv.conversationId) ?? null;
    const st: ProjectStatus = snap?.isStalled ? 'stalled' : 'working';
    const meta = workerStateForStatus(st, workers.length === 0 && heartbeatOverdue);

    workers.push({
      key: `conv_${conv.conversationId}`,
      badge: `AG / 0${workers.length + 1}`,
      title: conv.title || `对话 ${conv.conversationId.slice(0, 8)}`,
      summary: runtimeSummary(snap, snap?.summary || conv.preview || '对话正在执行中'),
      workerStatus: st,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: snap?.toolName ?? null,
      lastActivityMs: snap?.lastStepMs ?? conv.lastModifiedMs,
      conversationId: conv.conversationId,
      isFinished: false,
    });
  }

  for (const snap of liveSnapshots) {
    if (usedConvIds.has(snap.conversationId)) continue;
    usedConvIds.add(snap.conversationId);

    // 区分仍在执行的快照与近期刚结束的对话快照，避免已结束子会话被误判为「执行中」
    const recentConv = recentConversations.find((c) => c.conversationId === snap.conversationId) ?? null;
    const isActiveConv = activeConversations.some((c) => c.conversationId === snap.conversationId);
    const isFinished =
      !isActiveConv &&
      (recentConv
        ? !recentConv.notFullyIdle && recentConv.status !== 'CASCADE_RUN_STATUS_RUNNING'
        : snap.status === 'DONE');
    const isUnackedDigest = Boolean(
      turnDigest && turnDigest.conversationId === snap.conversationId && !turnDigest.acknowledged,
    );

    if (isFinished && !isUnackedDigest && workers.length > 0) {
      continue;
    }

    if (isFinished) {
      const st: ProjectStatus = isUnackedDigest ? 'review' : 'idle';
      workers.push({
        key: `snap_${snap.conversationId}`,
        badge: `AG / 0${workers.length + 1}`,
        title:
          recentConv?.title ||
          (isUnackedDigest ? turnDigest?.title : undefined) ||
          `会话 ${snap.conversationId.slice(0, 8)}`,
        summary:
          isUnackedDigest && turnDigest?.whatGenerated
            ? turnDigest.whatGenerated
            : snap.summary || recentConv?.preview || '本轮已结束',
        workerStatus: st,
        stateLabel: isUnackedDigest ? '已完成 · 待确认' : '已结束',
        stateTone: 'done',
        toolName: snap.toolName,
        lastActivityMs: recentConv?.lastModifiedMs ?? snap.lastStepMs,
        conversationId: snap.conversationId,
        isFinished: true,
      });
      continue;
    }

    const st: ProjectStatus = snap.isStalled ? 'stalled' : 'working';
    const meta = workerStateForStatus(st, false);
    workers.push({
      key: `snap_${snap.conversationId}`,
      badge: `AG / 0${workers.length + 1}`,
      title: recentConv?.title || `会话 ${snap.conversationId.slice(0, 8)}`,
      summary: runtimeSummary(snap, snap.summary),
      workerStatus: st,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: snap.toolName,
      lastActivityMs: snap.lastStepMs,
      conversationId: snap.conversationId,
      isFinished: false,
    });
  }

  if (
    turnDigest &&
    !turnDigest.acknowledged &&
    !usedConvIds.has(turnDigest.conversationId)
  ) {
    usedConvIds.add(turnDigest.conversationId);
    workers.push({
      key: `digest_${turnDigest.conversationId}`,
      badge: `AG / 0${workers.length + 1}`,
      title: turnDigest.title || `会话 ${turnDigest.conversationId.slice(0, 8)}`,
      summary: turnDigest.whatGenerated,
      workerStatus: 'review',
      stateLabel: '已完成 · 待确认',
      stateTone: 'done',
      toolName: null,
      lastActivityMs: Date.parse(turnDigest.finishedAt) || card.lastActivityMs,
      conversationId: turnDigest.conversationId,
      isFinished: true,
    });
  }

  if (
    workers.length === 0 &&
    (card.status !== 'idle' ||
      card.summaryPacket.ready ||
      Boolean(card.latestReport) ||
      Boolean(card.latestAudit))
  ) {
    const meta = workerStateForStatus(card.status, heartbeatOverdue);
    const recent = recentConversations[0];
    workers.push({
      key: `sum_${card.project.id}`,
      badge: 'AG / 01',
      title: card.summaryPacket.title || recent?.title || `${card.project.name} 主执行`,
      summary: card.summaryPacket.summary || recent?.preview || '等待首次上报',
      workerStatus: card.status,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: null,
      lastActivityMs: card.lastActivityMs,
      conversationId: recent?.conversationId ?? turnDigest?.conversationId,
      isFinished: card.status === 'idle' || card.status === 'review',
    });
  }

  return workers;
}

// 返回与 DOM data-node-id 完全一致的子节点标识列表，供 TreeConnectors 绘制连线
export function getProjectWorkerKeys(card: ProjectDeckCard): string[] {
  return extractProjectWorkers(card).map((worker) => `worker-${card.project.id}-${worker.key}`);
}

export const ProjectCard: React.FC<ProjectCardProps> = ({
  mediaNotice,
  card,
  surface,
  capabilities,
  selected,
  located = false,
  locatedConversationId = null,
  controlBusy = false,
  mediaPending = false,
  compact = false,
  branchColor,
  threadLinked = false,
  threadFiltered = false,
  linkedThreadTitle,
  onToggleThreadFilter,
  onQuickAssign,
  onSuperAgentTriage,
  onQuickReply,
  onSelect,
  onControl,
  onDeepAudit,
  onSendMessage,
  onAttachContext,
  onOpenWorkspace,
}) => {
  const [replyText, setReplyText] = useState('');
  const [replyAttachments, setReplyAttachments] = useState<readonly UiAttachmentItem[]>([]);
  const [replyError, setReplyError] = useState<string | null>(null);
  const [replyBusy, setReplyBusy] = useState(false);
  const replyFileRef = useRef<HTMLInputElement>(null);

  const {
    project,
    status,
    activeTicket,
    pendingAttention,
    latestAudit,
    pipelineSteps,
    attentionAssessment,
    summaryPacket,
    turnDigest,
    heartbeatOverdue,
    secondsSinceWorkerReport,
    progressPct,
  } = card;

  const addReplyFiles = async (files: FileList | readonly File[]) => {
    setReplyError(null);
    try {
      const next = await readFilesToAttachments(files, replyAttachments.length);
      if (next.length > 0) {
        setReplyAttachments((prev) => [...prev, ...next]);
      }
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : String(err));
    }
  };

  const submitQuickReply = async () => {
    const trimmed = replyText.trim();
    if ((!trimmed && replyAttachments.length === 0) || !turnDigest || !onQuickReply || replyBusy) {
      return;
    }
    setReplyBusy(true);
    setReplyError(null);
    try {
      const payloads =
        replyAttachments.length > 0 ? toAttachmentPayloads(replyAttachments) : undefined;
      await onQuickReply(turnDigest.conversationId, trimmed, project.id, payloads);
      setReplyText('');
      setReplyAttachments([]);
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : String(err));
    } finally {
      setReplyBusy(false);
    }
  };

  const primaryConv = card.activeConversations[0] ?? card.recentConversations[0] ?? null;
  const isSlimGlobal = surface === 'global';
  const fxClass = `fx-${status}`;
  const doneSteps = countDoneSteps(card);
  const workers = compact ? [] : extractProjectWorkers(card);
  const [expanded, setExpanded] = useState(false);
  const visibleWorkers = expanded ? workers : workers.filter((w, i) =>
    i < 4 || (located && locatedConversationId && w.conversationId === locatedConversationId) ||
    w.workerStatus === 'attention' || w.workerStatus === 'blocked' || w.workerStatus === 'stalled',
  );
  const digestWorkerIdx = turnDigest
    ? (() => {
        const hit = workers.findIndex((w) => w.conversationId === turnDigest.conversationId);
        return hit;
      })()
    : -1;

  const issueCls = status === 'blocked' || status === 'stalled' ? ' is-issue' : '';
  const decisionCls = status === 'attention' ? ' is-decision' : '';
  const highlightCls = attentionAssessment.highlighted ? ' is-highlighted' : '';

  const askAuditPrompt = () => {
    const targetRef = activeTicket
      ? `工单 ${activeTicket.id}（${activeTicket.title}）`
      : primaryConv
        ? `对话 ${primaryConv.conversationId}`
        : `项目 ${project.name}`;
    return `请调用 ticket_audit_evidence 对 ${targetRef} 进行独立二审，核对汇总声明与真实命令退出码。`;
  };

  const buildContextPayload = () =>
    JSON.stringify(
      {
        projectId: project.id,
        projectName: project.name,
        status,
        ticketId: activeTicket?.id ?? null,
        progressPct,
        heartbeatOverdue,
        summaryReady: summaryPacket.ready,
        summarySource: summaryPacket.source,
        attentionReason: attentionAssessment.reasonCode,
      },
      null,
      2,
    );

  return (
    <div
      className={`branch-col${isSlimGlobal ? ' project-glass' : ''}`}
      style={branchColor ? ({ '--branch-c': branchColor } as React.CSSProperties) : undefined}
    >
      {/* 第 3 层：项目分支部门头 */}
      <article
        className={`branch-project ${isSlimGlobal ? '' : fxClass}${issueCls}${decisionCls}${highlightCls}${
          selected ? ' is-selected' : ''
        }${located ? ' is-located' : ''}${threadLinked ? ' is-thread-linked' : ''}`}
        data-node-id={`proj-${project.id}`}
        data-project-id={project.id}
        data-status={status}
        data-highlighted={attentionAssessment.highlighted ? 'true' : 'false'}
        data-located={located ? 'true' : 'false'}
        data-thread-linked={threadLinked ? 'true' : 'false'}
      >
        <div className="branch-title-row">
            {isSlimGlobal && <Glyph name="folder" />}
          <strong className="branch-name">
            {card.pinned ? '★ ' : ''}
            {project.name}
          </strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <small className="card-meta">
                {isSlimGlobal ? `${workers.length} 个会话` :
                  progressPct !== null ? `${progressPct}%` : `${doneSteps} / 4 步`}
            </small>
            {!compact && onQuickAssign && (
              <button
                type="button"
                className="btn btn-compact"
                onClick={() => onQuickAssign(project.id)}
              >
                + 派活
              </button>
            )}
          </div>
        </div>

        {mediaNotice}
        {threadLinked && (
          <button
            type="button"
            className={`thread-link-badge${threadFiltered ? ' is-active' : ''}`}
            data-testid="thread-linked-badge"
            title={linkedThreadTitle ? `${linkedThreadTitle}（点击仅看相关对话）` : '点击仅看相关对话'}
            onClick={() => onToggleThreadFilter?.(project.id)}
          >
              关联当前对话{threadFiltered ? ' · 已筛选 ×' : ''}
          </button>
        )}

          {(!isSlimGlobal || heartbeatOverdue || !workers.length || (!card.latestReport && !turnDigest && !card.liveSnapshots.length)) && (
          <div className="branch-meta">
            {heartbeatOverdue ? '汇报逾期' : STATUS_LABELS[status]} ·{' '}
          {summaryPacket.ready
            ? summaryPacket.source === 'worker_report'
              ? '汇总就绪'
              : '自动汇总'
            : !card.latestReport && !turnDigest && card.liveSnapshots.length === 0
              ? '等待首次上报'
              : '汇总未就绪'}
          {` · ${formatRelativeTime(card.lastActivityMs)}`}
          </div>)}

          {card.deepAuditRunning && status === 'review' && !pendingAttention ? null : attentionAssessment.highlighted ? (
          <div
            className={`action-alert${
              attentionAssessment.urgency === 'critical' ? ' is-critical' : ''
            }`}
            data-testid="highlight-banner"
          >
            {isSlimGlobal
                ? attentionAssessment.reasonLabel
              : `需你处理（${attentionAssessment.reasonLabel}）：${attentionAssessment.actionPrompt}`}
          </div>
        ) : (
          attentionAssessment.triageSummary && (
            <div className="triage-note line-clamp-2" data-testid="triage-note">
              🧭 {attentionAssessment.triageSummary}
            </div>
          )
        )}

          {(!isSlimGlobal || card.deepAuditRunning || latestAudit || summaryPacket.ready || card.reviseStatus) && (
          <div className="branch-verdict">
          {card.deepAuditRunning ? (
            <span data-testid="audit-verdict">◇ 独立二审进行中…</span>
          ) : latestAudit ? (
            <span data-testid="audit-verdict">
              ◇ {VERDICT_LABELS[latestAudit.verdict]}
              {latestAudit.evidence?.modifiedFiles?.length > 0 &&
              latestAudit.evidence.modifiedFiles.every((f) =>
                /\.(md|mdx|txt|rst|adoc|png|jpe?g|webp|gif|svg|ico|log)$/i.test(f),
              ) &&
              latestAudit.verdict === 'info_only'
                ? '（纯文档变更）'
                : !latestAudit.evidence?.fileExists && latestAudit.verdict === 'incomplete'
                  ? '（缺少轨迹证据）'
                  : ''}{' '}
              ·{' '}
              {latestAudit.deepStatus === 'failed' ? (
                <>
                  <span style={{ color: 'var(--c-red)' }}>独立二审异常</span>
                  {onDeepAudit && (
                    <>
                      {' '}
                      <button
                        type="button"
                        className="btn btn-compact"
                        data-testid={`card-retry-audit-${project.id}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeepAudit(card, latestAudit.conversationId);
                        }}
                      >
                        重试复核
                      </button>
                    </>
                  )}
                </>
              ) : (
                <>
                  {attentionAssessment.auditStageLabel ??
                    ((latestAudit.auditTier
                      ? latestAudit.auditTier !== 'deep_ai'
                      : latestAudit.notes.includes('[自动对拍'))
                      ? 'Auditor 已自动对拍'
                      : 'Auditor 已深度复核')}
                  {latestAudit.recommendation === 'approve' && '（二审建议放行）'}
                </>
              )}
            </span>
          ) : (
            <span data-testid="audit-verdict">
              ◇{' '}
              {attentionAssessment.auditStageLabel ??
                (summaryPacket.ready ? '待 Auditor 审核' : '未送审（执行中/门禁拦截）')}
            </span>
          )}
          {card.reviseStatus && (
            <div style={{ marginTop: 4 }}>
              <span
                className={`stamp ${
                  card.reviseStatus.status === 'sent'
                    ? 'st-audit'
                    : card.reviseStatus.status === 'failed'
                      ? 'st-red'
                      : 'st-amber'
                }`}
                data-testid="card-revise-status"
              >
                {card.reviseStatus.status === 'sent'
                  ? `正在整改（第 ${card.reviseStatus.round}/${card.reviseStatus.maxRounds} 轮）`
                  : card.reviseStatus.status === 'failed'
                    ? `整改投递失败`
                    : `整改待投递（第 ${card.reviseStatus.round}/${card.reviseStatus.maxRounds} 轮）`}
              </span>
            </div>
          )}
          </div>)}

        {compact && (
          <div className="card-meta" style={{ marginTop: 4 }}>
            {summaryPacket.summary}
          </div>
        )}
      </article>

      {/* 第 4 层：项目下辖 Child Worker 卡片 */}
      {workers.length > 0 && (
        <div className="branch-workers">
          {visibleWorkers.map((worker) => {
            const idx = workers.indexOf(worker);
            const reviewing = card.deepAuditRunning && (latestAudit?.conversationId
              ? latestAudit.conversationId === worker.conversationId
              : workers.length === 1);
            // 流水线来自项目主工单，不能把它复制给旁支会话。
            const showPipeline = !worker.isFinished && worker.workerStatus !== 'idle' && !card.deepAuditRunning &&
              (activeTicket ? worker.key === `tkt_${activeTicket.id}` : workers.length === 1) &&
              (!latestAudit || latestAudit.conversationId === worker.conversationId) &&
              (!card.latestReport || card.latestReport.conversationId === worker.conversationId);
            const workerFx = worker.isFinished || reviewing ? 'fx-review' : `fx-${worker.workerStatus}`;
            const showDigestBox = Boolean(
              turnDigest && !turnDigest.acknowledged && idx === digestWorkerIdx,
            );

            const isLocatedWorker = Boolean(
              located &&
                locatedConversationId &&
                worker.conversationId === locatedConversationId,
            );
            return (
              <article
                key={worker.key}
                className={`worker-node${workerFx ? ` ${workerFx}` : ''}${
                  worker.workerStatus === 'attention' ? ' is-decision' : ''
                }${
                  worker.workerStatus === 'blocked' || worker.workerStatus === 'stalled'
                    ? ' is-issue'
                    : ''
                }${isLocatedWorker ? ' is-located' : ''}`}
                data-node-id={`worker-${project.id}-${worker.key}`}
                data-worker-conv-id={worker.conversationId ?? ''}
                data-worker-status={worker.workerStatus}
                data-located={isLocatedWorker ? 'true' : 'false'}
              >
                <div className="worker-row">
                  <span className={`worker-state ${reviewing ? 'auditing' : worker.stateTone}`}>
                    ● {reviewing ? '独立复核中' : worker.stateLabel}
                  </span>
                  <small className="worker-id">{isSlimGlobal ? formatRelativeTime(worker.lastActivityMs) : worker.badge}</small>
                </div>

                <div className="worker-title">{worker.title}</div>
                {isSlimGlobal && showDigestBox ? (
                  <div className="card-meta">
                    {turnDigest!.modifiedFilesCount > 0
                      ? `改 ${turnDigest!.modifiedFilesCount} 文件 · `
                      : ''}
                    执行 {turnDigest!.commandsCount} 命令
                  </div>
                ) : (
                  <p className={`worker-summary${isSlimGlobal ? ' line-clamp-2' : ''}`}>
                    {worker.summary}
                  </p>
                )}

                {showPipeline && (
                  <div className="step-track" aria-label="阶段进度轨道">
                    <i className={stepSegClass(pipelineSteps.execute)} title="① 执行" />
                    <i className={stepSegClass(pipelineSteps.summarize)} title="② 汇总" />
                    <i className={stepSegClass(pipelineSteps.auditSubmit)} title="③ 送审" />
                    <i className={stepSegClass(pipelineSteps.verified)} title="④ 核验" />
                  </div>
                )}

                <div className="worker-base">
                  {showPipeline && <span>{doneSteps > 0 ? `已完成 ${doneSteps} / 4 步` : '等待首步完成'}</span>}
                  {idx === 0 && secondsSinceWorkerReport !== null &&
                    (!card.latestReport || card.latestReport.conversationId === worker.conversationId) && (
                    <span
                      data-testid="heartbeat-indicator"
                      style={{ color: heartbeatOverdue ? 'var(--c-red)' : undefined }}
                    >
                      {heartbeatOverdue
                        ? `汇报已逾期 (${Math.floor(secondsSinceWorkerReport / 60)}m)`
                        : `上次汇报 ${Math.floor(secondsSinceWorkerReport / 60)}m 前`}
                    </span>
                  )}
                  {!isSlimGlobal && <span>{formatRelativeTime(worker.lastActivityMs)}</span>}
                </div>

                {!isSlimGlobal && idx === 0 && pendingAttention && pendingAttention.options.length > 0 && (
                  <div className="card-actions">
                    {pendingAttention.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        className="btn btn-primary"
                        onClick={() => onControl('resume', card, opt)}
                      >
                        拍板：{opt}
                      </button>
                    ))}
                  </div>
                )}

                {showDigestBox && turnDigest && (
                  <div className="digest-box" data-testid="turn-digest-box">
                    <div className={isSlimGlobal ? 'line-clamp-2' : undefined}>
                      <strong>重点输出：</strong>
                      <span>{turnDigest.whatGenerated}</span>
                    </div>
                    {(turnDigest.recoveredErrorCount ?? 0) > 0 && !turnDigest.actionNeeded && (
                      <div className="recovered-note" data-testid="recovered-errors-note">
                        ✓ 执行中 {turnDigest.recoveredErrorCount} 处中间报错已自动修复并通过验证，已过滤不打扰
                      </div>
                    )}
                    {turnDigest.actionNeeded && (
                      <div className={`digest-action${isSlimGlobal ? ' line-clamp-2' : ''}`}>
                        <strong>需你确认：</strong>
                        <span>{turnDigest.actionNeeded}</span>
                      </div>
                    )}
                    {!isSlimGlobal && onQuickReply && (
                      <>
                        {replyAttachments.length > 0 && (
                          <div className="attachment-strip" data-testid="quick-reply-attachments">
                            {replyAttachments.map((att) => (
                              <div key={att.id} className="attachment-chip">
                                {att.isImage && att.previewUrl ? (
                                  <img
                                    src={att.previewUrl}
                                    alt={att.name}
                                    className="attachment-thumb"
                                  />
                                ) : (
                                  <span aria-hidden="true">📄</span>
                                )}
                                <span className="attachment-name">{att.name}</span>
                                <button
                                  type="button"
                                  className="attachment-remove"
                                  aria-label={`移除 ${att.name}`}
                                  onClick={() =>
                                    setReplyAttachments((prev) =>
                                      prev.filter((item) => item.id !== att.id),
                                    )
                                  }
                                >
                                  ×
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                        {replyError && (
                          <div className="risk-box" role="alert">
                            {replyError}
                          </div>
                        )}
                        <div className="digest-reply-row">
                          <input
                            type="text"
                            className="composer-input"
                            data-testid="quick-reply-input"
                            placeholder="直接回复（支持 Ctrl+V 粘贴截图）..."
                            value={replyText}
                            disabled={replyBusy}
                            onChange={(e) => setReplyText(e.target.value)}
                            onPaste={(e) => {
                              const files = extractFilesFromClipboard(e.clipboardData);
                              if (files.length > 0) {
                                e.preventDefault();
                                void addReplyFiles(files);
                              }
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void submitQuickReply();
                              }
                            }}
                          />
                          <input
                            ref={replyFileRef}
                            type="file"
                            multiple
                            className="sr-only-input"
                            data-testid="quick-reply-file-input"
                            aria-label="附加图片或文件"
                            onChange={(e) => {
                              if (e.target.files?.length) {
                                void addReplyFiles(e.target.files);
                              }
                              e.target.value = '';
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-compact"
                            data-testid="quick-reply-attach-btn"
                            title="附加图片或文件"
                            disabled={replyBusy || replyAttachments.length >= 5}
                            onClick={() => replyFileRef.current?.click()}
                          >
                            📎
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-compact"
                            data-testid="quick-reply-send-btn"
                            disabled={replyBusy || (!replyText.trim() && replyAttachments.length === 0)}
                            onClick={() => void submitQuickReply()}
                          >
                            回复原会话
                          </button>
                        </div>
                      </>
                    )}
                    {!mediaPending && !card.pendingAttention && card.status === 'review' &&
                      !card.tickets.some(t => isOpenStage(t.stage)) && (
                      <button type="button" className="btn btn-compact" data-testid="ack-turn-btn"
                        disabled={replyBusy || controlBusy}
                        onClick={() => onControl('ack', card, '看板已阅确认')}>
                        ✓ 确认并收纳
                      </button>
                    )}
                  </div>
                )}

                {idx === 0 ? (
                  <div className="card-actions">
                    <button
                      type="button"
                      className={`btn btn-primary${isSlimGlobal ? ' btn-compact' : ''}`}
                      onClick={() => onSelect(card, worker.conversationId)}
                    >
                      查看对照
                    </button>

                    {onSuperAgentTriage && (
                      <button
                        type="button"
                        className={`btn${isSlimGlobal ? ' btn-compact' : ''}`}
                        data-testid="superagent-triage-btn"
                        onClick={() => onSuperAgentTriage(card)}
                      >
                        {isSlimGlobal ? '← 交左侧裁决' : '🧭 交 SuperAgent 研判'}
                      </button>
                    )}

                    {!isSlimGlobal && activeTicket && status === 'review' && (
                      <button
                        type="button"
                        className="btn btn-emerald"
                        disabled={controlBusy}
                        onClick={() => onControl('approve', card, '看板验收通过')}
                      >
                        批准通过
                      </button>
                    )}

                    {!isSlimGlobal && summaryPacket.ready && !latestAudit && (activeTicket || primaryConv) && (
                      <button
                        type="button"
                        className="btn btn-emerald"
                        onClick={() => onControl('reaudit', card)}
                      >
                        送审核对拍
                      </button>
                    )}

                    {!isSlimGlobal && activeTicket && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onControl(card.pinned ? 'unpin' : 'pin', card)}
                      >
                        {card.pinned ? '取消置顶' : '置顶'}
                      </button>
                    )}

                    {capabilities.canMessage && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => onSendMessage(askAuditPrompt())}
                      >
                        发给 SuperAgent 二审
                      </button>
                    )}

                    {capabilities.canUpdateContext && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          onAttachContext(`项目态势: ${project.name}`, buildContextPayload())
                        }
                      >
                        附加为上下文
                      </button>
                    )}

                    {surface !== 'global' && project.folderPaths[0] && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => onOpenWorkspace(project.folderPaths[0]!)}
                      >
                        打开工作区
                      </button>
                    )}
                  </div>
                ) : (
                  worker.conversationId && (
                    <div className="card-actions">
                      <button
                        type="button"
                        className="btn btn-primary"
                        data-testid={`worker-inspect-btn-${idx}`}
                        onClick={() => onSelect(card, worker.conversationId)}
                      >
                        查看对照
                      </button>
                    </div>
                  )
                )}
              </article>
            );
          })}
          {(expanded || visibleWorkers.length < workers.length) && (
            <button type="button" className="btn" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? '收起其他会话' : `展开其他 ${workers.length - visibleWorkers.length} 个会话`}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
