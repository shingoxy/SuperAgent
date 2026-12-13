import React, { useState } from 'react';
import type {
  AuditVerdict,
  PipelineStepState,
  ProjectDeckCard,
  ProjectStatus,
  TicketControlAction,
  TicketStage,
} from '../../core/types.js';
import type { DeckSurface, HostCapabilitiesSummary } from '../bridge.js';

export interface ProjectCardProps {
  readonly card: ProjectDeckCard;
  readonly surface: DeckSurface;
  readonly capabilities: HostCapabilitiesSummary;
  readonly selected: boolean;
  readonly compact?: boolean;
  readonly branchColor?: string;
  readonly onQuickAssign?: (projectId: string) => void;
  readonly onQuickReply?: (
    conversationId: string,
    text: string,
    projectId: string,
  ) => Promise<void>;
  readonly onSelect: (card: ProjectDeckCard) => void;
  readonly onControl: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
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
}

const STATUS_LABELS: Readonly<Record<ProjectStatus, string>> = {
  attention: '待拍板',
  blocked: '受阻告警',
  stalled: '静默卡死',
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

const OPEN_TICKET_STAGES = new Set<TicketStage>([
  'person/attention',
  'person/review',
  'person/blocked',
  'working/queued',
  'working/active',
]);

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
  if (status === 'stalled') return { label: '静默卡死', tone: 'crit' };
  if (status === 'blocked') return { label: '失联/受阻', tone: 'crit' };
  if (overdue) return { label: '失联待查', tone: 'warn' };
  if (status === 'review') return { label: '待验收', tone: '' };
  if (status === 'working') return { label: '执行中', tone: '' };
  return { label: '已完成', tone: 'done' };
}

// 从真实工单、活跃对话与轨迹快照中萃取子 Worker 节点，供卡片与 SVG 连线复用
export function extractProjectWorkers(card: ProjectDeckCard): WorkerNodeItem[] {
  const openTickets = card.tickets.filter((t) => OPEN_TICKET_STAGES.has(t.stage));
  const primaryTickets =
    openTickets.length > 0 ? openTickets : card.activeTicket ? [card.activeTicket] : [];

  const workers: WorkerNodeItem[] = [];
  const usedConvIds = new Set<string>();
  const { heartbeatOverdue, summaryPacket, latestReport, liveSnapshots, activeConversations } = card;

  for (let i = 0; i < primaryTickets.length && workers.length < 4; i += 1) {
    const ticket = primaryTickets[i]!;
    const snap = liveSnapshots[i] ?? (i === 0 ? liveSnapshots[0] : undefined);
    const conv = activeConversations[i] ?? (i === 0 ? activeConversations[0] : undefined);
    if (conv) usedConvIds.add(conv.conversationId);
    if (snap) usedConvIds.add(snap.conversationId);

    const st: ProjectStatus = snap?.isStalled
      ? 'stalled'
      : ticket.stage === 'person/attention'
        ? 'attention'
        : ticket.stage === 'person/blocked'
          ? 'blocked'
          : ticket.stage === 'person/review'
            ? 'review'
            : 'working';
    const meta = workerStateForStatus(st, i === 0 && heartbeatOverdue);

    const summary = snap?.isStalled
      ? `静默超时 — 疑似等待人工工具审批或卡死 (${snap.silentSeconds}s)`
      : i === 0 && latestReport?.nextStep
        ? `${latestReport.summary} · 下一步：${latestReport.nextStep}`
        : snap?.summary || summaryPacket.summary || ticket.goal || '等待子 Agent 汇报进展';

    workers.push({
      key: `tkt_${ticket.id}`,
      badge: `AG / 0${workers.length + 1}`,
      title: ticket.title,
      summary,
      workerStatus: st,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: snap?.toolName ?? null,
      lastActivityMs: snap?.lastStepMs ?? card.lastActivityMs,
    });
  }

  for (const conv of activeConversations) {
    if (workers.length >= 4) break;
    if (usedConvIds.has(conv.conversationId)) continue;
    usedConvIds.add(conv.conversationId);

    const snap = liveSnapshots.find((s) => s.conversationId === conv.conversationId) ?? null;
    const st: ProjectStatus = snap?.isStalled ? 'stalled' : 'working';
    const meta = workerStateForStatus(st, workers.length === 0 && heartbeatOverdue);

    workers.push({
      key: `conv_${conv.conversationId}`,
      badge: `AG / 0${workers.length + 1}`,
      title: conv.title || `对话 ${conv.conversationId.slice(0, 8)}`,
      summary: snap?.isStalled
        ? `静默超时 — 疑似等待人工工具审批或卡死 (${snap.silentSeconds}s)`
        : snap?.summary || conv.preview || '对话正在执行中',
      workerStatus: st,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: snap?.toolName ?? null,
      lastActivityMs: snap?.lastStepMs ?? conv.lastModifiedMs,
    });
  }

  for (const snap of liveSnapshots) {
    if (workers.length >= 4) break;
    if (usedConvIds.has(snap.conversationId)) continue;
    usedConvIds.add(snap.conversationId);

    const st: ProjectStatus = snap.isStalled ? 'stalled' : 'working';
    const meta = workerStateForStatus(st, false);
    workers.push({
      key: `snap_${snap.conversationId}`,
      badge: `AG / 0${workers.length + 1}`,
      title: `会话 ${snap.conversationId.slice(0, 8)}`,
      summary: snap.isStalled
        ? `静默超时 — 疑似等待人工工具审批或卡死 (${snap.silentSeconds}s)`
        : snap.summary,
      workerStatus: st,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: snap.toolName,
      lastActivityMs: snap.lastStepMs,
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
    const recent = card.recentConversations[0];
    workers.push({
      key: `sum_${card.project.id}`,
      badge: 'AG / 01',
      title: card.summaryPacket.title || recent?.title || `${card.project.name} 主执行`,
      summary: card.summaryPacket.summary || recent?.preview || '等待子 Agent 汇报',
      workerStatus: card.status,
      stateLabel: meta.label,
      stateTone: meta.tone,
      toolName: null,
      lastActivityMs: card.lastActivityMs,
    });
  }

  return workers;
}

// 返回与 DOM data-node-id 完全一致的子节点标识列表，供 TreeConnectors 绘制连线
export function getProjectWorkerKeys(card: ProjectDeckCard): string[] {
  return extractProjectWorkers(card).map((_, idx) => `worker-${card.project.id}-${idx}`);
}

export const ProjectCard: React.FC<ProjectCardProps> = ({
  card,
  surface,
  capabilities,
  selected,
  compact = false,
  branchColor,
  onQuickAssign,
  onQuickReply,
  onSelect,
  onControl,
  onSendMessage,
  onAttachContext,
  onOpenWorkspace,
}) => {
  const [replyText, setReplyText] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);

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

  const submitQuickReply = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || !turnDigest || !onQuickReply || replyBusy) return;
    setReplyBusy(true);
    try {
      await onQuickReply(turnDigest.conversationId, trimmed, project.id);
      setReplyText('');
    } finally {
      setReplyBusy(false);
    }
  };

  const primaryConv = card.activeConversations[0] ?? card.recentConversations[0] ?? null;
  const fxClass = `fx-${status}`;
  const doneSteps = countDoneSteps(card);
  const workers = compact ? [] : extractProjectWorkers(card);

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
      className="branch-col"
      style={branchColor ? ({ '--branch-c': branchColor } as React.CSSProperties) : undefined}
    >
      {/* 第 3 层：项目分支部门头 */}
      <article
        className={`branch-project ${fxClass}${issueCls}${decisionCls}${highlightCls}${
          selected ? ' is-selected' : ''
        }`}
        data-node-id={`proj-${project.id}`}
        data-project-id={project.id}
        data-status={status}
        data-highlighted={attentionAssessment.highlighted ? 'true' : 'false'}
      >
        <div className="branch-title-row">
          <strong className="branch-name">
            {card.pinned ? '★ ' : ''}
            {project.name}
          </strong>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <small className="card-meta">
              {progressPct !== null ? `${progressPct}%` : `${doneSteps} / 4 步`}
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

        <div className="branch-meta">
          {heartbeatOverdue ? '汇报逾期' : STATUS_LABELS[status]} ·{' '}
          {summaryPacket.ready
            ? summaryPacket.source === 'worker_report'
              ? '汇总就绪'
              : '自动汇总'
            : '汇总未就绪'}
          {` · ${formatRelativeTime(card.lastActivityMs)}`}
        </div>

        {attentionAssessment.highlighted && (
          <div
            className={`action-alert${
              attentionAssessment.urgency === 'critical' ? ' is-critical' : ''
            }`}
            data-testid="highlight-banner"
          >
            需你处理（{attentionAssessment.reasonLabel}）：{attentionAssessment.actionPrompt}
          </div>
        )}

        <div className="branch-verdict">
          {latestAudit ? (
            <span data-testid="audit-verdict">◇ {VERDICT_LABELS[latestAudit.verdict]}</span>
          ) : (
            <span>◇ {summaryPacket.ready ? '已汇总·待审核' : '跟踪中'}</span>
          )}
        </div>

        {compact && (
          <div className="card-meta" style={{ marginTop: 4 }}>
            {summaryPacket.summary}
          </div>
        )}
      </article>

      {/* 第 4 层：项目下辖 Child Worker 卡片 */}
      {workers.length > 0 && (
        <div className={`branch-workers${workers.length > 1 ? ' is-multi' : ''}`}>
          {workers.map((worker, idx) => (
            <article
              key={worker.key}
              className={`worker-node${idx === 0 ? ` ${fxClass}` : ''}${
                worker.workerStatus === 'attention' ? ' is-decision' : ''
              }${
                worker.workerStatus === 'blocked' || worker.workerStatus === 'stalled'
                  ? ' is-issue'
                  : ''
              }`}
              data-node-id={`worker-${project.id}-${idx}`}
            >
              <div className="worker-row">
                <small className="worker-id">{worker.badge}</small>
                <span className={`worker-state ${worker.stateTone}`}>● {worker.stateLabel}</span>
              </div>

              <div className="worker-title">{worker.title}</div>
              <p className="worker-summary">{worker.summary}</p>

              <div className="step-track" aria-label="阶段进度轨道">
                <i className={stepSegClass(pipelineSteps.execute)} title="① 执行" />
                <i className={stepSegClass(pipelineSteps.summarize)} title="② 汇总" />
                <i className={stepSegClass(pipelineSteps.auditSubmit)} title="③ 送审" />
                <i className={stepSegClass(pipelineSteps.verified)} title="④ 核验" />
              </div>

              <div className="worker-base">
                <span>
                  {doneSteps} / 4 步{worker.toolName ? ` · ${worker.toolName}` : ''}
                </span>
                {idx === 0 && secondsSinceWorkerReport !== null && (
                  <span
                    data-testid="heartbeat-indicator"
                    style={{ color: heartbeatOverdue ? 'var(--c-red)' : undefined }}
                  >
                    {heartbeatOverdue
                      ? `汇报已逾期 (${Math.floor(secondsSinceWorkerReport / 60)}m)`
                      : `上次汇报 ${Math.floor(secondsSinceWorkerReport / 60)}m 前`}
                  </span>
                )}
                <span>{formatRelativeTime(worker.lastActivityMs)}</span>
              </div>

              {idx === 0 && (
                <>
                  {pendingAttention && pendingAttention.options.length > 0 && (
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

                  {turnDigest && !turnDigest.acknowledged && (
                    <div className="digest-box" data-testid="turn-digest-box">
                      <div>
                        <strong>生成了什么：</strong>
                        <span>{turnDigest.whatGenerated}</span>
                      </div>
                      {turnDigest.actionNeeded && (
                        <div className="digest-action">
                          <strong>需你确认：</strong>
                          <span>{turnDigest.actionNeeded}</span>
                        </div>
                      )}
                      {onQuickReply && (
                        <div className="digest-reply-row">
                          <input
                            type="text"
                            className="composer-input"
                            data-testid="quick-reply-input"
                            placeholder="直接在此回复该会话（免切原窗口）..."
                            value={replyText}
                            disabled={replyBusy}
                            onChange={(e) => setReplyText(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void submitQuickReply();
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-primary btn-compact"
                            data-testid="quick-reply-send-btn"
                            disabled={replyBusy || !replyText.trim()}
                            onClick={() => void submitQuickReply()}
                          >
                            回复原会话
                          </button>
                          <button
                            type="button"
                            className="btn btn-compact"
                            data-testid="ack-turn-btn"
                            disabled={replyBusy}
                            onClick={() => onControl('ack', card, '看板已阅确认')}
                          >
                            已阅确认
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="card-actions">
                    <button type="button" className="btn btn-primary" onClick={() => onSelect(card)}>
                      查看对照
                    </button>

                    {activeTicket && status === 'review' && (
                      <button
                        type="button"
                        className="btn btn-emerald"
                        onClick={() => onControl('approve', card, '看板验收通过')}
                      >
                        批准通过
                      </button>
                    )}

                    {summaryPacket.ready && !latestAudit && (activeTicket || primaryConv) && (
                      <button
                        type="button"
                        className="btn btn-emerald"
                        onClick={() => onControl('reaudit', card)}
                      >
                        送审核对拍
                      </button>
                    )}

                    {activeTicket && (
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
                </>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
};
