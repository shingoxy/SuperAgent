import React from 'react';
import type {
  AuditVerdict,
  ProjectDeckCard,
  ProjectStatus,
  TicketControlAction,
} from '../../core/types.js';
import type { DeckSurface, HostCapabilitiesSummary } from '../bridge.js';

export interface ProjectCardProps {
  readonly card: ProjectDeckCard;
  readonly surface: DeckSurface;
  readonly capabilities: HostCapabilitiesSummary;
  readonly selected: boolean;
  readonly compact?: boolean;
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

const STATUS_LABELS: Readonly<Record<ProjectStatus, string>> = {
  attention: '待拍板',
  blocked: '受阻告警',
  stalled: '静默超时',
  review: '待验收',
  working: '执行中',
  idle: '空闲',
};

const VERDICT_LABELS: Readonly<Record<AuditVerdict, string>> = {
  pass_offline: '离线验证 ✓',
  pass_with_pending: '真机待验 ⚠',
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

export const ProjectCard: React.FC<ProjectCardProps> = ({
  card,
  surface,
  capabilities,
  selected,
  compact = false,
  onSelect,
  onControl,
  onSendMessage,
  onAttachContext,
  onOpenWorkspace,
}) => {
  const { project, status, activeTicket, pendingAttention, latestAudit, liveSnapshots } = card;
  const primarySnap = liveSnapshots[0] ?? null;
  const primaryConv = card.activeConversations[0] ?? card.recentConversations[0] ?? null;

  const statusClass = `card-${status}`;
  const badgeClass = `badge-${status}`;

  const askAuditPrompt = () => {
    const targetRef = activeTicket
      ? `工单 ${activeTicket.id}（${activeTicket.title}）`
      : primaryConv
        ? `对话 ${primaryConv.conversationId}`
        : `项目 ${project.name}`;
    return `请调用 ticket_audit_evidence 对 ${targetRef} 进行独立二审，区分离线已验证项与外部真机待验项。`;
  };

  const buildContextPayload = () =>
    JSON.stringify(
      {
        projectId: project.id,
        projectName: project.name,
        status,
        ticketId: activeTicket?.id ?? null,
        ticketTitle: activeTicket?.title ?? null,
        conversationId: primaryConv?.conversationId ?? primarySnap?.conversationId ?? null,
        liveSummary: primarySnap?.summary ?? null,
        auditVerdict: latestAudit?.verdict ?? null,
      },
      null,
      2,
    );

  return (
    <article
      className={`project-card ${statusClass}${selected ? ' is-selected' : ''}`}
      data-project-id={project.id}
      data-status={status}
    >
      <div className="card-head">
        <div>
          <h3 className="card-title">
            {card.pinned ? '★ ' : ''}
            {project.name}
          </h3>
          <div className="card-meta">
            {activeTicket
              ? `工单: ${activeTicket.title}`
              : primaryConv
                ? `近期对话: ${primaryConv.title || primaryConv.conversationId.slice(0, 8)}`
                : project.folderPaths[0] || '系统内部项目'}
            {` · ${formatRelativeTime(card.lastActivityMs)}`}
          </div>
        </div>
        <span className={`status-badge ${badgeClass}`}>{STATUS_LABELS[status]}</span>
      </div>

      {primarySnap && (
        <div className="live-capsule">
          <span>
            {primarySnap.isStalled
              ? `静默超时 — 疑似等待人工工具审批或卡死 (${primarySnap.silentSeconds}s)`
              : primarySnap.summary}
          </span>
          {primarySnap.toolName && <span className="mono">{primarySnap.toolName}</span>}
        </div>
      )}

      {pendingAttention && !compact && (
        <div className="attention-item" style={{ marginTop: 8 }}>
          <div style={{ fontWeight: 600, fontSize: 12 }}>待拍板: {pendingAttention.question}</div>
          {pendingAttention.options.length > 0 && (
            <div className="card-actions">
              {pendingAttention.options.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onControl('resume', card, opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {latestAudit && (
        <div className="card-meta" style={{ marginTop: 6 }}>
          二审结论：<strong data-testid="audit-verdict">{VERDICT_LABELS[latestAudit.verdict]}</strong>
        </div>
      )}

      {!compact && (
        <div className="card-actions">
          <button type="button" className="btn btn-primary" onClick={() => onSelect(card)}>
            查看证据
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

          {activeTicket && (status === 'working' || status === 'blocked' || status === 'stalled') && (
            <button
              type="button"
              className="btn"
              onClick={() => onControl('stop', card, '看板手动暂停')}
            >
              暂停
            </button>
          )}

          {(activeTicket || primaryConv) && (
            <button
              type="button"
              className="btn"
              onClick={() => onControl('reaudit', card)}
            >
              重抽证据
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
              onClick={() => onAttachContext(`项目态势: ${project.name}`, buildContextPayload())}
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
      )}
    </article>
  );
};
