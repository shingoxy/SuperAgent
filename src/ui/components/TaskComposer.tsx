import { Glyph } from './DeckArt';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  DeckLiveState,
  MessageAttachmentInput,
  ModelOption,
  ProjectDeckCard,
  RoleModelSettings,
  RoutePlanResult,
} from '../../core/types.js';
import {
  extractFilesFromClipboard,
  formatAttachmentSize,
  readFilesToAttachments,
  toAttachmentPayloads,
  type UiAttachmentItem,
} from '../attachments';
import type {
  HostCapabilitiesSummary,
  UiDispatchTicketInput,
  UiDispatchTicketResult,
  UiSendChatInput,
  UiSendChatResult,
} from '../bridge.js';

export type ComposerMode = 'chat' | 'dispatch';

export interface MasterContextTag {
  readonly id: string;
  readonly label: string;
  readonly contextText: string;
}

export interface DirectChatTarget {
  readonly projectId: string;
  readonly projectName: string;
  readonly conversationId: string;
  readonly title: string;
  readonly enteredAtMs: number;
  readonly sentTexts: readonly string[];
  readonly syncKey: string;
}

export interface TaskComposerProps {
  readonly mode: ComposerMode;
  readonly onModeChange: (mode: ComposerMode) => void;
  readonly projects: readonly ProjectDeckCard[];
  readonly selectedProjectId: string;
  readonly onSelectedProjectIdChange: (id: string) => void;
  readonly selectedConversationId?: string | null;
  readonly onSelectedConversationIdChange?: (convId: string | null) => void;
  readonly onConversationSent?: (conversationId: string) => void;
  readonly embedded?: boolean;
  readonly advancedOpen?: boolean;
  readonly onAdvancedOpenChange?: (open: boolean) => void;
  readonly previousConversationIdForNew?: string | null;
  readonly directChatTarget?: DirectChatTarget | null;
  readonly onSendDirectChat?: (
    text: string,
    attachments?: readonly MessageAttachmentInput[],
  ) => Promise<UiSendChatResult>;
  readonly masterContextTag?: MasterContextTag | null;
  readonly onClearMasterContextTag?: () => void;
  readonly runtimeEnv: DeckLiveState['runtimeEnv'];
  readonly availableModels?: readonly ModelOption[];
  readonly defaultModels?: RoleModelSettings;
  readonly capabilities: HostCapabilitiesSummary;
  readonly open: boolean;
  readonly onToggleOpen: () => void;
  readonly onSendSuperAgentChat: (params: UiSendChatInput) => Promise<UiSendChatResult>;
  readonly onDispatch: (params: UiDispatchTicketInput) => Promise<UiDispatchTicketResult>;
  readonly onSendToChat: (text: string) => Promise<boolean>;
  readonly onPreviewRoute?: (query: string, projectId?: string) => Promise<RoutePlanResult | null>;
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

// 顶层双模式沟通/安排工作窗口：自由对话由 SuperAgent 自判意图（不强行建单），也可显式直建工单派活
export const TaskComposer: React.FC<TaskComposerProps> = ({
  mode,
  onModeChange,
  projects,
  selectedProjectId,
  onSelectedProjectIdChange,
  selectedConversationId,
  onSelectedConversationIdChange,
  onConversationSent,
  embedded = false,
  advancedOpen,
  onAdvancedOpenChange,
  previousConversationIdForNew,
  directChatTarget = null,
  onSendDirectChat,
  masterContextTag = null,
  onClearMasterContextTag,
  runtimeEnv,
  availableModels,
  defaultModels,
  capabilities,
  open,
  onToggleOpen,
  onSendSuperAgentChat,
  onDispatch,
  onSendToChat,
  onPreviewRoute,
  onDispatched,
  textareaRef,
}) => {
  const [promptText, setPromptText] = useState('');
  const [titleText, setTitleText] = useState('');
  const [selectedSessionId, setSelectedSessionId] = useState<string>(NEW_SESSION_VALUE);
  const [customConvId, setCustomConvId] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [readOnly, setReadOnly] = useState(false);
  const [heartbeatIntervalMin, setHeartbeatIntervalMin] = useState(5);
  const [model, setModel] = useState(() => defaultModels?.superagent ?? 'pro');
  const [modelTouched, setModelTouched] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastDispatchResult, setLastDispatchResult] = useState<UiDispatchTicketResult | null>(null);
  const [lastChatResult, setLastChatResult] = useState<UiSendChatResult | null>(null);
  const [lastChatSession, setLastChatSession] = useState<{
    readonly conversationId: string;
    readonly title?: string;
  } | null>(null);
  const [lastTargetedExisting, setLastTargetedExisting] = useState(false);
  const [chatSent, setChatSent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [bindConvId, setBindConvId] = useState('');
  const [attachments, setAttachments] = useState<readonly UiAttachmentItem[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [localAdvancedOpen, setLocalAdvancedOpen] = useState(false);
  const [routePreview, setRoutePreview] = useState<RoutePlanResult | null>(null);
  const routeSeqRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scopeKey = directChatTarget ? `worker:${directChatTarget.conversationId}` : '__master__';
  const draftsByScopeRef = useRef<Map<string, string>>(new Map());
  const attachmentsByScopeRef = useRef<Map<string, readonly UiAttachmentItem[]>>(new Map());
  const scopeKeyRef = useRef<string>(scopeKey);
  scopeKeyRef.current = scopeKey;

  const updatePromptText = (next: string) => {
    draftsByScopeRef.current.set(scopeKeyRef.current, next);
    setPromptText(next);
  };

  const updateAttachments = (
    updater:
      | readonly UiAttachmentItem[]
      | ((prev: readonly UiAttachmentItem[]) => readonly UiAttachmentItem[]),
  ) => {
    setAttachments((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      attachmentsByScopeRef.current.set(scopeKeyRef.current, next);
      return next;
    });
  };

  useEffect(() => {
    setReadOnly(false);
    setPromptText(draftsByScopeRef.current.get(scopeKey) ?? '');
    setAttachments(attachmentsByScopeRef.current.get(scopeKey) ?? []);
    setErrorMsg(null);
    setLastChatResult(null);
    setLastDispatchResult(null);
    setChatSent(false);
    setCopyNotice(null);
    setRoutePreview(null);
  }, [scopeKey]);

  const isAdvancedOpen = embedded ? (advancedOpen ?? localAdvancedOpen) : true;
  const setAdvancedOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const val = typeof next === 'function' ? next(isAdvancedOpen) : next;
    onAdvancedOpenChange?.(val);
    setLocalAdvancedOpen(val);
  };

  const addAttachmentFiles = async (files: FileList | readonly File[]) => {
    setErrorMsg(null);
    try {
      const next = await readFilesToAttachments(files, attachments.length);
      if (next.length > 0) {
        updateAttachments((prev) => [...prev, ...next]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const removeAttachment = (id: string) => {
    updateAttachments((prev) => prev.filter((item) => item.id !== id));
  };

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
    if (selectedConversationId === undefined) return;
    setSelectedSessionId((prev) =>
      selectedConversationId === null && prev === CUSTOM_SESSION_VALUE
        ? prev
        : selectedConversationId || NEW_SESSION_VALUE,
    );
  }, [selectedConversationId]);

  useEffect(() => {
    if (selectedSessionId === NEW_SESSION_VALUE || selectedSessionId === CUSTOM_SESSION_VALUE) {
      return;
    }
    if (selectedConversationId && selectedSessionId === selectedConversationId) {
      return;
    }
    if (mode === 'chat' && lastChatSession && selectedSessionId === lastChatSession.conversationId) {
      return;
    }
    if (!availableSessions.some((s) => s.conversationId === selectedSessionId)) {
      setSelectedSessionId(NEW_SESSION_VALUE);
    }
  }, [availableSessions, lastChatSession, mode, selectedConversationId, selectedSessionId]);

  useEffect(() => {
    if (modelTouched) return;
    const isSuperRole = mode === 'chat' || selectedProjectId === SUPERAGENT_TARGET_ID;
    setModel(isSuperRole ? defaultModels?.superagent ?? 'pro' : defaultModels?.worker ?? 'flash');
  }, [defaultModels, mode, modelTouched, selectedProjectId]);

  const modelOptions = useMemo<readonly ModelOption[]>(() => {
    const base: readonly ModelOption[] =
      availableModels && availableModels.length > 0
        ? availableModels
        : [
            { id: 'pro', label: 'Pro 旗舰推理 (pro)', tier: 'alias', remainingPct: null },
            { id: 'flash', label: 'Flash 快速均衡 (flash)', tier: 'alias', remainingPct: null },
            { id: 'flash_lite', label: 'Flash Lite 轻量 (flash_lite)', tier: 'alias', remainingPct: null },
          ];
    if (base.some((m) => m.id === model)) return base;
    return [{ id: model, label: `${model} (当前)`, tier: 'catalog', remainingPct: null }, ...base];
  }, [availableModels, model]);

  useEffect(() => {
    if (directChatTarget || !onPreviewRoute || mode !== 'chat' || selectedProjectId !== SUPERAGENT_TARGET_ID) {
      setRoutePreview(null);
      return;
    }
    const clean = promptText.trim();
    if (clean.length < 4) {
      setRoutePreview(null);
      return;
    }
    const seq = ++routeSeqRef.current;
    const timer = window.setTimeout(() => {
      void onPreviewRoute(clean).then((res) => {
        if (routeSeqRef.current === seq) {
          setRoutePreview(res);
        }
      });
    }, 300);
    return () => window.clearTimeout(timer);
  }, [directChatTarget, mode, onPreviewRoute, promptText, selectedProjectId]);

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

  const resolveSelectedConversationId = (): { readonly ok: boolean; readonly id?: string } => {
    if (selectedSessionId === CUSTOM_SESSION_VALUE) {
      const trimmedCustom = customConvId.trim();
      if (!trimmedCustom) {
        setErrorMsg('请输入目标已有会话 ID（conversationId）');
        return { ok: false };
      }
      return { ok: true, id: trimmedCustom };
    }
    if (selectedSessionId !== NEW_SESSION_VALUE) {
      return { ok: true, id: selectedSessionId };
    }
    return { ok: true, id: undefined };
  };

  const handleChatSubmit = async () => {
    const goal = promptText.trim();
    if ((!goal && attachments.length === 0) || submitting) return;

    const payloadAttachments =
      attachments.length > 0 ? toAttachmentPayloads(attachments) : undefined;

    // 临时直聊模式：固定发给直聊 Worker 会话；忙态或失效保留草稿与附件，不伪造入队承诺
    if (directChatTarget && onSendDirectChat) {
      const targetConv = directChatTarget.conversationId;
      setSubmitting(true);
      setErrorMsg(null);
      setChatSent(false);
      setCopyNotice(null);
      setLastDispatchResult(null);
      try {
        const res = await onSendDirectChat(goal, payloadAttachments);
        setLastChatResult(res);
        if (res.delivered) {
          draftsByScopeRef.current.set(`worker:${targetConv}`, '');
          attachmentsByScopeRef.current.set(`worker:${targetConv}`, []);
          if (scopeKeyRef.current === `worker:${targetConv}`) {
            setPromptText('');
            setAttachments([]);
          }
        } else {
          setErrorMsg(
            res.error ||
              (res.mode === 'busy'
                ? '目标 Worker 正在执行中，消息未投递且未入队，草稿与附件已保留。'
                : '消息未送达目标 Worker，草稿与附件已保留。'),
          );
        }
        onDispatched?.();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const target = resolveSelectedConversationId();
    if (!target.ok) return;

    const outgoingMessage =
      masterContextTag && goal
        ? `${masterContextTag.contextText}\n${goal}`
        : masterContextTag
          ? masterContextTag.contextText
          : goal;

    const submitScope = scopeKeyRef.current;
    setSubmitting(true);
    setErrorMsg(null);
    setChatSent(false);
    setCopyNotice(null);
    setLastDispatchResult(null);
    try {
      const res = await onSendSuperAgentChat({
        message: outgoingMessage,
        ...(target.id ? { conversationId: target.id } : {}),
        ...(!target.id && previousConversationIdForNew
          ? { previousConversationId: previousConversationIdForNew }
          : {}),
        ...(selectedProjectId !== SUPERAGENT_TARGET_ID ? { projectId: selectedProjectId } : {}),
        model,
        ...(payloadAttachments ? { attachments: payloadAttachments } : {}),
      });
      setLastChatResult(res);
      if (res.mode === 'created_conversation' && res.conversationId) {
        setLastChatSession({ conversationId: res.conversationId, title: res.title });
        setSelectedSessionId(res.conversationId);
        onSelectedConversationIdChange?.(res.conversationId);
      }
      if (res.conversationId) {
        onConversationSent?.(res.conversationId);
      }
      if (res.delivered) {
        draftsByScopeRef.current.set(submitScope, '');
        attachmentsByScopeRef.current.set(submitScope, []);
        if (scopeKeyRef.current === submitScope) {
          setPromptText('');
          setTitleText('');
          setCustomConvId('');
          setAttachments([]);
        }
        onClearMasterContextTag?.();
      }
      onDispatched?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDispatchSubmit = async () => {
    const goal = promptText.trim();
    if ((!goal && attachments.length === 0) || submitting || directChatTarget) return;

    const target = resolveSelectedConversationId();
    if (!target.ok) return;

    const baseGoal = goal || '请查看附带的图片/附件';
    const effectiveGoal = masterContextTag ? `${masterContextTag.contextText}\n${baseGoal}` : baseGoal;
    const title = deriveTitle(titleText, goal || attachments[0]?.name || effectiveGoal);
    const isSuperAgent = selectedProjectId === SUPERAGENT_TARGET_ID;
    const payloadAttachments =
      attachments.length > 0 ? toAttachmentPayloads(attachments) : undefined;
    const submitScope = scopeKeyRef.current;
    setSubmitting(true);
    setErrorMsg(null);
    setChatSent(false);
    setCopyNotice(null);
    setLastChatResult(null);
    try {
      const result = await onDispatch({
        projectId: isSuperAgent ? 'outside-of-project' : selectedProjectId,
        title,
        prompt: effectiveGoal,
        role: isSuperAgent ? 'superagent' : 'worker',
        ...(!isSuperAgent && readOnly ? { accessMode: 'read' as const } : {}),
        heartbeatIntervalMin,
        model,
        pinned,
        ...(target.id ? { targetConversationId: target.id } : {}),
        ...(payloadAttachments ? { attachments: payloadAttachments } : {}),
      });
      setLastTargetedExisting(Boolean(target.id));
      setLastDispatchResult(result);
      if (result.conversationId) {
        onConversationSent?.(result.conversationId);
      }
      draftsByScopeRef.current.set(submitScope, '');
      attachmentsByScopeRef.current.set(submitScope, []);
      if (scopeKeyRef.current === submitScope) {
        setPromptText('');
        setReadOnly(false);
        setTitleText('');
        setCustomConvId('');
        setBindConvId('');
        setAttachments([]);
      }
      onClearMasterContextTag?.();
      onDispatched?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handlePrimarySubmit = async () => {
    if (directChatTarget || mode === 'chat') {
      await handleChatSubmit();
    } else {
      await handleDispatchSubmit();
    }
  };

  const handleSendToChatClick = async () => {
    const goal = promptText.trim();
    if ((!goal && attachments.length === 0) || submitting) return;
    if (attachments.length > 0) {
      setErrorMsg('当前对话通道不支持附带图片/文件，请点击「发送给 SuperAgent ↑」或「建单并下达 ↓」直连发送');
      return;
    }

    let msg: string;
    if (mode === 'chat') {
      msg =
        selectedProjectId === SUPERAGENT_TARGET_ID
          ? goal
          : `[背景项目：${selectedProjectName}]\n${goal}`;
    } else {
      const title = deriveTitle(titleText, goal);
      const isSuperAgent = selectedProjectId === SUPERAGENT_TARGET_ID;
      msg = isSuperAgent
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
            `要求：使用 ticket_dispatch 派发（accessMode=${readOnly ? 'read' : 'write'}, heartbeatIntervalMin=${heartbeatIntervalMin}, model=${model}）。`,
          ].join('\n');
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const ok = await onSendToChat(msg);
      if (ok) {
        setChatSent(true);
        setLastDispatchResult(null);
        setLastChatResult(null);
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
    if (!lastDispatchResult || !bindConvId.trim() || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const boundResult = await onDispatch({
        bindTicketId: lastDispatchResult.ticket.id,
        conversationId: bindConvId.trim(),
        deliverPrompt: true,
      });
      setLastTargetedExisting(true);
      setLastDispatchResult(boundResult);
      setBindConvId('');
      onDispatched?.();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const buildTakeoverPrompt = (res: UiDispatchTicketResult): string =>
    `/superagent 请接管工单 ${res.ticket.id}（${res.project.name}：${res.ticket.title}），创建会话后调 ticket_dispatch(bindTicketId="${res.ticket.id}", conversationId=...) 绑定。`;

  const boundDeliveryFailed =
    (lastDispatchResult?.mode === 'bound' && lastDispatchResult.deliveredToConversation !== true) ||
    (lastDispatchResult?.mode === 'direct_rpc' && lastDispatchResult.deliveredToConversation === false);
  const chatDeliveryFailed =
    lastChatResult?.mode === 'unavailable' ||
    (lastChatResult?.mode === 'busy' && lastChatResult?.queued !== true);
  const showWarnBanner = boundDeliveryFailed || chatDeliveryFailed;

  const showLastChatOption = Boolean(
    mode === 'chat' &&
      lastChatSession &&
      !availableSessions.some((s) => s.conversationId === lastChatSession.conversationId),
  );
  const showExternalSessionOption = Boolean(
    selectedConversationId &&
      !availableSessions.some((s) => s.conversationId === selectedConversationId) &&
      (!showLastChatOption || lastChatSession?.conversationId !== selectedConversationId),
  );
  const directReady = runtimeEnv.hasLsAddress && runtimeEnv.hasCsrfToken;
  const isBodyOpen = embedded || open;

  return (
    <section
      className={`task-composer${embedded ? ' is-embedded' : ''}`}
      data-testid="task-composer"
      aria-label="与 SuperAgent 对话 / 安排工作"
    >
      {!embedded && (
        <div className="composer-head">
          <div className="composer-title-group">
            <strong>与 SuperAgent 对话 / 安排工作</strong>
            <span className={`stamp ${directReady ? 'st-green' : 'st-muted'}`}>
              {directReady ? '● 直连就绪' : '○ 离线队列'}
            </span>
          </div>
          <button type="button" className="btn" onClick={onToggleOpen}>
            {open ? '收起' : '展开沟通窗口'}
          </button>
        </div>
      )}

      {isBodyOpen && (
        <div
          className={`composer-body${dragActive ? ' composer-drop-active' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (e.dataTransfer?.files?.length) {
              void addAttachmentFiles(e.dataTransfer.files);
            }
          }}
        >
          {!directChatTarget && isAdvancedOpen && (
            <div className="composer-advanced-box" data-testid="composer-advanced-panel">
              <div className="composer-modes" role="tablist" aria-label="交互模式">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'chat'}
                  data-testid="composer-mode-chat"
                  className={`composer-mode-tab${mode === 'chat' ? ' is-active' : ''}`}
                  onClick={() => onModeChange('chat')}
                >
                  💬 自由对话（由 SuperAgent 判断意图）
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'dispatch'}
                  data-testid="composer-mode-dispatch"
                  className={`composer-mode-tab${mode === 'dispatch' ? ' is-active' : ''}`}
                  onClick={() => onModeChange('dispatch')}
                >
                  📋 直接建工单派活
                </button>
              </div>

              <div className="composer-hint">
                {mode === 'chat'
                  ? '聊天、同步近况或交代需求——不强行建单，由 SuperAgent 自行判断回复或派发。'
                  : '创建受管工单：可指定空闲会话直推或新建 Worker 会话。'}
              </div>

              <div className="composer-row">
                <select
                  className="tree-select composer-select"
                  aria-label={mode === 'chat' ? '背景项目' : '任务目标'}
                  data-testid="composer-target-select"
                  value={selectedProjectId}
                  onChange={(e) => onSelectedProjectIdChange(e.target.value)}
                >
                  <option value={SUPERAGENT_TARGET_ID}>
                    {mode === 'chat'
                      ? '🌐 无特定项目（全局视角）'
                      : '👑 SuperAgent 统筹（跨项目自动拆解）'}
                  </option>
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
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setSelectedSessionId(nextVal);
                    if (onSelectedConversationIdChange) {
                      if (nextVal === NEW_SESSION_VALUE) {
                        onSelectedConversationIdChange(null);
                      } else if (nextVal !== CUSTOM_SESSION_VALUE) {
                        onSelectedConversationIdChange(nextVal);
                      }
                    }
                  }}
                >
                  <option value={NEW_SESSION_VALUE}>
                    {mode === 'chat' ? '✨ 新建 SuperAgent 对话' : '✨ 自动新建会话并开始执行'}
                  </option>
                  {(showLastChatOption || showExternalSessionOption || availableSessions.length > 0) && (
                    <optgroup
                      label={
                        mode === 'chat'
                          ? '继续当前沟通 / 已有会话'
                          : '直接派到已有会话（实时推送指令）'
                      }
                    >
                      {showExternalSessionOption && selectedConversationId && (
                        <option value={selectedConversationId}>
                          ↪ 当前会话 ({selectedConversationId.slice(0, 8)})
                        </option>
                      )}
                      {showLastChatOption && lastChatSession && (
                        <option value={lastChatSession.conversationId}>
                          ↪ 继续对话：
                          {lastChatSession.title || lastChatSession.conversationId.slice(0, 8)} (
                          {lastChatSession.conversationId.slice(0, 8)})
                        </option>
                      )}
                      {availableSessions.map((s) => (
                        <option key={s.conversationId} value={s.conversationId}>
                          {s.label}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <option value={CUSTOM_SESSION_VALUE}>✎ 手动输入已有会话 ID...</option>
                </select>

                <select
                  className="tree-select composer-select"
                  aria-label="指定执行模型"
                  data-testid="composer-model-select"
                  value={model}
                  onChange={(e) => {
                    setModelTouched(true);
                    setModel(e.target.value);
                  }}
                >
                  {modelOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {typeof opt.remainingPct === 'number'
                        ? `${opt.label} (${opt.remainingPct}%)`
                        : opt.label}
                    </option>
                  ))}
                </select>

                {mode === 'dispatch' && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setShowAdvanced((prev) => !prev)}
                  >
                    {showAdvanced ? '收起高级选项' : '高级选项'}
                  </button>
                )}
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

              {mode === 'dispatch' && showAdvanced && (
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
                  {selectedProjectId !== SUPERAGENT_TARGET_ID && (
                    <label className="composer-check" title="仅查看分析，可与写入任务并行。未勾选时同项目写入按顺序派发。">
                      <input type="checkbox" checked={readOnly} onChange={e => setReadOnly(e.target.checked)} />
                      只读并行
                    </label>
                  )}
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
            </div>
          )}

          {directChatTarget && (
            <div className="composer-direct-recipient" data-testid="composer-direct-recipient">
              <span>
                当前直聊收件人：<strong>{directChatTarget.projectName} › {directChatTarget.title}</strong>
              </span>
              <span className="card-meta mono">{directChatTarget.conversationId.slice(0, 8)}</span>
            </div>
          )}

          {!directChatTarget && masterContextTag && (
            <div className="context-tag-chip" data-testid="master-context-tag">
              <span>📌 跟进：{masterContextTag.label}（发给 SuperAgent 主控）</span>
              <button
                type="button"
                className="context-tag-remove"
                data-testid="remove-master-context-btn"
                aria-label="移除跟进上下文"
                onClick={() => onClearMasterContextTag?.()}
              >
                ×
              </button>
            </div>
          )}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            data-testid="composer-prompt-input"
            rows={2}
            placeholder={
              directChatTarget
                ? `向 ${directChatTarget.projectName} › ${directChatTarget.title} 发送直聊消息（返回主控时再同步一次摘要）`
                : mode === 'chat'
                  ? '跟 SuperAgent 聊近况或派任务（贴图/拖拽，Ctrl+Enter 发送）'
                  : '写下工单目标与验收要求（贴图/拖拽，Ctrl+Enter 建单）'
            }
            value={promptText}
            onChange={(e) => updatePromptText(e.target.value)}
            onPaste={(e) => {
              const files = extractFilesFromClipboard(e.clipboardData);
              if (files.length > 0) {
                e.preventDefault();
                void addAttachmentFiles(files);
              }
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handlePrimarySubmit();
              }
            }}
          />

          {routePreview && routePreview.confidence !== 'none' && routePreview.candidates.length > 0 && (
            <div className="card-actions" style={{ marginTop: 4 }} data-testid="route-preview-bar">
              <span className="card-meta">
                路由识别[
                {routePreview.confidence === 'high'
                  ? '高置信'
                  : routePreview.confidence === 'ambiguous'
                    ? '疑似歧义'
                    : '候选'}
                ] · 仅预览未派发（点芯片改选目标）：
              </span>
              {routePreview.candidates.map((cand) => (
                <button
                  key={cand.projectId}
                  type="button"
                  className="chat-link-chip"
                  data-testid={`route-chip-${cand.projectId}`}
                  title={cand.reasons.join('；')}
                  onClick={() => onSelectedProjectIdChange(cand.projectId)}
                >
                  {cand.projectName} ({cand.score}分)
                </button>
              ))}
              {routePreview.ambiguityReason && (
                <span className="card-meta" style={{ color: 'var(--c-amber)' }}>
                  {routePreview.ambiguityReason}
                </span>
              )}
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="sr-only-input"
            data-testid="composer-file-input"
            aria-label="选择图片或附件"
            onChange={(e) => {
              if (e.target.files?.length) {
                void addAttachmentFiles(e.target.files);
              }
              e.target.value = '';
            }}
          />

          {attachments.length > 0 && (
            <div className="attachment-strip" data-testid="composer-attachments">
              {attachments.map((att) => (
                <div key={att.id} className="attachment-chip">
                  {att.isImage && att.previewUrl ? (
                    <img src={att.previewUrl} alt={att.name} className="attachment-thumb" />
                  ) : (
                    <span aria-hidden="true">📄</span>
                  )}
                  <span className="attachment-name" title={att.name}>
                    {att.name}
                  </span>
                  {typeof att.sizeBytes === 'number' && (
                    <small className="card-meta">{formatAttachmentSize(att.sizeBytes)}</small>
                  )}
                  <button
                    type="button"
                    className="attachment-remove"
                    aria-label={`移除 ${att.name}`}
                    onClick={() => removeAttachment(att.id)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="card-actions">
            <button
              type="button"
              className="btn"
              data-testid="composer-attach-btn"
              disabled={submitting || attachments.length >= 5}
              onClick={() => fileInputRef.current?.click()}
            >
                <Glyph name="clip" /> {embedded ? '附件' : '图片/附件'}
              {attachments.length > 0 ? ` (${attachments.length}/5)` : ''}
            </button>
            {embedded && !directChatTarget && (
              <button
                type="button"
                className="btn"
                data-testid="composer-advanced-toggle"
                aria-expanded={isAdvancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
              >
                  {isAdvancedOpen ? '收起手动派单' : '手动派单'}
              </button>
            )}
            <button
              type="button"
              className="btn btn-accent"
              data-testid="composer-submit-btn"
              disabled={submitting || (!promptText.trim() && attachments.length === 0)}
              onClick={() => void handlePrimarySubmit()}
            >
                {embedded && <Glyph name="send" />}
                <span>{submitting
                ? directChatTarget || mode === 'chat'
                  ? '发送中...'
                  : '下达中...'
                : directChatTarget
                  ? '发给该 Worker ↑'
                  : mode === 'chat'
                    ? '发送给 SuperAgent ↑'
                      : '建单并下达 ↓'}</span>
            </button>

            {capabilities.canMessage && !directChatTarget && (
              <button
                type="button"
                className="btn btn-primary"
                data-testid="composer-send-chat-btn"
                disabled={submitting || (!promptText.trim() && attachments.length === 0)}
                onClick={() => void handleSendToChatClick()}
              >
                发到当前对话
              </button>
            )}
          </div>

          {errorMsg && (
            <div className="risk-box" role="alert">
              操作失败：{errorMsg}
            </div>
          )}

          {(lastDispatchResult || lastChatResult || chatSent) && (
            <div
              className={`composer-feedback${showWarnBanner ? ' is-warn' : ''}`}
              data-testid="composer-feedback"
            >
              {chatSent && <div>✓ 已将消息发送给当前 SuperAgent 对话</div>}

              {lastChatResult?.mode === 'created_conversation' && (
                <div>
                  ✓ 已新建 SuperAgent 对话 ({lastChatResult.conversationId})
                  并发送消息
                  {lastChatResult.attachmentCount
                    ? `（附带 ${lastChatResult.attachmentCount} 个图片/附件）`
                    : ''}
                  （未强行建单，由它自行判断后续动作）
                </div>
              )}

              {lastChatResult?.mode === 'sent_existing' && (
                <div>
                  ✓ 已发送至会话 ({lastChatResult.conversationId})
                  {lastChatResult.attachmentCount
                    ? `（附带 ${lastChatResult.attachmentCount} 个图片/附件）`
                    : ''}
                  ，等待 SuperAgent 回复
                </div>
              )}

              {chatDeliveryFailed && (
                <div>
                  ⚠ 消息未送达：
                  {lastChatResult?.error || '未找到活跃 Language Server'}
                </div>
              )}

              {lastDispatchResult?.mode === 'queued' && (
                <div>已排队 · {lastDispatchResult.ticket.title}。前一张写入工单结束后自动派发。</div>
              )}
              {lastDispatchResult?.mode === 'direct_rpc' && !boundDeliveryFailed && !lastTargetedExisting && (
                <div>
                  ✓ 已自动创建会话 ({lastDispatchResult.conversationId}) 并下发任务
                  {lastDispatchResult.attachmentCount
                    ? `（附带 ${lastDispatchResult.attachmentCount} 个图片/附件）`
                    : ''}{' '}
                  · 工单 {lastDispatchResult.ticket.id}
                </div>
              )}

              {((lastDispatchResult?.mode === 'direct_rpc' && !boundDeliveryFailed && lastTargetedExisting) ||
                (lastDispatchResult?.mode === 'bound' &&
                  lastDispatchResult.deliveredToConversation === true)) && (
                <div>
                  ✓ 已将任务下发至会话 ({lastDispatchResult.conversationId})
                  {lastDispatchResult.attachmentCount
                    ? `（附带 ${lastDispatchResult.attachmentCount} 个图片/附件）`
                    : ''}{' '}
                  · 工单 {lastDispatchResult.ticket.id}
                </div>
              )}

              {boundDeliveryFailed && lastDispatchResult && (
                <div>
                  ⚠ 工单 {lastDispatchResult.ticket.id} 已绑定会话{' '}
                  {lastDispatchResult.conversationId}，但消息推送未送达：
                  {lastDispatchResult.deliveryError || '未找到活跃 Language Server'}
                </div>
              )}

              {lastDispatchResult?.mode === 'shell_fallback' && (
                <>
                  <div>
                    ✓ 工单 {lastDispatchResult.ticket.id} 已入队（
                    {lastDispatchResult.fallbackReason || '队列入账模式'}）
                  </div>
                  <div className="card-actions" style={{ marginTop: 6 }}>
                    <button
                      type="button"
                      className="btn"
                      onClick={() =>
                        void handleCopy(
                          '/superagent 接管指令',
                          buildTakeoverPrompt(lastDispatchResult),
                        )
                      }
                    >
                      复制 /superagent 接管指令
                    </button>
                    {lastDispatchResult.pwshSnippet && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() =>
                          void handleCopy('PowerShell 脚本', lastDispatchResult.pwshSnippet!)
                        }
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
