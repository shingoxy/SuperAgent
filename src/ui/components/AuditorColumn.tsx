import React from 'react';
import type {
  AuditVerdict,
  ProjectDeckCard,
  TicketControlAction,
} from '../../core/types.js';
import type { HostCapabilitiesSummary } from '../bridge.js';
import { formatLocalClockTime } from '../time';

export interface AuditorColumnProps {
  readonly cards: readonly ProjectDeckCard[];
  readonly blockedProjectNames: readonly string[];
  readonly capabilities: HostCapabilitiesSummary;
  readonly auditorModelLabel?: string;
  readonly onSelect: (card: ProjectDeckCard) => void;
  readonly onControl: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
  readonly onSendMessage: (text: string) => void;
  readonly onDeepAudit?: (card: ProjectDeckCard) => void;
}

const VERDICT_META: Readonly<Record<AuditVerdict, { readonly label: string; readonly cls: string }>> = {
  pass_offline: { label: '离线验证 ✓', cls: 'st-green' },
  pass_with_pending: { label: '真机待验 ⚠', cls: 'st-amber' },
  info_only: { label: '方案/调研 ✓', cls: 'st-blue' },
  incomplete: { label: '证据不足', cls: 'st-amber' },
  contradiction: { label: '证据矛盾 !', cls: 'st-red' },
  failed: { label: '验证失败 ✕', cls: 'st-red' },
};

// 右侧平行独立审核分支（与左侧各项目部门平级，严格执行先汇总、后审核门禁）
export const AuditorColumn: React.FC<AuditorColumnProps> = ({
  cards,
  blockedProjectNames,
  capabilities,
  auditorModelLabel,
  onSelect,
  onControl,
  onSendMessage,
  onDeepAudit,
}) => {
  const trackedCards = cards.filter((c) => c.status !== 'idle' || Boolean(c.latestAudit));
  const inboxCards = cards.filter(
    (c) => c.summaryPacket.ready && !c.latestAudit && c.status !== 'idle',
  );
  const auditedCards = cards.filter((c) => Boolean(c.latestAudit));
  const trackingCards = cards.filter(
    (c) => !c.summaryPacket.ready && !c.latestAudit && c.status !== 'idle',
  );
  const topTarget = inboxCards[0] ?? auditedCards[0] ?? trackedCards[0] ?? null;

  return (
    <aside className="branch-col audit-branch" aria-label="独立审核 Agent" data-testid="auditor-column">
      <div
        className="branch-project audit-head"
        data-node-id="audit-head"
        onClick={() => topTarget && onSelect(topTarget)}
        title={topTarget ? `查看 ${topTarget.project.name} 证据对照` : undefined}
      >
        <div className="branch-title-row">
          <strong className="branch-name">◇ 独立审核 Agent</strong>
          <small className="card-meta">AUDITOR · {auditorModelLabel ?? 'pro'}</small>
        </div>
        <div className="branch-meta">跨项目核验证据 · 先汇总后审核 · 直报主控</div>
        <div className="branch-verdict">
          {auditedCards.length} / {Math.max(1, trackedCards.length)} 已出结论 · 待审 {inboxCards.length} ↗
        </div>
      </div>

      <div className="audit-queue" data-node-id="audit-queue">
        <div className="hold-box" data-testid="audit-gate-notice">
          {blockedProjectNames.length > 0 ? (
            <>
              <strong>门禁拦截中：</strong>
              {blockedProjectNames.map((n) => `「${n}」`).join('、')} 尚未产出阶段汇总包，暂不进入审稿队列。
            </>
          ) : (
            <>
              <strong>准入门禁：</strong>
              仅已产出阶段汇总包的项目可在此触发交叉对拍，裁决直接上报顶层 SuperAgent。
            </>
          )}
        </div>

        {/* 1. 已具备汇总包的待审核项目 */}
        {inboxCards.map((card) => {
          const { project, summaryPacket, liveSnapshots, activeTicket } = card;
          const convId =
            card.activeConversations[0]?.conversationId ??
            card.recentConversations[0]?.conversationId;
          const sourceLabel =
            summaryPacket.source === 'worker_report' ? 'Worker 主动汇总' : '自动汇聚汇总';
          return (
            <div key={project.id} className="audit-item">
              <div className="card-head">
                <div>
                  <strong>{project.name}</strong>
                  <span className="card-meta" style={{ marginLeft: 6 }}>
                    ({sourceLabel})
                  </span>
                </div>
                <span className="stamp st-audit">待审核</span>
              </div>
              <div className="card-meta" style={{ marginTop: 4 }}>
                {summaryPacket.summary}
              </div>
              {liveSnapshots[0]?.summary && (
                <div className="card-meta" style={{ marginTop: 2 }}>
                  轨迹初检：{liveSnapshots[0].summary}
                </div>
              )}
              <div className="card-actions" style={{ marginTop: 6 }}>
                <button
                  type="button"
                  className="btn btn-emerald"
                  onClick={() => onControl('reaudit', card, '审核部触发交叉对拍')}
                >
                  执行对拍审核
                </button>
                <button type="button" className="btn" onClick={() => onSelect(card)}>
                  打开双栏对照
                </button>
                {capabilities.canMessage && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() =>
                      onSendMessage(
                        `请委托 auditor 子 Agent 对 ${
                          activeTicket ? `工单 ${activeTicket.id}` : `对话 ${convId}`
                        }（${project.name}）执行深度二审并上报裁决。`,
                      )
                    }
                  >
                    委派 auditor 深度审核
                  </button>
                )}
                {onDeepAudit && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid={`deep-audit-${project.id}`}
                    onClick={() => onDeepAudit(card)}
                  >
                    用审核模型深度复核
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {/* 2. 已出具裁决记录 */}
        {auditedCards.map((card) => {
          const audit = card.latestAudit!;
          const meta = VERDICT_META[audit.verdict];
          return (
            <div key={audit.id} className="audit-item">
              <button
                type="button"
                className="audit-item-btn"
                onClick={() => onSelect(card)}
              >
                <div className="card-head">
                  <strong>{card.project.name}</strong>
                  <span className={`stamp ${meta.cls}`}>{meta.label}</span>
                </div>
                <div className="card-meta" style={{ marginTop: 3 }}>
                  {formatLocalClockTime(audit.auditedAt)} · {audit.notes}
                </div>
              </button>
              {onDeepAudit && (
                <div className="card-actions" style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    className="btn btn-compact"
                    onClick={() => onDeepAudit(card)}
                  >
                    用审核模型深度复核
                  </button>
                </div>
              )}
            </div>
          );
        })}

        {/* 3. 仍在执行/阻塞中、尚未产生汇总的项目（只读跟踪） */}
        {trackingCards.map((card) => (
          <div key={card.project.id} className="audit-item">
            <div className="card-head">
              <strong>{card.project.name}</strong>
              <span className="stamp st-muted">跟踪中</span>
            </div>
            <div className="card-meta" style={{ marginTop: 3 }}>
              {card.summaryPacket.blockedReason || '等待汇报与阶段汇总包'}
            </div>
          </div>
        ))}

        {inboxCards.length === 0 && auditedCards.length === 0 && trackingCards.length === 0 && (
          <div className="card-meta">当前暂无待审或跟踪中的项目汇总。</div>
        )}
      </div>
    </aside>
  );
};
