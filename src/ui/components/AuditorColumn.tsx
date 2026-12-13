import React from 'react';
import type {
  AuditVerdict,
  ProjectDeckCard,
  TicketControlAction,
} from '../../core/types.js';
import type { HostCapabilitiesSummary } from '../bridge.js';

export interface AuditorColumnProps {
  readonly cards: readonly ProjectDeckCard[];
  readonly blockedProjectNames: readonly string[];
  readonly capabilities: HostCapabilitiesSummary;
  readonly onSelect: (card: ProjectDeckCard) => void;
  readonly onControl: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
  readonly onSendMessage: (text: string) => void;
}

const VERDICT_META: Readonly<Record<AuditVerdict, { readonly label: string; readonly cls: string }>> = {
  pass_offline: { label: '离线验证 ✓', cls: 'st-green' },
  pass_with_pending: { label: '真机待验 ⚠', cls: 'st-amber' },
  incomplete: { label: '证据不足', cls: 'st-amber' },
  contradiction: { label: '证据矛盾 !', cls: 'st-red' },
  failed: { label: '验证失败 ✕', cls: 'st-red' },
};

export const AuditorColumn: React.FC<AuditorColumnProps> = ({
  cards,
  blockedProjectNames,
  capabilities,
  onSelect,
  onControl,
  onSendMessage,
}) => {
  const inboxCards = cards.filter(
    (c) => c.summaryPacket.ready && !c.latestAudit && c.status !== 'idle',
  );
  const auditedCards = cards.filter((c) => Boolean(c.latestAudit));

  return (
    <aside className="col-panel" aria-label="独立质检审核部" data-testid="auditor-column">
      <div className="col-title-row">
        <div>
          <strong style={{ fontSize: 13.5 }}>右翼 · 独立质检审核部（Auditor）</strong>
          <div className="card-meta">与各项目部门平行，仅接收已产出「汇总包」的项目</div>
        </div>
        <span className="stamp st-green">
          待审 {inboxCards.length} · 已核 {auditedCards.length}
        </span>
      </div>

      <div className="hold-box" data-testid="audit-gate-notice">
        {blockedProjectNames.length > 0 ? (
          <>
            <strong>门禁拦截中：</strong>
            {blockedProjectNames.map((n) => `「${n}」`).join('、')} 尚未产出阶段汇总包，暂不进入审稿队列。
          </>
        ) : (
          <>
            <strong>准入门禁：</strong>所有已产出汇总包的活跃项目均可在此触发交叉对拍，裁决将自动同步回顶层 SuperAgent。
          </>
        )}
      </div>

      <div className="card-meta" style={{ fontWeight: 700, marginBottom: 6 }}>
        待审核收件箱 ({inboxCards.length})
      </div>

      {inboxCards.length === 0 ? (
        <div className="review-card">
          <div className="card-meta">当前暂无待审汇总包，等待左侧执行部门完成阶段汇出。</div>
        </div>
      ) : (
        inboxCards.map((card) => {
          const { project, summaryPacket, liveSnapshots, activeTicket } = card;
          const convId =
            card.activeConversations[0]?.conversationId ??
            card.recentConversations[0]?.conversationId;
          const sourceLabel =
            summaryPacket.source === 'worker_report' ? 'Worker 主动汇总' : '自动汇聚汇总';
          return (
            <div key={project.id} className="review-card is-ready">
              <div className="card-head">
                <div>
                  <strong>{project.name}</strong>
                  <span className="card-meta" style={{ marginLeft: 6 }}>
                    ({sourceLabel})
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-emerald"
                  onClick={() => onControl('reaudit', card, '审核部触发交叉对拍')}
                >
                  执行对拍审核
                </button>
              </div>

              <div className="split-preview">
                <div>
                  <div style={{ fontWeight: 700 }}>执行汇总声明</div>
                  <div className="card-meta">{summaryPacket.summary}</div>
                </div>
                <div>
                  <div style={{ fontWeight: 700 }}>轨迹初检</div>
                  <div className="card-meta">
                    {liveSnapshots[0]?.summary || '点击下方核验抽查命令与退出码'}
                  </div>
                </div>
              </div>

              <div className="card-actions" style={{ marginTop: 7 }}>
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
              </div>
            </div>
          );
        })
      )}

      <div className="card-meta" style={{ fontWeight: 700, margin: '10px 0 6px' }}>
        已出具裁决 ({auditedCards.length})
      </div>

      {auditedCards.length === 0 ? (
        <div className="card-meta">尚无已核验裁决记录。</div>
      ) : (
        auditedCards.map((card) => {
          const audit = card.latestAudit!;
          const meta = VERDICT_META[audit.verdict];
          return (
            <div
              key={audit.id}
              className="review-card"
              style={{ cursor: 'pointer' }}
              onClick={() => onSelect(card)}
            >
              <div className="card-head">
                <strong>{card.project.name}</strong>
                <span className={`stamp ${meta.cls}`}>{meta.label}</span>
              </div>
              <div className="card-meta" style={{ marginTop: 4 }}>
                {audit.notes}
              </div>
            </div>
          );
        })
      )}
    </aside>
  );
};
