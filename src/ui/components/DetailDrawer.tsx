import React from 'react';
import type { TicketControlAction, TicketDetailPayload } from '../../core/types.js';

export interface DetailDrawerProps {
  readonly detail: TicketDetailPayload | null;
  readonly loading: boolean;
  readonly onClose: () => void;
  readonly onControl: (action: TicketControlAction, note?: string) => void;
}

export const DetailDrawer: React.FC<DetailDrawerProps> = ({
  detail,
  loading,
  onClose,
  onControl,
}) => {
  if (loading) {
    return (
      <aside className="detail-drawer" aria-label="工单与证据详情">
        <div className="card-head">
          <strong>正在加载客观轨迹证据...</strong>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </aside>
    );
  }

  if (!detail) return null;

  const { ticket, project, evidence, reports, attentions, events } = detail;

  return (
    <aside className="detail-drawer" aria-label="工单与证据详情">
      <div className="card-head">
        <div>
          <h3 className="card-title">{ticket?.title || project?.name || '项目证据详情'}</h3>
          <div className="card-meta">
            {project?.name}
            {ticket ? ` · 阶段: ${ticket.stage}` : ' · 无绑定工单'}
          </div>
          {project?.folderPaths[0] && (
            <div className="card-meta mono">{project.folderPaths[0]}</div>
          )}
        </div>
        <button type="button" className="btn" onClick={onClose}>
          关闭
        </button>
      </div>

      {ticket && (
        <div className="drawer-section">
          <div style={{ fontWeight: 600, fontSize: 12 }}>工单目标</div>
          <div style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{ticket.goal}</div>
          <div className="card-actions">
            <button
              type="button"
              className="btn btn-emerald"
              onClick={() => onControl('approve', '抽屉验收通过')}
            >
              批准验收
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => onControl('stop', '抽屉手动暂停')}
            >
              暂停工单
            </button>
            <button type="button" className="btn btn-primary" onClick={() => onControl('reaudit')}>
              重新抽取证据
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => onControl('delete')}
            >
              删除测试工单
            </button>
          </div>
        </div>
      )}

      {evidence && (
        <div className="drawer-section">
          <div style={{ fontWeight: 600, fontSize: 12 }}>
            客观轨迹证据 ({evidence.conversationId.slice(0, 8)} · 建议结论: {evidence.suggestedVerdict})
          </div>
          <div className="card-meta">
            步骤数: {evidence.totalSteps} · 命令数: {evidence.commands.length} · 变更文件:{' '}
            {evidence.modifiedFiles.length} · 截断步骤: {evidence.truncatedStepsCount}
          </div>

          {evidence.claimRisks.length > 0 && (
            <div className="risk-box" data-testid="claim-risks">
              <strong>风险告警：</strong>
              {evidence.claimRisks.map((risk, idx) => (
                <div key={idx}>• {risk}</div>
              ))}
            </div>
          )}

          {evidence.commands.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600, fontSize: 11.5 }}>执行过的命令</div>
              {evidence.commands.map((cmd) => (
                <div key={`${cmd.stepIndex}-${cmd.command}`} className="cmd-row">
                  <div>
                    #{cmd.stepIndex} [{cmd.toolName}] exit={cmd.exitCode ?? (cmd.isError ? 'ERR' : 'N/A')}
                    {cmd.truncated ? ' [截断]' : ''}
                  </div>
                  <div>{cmd.command}</div>
                </div>
              ))}
            </div>
          )}

          {evidence.modifiedFiles.length > 0 && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600, fontSize: 11.5 }}>修改文件</div>
              {evidence.modifiedFiles.map((f) => (
                <div key={f} className="mono" style={{ fontSize: 11 }}>
                  • {f}
                </div>
              ))}
            </div>
          )}

          {evidence.lastAssistantReply && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontWeight: 600, fontSize: 11.5 }}>最后回复摘要</div>
              <div className="card-meta" style={{ whiteSpace: 'pre-wrap' }}>
                {evidence.lastAssistantReply}
              </div>
            </div>
          )}
        </div>
      )}

      {reports.length > 0 && (
        <div className="drawer-section">
          <div style={{ fontWeight: 600, fontSize: 12 }}>结构化汇报 ({reports.length})</div>
          {reports.slice(0, 5).map((r) => (
            <div key={r.id} className="cmd-row" style={{ fontFamily: 'inherit' }}>
              <div>
                <strong>[{r.kind}]</strong> ({r.source}) {r.summary}
              </div>
              {r.verifiedOffline.length > 0 && (
                <div style={{ color: 'var(--sa-emerald)', marginTop: 3 }}>
                  离线已验: {r.verifiedOffline.join('；')}
                </div>
              )}
              {r.pendingExternal.length > 0 && (
                <div style={{ color: 'var(--sa-amber)', marginTop: 2 }}>
                  外部待验: {r.pendingExternal.join('；')}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {attentions.length > 0 && (
        <div className="drawer-section">
          <div style={{ fontWeight: 600, fontSize: 12 }}>拍板记录</div>
          {attentions.map((a) => (
            <div key={a.id} className="card-meta">
              • [{a.status}] {a.question} {a.resolution ? `→ ${a.resolution}` : ''}
            </div>
          ))}
        </div>
      )}

      {events.length > 0 && (
        <div className="drawer-section">
          <div style={{ fontWeight: 600, fontSize: 12 }}>近期生命周期事件</div>
          {events.slice(0, 8).map((ev) => (
            <div key={ev.id} className="card-meta">
              • {ev.eventType} ({ev.createdAt.slice(11, 19)})
            </div>
          ))}
        </div>
      )}
    </aside>
  );
};
