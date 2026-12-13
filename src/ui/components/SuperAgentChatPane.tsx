import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttentionRecord,
  ConversationThreadPayload,
  ConversationThreadSummary,
  ProjectDeckCard,
  ProjectStatus,
  TicketControlAction,
} from '../../core/types.js';
import { formatLocalClockTime } from '../time';

export interface SuperAgentChatPaneProps {
  readonly threads: readonly ConversationThreadSummary[];
  readonly projects: readonly ProjectDeckCard[];
  readonly activeThreadId: string | null;
  readonly masterConversationId?: string | null;
  readonly activeThread: ConversationThreadPayload | null;
  readonly threadLoading: boolean;
  readonly activeProjectFilter: string | null;
  readonly primaryAttention?: AttentionRecord | null;
  readonly attentionCard?: ProjectDeckCard | null;
  readonly decisionCards?: readonly ProjectDeckCard[];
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
  readonly onProjectFilterChange: (projectId: string | null) => void;
  readonly onSelectThread: (conversationId: string | null) => void;
  readonly onStartNewChapter: (fromConvId: string | null) => void;
  readonly onSelectLinkedProject?: (projectId: string) => void;
  readonly onSetMasterConversation?: (conversationId: string) => void;
  readonly composer: React.ReactNode;
}

const STATUS_BADGE: Readonly<Record<ProjectStatus, string>> = {
  attention: '待拍板',
  blocked: '受阻',
  stalled: '卡死',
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
  threads,
  projects,
  activeThreadId,
  masterConversationId,
  activeThread,
  threadLoading,
  activeProjectFilter,
  primaryAttention,
  attentionCard,
  decisionCards = [],
  onResolveAttention,
  onControlCard,
  onSuperAgentTriage,
  onInspectCard,
  onProjectFilterChange,
  onSelectThread,
  onStartNewChapter,
  onSelectLinkedProject,
  onSetMasterConversation,
  composer,
}) => {
  const endRef = useRef<HTMLDivElement | null>(null);
  const [expandedMsgs, setExpandedMsgs] = useState<Readonly<Record<string, boolean>>>({});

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

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [activeThread?.conversationId, visibleMessages.length]);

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
            <strong className="chat-head-title">🧭 SuperAgent 主控对话</strong>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              data-testid="new-chat-thread-btn"
              onClick={() => onStartNewChapter(activeThreadId)}
            >
              + 新篇章
            </button>
          </div>
          <div className="chat-head-meta">
            {activeThreadId ? (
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
                ✨ 新建主控
              </span>
            )}
            {activeThread?.isRunning && <span className="stamp st-blue">● 思考/协调中</span>}
          </div>
        </div>

        {threads.length > 1 && (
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

        {activeThread && turnCount >= 30 && (
          <div className="notice-banner chat-handoff-banner" data-testid="chapter-handoff-banner">
            <span>已对话 {turnCount} 轮，建议开启新篇章（自动带记忆接力）。</span>
            <button
              type="button"
              className="btn btn-primary btn-compact"
              onClick={() => onStartNewChapter(activeThread.conversationId)}
            >
              开启新篇章 →
            </button>
          </div>
        )}

        {(primaryAttention || decisionCards.length > 0) && (
          <div className="left-decision-queue" data-testid="left-decision-queue">
            <div className="decision-queue-title">
              ⚡ 待你裁决 ({(primaryAttention ? 1 : 0) + decisionCards.length})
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
                      💬 交 SuperAgent 讨论
                    </button>
                  )}
                </div>
              </div>
            )}

            {decisionCards.map((card) => (
              <div key={card.project.id} className="decision-card" data-testid="left-decision-card">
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
                      🧭 交 SuperAgent 处理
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

      <div className="chat-timeline" data-testid="chat-context-timeline">
        {!activeThreadId ? (
          <div className="chat-empty-hint">
            直接告诉 SuperAgent 想法、近况或需求，它会自动结合记忆与项目目录答复或拆单派发。
          </div>
        ) : threadLoading && (!activeThread || activeThread.conversationId !== activeThreadId) ? (
          <div className="chat-empty-hint">正在读取上下文...</div>
        ) : !activeThread || !activeThread.fileExists ? (
          <div className="chat-empty-hint">新篇章已就绪，可直接发言。</div>
        ) : visibleMessages.length === 0 ? (
          <div className="chat-empty-hint">
            {activeProjectFilter ? '暂无命中该项目的消息。' : '暂无消息记录，可直接提问。'}
          </div>
        ) : (
          visibleMessages.map((msg) => {
            if (msg.role === 'dispatch' && msg.dispatchLink) {
              const dl = msg.dispatchLink;
              const linkedCard = dl.projectId ? projectMap.get(dl.projectId) : undefined;
              return (
                <div key={msg.id} className="chat-dispatch-card" data-testid="dispatch-link-card">
                  <div className="chat-dispatch-head">
                    <strong>🚀 已派发至项目 · {dl.title}</strong>
                    <time>{formatLocalClockTime(msg.timestamp ?? undefined)}</time>
                  </div>
                  <div className="chat-dispatch-meta">
                    {dl.projectId && (
                      <button
                        type="button"
                        className="chat-link-chip"
                        onClick={() => onSelectLinkedProject?.(dl.projectId!)}
                      >
                        📁 {dl.projectName || dl.projectId}
                      </button>
                    )}
                    {linkedCard && (
                      <span className="stamp st-muted">
                        状态：{STATUS_BADGE[linkedCard.status]}
                      </span>
                    )}
                    {dl.ticketId && <span className="stamp st-muted">📋 {dl.ticketId}</span>}
                    {dl.targetConversationId && (
                      <span className="stamp st-blue">
                        💬 {dl.targetConversationId.slice(0, 8)}
                      </span>
                    )}
                  </div>
                </div>
              );
            }

            const isUser = msg.role === 'user';
            const lineCount = msg.text.split(/\r?\n/).length;
            const needsCollapse = !isUser && (msg.text.length > 360 || lineCount > 7);
            const isExpanded = Boolean(expandedMsgs[msg.id]);
            const displayText =
              needsCollapse && !isExpanded
                ? `${msg.text.split(/\r?\n/).slice(0, 6).join('\n').slice(0, 320)}...`
                : msg.text;

            return (
              <div
                key={msg.id}
                className={`chat-bubble ${isUser ? 'chat-bubble-user' : 'chat-bubble-assistant'}`}
              >
                <div className="chat-bubble-meta">
                  <div className="chat-bubble-who">
                    <strong>{isUser ? '你' : '🧭 SuperAgent'}</strong>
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
                  <time>{formatLocalClockTime(msg.timestamp ?? undefined)}</time>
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

                {needsCollapse && (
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
