import React, { useEffect, useMemo, useState } from 'react';
import type { DeckLiveState, ProjectDeckCard } from '../../core/types.js';
import type {
  HostCapabilitiesSummary,
  UiDispatchTicketInput,
  UiDispatchTicketResult,
} from '../bridge.js';

export interface TaskComposerProps {
  readonly projects: readonly ProjectDeckCard[];
  readonly selectedProjectId: string;
  readonly onSelectedProjectIdChange: (id: string) => void;
  readonly runtimeEnv: DeckLiveState['runtimeEnv'];
  readonly capabilities: HostCapabilitiesSummary;
  readonly open: boolean;
  readonly onToggleOpen: () => void;
  readonly onDispatch: (params: UiDispatchTicketInput) => Promise<UiDispatchTicketResult>;
  readonly onSendToChat: (text: string) => Promise<boolean>;
  readonly onDispatched?: () => void;
  readonly textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

const SUPERAGENT_TARGET_ID = '__superagent__';
const NEW_SESSION_VALUE = '__new__';
const CUSTOM_SESSION_VALUE = '__custom__';

interface SessionOption {
  readonly conversationId: string;
  readonly label: string;
}

function deriveTitle(explicitTitle: string, prompt: string): string {
  if (explicitTitle.trim()) return explicitTitle.trim().slice(0, 60);
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine || 'SuperAgent 新任务').slice(0, 36);
}

// 顶层向下派活窗口：支持新建会话自动启动、直投已有会话以及手动绑定并推送指令
export const TaskComposer: React.FC<TaskComposerProps> = ({
  projects,
  selectedProjectId,
  onSelectedProjectIdChange,
  runtimeEnv,
  capabilities,
  open,
  onToggleOpen,
  onDispatch,
  onSendToChat,
  onDispatched,
  textareaRef,
}) => {
  const [promptText, setPromptText] = useState('');
  const [titleText, setTitleText] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState<string>(NEW_SESSION_VALUE);
  const [customConvId, setCustomConvId] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [heartbeatIntervalMin, setHeartbeatIntervalMin] = useState(5);
  const [model, setModel] = useState('flash');
  const [pinned, setPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<UiDispatchTicketResult | null>(null);
  const [lastTargetedExisting, setLastTargetedExisting] = useState(false);
  const [chatSent, setChatSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [bindConvId, setBindConvId] = useState('');

  const { activeProjects, idleProjects, systemProjects } = useMemo(() => {
    const active: ProjectDeckCard[] = [];
    const idle: ProjectDeckCard[] = [];
    const sys: ProjectDeckCard[] = [];
    for (const card of projects) {
      if (card.project.isSystem || card.project.isOutsideProject) {
        sys.push(card);
      } else if (card.status !== 'idle') {
        active.push(card);
      } else {
        idle.push(card);
      }
    }
    return { activeProjects: active, idleProjects: idle, systemProjects: sys };
  }, [projects]);

  const availableSessions = useMemo<SessionOption[]>(() => {
    const scopeCards =
      selectedProjectId === SUPERAGENT_TARGET_ID
        ? projects
        : projects.filter((p) => p.project.id === selectedProjectId);

    const seen = new Set<string>();
    const options: SessionOption[] = [];

    const appendFromCard = (card: ProjectDeckCard, activeOnly: boolean) => {
      const convs = activeOnly ? card.activeConversations : card.recentConversations;
      for (const conv of convs) {
        if (options.length >= 15) return;
        if (seen.has(conv.conversationId)) continue;
        seen.add(conv.conversationId);
        const title = conv.title.trim() || '未命名会话';
        const shortId = conv.conversationId.slice(0, 8);
        const label =
          selectedProjectId === SUPERAGENT_TARGET_ID
            ? `[${card.project.name}] ${title} (${shortId})`
            : `${title} (${shortId})${activeOnly ? ' · 运行中' : ''}`;
        options.push({ conversationId: conv.conversationId, label });
      }
    };

    for (const c of scopeCards) appendFromCard(c, true);
    for (const c of scopeCards) appendFromCard(c, false);
    return options;
  }, [projects, selectedProjectId]);

  useEffect(() => {
    if (
      selectedSessionId !== NEW_SESSION_VALUE &&
      selectedSessionId !== CUSTOM_SESSION_VALUE &&
      !availableSessions.some((s) => s.conversationId === selectedSessionId)
    ) {
      setSelectedSessionId(NEW_SESSION_VALUE);
    }
  }, [availableSessions, selectedSessionId]);

  const directReady = runtimeEnv.hasLsAddress && runtimeEnv.hasCsrfToken;

  const selectedProjectName = useMemo(() => {
    if (selectedProjectId === SUPERAGENT_TARGET_ID) return 'SuperAgent 总控';
    return projects.find((p) => p.project.id === selectedProjectId)?.project.name ?? selectedProjectId;
  }, [projects, selectedProjectId]);

  const handleCopy = async (label: string, text: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopyNotice(`已复制${label}`);
      } else {
        setCopyNotice(`当前环境不支持剪贴板写入，请手动执行/查看${label}`);
      }
    } catch {
      setCopyNotice(`剪贴板访问受限，请手动复制${label}`);
    }
  };

  const handleDispatchSubmit = async () => {
    const goal = promptText.trim();
    if (!goal || submitting) return;

    let targetConversationId: string | undefined;
    if (selectedSessionId === CUSTOM_SESSION_VALUE) {
      const trimmedCustom = customConvId.trim();
      if (!trimmedCustom) {
        setErrorMsg('请输入目标已有会话 ID（conversationId）');
        return;
      }
      targetConversationId = trimmedCustom;
    } else if (selectedSessionId !== NEW_SESSION_VALUE) {
      targetConversationId = selectedSessionId;
    }

    const title = deriveTitle(titleText, goal);
    const isSuperAgent = selectedProjectId === SUPERAGENT_TARGET_ID;
    setSubmitting(true);
    setErrorMsg(null);
    setChatSent(false);
    setCopyNotice(null);
    try {
      const result = await onDispatch({
        projectId: isSuperAgent ? 'outside-of-project' : selectedProjectId,
        title,
        prompt: goal,
        role: isSuperAgent ? 'superagent' : 'worker',
        heartbeatIntervalMin,
        model,
        pinned,
        ...(targetConversationId ? { targetConversationId } : {}),
      });
      setLastTargetedExisting(Boolean(targetConversationId));
      setLastResult(result);
      setPromptText('');
      setTitleText('');
      setCustomConvId('');
      setBindConvId('');
      onDispatched?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSendToChatClick = async () => {
    const goal = promptText.trim();
    if (!goal || submitting) return;
    const title = deriveTitle(titleText, goal);
    const isSuperAgent = selectedProjectId === SUPERAGENT_TARGET_ID;
    const msg = isSuperAgent
      ? [
          `/superagent 请统筹处理以下任务（拆解派发并按「先汇总、后审核」流程回报）：`,
          `标题：${title}`,
          `内容：${goal}`,
          `要求：汇报周期 ${heartbeatIntervalMin} 分钟，模型 ${model}。`,
        ].join('\n')
      : [
          `/superagent 请派发并跟进以下项目工单：`,
          `目标项目：${selectedProjectName} (projectId=${selectedProjectId})`,
          `标题：${title}`,
          `内容：${goal}`,
          `要求：使用 ticket_dispatch 派发（heartbeatIntervalMin=${heartbeatIntervalMin}, model=${model}）。`,
        ].join('\n');

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const ok = await onSendToChat(msg);
      if (ok) {
        setChatSent(true);
        setLastResult(null);
        setPromptText('');
        setTitleText('');
      } else {
        setErrorMsg('发送对话失败或宿主拒绝了该消息');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleBindSubmit = async () => {
    if (!lastResult || !bindConvId.trim() || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const boundResult = await onDispatch({
        bindTicketId: lastResult.ticket.id,
        conversationId: bindConvId.trim(),
        deliverPrompt: true,
      });
      setLastTargetedExisting(true);
      setLastResult(boundResult);
      setBindConvId('');
      onDispatched?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const buildTakeoverPrompt = (res: UiDispatchTicketResult): string =>
    `/superagent 请查看并执行排队工单 ${res.ticket.id}（${res.ticket.title}，项目 ${res.project.name}）：通过 project_inspect 检查详情后用 CreateConversation 启动执行，并调用 ticket_dispatch(bindTicketId="${res.ticket.id}", conversationId=...) 完成绑定。`;

  const boundDeliveryFailed =
    lastResult?.mode === 'bound' && lastResult.deliveredToConversation !== true;

  return (
    <section className="task-composer" data-testid="task-composer" aria-label="给 SuperAgent 安排活">
      <div className="composer-head">
        <div className="composer-title-group">
          <strong>给 SuperAgent 安排活</strong>
          <span className={`stamp ${directReady ? 'st-green' : 'st-muted'}`}>
            {directReady ? '● 直连派发就绪' : '○ 队列入账模式'}
          </span>
        </div>
        <button type="button" className="btn" onClick={onToggleOpen}>
          {open ? '收起' : '展开安排窗口'}
        </button>
      </div>

      {open && (
        <div className="composer-body">
          <div className="composer-row">
            <select
              className="tree-select composer-select"
              aria-label="任务目标"
              data-testid="composer-target-select"
              value={selectedProjectId}
              onChange={(e) => onSelectedProjectIdChange(e.target.value)}
            >
              <option value={SUPERAGENT_TARGET_ID}>👑 SuperAgent 统筹（跨项目自动拆解）</option>
              {activeProjects.length > 0 && (
                <optgroup label="活跃与关注项目">
                  {activeProjects.map((c) => (
                    <option key={c.project.id} value={c.project.id}>
                      {c.project.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {idleProjects.length > 0 && (
                <optgroup label="空闲项目">
                  {idleProjects.map((c) => (
                    <option key={c.project.id} value={c.project.id}>
                      {c.project.name}
                    </option>
                  ))}
                </optgroup>
              )}
              {systemProjects.length > 0 && (
                <optgroup label="系统与未归属">
                  {systemProjects.map((c) => (
                    <option key={c.project.id} value={c.project.id}>
                      {c.project.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>

            <select
              className="tree-select composer-select"
              aria-label="目标会话"
              data-testid="composer-session-select"
              value={selectedSessionId}
              onChange={(e) => setSelectedSessionId(e.target.value)}
            >
              <option value={NEW_SESSION_VALUE}>✨ 自动新建会话并开始执行</option>
              {availableSessions.length > 0 && (
                <optgroup label="直接派到已有会话（实时推送指令）">
                  {availableSessions.map((s) => (
                    <option key={s.conversationId} value={s.conversationId}>
                      {s.label}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value={CUSTOM_SESSION_VALUE}>✎ 手动输入已有会话 ID...</option>
            </select>

            <button
              type="button"
              className="btn"
              onClick={() => setShowAdvanced((prev) => !prev)}
            >
              {showAdvanced ? '收起高级选项' : '高级选项'}
            </button>
          </div>

          {selectedSessionId === CUSTOM_SESSION_VALUE && (
            <input
              type="text"
              className="search-input"
              aria-label="输入既有会话 ID"
              data-testid="composer-custom-conv-input"
              placeholder="粘贴目标 conversationId (UUID)..."
              value={customConvId}
              onChange={(e) => setCustomConvId(e.target.value)}
            />
          )}

          {showAdvanced && (
            <div className="composer-advanced">
              <input
                type="text"
                className="search-input"
                placeholder="可选工单标题（默认取首行）"
                aria-label="任务标题"
                value={titleText}
                onChange={(e) => setTitleText(e.target.value)}
              />
              <select
                className="tree-select"
                aria-label="汇报周期"
                value={heartbeatIntervalMin}
                onChange={(e) => setHeartbeatIntervalMin(Number(e.target.value))}
              >
                <option value={3}>每 3 分钟汇报</option>
                <option value={5}>每 5 分钟汇报</option>
                <option value={10}>每 10 分钟汇报</option>
                <option value={15}>每 15 分钟汇报</option>
              </select>
              <select
                className="tree-select"
                aria-label="模型"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <option value="flash">flash</option>
                <option value="pro">pro</option>
                <option value="flash_lite">flash_lite</option>
              </select>
              <label className="composer-check">
                <input
                  type="checkbox"
                  checked={pinned}
                  onChange={(e) => setPinned(e.target.checked)}
                />
                置顶关注
              </label>
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            data-testid="composer-prompt-input"
            rows={2}
            placeholder="直接给 SuperAgent 安排活（如：排查某项目失败用例并整理汇总送审）... Ctrl+Enter 下达"
            value={promptText}
            onChange={(e) => setPromptText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleDispatchSubmit();
              }
            }}
          />

          <div className="card-actions">
            <button
              type="button"
              className="btn btn-accent"
              data-testid="composer-submit-btn"
              disabled={submitting || !promptText.trim()}
              onClick={() => void handleDispatchSubmit()}
            >
              {submitting ? '下达中...' : '下达给 SuperAgent ↓'}
            </button>

            {capabilities.canMessage && (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="composer-send-chat-btn"
                disabled={submitting || !promptText.trim()}
                onClick={() => void handleSendToChatClick()}
              >
                发到当前对话
              </button>
            )}
          </div>

          {errorMsg && (
            <div className="risk-box" role="alert">
              下达失败：{errorMsg}
            </div>
          )}

          {(lastResult || chatSent) && (
            <div
              className={`composer-feedback${boundDeliveryFailed ? ' is-warn' : ''}`}
              data-testid="composer-feedback"
            >
              {chatSent && <div>✓ 已将任务发送给当前 SuperAgent 对话</div>}

              {lastResult?.mode === 'direct_rpc' && !lastTargetedExisting && (
                <div>
                  ✓ 已自动创建会话 ({lastResult.conversationId}) 并下发任务 · 工单 {lastResult.ticket.id}
                </div>
              )}

              {((lastResult?.mode === 'direct_rpc' && lastTargetedExisting) ||
                (lastResult?.mode === 'bound' && lastResult.deliveredToConversation === true)) && (
                <div>
                  ✓ 已将任务下发至会话 ({lastResult.conversationId}) · 工单 {lastResult.ticket.id}
                </div>
              )}

              {boundDeliveryFailed && (
                <div>
                  ⚠ 工单 {lastResult.ticket.id} 已绑定会话 {lastResult.conversationId}，但消息推送未送达：
                  {lastResult.deliveryError || '未找到活跃 Language Server'}
                </div>
              )}

              {lastResult?.mode === 'shell_fallback' && (
                <>
                  <div>
                    ✓ 工单 {lastResult.ticket.id} 已入队（
                    {lastResult.fallbackReason || '队列入账模式'}）
                  </div>
                  <div className="card-actions" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void handleCopy('/superagent 接管指令', buildTakeoverPrompt(lastResult))
                      }
                    >
                      复制 /superagent 接管指令
                    </button>
                    {lastResult.pwshSnippet && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => void handleCopy('PowerShell 脚本', lastResult.pwshSnippet!)}
                      >
                        复制 PowerShell 脚本
                      </button>
                    )}
                  </div>
                  <div className="composer-bind-row">
                    <input
                      type="text"
                      className="search-input"
                      aria-label="绑定对话 ID"
                      data-testid="composer-bind-input"
                      placeholder="输入创建后的 conversationId 以绑定..."
                      value={bindConvId}
                      onChange={(e) => setBindConvId(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-emerald"
                      data-testid="composer-bind-btn"
                      disabled={submitting || !bindConvId.trim()}
                      onClick={() => void handleBindSubmit()}
                    >
                      绑定并派发
                    </button>
                  </div>
                </>
              )}

              {copyNotice && (
                <div className="card-meta" style={{ marginTop: 4 }}>
                  {copyNotice}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
