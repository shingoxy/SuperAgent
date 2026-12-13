import React, { useEffect, useRef } from 'react';
import type {
  ConversationThreadPayload,
  ConversationThreadSummary,
} from '../../core/types.js';
import { formatLocalClockTime } from '../time';

export interface SuperAgentChatPaneProps {
  readonly threads: readonly ConversationThreadSummary[];
  readonly activeThreadId: string | null;
  readonly activeThread: ConversationThreadPayload | null;
  readonly threadLoading: boolean;
  readonly onSelectThread: (conversationId: string | null) => void;
  readonly onNewThread: () => void;
  readonly onSelectLinkedProject?: (projectId: string) => void;
  readonly composer: React.ReactNode;
}

function roleIcon(role: ConversationThreadSummary['role']): string {
  if (role === 'auditor') return '◇';
  if (role === 'superagent') return '🧭';
  return '📁';
}

// 左侧 SuperAgent 多轮对话工作台：展示对话切换、完整上下文消息、派活链路与底部输入区
export const SuperAgentChatPane: React.FC<SuperAgentChatPaneProps> = ({
  threads,
  activeThreadId,
  activeThread,
  threadLoading,
  onSelectThread,
  onNewThread,
  onSelectLinkedProject,
  composer,
}) => {
  const endRef = useRef<HTMLDivElement | null>(null);
  const msgCount = activeThread?.messages.length ?? 0;

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [activeThread?.conversationId, msgCount]);

  const linkedIds = activeThread?.linkedProjectIds ?? [];
  const linkedNames = activeThread?.linkedProjectNames ?? [];

  return (
    <aside
      className="chat-pane"
      data-testid="superagent-chat-pane"
      aria-label="SuperAgent 对话上下文工作台"
    >
      <div className="chat-pane-head">
        <div className="composer-title-group">
          <strong>💬 SuperAgent 对话上下文</strong>
          {activeThread?.isRunning && <span className="stamp st-blue">● 执行中</span>}
        </div>
        <button
          type="button"
          className="btn btn-primary btn-compact"
          data-testid="new-chat-thread-btn"
          onClick={onNewThread}
        >
          + 新对话
        </button>
      </div>

      <div className="chat-thread-list" data-testid="chat-thread-list" role="tablist">
        {threads.length === 0 ? (
          <span className="card-meta">暂无历史对话，可在下方直接向 SuperAgent 发起沟通。</span>
        ) : (
          threads.map((t) => {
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
                title={`${t.title}${t.linkedProjectNames.length > 0 ? ` · 关联：${t.linkedProjectNames.join('、')}` : ''}`}
              >
                <span aria-hidden="true">{roleIcon(t.role)}</span>
                <span className="chat-thread-title">{t.title}</span>
                {t.primaryProjectName && (
                  <small className="chat-thread-tag">{t.primaryProjectName}</small>
                )}
                {t.dispatchedCount > 0 && (
                  <small className="chat-thread-dispatch">🚀{t.dispatchedCount}</small>
                )}
              </button>
            );
          })
        )}
      </div>

      {linkedIds.length > 0 && (
        <div className="chat-linked-bar" data-testid="chat-linked-projects">
          <span className="card-meta">🔗 关联项目：</span>
          {linkedIds.map((pid, idx) => (
            <button
              key={pid}
              type="button"
              className="chat-link-chip"
              onClick={() => onSelectLinkedProject?.(pid)}
            >
              {linkedNames[idx] ?? pid}
            </button>
          ))}
        </div>
      )}

      <div className="chat-timeline" data-testid="chat-context-timeline">
        {!activeThreadId ? (
          <div className="chat-empty-hint">
            选择一个上方会话查看完整上下文与 SuperAgent 派活链路，或在下方直接发言发起新对话。
          </div>
        ) : threadLoading && (!activeThread || activeThread.conversationId !== activeThreadId) ? (
          <div className="chat-empty-hint">正在加载对话上下文...</div>
        ) : !activeThread || !activeThread.fileExists ? (
          <div className="chat-empty-hint">该会话尚未生成轨迹记录（刚创建或等待首轮输出）。</div>
        ) : activeThread.messages.length === 0 ? (
          <div className="chat-empty-hint">当前对话暂无可读消息记录，可在下方继续发送消息。</div>
        ) : (
          activeThread.messages.map((msg) => {
            if (msg.role === 'dispatch' && msg.dispatchLink) {
              const dl = msg.dispatchLink;
              return (
                <div key={msg.id} className="chat-dispatch-card" data-testid="dispatch-link-card">
                  <div className="chat-dispatch-head">
                    <strong>🚀 派活链路 · {dl.title}</strong>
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
            const speaker = isUser
              ? '你'
              : activeThread.role === 'auditor'
                ? '◇ Auditor'
                : '🧭 SuperAgent';
            return (
              <div
                key={msg.id}
                className={`chat-bubble ${isUser ? 'chat-bubble-user' : 'chat-bubble-assistant'}`}
              >
                <div className="chat-bubble-meta">
                  <strong>{speaker}</strong>
                  <time>{formatLocalClockTime(msg.timestamp ?? undefined)}</time>
                </div>
                <div className="chat-bubble-text">{msg.text}</div>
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
