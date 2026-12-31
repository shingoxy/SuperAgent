// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assessProjectForSuperAgent,
  buildSuperAgentBrief,
  computePipelineSteps,
  evaluateSummaryPacket,
} from '../../src/core/state-machine.js';
import type {
  AuditRecord,
  BridgeDeliveryRecord,
  ConversationThreadPayload,
  DeckLiveState,
  LiveActionSnapshot,
  ProjectDeckCard,
  ProjectStatus,
  ReportRecord,
  TicketDetailPayload,
  TicketRecord,
} from '../../src/core/types.js';
import { App, computeAdaptiveRefreshSec } from '../../src/ui/App';
import { applyDeckThemeSelection, applyThemeContext } from '../../src/ui/bridge';
import { formatLocalClockTime } from '../../src/ui/time';
import type {
  DeckBridge,
  DeckSurface,
  HostCapabilitiesSummary,
  UiBridgeControlInput,
  UiBridgeControlResult,
  UiDispatchTicketInput,
  UiDispatchTicketResult,
  UiMemoryControlInput,
  UiMemoryControlResult,
  UiSendChatInput,
  UiSendChatResult,
  UiRoutePreviewInput,
  UiRoutePreviewResult,
  UiSettingsControlInput,
  UiSettingsControlResult,
} from '../../src/ui/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface MakeCardOptions {
  readonly withAudit?: boolean;
  readonly progressPct?: number | null;
  readonly heartbeatOverdue?: boolean;
  readonly secondsSinceWorkerReport?: number | null;
}

function makeCard(
  id: string,
  name: string,
  status: ProjectStatus,
  opts: MakeCardOptions = {},
): ProjectDeckCard {
  const withAudit = opts.withAudit ?? status === 'review';
  const progressPct = opts.progressPct ?? (status === 'working' ? 45 : status === 'review' ? 100 : null);
  const heartbeatOverdue = opts.heartbeatOverdue ?? false;
  const secondsSinceWorkerReport = opts.secondsSinceWorkerReport ?? (status === 'working' ? 60 : null);

  const activeTicket: TicketRecord | null =
    status === 'idle'
      ? null
      : {
          id: `tkt_${id}`,
          projectId: id,
          projectName: name,
          title: `${name} 任务`,
          goal: '完成离线测试',
          stage:
            status === 'attention'
              ? 'person/attention'
              : status === 'blocked'
                ? 'person/blocked'
                : status === 'review'
                  ? 'person/review'
                  : 'working/active',
          priority: 0,
          pinned: false,
          heartbeatIntervalSec: 300,
          activeAssignmentId: `asg_${id}`,
          createdAt: '2026-12-13T02:00:00Z',
          updatedAt: '2026-12-13T02:05:00Z',
        };

  const pendingAttention =
    status === 'attention'
      ? {
          id: `att_${id}`,
          ticketId: `tkt_${id}`,
          conversationId: `conv_${id}`,
          question: '是否合并 PR？',
          options: ['立即合并', '先保留'],
          status: 'pending' as const,
          resolution: null,
          createdAt: '2026-12-13T02:04:00Z',
          resolvedAt: null,
        }
      : null;

  const latestReport: ReportRecord | null =
    status === 'review'
      ? {
          id: `rpt_${id}`,
          ticketId: `tkt_${id}`,
          assignmentId: `asg_${id}`,
          conversationId: `conv_${id}`,
          kind: 'ready',
          summary: `${name} 已完成修改与离线测试`,
          progressPct: 100,
          nextStep: '等待独立审核官交叉对拍',
          verifiedOffline: ['pnpm test pass'],
          pendingExternal: ['真机视觉验证'],
          source: 'worker_tool',
          createdAt: '2026-12-13T02:04:30Z',
        }
      : status === 'working' && progressPct !== null
        ? {
            id: `rpt_${id}`,
            ticketId: `tkt_${id}`,
            assignmentId: `asg_${id}`,
            conversationId: `conv_${id}`,
            kind: 'progress',
            summary: `${name} 进度 ${progressPct}%`,
            progressPct,
            nextStep: '执行下一批回归测试',
            verifiedOffline: [],
            pendingExternal: [],
            source: 'worker_tool',
            createdAt: '2026-12-13T02:04:00Z',
          }
        : null;

  const latestAudit: AuditRecord | null = withAudit
    ? {
        id: `aud_${id}`,
        ticketId: `tkt_${id}`,
        conversationId: `conv_${id}`,
        verdict: 'pass_offline',
        evidence: {
          conversationId: `conv_${id}`,
          fileExists: true,
          totalSteps: 5,
          lastStepIndex: 4,
          commands: [],
          modifiedFiles: [],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '',
          lastAssistantReply: '',
          claimRisks: [],
          suggestedVerdict: 'pass_offline',
        },
        notes: 'ok',
        auditedAt: '2026-12-13T02:05:00Z',
      }
    : null;

  const liveSnapshots: LiveActionSnapshot[] =
    status === 'working' || status === 'stalled'
      ? [
          {
            conversationId: `conv_${id}`,
            stepIndex: 3,
            stepType: 'GENERIC',
            toolName: 'run_command',
            summary: '运行命令: pnpm test',
            status: 'DONE',
            lastStepAt: '2026-12-13T02:05:00Z',
            lastStepMs: Date.now() - 200_000,
            inputTokens: 100,
            cacheReadTokens: 0,
            outputTokens: 50,
            model: 'gemini-4-neon',
            isStalled: status === 'stalled',
            silentSeconds: status === 'stalled' ? 210 : 5,
          },
        ]
      : [];

  const summaryPacket = evaluateSummaryPacket({
    ticket: activeTicket,
    status,
    reports: latestReport ? [latestReport] : [],
    liveSnapshot: liveSnapshots[0] ?? null,
    recentConversation: null,
  });

  const pipelineSteps = computePipelineSteps({
    status,
    summaryPacket,
    latestAudit,
    ticket: activeTicket,
  });

  const attentionAssessment = assessProjectForSuperAgent({
    status,
    ticket: activeTicket,
    pendingAttention,
    summaryPacket,
    latestAudit,
    liveSnapshot: liveSnapshots[0] ?? null,
    heartbeatOverdue,
    secondsSinceWorkerReport,
  });

  return {
    project: {
      id,
      name,
      folderPaths: [`E:\\Projects\\${name}`],
      folderUris: [`file:///e%3A/Projects/${name}`],
      isSystem: false,
      isOutsideProject: false,
    },
    status,
    pinned: false,
    activeTicket,
    tickets: [],
    pendingAttention,
    latestReport,
    latestAudit,
    activeConversations: [],
    recentConversations: [],
    liveSnapshots,
    lastActivityMs: Date.now(),
    lastActivityAt: '2026-12-13T02:05:00Z',
    summaryPacket,
    pipelineSteps,
    attentionAssessment,
    lastWorkerReportAt: latestReport?.createdAt ?? null,
    secondsSinceWorkerReport,
    heartbeatOverdue,
    progressPct,
  };
}

function makeMockState(cards: ProjectDeckCard[], viewHint?: DeckSurface): DeckLiveState {
  const superAgentBrief = buildSuperAgentBrief(cards);
  return {
    generatedAt: '2026-12-13T02:05:00Z',
    viewHint,
    runtimeEnv: { hasLsAddress: true, hasCsrfToken: true },
    kpis: {
      attention: cards.filter((c) => c.status === 'attention').length,
      blockedOrStalled: cards.filter((c) => c.status === 'blocked' || c.status === 'stalled').length,
      review: cards.filter((c) => c.status === 'review').length,
      working: cards.filter((c) => c.status === 'working').length,
      idleProjects: cards.filter((c) => c.status === 'idle').length,
      totalProjects: cards.length,
      activeConversations: 1,
      needsMyAction: superAgentBrief.actionItems.length,
      auditPending: superAgentBrief.auditInboxCount,
      reportOverdue: superAgentBrief.overdueCount,
    },
    superAgentBrief,
    memoryStats: {
      totalActiveMemories: 4,
      projectBriefCount: 2,
      indexedSessionsCount: 3,
      codexRolloutsCount: 1,
      lastSyncAt: '2026-12-13T02:05:00Z',
    },
    settings: {
      memoryConsent: 'granted',
      memoryConsentAt: '2026-12-13T02:00:00Z',
      memoryStorageDir: null,
      activeDbPath: 'C:\\mock\\plugin_data\\superagent.db',
      defaultDbPath: 'C:\\mock\\plugin_data\\superagent.db',
      models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
    },
    availableModels: [
      { id: 'pro', label: 'Pro 旗舰推理 (pro)', tier: 'alias', remainingPct: null },
      { id: 'flash', label: 'Flash 快速均衡 (flash)', tier: 'alias', remainingPct: null },
      { id: 'flash_lite', label: 'Flash Lite 轻量 (flash_lite)', tier: 'alias', remainingPct: null },
      { id: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon (High)', tier: 'catalog', remainingPct: 33 },
    ],
    attentionQueue: cards.flatMap((c) => (c.pendingAttention ? [c.pendingAttention] : [])),
    projects: cards,
    recentEvents: [],
  };
}

function setNativeValue(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement
        ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}

function createMockBridge(opts: {
  capabilities: HostCapabilitiesSummary;
  surfaceHint: DeckSurface;
  state: DeckLiveState;
  detail?: TicketDetailPayload;
  threadById?: Readonly<Record<string, ConversationThreadPayload>>;
  getTicketDetailImpl?: (params: {
    readonly ticketId?: string;
    readonly conversationId?: string;
    readonly projectId?: string;
  }) => Promise<TicketDetailPayload>;
  getConversationThreadImpl?: (params: {
    readonly conversationId: string;
  }) => Promise<ConversationThreadPayload>;
  dispatchTicketImpl?: (params: UiDispatchTicketInput) => Promise<UiDispatchTicketResult>;
  sendSuperAgentMessageImpl?: (params: UiSendChatInput) => Promise<UiSendChatResult>;
  getLiveStateImpl?: () => Promise<DeckLiveState>;
  controlBridgeImpl?: (params: UiBridgeControlInput) => Promise<UiBridgeControlResult>;
}) {
  const sendMessageToAgent = vi.fn(async () => true);
  const attachContextToAgent = vi.fn(async () => true);
  const controlTicket = vi.fn(async () => ({}));
  const controlMemory = vi.fn(
    async (_params: UiMemoryControlInput): Promise<UiMemoryControlResult> => ({
      stats: {
        totalActiveMemories: 5,
        projectBriefCount: 2,
        indexedSessionsCount: 3,
        codexRolloutsCount: 1,
        lastSyncAt: '2026-12-13T02:06:00Z',
      },
    }),
  );
  let currentSettings = opts.state.settings;
  const controlSettings = vi.fn(
    async (params: UiSettingsControlInput): Promise<UiSettingsControlResult> => {
      const nextSettings = {
        memoryConsent: (
          params.action === 'grant_memory_consent'
            ? 'granted'
            : params.action === 'decline_memory_consent'
              ? 'declined'
              : (currentSettings?.memoryConsent ?? 'granted')
        ) as 'pending' | 'granted' | 'declined',
        memoryConsentAt: '2026-12-13T02:06:00Z',
        memoryStorageDir:
          params.memoryStorageDir !== undefined
            ? params.memoryStorageDir || null
            : (currentSettings?.memoryStorageDir ?? null),
        activeDbPath:
          (params.memoryStorageDir !== undefined
            ? params.memoryStorageDir || null
            : (currentSettings?.memoryStorageDir ?? null))
            ? `${params.memoryStorageDir ?? currentSettings?.memoryStorageDir}\\superagent.db`
            : 'C:\\mock\\plugin_data\\superagent.db',
        defaultDbPath: 'C:\\mock\\plugin_data\\superagent.db',
        ...(params.masterConversationId !== undefined
          ? { masterConversationId: params.masterConversationId }
          : currentSettings?.masterConversationId !== undefined
            ? { masterConversationId: currentSettings.masterConversationId }
            : {}),
        ...(typeof params.autoLlmAudit === 'boolean'
          ? { autoLlmAudit: params.autoLlmAudit }
          : currentSettings?.autoLlmAudit !== undefined
            ? { autoLlmAudit: currentSettings.autoLlmAudit }
            : {}),
        ...(params.autoAuditPolicy !== undefined
          ? {
              autoAuditPolicy: params.autoAuditPolicy,
              autoLlmAudit: params.autoAuditPolicy !== 'off',
            }
          : currentSettings?.autoAuditPolicy !== undefined
            ? { autoAuditPolicy: currentSettings.autoAuditPolicy }
            : {}),
        ...(typeof params.maxAutoAuditsPerHour === 'number'
          ? { maxAutoAuditsPerHour: params.maxAutoAuditsPerHour }
          : currentSettings?.maxAutoAuditsPerHour !== undefined
            ? { maxAutoAuditsPerHour: currentSettings.maxAutoAuditsPerHour }
            : {}),
        ...(typeof params.watcherEnabled === 'boolean'
          ? { watcherEnabled: params.watcherEnabled }
          : currentSettings?.watcherEnabled !== undefined
            ? { watcherEnabled: currentSettings.watcherEnabled }
            : {}),
        ...(params.auditorCleanupPolicy !== undefined
          ? { auditorCleanupPolicy: params.auditorCleanupPolicy }
          : currentSettings?.auditorCleanupPolicy !== undefined
            ? { auditorCleanupPolicy: currentSettings.auditorCleanupPolicy }
            : {}),
        ...(params.themeMode !== undefined
          ? { themeMode: params.themeMode }
          : currentSettings?.themeMode !== undefined
            ? { themeMode: currentSettings.themeMode }
            : {}),
        models: {
          superagent: params.models?.superagent ?? currentSettings?.models.superagent ?? 'pro',
          worker: params.models?.worker ?? currentSettings?.models.worker ?? 'flash',
          auditor: params.models?.auditor ?? currentSettings?.models.auditor ?? 'pro',
        },
      };
      currentSettings = nextSettings;
      return {
        settings: nextSettings,
        availableModels: opts.state.availableModels,
        migratedDb: Boolean(params.memoryStorageDir),
        syncReport: {
          syncedAt: '2026-12-13T02:06:00Z',
          projectsScanned: 24,
          sessionsIndexed: 78,
          briefsUpdated: 21,
          codexFilesScanned: 46,
          codexRolloutsSaved: 46,
        },
        stats: opts.state.memoryStats,
      };
    },
  );
  const sendSuperAgentMessage = vi.fn(
    opts.sendSuperAgentMessageImpl ??
      (async (params: UiSendChatInput): Promise<UiSendChatResult> =>
        params.conversationId
          ? {
              mode: 'sent_existing',
              conversationId: params.conversationId,
              delivered: true,
              lsSource: 'daemon_hub',
            }
          : {
              mode: 'created_conversation',
              conversationId: 'conv-chat-ui-1',
              delivered: true,
              title: params.message.slice(0, 20),
              lsSource: 'daemon_hub',
            }),
  );
  const dispatchTicket = vi.fn(
    opts.dispatchTicketImpl ??
      (async (params: UiDispatchTicketInput): Promise<UiDispatchTicketResult> => ({
        mode: params.bindTicketId ? 'bound' : 'direct_rpc',
        ticket: {
          id: params.bindTicketId ?? 'tkt_ui_1',
          projectId: params.projectId ?? 'outside-of-project',
          projectName: params.projectId === 'p_wrk' ? 'ProjWorking' : '跨项目统筹',
          title: params.title ?? 'UI 任务',
          goal: params.prompt ?? '',
          stage: 'working/active',
          priority: 0,
          pinned: Boolean(params.pinned),
          heartbeatIntervalSec: (params.heartbeatIntervalMin ?? 5) * 60,
          activeAssignmentId: 'asg_ui_1',
          createdAt: '2026-12-13T02:05:00Z',
          updatedAt: '2026-12-13T02:05:00Z',
        },
        conversationId: params.conversationId ?? 'conv-ui-1',
        project: opts.state.projects[0]?.project ?? {
          id: 'outside-of-project',
          name: '跨项目统筹',
          folderPaths: [],
          folderUris: [],
          isSystem: true,
          isOutsideProject: true,
        },
      })),
  );
  const getTicketDetail = vi.fn(
    opts.getTicketDetailImpl ??
      (async (): Promise<TicketDetailPayload> =>
        opts.detail ?? {
        ticket: opts.state.projects[0]?.activeTicket ?? null,
        project: opts.state.projects[0]?.project ?? null,
        assignments: [],
        reports: [],
        attentions: [],
        audits: [],
        events: [],
        liveSnapshots: [],
        evidence: {
          conversationId: 'conv_1',
          fileExists: true,
          totalSteps: 4,
          lastStepIndex: 3,
          commands: [
            {
              stepIndex: 2,
              toolName: 'run_command',
              command: 'pnpm test',
              summary: 'Run unit tests',
              exitCode: 0,
              status: 'DONE',
              isError: false,
              truncated: false,
              createdAt: '2026-12-13T02:05:00Z',
              outputPreview: 'all passed',
            },
          ],
          modifiedFiles: ['src/index.ts'],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: 'test',
          lastAssistantReply: '已测试通过',
          claimRisks: ['模拟风险提示：请核验真机'],
          suggestedVerdict: 'pass_with_pending',
        },
        conversations: [],
        summaryPacket: opts.state.projects[0]?.summaryPacket ?? null,
        turnDigest: opts.state.projects[0]?.turnDigest ?? null,
        memories: [
          {
            id: 'mem_demo_1',
            projectId: opts.state.projects[0]?.project.id ?? 'p_wrk',
            projectName: opts.state.projects[0]?.project.name ?? 'ProjWorking',
            kind: 'constraint',
            factKey: 'hw:policy',
            title: '仅离线构建',
            content: '板卡暂未接电，禁止运行实机硬件校准',
            verificationTier: 'user_stated',
            status: 'active',
            sourceType: 'user_deck',
            sourceConversationId: null,
            sourceRef: null,
            evidence: '',
            supersedesId: null,
            createdAt: '2026-12-13T02:00:00Z',
            updatedAt: '2026-12-13T02:05:00Z',
          },
        ],
        catalogSessions: [
          {
            conversationId: 'conv-cat-1',
            projectId: opts.state.projects[0]?.project.id ?? 'p_wrk',
            projectName: opts.state.projects[0]?.project.name ?? 'ProjWorking',
            title: '修复 Hall PGA 灵敏度',
            preview: '离线仿真与编译已验证',
            status: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: 8,
            lastModifiedTime: '2026-12-13T02:00:00Z',
            lastModifiedMs: 1797127200000,
            notFullyIdle: false,
            topics: ['Hall', 'PGA'],
            indexedAt: '2026-12-13T02:05:00Z',
          },
        ],
      }),
  );

  const getConversationThread = vi.fn(
    opts.getConversationThreadImpl ??
      (async (params: { readonly conversationId: string }): Promise<ConversationThreadPayload> => {
      const hit = opts.threadById?.[params.conversationId];
      if (hit) return hit;
      return {
        conversationId: params.conversationId,
        title: `会话 ${params.conversationId.slice(0, 8)}`,
        role: 'superagent',
        primaryProjectId: null,
        primaryProjectName: null,
        linkedProjectIds: [],
        linkedProjectNames: [],
        isRunning: false,
        fileExists: true,
        turnCount: 0,
        messages: [],
        dispatchLinks: [],
      };
    }),
  );

  let currentBridgeStatus = opts.state.bridgeStatus;
  const controlBridge = vi.fn(
    async (params: UiBridgeControlInput): Promise<UiBridgeControlResult> => {
      if (opts.controlBridgeImpl) {
        return opts.controlBridgeImpl(params);
      }
      const base = currentBridgeStatus ?? {
        enabled: currentSettings?.watcherEnabled !== false,
        leaseHeld: false,
        masterConversationId: currentSettings?.masterConversationId ?? null,
        pendingCount: 0,
        failedCount: 0,
        sentLastHour: 0,
        maxWakeupsPerHour: 20,
        circuitOpen: false,
        lastError: null,
      };
      const next =
        params.action === 'flush'
          ? { ...base, pendingCount: 0 }
          : params.action === 'set_enabled' && typeof params.enabled === 'boolean'
            ? { ...base, enabled: params.enabled }
            : base;
      currentBridgeStatus = next;
      return {
        bridgeStatus: next,
        policy: {
          notifyWorkerOnResolve: true,
          wakeOnAttention: true,
          wakeOnStalled: true,
          wakeOnAuditHighRisk: true,
          wakeOnWorkerReady: false,
          wakeOnReportOverdue: false,
          coalesceWindowSec: 10,
          cooldownSec: 30,
          maxWakeupsPerHour: next.maxWakeupsPerHour,
          pollIntervalSec: 6,
        },
        deliveries: [],
      };
    },
  );

  const previewRoute = vi.fn(
    async (params: UiRoutePreviewInput): Promise<UiRoutePreviewResult> => ({
      route: {
        query: params.query,
        confidence: 'high',
        ambiguityReason: null,
        safeIdleConversationId: 'conv-idle-route-1',
        candidates: [
          {
            projectId: opts.state.projects[0]?.project.id ?? 'p_wrk',
            projectName: opts.state.projects[0]?.project.name ?? 'ProjWorking',
            score: 95,
            reasons: [`直接命中 ${opts.state.projects[0]?.project.name ?? 'ProjWorking'}`],
            activeConversationIds: [],
            idleConversationIds: ['conv-idle-route-1'],
            runningCount: 0,
            openTicketCount: 0,
            safeIdleConversationId: 'conv-idle-route-1',
          },
        ],
      },
    }),
  );

  const bridge: DeckBridge = {
    connect: async () => ({ capabilities: opts.capabilities, surfaceHint: opts.surfaceHint }),
    disconnect: () => {},
    getLiveState:
      opts.getLiveStateImpl ??
      (async () => ({
        ...opts.state,
        settings: currentSettings,
        ...(currentBridgeStatus ? { bridgeStatus: currentBridgeStatus } : {}),
      })),
    getTicketDetail,
    getConversationThread,
    controlTicket,
    dispatchTicket,
    sendSuperAgentMessage,
    controlMemory,
    controlSettings,
    controlBridge,
    previewRoute,
    sendMessageToAgent,
    attachContextToAgent,
    openWorkspaceFolder: async () => true,
  };

  return {
    bridge,
    sendMessageToAgent,
    attachContextToAgent,
    controlTicket,
    dispatchTicket,
    sendSuperAgentMessage,
    controlMemory,
    controlSettings,
    controlBridge,
    previewRoute,
    getTicketDetail,
    getConversationThread,
  };
}

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

describe('SuperAgent Deck UI', () => {
  it.each(['completed', 'stopped', 'dropped', 'working/queued', 'person/review'] as const)(
    'targets the current conversation or open ticket for audit and default detail (%s)',
    async stage => {
      const base = makeCard('p_target', 'Target', 'review', { withAudit: false });
      const ticket = { ...base.activeTicket!, stage, activeAssignmentId: stage === 'working/queued' ? null : 'asg' };
      const bound = stage === 'person/review';
      const open = bound || stage === 'working/queued';
      const card: ProjectDeckCard = {
        ...base, activeTicket: ticket, tickets: [ticket], latestReport: null, liveSnapshots: [],
        ticketConversations: bound ? [{ ticketId: ticket.id, conversationId: 'bound' }] : [],
        turnDigest: {
          conversationId: 'new', title: '当前普通会话', whatGenerated: '本轮产出', actionNeeded: '确认',
          needsUserAction: true, modifiedFilesCount: 0, commandsCount: 0, finishedAt: ticket.updatedAt, acknowledged: false,
        },
      };
      const state = makeMockState([card], 'global');
      const mock = createMockBridge({
        state, surfaceHint: 'global',
        capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      });
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
      });
      const click = async (label: string) => {
        const btn = Array.from(container!.querySelectorAll<HTMLButtonElement>('.audit-item button'))
          .find(b => b.textContent?.trim() === label);
        expect(btn).toBeDefined();
        await act(async () => { btn!.click(); });
      };
      const expected = {
        ticketId: open ? ticket.id : undefined,
        conversationId: bound ? 'bound' : open ? undefined : 'new',
      };
      await click('执行对拍审核');
      await click('对照');
      expect(mock.controlTicket).toHaveBeenCalledWith(expect.objectContaining({ action: 'reaudit', ...expected }));
      expect(mock.getTicketDetail).toHaveBeenCalledWith(expect.objectContaining({ projectId: card.project.id, ...expected }));
    },
  );

  async function showFullWorkspace() {
    expect(container!.querySelector('.filter-pill.is-active')?.textContent).toContain('概览');
    const all = [...container!.querySelectorAll<HTMLButtonElement>('.filter-pill')]
      .find(b => b.textContent?.includes('全部'));
    await act(async () => { all!.click(); });
    expect(container!.querySelector('.filter-pill.is-active')?.textContent).toContain('全部');
  }

  it('hides conversation buttons in global surface and enables them in aux_pane', async () => {
    const cards = [makeCard('p1', 'DemoProject', 'working')];
    const state = makeMockState(cards, 'global');

    // 1) global 视图：canMessage=false, canUpdateContext=false
    const globalMock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => globalMock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    expect(container.querySelector('.fx-working')).not.toBeNull();
    expect(container.querySelector('[data-testid="empty-active-state"]')).toBeNull();
    await showFullWorkspace();

    expect(container.textContent).not.toContain('发给 SuperAgent 二审');
    expect(container.textContent).not.toContain('附加为上下文');
    expect(container.querySelector('.fx-working')).not.toBeNull();
    expect(container.querySelector('[data-testid="parallel-dept-grid"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="auditor-column"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="task-composer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-send-chat-btn"]')).toBeNull();

    // 2) aux_pane 视图：展示分段标签，开启消息与上下文按钮及「发到当前对话」按钮
    const auxState = makeMockState(cards, 'aux_pane');
    const auxMock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: true, canUpdateContext: true },
      surfaceHint: 'aux_pane',
      state: auxState,
    });

    await act(async () => {
      root!.render(
        <App
          bridgeFactory={() => auxMock.bridge}
          initialState={auxState}
          initialSurface="aux_pane"
          initialCapabilities={{ canCallTools: true, canMessage: true, canUpdateContext: true }}
          pollIntervalMs={0}
        />,
      );
    });

    expect(container.querySelector('.aux-tabs')).not.toBeNull();
    const sendChatBtn = container.querySelector('[data-testid="composer-send-chat-btn"]') as HTMLButtonElement;
    expect(sendChatBtn).not.toBeNull();

    const promptInput = container.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(promptInput, '今天先把背景情况给你同步一下');
    });
    await act(async () => {
      sendChatBtn.click();
    });
    expect(auxMock.sendMessageToAgent).toHaveBeenCalledWith('今天先把背景情况给你同步一下');
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已将消息发送给当前 SuperAgent 对话',
    );

    const dispatchTab = container.querySelector('[data-testid="composer-mode-dispatch"]') as HTMLButtonElement;
    await act(async () => {
      dispatchTab.click();
    });
    await act(async () => {
      setNativeValue(promptInput, '梳理今天所有告警项目并给出排查建议');
    });
    await act(async () => {
      sendChatBtn.click();
    });
    expect(auxMock.sendMessageToAgent).toHaveBeenCalledWith(
      expect.stringContaining('/superagent 请统筹处理以下任务'),
    );

    const msgBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('发给 SuperAgent 二审'),
    );
    const ctxBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('附加为上下文'),
    );
    expect(msgBtn).toBeDefined();
    expect(ctxBtn).toBeDefined();

    await act(async () => {
      msgBtn!.click();
      ctxBtn!.click();
    });
    expect(auxMock.sendMessageToAgent).toHaveBeenCalledTimes(3);
    expect(auxMock.attachContextToAgent).toHaveBeenCalledTimes(1);
  });

  it('renders org-chart layers, summary gate, auditor inbox, heartbeat alerts, and pauses when hidden', async () => {
    const cards: ProjectDeckCard[] = [
      makeCard('p_att', 'ProjAttention', 'attention'),
      makeCard('p_blk', 'ProjBlocked', 'blocked'),
      makeCard('p_stl', 'ProjStalled', 'stalled'),
      makeCard('p_rev', 'ProjReview', 'review'),
      makeCard('p_inbox', 'ProjInbox', 'review', { withAudit: false }),
      makeCard('p_wrk', 'ProjWorking', 'working', {
        progressPct: 60,
        heartbeatOverdue: true,
        secondsSinceWorkerReport: 480,
      }),
    ];
    for (let i = 0; i < 20; i += 1) {
      cards.push(makeCard(`idle_${i}`, `IdleProj_${i}`, 'idle'));
    }

    const state = makeMockState(cards, 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    expect(container.querySelector('.fx-attention')).not.toBeNull();
    expect(container.querySelector('.fx-blocked')).not.toBeNull();
    expect(container.querySelector('.fx-stalled')).not.toBeNull();
    expect(container.querySelector('.fx-review')).not.toBeNull();
    expect(container.querySelector('.fx-working')).not.toBeNull();
    expect(container.textContent).toContain('执行待查');
    expect(container.textContent).not.toContain('静默卡死');

    // 汇报树骨架（Hub 置顶 / 无冗余负责人卡片 / SVG 连线 / Worker 子卡与 4 段进度条 / 底部最新上报）
    expect(container.querySelector('[data-testid="owner-node"]')).toBeNull();
    expect(container.querySelector('[data-testid="superagent-hub"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="org-tree-links"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="report-feed"]')?.textContent).toContain('最新上报');
    expect(container.querySelectorAll('.worker-node').length).toBeGreaterThanOrEqual(5);
    expect(container.querySelector('.step-track')?.querySelectorAll('.seg')).toHaveLength(4);

    // Hub 内联待拍板卡片（.hub-question）统一汇流到左侧决策队列中直接拍板恢复
    const leftChatPane = container.querySelector('[data-testid="superagent-chat-pane"]');
    const hubDecisionBox = leftChatPane?.querySelector('[data-testid="hub-decision-box"]');
    expect(hubDecisionBox?.textContent).toContain('是否合并 PR？');
    const hubApproveBtn = [...(hubDecisionBox?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('立即合并'),
    )!;
    expect(hubApproveBtn).toBeDefined();
    await act(async () => {
      hubApproveBtn.click();
    });
    expect(mock.controlTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'resume',
        ticketId: 'tkt_p_att',
        attentionId: 'att_p_att',
        note: '立即合并',
      }),
    );

    // 左侧统一裁决队列 + 右侧心跳逾期指示 + 右翼审核门禁与收件箱
    expect(container.querySelector('[data-testid="left-decision-queue"]')).not.toBeNull();
    expect(
      container
        .querySelector('[data-testid="superagent-hub"]')
        ?.querySelector('[data-testid="hub-decision-box"]'),
    ).toBeNull();
    expect(container.querySelector('[data-testid="heartbeat-indicator"]')?.textContent).toContain(
      '汇报已逾期',
    );
    expect(container.querySelector('[data-testid="audit-gate-notice"]')?.textContent).toContain(
      'ProjWorking',
    );
    const auditorBtn = [
      ...(container.querySelector('[data-testid="auditor-column"]')?.querySelectorAll('button') ?? []),
    ].find((b) => b.textContent?.includes('执行对拍审核'));
    expect(auditorBtn).toBeDefined();
    await act(async () => {
      auditorBtn!.click();
    });
    expect(mock.controlTicket).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'reaudit', ticketId: 'tkt_p_inbox' }),
    );

    // 全局 Hub 保持极简双行，不渲染冗余综述与重复门禁提示
    const hubEl = container.querySelector('[data-testid="superagent-hub"]');
    expect(hubEl?.querySelector('.hub-stats')).toBeNull();
    expect(hubEl?.querySelector('.hub-verdict')).toBeNull();

    // 「执行中」筛选胶囊与顶部「暂停/继续」按钮交互
    const workingFilterBtn = [...container.querySelectorAll('.filter-pill')].find((b) =>
      b.textContent?.includes('执行中'),
    ) as HTMLButtonElement;
    await act(async () => {
      workingFilterBtn.click();
    });
    const gridNodesAfterFilter =
      container.querySelector('[data-testid="parallel-dept-grid"]')?.querySelectorAll('.branch-project') ??
      [];
    expect(gridNodesAfterFilter).toHaveLength(1);
    expect(gridNodesAfterFilter[0]?.getAttribute('data-project-id')).toBe('p_wrk');
    const allFilterBtn = [...container.querySelectorAll('.filter-pill')].find((b) =>
      b.textContent?.includes('全部'),
    ) as HTMLButtonElement;
    await act(async () => {
      allFilterBtn.click();
    });

    const pauseBtn = [...container.querySelectorAll('.tree-controls button')].find((b) =>
      b.textContent?.includes('暂停'),
    ) as HTMLButtonElement;
    await act(async () => {
      pauseBtn.click();
    });
    expect(pauseBtn.textContent).toBe('继续');
    expect(container.querySelector('.deck-root')?.classList.contains('deck-paused')).toBe(true);
    await act(async () => {
      pauseBtn.click();
    });
    expect(pauseBtn.textContent).toBe('暂停');

    // 折叠时不渲染全部空闲项目，保留明确的展开入口。
    expect(container.querySelector('.idle-chip')).toBeNull();
    expect(container.querySelector('[data-testid="toggle-idle-btn"]')?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="idle-expanded-grid"]')).toBeNull();

    const toggleBtn = container.querySelector('[data-testid="toggle-idle-btn"]') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    expect(container.querySelector('[data-testid="idle-expanded-grid"]')).not.toBeNull();

    // 点击「查看对照」打开双栏详情抽屉
    const inspectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看对照'),
    )!;
    await act(async () => {
      inspectBtn.click();
    });
    expect(mock.getTicketDetail).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.drawer-compare')).not.toBeNull();
    expect(container.querySelector('[data-testid="claim-risks"]')?.textContent).toContain(
      '模拟风险提示',
    );
    expect(container.textContent).toContain('pnpm test');

    // document.hidden 切换时添加 .deck-paused
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(container.querySelector('.deck-root')?.classList.contains('deck-paused')).toBe(true);
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  it('shows actionable projects first and running projects once in the default overview', async () => {
    const cards = [
      makeCard('busy', 'Busy', 'working'), makeCard('ordinary', 'Ordinary', 'idle'),
      makeCard('reply', 'Reply', 'idle'), makeCard('media', 'Media', 'idle'),
      makeCard('late', 'Late', 'working', { heartbeatOverdue: true }), makeCard('decision', 'Decision', 'attention'),
    ];
    const state: DeckLiveState = {
      ...makeMockState(cards, 'global'),
      mediaPending: [{ projectId: 'media', conversationId: 'm', images: 1, videos: 0, firstId: 'image' }],
      textInbox: { unread: 2, latest: ['reply', 'ordinary'].map(id => ({
        id, projectId: id, projectName: id, conversationId: id, ticketId: null, step: 1, title: id,
        excerpt: id, chars: 5, finishedAt: new Date().toISOString(), readAt: null, needsAction: id === 'reply',
      })) },
    };
    const mock = createMockBridge({ state, surfaceHint: 'global',
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false } });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });
    const visible = () => [...container!.querySelectorAll('[data-testid="parallel-dept-grid"] .branch-project')]
      .map(el => el.getAttribute('data-project-id')).sort();
    expect(visible()).toEqual(['busy', 'decision', 'late', 'media', 'reply']);
    expect([...container.querySelectorAll('[data-testid="parallel-dept-grid"] .branch-project')]
      .at(-1)?.getAttribute('data-project-id')).toBe('busy');
    const select = async (label: string) => {
      const button = [...container!.querySelectorAll<HTMLButtonElement>('.filter-pill')]
        .find(b => b.textContent?.includes(label));
      await act(async () => { button!.click(); });
    };
    await select('需处理 (4)');
    expect(visible()).toEqual(['decision', 'late', 'media', 'reply']);
    await select('执行中');
    expect(visible()).toEqual(['busy', 'late']);
    await select('概览');
    expect(visible()).toEqual(['busy', 'decision', 'late', 'media', 'reply']);
    await showFullWorkspace();
    expect(visible()).toEqual(['busy', 'decision', 'late', 'media', 'ordinary', 'reply']);
  });

  it('renders empty active state cleanly when all projects are idle', async () => {
    const state = makeMockState([], 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    expect(container.querySelector('[data-testid="empty-active-state"]')).not.toBeNull();
  });

  it('dispatches SuperAgent orchestration tasks, targets existing sessions, and supports shell_fallback binding', async () => {
    const workingCard = makeCard('p_wrk', 'ProjWorking', 'working');
    const workingWithConv: ProjectDeckCard = {
      ...workingCard,
      activeConversations: [
        {
          conversationId: 'conv_p_wrk',
          title: '已有运行会话',
          preview: '正在测试',
          stepCount: 3,
          lastModifiedTime: '2026-12-13T02:05:00Z',
          lastModifiedMs: Date.parse('2026-12-13T02:05:00Z'),
          workspaceUris: [],
          workspacePaths: [],
          status: 'RUNNING',
          source: 'desktop',
          projectId: 'p_wrk',
          agentName: '',
          parentConversationId: '',
          nestingDepth: 0,
          notFullyIdle: true,
          killed: false,
          lastUserInputTime: '2026-12-13T02:04:00Z',
          lastUserInputMs: Date.parse('2026-12-13T02:04:00Z'),
          lastUserInputStepIndex: 0,
          groupId: '',
        },
      ],
    };
    const state = makeMockState([workingWithConv], 'global');
    let failNextBindDelivery = false;
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      dispatchTicketImpl: async (params) => {
        if (params.title === '排队验证') return {
          mode:'queued', conversationId:null, project:workingCard.project,
          ticket:{...workingCard.activeTicket!,stage:'working/queued',title:'排队验证',dispatchState:'waiting'},
        };
        if (params.bindTicketId) {
          if (failNextBindDelivery) {
            return {
              mode: 'bound',
              ticket: {
                ...workingCard.activeTicket!,
                id: params.bindTicketId,
                stage: 'working/active',
              },
              conversationId: params.conversationId ?? null,
              project: workingCard.project,
              deliveredToConversation: false,
              deliveryError: '未找到活跃 Language Server',
              lsSource: 'none',
            };
          }
          return {
            mode: 'bound',
            ticket: {
              ...workingCard.activeTicket!,
              id: params.bindTicketId,
              stage: 'working/active',
            },
            conversationId: params.conversationId ?? null,
            project: workingCard.project,
            deliveredToConversation: true,
            lsSource: 'daemon_hub',
          };
        }
        if (params.targetConversationId) {
          return {
            mode: 'direct_rpc',
            ticket: {
              ...workingCard.activeTicket!,
              id: 'tkt_target_1',
              projectId: params.projectId ?? 'p_wrk',
              projectName: 'ProjWorking',
              stage: 'working/active',
            },
            conversationId: params.targetConversationId,
            project: workingCard.project,
            deliveredToConversation: true,
            lsSource: 'daemon_hub',
          };
        }
        if (params.role === 'superagent') {
          return {
            mode: 'direct_rpc',
            ticket: {
              ...workingCard.activeTicket!,
              id: 'tkt_super_1',
              projectId: 'outside-of-project',
              projectName: '跨项目统筹',
              stage: 'working/active',
            },
            conversationId: 'conv-super-1',
            project: {
              id: 'outside-of-project',
              name: '跨项目统筹',
              folderPaths: [],
              folderUris: [],
              isSystem: true,
              isOutsideProject: true,
            },
            deliveredToConversation: true,
            lsSource: 'daemon_hub',
          };
        }
        return {
          mode: 'shell_fallback',
          ticket: {
            ...workingCard.activeTicket!,
            id: 'tkt_queued_1',
            stage: 'working/queued',
          },
          conversationId: null,
          project: workingCard.project,
          pwshSnippet: 'Invoke-RestMethod CreateConversation',
          fallbackReason: '队列入账模式',
          lsSource: 'none',
        };
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();

    const promptInput = container.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement;
    const submitBtn = container.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement;

    // 0) global 默认收起手动下拉框；自由聊天首轮新建 SuperAgent 对话后自动记住供多轮继续聊
    expect(container.querySelector('[data-testid="composer-advanced-panel"]')).toBeNull();
    await act(async () => {
      setNativeValue(promptInput, '硬件板卡还没到货，本周先不跑实机测试');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        message: '硬件板卡还没到货，本周先不跑实机测试',
      }),
    );
    expect(mock.dispatchTicket).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已新建 SuperAgent 对话 (conv-chat-ui-1)',
    );

    const advToggle = container.querySelector(
      '[data-testid="composer-advanced-toggle"]',
    ) as HTMLButtonElement;
    expect(advToggle).not.toBeNull();
    await act(async () => {
      advToggle.click();
    });
    const chatTab = container.querySelector('[data-testid="composer-mode-chat"]') as HTMLButtonElement;
    const dispatchTab = container.querySelector('[data-testid="composer-mode-dispatch"]') as HTMLButtonElement;
    const targetSelect = container.querySelector('[data-testid="composer-target-select"]') as HTMLSelectElement;
    const sessionSelect = container.querySelector('[data-testid="composer-session-select"]') as HTMLSelectElement;
    expect(chatTab.getAttribute('aria-selected')).toBe('true');
    expect(sessionSelect.value).toBe('conv-chat-ui-1');

    await act(async () => {
      setNativeValue(promptInput, '顺便看看有没有告警项目');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-chat-ui-1',
        message: '顺便看看有没有告警项目',
      }),
    );
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已发送至会话 (conv-chat-ui-1)',
    );

    // 1) 切换到「直接建工单派活」：面向 SuperAgent 统筹自动新建会话（direct_rpc）
    await act(async () => {
      dispatchTab.click();
    });
    expect(dispatchTab.getAttribute('aria-selected')).toBe('true');
    expect(targetSelect.value).toBe('__superagent__');
    await act(async () => {
      setNativeValue(promptInput, '统筹排查全部项目测试失败原因');
    });
    await act(async () => {
      submitBtn.click();
    });

    expect(mock.dispatchTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'outside-of-project',
        role: 'superagent',
        title: '统筹排查全部项目测试失败原因',
      }),
    );
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已自动创建会话 (conv-super-1) 并下发任务',
    );

    // 2) 选择已有会话直投（targetConversationId）与手动输入自定义 ID（__custom__）
    await act(async () => {
      setNativeValue(sessionSelect, 'conv_p_wrk');
      setNativeValue(promptInput, '直接推到现有会话执行');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(mock.dispatchTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        targetConversationId: 'conv_p_wrk',
        title: '直接推到现有会话执行',
      }),
    );
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已将任务下发至会话 (conv_p_wrk)',
    );

    await act(async () => {
      setNativeValue(sessionSelect, '__custom__');
    });
    const customInput = container.querySelector('[data-testid="composer-custom-conv-input"]') as HTMLInputElement;
    expect(customInput).not.toBeNull();
    await act(async () => {
      setNativeValue(customInput, 'conv-custom-77');
      setNativeValue(promptInput, '通过手输 ID 定向派发');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(mock.dispatchTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        targetConversationId: 'conv-custom-77',
        title: '通过手输 ID 定向派发',
      }),
    );

    // 3) 点击项目卡片「+ 派活」切回新建、触发 shell_fallback 后通过「绑定并派发」(deliverPrompt: true) 激活
    const quickAssignBtn = [
      ...(container.querySelector('[data-project-id="p_wrk"]')?.querySelectorAll('button') ?? []),
    ].find((b) => b.textContent?.includes('+ 派活'))!;
    expect(quickAssignBtn).toBeDefined();
    await act(async () => {
      quickAssignBtn.click();
    });
    expect(targetSelect.value).toBe('p_wrk');

    await act(async () => {
      setNativeValue(sessionSelect, '__new__');
      setNativeValue(promptInput, '修补单测失败并上报进度');
    });
    await act(async () => {
      submitBtn.click();
    });

    expect(mock.dispatchTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p_wrk',
        role: 'worker',
        title: '修补单测失败并上报进度',
      }),
    );
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '工单 tkt_queued_1 已入队',
    );

    const bindInput = container.querySelector('[data-testid="composer-bind-input"]') as HTMLInputElement;
    const bindBtn = container.querySelector('[data-testid="composer-bind-btn"]') as HTMLButtonElement;
    await act(async () => {
      setNativeValue(bindInput, 'conv-manual-99');
    });
    await act(async () => {
      bindBtn.click();
    });

    expect(mock.dispatchTicket).toHaveBeenCalledWith({
      bindTicketId: 'tkt_queued_1',
      conversationId: 'conv-manual-99',
      deliverPrompt: true,
    });
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain(
      '已将任务下发至会话 (conv-manual-99)',
    );

    // 4) 验证手动输入自定义会话 ID 与投递失败诚实告警
    failNextBindDelivery = true;
    await act(async () => {
      setNativeValue(promptInput, '再次验证无 LS 时绑定失败提示');
    });
    await act(async () => {
      submitBtn.click();
    });
    const bindInput2 = container.querySelector('[data-testid="composer-bind-input"]') as HTMLInputElement;
    const bindBtn2 = container.querySelector('[data-testid="composer-bind-btn"]') as HTMLButtonElement;
    await act(async () => {
      setNativeValue(bindInput2, 'conv-manual-err');
    });
    await act(async () => {
      bindBtn2.click();
    });
    const warnBanner = container.querySelector('[data-testid="composer-feedback"]');
    expect(warnBanner?.classList.contains('is-warn')).toBe(true);
    expect(warnBanner?.textContent).toContain('但消息推送未送达');
    await act(async () => {
      [...container!.querySelectorAll('button')].find(b=>b.textContent==='高级选项')!.click();
    });
    const readOnly = [...container.querySelectorAll('label')].find(l=>l.textContent?.includes('只读并行'))!.querySelector('input')!;
    expect(readOnly.checked).toBe(false);
    await act(async () => { readOnly.click(); setNativeValue(promptInput,'只读检查'); });
    await act(async () => { submitBtn.click(); });
    expect(mock.dispatchTicket).toHaveBeenLastCalledWith(expect.objectContaining({accessMode:'read'}));
    expect(readOnly.checked).toBe(false);
    await act(async () => { setNativeValue(promptInput,'排队验证'); });
    await act(async () => { submitBtn.click(); });
    expect(container.querySelector('[data-testid="composer-feedback"]')?.textContent).toContain('前一张写入工单结束后自动派发');
    expect(container.querySelector('[data-testid="composer-bind-input"]')).toBeNull();
  });

  it('displays Hub memory counters, triggers sync, and allows saving/archiving memories in DetailDrawer', async () => {
    const cards = [makeCard('p_wrk', 'ProjWorking', 'working')];
    const state = makeMockState(cards, 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();

    const statsEl = container.querySelector('[data-testid="hub-memory-stats"]');
    expect(statsEl?.textContent).toContain('记忆 4');
    expect(statsEl?.getAttribute('title')).toContain('会话 3');
    const pillTexts = [...container.querySelectorAll('.filter-pill')].map((el) => el.textContent ?? '');
    expect(pillTexts.some((text) => text.includes('执行中'))).toBe(true);
    expect(pillTexts.some((text) => text.includes('受阻/逾期'))).toBe(false);

    const syncBtn = container.querySelector('[data-testid="sync-memory-btn"]') as HTMLButtonElement;
    expect(syncBtn).not.toBeNull();
    await act(async () => {
      syncBtn.click();
    });
    expect(mock.controlMemory).toHaveBeenCalledWith({ action: 'sync', includeCodex: true });

    const inspectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看对照'),
    )!;
    expect(inspectBtn).toBeDefined();
    await act(async () => {
      inspectBtn.click();
    });

    expect(container.querySelector('[data-testid="drawer-memories"]')).not.toBeNull();
    expect(container.textContent).toContain('仅离线构建');
    expect(container.querySelector('[data-testid="drawer-catalog-sessions"]')?.textContent).toContain(
      '修复 Hall PGA 灵敏度',
    );

    const memInput = container.querySelector('[data-testid="drawer-memory-input"]') as HTMLInputElement;
    const memSaveBtn = container.querySelector('[data-testid="drawer-memory-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      setNativeValue(memInput, '下周到达新测试治具后再上电验证');
    });
    await act(async () => {
      memSaveBtn.click();
    });
    expect(mock.controlMemory).toHaveBeenCalledWith({
      action: 'save',
      projectId: 'p_wrk',
      kind: 'user_note',
      content: '下周到达新测试治具后再上电验证',
    });

    const archiveBtn = container.querySelector('[data-testid="archive-memory-mem_demo_1"]') as HTMLButtonElement;
    expect(archiveBtn).not.toBeNull();
    await act(async () => {
      archiveBtn.click();
    });
    expect(mock.controlMemory).toHaveBeenCalledWith({
      action: 'archive',
      memoryId: 'mem_demo_1',
    });
  });

  it('formats timestamps using computer local timezone, deduplicates feed reports, sorts newest-first, and displays audit verdicts', async () => {
    const toExpectedLocal = (iso: string): string => {
      const d = new Date(iso);
      return [
        String(d.getHours()).padStart(2, '0'),
        String(d.getMinutes()).padStart(2, '0'),
        String(d.getSeconds()).padStart(2, '0'),
      ].join(':');
    };

    const isoReport = '2026-12-13T04:00:51.000Z';
    const isoAudit = '2026-12-13T04:05:10.000Z';
    const isoEventAudit = '2026-12-13T04:08:00.000Z';

    expect(formatLocalClockTime(isoReport)).toBe(toExpectedLocal(isoReport));
    expect(formatLocalClockTime('not-a-date')).toBe('--:--:--');

    const baseCard = makeCard('proj_concrete', 'ProjConcrete', 'review', { withAudit: true });
    const sharedReport: ReportRecord = {
      ...baseCard.latestReport!,
      id: 'rpt_shared_1',
      summary: '离线构建通过，等待审核',
      createdAt: isoReport,
    };
    const concreteAudit: AuditRecord = {
      ...baseCard.latestAudit!,
      id: 'aud_concrete_1',
      verdict: 'pass_offline',
      notes: '交叉对拍确认通过',
      auditedAt: isoAudit,
    };

    const concreteCard: ProjectDeckCard = {
      ...baseCard,
      latestReport: sharedReport,
      latestAudit: concreteAudit,
    };
    const dupOutsideCard: ProjectDeckCard = {
      ...makeCard('outside-of-project', '未归属项目', 'working', { withAudit: false }),
      project: {
        id: 'outside-of-project',
        name: '未归属项目',
        folderPaths: [],
        folderUris: [],
        isSystem: true,
        isOutsideProject: true,
      },
      latestReport: sharedReport,
    };

    const state: DeckLiveState = {
      ...makeMockState([dupOutsideCard, concreteCard], 'global'),
      recentEvents: [
        {
          id: 1,
          conversationId: 'conv_proj_concrete',
          projectId: 'proj_concrete',
          eventType: 'report',
          payload: { reportId: 'rpt_shared_1', summary: '重复事件应过滤' },
          createdAt: '2026-12-13T04:00:52.000Z',
        },
        {
          id: 2,
          conversationId: 'conv_other',
          projectId: 'proj_concrete',
          eventType: 'audit',
          payload: {
            auditId: 'aud_event_extra',
            verdict: 'pass_with_pending',
            notes: '待真机上板实测',
          },
          createdAt: isoEventAudit,
        },
      ],
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    const feedRows = [...container.querySelectorAll('[data-testid="report-feed"] .feed-row')];
    expect(feedRows).toHaveLength(3);

    // 按最新倒序排列：aud_event_extra (04:08) -> aud_concrete_1 (04:05) -> rpt_shared_1 (04:00)
    expect(feedRows[0]?.textContent).toContain(toExpectedLocal(isoEventAudit));
    expect(feedRows[0]?.textContent).toContain('◇ 审核裁决 [真机待验] · 待真机上板实测');
    expect(feedRows[1]?.textContent).toContain(toExpectedLocal(isoAudit));
    expect(feedRows[1]?.textContent).toContain('◇ 审核裁决 [离线验证通过] · 交叉对拍确认通过');
    expect(feedRows[2]?.textContent).toContain(toExpectedLocal(isoReport));
    expect(feedRows[2]?.textContent).toContain('ProjConcrete');

    // 确认共享汇报已去重（只保留具体项目 ProjConcrete，不重复展示未归属项目）
    const feedText = container.querySelector('[data-testid="report-feed"]')?.textContent ?? '';
    expect(feedText).not.toContain('未归属项目');
    expect(feedText).not.toContain('重复事件应过滤');

    // 独立审核列中的已出裁决也显示本机时区时间
    expect(container.querySelector('[data-testid="auditor-column"]')?.textContent).toContain(
      toExpectedLocal(isoAudit),
    );
  });

  it('prompts for first-open memory consent & custom dir, configures 3 role models, and renders in-place card quick reply', async () => {
    const finishedCard: ProjectDeckCard = {
      ...makeCard('p_plan', 'ProjPlan', 'review', { withAudit: false }),
      activeTicket: null,
      latestAudit: {
        id: 'aud_plan_1',
        ticketId: null,
        conversationId: 'conv-plan-ui',
        verdict: 'info_only',
        evidence: {
          conversationId: 'conv-plan-ui',
          fileExists: true,
          totalSteps: 8,
          lastStepIndex: 7,
          commands: [],
          modifiedFiles: [],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '制定 Phase 2 计划',
          lastAssistantReply: '已产出方案。请确认选方案 1 还是方案 2？',
          claimRisks: [],
          suggestedVerdict: 'info_only',
        },
        notes: '[自动对拍·普通会话] 只读方案/调研产出（0 文件改动），含待你确认/拍板项',
        auditedAt: '2026-12-13T04:40:00Z',
      },
      turnDigest: {
        conversationId: 'conv-plan-ui',
        title: '制定 Phase 2 计划',
        whatGenerated: '已产出 Phase 2 三套草案对比',
        actionNeeded: '请确认选方案 1 还是方案 2？',
        needsUserAction: true,
        modifiedFilesCount: 0,
        commandsCount: 0,
        finishedAt: '2026-12-13T04:40:00Z',
        acknowledged: false,
      },
    };

    const baseState = makeMockState([finishedCard], 'global');
    const state: DeckLiveState = {
      ...baseState,
      settings: {
        ...baseState.settings!,
        memoryConsent: 'pending',
      },
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    // 1) 首次进入出现授权与存储目录引导条
    expect(container.querySelector('[data-testid="memory-consent-banner"]')).not.toBeNull();
    const consentDirInput = container.querySelector('[data-testid="consent-storage-dir-input"]') as HTMLInputElement;
    const consentGrantBtn = container.querySelector('[data-testid="consent-grant-btn"]') as HTMLButtonElement;
    await act(async () => {
      setNativeValue(consentDirInput, 'D:\\SuperAgentMemory');
    });
    await act(async () => {
      consentGrantBtn.click();
    });
    expect(mock.controlSettings).toHaveBeenCalledWith({
      action: 'grant_memory_consent',
      memoryStorageDir: 'D:\\SuperAgentMemory',
      includeCodex: true,
    });
    const noticeBanner = container.querySelector('[data-testid="deck-notice-banner"]');
    expect(noticeBanner?.textContent).toContain('Memory 已完成建立');
    expect(noticeBanner?.textContent).toContain('D:\\SuperAgentMemory\\superagent.db');
    const storagePill = container.querySelector('[data-testid="hub-storage-pill"]') as HTMLButtonElement;
    expect(storagePill).not.toBeNull();
    expect(storagePill.getAttribute('title')).toContain('D:\\SuperAgentMemory');
    expect(storagePill.getAttribute('aria-label')).toContain('D:\\SuperAgentMemory');

    // 2) 打开设置弹窗修改三角色默认模型与存储目录
    const openSettingsBtn = container.querySelector('[data-testid="open-settings-btn"]') as HTMLButtonElement;
    await act(async () => {
      openSettingsBtn.click();
    });
    expect(container.querySelector('[data-testid="settings-panel"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="settings-consent-status"]')?.textContent).toContain(
      '已授权并启用',
    );
    expect(container.querySelector('[data-testid="settings-memory-stats"]')?.textContent).toContain(
      '4 条有效记忆',
    );
    const workerSelect = container.querySelector('[data-testid="model-select-worker"]') as HTMLSelectElement;
    const auditorSelect = container.querySelector('[data-testid="model-select-auditor"]') as HTMLSelectElement;
    const policySelect = container.querySelector(
      '[data-testid="settings-audit-policy-select"]',
    ) as HTMLSelectElement;
    expect(policySelect.value).toBe('risk_based');
    const saveSettingsBtn = container.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      setNativeValue(workerSelect, 'flash_lite');
      setNativeValue(auditorSelect, 'MODEL_PLACEHOLDER_M532');
      setNativeValue(policySelect, 'off');
    });
    await act(async () => {
      saveSettingsBtn.click();
    });
    expect(mock.controlSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        autoLlmAudit: false,
        models: { superagent: 'pro', worker: 'flash_lite', auditor: 'MODEL_PLACEHOLDER_M532' },
      }),
    );

    // 3) 右侧卡片只展精简重点输出，不含重型输入框；裁决按钮汇流到左侧队列，打开对照抽屉仍支持回复原会话
    expect(container.querySelector('[data-testid="turn-digest-box"]')?.textContent).toContain(
      '已产出 Phase 2 三套草案对比',
    );
    expect(container.querySelector('[data-testid="quick-reply-input"]')).toBeNull();

    const collectBtn = container.querySelector('[data-testid="turn-digest-box"] [data-testid="ack-turn-btn"]') as HTMLButtonElement;
    expect(collectBtn?.textContent).toContain('确认并收纳');
    await act(async () => { collectBtn.click(); });
    expect(mock.controlTicket).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ack', conversationId: 'conv-plan-ui', expectedFinishedAt: finishedCard.turnDigest!.finishedAt,
    }));
    mock.controlTicket.mockClear();
    const ackBtn = container.querySelector(
      '[data-testid="left-decision-queue"] [data-testid="ack-turn-btn"]',
    ) as HTMLButtonElement;
    expect(ackBtn).not.toBeNull();
    await act(async () => {
      ackBtn.click();
    });
    expect(mock.controlTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ack',
        conversationId: 'conv-plan-ui',
      }),
    );

    const inspectBtn = [...container.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '查看对照',
    )!;
    await act(async () => {
      inspectBtn.click();
    });
    const drawerDigest = container.querySelector('[data-testid="drawer-turn-digest"]');
    const quickInput = drawerDigest?.querySelector('input') as HTMLInputElement;
    const quickSendBtn = [...(drawerDigest?.querySelectorAll('button') ?? [])].find((b) =>
      b.textContent?.includes('回复原会话'),
    ) as HTMLButtonElement;
    await act(async () => {
      setNativeValue(quickInput, '我选方案 1，请直接展开细节');
    });
    await act(async () => {
      quickSendBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith({
      conversationId: 'conv-plan-ui',
      projectId: 'p_plan',
      message: '我选方案 1，请直接展开细节',
    });
  });

  it('distinguishes finished child conversations from working siblings and anchors turnDigest accurately', async () => {
    const nowMs = Date.now();
    const base = makeCard('p_multi', 'MultiConvProj', 'working', { withAudit: false });
    const multiCard: ProjectDeckCard = {
      ...base,
      activeTicket: null,
      latestReport: null,
      latestAudit: {
        id: 'aud_49177c9c',
        ticketId: null,
        conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
        verdict: 'pass_with_pending',
        evidence: {
          conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
          fileExists: true,
          totalSteps: 10,
          lastStepIndex: 9,
          commands: [],
          modifiedFiles: ['README.md'],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '总结决策',
          lastAssistantReply: '已写入 README.md',
          claimRisks: [],
          suggestedVerdict: 'pass_with_pending',
        },
        notes: '[自动对拍·普通会话] 完成',
        auditedAt: new Date(nowMs - 300_000).toISOString(),
      },
      activeConversations: [
        {
          conversationId: '765b3d03-4942-4ecd-8500-d6008588ccb7',
          title: 'AI女友视频形象替换',
          preview: 'AI女友视频形象替换',
          stepCount: 20,
          lastModifiedTime: new Date(nowMs - 20_000).toISOString(),
          lastModifiedMs: nowMs - 20_000,
          workspaceUris: [],
          workspacePaths: [],
          status: 'CASCADE_RUN_STATUS_RUNNING',
          source: 'desktop',
          projectId: 'p_multi',
          agentName: '',
          parentConversationId: '',
          nestingDepth: 0,
          notFullyIdle: true,
          killed: false,
          lastUserInputTime: new Date(nowMs - 30_000).toISOString(),
          lastUserInputMs: nowMs - 30_000,
          lastUserInputStepIndex: 18,
          groupId: '',
        },
      ],
      recentConversations: [
        {
          conversationId: '765b3d03-4942-4ecd-8500-d6008588ccb7',
          title: 'AI女友视频形象替换',
          preview: 'AI女友视频形象替换',
          stepCount: 20,
          lastModifiedTime: new Date(nowMs - 20_000).toISOString(),
          lastModifiedMs: nowMs - 20_000,
          workspaceUris: [],
          workspacePaths: [],
          status: 'CASCADE_RUN_STATUS_RUNNING',
          source: 'desktop',
          projectId: 'p_multi',
          agentName: '',
          parentConversationId: '',
          nestingDepth: 0,
          notFullyIdle: true,
          killed: false,
          lastUserInputTime: new Date(nowMs - 30_000).toISOString(),
          lastUserInputMs: nowMs - 30_000,
          lastUserInputStepIndex: 18,
          groupId: '',
        },
        {
          conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
          title: 'TELA H3视频生成尝试',
          preview: 'TELA H3视频生成尝试',
          stepCount: 30,
          lastModifiedTime: new Date(nowMs - 300_000).toISOString(),
          lastModifiedMs: nowMs - 300_000,
          workspaceUris: [],
          workspacePaths: [],
          status: 'CASCADE_RUN_STATUS_IDLE',
          source: 'desktop',
          projectId: 'p_multi',
          agentName: '',
          parentConversationId: '',
          nestingDepth: 0,
          notFullyIdle: false,
          killed: false,
          lastUserInputTime: new Date(nowMs - 360_000).toISOString(),
          lastUserInputMs: nowMs - 360_000,
          lastUserInputStepIndex: 25,
          groupId: '',
        },
      ],
      liveSnapshots: [
        {
          conversationId: '765b3d03-4942-4ecd-8500-d6008588ccb7',
          stepIndex: 19,
          stepType: 'PLANNER_RESPONSE',
          toolName: 'enter_plan_mode',
          summary: '调用 enter_plan_mode',
          status: 'RUNNING',
          lastStepAt: new Date(nowMs - 20_000).toISOString(),
          lastStepMs: nowMs - 20_000,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          model: 'gemini-4-neon',
          isStalled: false,
          silentSeconds: 20,
        },
        {
          conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
          stepIndex: 29,
          stepType: 'PLANNER_RESPONSE',
          toolName: null,
          summary: '生成阶段结论',
          status: 'DONE',
          lastStepAt: new Date(nowMs - 300_000).toISOString(),
          lastStepMs: nowMs - 300_000,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          model: 'gemini-4-hydrogen-xhigh',
          isStalled: false,
          silentSeconds: 300,
        },
      ],
      turnDigest: {
        conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
        title: 'TELA H3视频生成尝试',
        whatGenerated: '已写入 README.md 与 TELA_VALIDATION.md',
        actionNeeded: '请确认后续验证方案',
        needsUserAction: true,
        modifiedFilesCount: 2,
        commandsCount: 1,
        finishedAt: new Date(nowMs - 300_000).toISOString(),
        acknowledged: false,
      },
    };

    const state = makeMockState([multiCard], 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();

    const w0 = container.querySelector('[data-node-id="worker-p_multi-conv_765b3d03-4942-4ecd-8500-d6008588ccb7"]');
    const w1 = container.querySelector('[data-node-id="worker-p_multi-snap_49177c9c-cb73-43c1-aa6f-00a33dd2abdb"]');
    expect(w0).not.toBeNull();
    expect(w1).not.toBeNull();

    // AG/01 运行中且不应错挂 AG/02 的 turnDigest
    expect(w0?.getAttribute('data-worker-conv-id')).toBe('765b3d03-4942-4ecd-8500-d6008588ccb7');
    expect(w0?.getAttribute('data-worker-status')).toBe('working');
    expect(w0?.querySelector('[data-testid="turn-digest-box"]')).toBeNull();

    // AG/02 显示真实标题与「已完成 · 待确认」（不是「执行中」），且不带蓝色工作流光
    expect(w1?.getAttribute('data-worker-conv-id')).toBe('49177c9c-cb73-43c1-aa6f-00a33dd2abdb');
    expect(w1?.getAttribute('data-worker-status')).toBe('review');
    expect(w1?.classList.contains('fx-working')).toBe(false);
    expect(w1?.textContent).toContain('TELA H3视频生成尝试');
    expect(w1?.textContent).toContain('已完成 · 待确认');
    expect(w1?.querySelector('[data-testid="turn-digest-box"]')?.textContent).toContain(
      '已写入 README.md 与 TELA_VALIDATION.md',
    );

    const inspectSecond = container.querySelector(
      '[data-testid="worker-inspect-btn-1"]',
    ) as HTMLButtonElement;
    expect(inspectSecond).not.toBeNull();
    await act(async () => {
      inspectSecond.click();
    });
    expect(mock.getTicketDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: '49177c9c-cb73-43c1-aa6f-00a33dd2abdb',
      }),
    );

    // 当 49177c9c 已被已阅确认后，不再展示已完成历史快照假卡片
    const ackedCard: ProjectDeckCard = {
      ...multiCard,
      turnDigest: {
        ...multiCard.turnDigest!,
        acknowledged: true,
      },
    };
    const ackedState = makeMockState([ackedCard], 'global');
    await act(async () => {
      root!.unmount();
      root = createRoot(container!);
      root.render(
        <App bridgeFactory={() => mock.bridge} initialState={ackedState} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();
    expect(
      container.querySelector('[data-node-id="worker-p_multi-conv_765b3d03-4942-4ecd-8500-d6008588ccb7"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-node-id="worker-p_multi-snap_49177c9c-cb73-43c1-aa6f-00a33dd2abdb"]'),
    ).toBeNull();
  });

  it('supports uploading image and file attachments in TaskComposer and forwards payloads', async () => {
    const cards = [makeCard('p_att', 'ProjAttach', 'working')];
    const state = makeMockState(cards, 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    const fileInput = container.querySelector('[data-testid="composer-file-input"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const imgBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const imgFile = new File([imgBytes], 'screenshot.png', { type: 'image/png' });
    const txtFile = new File(['hello attachment'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      Object.defineProperty(fileInput, 'files', {
        value: [imgFile, txtFile],
        configurable: true,
      });
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
    });

    const previewStrip = container.querySelector('[data-testid="composer-attachments"]');
    expect(previewStrip).not.toBeNull();
    expect(previewStrip?.textContent).toContain('screenshot.png');
    expect(previewStrip?.textContent).toContain('notes.txt');
    expect(previewStrip?.querySelector('img.attachment-thumb')).not.toBeNull();

    const submitBtn = container.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      submitBtn.click();
    });

    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        attachments: [
          expect.objectContaining({ name: 'screenshot.png', mimeType: 'image/png' }),
          expect.objectContaining({ name: 'notes.txt', mimeType: 'text/plain' }),
        ],
      }),
    );
  });

  it('displays SuperAgent triage summary, filtered recovered errors, Auditor status in drawer, and triggers triage', async () => {
    const base = makeCard('p_triage', 'ProjTriaged', 'review', { withAudit: false });
    const latestAudit: AuditRecord = {
      id: 'aud_triage_1',
      ticketId: null,
      conversationId: 'conv-triage-1',
      verdict: 'pass_offline',
      evidence: {
        conversationId: 'conv-triage-1',
        fileExists: true,
        totalSteps: 12,
        lastStepIndex: 11,
        commands: [],
        modifiedFiles: ['src/demo.ts'],
        errors: [],
        truncatedStepsCount: 0,
        lastUserInput: '运行验证',
        lastAssistantReply: '已完成',
        claimRisks: [],
        suggestedVerdict: 'pass_offline',
      },
      notes: '[自动对拍·普通会话] 已核对 2 条命令与 1 个变更文件',
      auditedAt: '2026-12-13T06:00:00Z',
    };
    const turnDigest = {
      conversationId: 'conv-triage-1',
      title: '自愈任务',
      whatGenerated: '修改 1 文件 · 已完成构建验证',
      actionNeeded: '',
      needsUserAction: false,
      modifiedFilesCount: 1,
      commandsCount: 2,
      recoveredErrorCount: 20,
      finishedAt: '2026-12-13T06:00:00Z',
      acknowledged: false,
    };
    const card: ProjectDeckCard = {
      ...base,
      activeTicket: null,
      latestAudit,
      turnDigest,
      attentionAssessment: assessProjectForSuperAgent({
        status: 'review',
        ticket: null,
        pendingAttention: null,
        summaryPacket: base.summaryPacket,
        latestAudit,
        liveSnapshot: null,
        heartbeatOverdue: false,
        secondsSinceWorkerReport: null,
        turnDigest,
      }),
    };

    const state = makeMockState([card], 'global');
    const detail: TicketDetailPayload = {
      ticket: null,
      project: card.project,
      assignments: [],
      reports: [],
      attentions: [],
      audits: [latestAudit],
      events: [],
      liveSnapshots: [],
      evidence: latestAudit.evidence,
      conversations: [],
      summaryPacket: card.summaryPacket,
      turnDigest,
      memories: [],
      catalogSessions: [],
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      detail,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();

    expect(container.querySelector('[data-testid="highlight-banner"]')).toBeNull();
    expect(container.querySelector('[data-testid="triage-note"]')?.textContent).toContain(
      'SuperAgent 已过滤：过程中 20 处中间报错已在后续步骤修复并通过验证',
    );
    expect(container.querySelector('[data-testid="audit-verdict"]')?.textContent).toContain(
      'Auditor 已自动对拍',
    );
    expect(container.querySelector('[data-testid="recovered-errors-note"]')?.textContent).toContain(
      '20 处中间报错已自动修复并通过验证',
    );
    expect(container.querySelector('[data-testid="turn-digest-box"]')?.textContent).not.toContain(
      '需你确认',
    );

    const triageBtn = container.querySelector(
      '[data-testid="superagent-triage-btn"]',
    ) as HTMLButtonElement;
    expect(triageBtn).not.toBeNull();
    await act(async () => {
      triageBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'superagent',
        projectId: 'p_triage',
      }),
    );

    const inspectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看对照'),
    )!;
    await act(async () => {
      inspectBtn.click();
    });

    expect(container.querySelector('[data-testid="drawer-triage-status"]')?.textContent).toContain(
      '已完成方案 A 自动对拍',
    );
    expect(container.querySelector('[data-testid="drawer-audit-records"]')?.textContent).toContain(
      '正式 Auditor 审核记录 (1)',
    );
  });

  it('renders pure SuperAgent left chat with folded steps, markdown, chapter handoff, and project filter link', async () => {
    const p1 = makeCard('p1', 'AlphaProject', 'working');
    const p2 = makeCard('p2', 'BetaProject', 'review');
    const baseState = makeMockState([p1, p2], 'global');
    const state: DeckLiveState = {
      ...baseState,
      superAgentThreads: [
        {
          conversationId: 'conv-sa-main',
          title: '统一统筹主篇章',
          role: 'superagent',
          primaryProjectId: null,
          primaryProjectName: null,
          linkedProjectIds: ['p1'],
          linkedProjectNames: ['AlphaProject'],
          status: 'CASCADE_RUN_STATUS_IDLE',
          isRunning: false,
          stepCount: 62,
          turnCount: 30,
          lastModifiedTime: '2026-12-13T07:00:00Z',
          lastModifiedMs: 1797145200000,
          preview: '已协调 AlphaProject 修复超时',
          dispatchedCount: 1,
        },
      ],
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      threadById: {
        'conv-sa-main': {
          conversationId: 'conv-sa-main',
          title: '统一统筹主篇章',
          role: 'superagent',
          primaryProjectId: null,
          primaryProjectName: null,
          linkedProjectIds: ['p1'],
          linkedProjectNames: ['AlphaProject'],
          isRunning: false,
          fileExists: true,
          turnCount: 30,
          messages: [
            {
              id: 'u-0',
              role: 'user',
              text: '帮我看下 AlphaProject 超时问题',
              stepIndex: 0,
              timestamp: '2026-12-13T07:00:00Z',
              projectTags: [{ id: 'p1', name: 'AlphaProject' }],
            },
            {
              id: 'd-2',
              role: 'dispatch',
              text: '修复超时重试（目标：AlphaProject）',
              stepIndex: 2,
              timestamp: '2026-12-13T07:00:08Z',
              dispatchLink: {
                ticketId: 'tkt_alpha_9',
                projectId: 'p1',
                projectName: 'AlphaProject',
                title: '修复超时重试',
                targetConversationId: 'conv_p1',
                mode: 'direct_rpc',
                stepIndex: 2,
                timestamp: '2026-12-13T07:00:08Z',
              },
            },
            {
              id: 'a-3',
              role: 'assistant',
              text: '**结论**：已派给 `AlphaProject` 执行修复。',
              stepIndex: 3,
              timestamp: '2026-12-13T07:00:10Z',
              toolStepsCount: 2,
              intermediateNotes: ['调用 project_inspect', '调用 ticket_dispatch'],
              projectTags: [{ id: 'p1', name: 'AlphaProject' }],
            },
            {
              id: 'u-4',
              role: 'user',
              text: '顺便问下今天安排',
              stepIndex: 4,
              timestamp: '2026-12-13T07:01:00Z',
            },
          ],
          dispatchLinks: [],
        },
      },
      sendSuperAgentMessageImpl: async (params) => ({
        mode: params.conversationId ? 'sent_existing' : 'created_conversation',
        conversationId: params.conversationId ?? 'conv-sa-ch2',
        delivered: true,
        title: params.message.slice(0, 20),
        lsSource: 'env',
      }),
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });
    await showFullWorkspace();

    expect(container.querySelector('[data-testid="deck-split-shell"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="composer-advanced-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid="open-project-thread-btn"]')).toBeNull();
    expect(container.querySelector('[data-testid="chat-steps-fold"]')?.textContent).toContain(
      '已后台调研/执行 2 步',
    );
    expect(container.querySelector('.chat-md-code')?.textContent).toBe('AlphaProject');
    expect(container.querySelector('[data-testid="chapter-handoff-banner"]')).not.toBeNull();

    // 1) 点击右侧关联项目徽章，可在左侧一键仅看该项目相关对话，再点击看全部恢复
    const alphaCard = container.querySelector('[data-node-id="proj-p1"]');
    const badgeBtn = alphaCard?.querySelector(
      '[data-testid="thread-linked-badge"]',
    ) as HTMLButtonElement;
    expect(badgeBtn).not.toBeNull();
    await act(async () => {
      badgeBtn.click();
    });
    expect(container.querySelector('[data-testid="chat-context-timeline"]')?.textContent).not.toContain(
      '顺便问下今天安排',
    );
    const clearBtn = container.querySelector(
      '[data-testid="clear-project-filter-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      clearBtn.click();
    });
    expect(container.querySelector('[data-testid="chat-context-timeline"]')?.textContent).toContain(
      '顺便问下今天安排',
    );

    // 2) 点击「交 SuperAgent 研判」会直接写入当前活跃主篇章，而不是散落新对话
    const triageBtn = alphaCard?.parentElement?.querySelector(
      '[data-testid="superagent-triage-btn"]',
    ) as HTMLButtonElement;
    expect(triageBtn).not.toBeNull();
    await act(async () => {
      triageBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: 'superagent',
        conversationId: 'conv-sa-main',
        projectId: 'p1',
      }),
    );

    // 3) 点击「+ 新篇章」后发消息，自动附带 previousConversationId 进行记忆接力
    const newChapterBtn = container.querySelector(
      '[data-testid="new-chat-thread-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      newChapterBtn.click();
    });
    const promptInput = container.querySelector(
      '[data-testid="composer-prompt-input"]',
    ) as HTMLTextAreaElement;
    const submitBtn = container.querySelector(
      '[data-testid="composer-submit-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      setNativeValue(promptInput, '开启下一阶段工作');
    });
    await act(async () => {
      submitBtn.click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        previousConversationId: 'conv-sa-main',
        message: '开启下一阶段工作',
      }),
    );
  });

  it('pins configured masterConversationId and allows promoting another thread via set-master-btn', async () => {
    const p1 = makeCard('p1', 'AlphaProject', 'working');
    const baseState = makeMockState([p1], 'global');
    const state: DeckLiveState = {
      ...baseState,
      settings: {
        ...baseState.settings!,
        masterConversationId: 'conv-sa-pinned',
      },
      superAgentThreads: [
        {
          conversationId: 'conv-sa-pinned',
          title: '主控置顶会话',
          role: 'superagent',
          primaryProjectId: null,
          primaryProjectName: null,
          linkedProjectIds: [],
          linkedProjectNames: [],
          status: 'CASCADE_RUN_STATUS_IDLE',
          isRunning: false,
          stepCount: 12,
          turnCount: 4,
          lastModifiedTime: '2026-12-13T08:00:00Z',
          lastModifiedMs: 1797148800000,
          preview: '主控就绪',
          dispatchedCount: 0,
        },
        {
          conversationId: 'conv-sa-other',
          title: '备用篇章',
          role: 'superagent',
          primaryProjectId: null,
          primaryProjectName: null,
          linkedProjectIds: [],
          linkedProjectNames: [],
          status: 'CASCADE_RUN_STATUS_IDLE',
          isRunning: false,
          stepCount: 6,
          turnCount: 2,
          lastModifiedTime: '2026-12-13T07:50:00Z',
          lastModifiedMs: 1797148200000,
          preview: '备用',
          dispatchedCount: 0,
        },
      ],
    };
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    const masterBadge = container.querySelector('[data-testid="master-session-badge"]');
    expect(masterBadge?.textContent).toContain('★ 主控 conv-sa-');
    expect(masterBadge?.textContent).toContain('主控置顶会话');
    expect(container.querySelector('[data-testid="set-master-btn"]')).toBeNull();

    const pills = [...container.querySelectorAll('[data-testid="chat-thread-item"]')];
    expect(pills).toHaveLength(2);
    expect(pills[0]?.textContent).toContain('★ ');
    await act(async () => {
      (pills[1] as HTMLButtonElement).click();
    });

    expect(container.querySelector('[data-testid="master-session-badge"]')).toBeNull();
    const setMasterBtn = container.querySelector('[data-testid="set-master-btn"]') as HTMLButtonElement;
    expect(setMasterBtn).not.toBeNull();
    await act(async () => {
      setMasterBtn.click();
    });
    expect(mock.controlSettings).toHaveBeenCalledWith({
      action: 'update',
      masterConversationId: 'conv-sa-other',
    });
  });

  it('AuditorColumn hides idle cards, handles shared audit IDs safely, and triggers ack/approve on quick confirm', async () => {
    const sharedAudit: AuditRecord = {
      id: 'aud_shared_dup',
      ticketId: null,
      conversationId: 'conv-unmg-1',
      verdict: 'pass_with_pending',
      evidence: {
        conversationId: 'conv-unmg-1',
        fileExists: true,
        totalSteps: 4,
        lastStepIndex: 3,
        commands: [],
        modifiedFiles: [],
        errors: [],
        truncatedStepsCount: 1,
        lastUserInput: '',
        lastAssistantReply: '',
        claimRisks: [],
        suggestedVerdict: 'pass_with_pending',
      },
      notes: '发现 1 条风险提示：存在真机待验项',
      auditedAt: '2026-12-13T08:48:28Z',
    };

    const idleWithStaleAudit: ProjectDeckCard = {
      ...makeCard('p_idle_aud', 'ProjIdleAudit', 'idle', { withAudit: false }),
      latestAudit: { ...sharedAudit, id: 'aud_idle_only' },
    };
    const unmanagedReview: ProjectDeckCard = {
      ...makeCard('p_unmg', 'ProjUnmg', 'review', { withAudit: false }),
      activeTicket: null,
      latestAudit: sharedAudit,
    };
    const managedReview: ProjectDeckCard = {
      ...makeCard('p_mgd', 'ProjMgd', 'review', { withAudit: false }),
      latestAudit: { ...sharedAudit, conversationId: 'conv-mgd-1' },
    };

    const state = makeMockState([idleWithStaleAudit, unmanagedReview, managedReview], 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    const auditorCol = container.querySelector('[data-testid="auditor-column"]')!;
    const items = auditorCol.querySelectorAll('.audit-item');
    expect(items).toHaveLength(2);
    expect(auditorCol.textContent).not.toContain('ProjIdleAudit');
    expect(auditorCol.textContent).toContain('ProjUnmg');
    expect(auditorCol.textContent).toContain('ProjMgd');

    const ackUnmgBtn = auditorCol.querySelector('[data-testid="audit-ack-p_unmg"]') as HTMLButtonElement;
    expect(ackUnmgBtn.textContent).toContain('已确认');
    await act(async () => {
      ackUnmgBtn.click();
    });
    expect(mock.controlTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ack',
        conversationId: 'conv-unmg-1',
        note: '审核区已确认完成',
      }),
    );

    const ackMgdBtn = auditorCol.querySelector('[data-testid="audit-ack-p_mgd"]') as HTMLButtonElement;
    await act(async () => {
      ackMgdBtn.click();
    });
    expect(mock.controlTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'approve',
        ticketId: 'tkt_p_mgd',
        note: '审核区已确认完成',
      }),
    );
  });

  it('AuditorColumn renders deepAuditRunning badge and disables deep-audit button while auditing', async () => {
    const runningAuditCard: ProjectDeckCard = {
      ...makeCard('p_aud_run', 'ProjAudRun', 'review', { withAudit: false }),
      deepAuditRunning: true,
    };
    const state = makeMockState([runningAuditCard], 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    const auditorCol = container.querySelector('[data-testid="auditor-column"]')!;
    const runningStamp = auditorCol.querySelector('[data-testid="audit-running-p_aud_run"]');
    expect(runningStamp?.textContent).toContain('● 二审中');
    const deepBtn = auditorCol.querySelector(
      '[data-testid="deep-audit-p_aud_run"]',
    ) as HTMLButtonElement;
    expect(deepBtn.disabled).toBe(true);
    expect(deepBtn.textContent).toContain('二审中…');
    expect(container.querySelector('.worker-state')?.textContent).toContain('独立复核中');
    expect(container.querySelector('[data-testid="left-decision-card"]')).toBeNull();
    expect(container.querySelector('.chat-top-dock .chat-head-row')).not.toBeNull();
  });

  it('enforces Apple Liquid Glass split-pane separation, GPU layer discipline, and accessibility fallbacks', () => {
    const rawCss = ['styles.css', 'dispatch.css', 'components/media.css']
      .map(name => fs.readFileSync(path.resolve(__dirname, '../../src/ui', name), 'utf8')).join('\n');
    for (const block of rawCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/\.(?:deck-right-col|worker-node|fx-working|media-strip|review-thumb)\b/.test(block[1]!)) {
        expect(block[2]).not.toMatch(/backdrop-filter:\s*(?!none\b)blur/);
      }
    }
    const css = rawCss.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
    const ruleBody = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
      return m?.[1] ?? '';
    };

    // 1. 亮色与暗色主题均明确区分左侧（--gl-side）与右侧（--stage-bg）
    const rootBlock = ruleBody(':root');
    const darkBlock = ruleBody("[data-theme='dark']");
    expect(rootBlock).toContain('--gl-side:');
    expect(rootBlock).toContain('--gl-dock:');
    expect(rootBlock).toContain('--stage-bg:');
    expect(darkBlock).toContain('--gl-side:');
    expect(darkBlock).toContain('--gl-dock:');
    expect(darkBlock).toContain('--stage-bg:');

    // 2. 仅外层功能面板与浮动停靠条启用 backdrop-filter，内层唯一滚动容器 .chat-pane 不叠加 blur
    for (const sel of ['.tree-header', '.deck-left-col', '.chat-top-dock', '.chat-pane-composer', '.detail-drawer']) {
      expect(ruleBody(sel)).toContain('backdrop-filter:');
    }
    expect(ruleBody('.chat-pane')).not.toContain('backdrop-filter');

    // 3. 左侧按钮强制单行不折行（防止「+ 新篇章」竖排换行）
    expect(ruleBody('.chat-pane .btn,\n.chat-pane .chat-link-chip')).toContain('white-space: nowrap');

    // 4. 右侧内容舞台及流光动画卡片禁止叠加 backdrop-filter（防 glass-on-glass 与 GPU 过载）
    for (const sel of ['.deck-right-col', '.branch-project', '.worker-node', '.fx-working', '.fx-working::before']) {
      expect(ruleBody(sel)).not.toContain('backdrop-filter');
    }

    // 5. 系统“减弱透明度”与“增强对比度”无障碍降级规则就绪
    expect(css).toContain('@media (prefers-reduced-transparency: reduce)');
    expect(css).toContain('@media (prefers-contrast: more)');
    expect(css).toContain('backdrop-filter: none');
  });

  it('SettingsModal preserves unsaved Auditor model selection across live-state polls, blocks stale poll overwrite, and displays catalog label', async () => {
    const state = makeMockState([makeCard('p_mod', 'ProjModel', 'review')], 'global');
    let getCount = 0;
    let resolveStalePoll!: (val: DeckLiveState) => void;
    let savedAuditorModel = 'pro';

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      getLiveStateImpl: () => {
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve({
            ...state,
            settings: {
              ...state.settings!,
              models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
            },
          });
        }
        if (getCount === 2) {
          return new Promise<DeckLiveState>((resolve) => {
            resolveStalePoll = resolve;
          });
        }
        return Promise.resolve({
          ...state,
          settings: {
            ...state.settings!,
            models: { superagent: 'pro', worker: 'flash', auditor: savedAuditorModel },
          },
        });
      },
    });
    mock.controlSettings.mockImplementation(async (params) => {
      if (params.models?.auditor) {
        savedAuditorModel = params.models.auditor;
      }
      return {
        settings: {
          ...state.settings!,
          models: { superagent: 'pro', worker: 'flash', auditor: savedAuditorModel },
        },
        availableModels: state.availableModels,
        stats: state.memoryStats,
      };
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />,
      );
    });

    // 1) 打开设置弹窗并改选 Auditor 为目录模型 MODEL_PLACEHOLDER_M532 (Gemini 4 Neon)
    const openSettingsBtn = container.querySelector('[data-testid="open-settings-btn"]') as HTMLButtonElement;
    await act(async () => {
      openSettingsBtn.click();
    });
    const auditorSelect = container.querySelector('[data-testid="model-select-auditor"]') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(auditorSelect, 'MODEL_PLACEHOLDER_M532');
    });
    expect(auditorSelect.value).toBe('MODEL_PLACEHOLDER_M532');

    // 2) 未保存期间触发一次返回旧 pro 配置的轮询，下拉框应保持未保存的 MODEL_PLACEHOLDER_M532
    const refreshBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('立即刷新'),
    ) as HTMLButtonElement;
    await act(async () => {
      refreshBtn.click();
    });
    expect(auditorSelect.value).toBe('MODEL_PLACEHOLDER_M532');

    // 3) 发起一次在途慢轮询（稍后返回旧 pro），并在其完成前点击保存；保存后再让旧轮询落地
    await act(async () => {
      refreshBtn.click();
    });
    const saveBtn = container.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    await act(async () => {
      resolveStalePoll({
        ...state,
        settings: {
          ...state.settings!,
          models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
        },
      });
    });

    expect(mock.controlSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        models: expect.objectContaining({ auditor: 'MODEL_PLACEHOLDER_M532' }),
      }),
    );
    const auditorCol = container.querySelector('[data-testid="auditor-column"]')!;
    expect(auditorCol.textContent).toContain('AUDITOR · Gemini 4 Neon (High)');

    // 验证清理策略选择器也可设置并传给 controlSettings
    await act(async () => {
      openSettingsBtn.click();
    });
    const cleanupSelect = container.querySelector(
      '[data-testid="settings-auditor-cleanup-select"]',
    ) as HTMLSelectElement;
    expect(cleanupSelect.value).toBe('archive_then_delete');
    await act(async () => {
      setNativeValue(cleanupSelect, 'archive_only');
    });
    const saveBtn2 = container.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn2.click();
    });
    expect(mock.controlSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        action: 'update',
        auditorCleanupPolicy: 'archive_only',
      }),
    );
  });

  it('syncs Light/Dark theme via applyThemeContext, evicts stale host light vars, and ships dark media fallback', () => {
    try {
      applyThemeContext({
        theme: 'light',
        styles: {
          variables: {
            '--color-background-primary': '#ffffff',
            '--color-text-primary': '#111827',
          },
        },
      });
      expect(document.documentElement.getAttribute('data-theme')).toBe('light');
      expect(document.documentElement.style.getPropertyValue('--color-background-primary')).toBe(
        '#ffffff',
      );

      // 切到夜间模式且宿主未附带新 variables 时，应清除遗留浅色背景变量并切换 data-theme="dark"
      applyThemeContext({ theme: 'dark' });
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.style.getPropertyValue('--color-background-primary')).toBe('');

      // 即使宿主只改 styles.variables 而省略 theme 字段，也应依据背景亮度自动切暗色
      applyThemeContext({ theme: 'light' });
      applyThemeContext({
        styles: {
          variables: {
            '--color-background-primary': '#121820',
          },
        },
      });
      expect(document.documentElement.getAttribute('data-theme')).toBe('dark');

      const rawCss = fs.readFileSync(path.resolve(__dirname, '../../src/ui/styles.css'), 'utf8');
      expect(rawCss).toContain('@media (prefers-color-scheme: dark)');
      expect(rawCss).toContain(":root:not([data-theme='light'])");
    } finally {
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.classList.remove('dark');
      document.documentElement.style.removeProperty('color-scheme');
      document.documentElement.style.removeProperty('--color-background-primary');
      document.documentElement.style.removeProperty('--color-text-primary');
    }
  });

  it('renders hub bridge queue pill, bridge status summary, flush button, and watcherEnabled toggle', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const state: DeckLiveState = {
      generatedAt: '2026-12-13T03:00:00Z',
      runtimeEnv: { hasLsAddress: true, hasCsrfToken: true },
      kpis: {
        attention: 0,
        blockedOrStalled: 0,
        review: 0,
        working: 1,
        idleProjects: 0,
        totalProjects: 1,
        activeConversations: 1,
        needsMyAction: 0,
        auditPending: 0,
        reportOverdue: 0,
      },
      superAgentBrief: {
        headline: '事件桥 UI 测试',
        subheadline: '后台事件桥 UI 验证',
        overdueCount: 0,
        auditInboxCount: 0,
        auditBlockedProjects: [],
        actionItems: [],
      },
      settings: {
        memoryConsent: 'granted',
        memoryConsentAt: '2026-12-13T02:00:00Z',
        memoryStorageDir: null,
        activeDbPath: 'C:\\mock\\superagent.db',
        defaultDbPath: 'C:\\mock\\superagent.db',
        masterConversationId: 'conv-master-1',
        autoLlmAudit: true,
        watcherEnabled: true,
        models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
      },
      bridgeStatus: {
        enabled: true,
        leaseHeld: true,
        masterConversationId: 'conv-master-1',
        pendingCount: 2,
        failedCount: 0,
        sentLastHour: 3,
        maxWakeupsPerHour: 20,
        circuitOpen: false,
        lastError: null,
      },
      attentionQueue: [],
      projects: [makeCard('p_wrk', 'ProjWorking', 'working')],
      recentEvents: [],
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });

    const pill = container.querySelector('[data-testid="hub-bridge-pill"]') as HTMLButtonElement | null;
    expect(pill).not.toBeNull();
    expect(pill!.textContent).toBe('队列 2');

    // 点击队列胶囊打开设置弹窗，展示事件桥摘要与立即补发按钮
    await act(async () => {
      pill!.click();
    });
    const statusLine = container.querySelector('[data-testid="settings-bridge-status"]');
    expect(statusLine?.textContent).toContain('待补发 2');
    expect(statusLine?.textContent).toContain('3/20');

    const flushBtn = container.querySelector(
      '[data-testid="settings-flush-bridge-btn"]',
    ) as HTMLButtonElement | null;
    expect(flushBtn).not.toBeNull();
    await act(async () => {
      flushBtn!.click();
    });
    expect(mock.controlBridge).toHaveBeenCalledWith({ action: 'flush' });

    const watcherCheckbox = container.querySelector(
      '[data-testid="settings-watcher-checkbox"]',
    ) as HTMLInputElement;
    expect(watcherCheckbox.checked).toBe(true);
    await act(async () => {
      watcherCheckbox.click();
    });
    expect(watcherCheckbox.checked).toBe(false);

    const saveBtn = container.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    expect(mock.controlSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        watcherEnabled: false,
      }),
    );
  });

  it('updates Stage 2 autoAuditPolicy and maxAutoAuditsPerHour via SettingsModal and renders structured findings in DetailDrawer', async () => {
    const card = makeCard('p_risk', 'CoreRiskProj', 'review');
    const structuredAudit: AuditRecord = {
      id: 'aud_ui_struct_1',
      ticketId: card.activeTicket!.id,
      conversationId: 'conv-ui-risk-1',
      verdict: 'incomplete',
      evidence: {
        conversationId: 'conv-ui-risk-1',
        fileExists: true,
        totalSteps: 4,
        lastStepIndex: 3,
        commands: [],
        modifiedFiles: ['src/core/db.ts'],
        errors: [],
        truncatedStepsCount: 0,
        lastUserInput: '更新 schema',
        lastAssistantReply: '已更新',
        claimRisks: ['未执行测试命令'],
        suggestedVerdict: 'incomplete',
      },
      notes: '[独立二审 · [退回整改] incomplete] 缺少迁移单测',
      auditedAt: '2026-12-13T10:00:00Z',
      auditTier: 'deep_ai',
      deepStatus: 'completed',
      recommendation: 'revise',
      requirementSummary: '发现缺少 Schema v4 单测覆盖',
      auditorConversationId: 'conv-aud-ui-1',
      riskLevel: 'high',
      riskScore: 85,
      riskReasons: ['触及核心架构/契约文件 (db.ts)', '缺少 exit=0 验证'],
      findings: [
        {
          severity: 'high',
          title: '缺少迁移校验',
          filePath: 'src/core/db.ts',
          evidence: 'commands=0',
          recommendation: '补充单测后再交付',
        },
      ],
    };

    const cardWithAudit: ProjectDeckCard = {
      ...card,
      latestAudit: structuredAudit,
    };
    const state = makeMockState([cardWithAudit], 'global');

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      detail: {
        ticket: card.activeTicket,
        project: card.project,
        assignments: [],
        reports: [],
        attentions: [],
        audits: [structuredAudit],
        events: [],
        liveSnapshots: [],
        evidence: structuredAudit.evidence,
        conversations: [],
        summaryPacket: card.summaryPacket,
        turnDigest: null,
        memories: [],
        catalogSessions: [],
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });

    // 1) SettingsModal 修改三档策略与每小时配额并保存
    const openSettingsBtn = container.querySelector('[data-testid="open-settings-btn"]') as HTMLButtonElement;
    await act(async () => {
      openSettingsBtn.click();
    });

    const policySelect = container.querySelector(
      '[data-testid="settings-audit-policy-select"]',
    ) as HTMLSelectElement;
    const maxInput = container.querySelector(
      '[data-testid="settings-max-audits-input"]',
    ) as HTMLInputElement;
    expect(policySelect.value).toBe('risk_based');
    expect(maxInput.value).toBe('8');
    expect(container.querySelector('[data-testid="settings-drawer-footer"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="settings-dirty-hint"]')?.textContent).toContain('当前配置已保存');

    const summarySelect = container.querySelector('#model-select-summary') as HTMLSelectElement;
    await act(async () => {
      setNativeValue(summarySelect, 'flash_lite');
      setNativeValue(policySelect, 'all_code_changes');
      setNativeValue(maxInput, '15');
    });
    expect(container.querySelector('[data-testid="settings-dirty-hint"]')?.textContent).toContain('有未保存的配置更改');

    const saveBtn = container.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    expect(mock.controlSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        summaryModel: 'flash_lite',
        autoAuditPolicy: 'all_code_changes',
        maxAutoAuditsPerHour: 15,
        autoLlmAudit: true,
      }),
    );

    // 2) 打开 DetailDrawer 查看结构化 riskReasons 与 findings
    const inspectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看对照'),
    ) as HTMLButtonElement;
    expect(inspectBtn).toBeDefined();
    await act(async () => {
      inspectBtn.click();
    });

    const findingsBox = container.querySelector('[data-testid="drawer-audit-findings"]');
    expect(findingsBox).not.toBeNull();
    expect(findingsBox?.textContent).toContain('结构化审核发现 (1)');
    expect(findingsBox?.textContent).toContain('[high] 缺少迁移校验：commands=0');
    expect(container.textContent).toContain('风险因子：触及核心架构/契约文件 (db.ts)');
  });

  it('triggers debounced ui_route_preview in TaskComposer and switches target project on chip click', async () => {
    const cards = [makeCard('p_ois', 'OISCal_2025', 'working')];
    const state = makeMockState(cards, 'global');
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });

    const promptInput = container.querySelector(
      '[data-testid="composer-prompt-input"]',
    ) as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(promptInput, '检查 OISCal_2025 Stage 5 SR 容差');
    });

    // 等待 >300ms 防抖窗口让 previewRoute 完成并渲染候选芯片
    await act(async () => {
      await new Promise((r) => setTimeout(r, 360));
    });

    expect(mock.previewRoute).toHaveBeenCalledWith(
      expect.objectContaining({ query: '检查 OISCal_2025 Stage 5 SR 容差', limit: 3 }),
    );
    const previewBar = container.querySelector('[data-testid="route-preview-bar"]');
    expect(previewBar).not.toBeNull();
    expect(previewBar?.textContent).toContain('路由识别[高置信]');

    const routeChip = container.querySelector(
      '[data-testid="route-chip-p_ois"]',
    ) as HTMLButtonElement;
    expect(routeChip).not.toBeNull();
    await act(async () => {
      routeChip.click();
    });

    const advToggle = container.querySelector(
      '[data-testid="composer-advanced-toggle"]',
    ) as HTMLButtonElement;
    await act(async () => {
      advToggle.click();
    });
    const targetSelect = container.querySelector(
      '[data-testid="composer-target-select"]',
    ) as HTMLSelectElement;
    expect(targetSelect.value).toBe('p_ois');
  });

  it('supports P3-1 theme switching (aurora/space/ice) preserving manual choice across host changes, settings consent saving masterId, deep-audit picker & failed retry', async () => {
    try {
      const multiSessCard: ProjectDeckCard = {
        ...makeCard('p_multi', 'ProjMulti', 'working', { progressPct: null }),
        latestReport: null,
        liveSnapshots: [],
        activeConversations: [
          {
            conversationId: 'conv-sub-a',
            projectId: 'p_multi',
            title: '子任务 A',
            preview: '正在跑 A',
            stepCount: 4,
            lastModifiedTime: '2026-12-14T02:00:00Z',
            lastModifiedMs: Date.now() - 10_000,
            workspaceUris: [],
            workspacePaths: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: 'cascade',
            agentName: 'worker',
            parentConversationId: '',
            nestingDepth: 0,
            notFullyIdle: false,
            killed: false,
            lastUserInputTime: '2026-12-14T01:59:00Z',
            lastUserInputMs: Date.now() - 20_000,
            lastUserInputStepIndex: 0,
            groupId: '',
          },
          {
            conversationId: 'conv-sub-b',
            projectId: 'p_multi',
            title: '子任务 B',
            preview: '正在跑 B',
            stepCount: 5,
            lastModifiedTime: '2026-12-14T02:02:00Z',
            lastModifiedMs: Date.now() - 5_000,
            workspaceUris: [],
            workspacePaths: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: 'cascade',
            agentName: 'worker',
            parentConversationId: '',
            nestingDepth: 0,
            notFullyIdle: false,
            killed: false,
            lastUserInputTime: '2026-12-14T02:01:00Z',
            lastUserInputMs: Date.now() - 15_000,
            lastUserInputStepIndex: 0,
            groupId: '',
          },
        ],
        latestAudit: {
          id: 'aud_failed_1',
          ticketId: 'tkt_p_multi',
          conversationId: 'conv-sub-b',
          verdict: 'pass_offline',
          evidence: {
            conversationId: 'conv-sub-b',
            fileExists: true,
            totalSteps: 4,
            lastStepIndex: 3,
            commands: [],
            modifiedFiles: ['src/core/x.ts'],
            errors: [],
            truncatedStepsCount: 0,
            lastUserInput: '',
            lastAssistantReply: '',
            claimRisks: [],
            suggestedVerdict: 'pass_offline',
          },
          notes: '[自动回收] 二审超时',
          auditedAt: '2026-12-14T02:03:00Z',
          auditTier: 'rule_auto',
          deepStatus: 'failed',
        },
      };

      const state: DeckLiveState = {
        ...makeMockState([multiSessCard], 'global'),
        settings: {
          ...makeMockState([multiSessCard], 'global').settings!,
          memoryConsent: 'pending',
          masterConversationId: 'conv-master-keep',
          themeMode: 'aurora',
        },
        superAgentThreads: [
          {
            conversationId: 'conv-master-keep',
            title: 'Pinned Master',
            role: 'superagent',
            primaryProjectId: 'outside-of-project',
            primaryProjectName: '全局',
            linkedProjectIds: [],
            linkedProjectNames: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            isRunning: false,
            stepCount: 2,
            lastModifiedTime: '2026-12-14T02:00:00Z',
            lastModifiedMs: Date.now(),
            preview: '',
            dispatchedCount: 0,
            turnCount: 1,
          },
        ],
      };

      const mock = createMockBridge({
        capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
        surfaceHint: 'global',
        state,
        threadById: {
          'conv-master-keep': {
            conversationId: 'conv-master-keep',
            title: 'Pinned Master',
            role: 'superagent',
            primaryProjectId: 'outside-of-project',
            primaryProjectName: '全局',
            linkedProjectIds: [],
            linkedProjectNames: [],
            isRunning: false,
            fileExists: true,
            turnCount: 1,
            messages: [],
            dispatchLinks: [],
          },
        },
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
      });
      await showFullWorkspace();

      // 1) 重开恢复 Aurora 极光主题，且宿主切换 light 不覆盖手选主题
      expect(document.documentElement.getAttribute('data-deck-theme')).toBe('aurora');
      applyThemeContext({ theme: 'light' });
      expect(document.documentElement.getAttribute('data-deck-theme')).toBe('aurora');

      // 手动切回 ice 并验证立刻持久化
    const iceButton = container.querySelector('[data-testid="theme-ice"]') as HTMLButtonElement;
      await act(async () => {
      iceButton.click();
      });
      expect(document.documentElement.getAttribute('data-deck-theme')).toBe('ice');
      expect(mock.controlSettings).toHaveBeenCalledWith({ action: 'update', themeMode: 'ice' });

      // 2) 单活跃项目置中样式 + 「等待首次上报」+ 无虚假百分比 + 二审异常重试按钮
      const grid = container.querySelector('[data-testid="parallel-dept-grid"]');
      expect(grid?.classList.contains('is-single')).toBe(true);
      expect(container.textContent).toContain('等待首次上报');
      expect(container.querySelector('[data-testid="audit-failed-p_multi"]')).not.toBeNull();

      // 3) AuditorColumn 上直接点「重试复核」（带 explicitConvId）-> 走 controlTicket('deep_audit') 且不抢走左侧主控
      const retryBtn = container.querySelector('[data-testid="retry-deep-audit-p_multi"]') as HTMLButtonElement;
      await act(async () => {
        retryBtn.click();
      });
      expect(mock.controlTicket).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'deep_audit',
          projectId: 'p_multi',
          conversationId: 'conv-sub-b',
        }),
      );

      // 多候选项目在卡片内触发复核 -> 弹出 deep-audit-picker 明确选择，不猜第一条
      const cardRetryBtn = container.querySelector('[data-testid="card-retry-audit-p_multi"]') as HTMLButtonElement;
      await act(async () => {
        cardRetryBtn.click();
      });
      // 上面传入了 audit.conversationId 直接执行；若未传 convId（例如调用 picker）验证 picker：
      // 测试通过 settings 面板输入未提交主控 ID 直接点「授权并立即扫描建库」保留 masterConversationId
      const openSettingsBtn = container.querySelector('[data-testid="open-settings-btn"]') as HTMLButtonElement;
      await act(async () => {
        openSettingsBtn.click();
      });
      const masterInput = container.querySelector('[data-testid="settings-master-conv-input"]') as HTMLInputElement;
      await act(async () => {
        setNativeValue(masterInput, 'conv-master-unsaved');
      });
      const settingsGrantBtn = container.querySelector(
        '[data-testid="settings-grant-consent-btn"]',
      ) as HTMLButtonElement;
      await act(async () => {
        settingsGrantBtn.click();
      });
      expect(mock.controlSettings).toHaveBeenLastCalledWith(
        expect.objectContaining({
          action: 'grant_memory_consent',
          masterConversationId: 'conv-master-unsaved',
        }),
      );
    } finally {
      applyDeckThemeSelection('system', 'light');
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.removeAttribute('data-deck-theme');
      document.documentElement.classList.remove('dark');
    }
  });

  it('opens explicit deep-audit-picker on multi-session projects without stealing master thread', async () => {
    try {
      const multiIdleCard: ProjectDeckCard = {
        ...makeCard('p_pick', 'ProjPick', 'review', { withAudit: false }),
        activeTicket: null,
        latestAudit: null,
        summaryPacket: {
          ready: true,
          source: 'auto_summary',
          title: '多会话候选',
          summary: '待选会话',
          verifiedOffline: ['pnpm test'],
          pendingExternal: [],
          nextStep: null,
          generatedAt: '2026-12-14T02:01:00Z',
          blockedReason: null,
        },
        activeConversations: [],
        recentConversations: [
          {
            conversationId: 'conv-pick-1',
            projectId: 'p_pick',
            title: '候选一',
            preview: '',
            stepCount: 3,
            lastModifiedTime: '2026-12-14T02:00:00Z',
            lastModifiedMs: Date.now() - 10_000,
            workspaceUris: [],
            workspacePaths: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: 'cascade',
            agentName: 'worker',
            parentConversationId: '',
            nestingDepth: 0,
            notFullyIdle: false,
            killed: false,
            lastUserInputTime: '2026-12-14T01:59:00Z',
            lastUserInputMs: Date.now() - 20_000,
            lastUserInputStepIndex: 0,
            groupId: '',
          },
          {
            conversationId: 'conv-pick-2',
            projectId: 'p_pick',
            title: '候选二',
            preview: '',
            stepCount: 4,
            lastModifiedTime: '2026-12-14T02:01:00Z',
            lastModifiedMs: Date.now() - 5_000,
            workspaceUris: [],
            workspacePaths: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            source: 'cascade',
            agentName: 'worker',
            parentConversationId: '',
            nestingDepth: 0,
            notFullyIdle: false,
            killed: false,
            lastUserInputTime: '2026-12-14T02:00:00Z',
            lastUserInputMs: Date.now() - 15_000,
            lastUserInputStepIndex: 0,
            groupId: '',
          },
        ],
      };

      const state: DeckLiveState = {
        ...makeMockState([multiIdleCard], 'global'),
        superAgentThreads: [
          {
            conversationId: 'conv-sa-master',
            title: 'Master',
            role: 'superagent',
            primaryProjectId: 'outside-of-project',
            primaryProjectName: '全局',
            linkedProjectIds: [],
            linkedProjectNames: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            isRunning: false,
            stepCount: 2,
            lastModifiedTime: '2026-12-14T02:00:00Z',
            lastModifiedMs: Date.now(),
            preview: '',
            dispatchedCount: 0,
            turnCount: 1,
          },
        ],
      };
      const mock = createMockBridge({
        capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
        surfaceHint: 'global',
        state,
        threadById: {
          'conv-sa-master': {
            conversationId: 'conv-sa-master',
            title: 'Master',
            role: 'superagent',
            primaryProjectId: 'outside-of-project',
            primaryProjectName: '全局',
            linkedProjectIds: [],
            linkedProjectNames: [],
            isRunning: false,
            fileExists: true,
            turnCount: 1,
            messages: [],
            dispatchLinks: [],
          },
        },
      });

      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
      });

      const deepBtn = container.querySelector('[data-testid="deep-audit-p_pick"]') as HTMLButtonElement;
      await act(async () => {
        deepBtn.click();
      });

      expect(mock.controlTicket).not.toHaveBeenCalled();
      const picker = container.querySelector('[data-testid="deep-audit-picker"]');
      expect(picker).not.toBeNull();

      const pickB = container.querySelector('[data-testid="deep-audit-pick-conv-pick-2"]') as HTMLButtonElement;
      await act(async () => {
        pickB.click();
      });
      expect(mock.controlTicket).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'deep_audit',
          projectId: 'p_pick',
          conversationId: 'conv-pick-2',
        }),
      );
      expect(mock.sendSuperAgentMessage).not.toHaveBeenCalled();
      expect(container.querySelector('[data-testid="superagent-chat-pane"]')?.textContent).toContain('Master');
    } finally {
      applyDeckThemeSelection('system', 'light');
      document.documentElement.removeAttribute('data-theme');
      document.documentElement.removeAttribute('data-deck-theme');
      document.documentElement.classList.remove('dark');
    }
  });

  it('locates dispatch receipts without altering master recipient, supports follow-up tags, and restores focus on DetailDrawer Esc', async () => {
    const idleCard = makeCard('p_idle_loc', 'IdleTarget', 'idle');
    const alphaConvA = {
      conversationId: 'conv-alpha-a',
      projectId: 'p_alpha',
      title: 'Worker A 主线修复',
      preview: '执行中 A',
      workspaceUris: [] as string[],
      workspacePaths: [] as string[],
      status: 'CASCADE_RUN_STATUS_RUNNING',
      source: 'cascade',
      agentName: 'worker',
      parentConversationId: '',
      nestingDepth: 0,
      stepCount: 4,
      lastModifiedTime: '2026-12-14T03:00:00Z',
      lastModifiedMs: Date.now(),
      notFullyIdle: true,
      killed: false,
      lastUserInputTime: '2026-12-14T03:00:00Z',
      lastUserInputMs: Date.now(),
      lastUserInputStepIndex: 0,
      groupId: '',
    };
    const alphaConvB = {
      conversationId: 'conv-alpha-b',
      projectId: 'p_alpha',
      title: 'Worker B 独立单测',
      preview: '执行中 B',
      workspaceUris: [] as string[],
      workspacePaths: [] as string[],
      status: 'CASCADE_RUN_STATUS_IDLE',
      source: 'cascade',
      agentName: 'worker',
      parentConversationId: '',
      nestingDepth: 0,
      stepCount: 5,
      lastModifiedTime: '2026-12-14T03:01:00Z',
      lastModifiedMs: Date.now(),
      notFullyIdle: false,
      killed: false,
      lastUserInputTime: '2026-12-14T03:01:00Z',
      lastUserInputMs: Date.now(),
      lastUserInputStepIndex: 0,
      groupId: '',
    };
    const alphaCard: ProjectDeckCard = {
      ...makeCard('p_alpha', 'ProjAlpha', 'working'),
      activeConversations: [alphaConvA, alphaConvB],
    };

    const state: DeckLiveState = {
      ...makeMockState([alphaCard, idleCard], 'global'),
      superAgentThreads: [
        {
          conversationId: 'conv-sa-master',
          title: 'Master',
          role: 'superagent',
          primaryProjectId: 'outside-of-project',
          primaryProjectName: '全局',
          linkedProjectIds: ['p_alpha', 'p_idle_loc'],
          linkedProjectNames: ['ProjAlpha', 'IdleTarget'],
          status: 'CASCADE_RUN_STATUS_IDLE',
          isRunning: false,
          stepCount: 5,
          lastModifiedTime: '2026-12-14T03:01:00Z',
          lastModifiedMs: Date.now(),
          preview: '',
          dispatchedCount: 3,
          turnCount: 2,
        },
      ],
    };

    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      getTicketDetailImpl: async ({ conversationId }) => ({
        ticket: alphaCard.activeTicket ?? null,
        project: alphaCard.project,
        assignments: [],
        reports: [],
        attentions: [],
        audits: [],
        events: [],
        liveSnapshots: [],
        evidence: null,
        conversations: [
          conversationId === 'conv-alpha-b' ? alphaConvB : alphaConvA,
        ],
        summaryPacket: alphaCard.summaryPacket,
        turnDigest: alphaCard.turnDigest,
        memories: [],
        catalogSessions: [],
      }),
      threadById: {
        'conv-sa-master': {
          conversationId: 'conv-sa-master',
          title: 'Master',
          role: 'superagent',
          primaryProjectId: 'outside-of-project',
          primaryProjectName: '全局',
          linkedProjectIds: ['p_alpha', 'p_idle_loc'],
          linkedProjectNames: ['ProjAlpha', 'IdleTarget'],
          isRunning: false,
          fileExists: true,
          turnCount: 1,
          dispatchLinks: [],
          messages: [
            {
              id: 'd-1',
              role: 'dispatch',
              text: '新派发 B 会话',
              stepIndex: 2,
              timestamp: '2026-12-14T03:00:10Z',
              dispatchLink: {
                ticketId: 'tkt-b',
                projectId: 'p_alpha',
                projectName: 'ProjAlpha',
                title: '补齐单测 B',
                targetConversationId: 'conv-alpha-b',
                assignmentId: 'asg-b-99',
                dispatchKind: 'reuse',
                sessionTitle: 'Worker B 独立单测',
                auditStatus: 'pass_offline',
                mode: 'direct_rpc',
                stepIndex: 2,
                timestamp: '2026-12-14T03:00:10Z',
              },
            },
            {
              id: 'd-2',
              role: 'dispatch',
              text: '部分派发失败',
              stepIndex: 3,
              timestamp: '2026-12-14T03:00:20Z',
              dispatchLink: {
                ticketId: null,
                projectId: 'p_idle_loc',
                projectName: 'IdleTarget',
                title: '空闲项目重试',
                targetConversationId: null,
                dispatchKind: 'failed',
                error: '目标会话正在执行中，派发已拦截',
                mode: 'direct_rpc',
                stepIndex: 3,
                timestamp: '2026-12-14T03:00:20Z',
              },
            },
          ],
        },
      },
    });

    const rootEl = document.createElement('div');
    container = rootEl;
    document.body.appendChild(rootEl);
    root = createRoot(rootEl);

    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });

    // 1) 回执卡正确渲染 dispatchKind、assignmentId、sessionTitle、auditStatus 与失败原因
    const receipts = rootEl.querySelectorAll('[data-testid="dispatch-link-card"]');
    expect(receipts).toHaveLength(2);
    expect(receipts[0]?.textContent).toContain('复用会话');
    expect(receipts[0]?.textContent).toContain('asg-b-99');
    expect(receipts[0]?.textContent).toContain('离线通过');
    expect(receipts[1]?.querySelector('[data-testid="dispatch-link-error"]')?.textContent).toContain(
      '目标会话正在执行中',
    );

    // 2) 点击第 1 条回执只高亮右栏 ProjAlpha & conv-alpha-b，发消息仍发到 Master
    await act(async () => {
      (receipts[0] as HTMLElement).click();
    });
    expect(
      rootEl.querySelector('[data-node-id="proj-p_alpha"]')?.getAttribute('data-located'),
    ).toBe('true');
    expect(
      rootEl.querySelector('[data-worker-conv-id="conv-alpha-b"]')?.getAttribute('data-located'),
    ).toBe('true');
    expect(
      rootEl.querySelector('[data-worker-conv-id="conv-alpha-a"]')?.getAttribute('data-located'),
    ).toBe('false');

    // 点击第 2 条失败回执（归属空闲项目）会自动展开空闲组并高亮项目本身
    await act(async () => {
      (receipts[1] as HTMLElement).click();
    });
    expect(
      rootEl.querySelector('[data-node-id="proj-p_idle_loc"]')?.getAttribute('data-located'),
    ).toBe('true');

    const input = rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(input, '普通指令仍在主控');
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement).click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'conv-sa-master', message: '普通指令仍在主控' }),
    );

    // 3) DetailDrawer Esc 关闭并恢复触发按钮焦点；「让主控跟进」挂载可移除标签，收件人仍为主控
    const detailBtn = rootEl.querySelector(
      '[data-worker-conv-id="conv-alpha-a"] button.btn-primary',
    ) as HTMLButtonElement | null;
    expect(detailBtn).not.toBeNull();
    detailBtn!.focus();
    expect(document.activeElement).toBe(detailBtn);

    await act(async () => {
      detailBtn!.click();
    });
    expect(rootEl.querySelector('.detail-drawer')).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(rootEl.querySelector('.detail-drawer')).toBeNull();
    expect(document.activeElement).toBe(detailBtn);

    // 再次打开详情点击「让主控跟进」，可移除，重新挂载后随消息一并发送给主控
    await act(async () => {
      detailBtn!.click();
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="drawer-follow-up-btn"]') as HTMLButtonElement).click();
    });
    expect(rootEl.querySelector('[data-testid="master-context-tag"]')?.textContent).toContain(
      'ProjAlpha ›',
    );
    await act(async () => {
      (rootEl.querySelector('[data-testid="remove-master-context-btn"]') as HTMLButtonElement).click();
    });
    expect(rootEl.querySelector('[data-testid="master-context-tag"]')).toBeNull();

    await act(async () => {
      detailBtn!.click();
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="drawer-follow-up-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      setNativeValue(
        rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement,
        '请主控核查进展',
      );
    });
    mock.sendSuperAgentMessage.mockClear();
    await act(async () => {
      (rootEl.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement).click();
    });
    expect(mock.sendSuperAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'conv-sa-master',
        message: expect.stringContaining('[跟进上下文：项目=ProjAlpha (p_alpha)'),
      }),
    );
  });

  it('isolates Worker direct chat drafts, guards busy & stale fetches, skips empty return sync, and deduplicates return summary sync', async () => {
    const betaCard: ProjectDeckCard = {
      ...makeCard('p_beta', 'ProjBeta', 'working'),
      ticketConversations: [{ ticketId: 'tkt_p_beta', conversationId: 'conv-beta-a' }],
      latestReport: null,
      liveSnapshots: [],
      activeConversations: [
        {
          conversationId: 'conv-beta-a',
          projectId: 'p_beta',
          title: 'Worker A',
          preview: '',
          workspaceUris: [],
          workspacePaths: [],
          status: 'CASCADE_RUN_STATUS_IDLE',
          source: 'cascade',
          agentName: 'worker',
          parentConversationId: '',
          nestingDepth: 0,
          stepCount: 3,
          lastModifiedTime: '2026-12-14T03:10:00Z',
          lastModifiedMs: Date.now(),
          notFullyIdle: false,
          killed: false,
          lastUserInputTime: '2026-12-14T03:10:00Z',
          lastUserInputMs: Date.now(),
          lastUserInputStepIndex: 0,
          groupId: '',
        },
        {
          conversationId: 'conv-beta-b',
          projectId: 'p_beta',
          title: 'Worker B',
          preview: '',
          workspaceUris: [],
          workspacePaths: [],
          status: 'CASCADE_RUN_STATUS_IDLE',
          source: 'cascade',
          agentName: 'worker',
          parentConversationId: '',
          nestingDepth: 0,
          stepCount: 4,
          lastModifiedTime: '2026-12-14T03:11:00Z',
          lastModifiedMs: Date.now(),
          notFullyIdle: false,
          killed: false,
          lastUserInputTime: '2026-12-14T03:11:00Z',
          lastUserInputMs: Date.now(),
          lastUserInputStepIndex: 0,
          groupId: '',
        },
      ],
    };

    const state: DeckLiveState = {
      ...makeMockState([betaCard], 'global'),
      superAgentThreads: [
        {
          conversationId: 'conv-master-b',
          title: 'Master B',
          role: 'superagent',
          primaryProjectId: 'outside-of-project',
          primaryProjectName: '全局',
          linkedProjectIds: ['p_beta'],
          linkedProjectNames: ['ProjBeta'],
          status: 'CASCADE_RUN_STATUS_IDLE',
          isRunning: false,
          stepCount: 2,
          lastModifiedTime: '2026-12-14T03:11:00Z',
          lastModifiedMs: Date.now(),
          preview: '',
          dispatchedCount: 0,
          turnCount: 1,
        },
      ],
    };

    let resolveLateA: ((p: ConversationThreadPayload) => void) | null = null;
    let sendCallSeq = 0;
    const mock = createMockBridge({
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
      state,
      getTicketDetailImpl: async ({ conversationId }) => ({
        ticket: betaCard.activeTicket ?? null,
        project: betaCard.project,
        assignments: [],
        reports: [],
        attentions: [],
        audits: [],
        events: [],
        liveSnapshots: [],
        evidence: null,
        // 项目会话按活跃时间返回，用户点选的会话不一定在第一位。
        selectedConversationId: conversationId,
        conversations: betaCard.activeConversations,
        summaryPacket: betaCard.summaryPacket,
        turnDigest: betaCard.turnDigest,
        memories: [],
        catalogSessions: [],
      }),
      getConversationThreadImpl: async ({ conversationId }) => {
        if (conversationId === 'conv-beta-a') {
          return await new Promise<ConversationThreadPayload>((resolve) => {
            resolveLateA = resolve;
          });
        }
        return {
          conversationId,
          title: conversationId === 'conv-beta-b' ? 'Worker B Thread' : 'Master B',
          role: conversationId === 'conv-master-b' ? 'superagent' : 'project',
          primaryProjectId: conversationId === 'conv-master-b' ? 'outside-of-project' : 'p_beta',
          primaryProjectName: conversationId === 'conv-master-b' ? '全局' : 'ProjBeta',
          linkedProjectIds: ['p_beta'],
          linkedProjectNames: ['ProjBeta'],
          isRunning: false,
          fileExists: true,
          turnCount: 1,
          messages: [
            {
              id: `msg-${conversationId}`,
              role: 'assistant',
              text: conversationId === 'conv-beta-b' ? 'B 线程消息' : '主控消息',
              stepIndex: 1,
              timestamp: '2026-12-14T03:11:00Z',
            },
          ],
          dispatchLinks: [],
        };
      },
      sendSuperAgentMessageImpl: async (params): Promise<UiSendChatResult> => {
        sendCallSeq += 1;
        // 第 1 次直聊 B 模拟忙态拦截；第 2 次直聊 B 成功；返回同步第 1 次失败，第 2 次重试后入队成功
        if (params.conversationId === 'conv-beta-b' && sendCallSeq === 1) {
          return {
            mode: 'busy',
            conversationId: 'conv-beta-b',
            delivered: false,
            targetBusy: true,
            targetRunState: 'RUNNING',
            error: 'Worker B 正在执行中（未入队）',
            lsSource: 'daemon_hub',
          };
        }
        if (params.conversationId === 'conv-beta-b') {
          return {
            mode: 'sent_existing',
            conversationId: 'conv-beta-b',
            delivered: true,
            lsSource: 'daemon_hub',
          };
        }
        if (params.conversationId === 'conv-master-b' && sendCallSeq === 3) {
          return {
            mode: 'unavailable',
            conversationId: 'conv-master-b',
            delivered: false,
            error: '主控网络暂时不可达',
            lsSource: 'none',
          };
        }
        return {
          mode: 'busy',
          conversationId: params.conversationId ?? null,
          delivered: false,
          queued: true,
          targetBusy: true,
          deliveryId: 'bdlv-sync-1',
          lsSource: 'daemon_hub',
        };
      },
    });

    const rootEl = document.createElement('div');
    container = rootEl;
    document.body.appendChild(rootEl);
    root = createRoot(rootEl);

    await act(async () => {
      root!.render(<App bridgeFactory={() => mock.bridge} initialState={state} pollIntervalMs={0} />);
    });
    await showFullWorkspace();

    // 1) 在主控写一段未发送草稿与附件，随后打开 A 空直聊直接返回（空直聊不回传，主控草稿与附件保持完整）
    const masterInput = rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(masterInput, '主控未发完草稿');
    });
    const fileInput = rootEl.querySelector('[data-testid="composer-file-input"]') as HTMLInputElement;
    const mockFile = new File([new Uint8Array([137, 80, 78, 71])], 'master-note.png', {
      type: 'image/png',
    });
    Object.defineProperty(fileInput, 'files', { value: [mockFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(rootEl.querySelector('[data-testid="composer-attachments"]')?.textContent).toContain(
      'master-note.png',
    );

    const workers = rootEl.querySelectorAll('[data-node-id^="worker-p_beta-"]');
    expect(workers).toHaveLength(2);
    await act(async () => {
      (
        rootEl.querySelector('[data-worker-conv-id="conv-beta-a"] button.btn-primary') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="drawer-direct-chat-btn"]') as HTMLButtonElement).click();
    });
    expect(rootEl.querySelector('[data-testid="direct-chat-banner"]')?.textContent).toContain(
      'ProjBeta › Worker A',
    );
    expect(
      (rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement).value,
    ).toBe('');
    expect(rootEl.querySelector('[data-testid="composer-attachments"]')).toBeNull();

    // 空直聊点击返回：不发回传请求，且主控草稿和附件完整保留
    await act(async () => {
      (rootEl.querySelector('[data-testid="return-to-master-btn"]') as HTMLButtonElement).click();
    });
    expect(mock.sendSuperAgentMessage).not.toHaveBeenCalled();
    expect(
      (rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement).value,
    ).toBe('主控未发完草稿');
    expect(rootEl.querySelector('[data-testid="composer-attachments"]')?.textContent).toContain(
      'master-note.png',
    );

    // 2) 迟到响应防护：先切入 B（快速），再结算此前迟到的 A 响应，B 线程不被 A 覆盖
    await act(async () => {
      (
        rootEl.querySelector('[data-testid="worker-inspect-btn-1"]') as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="drawer-direct-chat-btn"]') as HTMLButtonElement).click();
    });
    expect(rootEl.querySelector('[data-testid="direct-chat-banner"]')?.textContent).toContain(
      'Worker B',
    );
    expect(rootEl.textContent).toContain('B 线程消息');

    await act(async () => {
      resolveLateA?.({
        conversationId: 'conv-beta-a',
        title: 'Worker A 迟到',
        role: 'project',
        primaryProjectId: 'p_beta',
        primaryProjectName: 'ProjBeta',
        linkedProjectIds: ['p_beta'],
        linkedProjectNames: ['ProjBeta'],
        isRunning: false,
        fileExists: true,
        turnCount: 1,
        messages: [
          {
            id: 'msg-late-a',
            role: 'assistant',
            text: '不该出现的迟到 A 消息',
            stepIndex: 1,
            timestamp: '2026-12-14T03:10:00Z',
          },
        ],
        dispatchLinks: [],
      });
    });
    expect(rootEl.textContent).not.toContain('不该出现的迟到 A 消息');
    expect(rootEl.textContent).toContain('B 线程消息');

    // 3) B 直聊遇忙保留草稿（且不宣称入队），再重发成功
    const bInput = rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setNativeValue(bInput, '请补充空值单测');
    });
    await act(async () => {
      (rootEl.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement).click();
    });
    expect(rootEl.textContent).toContain('Worker B 正在执行中（未入队）');
    expect(
      (rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement).value,
    ).toBe('请补充空值单测');

    await act(async () => {
      (rootEl.querySelector('[data-testid="composer-submit-btn"]') as HTMLButtonElement).click();
    });
    expect(
      (rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement).value,
    ).toBe('');

    // 4) 返回主控：恢复主控草稿；首次同步失败不显示已同步；点击重试后使用同 dedupeKey 入队
    await act(async () => {
      (rootEl.querySelector('[data-testid="return-to-master-btn"]') as HTMLButtonElement).click();
    });
    expect(
      (rootEl.querySelector('[data-testid="composer-prompt-input"]') as HTMLTextAreaElement).value,
    ).toBe('主控未发完草稿');

    const failBanner = rootEl.querySelector('[data-testid="return-sync-banner"]');
    expect(failBanner?.getAttribute('data-sync-state')).toBe('failed');
    expect(failBanner?.textContent).toContain('主控网络暂时不可达');
    expect(failBanner?.textContent).not.toContain('已送达');

    const retryBtn = rootEl.querySelector('[data-testid="retry-return-sync-btn"]') as HTMLButtonElement;
    await act(async () => {
      retryBtn.click();
    });
    const queuedBanner = rootEl.querySelector('[data-testid="return-sync-banner"]');
    expect(queuedBanner?.getAttribute('data-sync-state')).toBe('pending_busy');
    expect(queuedBanner?.textContent).toContain('Outbox');

    const syncCalls = mock.sendSuperAgentMessage.mock.calls.filter(
      (c) => c[0]?.conversationId === 'conv-master-b',
    );
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[0]?.[0]?.dedupeKey).toBe(syncCalls[1]?.[0]?.dedupeKey);
    expect(syncCalls[0]?.[0]?.enqueueOnBusy).toBe(true);
  });

  it('distinguishes revise delivery state without premature status, enforces double-submit lock, and deduplicates event-driven SVG flows', async () => {
    const revPendingCard: ProjectDeckCard = {
      ...makeCard('p_rev', 'ProjRevise', 'review', { withAudit: true }),
      latestAudit: {
        ...makeCard('p_rev', 'ProjRevise', 'review', { withAudit: true }).latestAudit!,
        auditTier: 'deep_ai',
        deepStatus: 'completed',
        recommendation: 'revise',
        verdict: 'incomplete',
      },
      reviseStatus: {
        deliveryId: 'bdlv-rev-1',
        auditId: 'aud-rev-1',
        status: 'pending',
        round: 1,
        maxRounds: 2,
        lastError: 'target_busy:RUNNING',
        updatedAt: '2026-12-14T04:00:00Z',
      },
    };
    const appCard: ProjectDeckCard = {
      ...makeCard('p_app', 'ProjApprove', 'review', { withAudit: true }),
      latestAudit: {
        ...makeCard('p_app', 'ProjApprove', 'review', { withAudit: true }).latestAudit!,
        auditTier: 'deep_ai',
        deepStatus: 'completed',
        recommendation: 'approve',
        verdict: 'pass_offline',
      },
    };

    const rectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('tree-stage')) {
          return { left: 0, top: 0, right: 900, bottom: 700, width: 900, height: 700, x: 0, y: 0, toJSON: () => ({}) };
        }
        if (this.classList.contains('project-glass')) {
          const x = this.querySelector('[data-project-id="p_rev"]') ? 120 : 420;
          return new DOMRect(x, 260, 260, 300);
        }
        const nid = this.getAttribute('data-node-id');
        if (nid) {
          const offset = nid.startsWith('audit') ? 600 : nid === 'hub' ? 300 : 120;
          return { left: offset, top: 80, right: offset + 120, bottom: 160, width: 120, height: 80, x: offset, y: 80, toJSON: () => ({}) };
        }
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
      });

    try {
      const baseState: DeckLiveState = {
        ...makeMockState([revPendingCard, appCard], 'global'),
        recentEvents: [
          {
            id: 101,
            conversationId: 'conv_p_rev',
            projectId: 'p_rev',
            eventType: 'audit',
            payload: { verdict: 'incomplete', recommendation: 'revise' },
            createdAt: '2026-12-14T04:00:00Z',
          },
        ],
      };

      let resolveCtrl: (() => void) | null = null;
      let currentLive = baseState;
      const mock = createMockBridge({
        capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
        surfaceHint: 'global',
        state: baseState,
        getLiveStateImpl: async () => currentLive,
      });
      mock.controlTicket.mockImplementation(
        async () =>
          await new Promise<Record<string, unknown>>((resolve) => {
            resolveCtrl = () => resolve({});
          }),
      );

      const rootEl = document.createElement('div');
      container = rootEl;
      document.body.appendChild(rootEl);
      root = createRoot(rootEl);

      await act(async () => {
        root!.render(<App bridgeFactory={() => mock.bridge} initialState={baseState} pollIntervalMs={0} />);
      });

      // 1) pending 整改不得显示「正在整改」，approve 明确标注「二审建议放行」，且首次加载基线事件不触发 .link-flow-once
      const revBadge = rootEl.querySelector('[data-testid="revise-status-p_rev"]');
      expect(revBadge?.textContent).toContain('整改待投递');
      expect(revBadge?.textContent).not.toContain('正在整改');
      expect(rootEl.querySelector('[data-testid="card-revise-status"]')?.textContent).not.toContain(
        '正在整改',
      );
      expect(rootEl.querySelector('[data-testid="audit-approve-hint-p_app"]')?.textContent).toContain(
        '二审建议放行',
      );
      expect(rootEl.querySelectorAll('[data-testid="event-flow-pulse"]')).toHaveLength(0);

      // 2) 当投递变为 sent 时才显示「正在整改」/「已送达整改」，且仅对新增事件 ID 触发一次单次动画
      const sentState: DeckLiveState = {
        ...makeMockState(
          [
            {
              ...revPendingCard,
              reviseStatus: {
                ...revPendingCard.reviseStatus!,
                status: 'sent',
                lastError: null,
              },
            },
            appCard,
          ],
          'global',
        ),
        recentEvents: [
          ...baseState.recentEvents,
          {
            id: 102,
            conversationId: 'conv_p_rev',
            projectId: 'p_rev',
            eventType: 'audit',
            payload: { verdict: 'incomplete', recommendation: 'revise' },
            createdAt: '2026-12-14T04:01:00Z',
          },
        ],
      };
      currentLive = sentState;
      await act(async () => {
        (rootEl.querySelector('.tree-header button.btn-accent') as HTMLButtonElement).click();
      });

      expect(rootEl.querySelector('[data-testid="revise-status-p_rev"]')?.textContent).toContain(
        '已送达整改',
      );
      expect(rootEl.querySelector('[data-testid="card-revise-status"]')?.textContent).toContain(
        '正在整改',
      );
      const pulses = rootEl.querySelectorAll('[data-testid="event-flow-pulse"]');
      expect(pulses).toHaveLength(1);
      expect(pulses[0]?.getAttribute('data-event-key')).toBe('ev-102');
      expect(pulses[0]?.getAttribute('d')).toBe('M660 160 C660 210 250 210 250 260');
      expect(pulses[0]?.getAttribute('data-variant')).toBe('revise');

      // 3) 连续点击两次批准按钮：防重锁确保期间只发送一次 controlTicket 请求
      const approveBtn = rootEl.querySelector(
        '[data-testid="audit-ack-p_app"]',
      ) as HTMLButtonElement;
      await act(async () => {
        approveBtn.click();
        approveBtn.click();
      });
      expect(mock.controlTicket).toHaveBeenCalledTimes(1);
      await act(async () => {
        resolveCtrl?.();
      });
    } finally {
      rectSpy.mockRestore();
    }
  });
});

describe('P3-4 Bridge Ops UI & top-bar alert', () => {
  it('displays topbar-bridge-alert on pending/failed/circuitOpen and opens Bridge Ops with 5 statuses, retry lock, dirty-policy preservation, and error surfacing', async () => {
    const caps: HostCapabilitiesSummary = {
      canCallTools: true,
      canMessage: false,
      canUpdateContext: false,
    };
    const policy = {
      notifyWorkerOnResolve: true,
      wakeOnAttention: true,
      wakeOnStalled: true,
      wakeOnAuditHighRisk: true,
      wakeOnWorkerReady: false,
      wakeOnReportOverdue: false,
      coalesceWindowSec: 10,
      cooldownSec: 30,
      maxWakeupsPerHour: 20,
      pollIntervalSec: 4,
    };
    const deliveries: readonly BridgeDeliveryRecord[] = [
      { id: 'd-pend', dedupeKey: 'k1', direction: 'to_commander', targetConversationId: 'conv-m-1111', sourceTicketId: 't-1', sourceConversationId: 'conv-w-1', triggerType: 'worker_attention', payloadText: '', payloadPreview: '待拍板', status: 'pending', attemptCount: 1, nextRetryAt: null, lastError: 'target_busy:RUNNING', createdAt: '2026-12-14T00:00:00Z', sentAt: null },
      { id: 'd-sent', dedupeKey: 'k2', direction: 'to_worker', targetConversationId: 'conv-w-2222', sourceTicketId: 't-1', sourceConversationId: null, triggerType: 'attention_resolved', payloadText: '', payloadPreview: '已拍板', status: 'sent', attemptCount: 1, nextRetryAt: null, lastError: null, createdAt: '2026-12-14T00:00:00Z', sentAt: '2026-12-14T00:01:00Z' },
      { id: 'd-fail', dedupeKey: 'k3', direction: 'to_commander', targetConversationId: 'conv-m-1111', sourceTicketId: 't-1', sourceConversationId: 'conv-w-2', triggerType: 'audit_high_risk', payloadText: '', payloadPreview: '高危告警', status: 'failed', attemptCount: 10, nextRetryAt: null, lastError: 'LS 503 unavailable', createdAt: '2026-12-14T00:02:00Z', sentAt: null },
      { id: 'd-skip', dedupeKey: 'k4', direction: 'to_worker', targetConversationId: 'conv-w-2222', sourceTicketId: 't-1', sourceConversationId: null, triggerType: 'audit_revise', payloadText: '', payloadPreview: '退回整改', status: 'skipped', attemptCount: 1, nextRetryAt: null, lastError: 'no_session', createdAt: '2026-12-14T00:03:00Z', sentAt: null },
      { id: 'd-supp', dedupeKey: 'k5', direction: 'to_commander', targetConversationId: 'conv-m-1111', sourceTicketId: 't-1', sourceConversationId: 'conv-w-3', triggerType: 'worker_stalled', payloadText: '', payloadPreview: '卡死压制', status: 'suppressed', attemptCount: 0, nextRetryAt: null, lastError: 'hourly_quota_exceeded', createdAt: '2026-12-14T00:04:00Z', sentAt: null },
    ];

    const baseState = makeMockState([makeCard('p1', 'ProjAlpha', 'idle')], 'global');
    const cleanStatus = {
      enabled: true,
      leaseHeld: true,
      masterConversationId: 'conv-m-1111',
      pendingCount: 0,
      failedCount: 0,
      sentLastHour: 1,
      maxWakeupsPerHour: 20,
      circuitOpen: false,
      lastError: null,
    };

    const host = document.createElement('div');
    document.body.appendChild(host);
    container = host;
    const mountedRoot = createRoot(host);
    root = mountedRoot;

    const renderWithStatus = async (key: string, status: typeof cleanStatus) => {
      const state: DeckLiveState = { ...baseState, bridgeStatus: status };
      const b = createMockBridge({ state, capabilities: caps, surfaceHint: 'global' });
      await act(async () => {
        mountedRoot.render(
          <App
            key={key}
            bridgeFactory={() => b.bridge}
            initialState={state}
            initialSurface="global"
            initialCapabilities={caps}
            pollIntervalMs={0}
          />,
        );
      });
    };

    // 1. 无积压、无失败且未熔断时不展示顶栏告警
    await renderWithStatus('clean', cleanStatus);
    expect(host.querySelector('[data-testid="topbar-bridge-alert"]')).toBeNull();

    // 2. pendingCount > 0 且 failedCount === 0 时提示“待补发”
    await renderWithStatus('pending', { ...cleanStatus, pendingCount: 3, failedCount: 0 });
    expect(host.querySelector('[data-testid="topbar-bridge-alert"]')?.textContent).toContain('待补发 3');

    // 3. circuitOpen 时提示“事件桥已熔断”
    await renderWithStatus('circuit', { ...cleanStatus, circuitOpen: true });
    expect(host.querySelector('[data-testid="topbar-bridge-alert"]')?.textContent).toContain('事件桥已熔断');

    // 4. 仅 failedCount > 0 且无 pending 积压时仍提示“投递失败 1”，点击打开 SettingsPanel Bridge Ops
    let resolveRetry: (() => void) | null = null;
    let shouldFailSave = false;
    const stateFailedOnly: DeckLiveState = {
      ...baseState,
      bridgeStatus: { ...cleanStatus, pendingCount: 0, failedCount: 1, sentLastHour: 2 },
    };
    const b2 = createMockBridge({
      state: stateFailedOnly,
      capabilities: caps,
      surfaceHint: 'global',
      controlBridgeImpl: async (params: UiBridgeControlInput): Promise<UiBridgeControlResult> => {
        if (params.action === 'retry') {
          await new Promise<void>((r) => {
            resolveRetry = r;
          });
        }
        if (params.action === 'update_policy' && shouldFailSave) {
          throw new Error('bridge_write_denied');
        }
        const nextPolicy =
          params.action === 'update_policy' && params.policy ? { ...policy, ...params.policy } : policy;
        return {
          bridgeStatus: stateFailedOnly.bridgeStatus!,
          policy: nextPolicy,
          deliveries,
        };
      },
    });
    await act(async () => {
      mountedRoot.render(
        <App
          key="failed-only"
          bridgeFactory={() => b2.bridge}
          initialState={stateFailedOnly}
          initialSurface="global"
          initialCapabilities={caps}
          pollIntervalMs={0}
        />,
      );
    });
    const alertBtn = host.querySelector<HTMLButtonElement>('[data-testid="topbar-bridge-alert"]');
    expect(alertBtn).not.toBeNull();
    expect(alertBtn?.textContent).toContain('投递失败 1');

    await act(async () => {
      alertBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    const listEl = host.querySelector('[data-testid="bridge-deliveries-list"]');
    expect(listEl?.textContent).toContain('等待投递');
    expect(listEl?.textContent).toContain('已发送');
    expect(listEl?.textContent).toContain('投递失败');
    expect(listEl?.textContent).toContain('已跳过');
    expect(listEl?.textContent).toContain('策略压制');

    // 验证单行重试期间按钮进入锁定文案“重试中...”
    const retryBtn = host.querySelector<HTMLButtonElement>('[data-testid="bridge-retry-d-fail"]');
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn?.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="bridge-retry-d-fail"]')?.textContent).toBe('重试中...');
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="bridge-retry-d-fail"]')?.disabled,
    ).toBe(true);
    await act(async () => {
      resolveRetry?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    // 验证未保存政策字段在点击“刷新队列”时不被远端默认值覆盖
    const pollInput = host.querySelector<HTMLInputElement>('[data-testid="bridge-policy-poll"]')!;
    const readyToggle = host.querySelector<HTMLInputElement>(
      '[data-testid="bridge-policy-wake-ready"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(pollInput, '15');
      pollInput.dispatchEvent(new Event('input', { bubbles: true }));
      pollInput.dispatchEvent(new Event('change', { bubbles: true }));
      readyToggle.click();
    });
    expect(pollInput.value).toBe('15');
    expect(readyToggle.checked).toBe(true);

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="settings-refresh-bridge-btn"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      host.querySelector<HTMLInputElement>('[data-testid="bridge-policy-poll"]')?.value,
    ).toBe('15');
    expect(
      host.querySelector<HTMLInputElement>('[data-testid="bridge-policy-wake-ready"]')?.checked,
    ).toBe(true);

    // 验证保存桥接策略失败时弹出 bridge-ops-error，且成功后发出真实值
    shouldFailSave = true;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="settings-save-policy-btn"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="bridge-ops-error"]')?.textContent).toContain(
      'bridge_write_denied',
    );

    shouldFailSave = false;
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="settings-save-policy-btn"]')?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-testid="bridge-ops-error"]')).toBeNull();
    expect(b2.controlBridge).toHaveBeenLastCalledWith({
      action: 'update_policy',
      policy: expect.objectContaining({
        pollIntervalSec: 15,
        wakeOnWorkerReady: true,
      }),
    });
  });

  it('adapts UI polling intervals by activity state and skips duplicate idle thread reloads on auto-poll ticks', async () => {
    vi.useFakeTimers();
    try {
      const baseIdle = makeMockState([makeCard('p1', 'IdleProj', 'idle', { withAudit: false })], 'global');
      const idleState: DeckLiveState = {
        ...baseIdle,
        kpis: { ...baseIdle.kpis, activeConversations: 0 },
      };
      const baseAttention = makeMockState([makeCard('p1', 'AttProj', 'attention')], 'global');
      const attentionState: DeckLiveState = {
        ...baseAttention,
        kpis: { ...baseAttention.kpis, activeConversations: 0 },
      };
      const workingState = makeMockState([makeCard('p1', 'WorkProj', 'working')], 'global');

      expect(computeAdaptiveRefreshSec(null, 2)).toBe(2);
      expect(computeAdaptiveRefreshSec(workingState, 2)).toBe(2);
      expect(computeAdaptiveRefreshSec(attentionState, 2)).toBe(5);
      expect(computeAdaptiveRefreshSec(idleState, 2)).toBe(20);

      const staticThread: ConversationThreadPayload = {
        conversationId: 'conv-master-idle',
        title: 'SuperAgent 主控',
        role: 'superagent',
        primaryProjectId: null,
        primaryProjectName: null,
        linkedProjectIds: [],
        linkedProjectNames: [],
        isRunning: false,
        fileExists: true,
        turnCount: 1,
        messages: [
          {
            id: 'u-1',
            role: 'user',
            text: '巡检',
            stepIndex: 0,
            timestamp: '2026-12-24T01:00:00Z',
          },
        ],
        dispatchLinks: [],
      };
      const initialIdle: DeckLiveState = {
        ...idleState,
        settings: {
          ...idleState.settings!,
          masterConversationId: 'conv-master-idle',
        },
        superAgentThreads: [
          {
            conversationId: 'conv-master-idle',
            title: 'SuperAgent 主控',
            role: 'superagent',
            primaryProjectId: null,
            primaryProjectName: null,
            linkedProjectIds: [],
            linkedProjectNames: [],
            status: 'CASCADE_RUN_STATUS_IDLE',
            isRunning: false,
            stepCount: 2,
            lastModifiedTime: '2026-12-24T01:00:00Z',
            lastModifiedMs: 1798074000000,
            preview: '巡检',
            dispatchedCount: 0,
            turnCount: 1,
          },
        ],
      };

      const getLiveStateSpy = vi.fn(async () => initialIdle);
      const mock = createMockBridge({
        capabilities: { canCallTools: true, canMessage: true, canUpdateContext: true },
        surfaceHint: 'global',
        state: initialIdle,
        getConversationThreadImpl: async () => staticThread,
        getLiveStateImpl: getLiveStateSpy,
      });

      const host = document.createElement('div');
      document.body.appendChild(host);
      const r = createRoot(host);
      try {
        await act(async () => {
          r.render(
            <App
              bridgeFactory={() => mock.bridge}
              initialState={initialIdle}
              initialSurface="global"
              initialCapabilities={{ canCallTools: true, canMessage: true, canUpdateContext: true }}
              pollIntervalMs={2000}
            />,
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        expect(mock.getConversationThread).toHaveBeenCalledTimes(1);
        const liveCallsStart = getLiveStateSpy.mock.calls.length;

        // 空闲退避到 20s：前进 6 秒不应触发自动轮询
        await act(async () => {
          await vi.advanceTimersByTimeAsync(6_000);
        });
        expect(getLiveStateSpy.mock.calls.length).toBe(liveCallsStart);

        // 再前进 14.5 秒（累计 20.5 秒）触发一次自动轮询，但主控线程摘要未变 -> 跳过 getConversationThread
        await act(async () => {
          await vi.advanceTimersByTimeAsync(14_500);
        });
        expect(getLiveStateSpy.mock.calls.length).toBe(liveCallsStart + 1);
        expect(mock.getConversationThread).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          r.unmount();
        });
        host.remove();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
