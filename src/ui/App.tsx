import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AuditVerdict,
  ConversationThreadPayload,
  DeckLiveState,
  MessageAttachmentInput,
  ModelOption,
  ProjectDeckCard,
  TicketControlAction,
  TicketDetailPayload,
} from '../core/types.js';
import {
  createMcpAppBridge,
  type BridgeCallbacks,
  type DeckBridge,
  type DeckSurface,
  type HostCapabilitiesSummary,
  type UiDispatchTicketInput,
  type UiDispatchTicketResult,
  type UiMemoryControlInput,
  type UiMemoryControlResult,
  type UiSendChatInput,
  type UiSendChatResult,
  type UiSettingsControlInput,
  type UiSettingsControlResult,
} from './bridge';
import { AuditorColumn } from './components/AuditorColumn';
import { DetailDrawer } from './components/DetailDrawer';
import { extractProjectWorkers, ProjectCard } from './components/ProjectCard';
import { MemoryConsentBanner, SettingsModal } from './components/SettingsPanel';
import { SuperAgentChatPane } from './components/SuperAgentChatPane';
import { TaskComposer, type ComposerMode } from './components/TaskComposer';
import { TreeConnectors, type TreeEdge } from './components/TreeConnectors';
import { formatLocalClockTime } from './time';

export type FilterKey = 'all' | 'needs_action' | 'blocked' | 'audit' | 'working';

export interface AppProps {
  readonly bridgeFactory?: (callbacks: BridgeCallbacks) => DeckBridge;
  readonly initialState?: DeckLiveState;
  readonly initialSurface?: DeckSurface;
  readonly initialCapabilities?: HostCapabilitiesSummary;
  readonly pollIntervalMs?: number;
}

const DEFAULT_CAPABILITIES: HostCapabilitiesSummary = {
  canCallTools: true,
  canMessage: false,
  canUpdateContext: false,
};

const BRANCH_COLORS = ['var(--c-blue)', 'var(--c-purple)', 'var(--c-teal)'] as const;

function isDeckLiveState(
  raw: Record<string, unknown> | undefined,
): raw is Record<string, unknown> & DeckLiveState {
  return Boolean(raw && Array.isArray(raw.projects) && raw.kpis && typeof raw.kpis === 'object');
}

// 将底层目录模型 ID（如 MODEL_PLACEHOLDER_M532）解析为可读显示名称（如 Gemini 4 Neon (High)）
function formatModelBadge(
  modelId: string | undefined,
  availableModels: readonly ModelOption[] | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const hit = availableModels?.find((m) => m.id === modelId);
  if (hit && hit.tier === 'catalog') return hit.label;
  return modelId;
}

const AUDIT_VERDICT_LABELS: Readonly<Record<AuditVerdict, string>> = {
  pass_offline: '离线验证通过',
  pass_with_pending: '真机待验',
  info_only: '方案/调研产出',
  incomplete: '证据不足',
  contradiction: '证据矛盾',
  failed: '验证失败',
};

interface FeedItem {
  readonly id: string;
  readonly time: string;
  readonly projectName: string;
  readonly color: string;
  readonly text: string;
}

export const App: React.FC<AppProps> = ({
  bridgeFactory = createMcpAppBridge,
  initialState,
  initialSurface = 'global',
  initialCapabilities = DEFAULT_CAPABILITIES,
  pollIntervalMs = 2000,
}) => {
  const [liveState, setLiveState] = useState<DeckLiveState | null>(initialState ?? null);
  const [surface, setSurface] = useState<DeckSurface>(initialState?.viewHint ?? initialSurface);
  const [capabilities, setCapabilities] = useState<HostCapabilitiesSummary>(initialCapabilities);
  const [filter, setFilter] = useState<FilterKey>('all');
  const [auxTab, setAuxTab] = useState<'workers' | 'auditor'>('workers');
  const [showIdle, setShowIdle] = useState(false);
  const [idleSearch, setIdleSearch] = useState('');
  const [refreshSec, setRefreshSec] = useState<number>(() =>
    pollIntervalMs > 0 ? Math.max(2, Math.round(pollIntervalMs / 1000)) : 5,
  );
  const [isPaused, setIsPaused] = useState(false);
  const [pulseNonce, setPulseNonce] = useState(0);
  const [isHidden, setIsHidden] = useState(() =>
    typeof document !== 'undefined' ? Boolean(document.hidden) : false,
  );
  const [selectedCardKey, setSelectedCardKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<TicketDetailPayload | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(true);
  const [composerMode, setComposerMode] = useState<ComposerMode>('chat');
  const [composerTargetId, setComposerTargetId] = useState('__superagent__');
  const [syncingMemory, setSyncingMemory] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeThread, setActiveThread] = useState<ConversationThreadPayload | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [composerAdvancedOpen, setComposerAdvancedOpen] = useState(false);
  const [chatProjectFilter, setChatProjectFilter] = useState<string | null>(null);
  const [handoffFromConvId, setHandoffFromConvId] = useState<string | null>(null);

  const bridgeRef = useRef<DeckBridge | null>(null);
  const surfaceRef = useRef<DeckSurface>(surface);
  surfaceRef.current = surface;
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const userClearedThreadRef = useRef(false);
  const activeThreadReqRef = useRef(0);
  const liveStateSeqRef = useRef(0);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  const loadConversationThread = useCallback(async (conversationId: string, silent = false) => {
    const bridge = bridgeRef.current;
    if (!bridge || !conversationId) return;
    const reqId = (activeThreadReqRef.current += 1);
    if (!silent) setThreadLoading(true);
    try {
      const payload = await bridge.getConversationThread({ conversationId, maxMessages: 40 });
      if (activeThreadReqRef.current === reqId && activeThreadIdRef.current === conversationId) {
        setActiveThread(payload);
      }
    } catch {
      // 上下文查询异常时保留既有展示，待下次同步重试
    } finally {
      if (!silent && activeThreadReqRef.current === reqId) {
        setThreadLoading(false);
      }
    }
  }, []);

  const refreshLiveState = useCallback(
    async (hint?: DeckSurface) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const reqSeq = (liveStateSeqRef.current += 1);
      try {
        const next = await bridge.getLiveState(hint ?? surfaceRef.current);
        if (liveStateSeqRef.current !== reqSeq) return;
        setLiveState(next);
        setPulseNonce((n) => n + 1);
        setErrorMsg(null);
        if (surfaceRef.current === 'global' && activeThreadIdRef.current) {
          void loadConversationThread(activeThreadIdRef.current, true);
        }
      } catch (err) {
        if (liveStateSeqRef.current === reqSeq) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      }
    },
    [loadConversationThread],
  );

  useEffect(() => {
    let active = true;
    const bridge = bridgeFactory({
      onToolInput: (args) => {
        if (!active || !args) return;
        if (
          args.filter === 'all' ||
          args.filter === 'attention' ||
          args.filter === 'blocked' ||
          args.filter === 'working'
        ) {
          setFilter(args.filter === 'attention' ? 'needs_action' : args.filter);
        }
        if (args.viewHint === 'global' || args.viewHint === 'aux_pane') {
          setSurface(args.viewHint);
        }
      },
      onToolResult: (sc, toolName) => {
        if (!active || !sc) return;
        if (isDeckLiveState(sc)) {
          liveStateSeqRef.current += 1;
          setLiveState(sc);
          setPulseNonce((n) => n + 1);
          const nextSurface =
            sc.viewHint ?? (toolName === 'deck_overview' ? 'inline' : surfaceRef.current);
          setSurface(nextSurface);
        }
        const initFilter = sc.initialFilter;
        if (
          initFilter === 'all' ||
          initFilter === 'attention' ||
          initFilter === 'blocked' ||
          initFilter === 'working'
        ) {
          setFilter(initFilter === 'attention' ? 'needs_action' : initFilter);
        }
      },
      onToolCancelled: (reason) => {
        if (active && reason) setNoticeMsg(`工具调用已取消: ${reason}`);
      },
    });
    bridgeRef.current = bridge;

    void bridge
      .connect()
      .then(async ({ capabilities: caps, surfaceHint }) => {
        if (!active) return;
        setCapabilities(caps);
        setSurface((prev) =>
          initialState?.viewHint ? initialState.viewHint : prev === 'inline' ? prev : surfaceHint,
        );
        if (caps.canCallTools && surfaceHint !== 'inline' && !initialState) {
          await refreshLiveState(surfaceHint);
        }
      })
      .catch((err) => {
        if (active) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      });

    return () => {
      active = false;
      bridge.disconnect();
      bridgeRef.current = null;
    };
  }, [bridgeFactory, initialState, refreshLiveState]);

  useEffect(() => {
    const onVisibilityChange = () => {
      const hiddenNow = Boolean(document.hidden);
      setIsHidden(hiddenNow);
      if (!hiddenNow && !isPaused && surfaceRef.current !== 'inline' && capabilities.canCallTools) {
        void refreshLiveState();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [capabilities.canCallTools, isPaused, refreshLiveState]);

  useEffect(() => {
    if (
      isHidden ||
      isPaused ||
      surface === 'inline' ||
      !capabilities.canCallTools ||
      pollIntervalMs <= 0
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void refreshLiveState();
    }, refreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [isHidden, isPaused, surface, capabilities.canCallTools, pollIntervalMs, refreshSec, refreshLiveState]);

  useEffect(() => {
    if (surface !== 'global' || activeThreadId !== null || userClearedThreadRef.current) return;
    const pinnedMaster = liveState?.settings?.masterConversationId?.trim();
    if (pinnedMaster) {
      setActiveThreadId(pinnedMaster);
      return;
    }
    const threads = liveState?.superAgentThreads ?? [];
    if (threads.length === 0) return;
    const preferred = threads.find((t) => t.role === 'superagent') ?? threads[0]!;
    setActiveThreadId(preferred.conversationId);
  }, [activeThreadId, liveState?.settings?.masterConversationId, liveState?.superAgentThreads, surface]);

  useEffect(() => {
    if (surface !== 'global' || !activeThreadId || !capabilities.canCallTools) return;
    void loadConversationThread(activeThreadId, false);
  }, [activeThreadId, capabilities.canCallTools, loadConversationThread, surface]);

  const handleSelectCard = useCallback(async (card: ProjectDeckCard, overrideConvId?: string) => {
    const bridge = bridgeRef.current;
    const convId =
      overrideConvId?.trim() ||
      card.activeConversations[0]?.conversationId ||
      card.recentConversations[0]?.conversationId;
    setSelectedCardKey(card.project.id);
    if (!bridge) return;
    setDetailLoading(true);
    try {
      const data = await bridge.getTicketDetail({
        ticketId: card.activeTicket?.id,
        conversationId: convId,
        projectId: card.project.id,
      });
      setDetail(data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDetailLoading(false);
    }
  }, []);

  const handleControl = useCallback(
    async (
      action: TicketControlAction,
      card: ProjectDeckCard | null,
      note?: string,
      overrideIds?: { readonly ticketId?: string; readonly attentionId?: string; readonly conversationId?: string },
    ) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const convId =
        overrideIds?.conversationId ??
        (action === 'ack'
          ? card?.turnDigest?.conversationId ??
            card?.latestAudit?.conversationId ??
            detail?.turnDigest?.conversationId
          : undefined) ??
        card?.activeConversations[0]?.conversationId ??
        card?.recentConversations[0]?.conversationId ??
        card?.turnDigest?.conversationId ??
        detail?.turnDigest?.conversationId ??
        detail?.conversations[0]?.conversationId;
      const ticketId = overrideIds?.ticketId ?? card?.activeTicket?.id ?? detail?.ticket?.id;
      const attentionId = overrideIds?.attentionId ?? card?.pendingAttention?.id;
      try {
        await bridge.controlTicket({
          action,
          ticketId,
          conversationId: convId,
          attentionId,
          note,
        });
        if (action === 'delete') {
          setDetail(null);
          setSelectedCardKey(null);
        } else if (selectedCardKey && (card || detail)) {
          const targetProjectId = card?.project.id ?? detail?.project?.id;
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId,
            conversationId: convId,
            projectId: targetProjectId,
          });
          setDetail(refreshedDetail);
        }
        await refreshLiveState();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [detail, refreshLiveState, selectedCardKey],
  );

  const handleSendMessage = useCallback(async (text: string): Promise<boolean> => {
    const bridge = bridgeRef.current;
    if (!bridge) return false;
    const ok = await bridge.sendMessageToAgent(text);
    setNoticeMsg(ok ? '已将指令发送至 SuperAgent 对话' : '发送对话失败或宿主拒绝');
    return ok;
  }, []);

  const handleSendSuperAgentChat = useCallback(
    async (params: UiSendChatInput): Promise<UiSendChatResult> => {
      const bridge = bridgeRef.current;
      if (!bridge) throw new Error('看板桥接尚未初始化');
      const result = await bridge.sendSuperAgentMessage(params);
      await refreshLiveState();
      return result;
    },
    [refreshLiveState],
  );

  const handleMemoryControl = useCallback(
    async (params: UiMemoryControlInput): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      if (params.action === 'sync') setSyncingMemory(true);
      setErrorMsg(null);
      try {
        const res: UiMemoryControlResult = await bridge.controlMemory(params);
        if (res.stats) {
          setLiveState((prev) => (prev ? { ...prev, memoryStats: res.stats } : prev));
        }
        if (detail && (detail.project || detail.ticket)) {
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId: detail.ticket?.id,
            projectId: detail.project?.id ?? detail.ticket?.projectId,
          });
          setDetail(refreshedDetail);
        }
        await refreshLiveState();
        if (params.action === 'sync') {
          const reportText = res.report
            ? `扫描 ${res.report.projectsScanned} 个项目（更新 ${res.report.briefsUpdated + res.report.codexRolloutsSaved} 条），`
            : '';
          const countText = res.stats
            ? `共 ${res.stats.totalActiveMemories} 条记忆 · ${res.stats.indexedSessionsCount} 个会话`
            : '已完成同步';
          const pathText = liveState?.settings?.activeDbPath
            ? ` · 存储于 ${liveState.settings.activeDbPath}`
            : '';
          setNoticeMsg(`✓ 全机记忆与会话索引同步完成：${reportText}${countText}${pathText}`);
        } else if (params.action === 'archive') {
          setNoticeMsg('✓ 已将过时记忆标为作废');
        } else {
          setNoticeMsg('✓ 已记录项目长期记忆');
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (params.action === 'sync') setSyncingMemory(false);
      }
    },
    [detail, liveState?.settings?.activeDbPath, refreshLiveState],
  );

  const handleSettingsControl = useCallback(
    async (params: UiSettingsControlInput): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setSettingsBusy(true);
      setErrorMsg(null);
      try {
        const res: UiSettingsControlResult = await bridge.controlSettings(params);
        // 保存成功后立即作废早先仍在途的旧轮询响应，防止陈旧 settings 覆盖新保存值
        liveStateSeqRef.current += 1;
        setLiveState((prev) =>
          prev
            ? {
                ...prev,
                settings: res.settings,
                memoryStats: res.stats ?? prev.memoryStats,
                availableModels: res.availableModels ?? prev.availableModels,
              }
            : prev,
        );
        if (detail && (detail.project || detail.ticket)) {
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId: detail.ticket?.id,
            projectId: detail.project?.id ?? detail.ticket?.projectId,
          });
          setDetail(refreshedDetail);
        }
        await refreshLiveState();
        if (params.action === 'grant_memory_consent') {
          const scannedText = res.syncReport
            ? `扫描 ${res.syncReport.projectsScanned} 个项目（新增/更新 ${res.syncReport.briefsUpdated + res.syncReport.codexRolloutsSaved} 条），`
            : '';
          const countText = res.stats
            ? `共 ${res.stats.totalActiveMemories} 条有效记忆 · ${res.stats.indexedSessionsCount} 个会话`
            : '已完成扫描';
          const locText = res.migratedDb
            ? `已迁移并存储于 ${res.settings.activeDbPath}`
            : `存储于 ${res.settings.activeDbPath}`;
          setNoticeMsg(`✓ Memory 已完成建立：${scannedText}${countText} · ${locText}`);
          setSettingsOpen(false);
        } else if (params.action === 'decline_memory_consent') {
          setNoticeMsg('已暂缓自动全机记忆扫描；需要时可在「⚙ 模型与记忆」中随时开启');
        } else {
          if (res.settings.masterConversationId) {
            userClearedThreadRef.current = false;
            setActiveThreadId(res.settings.masterConversationId);
          }
          const auditorBadge =
            formatModelBadge(
              res.settings.models.auditor,
              res.availableModels ?? liveState?.availableModels,
            ) ?? res.settings.models.auditor;
          setNoticeMsg(
            res.migratedDb
              ? `✓ 已迁移记忆库并保存设置：${res.settings.activeDbPath}`
              : `✓ 已保存配置（审核模型：${auditorBadge}${
                  res.settings.masterConversationId
                    ? ` · 主控 ${res.settings.masterConversationId.slice(0, 8)}`
                    : ''
                }）`,
          );
          setSettingsOpen(false);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSettingsBusy(false);
      }
    },
    [detail, refreshLiveState],
  );

  const handleFlushBridge = useCallback(async (): Promise<void> => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    setSettingsBusy(true);
    setErrorMsg(null);
    try {
      const res = await bridge.controlBridge({ action: 'flush' });
      await refreshLiveState();
      setNoticeMsg(`✓ 已执行队列补发（剩余待补发 ${res.bridgeStatus.pendingCount} 条）`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSettingsBusy(false);
    }
  }, [refreshLiveState]);

  const handlePreviewRoute = useCallback(async (query: string, projectId?: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return null;
    try {
      const res = await bridge.previewRoute({ query, projectId, limit: 3 });
      return res.route;
    } catch {
      return null;
    }
  }, []);

  const handleQuickReply = useCallback(
    async (
      conversationId: string,
      text: string,
      projectId: string,
      attachments?: readonly MessageAttachmentInput[],
    ): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const res = await bridge.sendSuperAgentMessage({
        conversationId,
        projectId,
        message: text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      });
      if (!res.delivered) {
        throw new Error(res.error || '发送回复失败，请检查 Antigravity LS 连接');
      }
      if (detail && (detail.project || detail.ticket)) {
        const refreshedDetail = await bridge.getTicketDetail({
          ticketId: detail.ticket?.id,
          conversationId,
          projectId,
        });
        setDetail(refreshedDetail);
      }
      await refreshLiveState();
      const attText = res.attachmentCount ? `（附带 ${res.attachmentCount} 个图片/附件）` : '';
      setNoticeMsg(`✓ 已直接回复会话 (${conversationId.slice(0, 8)})${attText}`);
    },
    [detail, refreshLiveState],
  );

  const handleDeepAudit = useCallback(
    async (card: ProjectDeckCard): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const convId =
        card.activeConversations[0]?.conversationId ?? card.recentConversations[0]?.conversationId;
      const auditorModel = liveState?.settings?.models.auditor ?? 'pro';
      try {
        const res = await bridge.sendSuperAgentMessage({
          role: 'auditor',
          projectId: card.project.id,
          ...(convId ? { targetConversationId: convId } : {}),
          model: auditorModel,
          message: `请作为独立只读审核员对项目「${card.project.name}」${
            card.activeTicket ? `工单 ${card.activeTicket.id}` : convId ? `对话 ${convId}` : ''
          } 调 ticket_audit_evidence 核对轨迹证据与需求一致性，并传 verdict、recommendation（approve/revise/needs_human）、requirementSummary、notes 与 notifyMaster: true 提交二审裁决并回传主控。`,
        });
        await refreshLiveState();
        if (res.delivered && res.conversationId) {
          userClearedThreadRef.current = false;
          setActiveThreadId(res.conversationId);
        }
        setNoticeMsg(
          res.delivered
            ? `已按模型 ${auditorModel} 拉起独立审核会话 (${res.conversationId?.slice(0, 8) ?? ''})`
            : `拉起审核失败：${res.error ?? 'LS 未连接'}`,
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [liveState?.settings?.models.auditor, refreshLiveState],
  );

  const handleSuperAgentTriage = useCallback(
    async (card: ProjectDeckCard): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const convId =
        card.activeConversations[0]?.conversationId ??
        card.recentConversations[0]?.conversationId ??
        card.turnDigest?.conversationId;
      const superModel = liveState?.settings?.models.superagent ?? 'pro';
      const targetMainConvId =
        activeThreadIdRef.current ?? liveState?.settings?.masterConversationId ?? undefined;
      try {
        const res = await bridge.sendSuperAgentMessage({
          role: 'superagent',
          ...(targetMainConvId ? { conversationId: targetMainConvId } : {}),
          projectId: card.project.id,
          model: superModel,
          message: `请研判项目「${card.project.name}」${
            card.activeTicket ? `工单 ${card.activeTicket.id}` : convId ? `对话 ${convId}` : ''
          }：调 project_inspect / ticket_audit_evidence 核对进展，过滤已修报错，仅提炼待确认结论。`,
        });
        await refreshLiveState();
        if (res.delivered && res.conversationId) {
          userClearedThreadRef.current = false;
          setActiveThreadId(res.conversationId);
          void loadConversationThread(res.conversationId, false);
        }
        setNoticeMsg(
          res.delivered
            ? `✓ 已在 SuperAgent 主对话 (${res.conversationId?.slice(0, 8) ?? ''}) 发起研判`
            : `拉起 SuperAgent 研判失败：${res.error ?? 'LS 未连接'}`,
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [
      liveState?.settings?.masterConversationId,
      liveState?.settings?.models.superagent,
      loadConversationThread,
      refreshLiveState,
    ],
  );

  const handleDispatch = useCallback(
    async (params: UiDispatchTicketInput): Promise<UiDispatchTicketResult> => {
      const bridge = bridgeRef.current;
      if (!bridge) throw new Error('看板桥接尚未初始化');
      const result = await bridge.dispatchTicket(params);
      await refreshLiveState();
      return result;
    },
    [refreshLiveState],
  );

  const handleOpenComposer = useCallback((mode?: ComposerMode, projectId?: string) => {
    if (mode) setComposerMode(mode);
    if (projectId) setComposerTargetId(projectId);
    if (mode === 'dispatch') setComposerAdvancedOpen(true);
    setComposerOpen(true);
    window.setTimeout(() => {
      composerInputRef.current?.focus();
    }, 0);
  }, []);

  const handleQuickAssign = useCallback(
    (projectId: string) => {
      handleOpenComposer('dispatch', projectId);
    },
    [handleOpenComposer],
  );

  const handleAttachContext = useCallback(async (label: string, text: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const ok = await bridge.attachContextToAgent(label, text);
    setNoticeMsg(ok ? `已附加上下文胶囊：${label}` : '附加上下文失败');
  }, []);

  const handleOpenWorkspace = useCallback(async (localPath: string) => {
    const bridge = bridgeRef.current;
    if (!bridge) return;
    const ok = await bridge.openWorkspaceFolder(localPath);
    if (!ok) setNoticeMsg(`无法在侧栏打开路径: ${localPath}`);
  }, []);

  const { activeCards, idleCards, filteredIdleCards } = useMemo(() => {
    const all = liveState?.projects ?? [];
    const active: ProjectDeckCard[] = [];
    const idle: ProjectDeckCard[] = [];

    for (const card of all) {
      if (filter === 'needs_action') {
        if (card.attentionAssessment.highlighted) active.push(card);
      } else if (filter === 'blocked') {
        if (card.status === 'blocked' || card.status === 'stalled' || card.heartbeatOverdue) {
          active.push(card);
        }
      } else if (filter === 'audit') {
        if (card.summaryPacket.ready && card.status !== 'idle') active.push(card);
      } else if (filter === 'working') {
        if (card.status === 'working') active.push(card);
      } else if (card.status === 'idle' && !card.attentionAssessment.highlighted) {
        idle.push(card);
      } else {
        active.push(card);
      }
    }

    const q = idleSearch.trim().toLowerCase();
    const filteredIdle = q
      ? idle.filter((c) => c.project.name.toLowerCase().includes(q))
      : idle;

    return { activeCards: active, idleCards: idle, filteredIdleCards: filteredIdle };
  }, [liveState, filter, idleSearch]);

  const handleToggleThreadFilter = useCallback((projectId: string) => {
    setChatProjectFilter((prev) => (prev === projectId ? null : projectId));
  }, []);

  const handleStartNewChapter = useCallback((fromConvId: string | null) => {
    setHandoffFromConvId(fromConvId);
    userClearedThreadRef.current = true;
    setActiveThreadId(null);
    setActiveThread(null);
    setChatProjectFilter(null);
    setComposerMode('chat');
    setComposerTargetId('__superagent__');
    window.setTimeout(() => composerInputRef.current?.focus(), 0);
  }, []);

  const handleFocusLinkedProject = useCallback(
    (projectId: string) => {
      if (!projectId) return;
      setFilter('all');
      if (idleCards.some((c) => c.project.id === projectId)) {
        setShowIdle(true);
      }
      setSelectedCardKey(projectId);
      window.setTimeout(() => {
        const el = treeRef.current?.querySelector(`[data-node-id="proj-${projectId}"]`);
        el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      }, 30);
    },
    [idleCards],
  );

  const { linkedProjectIdSet, linkedThreadTitle } = useMemo(() => {
    const ids = new Set<string>();
    const summary = activeThreadId
      ? liveState?.superAgentThreads?.find((t) => t.conversationId === activeThreadId)
      : undefined;
    if (summary) {
      for (const pid of summary.linkedProjectIds) ids.add(pid);
    }
    if (activeThread && activeThread.conversationId === activeThreadId) {
      for (const pid of activeThread.linkedProjectIds) ids.add(pid);
    }
    return {
      linkedProjectIdSet: ids,
      linkedThreadTitle:
        activeThread && activeThread.conversationId === activeThreadId
          ? activeThread.title
          : summary?.title,
    };
  }, [activeThread, activeThreadId, liveState?.superAgentThreads]);

  const selectedDetailCard = useMemo(() => {
    if (!detail || !liveState) return null;
    const pid = detail.project?.id ?? detail.ticket?.projectId;
    return pid ? (liveState.projects.find((p) => p.project.id === pid) ?? null) : null;
  }, [detail, liveState]);

  const kpis = liveState?.kpis;
  const brief = liveState?.superAgentBrief;
  const rootClass = `deck-root surface-${surface}${isHidden || isPaused ? ' deck-paused' : ''}`;

  const primaryAttention = liveState?.attentionQueue[0] ?? null;
  const attentionCard = useMemo(() => {
    if (!primaryAttention || !liveState) return null;
    return (
      liveState.projects.find(
        (p) =>
          p.pendingAttention?.id === primaryAttention.id ||
          p.activeTicket?.id === primaryAttention.ticketId,
      ) ?? null
    );
  }, [liveState, primaryAttention]);

  const leftDecisionCards = useMemo(() => {
    if (!liveState) return [];
    return liveState.projects.filter((card) => {
      if (!card.attentionAssessment.highlighted) return false;
      if (
        primaryAttention &&
        (card.pendingAttention?.id === primaryAttention.id ||
          card.activeTicket?.id === primaryAttention.ticketId)
      ) {
        return false;
      }
      return true;
    });
  }, [liveState, primaryAttention]);

  const treeEdges = useMemo<TreeEdge[]>(() => {
    const edges: TreeEdge[] = [];
    const auditInboxCount = brief?.auditInboxCount ?? 0;
    const hasAudited = Boolean(liveState?.projects.some((p) => Boolean(p.latestAudit)));

    edges.push({
      fromId: 'audit-queue',
      toId: 'audit-head',
      color: 'var(--c-audit)',
      active: auditInboxCount > 0,
    });
    edges.push({
      fromId: 'audit-head',
      toId: 'hub',
      color: 'var(--c-audit)',
      active: auditInboxCount > 0 || hasAudited,
    });

    activeCards.forEach((card, idx) => {
      const color = BRANCH_COLORS[idx % BRANCH_COLORS.length]!;
      const isAlert =
        card.status === 'attention' ||
        card.status === 'blocked' ||
        card.status === 'stalled' ||
        card.heartbeatOverdue;
      const isFlow = card.status === 'working' || card.summaryPacket.ready;
      const projId = `proj-${card.project.id}`;

      edges.push({
        fromId: projId,
        toId: 'hub',
        color: isAlert ? (card.status === 'attention' ? 'var(--c-amber)' : 'var(--c-red)') : color,
        active: isFlow,
        alert: isAlert,
      });

      const workers = extractProjectWorkers(card);
      workers.forEach((worker, idx) => {
        const wk = `worker-${card.project.id}-${idx}`;
        const workerAlert =
          worker.workerStatus === 'attention' ||
          worker.workerStatus === 'blocked' ||
          worker.workerStatus === 'stalled' ||
          (idx === 0 && card.heartbeatOverdue);
        edges.push({
          fromId: wk,
          toId: projId,
          color: workerAlert
            ? worker.workerStatus === 'attention'
              ? 'var(--c-amber)'
              : 'var(--c-red)'
            : color,
          active: worker.workerStatus === 'working',
          alert: workerAlert,
        });
      });
    });

    return edges;
  }, [activeCards, brief, liveState]);

  const feedItems = useMemo<FeedItem[]>(() => {
    if (!liveState) return [];
    const projNameById = new Map<string, string>();
    const colorById = new Map<string, string>();
    liveState.projects.forEach((p, idx) => {
      projNameById.set(p.project.id, p.project.name);
      colorById.set(p.project.id, BRANCH_COLORS[idx % BRANCH_COLORS.length]!);
    });

    const items: Array<FeedItem & { readonly sortMs: number }> = [];
    const seenReportIds = new Set<string>();
    const seenAuditIds = new Set<string>();

    // 具体项目优先于虚拟「未归属项目」，避免同一对话的汇报在底部上报栏重复出现两次
    const orderedProjects = [...liveState.projects].sort(
      (a, b) => Number(a.project.isOutsideProject) - Number(b.project.isOutsideProject),
    );

    for (const card of orderedProjects) {
      if (card.latestReport && !seenReportIds.has(card.latestReport.id)) {
        seenReportIds.add(card.latestReport.id);
        items.push({
          id: `rpt_${card.latestReport.id}`,
          time: formatLocalClockTime(card.latestReport.createdAt),
          sortMs: Date.parse(card.latestReport.createdAt) || 0,
          projectName: card.project.name,
          color: colorById.get(card.project.id) ?? 'var(--c-blue)',
          text: `${card.latestReport.kind} · ${card.latestReport.summary}`,
        });
      }
      if (card.latestAudit && !seenAuditIds.has(card.latestAudit.id)) {
        seenAuditIds.add(card.latestAudit.id);
        const verdictLabel =
          AUDIT_VERDICT_LABELS[card.latestAudit.verdict] ?? card.latestAudit.verdict;
        items.push({
          id: `aud_${card.latestAudit.id}`,
          time: formatLocalClockTime(card.latestAudit.auditedAt),
          sortMs: Date.parse(card.latestAudit.auditedAt) || 0,
          projectName: card.project.name,
          color: 'var(--c-audit)',
          text: `◇ 审核裁决 [${verdictLabel}] · ${card.latestAudit.notes}`,
        });
      }
    }

    for (const ev of liveState.recentEvents) {
      if (
        ev.eventType === 'report' &&
        typeof ev.payload.reportId === 'string' &&
        seenReportIds.has(ev.payload.reportId)
      ) {
        continue;
      }
      if (
        ev.eventType === 'audit' &&
        typeof ev.payload.auditId === 'string' &&
        seenAuditIds.has(ev.payload.auditId)
      ) {
        continue;
      }

      const pName = (ev.projectId && projNameById.get(ev.projectId)) || '控制面';
      const sortMs = Date.parse(ev.createdAt) || 0;
      if (ev.eventType === 'audit') {
        const verdictKey =
          typeof ev.payload.verdict === 'string' ? (ev.payload.verdict as AuditVerdict) : null;
        const verdictLabel = verdictKey ? (AUDIT_VERDICT_LABELS[verdictKey] ?? verdictKey) : '完成';
        const notes = typeof ev.payload.notes === 'string' ? ev.payload.notes.trim() : '';
        items.push({
          id: `ev_${ev.id}`,
          time: formatLocalClockTime(ev.createdAt),
          sortMs,
          projectName: pName,
          color: 'var(--c-audit)',
          text: `◇ 审核裁决 [${verdictLabel}]${notes ? ` · ${notes}` : ''}`,
        });
        continue;
      }

      const payloadSummary =
        typeof ev.payload.summary === 'string'
          ? ev.payload.summary
          : typeof ev.payload.kind === 'string'
            ? ev.payload.kind
            : ev.eventType;
      items.push({
        id: `ev_${ev.id}`,
        time: formatLocalClockTime(ev.createdAt),
        sortMs,
        projectName: pName,
        color: (ev.projectId && colorById.get(ev.projectId)) ?? 'var(--c-teal)',
        text: payloadSummary,
      });
    }

    items.sort((a, b) => b.sortMs - a.sortMs);
    return items.slice(0, 5).map(({ sortMs: _ignored, ...rest }) => rest);
  }, [liveState]);

  const renderHeader = () => (
    <header className="tree-header">
      <div className="tree-brand">
        <span className="tree-logo" aria-hidden="true">
          ⑂
        </span>
        <strong>SuperAgent Deck</strong>
        <span className="tree-subtitle">组织汇报树 / 实时控制面</span>
      </div>

      <div className="tree-controls">
        <time className="tree-clock" title="最近同步时间">
          {formatLocalClockTime(liveState?.generatedAt)}
        </time>
        <select
          className="tree-select"
          aria-label="刷新间隔"
          value={refreshSec}
          onChange={(e) => setRefreshSec(Number(e.target.value))}
        >
          <option value={2}>每 2 秒刷新</option>
          <option value={5}>每 5 秒刷新</option>
          <option value={15}>每 15 秒刷新</option>
          <option value={30}>每 30 秒刷新</option>
        </select>
        <button
          type="button"
          className="btn"
          data-testid="open-settings-btn"
          onClick={() => setSettingsOpen(true)}
        >
          ⚙ 模型与记忆
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => handleOpenComposer()}
        >
          + 对话 / 派活
        </button>
        <button type="button" className="btn" onClick={() => setIsPaused((p) => !p)}>
          {isPaused ? '继续' : '暂停'}
        </button>
        <button type="button" className="btn btn-accent" onClick={() => void refreshLiveState()}>
          立即刷新 ↑
        </button>
      </div>
    </header>
  );

  const renderTaskComposer = (embedded: boolean) => (
    <TaskComposer
      mode={composerMode}
      onModeChange={setComposerMode}
      projects={liveState?.projects ?? []}
      selectedProjectId={composerTargetId}
      onSelectedProjectIdChange={setComposerTargetId}
      selectedConversationId={embedded ? (composerMode === 'chat' ? activeThreadId : null) : undefined}
      onSelectedConversationIdChange={
        embedded && composerMode === 'chat'
          ? (convId) => {
              userClearedThreadRef.current = convId === null;
              setActiveThreadId(convId);
              if (!convId) setActiveThread(null);
            }
          : undefined
      }
      onConversationSent={(convId) => {
        setHandoffFromConvId(null);
        userClearedThreadRef.current = false;
        setActiveThreadId(convId);
        if (surfaceRef.current === 'global') {
          void loadConversationThread(convId, false);
        }
      }}
      embedded={embedded}
      advancedOpen={embedded ? composerAdvancedOpen : undefined}
      onAdvancedOpenChange={embedded ? setComposerAdvancedOpen : undefined}
      previousConversationIdForNew={embedded ? handoffFromConvId : undefined}
      runtimeEnv={liveState?.runtimeEnv ?? { hasLsAddress: false, hasCsrfToken: false }}
      availableModels={liveState?.availableModels}
      defaultModels={liveState?.settings?.models}
      capabilities={capabilities}
      open={composerOpen}
      onToggleOpen={() => setComposerOpen((prev) => !prev)}
      onSendSuperAgentChat={handleSendSuperAgentChat}
      onDispatch={handleDispatch}
      onSendToChat={handleSendMessage}
      onPreviewRoute={handlePreviewRoute}
      textareaRef={composerInputRef}
    />
  );

  const renderNoticeAndConsent = () => (
    <>
      {noticeMsg && (
        <div className="notice-banner" data-testid="deck-notice-banner" role="status">
          <span>{noticeMsg}</span>
          <button type="button" className="btn btn-compact" onClick={() => setNoticeMsg(null)}>
            知道了
          </button>
        </div>
      )}
      {liveState?.settings?.memoryConsent === 'pending' && (
        <MemoryConsentBanner
          settings={liveState.settings}
          busy={settingsBusy}
          onSubmit={handleSettingsControl}
        />
      )}
    </>
  );

  const renderHubNode = () => {
    const isGlobal = surface === 'global';
    const mem = liveState?.memoryStats;
    const settings = liveState?.settings;
    const blockedCount = kpis ? kpis.blockedOrStalled + kpis.reportOverdue : 0;
    const statsTitle = kpis
      ? `活跃对话 ${kpis.activeConversations}${
          mem ? ` · 记忆 ${mem.totalActiveMemories} · 会话 ${mem.indexedSessionsCount}` : ''
        }`
      : undefined;

    // 全局分栏视图隐藏零计数次要筛选胶囊，保留「全部」与非零/当前选中状态
    const filterItems = kpis
      ? (
          [
            ['all', `全部 (${kpis.totalProjects})`, kpis.totalProjects],
            ['needs_action', `需处理 (${kpis.needsMyAction})`, kpis.needsMyAction],
            ['blocked', `卡死/逾期 (${blockedCount})`, blockedCount],
            ['audit', `待审核 (${kpis.auditPending})`, kpis.auditPending],
            ['working', `执行中 (${kpis.working})`, kpis.working],
          ] as ReadonlyArray<readonly [FilterKey, string, number]>
        ).filter(([id, , count]) => !isGlobal || id === 'all' || count > 0 || filter === id)
      : [];

    return (
      <section
        className="tree-hub"
        data-node-id="hub"
        data-testid="superagent-hub"
        aria-label="SuperAgent 总控枢纽"
      >
        <div className="hub-title-row">
          <strong className="hub-title">SuperAgent Deck</strong>
          <div className="hub-meta-actions">
            <small className="card-meta" data-testid="hub-memory-stats" title={statsTitle}>
              {kpis
                ? `${kpis.totalProjects} 项目${isGlobal ? '' : ` · 活跃 ${kpis.activeConversations}`}${
                    mem ? ` · 🧠 记忆 ${mem.totalActiveMemories}` : ''
                  }`
                : '连接中...'}
            </small>
            {liveState?.bridgeStatus &&
              (liveState.bridgeStatus.pendingCount > 0 || liveState.bridgeStatus.circuitOpen) && (
                <button
                  type="button"
                  className="hub-storage-pill"
                  data-testid="hub-bridge-pill"
                  title={`事件桥：待补发 ${liveState.bridgeStatus.pendingCount} · 近1h唤醒 ${liveState.bridgeStatus.sentLastHour}/${liveState.bridgeStatus.maxWakeupsPerHour}`}
                  onClick={() => setSettingsOpen(true)}
                >
                  {liveState.bridgeStatus.circuitOpen
                    ? '熔断'
                    : `队列 ${liveState.bridgeStatus.pendingCount}`}
                </button>
              )}
            {settings?.memoryConsent === 'granted' && (
              <button
                type="button"
                className="hub-storage-pill"
                data-testid="hub-storage-pill"
                title={`记忆库：${settings.activeDbPath}`}
                aria-label={settings.memoryStorageDir ?? '默认目录'}
                onClick={() => setSettingsOpen(true)}
              >
                💾
              </button>
            )}
            {surface !== 'inline' && (
              <button
                type="button"
                className="btn btn-compact"
                data-testid="sync-memory-btn"
                disabled={syncingMemory || settingsBusy}
                onClick={() => {
                  if (settings?.memoryConsent !== 'granted') {
                    void handleSettingsControl({ action: 'grant_memory_consent', includeCodex: true });
                  } else {
                    void handleMemoryControl({ action: 'sync', includeCodex: true });
                  }
                }}
              >
                {syncingMemory
                  ? '同步中...'
                  : settings?.memoryConsent !== 'granted'
                    ? '授权扫描'
                    : '同步记忆'}
              </button>
            )}
          </div>
        </div>

        {surface === 'aux_pane' && renderNoticeAndConsent()}

        {(!isGlobal || !kpis) && (
          <p className="hub-stats">
            {brief?.headline ?? '正在连接控制面汇聚各项目进度...'}
          </p>
        )}

        {kpis && (
          <div className="filter-strip" aria-label="状态筛选">
            {filterItems.map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={`filter-pill${filter === id ? ' is-active' : ''}`}
                onClick={() => setFilter(id)}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {surface === 'aux_pane' && renderTaskComposer(false)}

        {brief && brief.actionItems.length > 0 && surface === 'aux_pane' && (
          <div className="highlight-strip" data-testid="superagent-highlight-strip">
            <strong style={{ fontSize: 12 }}>高亮待办：</strong>
            {brief.actionItems.slice(0, 6).map((item) => {
              const targetCard = liveState?.projects.find((p) => p.project.id === item.projectId);
              return (
                <button
                  key={item.projectId}
                  type="button"
                  className={`highlight-pill urgency-${item.urgency}`}
                  onClick={() => targetCard && void handleSelectCard(targetCard)}
                >
                  <strong>[{item.reasonLabel}]</strong>
                  <span>{item.projectName}</span>
                  <span className="card-meta">{item.actionPrompt}</span>
                </button>
              );
            })}
          </div>
        )}

        {surface === 'aux_pane' && (
          <p className="hub-verdict">
            ◇ 独立审核 · {brief?.subheadline ?? '先汇总后审核，裁决直报总控'}
          </p>
        )}

        {surface === 'aux_pane' && primaryAttention && (
          <div className="hub-question" data-testid="hub-decision-box">
            <strong>
              待你决策 · {attentionCard?.project.name ?? '受管工单'}
            </strong>
            <div className="hub-question-body">{primaryAttention.question}</div>
            <div className="card-actions">
              {(primaryAttention.options.length > 0
                ? primaryAttention.options
                : ['批准继续', '暂停等待']
              ).map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className="btn btn-yes"
                  onClick={() =>
                    void handleControl('resume', attentionCard, opt, {
                      attentionId: primaryAttention.id,
                      ticketId: primaryAttention.ticketId,
                      conversationId: primaryAttention.conversationId,
                    })
                  }
                >
                  {opt}
                </button>
              ))}
            </div>
          </div>
        )}
      </section>
    );
  };

  const renderIdleSection = () =>
    idleCards.length > 0 ? (
      <div className="idle-index" aria-label="空闲项目索引表">
        <div className="card-head" style={{ alignItems: 'center' }}>
          <strong style={{ fontSize: 12.5 }}>空闲项目 ({filteredIdleCards.length})</strong>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <input
              type="search"
              className="search-input"
              placeholder="筛选项目..."
              value={idleSearch}
              onChange={(e) => setIdleSearch(e.target.value)}
            />
            <button
              type="button"
              className="btn"
              data-testid="toggle-idle-btn"
              onClick={() => setShowIdle((prev) => !prev)}
            >
              {showIdle ? '收起空闲项目' : `展开空闲项目 (${filteredIdleCards.length})`}
            </button>
          </div>
        </div>

        {showIdle ? (
          <div
            className="project-branches-grid"
            data-testid="idle-expanded-grid"
            style={{ marginTop: 10 }}
          >
            {filteredIdleCards.map((card, idx) => (
              <ProjectCard
                key={card.project.id}
                card={card}
                surface={surface}
                capabilities={capabilities}
                selected={selectedCardKey === card.project.id}
                branchColor={BRANCH_COLORS[idx % BRANCH_COLORS.length]}
                threadLinked={linkedProjectIdSet.has(card.project.id)}
                threadFiltered={chatProjectFilter === card.project.id}
                linkedThreadTitle={linkedThreadTitle}
                onToggleThreadFilter={handleToggleThreadFilter}
                onQuickAssign={handleQuickAssign}
                onQuickReply={handleQuickReply}
                onSuperAgentTriage={(c) => void handleSuperAgentTriage(c)}
                onSelect={(c, convId) => void handleSelectCard(c, convId)}
                onControl={(action, c, note) => void handleControl(action, c, note)}
                onSendMessage={(t) => void handleSendMessage(t)}
                onAttachContext={(l, t) => void handleAttachContext(l, t)}
                onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
              />
            ))}
          </div>
        ) : (
          <div className="idle-table" data-testid="idle-chips-list">
            {filteredIdleCards.map((card) => (
              <button
                key={card.project.id}
                type="button"
                className={`idle-chip${card.project.isSystem ? ' is-sys' : ''}`}
                onClick={() => void handleSelectCard(card)}
              >
                {card.project.name}
                {card.project.isSystem ? ' · 系统' : ''}
              </button>
            ))}
          </div>
        )}
      </div>
    ) : null;

  const renderProjectBranches = () =>
    activeCards.length === 0 ? (
      <div
        className="branch-project fx-idle"
        data-testid="empty-active-state"
        style={{ textAlign: 'center', padding: '18px 14px', width: '100%' }}
      >
        <div>当前筛选下暂无活跃或需处理项目</div>
        <div className="card-meta">
          {idleCards.length > 0
            ? `下方折叠索引收纳了 ${idleCards.length} 个空闲项目，可随时展开查看。`
            : '派发任务或启动对话后，各项目将在此并列呈现在组织树上。'}
        </div>
      </div>
    ) : (
      <div className="project-branches-grid" data-testid="parallel-dept-grid">
        {activeCards.map((card, idx) => (
          <ProjectCard
            key={card.project.id}
            card={card}
            surface={surface}
            capabilities={capabilities}
            selected={selectedCardKey === card.project.id}
            branchColor={BRANCH_COLORS[idx % BRANCH_COLORS.length]}
            threadLinked={linkedProjectIdSet.has(card.project.id)}
            threadFiltered={chatProjectFilter === card.project.id}
            linkedThreadTitle={linkedThreadTitle}
            onToggleThreadFilter={handleToggleThreadFilter}
            onQuickAssign={handleQuickAssign}
            onQuickReply={handleQuickReply}
            onSuperAgentTriage={(c) => void handleSuperAgentTriage(c)}
            onSelect={(c, convId) => void handleSelectCard(c, convId)}
            onControl={(action, c, note) => void handleControl(action, c, note)}
            onSendMessage={(t) => void handleSendMessage(t)}
            onAttachContext={(l, t) => void handleAttachContext(l, t)}
            onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
          />
        ))}
      </div>
    );

  const renderAuditorBranch = () => (
    <AuditorColumn
      cards={liveState?.projects ?? []}
      blockedProjectNames={brief?.auditBlockedProjects ?? []}
      capabilities={capabilities}
      auditorModelLabel={formatModelBadge(
        liveState?.settings?.models.auditor,
        liveState?.availableModels,
      )}
      onSelect={(c) => void handleSelectCard(c)}
      onControl={(action, c, note) => void handleControl(action, c, note)}
      onSendMessage={(t) => void handleSendMessage(t)}
      onDeepAudit={(c) => void handleDeepAudit(c)}
    />
  );

  if (surface === 'inline') {
    const topInline = activeCards.slice(0, 5);
    return (
      <main className={rootClass}>
        {renderHubNode()}
        <div className="project-branches-grid" style={{ marginTop: 12 }}>
          {topInline.length === 0 ? (
            <div className="card-meta">当前所有项目均处于平稳空闲状态。</div>
          ) : (
            topInline.map((card, idx) => (
              <ProjectCard
                key={card.project.id}
                card={card}
                surface={surface}
                capabilities={capabilities}
                selected={false}
                compact
                branchColor={BRANCH_COLORS[idx % BRANCH_COLORS.length]}
                onSelect={(c, convId) => void handleSelectCard(c, convId)}
                onControl={(action, c, note) => void handleControl(action, c, note)}
                onSendMessage={(t) => void handleSendMessage(t)}
                onAttachContext={(l, t) => void handleAttachContext(l, t)}
                onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
              />
            ))
          )}
        </div>
      </main>
    );
  }

  return (
    <div className={rootClass}>
      {renderHeader()}

      {errorMsg && (
        <div className="risk-box" role="alert" style={{ margin: '8px 18px 0' }}>
          {errorMsg}
        </div>
      )}

      {surface === 'aux_pane' ? (
        <main className="tree-canvas">
          <div className="tree-stage" ref={treeRef}>
            {renderHubNode()}
            <div className="aux-tabs">
              <button
                type="button"
                className={`btn${auxTab === 'workers' ? ' btn-primary' : ''}`}
                onClick={() => setAuxTab('workers')}
              >
                项目部门 ({activeCards.length})
              </button>
              <button
                type="button"
                className={`btn${auxTab === 'auditor' ? ' btn-emerald' : ''}`}
                onClick={() => setAuxTab('auditor')}
              >
                独立审核部 ({kpis?.auditPending ?? 0})
              </button>
            </div>
            {auxTab === 'workers' ? renderProjectBranches() : renderAuditorBranch()}
            {auxTab === 'workers' && renderIdleSection()}
          </div>
        </main>
      ) : (
        <main className="deck-split-shell" data-testid="deck-split-shell">
          <section className="deck-left-col" aria-label="SuperAgent 对话工作台">
            {renderNoticeAndConsent()}
            <SuperAgentChatPane
              threads={liveState?.superAgentThreads ?? []}
              projects={liveState?.projects ?? []}
              activeThreadId={activeThreadId}
              masterConversationId={liveState?.settings?.masterConversationId ?? null}
              activeThread={activeThread}
              threadLoading={threadLoading}
              activeProjectFilter={chatProjectFilter}
              primaryAttention={primaryAttention}
              attentionCard={attentionCard}
              decisionCards={leftDecisionCards}
              onResolveAttention={(att, opt, card) =>
                void handleControl('resume', card, opt, {
                  attentionId: att.id,
                  ticketId: att.ticketId,
                  conversationId: att.conversationId,
                })
              }
              onControlCard={(action, card, note) => void handleControl(action, card, note)}
              onSuperAgentTriage={(card) => void handleSuperAgentTriage(card)}
              onInspectCard={(card) => void handleSelectCard(card)}
              onProjectFilterChange={setChatProjectFilter}
              onSelectThread={(convId) => {
                userClearedThreadRef.current = convId === null;
                setActiveThreadId(convId);
                setChatProjectFilter(null);
                setComposerTargetId('__superagent__');
              }}
              onStartNewChapter={handleStartNewChapter}
              onSelectLinkedProject={handleFocusLinkedProject}
              onSetMasterConversation={(convId) =>
                void handleSettingsControl({ action: 'update', masterConversationId: convId })
              }
              composer={renderTaskComposer(true)}
            />
          </section>

          <section className="deck-right-col tree-canvas" aria-label="右侧项目与审核全景">
            <div className="tree-stage" ref={treeRef}>
              <TreeConnectors
                containerRef={treeRef}
                edges={treeEdges}
                pulseNonce={pulseNonce}
                paused={isHidden || isPaused}
              />
              {renderHubNode()}
              <section className="tree-branches">
                {renderProjectBranches()}
                {renderAuditorBranch()}
              </section>
              {renderIdleSection()}
            </div>
          </section>
        </main>
      )}

      <footer className="tree-footer" data-testid="report-feed">
        <strong>最新上报 ↑</strong>
        <div className="feed-list">
          {feedItems.length === 0 ? (
            <span className="card-meta">暂无最新 Worker 汇报事件，等待子 Agent 定期上报进展。</span>
          ) : (
            feedItems.map((item) => (
              <div key={item.id} className="feed-row">
                <time>{item.time}</time>
                <b style={{ color: item.color }}>{item.projectName}</b>
                <span>{item.text}</span>
              </div>
            ))
          )}
        </div>
        <small className="card-meta">点击「查看对照」核验轨迹 · 未就绪自动拦截</small>
      </footer>

      {(detail || detailLoading) && (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          assessment={selectedDetailCard?.attentionAssessment}
          superagentModelLabel={formatModelBadge(
            liveState?.settings?.models.superagent,
            liveState?.availableModels,
          )}
          auditorModelLabel={formatModelBadge(
            liveState?.settings?.models.auditor,
            liveState?.availableModels,
          )}
          onClose={() => {
            setDetail(null);
            setSelectedCardKey(null);
          }}
          onControl={(action, note) => void handleControl(action, null, note)}
          onMemoryControl={handleMemoryControl}
          onQuickReply={handleQuickReply}
          onSuperAgentTriage={
            selectedDetailCard ? () => void handleSuperAgentTriage(selectedDetailCard) : undefined
          }
          onDeepAudit={
            selectedDetailCard ? () => void handleDeepAudit(selectedDetailCard) : undefined
          }
        />
      )}

      {liveState?.settings && (
        <SettingsModal
          open={settingsOpen}
          settings={liveState.settings}
          memoryStats={liveState.memoryStats}
          bridgeStatus={liveState.bridgeStatus}
          availableModels={liveState.availableModels ?? []}
          busy={settingsBusy}
          onClose={() => setSettingsOpen(false)}
          onSave={handleSettingsControl}
          onFlushBridge={handleFlushBridge}
        />
      )}
    </div>
  );
};
