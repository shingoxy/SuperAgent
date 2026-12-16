import React from 'react';
import { Glyph } from './DeckArt';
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
  readonly controlBusy?: boolean;
  readonly expanded?: boolean;
  readonly onSelect: (card: ProjectDeckCard, conversationId?: string) => void;
  readonly onControl: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
  readonly onSendMessage: (text: string) => void;
  readonly onDeepAudit?: (card: ProjectDeckCard, conversationId?: string) => void;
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
  controlBusy = false,
  onSelect, expanded,
  onControl,
  onSendMessage,
  onDeepAudit,
}) => {
  const trackedCards = cards.filter((c) => c.status !== 'idle');
  const inboxCards = trackedCards.filter((c) => c.summaryPacket.ready && !c.latestAudit);
  const auditedCards = trackedCards.filter((c) => Boolean(c.latestAudit));
  const trackingCards = trackedCards.filter((c) => !c.summaryPacket.ready && !c.latestAudit);
  const running = trackedCards.filter((card) => card.deepAuditRunning).length;
  const failed = trackedCards.filter((card) => card.latestAudit?.deepStatus === 'failed').length;

  return (
    <aside className="branch-col audit-branch" aria-label="独立审核 Agent" data-testid="auditor-column">
      <details open={expanded} className="audit-panel" onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.currentTarget.open = false;
          e.currentTarget.querySelector('summary')?.focus();
        }
      }}>
        <summary className="audit-head" data-node-id="audit-head" title={auditorModelLabel}>
          <Glyph name="audit" />
          <span><strong>Auditor</strong>
            <small>{failed ? `复核异常 · ${failed}` : running ? `复核中 · ${running}` :
              inboxCards.length ? `待审核 · ${inboxCards.length}` : `独立审核 · ${auditedCards.length} 已审`} ⌄</small>
          </span>
        </summary>
        <div className="audit-queue" data-node-id="audit-queue">
          <strong>AUDITOR · {auditorModelLabel ?? 'pro'}</strong>
          <small>待审 {inboxCards.length} · 已出结论 {auditedCards.length} · 跟踪 {trackingCards.length}</small>
        <div className="hold-box" data-testid="audit-gate-notice">
          {blockedProjectNames.length > 0 ? (
            <>
              <strong>门禁拦截：</strong>
              {blockedProjectNames.map((n) => `「${n}」`).join('、')} 尚未产出阶段汇总包。
            </>
          ) : (
            <>
              <strong>准入门禁：</strong>
              汇总就绪后对拍并上报 SuperAgent。
            </>
          )}
        </div>

        {/* 1. 已具备汇总包的待审核项目 */}
        {inboxCards.map((card) => {
          const { project, summaryPacket, activeTicket } = card;
          const convId =
            card.activeConversations[0]?.conversationId ??
            card.recentConversations[0]?.conversationId;
          return (
            <div key={project.id} className="audit-item">
              <div className="card-head">
                <strong>{project.name}</strong>
                <span
                  className="stamp st-audit"
                  {...(card.deepAuditRunning ? { 'data-testid': `audit-running-${project.id}` } : {})}
                >
                  {card.deepAuditRunning ? '● 二审中' : '待审核'}
                </span>
              </div>
              <div className="card-meta line-clamp-2" style={{ marginTop: 3 }}>
                {summaryPacket.summary}
              </div>
              <div className="card-actions" style={{ marginTop: 5 }}>
                <button
                  type="button"
                  className="btn btn-emerald btn-compact"
                  onClick={() => onControl('reaudit', card, '审核部触发交叉对拍')}
                >
                  执行对拍审核
                </button>
                <button type="button" className="btn btn-compact" onClick={() => onSelect(card)}>
                  对照
                </button>
                {capabilities.canMessage && (
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    onClick={() =>
                      onSendMessage(
                        `请委托 auditor 子 Agent 对 ${
                          activeTicket ? `工单 ${activeTicket.id}` : `对话 ${convId}`
                        }（${project.name}）执行深度二审并上报裁决。`,
                      )
                    }
                  >
                    委派审核
                  </button>
                )}
                {onDeepAudit && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid={`deep-audit-${project.id}`}
                    disabled={Boolean(card.deepAuditRunning)}
                    onClick={() => onDeepAudit(card)}
                  >
                    {card.deepAuditRunning ? '二审中…' : '深度复核'}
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
          const isManagedReview = Boolean(
            card.activeTicket &&
              card.activeTicket.stage !== 'completed' &&
              card.activeTicket.stage !== 'stopped' &&
              card.activeTicket.stage !== 'idle' &&
              card.status === 'review',
          );
          return (
            <div key={`${card.project.id}_${audit.id}`} className="audit-item">
              <button
                type="button"
                className="audit-item-btn"
                onClick={() => onSelect(card, audit.conversationId)}
              >
                <div className="card-head">
                  <strong>{card.project.name}</strong>
                  {card.deepAuditRunning ? (
                    <span className="stamp st-audit" data-testid={`audit-running-${card.project.id}`}>
                      ● 二审中
                    </span>
                  ) : audit.deepStatus === 'failed' ? (
                    <span className="stamp st-red" data-testid={`audit-failed-${card.project.id}`}>
                      ✕ 二审异常
                    </span>
                  ) : (
                    <span className={`stamp ${meta.cls}`}>{meta.label}</span>
                  )}
                </div>
                {(audit.recommendation === 'approve' || card.reviseStatus) && (
                  <div className="card-actions" style={{ marginTop: 4 }}>
                    {audit.recommendation === 'approve' && (
                      <span className="stamp st-green" data-testid={`audit-approve-hint-${card.project.id}`}>
                        二审建议放行
                      </span>
                    )}
                    {card.reviseStatus && (
                      <span
                        className={`stamp ${
                          card.reviseStatus.status === 'sent'
                            ? 'st-audit'
                            : card.reviseStatus.status === 'failed'
                              ? 'st-red'
                              : 'st-amber'
                        }`}
                        data-testid={`revise-status-${card.project.id}`}
                      >
                        {card.reviseStatus.status === 'sent'
                          ? `已送达整改 (${card.reviseStatus.round}/${card.reviseStatus.maxRounds}轮)`
                          : card.reviseStatus.status === 'failed'
                            ? `整改投递失败`
                            : `整改待投递 (${card.reviseStatus.round}/${card.reviseStatus.maxRounds}轮)`}
                      </span>
                    )}
                  </div>
                )}
                <div className="card-meta line-clamp-2" style={{ marginTop: 3 }}>
                  {formatLocalClockTime(audit.auditedAt)}
                  {audit.deepStatus === 'failed'
                    ? ' · 二审异常/超时'
                    : audit.auditTier === 'deep_ai'
                      ? ' · 独立二审'
                      : audit.riskLevel === 'high'
                        ? ' · 高风险'
                        : audit.riskLevel === 'low' || audit.riskLevel === 'none'
                          ? ' · L1低风险免二审'
                          : ''}{' '}
                  · {audit.notes}
                </div>
              </button>
              <div className="card-actions" style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-emerald btn-compact"
                  data-testid={`audit-ack-${card.project.id}`}
                  disabled={controlBusy}
                  onClick={() =>
                    onControl(isManagedReview ? 'approve' : 'ack', card, '审核区已确认完成')
                  }
                >
                  {isManagedReview ? '✓ 批准通过' : '✓ 已确认'}
                </button>
                {onDeepAudit && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid={
                      audit.deepStatus === 'failed'
                        ? `retry-deep-audit-${card.project.id}`
                        : `deep-audit-${card.project.id}`
                    }
                    disabled={Boolean(card.deepAuditRunning)}
                    onClick={() => onDeepAudit(card, audit.deepStatus === 'failed' ? audit.conversationId : undefined)}
                  >
                    {card.deepAuditRunning
                      ? '二审中…'
                      : audit.deepStatus === 'failed'
                        ? '重试复核'
                        : '深度复核'}
                  </button>
                )}
              </div>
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
            <div className="card-meta line-clamp-2" style={{ marginTop: 3 }}>
              {card.summaryPacket.blockedReason || '等待阶段汇总'}
            </div>
          </div>
        ))}

        {inboxCards.length === 0 && auditedCards.length === 0 && trackingCards.length === 0 && (
          <div className="card-meta">当前暂无待审或跟踪中的项目汇总。</div>
        )}
        </div>
      </details>
    </aside>
  );
};
