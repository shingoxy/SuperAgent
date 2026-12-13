import React, { useState } from 'react';
import type {
  MemoryKind,
  MessageAttachmentInput,
  TicketControlAction,
  TicketDetailPayload,
} from '../../core/types.js';
import type { UiMemoryControlInput } from '../bridge.js';
import { formatLocalClockTime } from '../time';

export interface DetailDrawerProps {
  readonly detail: TicketDetailPayload | null;
  readonly loading: boolean;
  readonly onClose: () => void;
  readonly onControl: (action: TicketControlAction, note?: string) => void;
  readonly onMemoryControl?: (params: UiMemoryControlInput) => Promise<void> | void;
  readonly onQuickReply?: (
    conversationId: string,
    text: string,
    projectId: string,
    attachments?: readonly MessageAttachmentInput[],
  ) => Promise<void>;
}

export const DetailDrawer: React.FC<DetailDrawerProps> = ({
  detail,
  loading,
  onClose,
  onControl,
  onMemoryControl,
  onQuickReply,
}) => {
  const [memKind, setMemKind] = useState<MemoryKind>('user_note');
  const [memText, setMemText] = useState('');
  const [memBusy, setMemBusy] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);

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

  const {
    ticket,
    project,
    evidence,
    reports,
    attentions,
    events,
    summaryPacket,
    turnDigest,
    memories = [],
    catalogSessions = [],
  } = detail;
  const memoryProjectId = project?.id ?? ticket?.projectId ?? null;

  const handleDrawerQuickReply = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || !turnDigest || !onQuickReply || replyBusy) return;
    setReplyBusy(true);
    try {
      await onQuickReply(turnDigest.conversationId, trimmed, project?.id ?? 'outside-of-project');
      setReplyText('');
    } finally {
      setReplyBusy(false);
    }
  };

  const handleSaveMemory = async () => {
    const trimmed = memText.trim();
    if (!trimmed || !memoryProjectId || !onMemoryControl || memBusy) return;
    setMemBusy(true);
    try {
      await onMemoryControl({
        action: 'save',
        projectId: memoryProjectId,
        kind: memKind,
        content: trimmed,
      });
      setMemText('');
    } finally {
      setMemBusy(false);
    }
  };

  const handleArchiveMemory = async (memoryId: string) => {
    if (!onMemoryControl || memBusy) return;
    setMemBusy(true);
    try {
      await onMemoryControl({ action: 'archive', memoryId });
    } finally {
      setMemBusy(false);
    }
  };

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

        {turnDigest && (
          <div className="digest-box" style={{ marginTop: 10 }} data-testid="drawer-turn-digest">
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
                  placeholder="直接向该会话发送确认或指令..."
                  value={replyText}
                  disabled={replyBusy}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleDrawerQuickReply();
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  disabled={replyBusy || !replyText.trim()}
                  onClick={() => void handleDrawerQuickReply()}
                >
                  回复原会话
                </button>
              </div>
            )}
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
                      <strong>[{r.kind}]</strong>
                      <span className="card-meta mono" style={{ marginLeft: 6 }}>
                        {formatLocalClockTime(r.createdAt)}
                      </span>{' '}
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

        <section className="drawer-section" style={{ marginTop: 10 }} data-testid="drawer-memories">
          <div className="card-head">
            <strong style={{ fontSize: 12.5 }}>
              🧠 项目长期记忆 ({memories.length})
            </strong>
            <span className="card-meta">
              已索引历史会话 {catalogSessions.length} 个
            </span>
          </div>

          {memoryProjectId && onMemoryControl && (
            <div className="memory-add-row">
              <select
                className="composer-select"
                aria-label="记忆类型"
                value={memKind}
                disabled={memBusy}
                onChange={(e) => setMemKind(e.target.value as MemoryKind)}
              >
                <option value="user_note">情况说明</option>
                <option value="constraint">红线约束</option>
                <option value="decision">技术拍板</option>
                <option value="pitfall">踩坑教训</option>
                <option value="milestone">阶段里程碑</option>
              </select>
              <input
                type="text"
                className="composer-input"
                data-testid="drawer-memory-input"
                placeholder="补充该项目长期事实或约束（如：暂不上板，只跑离线检查）..."
                value={memText}
                disabled={memBusy}
                onChange={(e) => setMemText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveMemory();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-primary btn-compact"
                data-testid="drawer-memory-save-btn"
                disabled={memBusy || !memText.trim()}
                onClick={() => void handleSaveMemory()}
              >
                记住此条
              </button>
            </div>
          )}

          {memories.length === 0 ? (
            <div className="card-meta" style={{ marginTop: 8 }}>
              暂无已沉淀的项目长期记忆；可通过上方补充或让 SuperAgent 在对话中自动记录。
            </div>
          ) : (
            <div className="memory-list">
              {memories.map((mem) => (
                <div key={mem.id} className="memory-item" data-testid={`memory-item-${mem.id}`}>
                  <div className="memory-item-head">
                    <div className="memory-badges">
                      <span className="stamp st-blue">{mem.kind}</span>
                      <span className="stamp">{mem.verificationTier}</span>
                      {mem.factKey && <span className="card-meta mono">{mem.factKey}</span>}
                    </div>
                    {onMemoryControl && (
                      <button
                        type="button"
                        className="btn btn-compact"
                        data-testid={`archive-memory-${mem.id}`}
                        disabled={memBusy}
                        onClick={() => void handleArchiveMemory(mem.id)}
                      >
                        作废
                      </button>
                    )}
                  </div>
                  <div className="memory-title">{mem.title}</div>
                  <div className="card-meta" style={{ whiteSpace: 'pre-wrap' }}>
                    {mem.content}
                  </div>
                </div>
              ))}
            </div>
          )}

          {catalogSessions.length > 0 && (
            <div className="memory-session-list" data-testid="drawer-catalog-sessions">
              <strong style={{ fontSize: 12 }}>目录内关联会话</strong>
              {catalogSessions.slice(0, 6).map((sess) => (
                <div key={sess.conversationId} className="card-meta">
                  • {sess.title} <span className="mono">({sess.conversationId.slice(0, 8)})</span>
                  {sess.notFullyIdle ? ' · [运行中]' : ''}
                </div>
              ))}
            </div>
          )}
        </section>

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
                    • {ev.eventType} ({formatLocalClockTime(ev.createdAt)})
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
