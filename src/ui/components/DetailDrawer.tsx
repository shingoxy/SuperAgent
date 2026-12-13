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
      <div className="drawer-backdrop" onClick={onClose}>
        <aside
          className="detail-drawer"
          aria-label="工单与证据详情"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="card-head">
            <strong>正在加载「汇总声明 vs 客观轨迹证据」对照视图...</strong>
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </aside>
      </div>
    );
  }

  if (!detail) return null;

  const { ticket, project, evidence, reports, attentions, events, summaryPacket } = detail;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="detail-drawer"
        aria-label="工单与证据详情"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head" style={{ paddingBottom: 10, borderBottom: '1px solid var(--rule)' }}>
          <div>
            <div className="card-meta" style={{ fontWeight: 700 }}>
              双栏审核对照视图 · {project?.name ?? '未知项目'}
            </div>
            <h2 className="card-title" style={{ fontSize: 16, marginTop: 2 }}>
              {ticket?.title || project?.name || '项目详情'}
            </h2>
            {project?.folderPaths[0] && (
              <div className="card-meta mono">{project.folderPaths[0]}</div>
            )}
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        {ticket && (
          <div className="card-actions" style={{ marginTop: 10 }}>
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
              重新对拍证据
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => onControl('delete')}
            >
              删除测试工单
            </button>
          </div>
        )}

        <div className="drawer-compare">
          {/* 左栏：执行 Agent 汇总声明与定时汇报历史 */}
          <section className="drawer-section">
            <strong style={{ fontSize: 12.5 }}>左栏 · 项目执行汇总与定时汇报</strong>
            {ticket && (
              <div style={{ marginTop: 6, fontSize: 12 }}>
                <strong>工单目标：</strong>
                <span style={{ whiteSpace: 'pre-wrap' }}>{ticket.goal}</span>
              </div>
            )}
            {summaryPacket && (
              <div className="cmd-row" style={{ fontFamily: 'inherit' }}>
                <div>
                  <strong>当前汇总门禁：</strong>
                  {summaryPacket.ready
                    ? `已就绪 (${summaryPacket.source === 'worker_report' ? 'Worker 主动汇总' : '自动汇聚汇总'})`
                    : `未就绪 (${summaryPacket.blockedReason ?? '执行中'})`}
                </div>
                <div style={{ marginTop: 4 }}>{summaryPacket.summary}</div>
              </div>
            )}

            {reports.length > 0 ? (
              <div style={{ marginTop: 8 }}>
                <div style={{ fontWeight: 700, fontSize: 12 }}>汇报流水 ({reports.length})</div>
                {reports.slice(0, 6).map((r) => (
                  <div key={r.id} className="cmd-row" style={{ fontFamily: 'inherit' }}>
                    <div>
                      <strong>[{r.kind}]</strong>{' '}
                      {typeof r.progressPct === 'number' ? `(${r.progressPct}%) ` : ''}
                      {r.summary}
                    </div>
                    {r.nextStep && (
                      <div className="card-meta" style={{ marginTop: 2 }}>
                        下一步: {r.nextStep}
                      </div>
                    )}
                    {r.verifiedOffline.length > 0 && (
                      <div style={{ color: 'var(--c-green)', marginTop: 3 }}>
                        离线已验: {r.verifiedOffline.join('；')}
                      </div>
                    )}
                    {r.pendingExternal.length > 0 && (
                      <div style={{ color: 'var(--c-amber)', marginTop: 2 }}>
                        外部待验: {r.pendingExternal.join('；')}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="card-meta" style={{ marginTop: 8 }}>
                尚无结构化 worker_report 流水。
              </div>
            )}
          </section>

          {/* 右栏：客观轨迹证据 */}
          <section className="drawer-section">
            <strong style={{ fontSize: 12.5 }}>右栏 · 客观轨迹证据 (transcript.jsonl)</strong>
            {evidence ? (
              <>
                <div className="card-meta" style={{ marginTop: 4 }}>
                  建议裁决：<strong>{evidence.suggestedVerdict}</strong> · 步骤 {evidence.totalSteps} ·
                  命令 {evidence.commands.length} · 改动 {evidence.modifiedFiles.length} · 截断{' '}
                  {evidence.truncatedStepsCount}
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
                    <div style={{ fontWeight: 700, fontSize: 12 }}>执行过的命令</div>
                    {evidence.commands.map((cmd) => (
                      <div key={`${cmd.stepIndex}-${cmd.command}`} className="cmd-row">
                        <div>
                          #{cmd.stepIndex} [{cmd.toolName}] exit=
                          {cmd.exitCode ?? (cmd.isError ? 'ERR' : 'N/A')}
                          {cmd.truncated ? ' [截断]' : ''}
                        </div>
                        <div>{cmd.command}</div>
                      </div>
                    ))}
                  </div>
                )}

                {evidence.modifiedFiles.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <div style={{ fontWeight: 700, fontSize: 12 }}>修改文件</div>
                    {evidence.modifiedFiles.map((f) => (
                      <div key={f} className="mono" style={{ fontSize: 11.5 }}>
                        • {f}
                      </div>
                    ))}
                  </div>
                )}

                {evidence.lastAssistantReply && (
                  <div style={{ marginTop: 8 }}>
                    <div style={{ fontWeight: 700, fontSize: 12 }}>末轮回复摘要</div>
                    <div className="card-meta" style={{ whiteSpace: 'pre-wrap' }}>
                      {evidence.lastAssistantReply}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="card-meta" style={{ marginTop: 6 }}>
                暂无对应的本地 transcript.jsonl 轨迹。
              </div>
            )}
          </section>
        </div>

        {(attentions.length > 0 || events.length > 0) && (
          <div className="drawer-section" style={{ marginTop: 10 }}>
            {attentions.length > 0 && (
              <div>
                <strong style={{ fontSize: 12 }}>拍板记录</strong>
                {attentions.map((a) => (
                  <div key={a.id} className="card-meta">
                    • [{a.status}] {a.question} {a.resolution ? `→ ${a.resolution}` : ''}
                  </div>
                ))}
              </div>
            )}
            {events.length > 0 && (
              <div style={{ marginTop: attentions.length > 0 ? 8 : 0 }}>
                <strong style={{ fontSize: 12 }}>近期生命周期事件</strong>
                {events.slice(0, 6).map((ev) => (
                  <div key={ev.id} className="card-meta">
                    • {ev.eventType} ({ev.createdAt.slice(11, 19)})
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
};
