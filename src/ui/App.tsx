import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Atmosphere, Glyph, Spark } from './components/DeckArt';
import { isOpenStage } from '../core/ticket-stage.js';
import type { TeamMemoryDiagnosticStatus } from '../core/team-memory-types.js';
import type {
  AuditVerdict,
  ChatReturnSyncState,
  ConversationDispatchLink,
  ConversationThreadPayload,
  DeckLiveState,
  DeckThemeMode,
  MessageAttachmentInput,
  ModelOption,
  ProjectDeckCard,
  TicketControlAction,
  TicketDetailPayload,
} from '../core/types.js';
import {
  applyDeckThemeSelection,
  createMcpAppBridge,
  type BridgeCallbacks,
  type DeckBridge,
  type DeckSurface,
  type HostCapabilitiesSummary,
  type UiBridgeControlInput,
  type UiBridgeControlResult,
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
import {
  DetailDrawer,
  type DrawerDirectChatInput,
  type DrawerFollowUpInput,
} from './components/DetailDrawer';
import { extractProjectWorkers, ProjectCard } from './components/ProjectCard';
import { MemoryConsentBanner, SettingsModal } from './components/SettingsPanel';
import { SuperAgentChatPane } from './components/SuperAgentChatPane';
import { MediaContextMenu, type MediaMenuState } from './components/MediaContextMenu';
import { MediaNotice, MediaReview } from './components/MediaReview';
import { DeliveryCardSummary, DeliveryCenter, type DeliveryCenterTab } from './components/DeliveryCenter';
import type { ResultRequest, TextResult } from '../core/types.js';
import type { MediaRequest } from '../core/types.js';
import {
  TaskComposer,
  type ComposerMode,
  type DirectChatTarget,
  type MasterContextTag,
} from './components/TaskComposer';
import { TreeConnectors, type TreeEdge } from './components/TreeConnectors';
import { formatLocalClockTime } from './time';

export type FilterKey = 'overview' | 'all' | 'needs_action' | 'blocked' | 'audit' | 'working';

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

function currentConversationId(card: ProjectDeckCard): string | undefined {
  const digest = card.turnDigest;
  const pending = digest && !digest.acknowledged ? digest.conversationId : undefined;
  const active = card.activeConversations[0]?.conversationId;
  return (card.status === 'working' ? active : pending) ?? pending ?? active ??
    card.recentConversations[0]?.conversationId;
}

interface ActiveEventFlow {
  readonly projectId: string;
  readonly id: number;
  readonly fromId: string;
  readonly toId: string;
  readonly color: string;
  readonly variant: 'dispatch' | 'report' | 'audit' | 'revise' | 'alert';
  readonly label: string;
}

// 根据当前任务活跃度自适应调整前端轮询周期：Worker 执行中保持 2s，仅待拍板/审核降至 5s，全空闲退避至 20s
export function computeAdaptiveRefreshSec(
  liveState: DeckLiveState | null,
  baseSec = 2,
): number {
  const safeBase = Math.max(2, Math.round(baseSec));
  if (!liveState) return safeBase;
  const hasRunningWork =
    liveState.kpis.working > 0 ||
    liveState.kpis.activeConversations > 0 ||
    liveState.projects.some((p) => p.deepAuditRunning);
  if (hasRunningWork) return safeBase;

  const hasPendingAttention =
    liveState.kpis.needsMyAction > 0 ||
    liveState.kpis.attention > 0 ||
    liveState.kpis.blockedOrStalled > 0 ||
    liveState.kpis.review > 0 ||
    (liveState.mediaPending?.length ?? 0) > 0 ||
    (liveState.textInbox?.unread ?? 0) > 0 ||
    (liveState.bridgeStatus?.pendingCount ?? 0) > 0;
  if (hasPendingAttention) return Math.max(safeBase, 5);

  return Math.max(safeBase, 20);
}

export const App: React.FC<AppProps> = ({
  bridgeFactory = createMcpAppBridge,
  initialState,
  initialSurface = 'global',
  initialCapabilities = DEFAULT_CAPABILITIES,
  pollIntervalMs = 2000,
}) => {
  const [snapshot, setLiveState] = useState<DeckLiveState | null>(initialState ?? null);
  // 兼容宿主缓存的旧快照，所有卡片操作都不能把历史工单当作当前工单。
  const liveState = useMemo(() => {
    if (!snapshot?.projects.some(c => c.activeTicket && !isOpenStage(c.activeTicket.stage))) return snapshot;
    return {
      ...snapshot,
      projects: snapshot.projects.map(c => c.activeTicket && !isOpenStage(c.activeTicket.stage)
        ? { ...c, activeTicket: c.tickets.find(t => isOpenStage(t.stage)) ?? null }
        : c),
    };
  }, [snapshot]);
  const [surface, setSurface] = useState<DeckSurface>(initialState?.viewHint ?? initialSurface);
  const [capabilities, setCapabilities] = useState<HostCapabilitiesSummary>(initialCapabilities);
  const [filter, setFilter] = useState<FilterKey>('overview');
  const [auxTab, setAuxTab] = useState<'workers' | 'auditor'>('workers');
  const [showIdle, setShowIdle] = useState(false);
  const [idleSearch, setIdleSearch] = useState('');
  const baseRefreshSec = pollIntervalMs > 0 ? Math.max(2, Math.round(pollIntervalMs / 1000)) : 5;
  const [refreshMode, setRefreshMode] = useState<'auto' | number>('auto');
  const effectiveRefreshSec = useMemo(
    () => (refreshMode === 'auto' ? computeAdaptiveRefreshSec(liveState, baseRefreshSec) : refreshMode),
    [refreshMode, liveState, baseRefreshSec],
  );
  const [isPaused, setIsPaused] = useState(false);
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
  const [teamMemoryStatus, setTeamMemoryStatus] = useState<TeamMemoryDiagnosticStatus | null>(null);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [activeThread, setActiveThread] = useState<ConversationThreadPayload | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [composerAdvancedOpen, setComposerAdvancedOpen] = useState(false);
  const [chatProjectFilter, setChatProjectFilter] = useState<string | null>(null);
  const [handoffFromConvId, setHandoffFromConvId] = useState<string | null>(null);
  const [themeMode, setThemeMode] = useState<DeckThemeMode>(
    () => initialState?.settings?.themeMode ?? 'system',
  );
  const [footerExpanded, setFooterExpanded] = useState(false);
  const [locatedTarget, setLocatedTarget] = useState<{
    readonly projectId: string;
    readonly conversationId?: string | null;
  } | null>(null);
  const [masterContextTag, setMasterContextTag] = useState<MasterContextTag | null>(null);
  const [directChatTarget, setDirectChatTarget] = useState<DirectChatTarget | null>(null);
  const [returnSyncState, setReturnSyncState] = useState<ChatReturnSyncState>('idle');
  const [returnSyncMessage, setReturnSyncMessage] = useState<string | null>(null);
  const [returnSyncError, setReturnSyncError] = useState<string | null>(null);
  const [controlBusyCount, setControlBusyCount] = useState(0);
  const [activeEventFlows, setActiveEventFlows] = useState<readonly ActiveEventFlow[]>([]);
  const seenEventIdsRef = useRef<Set<number> | null>(null);
  const controlInFlightRef = useRef<Set<string>>(new Set());
  const [deepAuditPicker, setDeepAuditPicker] = useState<{
    readonly card: ProjectDeckCard;
    readonly candidates: readonly {
      readonly conversationId: string;
      readonly title: string;
      readonly isRunning: boolean;
    }[];
  } | null>(null);
  const pendingThemeModeRef = useRef<DeckThemeMode | null>(null);

  const bridgeRef = useRef<DeckBridge | null>(null);
  const [mediaProject, setMediaProject] = useState<string | null>(null);
  const [resultView, setResultView] = useState<{ item: TextResult | null; index?: number; tab?: DeliveryCenterTab; projectId?: string } | null>(null);
  const inbox = liveState?.textInbox;
  const resultCall = useCallback((input: ResultRequest) => {
    const bridge = bridgeRef.current;
    if (!bridge?.textResults) throw new Error('文字成果服务未连接');
    return bridge.textResults(input);
  }, []);
  const [mediaSelection, setMediaSelection] = useState<string>();
  const [mediaTicket, setMediaTicket] = useState<string>();
  const [shellMenu, setShellMenu] = useState<MediaMenuState | null>(null);
  const [mediaToast, setMediaToast] = useState<string | null>(null);
  const mediaToastTimerRef = useRef<number | null>(null);
  const showMediaToast = useCallback((msg: string) => {
    if (mediaToastTimerRef.current !== null) window.clearTimeout(mediaToastTimerRef.current);
    setMediaToast(msg);
    mediaToastTimerRef.current = window.setTimeout(() => {
      mediaToastTimerRef.current = null;
      setMediaToast(null);
    }, 2800);
  }, []);
  useEffect(() => () => {
    if (mediaToastTimerRef.current !== null) window.clearTimeout(mediaToastTimerRef.current);
  }, []);
  // 用户偏好只由手动开关更改；宿主可能在后台预加载视图。
  const [projectThumbnails, setProjectThumbnails] = useState(true);
  const mediaCall = useCallback(async (input: MediaRequest) => {
    const bridge = bridgeRef.current;
    if (!bridge?.mediaReview) throw new Error('成果审核服务尚未连接');
    return bridge.mediaReview(input);
  }, []);
  const pendingMedia = liveState?.mediaPending ?? [];
  const mediaCount = pendingMedia.reduce((n, p) => n + p.images + p.videos, 0);
  const mediaProjects = new Set(pendingMedia.map((m) => m.projectId));
  const mediaLabel = mediaProjects.size > 1 ? `${mediaProjects.size} 个项目`
    : liveState?.projects.find((c) => mediaProjects.has(c.project.id))?.project.name;
  const surfaceRef = useRef<DeckSurface>(surface);
  surfaceRef.current = surface;
  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;
  const directChatTargetRef = useRef<DirectChatTarget | null>(directChatTarget);
  directChatTargetRef.current = directChatTarget;
  const masterThreadBackupRef = useRef<string | null>(null);
  const lastReturnSyncRef = useRef<{
    readonly message: string;
    readonly projectId: string;
    readonly dedupeKey: string;
    readonly masterConversationId: string | null;
  } | null>(null);
  const userClearedThreadRef = useRef(false);
  const activeThreadReqRef = useRef(0);
  const activeThreadRef = useRef<ConversationThreadPayload | null>(activeThread);
  activeThreadRef.current = activeThread;
  const liveStateRef = useRef<DeckLiveState | null>(liveState);
  liveStateRef.current = liveState;
  const loadedThreadSigRef = useRef<string | null>(null);
  const liveStateSeqRef = useRef(0);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);

  const loadConversationThread = useCallback(
    async (conversationId: string, silent = false, expectedSig?: string | null) => {
      const bridge = bridgeRef.current;
      if (!bridge || !conversationId) return;
      const reqId = (activeThreadReqRef.current += 1);
      if (!silent) setThreadLoading(true);
      try {
        const payload = await bridge.getConversationThread({ conversationId, maxMessages: 40 });
        if (activeThreadReqRef.current === reqId && activeThreadIdRef.current === conversationId) {
          setActiveThread(payload);
          const matchedSummary = liveStateRef.current?.superAgentThreads?.find(
            (t) => t.conversationId === conversationId,
          );
          const resolvedSig =
            expectedSig ??
            (matchedSummary
              ? `${matchedSummary.conversationId}|${matchedSummary.lastModifiedMs}|${matchedSummary.stepCount}|${matchedSummary.isRunning}|${matchedSummary.dispatchedCount}`
              : null);
          loadedThreadSigRef.current = resolvedSig;
        }
      } catch {
        // 上下文查询异常时保留既有展示，待下次同步重试
      } finally {
        if (!silent && activeThreadReqRef.current === reqId) {
          setThreadLoading(false);
        }
      }
    },
    [],
  );

  const refreshLiveState = useCallback(
    async (hint?: DeckSurface, opts?: { readonly autoPoll?: boolean; readonly forceRefresh?: boolean }) => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const reqSeq = (liveStateSeqRef.current += 1);
      try {
        const next = await bridge.getLiveState(hint ?? surfaceRef.current, opts?.forceRefresh);
        if (liveStateSeqRef.current !== reqSeq) return;
        setLiveState(next);
        setErrorMsg(null);
        const targetTid = activeThreadIdRef.current;
        if (surfaceRef.current === 'global' && targetTid) {
          const summary = next.superAgentThreads?.find((t) => t.conversationId === targetTid);
          const summarySig = summary
            ? `${summary.conversationId}|${summary.lastModifiedMs}|${summary.stepCount}|${summary.isRunning}|${summary.dispatchedCount}`
            : null;
          const alreadyLoadedSameConv = activeThreadRef.current?.conversationId === targetTid;
          // 仅自动后台轮询时对空闲且摘要未变化的主控线程跳过重复拉取；手动点击立即刷新或变更操作仍强制刷新
          const shouldSkipThreadReload = Boolean(
            opts?.autoPoll &&
              alreadyLoadedSameConv &&
              summary &&
              !summary.isRunning &&
              loadedThreadSigRef.current === summarySig,
          );
          if (!shouldSkipThreadReload) {
            void loadConversationThread(targetTid, true, summarySig);
          }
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
        if (sc.truncated && toolName !== 'deck_overview' && surfaceRef.current !== 'inline') {
          void refreshLiveState();
        } else if (isDeckLiveState(sc)) {
          liveStateSeqRef.current += 1;
          setLiveState(sc);
          const nextSurface =
            sc.viewHint ?? (toolName === 'deck_overview' ? 'inline' : surfaceRef.current);
          setSurface(nextSurface);
        }
        const initFilter = sc.initialFilter;
        if (
          initFilter === 'overview' ||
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
      if (hiddenNow) setShellMenu(null);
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
      void refreshLiveState(undefined, { autoPoll: true });
    }, effectiveRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [isHidden, isPaused, surface, capabilities.canCallTools, pollIntervalMs, effectiveRefreshSec, refreshLiveState]);

  useEffect(() => {
    const serverMode = liveState?.settings?.themeMode;
    if (!serverMode) return;
    if (pendingThemeModeRef.current && serverMode !== pendingThemeModeRef.current) {
      return;
    }
    pendingThemeModeRef.current = null;
    setThemeMode(serverMode);
    applyDeckThemeSelection(serverMode);
  }, [liveState?.settings?.themeMode]);

  useEffect(() => {
    applyDeckThemeSelection(themeMode);
  }, [themeMode]);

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

  useEffect(() => {
    if (!settingsOpen && !deepAuditPicker) return;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = document.querySelector<HTMLElement>(deepAuditPicker ? '[data-testid="deep-audit-picker"]' : '.settings-drawer');
    dialog?.querySelector<HTMLElement>('button')?.focus();
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (deepAuditPicker) setDeepAuditPicker(null);
      else setSettingsOpen(false);
    };
    document.addEventListener('keydown', escape, true);
    return () => { document.removeEventListener('keydown', escape, true); previous?.focus?.(); };
  }, [settingsOpen, deepAuditPicker]);

  const detailRequest = useRef(0);
  const handleSelectCard = useCallback(async (card: ProjectDeckCard, overrideConvId?: string) => {
    const bridge = bridgeRef.current;
    const request = ++detailRequest.current;
    const binding = card.ticketConversations?.find((item) =>
      overrideConvId ? item.conversationId === overrideConvId : item.ticketId === card.activeTicket?.id,
    );
    const convId =
      overrideConvId?.trim() ||
      binding?.conversationId ||
      (!card.activeTicket ? currentConversationId(card) : undefined);
    setSelectedCardKey(card.project.id);
    if (!bridge) return;
    setDetailLoading(true);
    try {
      const data = await bridge.getTicketDetail({
        ticketId: overrideConvId ? binding?.ticketId : card.activeTicket?.id,
        conversationId: convId,
        projectId: card.project.id,
      });
      if (request === detailRequest.current) setDetail(data);
    } catch (err) {
      if (request === detailRequest.current) setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      if (request === detailRequest.current) setDetailLoading(false);
    }
  }, []);

  const handleControl = useCallback(
    async (
      action: TicketControlAction,
      card: ProjectDeckCard | null,
      note?: string,
      overrideIds?: { readonly ticketId?: string; readonly attentionId?: string; readonly conversationId?: string },
    ) => {
      const selectedRequest = detailRequest.current;
      const bridge = bridgeRef.current;
      if (!bridge) return;
      // 工单操作只使用明确的目标，不能用项目最近会话推断一张排队工单的归属。
      const attention = card?.pendingAttention;
      const ticket = card ? card.activeTicket : detail?.ticket;
      const targetId = overrideIds?.ticketId ?? (action === 'resume' ? attention?.ticketId : undefined) ?? ticket?.id;
      const boundConv = card
        ? card.ticketConversations?.find(item => item.ticketId === targetId)?.conversationId
        : detail?.assignments?.find(item => item.ticketId === targetId && item.conversationId === detail.selectedConversationId)?.conversationId;
      const bySession = action === 'ack' || action === 'reaudit' || action === 'deep_audit';
      const convId = overrideIds?.conversationId ??
        (action === 'resume' ? attention?.conversationId : undefined) ??
        (action === 'ack' ? card?.turnDigest?.conversationId ?? card?.latestAudit?.conversationId : undefined) ??
        boundConv ?? (bySession && !targetId && card ? currentConversationId(card) : undefined);
      const ticketId = bySession && card && convId && card.ticketConversations
        ? card.ticketConversations.find(item => item.conversationId === convId)?.ticketId
        : targetId;
      // 待审成果未清空时，引导到对应工单，不能把点击工单批准当成批量验收。
      if (ticketId && (action === 'approve' || action === 'ack')) {
        const pending = liveState?.mediaPending?.find(m => m.ticketId === ticketId);
        if (pending) {
          setMediaSelection(undefined);
          setMediaTicket(ticketId);
          setMediaProject(pending.projectId);
          return;
        }
      }
      const attentionId = overrideIds?.attentionId ?? (attention?.ticketId === ticketId &&
        (action === 'resume' || action === 'approve' || action === 'stop' || action === 'drop' || action === 'requeue')
        ? attention?.id : undefined);
      const lockKey =
        attentionId ||
        ticketId ||
        card?.project.id ||
        convId ||
        'global';
      if (controlInFlightRef.current.has(lockKey)) {
        return;
      }
      controlInFlightRef.current.add(lockKey);
      setControlBusyCount(controlInFlightRef.current.size);
      try {
        await bridge.controlTicket({
          action,
          ticketId,
          conversationId: convId,
          ...(action === 'ack' && card?.turnDigest?.conversationId === convId && card?.turnDigest
            ? { expectedFinishedAt: card.turnDigest.finishedAt, projectId: card.project.id } : {}),
          attentionId,
          note,
        });
        if (action === 'delete' && selectedRequest === detailRequest.current) {
          setDetail(null);
          setSelectedCardKey(null);
        } else if (selectedCardKey && (card || detail)) {
          const targetProjectId = card?.project.id ?? detail?.project?.id;
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId,
            conversationId: convId,
            projectId: targetProjectId,
          });
          if (selectedRequest === detailRequest.current) setDetail(refreshedDetail);
        }
        await refreshLiveState();
      } catch (err) {
        await refreshLiveState();
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        controlInFlightRef.current.delete(lockKey);
        setControlBusyCount(controlInFlightRef.current.size);
      }
    },
    [detail, refreshLiveState, selectedCardKey, liveState?.mediaPending],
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
      const selectedRequest = detailRequest.current;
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
            conversationId: detail.selectedConversationId ?? undefined,
            projectId: detail.project?.id ?? detail.ticket?.projectId,
          });
          if (selectedRequest === detailRequest.current) setDetail(refreshedDetail);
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
      const selectedRequest = detailRequest.current;
      const bridge = bridgeRef.current;
      if (!bridge) return;
      setSettingsBusy(true);
      setErrorMsg(null);
      try {
        const res: UiSettingsControlResult = await bridge.controlSettings(params);
        if (res.teamMemoryStatus) setTeamMemoryStatus(res.teamMemoryStatus);
        // 保存成功后立即作废早先仍在途的旧轮询响应，防止陈旧 settings 覆盖新保存值
        liveStateSeqRef.current += 1;
        setLiveState((prev) =>
          prev
            ? {
                ...prev,
                settings: res.settings,
                memoryStats: res.stats ?? prev.memoryStats,
                availableModels: res.availableModels ?? prev.availableModels,
                ...(res.teamMemoryStatus ? { teamMemoryStatus: res.teamMemoryStatus } : {}),
                ...(res.teamMemoryEffective ? { teamMemoryEffective: res.teamMemoryEffective } : {}),
              }
            : prev,
        );
        if (detail && (detail.project || detail.ticket)) {
          const refreshedDetail = await bridge.getTicketDetail({
            ticketId: detail.ticket?.id,
            conversationId: detail.selectedConversationId ?? undefined,
            projectId: detail.project?.id ?? detail.ticket?.projectId,
          });
          if (selectedRequest === detailRequest.current) setDetail(refreshedDetail);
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
          if (res.settings.themeMode) {
            setThemeMode(res.settings.themeMode);
            applyDeckThemeSelection(res.settings.themeMode);
          }
          if (res.settings.masterConversationId) {
            userClearedThreadRef.current = false;
            setActiveThreadId(res.settings.masterConversationId);
          }
          const summaryBadge =
            formatModelBadge(
              res.settings.summaryModel,
              res.availableModels ?? liveState?.availableModels,
            ) ?? res.settings.summaryModel;
          const auditorBadge =
            formatModelBadge(
              res.settings.models.auditor,
              res.availableModels ?? liveState?.availableModels,
            ) ?? res.settings.models.auditor;
          setNoticeMsg(
            res.migratedDb
              ? `✓ 已迁移记忆库并保存设置：${res.settings.activeDbPath}`
              : `✓ 已保存配置（整理模型：${summaryBadge} · 审核模型：${auditorBadge}${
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

  const handleBridgeControl = useCallback(
    async (params: UiBridgeControlInput): Promise<UiBridgeControlResult | undefined> => {
      const bridge = bridgeRef.current;
      if (!bridge) return undefined;
      const res = await bridge.controlBridge(params);
      setLiveState((prev) =>
        prev
          ? {
              ...prev,
              bridgeStatus: res.bridgeStatus,
              ...(prev.settings
                ? { settings: { ...prev.settings, watcherEnabled: res.bridgeStatus.enabled } }
                : {}),
            }
          : prev,
      );
      await refreshLiveState();
      return res;
    },
    [refreshLiveState],
  );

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
      const selectedRequest = detailRequest.current;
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
        if (selectedRequest === detailRequest.current) setDetail(refreshedDetail);
      }
      await refreshLiveState();
      const attText = res.attachmentCount ? `（附带 ${res.attachmentCount} 个图片/附件）` : '';
      setNoticeMsg(`✓ 已直接回复会话 (${conversationId.slice(0, 8)})${attText}`);
    },
    [detail, refreshLiveState],
  );

  const handleThemeModeChange = useCallback(
    async (nextMode: DeckThemeMode): Promise<void> => {
      pendingThemeModeRef.current = nextMode;
      liveStateSeqRef.current += 1;
      setThemeMode(nextMode);
      applyDeckThemeSelection(nextMode);
      const bridge = bridgeRef.current;
      if (!bridge) return;
      try {
        const res = await bridge.controlSettings({ action: 'update', themeMode: nextMode });
        liveStateSeqRef.current += 1;
        setLiveState((prev) => (prev ? { ...prev, settings: res.settings } : prev));
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        pendingThemeModeRef.current = null;
      }
    },
    [],
  );

  const handleDeepAudit = useCallback(
    async (card: ProjectDeckCard, explicitConvId?: string): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const masterId = liveState?.settings?.masterConversationId?.trim();
      const candMap = new Map<
        string,
        { readonly conversationId: string; readonly title: string; readonly isRunning: boolean }
      >();
      for (const c of [...card.activeConversations, ...card.recentConversations]) {
        if (!c.conversationId || c.conversationId === masterId || candMap.has(c.conversationId)) {
          continue;
        }
        candMap.set(c.conversationId, {
          conversationId: c.conversationId,
          title: c.title || c.preview.slice(0, 32) || `会话 ${c.conversationId.slice(0, 8)}`,
          isRunning: Boolean(c.notFullyIdle || c.status === 'CASCADE_RUN_STATUS_RUNNING'),
        });
      }
      if (
        candMap.size === 0 &&
        card.latestAudit?.conversationId &&
        card.latestAudit.conversationId !== masterId
      ) {
        candMap.set(card.latestAudit.conversationId, {
          conversationId: card.latestAudit.conversationId,
          title: `审核关联会话 ${card.latestAudit.conversationId.slice(0, 8)}`,
          isRunning: false,
        });
      }
      const candidates = [...candMap.values()];

      // 多候选会话时禁止猜测第一条，先让用户明确选择要复核的具体会话
      if (!explicitConvId && candidates.length > 1) {
        setDeepAuditPicker({ card, candidates });
        return;
      }

      const convId = explicitConvId?.trim() || candidates[0]?.conversationId;
      if (!convId) {
        setErrorMsg(`项目「${card.project.name}」暂无可触发深度复核的会话 ID`);
        return;
      }

      const auditorModel = liveState?.settings?.models.auditor ?? 'pro';
      const targetTicket = card.ticketConversations?.find((item) => item.conversationId === convId);
      try {
        await bridge.controlTicket({
          action: 'deep_audit',
          projectId: card.project.id,
          ...(targetTicket ? { ticketId: targetTicket.ticketId } : {}),
          conversationId: convId,
        });
        setDeepAuditPicker(null);
        await refreshLiveState();
        setNoticeMsg(
          `✓ 已按模型 ${auditorModel} 为「${card.project.name}」(${convId.slice(0, 8)}) 启动独立深度复核（不干扰左侧主控）`,
        );
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [
      liveState?.settings?.masterConversationId,
      liveState?.settings?.models.auditor,
      refreshLiveState,
    ],
  );

  const handleSuperAgentTriage = useCallback(
    async (card: ProjectDeckCard, selectedId?: string): Promise<void> => {
      const bridge = bridgeRef.current;
      if (!bridge) return;
      const convId =
        selectedId ??
        card.ticketConversations?.find((item) => item.ticketId === card.activeTicket?.id)?.conversationId ??
        (!card.activeTicket ? currentConversationId(card) : undefined);
      const superModel = liveState?.settings?.models.superagent ?? 'pro';
      const targetMainConvId =
        liveState?.settings?.masterConversationId?.trim() ||
        liveState?.superAgentThreads?.find((t) => t.role === 'superagent')?.conversationId ||
        (!directChatTargetRef.current ? activeThreadIdRef.current : null) ||
        undefined;
      try {
        const res = await bridge.sendSuperAgentMessage({
          role: 'superagent',
          ...(targetMainConvId ? { conversationId: targetMainConvId } : {}),
          projectId: card.project.id,
          model: superModel,
          message: `请研判项目「${card.project.name}」${
            selectedId ? `对话 ${selectedId}` : card.activeTicket ? `工单 ${card.activeTicket.id}` : convId ? `对话 ${convId}` : ''
          }：调 project_inspect / ticket_audit_evidence 核对进展，过滤已修报错，仅提炼待确认结论。`,
        });
        await refreshLiveState();
        if (res.delivered && res.conversationId) {
          userClearedThreadRef.current = false;
          setDirectChatTarget(null);
          directChatTargetRef.current = null;
          setActiveThreadId(res.conversationId);
          void loadConversationThread(res.conversationId, false);
        }
        setNoticeMsg(
          res.delivered
            ? `✓ 已请 SuperAgent 研判「${card.project.name}」`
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

  const { activeCards, idleCards, filteredIdleCards, actionCount } = useMemo(() => {
    const all = liveState?.projects ?? [];
    const active: ProjectDeckCard[] = [];
    const idle: ProjectDeckCard[] = [];
    const running: ProjectDeckCard[] = [];
    let actionCount = 0;

    for (const card of all) {
      const needsMedia = liveState?.mediaPending?.some((m) => m.projectId === card.project.id);
      const hasText = liveState?.textInbox?.latest.some(m => m.projectId === card.project.id);
      const needsAction = card.attentionAssessment.highlighted || needsMedia ||
        liveState?.textInbox?.latest.some(m => m.projectId === card.project.id && m.needsAction && !m.readAt);
      if (needsAction) actionCount++;
      if (filter === 'overview' || filter === 'needs_action') {
        if (needsAction) active.push(card);
        else if (filter === 'overview' && card.status === 'working') running.push(card);
      } else if (filter === 'blocked') {
        if (card.status === 'blocked' || card.status === 'stalled' || card.heartbeatOverdue) {
          active.push(card);
        }
      } else if (filter === 'audit') {
        if (card.summaryPacket.ready && card.status !== 'idle') active.push(card);
      } else if (filter === 'working') {
        if (card.status === 'working') active.push(card);
      } else if (card.status === 'idle' && !card.attentionAssessment.highlighted && !needsMedia && !hasText) {
        idle.push(card);
      } else {
        active.push(card);
      }
    }

    const q = idleSearch.trim().toLowerCase();
    const filteredIdle = q
      ? idle.filter((c) => c.project.name.toLowerCase().includes(q))
      : idle;

    return { activeCards: active.concat(running), idleCards: idle, filteredIdleCards: filteredIdle, actionCount };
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

  const resolveMasterConvId = useCallback((): string | null => {
    const pinned = liveState?.settings?.masterConversationId?.trim();
    if (pinned) return pinned;
    const threads = liveState?.superAgentThreads ?? [];
    const main = threads.find((t) => t.role === 'superagent') ?? threads[0];
    return main?.conversationId ?? null;
  }, [liveState?.settings?.masterConversationId, liveState?.superAgentThreads]);

  const sendReturnSyncSummary = useCallback(
    async (payload: {
      readonly message: string;
      readonly projectId: string;
      readonly dedupeKey: string;
      readonly masterConversationId: string | null;
    }) => {
      const bridge = bridgeRef.current;
      const masterId = payload.masterConversationId || resolveMasterConvId();
      setReturnSyncState('syncing');
      setReturnSyncMessage(null);
      setReturnSyncError(null);
      if (!bridge || !masterId) {
        setReturnSyncState('failed');
        setReturnSyncError('未找到或未绑定 SuperAgent 主控会话，请手动复制直聊摘要发送。');
        return;
      }
      try {
        const res = await bridge.sendSuperAgentMessage({
          conversationId: masterId,
          role: 'superagent',
          projectId: payload.projectId,
          message: payload.message,
          dedupeKey: payload.dedupeKey,
          enqueueOnBusy: true,
        });
        if (res.delivered) {
          setReturnSyncState('delivered');
          setReturnSyncMessage(
            res.deduplicated
              ? '直聊摘要已存在主控记录（幂等去重未重复发送）'
              : `已将直聊结果送达 SuperAgent 主控 (${masterId.slice(0, 8)})`,
          );
          await refreshLiveState();
        } else if (res.queued) {
          setReturnSyncState('pending_busy');
          setReturnSyncMessage(
            res.error || '主控正在忙碌，直聊摘要已加入 Outbox 待空闲自动投递。',
          );
          await refreshLiveState();
        } else {
          setReturnSyncState('failed');
          setReturnSyncError(res.error || '直聊摘要投递主控失败');
        }
      } catch (err) {
        setReturnSyncState('failed');
        setReturnSyncError(err instanceof Error ? err.message : String(err));
      }
    },
    [refreshLiveState, resolveMasterConvId],
  );

  const handleStartDirectChat = useCallback(
    (payload: DrawerDirectChatInput) => {
      const cid = payload.conversationId.trim();
      if (!cid) return;
      if (!directChatTargetRef.current) {
        masterThreadBackupRef.current = activeThreadIdRef.current ?? resolveMasterConvId();
      }
      const nextTarget: DirectChatTarget = {
        projectId: payload.projectId,
        projectName: payload.projectName,
        conversationId: cid,
        title: payload.title,
        enteredAtMs: Date.now(),
        sentTexts: [],
        syncKey: `ret_${cid.slice(0, 8)}_${Date.now()}`,
      };
      setReturnSyncState('idle');
      setReturnSyncMessage(null);
      setReturnSyncError(null);
      setDirectChatTarget(nextTarget);
      directChatTargetRef.current = nextTarget;
      userClearedThreadRef.current = false;
      activeThreadReqRef.current += 1;
      setActiveThread(null);
      setActiveThreadId(cid);
      activeThreadIdRef.current = cid;
      detailRequest.current++;
      setDetail(null);
      setSelectedCardKey(null);
      void loadConversationThread(cid, false);
      window.setTimeout(() => composerInputRef.current?.focus?.(), 20);
    },
    [loadConversationThread, resolveMasterConvId],
  );

  const handleSendDirectChat = useCallback(
    async (
      text: string,
      attachments?: readonly MessageAttachmentInput[],
    ): Promise<UiSendChatResult> => {
      const bridge = bridgeRef.current;
      const target = directChatTargetRef.current;
      if (!bridge || !target) {
        throw new Error('当前未进入 Worker 直聊会话');
      }
      const projCard = liveState?.projects.find((p) => p.project.id === target.projectId);
      const cid = target.conversationId.trim();
      const hasKnownConv =
        Boolean(projCard) &&
        (projCard!.activeConversations.some((c) => c.conversationId === cid) ||
          projCard!.recentConversations.some((c) => c.conversationId === cid) ||
          projCard!.turnDigest?.conversationId === cid ||
          projCard!.latestAudit?.conversationId === cid);
      const threadMissing =
        activeThread?.conversationId === cid && activeThread.fileExists === false;
      const projectListsPopulated = Boolean(
        projCard &&
          (projCard.activeConversations.length > 0 || projCard.recentConversations.length > 0),
      );
      if (
        !projCard ||
        !cid ||
        (threadMissing && !hasKnownConv) ||
        (projectListsPopulated && !hasKnownConv)
      ) {
        throw new Error(
          `目标会话 ${target.title} (${cid.slice(0, 8) || '未知'}) 已失效或已移除，已保留你的草稿与附件，请关闭后重新选择。`,
        );
      }

      const res = await bridge.sendSuperAgentMessage({
        conversationId: cid,
        projectId: target.projectId,
        message: text,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
      });
      if (res.delivered) {
        const snippet =
          text.trim().slice(0, 140) || `附带 ${attachments?.length ?? 0} 个附件`;
        setDirectChatTarget((prev) =>
          prev && prev.conversationId === cid
            ? { ...prev, sentTexts: [...prev.sentTexts, snippet] }
            : prev,
        );
        void loadConversationThread(cid, true);
        await refreshLiveState();
      }
      return res;
    },
    [activeThread, liveState?.projects, loadConversationThread, refreshLiveState],
  );

  const handleReturnToMaster = useCallback(() => {
    const captured = directChatTargetRef.current;
    const restoreConvId = masterThreadBackupRef.current ?? resolveMasterConvId();
    setDirectChatTarget(null);
    directChatTargetRef.current = null;
    userClearedThreadRef.current = false;
    activeThreadReqRef.current += 1;
    setActiveThread(null);
    setActiveThreadId(restoreConvId);
    activeThreadIdRef.current = restoreConvId;
    if (restoreConvId) {
      void loadConversationThread(restoreConvId, false);
    }
    window.setTimeout(() => composerInputRef.current?.focus?.(), 20);

    if (!captured || captured.sentTexts.length === 0) {
      lastReturnSyncRef.current = null;
      setReturnSyncState('idle');
      setReturnSyncMessage(null);
      setReturnSyncError(null);
      return;
    }

    const lines = captured.sentTexts.map((t, i) => `${i + 1}. ${t}`).join('\n');
    const summaryMsg = `[直聊返回同步] 来源项目：${captured.projectName} · Worker 会话：${captured.title} (${captured.conversationId.slice(0, 8)})\n直聊沟通内容（共 ${captured.sentTexts.length} 条）：\n${lines}`;
    const payload = {
      message: summaryMsg,
      projectId: captured.projectId,
      dedupeKey: captured.syncKey,
      masterConversationId: restoreConvId,
    };
    lastReturnSyncRef.current = payload;
    void sendReturnSyncSummary(payload);
  }, [loadConversationThread, resolveMasterConvId, sendReturnSyncSummary]);

  const handleFollowUpInMaster = useCallback(
    (payload: DrawerFollowUpInput) => {
      const tag: MasterContextTag = {
        id: `${payload.projectId}:${payload.conversationId ?? payload.ticketId ?? Date.now()}`,
        label: `${payload.projectName} › ${payload.title}`,
        contextText: `[跟进上下文：项目=${payload.projectName} (${payload.projectId})${
          payload.ticketId ? ` · 工单=${payload.ticketId}` : ''
        }${payload.conversationId ? ` · 会话=${payload.conversationId}` : ''}]`,
      };
      if (directChatTargetRef.current) handleReturnToMaster();
      setMasterContextTag(tag);
      setComposerMode('chat');
      setComposerTargetId('__superagent__');
      detailRequest.current++;
      setDetail(null);
      setSelectedCardKey(null);
      window.setTimeout(() => composerInputRef.current?.focus?.(), 20);
    },
    [handleReturnToMaster],
  );

  const handleRetryReturnSync = useCallback(() => {
    if (!lastReturnSyncRef.current) return;
    void sendReturnSyncSummary(lastReturnSyncRef.current);
  }, [sendReturnSyncSummary]);

  const handleCopyReturnSummary = useCallback(() => {
    const msg = lastReturnSyncRef.current?.message;
    if (!msg) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(msg).then(
        () => setNoticeMsg('✓ 已复制直聊返回摘要'),
        () => setNoticeMsg('剪贴板受限，请手动整理直聊摘要发给主控'),
      );
    } else {
      setNoticeMsg('当前环境不支持剪贴板写入，请手动整理直聊摘要发给主控');
    }
  }, []);

  const handleLocateDispatchLink = useCallback(
    (dl: ConversationDispatchLink) => {
      if (!dl.projectId) return;
      setFilter('all');
      if (idleCards.some((c) => c.project.id === dl.projectId)) {
        setShowIdle(true);
        setIdleSearch('');
      }
      setLocatedTarget({
        projectId: dl.projectId,
        conversationId: dl.targetConversationId ?? null,
      });
      window.setTimeout(() => {
        const workerEl = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('[data-worker-conv-id]') ?? [])
          .find(node => !!dl.targetConversationId && node.dataset.workerConvId === dl.targetConversationId);
        const projEl = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('[data-node-id]') ?? [])
          .find(node => node.dataset.nodeId === 'proj-' + dl.projectId);
        (workerEl ?? projEl)?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      }, 30);
    },
    [idleCards],
  );

  const handleFocusLinkedProject = useCallback(
    (projectId: string) => {
      if (!projectId) return;
      setFilter('all');
      if (idleCards.some((c) => c.project.id === projectId)) {
        setShowIdle(true);
        setIdleSearch('');
      }
      setSelectedCardKey(projectId);
      setLocatedTarget({ projectId, conversationId: null });
      window.setTimeout(() => {
        const el = Array.from(treeRef.current?.querySelectorAll<HTMLElement>('[data-node-id]') ?? [])
          .find(node => node.dataset.nodeId === 'proj-' + projectId);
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
      if (card.deepAuditRunning && card.status === 'review' && !card.pendingAttention) return false;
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

  // 首次收到实时态势仅建立事件 ID 基线不回放历史；后续轮询仅对新增事件触发单次有向连线动画
  useEffect(() => {
    if (!liveState) return;
    const events = liveState.recentEvents ?? [];
    if (seenEventIdsRef.current === null) {
      seenEventIdsRef.current = new Set(events.map((e) => e.id));
      return;
    }
    const fresh = events.filter((e) => !seenEventIdsRef.current!.has(e.id));
    if (fresh.length === 0) return;
    for (const ev of fresh) seenEventIdsRef.current.add(ev.id);

    const cardByProjId = new Map<string, ProjectDeckCard>();
    for (const c of liveState.projects) cardByProjId.set(c.project.id, c);

    const nextFlows: ActiveEventFlow[] = [];
    for (const ev of fresh.slice(0, 8)) {
      const pid = ev.projectId;
      if (!pid || pid === 'outside-of-project') continue;
      const card = cardByProjId.get(pid);
      const workers = card ? extractProjectWorkers(card) : [];
      const matchedWorker =
        workers.find((w) => w.conversationId && w.conversationId === ev.conversationId) ?? null;
      const targetNode = matchedWorker
        ? `worker-${pid}-${matchedWorker.key}`
        : `proj-${pid}`;

      if (ev.eventType === 'chat' || ev.eventType === 'dispatch') {
        nextFlows.push({
          id: ev.id,
          projectId: pid,
          fromId: 'hub',
          toId: targetNode,
          color: 'var(--c-blue)',
          variant: 'dispatch',
          label: '派发',
        });
      } else if (ev.eventType === 'report') {
        nextFlows.push({
          id: ev.id,
          projectId: pid,
          fromId: targetNode,
          toId: 'hub',
          color: 'var(--c-teal)',
          variant: 'report',
          label: '上报',
        });
      } else if (ev.eventType === 'audit') {
        const isRevise = ev.payload.recommendation === 'revise';
        nextFlows.push({
          id: ev.id,
          projectId: pid,
          fromId: 'audit-head',
          toId: targetNode,
          color: 'var(--c-audit)',
          variant: isRevise ? 'revise' : 'audit',
          label: isRevise ? '整改' : '复核',
        });
      } else if (ev.eventType === 'attention') {
        nextFlows.push({
          id: ev.id,
          projectId: pid,
          fromId: targetNode,
          toId: 'hub',
          color: 'var(--c-amber)',
          variant: 'alert',
          label: '待拍板',
        });
      }
    }

    if (nextFlows.length === 0) return;
    setActiveEventFlows((prev) => [...prev, ...nextFlows].slice(-12));
    const addedIds = new Set(nextFlows.map((f) => f.id));
    window.setTimeout(() => {
      setActiveEventFlows((prev) => prev.filter((f) => !addedIds.has(f.id)));
    }, 1500);
  }, [liveState]);

  const treeEdges = useMemo<TreeEdge[]>(() => {
    const edges: TreeEdge[] = [];
    activeCards.forEach((card) => {
      const isAlert =
        card.status === 'attention' ||
        card.status === 'blocked' ||
        card.status === 'stalled' ||
        card.heartbeatOverdue;
      const projId = `proj-${card.project.id}`;
      // 会话嵌在项目内，常驻连线只画到项目外沿，避免穿过正文。
      edges.push({
        fromId: 'hub',
        toId: projId,
        color: isAlert ? (card.status === 'attention' ? 'var(--c-amber)' : 'var(--c-red)') : 'var(--c-blue)',
        active: card.status === 'working',
        alert: isAlert,
      });
      const workers = extractProjectWorkers(card);

      if (card.deepAuditRunning || card.reviseStatus || (card.summaryPacket.ready && !card.latestAudit)) {
        const targetConv = card.latestAudit?.conversationId;
        const matched = targetConv ? workers.find((w) => w.conversationId === targetConv) : undefined;
        edges.push({
          fromId: 'audit-head',
          projectId: card.project.id,
          toId: matched ? `worker-${card.project.id}-${matched.key}` : projId,
          color: 'var(--c-audit)',
          active: Boolean(card.deepAuditRunning || card.reviseStatus?.status === 'sent'),
          variant: card.reviseStatus ? 'revise' : 'audit',
          label: card.reviseStatus ? '整改' : '复核',
        });
      }
    });

    for (const flow of activeEventFlows) {
      edges.push({
        projectId: flow.projectId,
        fromId: flow.fromId,
        toId: flow.toId,
        color: flow.color,
        active: true,
        eventKey: `ev-${flow.id}`,
        variant: flow.variant,
        label: flow.label,
      });
    }

    return edges;
  }, [activeCards, activeEventFlows]);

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
        <Spark />
        <strong>SuperAgent <span>Deck</span></strong>
      </div>
      <nav className="theme-switch" aria-label="界面主题">
        {([['system', '跟随系统'], ['ice', '冰晶'], ['space', '深空'], ['aurora', '极光']] as const).map(([mode, label]) => (
          <button key={mode} type="button" data-testid={`theme-${mode}`}
            aria-pressed={themeMode === mode} onClick={() => void handleThemeModeChange(mode)}>
            <Glyph name={mode} />{label}
          </button>
        ))}
      </nav>
      <div className="tree-controls">
        <button
          type="button"
          className={`btn${mediaCount > 0 ? ' topbar-alert-pill' : ''}`}
          data-testid="open-delivery-center-btn"
          onClick={() =>
            setResultView({
              item: null,
              tab: !inbox?.unread && mediaCount > 0 ? 'media' : 'all',
            })
          }
        >
          交付验收台{((inbox?.unread ?? 0) + mediaCount) > 0 ? ` · ${(inbox?.unread ?? 0) + mediaCount}` : ''}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="open-settings-btn"
          onClick={() => setSettingsOpen(true)}
        >
          模型与记忆
        </button>
        {liveState?.bridgeStatus &&
          (liveState.bridgeStatus.pendingCount > 0 ||
            liveState.bridgeStatus.failedCount > 0 ||
            liveState.bridgeStatus.circuitOpen) && (
            <button
              type="button"
              className="btn topbar-alert-pill"
              data-testid="topbar-bridge-alert"
              onClick={() => setSettingsOpen(true)}
            >
              ⚠{' '}
              {liveState.bridgeStatus.circuitOpen
                ? '事件桥已熔断'
                : liveState.bridgeStatus.failedCount > 0
                  ? `投递失败 ${liveState.bridgeStatus.failedCount}`
                  : `待补发 ${liveState.bridgeStatus.pendingCount}`}
              {liveState.bridgeStatus.failedCount > 0 && liveState.bridgeStatus.pendingCount > 0
                ? ` · 待补发 ${liveState.bridgeStatus.pendingCount}`
                : ''}
            </button>
          )}
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => handleOpenComposer()}
        >
          ＋ 派活
        </button>
        <details className="refresh-menu">
          <summary aria-label="刷新设置">{isPaused ? '已暂停' : '刷新'} ⌄</summary>
          <div className="refresh-options">
            <time className="tree-clock" title="最近同步时间">
              {formatLocalClockTime(liveState?.generatedAt)}
            </time>
            <select
              className="tree-select"
              aria-label="刷新间隔"
              value={refreshMode === 'auto' ? 'auto' : String(refreshMode)}
              onChange={(e) => {
                const val = e.target.value;
                setRefreshMode(val === 'auto' ? 'auto' : Number(val));
              }}
            >
              <option value="auto">{`智能自适应 (${effectiveRefreshSec}s)`}</option>
              <option value="2">每 2 秒刷新</option>
              <option value="5">每 5 秒刷新</option>
              <option value="15">每 15 秒刷新</option>
              <option value="30">每 30 秒刷新</option>
            </select>
            <button type="button" className="btn" onClick={() => setIsPaused((p) => !p)}>
              {isPaused ? '继续' : '暂停'}
            </button>
            <button type="button" className="btn btn-accent" onClick={() => void refreshLiveState(undefined, {forceRefresh:true})}>
              立即刷新 ↑
            </button>
          </div>
        </details>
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
              loadedThreadSigRef.current = null;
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
      directChatTarget={embedded ? directChatTarget : null}
      onSendDirectChat={embedded ? handleSendDirectChat : undefined}
      masterContextTag={embedded ? masterContextTag : null}
      onClearMasterContextTag={embedded ? () => setMasterContextTag(null) : undefined}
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
            ['overview', '概览', 0],
            ['all', `全部 (${kpis.totalProjects})`, kpis.totalProjects],
            ['needs_action', `需处理 (${actionCount})`, actionCount],
            ['blocked', `受阻/逾期 (${blockedCount})`, blockedCount],
            ['audit', `待审核 (${kpis.auditPending})`, kpis.auditPending],
            ['working', `执行中 (${kpis.working})`, kpis.working],
          ] as ReadonlyArray<readonly [FilterKey, string, number]>
        ).filter(([id, , count]) => !isGlobal || id === 'overview' || id === 'all' || count > 0 || filter === id)
      : [];

    return (
      <section
        className="tree-hub"
        data-node-id={isGlobal ? undefined : 'hub'}
        data-testid="superagent-hub"
        aria-label="SuperAgent 总控枢纽"
      >
        <div className="hub-title-row">
          <strong className="hub-title">{isGlobal ? <><Glyph name="layers" /> 调度全景</> : 'SuperAgent Deck'}</strong>
          <div className="hub-meta-actions">
            <small className="card-meta" data-testid="hub-memory-stats" title={statsTitle}>
              {kpis
                ? `${kpis.totalProjects} 项目${isGlobal ? '' : ` · 活跃 ${kpis.activeConversations}`}${
                    mem ? ` · 记忆 ${mem.totalActiveMemories}` : ''
                  }`
                : '连接中...'}
            </small>
            {surface !== 'inline' && liveState?.bridgeStatus &&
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
            {surface !== 'inline' && settings?.memoryConsent === 'granted' && (
              <button
                type="button"
                className="hub-storage-pill"
                data-testid="hub-storage-pill"
                title={`记忆库：${settings.activeDbPath}`}
                aria-label={settings.memoryStorageDir ?? '默认目录'}
                onClick={() => setSettingsOpen(true)}
              >
                存储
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
                data-filter={id}
                aria-pressed={filter === id}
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
          <button type="button" className="btn" data-testid="toggle-idle-btn"
            aria-expanded={showIdle} onClick={() => setShowIdle((prev) => !prev)}>
            {showIdle ? '▾ 收起' : '▸'} 空闲项目 ({idleCards.length})
          </button>
          {showIdle ? (
            <input type="search" className="search-input" aria-label="筛选空闲项目"
              placeholder="筛选项目…" value={idleSearch} onChange={(e) => setIdleSearch(e.target.value)} />
          ) : (
            <small className="card-meta">{kpis?.totalProjects} 个项目 · {kpis?.activeConversations} 个活跃会话</small>
          )}
        </div>
        {showIdle && filteredIdleCards.length === 0 && <p>没有匹配的空闲项目</p>}
        {showIdle && (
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
                located={locatedTarget?.projectId === card.project.id}
                locatedConversationId={
                  locatedTarget?.projectId === card.project.id
                    ? (locatedTarget.conversationId ?? null)
                    : null
                }
                branchColor={BRANCH_COLORS[idx % BRANCH_COLORS.length]}
                controlBusy={controlBusyCount > 0}
                threadLinked={linkedProjectIdSet.has(card.project.id)}
                threadFiltered={chatProjectFilter === card.project.id}
                linkedThreadTitle={linkedThreadTitle}
                onToggleThreadFilter={handleToggleThreadFilter}
                onQuickAssign={handleQuickAssign}
                onQuickReply={handleQuickReply}
                onSuperAgentTriage={(c) => void handleSuperAgentTriage(c)}
                onSelect={(c, convId) => void handleSelectCard(c, convId)}
                onControl={(action, c, note) => void handleControl(action, c, note)}
                onDeepAudit={(c, convId) => void handleDeepAudit(c, convId)}
                onSendMessage={(t) => void handleSendMessage(t)}
                onAttachContext={(l, t) => void handleAttachContext(l, t)}
                onOpenWorkspace={(p) => void handleOpenWorkspace(p)}
              />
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
        <div>{filter === 'needs_action' ? '当前没有需要你处理的事项' : filter === 'overview' ? '当前没有需处理或执行中的项目' : '当前筛选下暂无项目'}</div>
        <div className="card-meta">
          {filter === 'needs_action' || filter === 'overview'
            ? '选择「全部」查看完整工作台。'
            : idleCards.length > 0
            ? `下方折叠索引收纳了 ${idleCards.length} 个空闲项目，可随时展开查看。`
            : '派发任务或启动对话后，各项目将在此并列呈现在组织树上。'}
        </div>
      </div>
    ) : (
      <div
        className={`project-branches-grid${activeCards.length === 1 ? ' is-single' : activeCards.length === 3 ? ' is-trio' : ''}`}
        data-testid="parallel-dept-grid"
      >
        {activeCards.map((card, idx) => (
          <ProjectCard
            key={card.project.id}
            card={card}
            mediaNotice={
              <DeliveryCardSummary
                delivery={inbox?.latest.find((item) => item.projectId === card.project.id)}
                illustrated={inbox?.illustrated?.find((item) => item.projectId === card.project.id)}
                pendingMediaCount={pendingMedia
                  .filter((p) => p.projectId === card.project.id)
                  .reduce((n, p) => n + p.images + p.videos, 0)}
                resultCall={resultCall}
                showThumbnails={projectThumbnails && !isHidden}
                onMenu={setShellMenu}
                onOpenDelivery={(item, index) => {
                  setShellMenu(null);
                  setResultView({ item, index, tab: 'all' });
                }}
                onOpenMediaTab={() => {
                  setShellMenu(null);
                  setResultView({ item: null, tab: 'media', projectId: card.project.id });
                }}
              />
            }
            mediaPending={pendingMedia.some(p => p.projectId === card.project.id)}
            surface={surface}
            capabilities={capabilities}
            selected={selectedCardKey === card.project.id}
            located={locatedTarget?.projectId === card.project.id}
            locatedConversationId={
              locatedTarget?.projectId === card.project.id
                ? (locatedTarget.conversationId ?? null)
                : null
            }
            branchColor={BRANCH_COLORS[idx % BRANCH_COLORS.length]}
            controlBusy={controlBusyCount > 0}
            threadLinked={linkedProjectIdSet.has(card.project.id)}
            threadFiltered={chatProjectFilter === card.project.id}
            linkedThreadTitle={linkedThreadTitle}
            onToggleThreadFilter={handleToggleThreadFilter}
            onQuickAssign={handleQuickAssign}
            onQuickReply={handleQuickReply}
            onSuperAgentTriage={(c) => void handleSuperAgentTriage(c)}
            onSelect={(c, convId) => void handleSelectCard(c, convId)}
            onControl={(action, c, note) => void handleControl(action, c, note)}
            onDeepAudit={(c, convId) => void handleDeepAudit(c, convId)}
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
      controlBusy={controlBusyCount > 0}
      expanded={surface === 'aux_pane'}
      onSelect={(c, convId) => void handleSelectCard(c, convId)}
      onControl={(action, c, note) => void handleControl(action, c, note)}
      onSendMessage={(t) => void handleSendMessage(t)}
      onDeepAudit={(c, convId) => void handleDeepAudit(c, convId)}
    />
  );

  if (surface === 'inline') {
    const topInline = activeCards.slice(0, 5);
    return (
      <main className={rootClass}>
        {renderHubNode()}
        <MediaNotice pending={pendingMedia} open={() => setMediaProject('')} />
        {mediaProject !== null && <MediaReview call={mediaCall} projectId={mediaProject} ticketId={mediaTicket}
          close={() => { setMediaTicket(undefined); setMediaProject(null); }} refresh={refreshLiveState} />}
        <div className="project-branches-grid" style={{ marginTop: 12 }}>
          {topInline.length === 0 ? (
            <div className="card-meta">当前筛选下暂无项目。</div>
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
      {surface === 'global' && <Atmosphere />}
      {renderHeader()}
      {resultView && (
        <DeliveryCenter
          initial={resultView.item}
          initialTab={resultView.tab ?? 'all'}
          initialMediaProjectId={resultView.projectId ?? ''}
          initialAttachment={resultView.index}
          mediaPendingCount={mediaCount}
          resultCall={resultCall}
          mediaCall={mediaCall}
          thumbnails={projectThumbnails && !isHidden}
          toggleThumbnails={setProjectThumbnails}
          openFile={async (filePath) => bridgeRef.current?.openWorkspaceFolder(filePath) ?? false}
          preferredSummaryModel={liveState?.settings?.summaryModel || 'flash'}
          preferredAuditModel={liveState?.settings?.visualAuditModel || liveState?.settings?.models.auditor || 'pro'}
          autoTextSummary={liveState?.settings?.autoTextSummary !== false}
          models={liveState?.availableModels ?? []}
          refresh={refreshLiveState}
          close={() => setResultView(null)}
          onSaveSettings={async (patch) => {
            const bridge = bridgeRef.current;
            if (!bridge) throw new Error('主控未连接');
            const res = await bridge.controlSettings({ action: 'update', ...patch });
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
            await refreshLiveState();
          }}
          saveMemory={async (item, content) => {
            const bridge = bridgeRef.current;
            if (!bridge) throw new Error('主控未连接');
            await bridge.controlMemory({
              action: 'save',
              projectId: item.projectId,
              kind: 'user_note',
              title: item.title,
              content,
            });
            await refreshLiveState();
          }}
        />
      )}
      {mediaProject !== null && <MediaReview call={mediaCall} projectId={mediaProject}
        initialThumbnails={projectThumbnails} onThumbnailsChange={setProjectThumbnails}
        initialId={mediaSelection} ticketId={mediaTicket}
        close={() => { setMediaSelection(undefined); setMediaTicket(undefined); setMediaProject(null); }} refresh={refreshLiveState} />}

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
              mediaNotice={
                <DeliveryCardSummary
                  delivery={inbox?.latest[0]}
                  pendingMediaCount={mediaCount}
                  resultCall={resultCall}
                  showThumbnails={false}
                  onOpenDelivery={(item) => setResultView({ item: item ?? inbox?.latest[0] ?? null, tab: 'all' })}
                  onOpenMediaTab={() => setResultView({ item: null, tab: 'media' })}
                />
              }
              onLoadFullMessage={async (conversationId, messageId, offset) => {
                const bridge = bridgeRef.current;
                if (!bridge?.readFullMessage) return null;
                try {
                  const full = await bridge.readFullMessage({ conversationId, messageId, offset });
                  return full
                    ? {
                        text: full.text,
                        nextOffset: full.nextOffset,
                        truncated: full.truncated,
                        totalChars: full.totalChars,
                      }
                    : null;
                } catch (err) {
                  setNoticeMsg(err instanceof Error ? err.message : '无法加载完整消息');
                  return null;
                }
              }}
              onOpenMedia={async (conversationId, messageId, index, name, op) => {
                try {
                  const res = await mediaCall({ action: 'openChat', conversationId, messageId, index, name, ...(op ? { op } : {}) });
                  return res.notice;
                } catch (err) {
                  setNoticeMsg(err instanceof Error ? err.message : '无法打开本地文件');
                }
              }}
              onMediaMenu={setShellMenu}
              threads={liveState?.superAgentThreads ?? []}
              projects={liveState?.projects ?? []}
              activeThreadId={activeThreadId}
              masterConversationId={liveState?.settings?.masterConversationId ?? null}
              activeThread={activeThread}
              threadLoading={threadLoading}
              activeProjectFilter={chatProjectFilter}
              directChatTarget={directChatTarget}
              onReturnToMaster={handleReturnToMaster}
              returnSyncState={returnSyncState}
              returnSyncMessage={returnSyncMessage}
              returnSyncError={returnSyncError}
              onRetryReturnSync={handleRetryReturnSync}
              onCopyReturnSummary={handleCopyReturnSummary}
              primaryAttention={primaryAttention}
              attentionCard={attentionCard}
              decisionCards={leftDecisionCards}
              controlBusy={controlBusyCount > 0}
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
              onLocateLinkedTarget={handleLocateDispatchLink}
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
                paused={isHidden || isPaused}
              />
              {renderHubNode()}
              <div className="deck-leaders">
                <div className="chief-node" data-node-id="hub">
                  <Spark />
                  <div><strong>SuperAgent</strong>
                    <small>{!kpis ? '连接中…' : isPaused ? '已暂停刷新' :
                      kpis.activeConversations ? `${kpis.activeConversations} 个活跃会话` : '随时待命'}</small>
                  </div>
                </div>
                {renderAuditorBranch()}
              </div>
              <section className="tree-branches">
                {renderProjectBranches()}
              </section>
              {renderIdleSection()}
            </div>
          </section>
        </main>
      )}

      <footer
        className={`tree-footer${footerExpanded ? ' is-expanded' : ' is-collapsed'}`}
        data-testid="report-feed"
      >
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
        {feedItems.length > 1 && (
          <button
            type="button"
            className="btn btn-compact"
            data-testid="footer-feed-toggle"
            onClick={() => setFooterExpanded((prev) => !prev)}
          >
            {footerExpanded ? '收起记录' : `展开记录 (${feedItems.length})`}
          </button>
        )}
        <small className="card-meta">点击「查看对照」核验轨迹 · 未就绪自动拦截</small>
      </footer>

      {deepAuditPicker && (
        <div className="drawer-backdrop" onClick={() => setDeepAuditPicker(null)}>
          <aside
            className="detail-drawer"
            data-testid="deep-audit-picker"
            aria-label="选择要深度复核的目标会话"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="card-head">
              <strong>选择独立二审目标会话 · {deepAuditPicker.card.project.name}</strong>
              <button type="button" className="btn btn-compact" onClick={() => setDeepAuditPicker(null)}>
                取消
              </button>
            </div>
            <div className="card-meta" style={{ marginTop: 6 }}>
              该项目当前有 {deepAuditPicker.candidates.length} 个候选会话，请选择具体要复核的一条（不猜第一条）：
            </div>
            <div className="deep-audit-picker-list">
              {deepAuditPicker.candidates.map((cand) => (
                <button
                  key={cand.conversationId}
                  type="button"
                  className="deep-audit-pick-btn"
                  data-testid={`deep-audit-pick-${cand.conversationId}`}
                  onClick={() => void handleDeepAudit(deepAuditPicker.card, cand.conversationId)}
                >
                  <strong>{cand.title}</strong>
                  <span className="card-meta mono">
                    {cand.conversationId} {cand.isRunning ? '· [运行中]' : '· [空闲]'}
                  </span>
                </button>
              ))}
            </div>
          </aside>
        </div>
      )}

      {(detail || detailLoading) && (
        <DetailDrawer
          detail={detail}
          loading={detailLoading}
          controlBusy={controlBusyCount > 0}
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
            detailRequest.current += 1;
            setDetailLoading(false);
            setDetail(null);
            setSelectedCardKey(null);
          }}
          onControl={(action, note) => void handleControl(action, null, note, {
            ticketId: detail?.ticket?.id,
            conversationId: action === 'ack' || action === 'reaudit' || action === 'deep_audit'
              ? detail?.selectedConversationId ?? undefined : undefined,
          })}
          onMemoryControl={handleMemoryControl}
          onQuickReply={handleQuickReply}
          onSuperAgentTriage={
            selectedDetailCard ? () => void handleSuperAgentTriage(selectedDetailCard, detail?.selectedConversationId ?? undefined) : undefined
          }
          onDeepAudit={
            selectedDetailCard
              ? (convId) => void handleDeepAudit(selectedDetailCard, convId)
              : undefined
          }
          onFollowUpInMaster={handleFollowUpInMaster}
          onStartDirectChat={handleStartDirectChat}
        />
      )}

      {liveState?.settings && (
        <SettingsModal
          open={settingsOpen}
          settings={liveState.settings}
          memoryStats={liveState.memoryStats}
          bridgeStatus={liveState.bridgeStatus}
          teamMemoryStatus={liveState.teamMemoryStatus ?? teamMemoryStatus}
          teamMemoryEffective={liveState.teamMemoryEffective}
          availableModels={liveState.availableModels ?? []}
          busy={settingsBusy}
          onClose={() => setSettingsOpen(false)}
          onSave={handleSettingsControl}
          onThemeModeChange={handleThemeModeChange}
          onFlushBridge={handleFlushBridge}
          onBridgeControl={handleBridgeControl}
        />
      )}
      <MediaContextMenu
        menu={shellMenu}
        close={() => setShellMenu(null)}
        onDone={showMediaToast}
        onError={(msg) => setNoticeMsg(msg)}
      />
      {mediaToast && (
        <div className="media-toast" role="status">
          {mediaToast}
        </div>
      )}
    </div>
  );
};
