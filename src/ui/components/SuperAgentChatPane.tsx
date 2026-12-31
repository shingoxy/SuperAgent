import { Glyph, Spark } from './DeckArt';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttentionRecord,
  ChatReturnSyncState,
  ConversationDispatchLink,
  ConversationThreadPayload,
  ConversationThreadSummary,
  DispatchLinkKind,
  LocalMediaAction,
  ProjectDeckCard,
  ProjectStatus,
  TicketControlAction,
} from '../../core/types.js';
import type { MediaMenuState } from './MediaContextMenu';
import { formatLocalClockTime } from '../time';
import type { DirectChatTarget } from './TaskComposer';

export interface FullMessageChunk {
  readonly text: string;
  readonly nextOffset: number;
  readonly truncated: boolean;
  readonly totalChars: number;
}

export interface SuperAgentChatPaneProps {
  readonly onOpenMedia?: (conversationId: string, messageId: string, index: number, name: string, op?: LocalMediaAction) => Promise<string | void>;
  readonly onMediaMenu?: (menu: MediaMenuState) => void;
  readonly onLoadFullMessage?: (
    conversationId: string,
    messageId: string,
    offset?: number,
  ) => Promise<string | FullMessageChunk | null>;
  readonly mediaNotice?: React.ReactNode;
  readonly threads: readonly ConversationThreadSummary[];
  readonly projects: readonly ProjectDeckCard[];
  readonly activeThreadId: string | null;
  readonly masterConversationId?: string | null;
  readonly activeThread: ConversationThreadPayload | null;
  readonly threadLoading: boolean;
  readonly activeProjectFilter: string | null;
  readonly directChatTarget?: DirectChatTarget | null;
  readonly onReturnToMaster?: () => void;
  readonly returnSyncState?: ChatReturnSyncState;
  readonly returnSyncMessage?: string | null;
  readonly returnSyncError?: string | null;
  readonly onRetryReturnSync?: () => void;
  readonly onCopyReturnSummary?: () => void;
  readonly primaryAttention?: AttentionRecord | null;
  readonly attentionCard?: ProjectDeckCard | null;
  readonly decisionCards?: readonly ProjectDeckCard[];
  readonly controlBusy?: boolean;
  readonly onResolveAttention?: (
    attention: AttentionRecord,
    option: string,
    card: ProjectDeckCard | null,
  ) => void;
  readonly onControlCard?: (
    action: TicketControlAction,
    card: ProjectDeckCard,
    note?: string,
  ) => void;
  readonly onSuperAgentTriage?: (card: ProjectDeckCard) => void;
  readonly onInspectCard?: (card: ProjectDeckCard) => void;
  readonly onLocateLinkedTarget?: (link: ConversationDispatchLink) => void;
  readonly onProjectFilterChange: (projectId: string | null) => void;
  readonly onSelectThread: (conversationId: string | null) => void;
  readonly onStartNewChapter: (fromConvId: string | null) => void;
  readonly onSelectLinkedProject?: (projectId: string) => void;
  readonly onSetMasterConversation?: (conversationId: string) => void;
  readonly composer: React.ReactNode;
}

const DISPATCH_KIND_META: Readonly<
  Record<DispatchLinkKind, { readonly label: string; readonly cls: string }>
> = {
  new: { label: '新建会话', cls: 'st-blue' },
  reuse: { label: '复用会话', cls: 'st-muted' },
  queued: { label: '排队待绑', cls: 'st-amber' },
  bound: { label: '已绑定', cls: 'st-green' },
  failed: { label: '派发失败', cls: 'st-red' },
};

const AUDIT_STATUS_LABEL: Readonly<Record<string, string>> = {
  running: '二审中',
  queued: '待深审',
  pass_offline: '离线通过',
  pass_with_pending: '真机待验',
  info_only: '调研产出',
  incomplete: '证据不足',
  contradiction: '证据矛盾',
  failed: '验证失败',
};

const STATUS_BADGE: Readonly<Record<ProjectStatus, string>> = {
  attention: '待拍板',
  blocked: '受阻',
  stalled: '执行待查',
  review: '待验收',
  working: '执行中',
  idle: '空闲',
};

function renderInlineMd(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let k = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) nodes.push(text.slice(last, idx));
    const tok = m[0];
    if (tok.startsWith('**')) {
      nodes.push(<strong key={k++}>{tok.slice(2, -2)}</strong>);
    } else {
      nodes.push(
        <code key={k++} className="chat-md-code">
          {tok.slice(1, -1)}
        </code>,
      );
    }
    last = idx + tok.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

function renderMarkdownLite(raw: string): React.ReactNode {
  const lines = raw.split(/\r?\n/);
  return lines.map((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={i} className="chat-md-gap" />;
    if (/^#{1,4}\s+/.test(trimmed)) {
      return (
        <div key={i} className="chat-md-h">
          {renderInlineMd(trimmed.replace(/^#{1,4}\s+/, ''))}
        </div>
      );
    }
    if (/^(?:[-*•]|\d+[.)])\s+/.test(trimmed)) {
      return (
        <div key={i} className="chat-md-li">
          <span className="chat-md-dot">•</span>
          <span>{renderInlineMd(trimmed.replace(/^(?:[-*•]|\d+[.)])\s+/, ''))}</span>
        </div>
      );
    }
    return (
      <div key={i} className="chat-md-p">
        {renderInlineMd(trimmed)}
      </div>
    );
  });
}

// 左侧纯化后的「你 ↔ SuperAgent 主控」统一对话工作台：折叠中间工具步、轻量 Markdown 与篇章记忆接力
export const SuperAgentChatPane: React.FC<SuperAgentChatPaneProps> = ({
  onOpenMedia,
  onMediaMenu,
  onLoadFullMessage,
  threads,
  mediaNotice,
  projects,
  activeThreadId,
  masterConversationId,
  activeThread,
  threadLoading,
  activeProjectFilter,
  directChatTarget = null,
  onReturnToMaster,
  returnSyncState = 'idle',
  returnSyncMessage = null,
  returnSyncError = null,
  onRetryReturnSync,
  onCopyReturnSummary,
  primaryAttention,
  attentionCard,
  decisionCards = [],
  controlBusy = false,
  onResolveAttention,
  onControlCard,
  onSuperAgentTriage,
  onInspectCard,
  onLocateLinkedTarget,
  onProjectFilterChange,
  onSelectThread,
  onStartNewChapter,
  onSelectLinkedProject,
  onSetMasterConversation,
  composer,
}) => {
  const endRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const scrollTopByScopeRef = useRef<Map<string, number>>(new Map());
  const stickToBottomByScopeRef = useRef<Map<string, boolean>>(new Map());
  const prevScopeRef = useRef<string>('__master__');
  const [expandedMsgs, setExpandedMsgs] = useState<Readonly<Record<string, boolean>>>({});
  const [fullTexts, setFullTexts] = useState<Readonly<Record<string, FullMessageChunk>>>({});
  const [loadingFullId, setLoadingFullId] = useState<string | null>(null);
  const [showDecisions, setShowDecisions] = useState(false);
  const decisionCount = (primaryAttention ? 1 : 0) + decisionCards.length;
  const scopeKey = directChatTarget ? `worker:${directChatTarget.conversationId}` : '__master__';

  const projectMap = useMemo(() => {
    const map = new Map<string, ProjectDeckCard>();
    for (const c of projects) map.set(c.project.id, c);
    return map;
  }, [projects]);

  const visibleMessages = useMemo(() => {
    const msgs = activeThread?.messages ?? [];
    if (!activeProjectFilter) return msgs;
    return msgs.filter(
      (m) =>
        m.dispatchLink?.projectId === activeProjectFilter ||
        Boolean(m.projectTags?.some((t) => t.id === activeProjectFilter)),
    );
  }, [activeProjectFilter, activeThread?.messages]);

  // 隔离主控与各直聊作用域滚动位置；用户上滑浏览历史时不被新增消息强制拉回底部
  useEffect(() => {
    const el = timelineRef.current;
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      if (el) {
        el.scrollTop = scrollTopByScopeRef.current.get(scopeKey) ?? 0;
      }
      if (stickToBottomByScopeRef.current.get(scopeKey) !== false) {
        endRef.current?.scrollIntoView?.({ block: 'end' });
      }
      return;
    }
    if (stickToBottomByScopeRef.current.get(scopeKey) !== false) {
      endRef.current?.scrollIntoView?.({ block: 'end' });
    }
  }, [activeThread?.conversationId, scopeKey, visibleMessages.length]);

  const linkedIds = activeThread?.linkedProjectIds ?? [];
  const linkedNames = activeThread?.linkedProjectNames ?? [];
  const turnCount = activeThread?.turnCount ?? 0;
  const summaryTitle =
    threads.find((t) => t.conversationId === activeThreadId)?.title ?? '';
  const loadedTitle =
    activeThread?.title && !activeThread.title.startsWith('会话 ') ? activeThread.title : '';
  const rawTitle = loadedTitle || summaryTitle;
  const shortTitle = rawTitle.length > 14 ? `${rawTitle.slice(0, 14)}…` : rawTitle;

  return (
    <aside
      className="chat-pane"
      data-testid="superagent-chat-pane"
      aria-label="SuperAgent 主控对话工作台"
    >
      <div className="chat-top-dock">
        <div className="chat-pane-head">
          <div className="chat-head-row">
            <strong className="chat-head-title">
              <Glyph name="chat" /> {directChatTarget ? `Worker 直聊 · ${directChatTarget.projectName}` : '主控对话'}
            </strong>
            {!directChatTarget ? (
              <button
                type="button"
                className="btn btn-primary btn-compact"
                data-testid="new-chat-thread-btn"
                onClick={() => onStartNewChapter(activeThreadId)}
              >
                + 新篇章
              </button>
            ) : (
              onReturnToMaster && (
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  data-testid="return-to-master-btn"
                  onClick={onReturnToMaster}
                >
                  ← 返回 SuperAgent 主控
                </button>
              )
            )}
          </div>
          <div className="chat-head-meta">
            {directChatTarget ? (
              <span
                className="stamp st-blue"
                data-testid="direct-chat-session-badge"
                title={directChatTarget.conversationId}
              >
                Worker · {directChatTarget.conversationId.slice(0, 8)} · {directChatTarget.title}
              </span>
            ) : activeThreadId ? (
              <>
                <span
                  className={`stamp ${activeThreadId === masterConversationId ? 'st-green' : 'st-muted'}`}
                  data-testid={
                    activeThreadId === masterConversationId
                      ? 'master-session-badge'
                      : 'target-session-badge'
                  }
                  title={`${rawTitle || activeThreadId} (${activeThreadId})`}
                >
                  {activeThreadId === masterConversationId ? '★ 主控 ' : ''}
                  {activeThreadId.slice(0, 8)}
                  {shortTitle ? ` · ${shortTitle}` : ''}
                </span>
                {activeThreadId !== masterConversationId && onSetMasterConversation && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid="set-master-btn"
                    onClick={() => onSetMasterConversation(activeThreadId)}
                  >
                    设为主控
                  </button>
                )}
              </>
            ) : (
              <span className="stamp st-muted" data-testid="new-master-badge">
              新建主控
              </span>
            )}
            {activeThread?.isRunning && <span className="stamp st-blue">● 思考/协调中</span>}
          </div>
        </div>

        {directChatTarget && (
          <div className="direct-chat-banner" data-testid="direct-chat-banner" role="status">
            <span>
              当前直聊：<strong>{directChatTarget.projectName} › {directChatTarget.title}</strong>
              <small className="card-meta" style={{ marginLeft: 6 }}>
                仅向该 Worker 会话发送（与主控草稿/附件隔离）
              </small>
            </span>
          </div>
        )}

        {!directChatTarget && returnSyncState !== 'idle' && (
          <div
            className={`return-sync-banner is-${returnSyncState}`}
            data-testid="return-sync-banner"
            data-sync-state={returnSyncState}
            role="status"
          >
            <span>
              {returnSyncState === 'syncing'
                ? '⏳ 正在向 SuperAgent 主控同步直聊摘要...'
                : returnSyncState === 'delivered'
                  ? `✓ ${returnSyncMessage || '已将直聊结果送达 SuperAgent 主控'}`
                  : returnSyncState === 'pending_busy'
                    ? `⏳ ${returnSyncMessage || '主控忙碌，已加入 Outbox 队列待空闲自动投递'}`
                    : `⚠ ${returnSyncError || '直聊摘要同步主控失败，主控尚未收到该次改动'}`}
            </span>
            {returnSyncState === 'failed' && (
              <div className="card-actions">
                {onRetryReturnSync && (
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    data-testid="retry-return-sync-btn"
                    onClick={onRetryReturnSync}
                  >
                    重试同步
                  </button>
                )}
                {onCopyReturnSummary && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid="copy-return-sync-btn"
                    onClick={onCopyReturnSummary}
                  >
                    复制摘要
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {!directChatTarget && threads.length > 1 && (
          <div className="chat-thread-list" data-testid="chat-thread-list" role="tablist">
            {threads.map((t, idx) => {
              const isActive = t.conversationId === activeThreadId;
              return (
                <button
                  key={t.conversationId}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-testid="chat-thread-item"
                  className={`chat-thread-pill${isActive ? ' is-active' : ''}${t.isRunning ? ' is-running' : ''}`}
                  onClick={() => onSelectThread(t.conversationId)}
                  title={`${t.title}${t.linkedProjectNames.length > 0 ? ` · 涉及：${t.linkedProjectNames.join('、')}` : ''}`}
                >
                  <span className="chat-thread-title">
                    {t.conversationId === masterConversationId ? '★ ' : ''}
                    篇章 {threads.length - idx} · {t.title}
                  </span>
                  {t.dispatchedCount > 0 && (
                    <small className="chat-thread-dispatch">🚀{t.dispatchedCount}</small>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {(linkedIds.length > 0 || activeProjectFilter) && (
          <div className="chat-linked-bar" data-testid="chat-linked-projects">
            <span className="card-meta">涉及项目：</span>
            {linkedIds.map((pid, idx) => {
              const filtered = activeProjectFilter === pid;
              return (
                <button
                  key={pid}
                  type="button"
                  className={`chat-link-chip${filtered ? ' is-filtered' : ''}`}
                  onClick={() => {
                    onProjectFilterChange(filtered ? null : pid);
                    onSelectLinkedProject?.(pid);
                  }}
                >
                  {linkedNames[idx] ?? pid}
                </button>
              );
            })}
            {activeProjectFilter && (
              <button
                type="button"
                className="btn btn-compact"
                data-testid="clear-project-filter-btn"
                onClick={() => onProjectFilterChange(null)}
              >
                看全部对话
              </button>
            )}
          </div>
        )}

        {!directChatTarget && activeThread && turnCount >= 30 && (
          <div className="notice-banner chat-handoff-banner" data-testid="chapter-handoff-banner">
            <span>已对话 {turnCount} 轮，新篇章会接续记忆。</span>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              onClick={() => onStartNewChapter(activeThread.conversationId)}
            >
              开启新篇章 →
            </button>
          </div>
        )}

        {mediaNotice}
        {(primaryAttention || decisionCards.length > 0) && (
          <div className="left-decision-queue" data-testid="left-decision-queue">
            <div className="decision-queue-title">
              待你拍板 · {decisionCount}
              {decisionCount > 1 && (
                <button type="button" className="btn-link-inline" aria-expanded={showDecisions}
                  onClick={() => setShowDecisions((open) => !open)}>
                  {showDecisions ? '仅显示首项' : '查看全部'}
                </button>
              )}
            </div>
            {primaryAttention && (
              <div className="hub-question" data-testid="hub-decision-box">
                <strong>待你决策 · {attentionCard?.project.name ?? '受管工单'}</strong>
                <div className="hub-question-body">{primaryAttention.question}</div>
                <div className="card-actions">
                  {(primaryAttention.options.length > 0
                    ? primaryAttention.options
                    : ['批准继续', '暂停等待']
                  ).map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      className="btn btn-yes btn-compact"
                      disabled={controlBusy}
                      onClick={() =>
                        onResolveAttention?.(primaryAttention, opt, attentionCard ?? null)
                      }
                    >
                      {opt}
                    </button>
                  ))}
                  {attentionCard && onSuperAgentTriage && (
                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => onSuperAgentTriage(attentionCard)}
                    >
                      交主控讨论
                    </button>
                  )}
                </div>
              </div>
            )}

            {decisionCards.map((card, index) => (
              <div key={card.project.id} className="decision-card" data-testid="left-decision-card"
                hidden={!showDecisions && (Boolean(primaryAttention) || index > 0)}>
                <div className="decision-card-head">
                  <strong>{card.project.name}</strong>
                  <span className="stamp st-amber">{card.attentionAssessment.reasonLabel}</span>
                </div>
                <div className="card-meta line-clamp-2">
                  {card.turnDigest?.actionNeeded || card.attentionAssessment.actionPrompt}
                </div>
                <div className="card-actions">
                  {card.activeTicket && card.status === 'review' && onControlCard && (
                    <button
                      type="button"
                      className="btn btn-emerald btn-compact"
                      disabled={controlBusy}
                      onClick={() => onControlCard('approve', card, '左侧裁决批准通过')}
                    >
                      批准通过
                    </button>
                  )}
                  {card.turnDigest && !card.turnDigest.acknowledged && onControlCard && (
                    <button
                      type="button"
                      className="btn btn-compact"
                      data-testid="ack-turn-btn"
                      disabled={controlBusy}
                      onClick={() => onControlCard('ack', card, '左侧已阅确认')}
                    >
                      已阅确认
                    </button>
                  )}
                  {onSuperAgentTriage && (
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      onClick={() => onSuperAgentTriage(card)}
                    >
                      交主控处理
                    </button>
                  )}
                  {onInspectCard && (
                    <button
                      type="button"
                      className="btn btn-compact"
                      onClick={() => onInspectCard(card)}
                    >
                      查看对照
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div
        ref={timelineRef}
        className="chat-timeline"
        data-testid="chat-context-timeline"
        onScroll={() => {
          const el = timelineRef.current;
          if (!el) return;
          scrollTopByScopeRef.current.set(scopeKey, el.scrollTop);
          stickToBottomByScopeRef.current.set(
            scopeKey,
            el.scrollHeight - el.scrollTop - el.clientHeight <= 48,
          );
        }}
      >
        {!activeThreadId ? (
          <div className="chat-empty-hint">
            {directChatTarget
              ? `直接向 ${directChatTarget.projectName} › ${directChatTarget.title} 发出局部指令。`
              : '直接告诉 SuperAgent 想法、近况或需求，它会自动结合记忆与项目目录答复或拆单派发。'}
          </div>
        ) : threadLoading && (!activeThread || activeThread.conversationId !== activeThreadId) ? (
          <div className="chat-empty-hint">正在读取上下文...</div>
        ) : !activeThread || !activeThread.fileExists ? (
          <div className="chat-empty-hint">
            {directChatTarget ? '该 Worker 会话尚未产生本地记录或仍在初始化。' : '新篇章已就绪，可直接发言。'}
          </div>
        ) : visibleMessages.length === 0 ? (
          <div className="chat-empty-hint">
            {activeProjectFilter ? '暂无命中该项目的消息。' : '暂无消息记录，可直接提问。'}
          </div>
        ) : (
          visibleMessages.map((msg) => {
            if (msg.role === 'dispatch' && msg.dispatchLink) {
              const dl = msg.dispatchLink;
              const linkedCard = dl.projectId ? projectMap.get(dl.projectId) : undefined;
              const kindMeta = dl.dispatchKind ? DISPATCH_KIND_META[dl.dispatchKind] : null;
              const auditLabel = dl.auditStatus
                ? AUDIT_STATUS_LABEL[dl.auditStatus] ?? dl.auditStatus
                : null;
              const handleLocate = () => {
                if (onLocateLinkedTarget) {
                  onLocateLinkedTarget(dl);
                } else if (dl.projectId) {
                  onSelectLinkedProject?.(dl.projectId);
                }
              };
              return (
                <div
                  key={msg.id}
                  className={`chat-dispatch-card${dl.error || dl.dispatchKind === 'failed' ? ' is-failed' : ''}`}
                  data-testid="dispatch-link-card"
                  role="button"
                  tabIndex={0}
                  onClick={handleLocate}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleLocate();
                    }
                  }}
                >
                  <div className="chat-dispatch-head">
                    <Glyph name="folder" />
                    <strong>{dl.projectName || dl.projectId || '未关联项目'}</strong>
                    <span className="dispatch-title" title={dl.title}>{dl.title}</span>
                    {kindMeta && <span className={`stamp ${kindMeta.cls}`} data-testid="dispatch-kind-badge">
                      {kindMeta.label}
                    </span>}
                    <span aria-hidden="true">›</span>
                  </div>
                  <div className="chat-dispatch-meta">
                    {msg.timestamp && <time>{formatLocalClockTime(msg.timestamp)}</time>}
                    {dl.sessionTitle && (
                      <span className="stamp st-muted" title={dl.sessionTitle}>
                        {dl.sessionTitle.slice(0, 18)}
                      </span>
                    )}
                    {linkedCard && (
                      <span className="stamp st-muted">
                        状态：{STATUS_BADGE[linkedCard.status]}
                      </span>
                    )}
                    {dl.ticketId && <span>工单 {dl.ticketId}</span>}
                    {dl.assignmentId && <span>派发 {dl.assignmentId.slice(0, 10)}</span>}
                    {dl.targetConversationId && <span>会话 {dl.targetConversationId.slice(0, 8)}</span>}
                    {auditLabel && <span className="stamp st-muted">🔎 {auditLabel}</span>}
                  </div>
                  {dl.error && (
                    <div className="dispatch-error" data-testid="dispatch-link-error">
                      失败原因：{dl.error}
                    </div>
                  )}
                </div>
              );
            }

            const isUser = msg.role === 'user';
            const fullKey = activeThread ? `${activeThread.conversationId}:${msg.id}` : msg.id;
            const loadedChunk = fullTexts[fullKey];
            const effectiveText = loadedChunk?.text ?? msg.text;
            const lineCount = effectiveText.split(/\r?\n/).length;
            const needsCollapse = !isUser && (effectiveText.length > 360 || lineCount > 7);
            const isExpanded = Boolean(expandedMsgs[msg.id]) || Boolean(loadedChunk);
            const displayText =
              needsCollapse && !isExpanded
                ? `${effectiveText.split(/\r?\n/).slice(0, 6).join('\n').slice(0, 320)}...`
                : effectiveText;
            const stillTruncated = loadedChunk ? loadedChunk.truncated : Boolean(msg.truncated);

            return (
              <div
                key={msg.id}
                className={`chat-bubble ${isUser ? 'chat-bubble-user' : 'chat-bubble-assistant'}`}
              >
                <div className="chat-bubble-meta">
                  <div className="chat-bubble-who">
                      <strong>{isUser ? '你' : directChatTarget ? directChatTarget.title : <><Spark /> SuperAgent</>}</strong>
                    {msg.isIntermediate && <span className="stamp st-blue">思考中</span>}
                    {msg.projectTags?.map((tag) => (
                      <button
                        key={tag.id}
                        type="button"
                        className="chat-inline-proj-tag"
                        onClick={() => onSelectLinkedProject?.(tag.id)}
                      >
                        [{tag.name}]
                      </button>
                    ))}
                  </div>
                  {msg.timestamp && <time>{formatLocalClockTime(msg.timestamp)}</time>}
                </div>

                {!isUser && (msg.toolStepsCount ?? 0) > 0 && (
                  <details className="chat-steps-fold" data-testid="chat-steps-fold">
                    <summary>⚙ 已后台调研/执行 {msg.toolStepsCount} 步</summary>
                    {msg.intermediateNotes && msg.intermediateNotes.length > 0 && (
                      <ul className="chat-steps-list">
                        {msg.intermediateNotes.map((note, idx) => (
                          <li key={idx}>{note}</li>
                        ))}
                      </ul>
                    )}
                  </details>
                )}

                <div className="chat-bubble-text">
                  {isUser ? displayText : renderMarkdownLite(displayText)}
                </div>
                {!isUser && activeThread && onOpenMedia && msg.localMedia?.map((link, index) => (
                  <button type="button" className="media-open" key={index}
                    onClick={() => void onOpenMedia(activeThread.conversationId, msg.id, index, link.name)}
                    onContextMenu={(e) => {
                      if (!onMediaMenu) return;
                      e.preventDefault();
                      e.stopPropagation();
                      onMediaMenu({
                        x: e.clientX,
                        y: e.clientY,
                        isImage: link.kind === '图片',
                        title: link.name,
                        run: (op) => onOpenMedia(activeThread.conversationId, msg.id, index, link.name, op),
                      });
                    }}>
                    打开{link.kind} · {link.name} ↗
                  </button>
                ))}

                {stillTruncated && (
                  <div className="card-meta" data-testid="chat-truncated-banner" style={{ marginTop: 6 }}>
                    {loadedChunk
                      ? `已加载 ${loadedChunk.text.length} / ${loadedChunk.totalChars} 字`
                      : `内容过长（共 ${msg.totalChars ?? effectiveText.length} 字，当前仅展示前 2400 字）`}
                    {onLoadFullMessage && activeThread && (
                      <>
                        {' '}
                        <button
                          type="button"
                          className="btn-link-inline"
                          data-testid="chat-load-full-btn"
                          disabled={loadingFullId === fullKey}
                          onClick={() => {
                            setLoadingFullId(fullKey);
                            const offset = loadedChunk ? loadedChunk.nextOffset : 0;
                            void onLoadFullMessage(activeThread.conversationId, msg.id, offset)
                              .then((res) => {
                                if (!res) return;
                                const chunk: FullMessageChunk =
                                  typeof res === 'string'
                                    ? { text: res, nextOffset: res.length, truncated: false, totalChars: res.length }
                                    : res;
                                setFullTexts((prev) => {
                                  const next: Record<string, FullMessageChunk> = { ...prev };
                                  const prevChunk = next[fullKey];
                                  next[fullKey] = prevChunk && offset > 0
                                    ? {
                                        text: prevChunk.text + chunk.text,
                                        nextOffset: chunk.nextOffset,
                                        truncated: chunk.truncated,
                                        totalChars: chunk.totalChars,
                                      }
                                    : chunk;
                                  const keys = Object.keys(next);
                                  if (keys.length > 16) delete next[keys[0]!];
                                  return next;
                                });
                                setExpandedMsgs((prev) => ({ ...prev, [msg.id]: true }));
                              })
                              .finally(() => setLoadingFullId(null));
                          }}
                        >
                          {loadingFullId === fullKey ? '加载中…' : loadedChunk ? '继续加载剩余内容' : '加载完整内容'}
                        </button>
                      </>
                    )}
                  </div>
                )}

                {needsCollapse && !stillTruncated && (
                  <button
                    type="button"
                    className="btn-link-inline"
                    data-testid="chat-expand-btn"
                    onClick={() =>
                      setExpandedMsgs((prev) => ({ ...prev, [msg.id]: !isExpanded }))
                    }
                  >
                    {isExpanded ? '收起 ▴' : '展开全文 ▾'}
                  </button>
                )}
              </div>
            );
          })
        )}
        <div ref={endRef} />
      </div>

      <div className="chat-pane-composer">{composer}</div>
    </aside>
  );
};
