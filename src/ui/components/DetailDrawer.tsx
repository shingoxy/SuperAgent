import React, { useEffect, useRef, useState } from 'react';
import { isOpenStage } from '../../core/ticket-stage.js';
import type {
  MemoryKind,
  MessageAttachmentInput,
  ProjectAttentionAssessment,
  TicketControlAction,
  TicketDetailPayload,
} from '../../core/types.js';
import type { UiMemoryControlInput } from '../bridge.js';
import { formatLocalClockTime } from '../time';

export interface DrawerFollowUpInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly conversationId: string | null;
  readonly ticketId: string | null;
  readonly title: string;
}

export interface DrawerDirectChatInput {
  readonly projectId: string;
  readonly projectName: string;
  readonly conversationId: string;
  readonly title: string;
}

export interface DetailDrawerProps {
  readonly detail: TicketDetailPayload | null;
  readonly loading: boolean;
  readonly controlBusy?: boolean;
  readonly assessment?: ProjectAttentionAssessment | null;
  readonly superagentModelLabel?: string;
  readonly auditorModelLabel?: string;
  readonly onClose: () => void;
  readonly onControl: (action: TicketControlAction, note?: string) => void;
  readonly onMemoryControl?: (params: UiMemoryControlInput) => Promise<void> | void;
  readonly onQuickReply?: (
    conversationId: string,
    text: string,
    projectId: string,
    attachments?: readonly MessageAttachmentInput[],
  ) => Promise<void>;
  readonly onSuperAgentTriage?: () => void;
  readonly onDeepAudit?: (conversationId?: string) => void;
  readonly onFollowUpInMaster?: (payload: DrawerFollowUpInput) => void;
  readonly onStartDirectChat?: (payload: DrawerDirectChatInput) => void;
}

export const DetailDrawer: React.FC<DetailDrawerProps> = ({
  detail,
  loading,
  controlBusy = false,
  assessment,
  superagentModelLabel,
  auditorModelLabel,
  onClose,
  onControl,
  onMemoryControl,
  onQuickReply,
  onSuperAgentTriage,
  onDeepAudit,
  onFollowUpInMaster,
  onStartDirectChat,
}) => {
  const [memKind, setMemKind] = useState<MemoryKind>('user_note');
  const [memText, setMemText] = useState('');
  const [memBusy, setMemBusy] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [replyError, setReplyError] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  // 抽屉挂载时记录原焦点并绑定 Esc 关闭，卸载时仅在原节点仍在文档中时恢复焦点
  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    window.setTimeout(() => closeBtnRef.current?.focus?.(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      const prev = previousFocusRef.current;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, []);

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
            <button ref={closeBtnRef} type="button" className="btn" onClick={onClose}>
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
    audits = [],
    events,
    summaryPacket,
    turnDigest,
    memories = [],
    catalogSessions = [],
  } = detail;
  const memoryProjectId = project?.id ?? ticket?.projectId ?? null;
  const primaryConv = detail.selectedConversationId
    ? detail.conversations.find((c) => c.conversationId === detail.selectedConversationId)
    : ticket ? undefined : detail.conversations[0];
  const directConvId =
    detail.selectedConversationId || (!ticket && (primaryConv?.conversationId || detail.turnDigest?.conversationId || audits[0]?.conversationId)) || '';
  const directConvTitle =
    primaryConv?.title ||
    detail.turnDigest?.title ||
    ticket?.title ||
    (directConvId ? `会话 ${directConvId.slice(0, 8)}` : '当前项目');
  const followUpProjectId = project?.id ?? ticket?.projectId ?? 'outside-of-project';
  const followUpProjectName = project?.name ?? ticket?.projectName ?? '全局';

  const handleDrawerQuickReply = async () => {
    const trimmed = replyText.trim();
    if (!trimmed || !turnDigest || !onQuickReply || replyBusy) return;
    setReplyError('');
    setReplyBusy(true);
    try {
      await onQuickReply(turnDigest.conversationId, trimmed, project?.id ?? 'outside-of-project');
      setReplyText('');
    } catch (err) {
      setReplyError(err instanceof Error ? err.message : String(err));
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
          <button ref={closeBtnRef} type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        {(onFollowUpInMaster || onStartDirectChat || ticket) && (
          <div className="card-actions" style={{ marginTop: 10 }}>
            {onFollowUpInMaster && (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="drawer-follow-up-btn"
                onClick={() =>
                  onFollowUpInMaster({
                    projectId: followUpProjectId,
                    projectName: followUpProjectName,
                    conversationId: directConvId || null,
                    ticketId: ticket?.id ?? null,
                    title: directConvTitle,
                  })
                }
              >
                🧭 让主控跟进
              </button>
            )}
            {onStartDirectChat && (
              <button
                type="button"
                className="btn btn-accent"
                data-testid="drawer-direct-chat-btn"
                disabled={!directConvId}
                title={directConvId ? `进入临时直聊：${directConvTitle}` : '暂无可直聊的 Worker 会话 ID'}
                onClick={() =>
                  directConvId &&
                  onStartDirectChat({
                    projectId: followUpProjectId,
                    projectName: followUpProjectName,
                    conversationId: directConvId,
                    title: directConvTitle,
                  })
                }
              >
                💬 直接对话
              </button>
            )}
            {ticket && (
              <>
                <button
                  type="button"
                  className="btn btn-emerald"
                  disabled={controlBusy}
                  onClick={() => onControl('approve', '抽屉验收通过')}
                >
                  批准验收
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={controlBusy}
                  onClick={() => onControl('stop', '抽屉手动暂停')}
                >
                  暂停工单
                </button>
                <button type="button" className="btn btn-primary" disabled={controlBusy} onClick={() => onControl('reaudit')}>
                  重新对拍证据
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={controlBusy || isOpenStage(ticket.stage)}
                  title="仅可删除已结束且会话空闲的工单"
                  onClick={() => onControl('delete')}
                >
                  删除已结束工单
                </button>
              </>
            )}
          </div>
        )}

        <section className="drawer-status-grid" data-testid="drawer-triage-status">
          <div className="drawer-status-card">
            <div className="card-head">
              <strong style={{ fontSize: 12 }}>🧭 SuperAgent 主控研判</strong>
              <span className="card-meta mono">{superagentModelLabel ?? 'pro'}</span>
            </div>
            <div className="card-meta" style={{ marginTop: 4 }}>
              {assessment?.triageSummary ||
                ((turnDigest?.recoveredErrorCount ?? 0) > 0 && !turnDigest?.actionNeeded
                  ? `已过滤：过程中 ${turnDigest?.recoveredErrorCount} 处中间报错已在后续步骤修复并通过验证，无需人工介入`
                  : turnDigest?.needsUserAction
                    ? `待你确认：${turnDigest.actionNeeded}`
                    : audits[0] && (audits[0].verdict === 'contradiction' || audits[0].verdict === 'failed')
                      ? 'Auditor 检出异常/矛盾，建议人工核查或退回重跑'
                      : summaryPacket?.ready && audits.length > 0
                        ? 'SuperAgent 已初筛无阻断异常，已核对对拍结论'
                        : '持续跟踪中，汇总包尚未就绪')}
            </div>
            {onSuperAgentTriage && (
              <div className="card-actions" style={{ marginTop: 6 }}>
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  data-testid="drawer-superagent-triage-btn"
                  onClick={onSuperAgentTriage}
                >
                  🧭 交 SuperAgent 大脑先研判
                </button>
              </div>
            )}
          </div>

          <div className="drawer-status-card">
            <div className="card-head">
              <strong style={{ fontSize: 12 }}>◇ Auditor 独立审核状态</strong>
              <span className="card-meta mono">{auditorModelLabel ?? 'pro'}</span>
            </div>
            <div className="card-meta" style={{ marginTop: 4 }}>
              {audits.length > 0 ? (
                <>
                  <strong>
                    {audits[0]!.deepStatus === 'running' || audits[0]!.deepStatus === 'queued'
                      ? '独立二审进行中'
                      : audits[0]!.deepStatus === 'failed'
                        ? '独立二审异常（保留 L1 结论）'
                        : (audits[0]!.auditTier
                            ? audits[0]!.auditTier !== 'deep_ai'
                            : audits[0]!.notes.includes('[自动对拍'))
                          ? '已完成方案 A 自动对拍'
                          : '已完成深度独立审核'}
                  </strong>
                  {' · '}
                  {formatLocalClockTime(audits[0]!.auditedAt)} · 结论 {audits[0]!.verdict}
                  {audits[0]!.recommendation === 'approve' && (
                    <span className="stamp st-green" style={{ marginLeft: 6 }} data-testid="drawer-approve-hint">
                      二审建议放行
                    </span>
                  )}
                  {detail.reviseStatus && (
                    <span
                      className={`stamp ${
                        detail.reviseStatus.status === 'sent'
                          ? 'st-audit'
                          : detail.reviseStatus.status === 'failed'
                            ? 'st-red'
                            : 'st-amber'
                      }`}
                      style={{ marginLeft: 6 }}
                      data-testid="drawer-revise-status"
                    >
                      {detail.reviseStatus.status === 'sent'
                        ? `正在整改 · 已送达第 ${detail.reviseStatus.round}/${detail.reviseStatus.maxRounds} 轮`
                        : detail.reviseStatus.status === 'failed'
                          ? `整改投递失败${detail.reviseStatus.lastError ? `：${detail.reviseStatus.lastError}` : ''}`
                          : `整改待投递 · 第 ${detail.reviseStatus.round}/${detail.reviseStatus.maxRounds} 轮`}
                    </span>
                  )}
                  {audits[0]!.riskLevel ? ` · 风险=${audits[0]!.riskLevel}` : ''} ·{' '}
                  {audits[0]!.notes}
                  {audits[0]!.riskReasons && audits[0]!.riskReasons.length > 0 && (
                    <div className="card-meta" style={{ marginTop: 2 }}>
                      风险因子：{audits[0]!.riskReasons.join('；')}
                    </div>
                  )}
                  {audits[0]!.findings && audits[0]!.findings.length > 0 && (
                    <div className="risk-box" style={{ marginTop: 4 }} data-testid="drawer-audit-findings">
                      <strong>结构化审核发现 ({audits[0]!.findings.length})</strong>
                      {audits[0]!.findings.map((f, idx) => (
                        <div key={idx}>
                          • [{f.severity}] {f.title}：{f.evidence}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              ) : summaryPacket?.ready ? (
                '阶段汇总包已就绪，尚未写入 audits 正式裁决，可立即触发对拍或深度复核。'
              ) : (
                `尚未正式审核（门禁拦截）：${
                  summaryPacket?.blockedReason || '子会话仍在运行或未产出汇总，仅右栏提供实时初检预览。'
                }`
              )}
            </div>
            <div className="card-actions" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn btn-compact"
                onClick={() => onControl('reaudit')}
              >
                执行对拍审核
              </button>
              {onDeepAudit && (
                <button
                  type="button"
                  className="btn btn-compact"
                  data-testid="drawer-deep-audit-btn"
                  disabled={audits[0]?.deepStatus === 'running' || audits[0]?.deepStatus === 'queued'}
                  onClick={() => onDeepAudit(detail.selectedConversationId ?? audits[0]?.conversationId)}
                >
                  {audits[0]?.deepStatus === 'running' || audits[0]?.deepStatus === 'queued'
                    ? '独立二审中…'
                    : audits[0]?.deepStatus === 'failed'
                      ? '重试深度复核'
                      : '用审核模型深度复核'}
                </button>
              )}
            </div>
          </div>
        </section>

        {turnDigest && (
          <div className="digest-box" style={{ marginTop: 10 }} data-testid="drawer-turn-digest">
            <div>
              <strong>生成了什么：</strong>
              <span>{turnDigest.whatGenerated}</span>
            </div>
            {(turnDigest.recoveredErrorCount ?? 0) > 0 && !turnDigest.actionNeeded && (
              <div className="recovered-note">
                ✓ 执行中 {turnDigest.recoveredErrorCount} 处中间报错已自动修复并通过验证，已过滤不打扰
              </div>
            )}
            {turnDigest.actionNeeded && (
              <div className="digest-action">
                <strong>需你确认：</strong>
                <span>{turnDigest.actionNeeded}</span>
              </div>
            )}
            {replyError && <p role="alert">{replyError}</p>}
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
            <strong style={{ fontSize: 12.5 }}>右栏 · 正式 Audit 记录与客观轨迹证据</strong>
            <div style={{ marginTop: 6 }} data-testid="drawer-audit-records">
              <div style={{ fontWeight: 700, fontSize: 12 }}>
                正式 Auditor 审核记录 ({audits.length})
              </div>
              {audits.length === 0 ? (
                <div className="card-meta" style={{ marginTop: 3 }}>
                  尚无持久化审核记录（尚未触发正式 Audit，下方仅作实时轨迹初检参考）。
                </div>
              ) : (
                audits.slice(0, 3).map((a) => (
                  <div key={a.id} className="audit-record-row">
                    <div>
                      <strong>
                        [{(a.auditTier
                          ? a.auditTier !== 'deep_ai'
                          : a.notes.includes('[自动对拍'))
                          ? '方案 A 自动对拍'
                          : '深度复核'}]
                      </strong>{' '}
                      <span className="card-meta mono">{formatLocalClockTime(a.auditedAt)}</span> ·{' '}
                      <strong>{a.verdict}</strong>
                    </div>
                    <div className="card-meta">{a.notes}</div>
                  </div>
                ))
              )}
            </div>
            {evidence ? (
              <>
                <div className="card-meta" style={{ marginTop: 6 }}>
                  实时轨迹初检预览（非正式审核记录）：<strong>{evidence.suggestedVerdict}</strong> · 步骤{' '}
                  {evidence.totalSteps} · 命令 {evidence.commands.length} · 改动{' '}
                  {evidence.modifiedFiles.length} · 截断 {evidence.truncatedStepsCount}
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

        {detail.teamMemory?.enabled && (
          <section className="drawer-section" style={{ marginTop: 10 }} data-testid="drawer-team-memory">
            <div className="card-head">
              <strong style={{ fontSize: 12.5 }}>
                Team Memory · {detail.teamMemory.memorySpaceId}/{detail.teamMemory.projectId ?? '未映射'}
              </strong>
              <span className="stamp st-muted">
                {detail.teamMemory.trust} · {detail.teamMemory.diagnostic.protocol}
              </span>
            </div>
            {(!detail.teamMemory.ok || detail.teamMemory.degraded) && (
              <div className="risk-box" style={{ marginTop: 6 }} data-testid="drawer-team-memory-degraded">
                降级 [{detail.teamMemory.diagnostic.state}
                {detail.teamMemory.error?.status ? ` HTTP ${detail.teamMemory.error.status}` : ''}]：
                {detail.teamMemory.error?.message ?? detail.teamMemory.diagnostic.message}
              </div>
            )}
            {detail.teamMemory.items.length > 0 && (
              <div className="memory-list">
                {detail.teamMemory.items.map((item) => (
                  <div key={`${item.memoryId}-${item.version}`} className="memory-item">
                    <div className="memory-badges">
                      <span className="stamp st-blue">{item.projectId ?? 'global'}</span>
                      <span className="stamp">T{item.tier}·{item.source}</span>
                      <span className="stamp">{item.status}·v{item.version}</span>
                      <span className={`stamp ${item.humanConfirmed ? 'st-green' : 'st-amber'}`}>
                        {item.humanConfirmed ? '已人审' : `未人审${item.validTo ? `·到期 ${item.validTo}` : ''}`}
                      </span>
                    </div>
                    <div className="card-meta mono">{item.memoryId}</div>
                    <div className="card-meta" style={{ whiteSpace: 'pre-wrap' }}>{item.content}</div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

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
