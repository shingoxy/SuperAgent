// @vitest-environment jsdom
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
  AttentionRecord,
  AuditRecord,
  AuditReviseStatus,
  ConversationSummary,
  ConversationThreadPayload,
  DeckBridgeStatus,
  DeckLiveState,
  LiveActionSnapshot,
  ProjectDeckCard,
  ProjectStatus,
  ReportRecord,
  TicketRecord,
} from '../../src/core/types.js';
import { App } from '../../src/ui/App';
import { extractProjectWorkers } from '../../src/ui/components/ProjectCard';
import { applyThemeContext } from '../../src/ui/bridge';
import type {
  BridgeCallbacks,
  DeckBridge,
  DeckSurface,
  HostCapabilitiesSummary,
  UiBridgeControlResult,
  UiSettingsControlInput,
  UiSettingsControlResult,
} from '../../src/ui/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  vi.useRealTimers();
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
  document.documentElement.removeAttribute('data-deck-theme');
  document.documentElement.removeAttribute('data-deck-theme-lock');
  document.documentElement.removeAttribute('data-theme');
  document.documentElement.classList.remove('dark');
});

function makeSessionsForProject(
  projectId: string,
  projectName: string,
  count: number,
  activeCount: number,
): readonly ConversationSummary[] {
  return Array.from({ length: count }, (_, idx) => {
    const isRunning = idx < activeCount;
    const convId = `conv-${projectId}-s${idx + 1}`;
    return {
      conversationId: convId,
      title: `${projectName} · 迭代分支工作流与长期闭环验证 #${idx + 1}`,
      preview: `第 ${idx + 1} 轮构建/测试/硬件标定上下文摘要`,
      stepCount: 12 + idx,
      lastModifiedTime: '2026-12-14T08:00:00Z',
      lastModifiedMs: Date.parse('2026-12-14T08:00:00Z') - idx * 60_000,
      workspaceUris: [`file:///e%3A/Projects/${projectId}`],
      workspacePaths: [`E:\\Projects\\${projectId}`],
      status: isRunning ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      source: 'antigravity',
      projectId,
      agentName: 'Antigravity',
      parentConversationId: '',
      nestingDepth: 0,
      notFullyIdle: isRunning,
      killed: false,
      lastUserInputTime: '2026-12-14T07:55:00Z',
      lastUserInputMs: Date.parse('2026-12-14T07:55:00Z') - idx * 60_000,
      lastUserInputStepIndex: 4,
      groupId: '',
    };
  });
}

function buildScaleCard(opts: {
  readonly id: string;
  readonly name: string;
  readonly status: ProjectStatus;
  readonly sessionCount?: number;
  readonly activeWorkerCount?: number;
  readonly reviseStatus?: AuditReviseStatus | null;
  readonly stalled?: boolean;
}): ProjectDeckCard {
  const sessionCount = opts.sessionCount ?? 9;
  const activeCount = opts.activeWorkerCount ?? (opts.status === 'idle' ? 0 : 2);
  const allSessions = makeSessionsForProject(opts.id, opts.name, sessionCount, activeCount);
  const activeConvs = allSessions.slice(0, activeCount);
  const primaryConvId = allSessions[0]!.conversationId;

  const activeTicket: TicketRecord | null =
    opts.status === 'idle'
      ? null
      : {
          id: `tkt_${opts.id}`,
          projectId: opts.id,
          projectName: opts.name,
          title: `${opts.name} 阶段目标闭环与质量门禁`,
          goal: '完成多模块协同修改并输出完整离线/真机边界报告',
          stage:
            opts.status === 'attention'
              ? 'person/attention'
              : opts.status === 'blocked'
                ? 'person/blocked'
                : opts.status === 'review'
                  ? 'person/review'
                  : 'working/active',
          priority: 1,
          pinned: opts.status === 'attention',
          heartbeatIntervalSec: 300,
          activeAssignmentId: `asg_${opts.id}`,
          createdAt: '2026-12-14T07:00:00Z',
          updatedAt: '2026-12-14T08:00:00Z',
        };

  const pendingAttention: AttentionRecord | null =
    opts.status === 'attention'
      ? {
          id: `att_${opts.id}`,
          ticketId: `tkt_${opts.id}`,
          conversationId: primaryConvId,
          question: `${opts.name} 是否允许回滚兼容性配置并继续全量回归？`,
          options: ['允许回滚并重跑回归', '维持现状仅补充单测'],
          status: 'pending',
          resolution: null,
          createdAt: '2026-12-14T08:01:00Z',
          resolvedAt: null,
        }
      : null;

  const latestReport: ReportRecord | null =
    opts.status === 'idle'
      ? null
      : {
          id: `rpt_${opts.id}`,
          ticketId: `tkt_${opts.id}`,
          assignmentId: `asg_${opts.id}`,
          conversationId: primaryConvId,
          kind: opts.status === 'review' ? 'ready' : opts.status === 'blocked' ? 'blocked' : 'progress',
          summary: `${opts.name} 当前阶段输出摘要（含多轮状态验证）`,
          progressPct: opts.status === 'review' ? 100 : 65,
          nextStep: opts.status === 'review' ? '等待最终验收放行' : '继续运行受影响用例',
          verifiedOffline: opts.status === 'review' ? ['pnpm test passed'] : [],
          pendingExternal: opts.status === 'review' ? ['真机交互目视确认'] : [],
          source: 'worker_tool',
          createdAt: '2026-12-14T08:02:00Z',
        };

  const latestAudit: AuditRecord | null =
    opts.status === 'review'
      ? {
          id: `aud_${opts.id}`,
          ticketId: `tkt_${opts.id}`,
          conversationId: primaryConvId,
          verdict: opts.reviseStatus ? 'incomplete' : 'pass_with_pending',
          evidence: {
            conversationId: primaryConvId,
            fileExists: true,
            totalSteps: 10,
            lastStepIndex: 9,
            commands: [
              {
                stepIndex: 8,
                toolName: 'run_command',
                command: 'pnpm test',
                summary: '执行回归测试',
                exitCode: 0,
                status: 'DONE',
                isError: false,
                truncated: false,
                createdAt: '2026-12-14T08:02:00Z',
                outputPreview: 'all passed',
              },
            ],
            modifiedFiles: ['src/core/router.ts', 'src/ui/App.tsx'],
            errors: [],
            truncatedStepsCount: 0,
            lastUserInput: '请补充回归测试',
            lastAssistantReply: '完成自检',
            claimRisks: [],
            suggestedVerdict: opts.reviseStatus ? 'incomplete' : 'pass_with_pending',
          },
          notes: opts.reviseStatus ? '待补充退回整改回归证据' : '离线测试已通过，真机目视待确认',
          auditedAt: '2026-12-14T08:03:00Z',
          auditTier: 'deep_ai',
          deepStatus: 'completed',
          recommendation: opts.reviseStatus ? 'revise' : 'approve',
          riskLevel: 'medium',
          riskScore: 42,
        }
      : null;

  const liveSnapshots: readonly LiveActionSnapshot[] = activeConvs.map((c, idx) => ({
    conversationId: c.conversationId,
    stepIndex: 10 + idx,
    stepType: 'GENERIC',
    toolName: 'run_command',
    summary: idx === 0 && opts.stalled ? '等待命令输出或人工审批' : `执行回归用例集 #${idx + 1}`,
    status: 'EXECUTING',
    lastStepAt: '2026-12-14T08:02:30Z',
    lastStepMs: Date.parse('2026-12-14T08:02:30Z'),
    inputTokens: 1200,
    cacheReadTokens: 800,
    outputTokens: 320,
    model: 'pro',
    isStalled: idx === 0 && Boolean(opts.stalled),
    silentSeconds: idx === 0 && opts.stalled ? 240 : 12,
  }));

  const summaryPacket = evaluateSummaryPacket({
    ticket: activeTicket,
    status: opts.status,
    reports: latestReport ? [latestReport] : [],
    liveSnapshot: liveSnapshots[0] ?? null,
    recentConversation: allSessions[0] ?? null,
  });

  const pipelineSteps = computePipelineSteps({
    status: opts.status,
    summaryPacket,
    latestAudit,
    ticket: activeTicket,
  });

  const attentionAssessment = assessProjectForSuperAgent({
    status: opts.status,
    ticket: activeTicket,
    pendingAttention,
    summaryPacket,
    latestAudit,
    liveSnapshot: liveSnapshots[0] ?? null,
    heartbeatOverdue: false,
    secondsSinceWorkerReport: opts.status === 'idle' ? null : 45,
  });

  return {
    project: {
      id: opts.id,
      name: opts.name,
      folderPaths: [`E:\\Projects\\${opts.id}`],
      folderUris: [`file:///e%3A/Projects/${opts.id}`],
      isSystem: false,
      isOutsideProject: false,
    },
    status: opts.status,
    pinned: opts.status === 'attention',
    activeTicket,
    reviseStatus: opts.reviseStatus ?? null,
    tickets: activeTicket ? [activeTicket] : [],
    pendingAttention,
    latestReport,
    latestAudit,
    activeConversations: activeConvs,
    recentConversations: allSessions,
    liveSnapshots,
    lastActivityMs: Date.parse('2026-12-14T08:03:00Z'),
    lastActivityAt: '2026-12-14T08:03:00Z',
    summaryPacket,
    pipelineSteps,
    attentionAssessment,
    turnDigest: null,
    lastWorkerReportAt: latestReport?.createdAt ?? null,
    secondsSinceWorkerReport: opts.status === 'idle' ? null : 45,
    heartbeatOverdue: false,
    progressPct: latestReport?.progressPct ?? null,
  };
}

// 构造 24 项目 / 216 会话（>200）的真实感复杂态势夹具
function build24ProjectScaleState(overrides: {
  readonly viewHint?: DeckSurface;
  readonly runtimeEnv?: { readonly hasLsAddress: boolean; readonly hasCsrfToken: boolean };
  readonly bridgeStatus?: DeckBridgeStatus;
} = {}): DeckLiveState {
  const activeCards: readonly ProjectDeckCard[] = [
    buildScaleCard({
      id: 'proj-01',
      name: '嵌入式硬件自动化标定与光学稳像闭环平台OISCal',
      status: 'attention',
      activeWorkerCount: 2,
    }),
    buildScaleCard({
      id: 'proj-02',
      name: '超大规模多智能体协同调度与长期工程记忆控制台',
      status: 'attention',
      activeWorkerCount: 1,
    }),
    buildScaleCard({
      id: 'proj-03',
      name: '片上系统SoC高速Hall传感器固件重构SDK',
      status: 'working',
      activeWorkerCount: 3,
    }),
    buildScaleCard({
      id: 'proj-04',
      name: '多机分布式视频推理与低延迟本地短剧工作流',
      status: 'review',
      activeWorkerCount: 1,
      reviseStatus: {
        deliveryId: 'dlv-rev-04',
        auditId: 'aud_proj-04',
        status: 'pending',
        round: 1,
        maxRounds: 2,
        lastError: 'target_busy:RUN_STATE_RUNNING',
        updatedAt: '2026-12-14T08:03:20Z',
      },
    }),
    buildScaleCard({
      id: 'proj-05',
      name: '跨主机项目态势联邦只读汇总看板与桌面诊断器',
      status: 'review',
      activeWorkerCount: 1,
    }),
    buildScaleCard({
      id: 'proj-06',
      name: '自动化界面操作逆向分析与离线符号重建工具链',
      status: 'blocked',
      activeWorkerCount: 2,
      stalled: true,
    }),
  ];

  const idleCards: readonly ProjectDeckCard[] = Array.from({ length: 18 }, (_, i) => {
    const idx = i + 7;
    return buildScaleCard({
      id: `proj-${String(idx).padStart(2, '0')}`,
      name: `长周期归档研发项目工程工作区样例_${String(idx).padStart(2, '0')}`,
      status: 'idle',
      sessionCount: 9,
      activeWorkerCount: 0,
    });
  });

  const projects = [...activeCards, ...idleCards];
  const attentionQueue: readonly AttentionRecord[] = activeCards
    .map((c) => c.pendingAttention)
    .filter((a): a is AttentionRecord => Boolean(a));
  const superAgentBrief = buildSuperAgentBrief(projects);

  return {
    generatedAt: '2026-12-14T08:04:00Z',
    viewHint: overrides.viewHint ?? 'global',
    runtimeEnv: overrides.runtimeEnv ?? { hasLsAddress: true, hasCsrfToken: true },
    kpis: {
      attention: 2,
      blockedOrStalled: 1,
      review: 2,
      working: 1,
      idleProjects: 18,
      totalProjects: 24,
      activeConversations: 10,
      needsMyAction: superAgentBrief.actionItems.length,
      auditPending: 1,
      reportOverdue: 0,
    },
    superAgentBrief,
    memoryStats: {
      totalActiveMemories: 48,
      projectBriefCount: 24,
      indexedSessionsCount: 216,
      codexRolloutsCount: 16,
      lastSyncAt: '2026-12-14T08:00:00Z',
    },
    settings: {
      memoryConsent: 'granted',
      memoryConsentAt: '2026-12-14T01:00:00Z',
      memoryStorageDir: 'E:\\SuperAgent-Memory-Antigravity',
      activeDbPath: 'E:\\SuperAgent-Memory-Antigravity\\superagent.db',
      defaultDbPath: 'C:\\Users\\demo\\.gemini\\antigravity\\plugin_data\\superagent-deck\\superagent.db',
      masterConversationId: 'conv-master-main',
      autoAuditPolicy: 'risk_based',
      maxAutoAuditsPerHour: 8,
      maxAutoReviseRounds: 2,
      watcherEnabled: true,
      auditorCleanupPolicy: 'archive_then_delete',
      themeMode: 'system',
      models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
    },
    availableModels: [
      { id: 'pro', label: 'Gemini Pro', tier: 'alias' },
      { id: 'flash', label: 'Gemini Flash', tier: 'alias' },
    ],
    bridgeStatus: overrides.bridgeStatus ?? {
      enabled: true,
      leaseHeld: true,
      masterConversationId: 'conv-master-main',
      pendingCount: 1,
      failedCount: 0,
      sentLastHour: 3,
      maxWakeupsPerHour: 20,
      circuitOpen: false,
      lastError: null,
    },
    attentionQueue,
    projects,
    recentEvents: [
      {
        id: 501,
        conversationId: 'conv-proj-04-s1',
        projectId: 'proj-04',
        eventType: 'report',
        payload: { summary: '第 1 轮整改补发排队中' },
        createdAt: '2026-12-14T08:03:40Z',
      },
    ],
    superAgentThreads: [
      {
        conversationId: 'conv-master-main',
        title: 'SuperAgent 主控全局协同主会话',
        role: 'superagent',
        primaryProjectId: null,
        primaryProjectName: null,
        linkedProjectIds: ['proj-01', 'proj-04'],
        linkedProjectNames: ['OISCal', '短剧工作流'],
        status: 'RUN_STATE_IDLE',
        isRunning: false,
        stepCount: 28,
        lastModifiedTime: '2026-12-14T08:03:50Z',
        lastModifiedMs: Date.parse('2026-12-14T08:03:50Z'),
        preview: '统筹 24 个本地项目态势与二审整改队列',
        dispatchedCount: 6,
        turnCount: 8,
      },
    ],
  };
}

function makeRegressionBridge(opts: {
  readonly stateRef: { current: DeckLiveState };
  readonly threadRef: { current: ConversationThreadPayload };
  readonly capabilities: HostCapabilitiesSummary;
  readonly surfaceHint: DeckSurface;
  readonly failNextLiveStateRef?: { current: boolean };
  readonly onHostContextRef?: { current: BridgeCallbacks['onHostContextChanged'] };
}): {
  readonly bridge: DeckBridge;
  readonly getLiveState: ReturnType<typeof vi.fn>;
  readonly controlSettings: ReturnType<typeof vi.fn>;
} {
  const getLiveState = vi.fn(async () => {
    if (opts.failNextLiveStateRef?.current) {
      throw new Error('LS_RPC_TIMEOUT: 连接已断开');
    }
    return opts.stateRef.current;
  });

  const controlSettings = vi.fn(
    async (params: UiSettingsControlInput): Promise<UiSettingsControlResult> => {
      const prev = opts.stateRef.current.settings!;
      const nextSettings = {
        ...prev,
        ...(params.themeMode ? { themeMode: params.themeMode } : {}),
        ...(params.autoAuditPolicy ? { autoAuditPolicy: params.autoAuditPolicy } : {}),
      };
      opts.stateRef.current = { ...opts.stateRef.current, settings: nextSettings };
      return { settings: nextSettings };
    },
  );

  const bridge: DeckBridge = {
    connect: async () => ({ capabilities: opts.capabilities, surfaceHint: opts.surfaceHint }),
    disconnect: () => {},
    getLiveState,
    getTicketDetail: async () => ({
      project: opts.stateRef.current.projects[0]!.project,
      ticket: opts.stateRef.current.projects[0]!.activeTicket,
      assignments: [],
      reports: [],
      attentions: [],
      audits: [],
      events: [],
      liveSnapshots: [],
      evidence: null,
      conversations: [],
      summaryPacket: null,
      turnDigest: null,
      reviseStatus: null,
      memories: [],
    }),
    getConversationThread: async () => opts.threadRef.current,
    controlTicket: async () => ({ ok: true }),
    dispatchTicket: async () => ({
      mode: 'direct_rpc',
      ticket: opts.stateRef.current.projects[0]!.activeTicket!,
      conversationId: 'conv-new',
      project: opts.stateRef.current.projects[0]!.project,
    }),
    sendSuperAgentMessage: async () => ({
      mode: 'sent_existing',
      delivered: true,
      conversationId: 'conv-master-main',
      lsSource: 'env',
    }),
    controlMemory: async () => ({ stats: opts.stateRef.current.memoryStats }),
    controlSettings,
    controlBridge: async (): Promise<UiBridgeControlResult> => ({
      bridgeStatus: opts.stateRef.current.bridgeStatus!,
      policy: {
        notifyWorkerOnResolve: true,
        wakeOnAttention: true,
        wakeOnStalled: true,
        wakeOnAuditHighRisk: true,
        wakeOnWorkerReady: false,
        wakeOnReportOverdue: false,
        coalesceWindowSec: 10,
        cooldownSec: 30,
        maxWakeupsPerHour: 20,
        pollIntervalSec: 6,
      },
      deliveries: [],
    }),
    previewRoute: async (p) => ({
      route: {
        query: p.query,
        confidence: 'none',
        ambiguityReason: null,
        safeIdleConversationId: null,
        candidates: [],
      },
    }),
    sendMessageToAgent: async () => true,
    attachContextToAgent: async () => true,
    openWorkspaceFolder: async () => true,
  };

  return { bridge, getLiveState, controlSettings };
}

function makeMasterThread(count: number): ConversationThreadPayload {
  return {
    conversationId: 'conv-master-main',
    title: 'SuperAgent 主控全局协同主会话',
    role: 'superagent',
    primaryProjectId: null,
    primaryProjectName: null,
    linkedProjectIds: ['proj-01', 'proj-04'],
    linkedProjectNames: ['OISCal', '短剧工作流'],
    isRunning: false,
    fileExists: true,
    turnCount: Math.ceil(count / 2),
    messages: Array.from({ length: count }, (_, idx) => ({
      id: `msg-${idx + 1}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      text: `第 ${idx + 1} 条协同上下文消息：确认多项目状态汇总与审核证据校验。`,
      stepIndex: idx + 1,
      timestamp: '2026-12-14T08:00:00Z',
    })),
    dispatchLinks: [],
  };
}

describe('P3-5 complex 24-project / 200+ session regression suite', () => {
  it('binds tickets to their assigned session even if the active list and snapshots have different orders', () => {
    const card = buildScaleCard({ id: 'parallel', name: 'OISCal', status: 'working', activeWorkerCount: 6 });
    const selected = card.activeConversations[4]!.conversationId;
    const workers = extractProjectWorkers({
      ...card,
      ticketConversations: [{ ticketId: card.activeTicket!.id, conversationId: selected }],
      liveSnapshots: [...card.liveSnapshots].reverse(),
    });
    expect(workers[0]?.conversationId).toBe(selected);
    expect(workers[0]?.summary).toBe('执行回归用例集 #5');
    expect(new Set(workers.map((w) => w.conversationId)).size).toBe(6);
  });

  it('handles 24 projects & 216 sessions across global, aux_pane, and inline surfaces with stacked attentions', async () => {
    const state = build24ProjectScaleState({ viewHint: 'global' });
    const totalSessions = state.projects.reduce((acc, c) => acc + c.recentConversations.length, 0);
    expect(state.projects).toHaveLength(24);
    expect(totalSessions).toBeGreaterThanOrEqual(210);

    const stateRef = { current: state };
    const threadRef = { current: makeMasterThread(6) };

    const globalMock = makeRegressionBridge({
      stateRef,
      threadRef,
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    // 1. global 视图：24 项目、堆叠待拍板决策框、长中文标题、无宿主消息按钮
    await act(async () => {
      root!.render(
        <App
          key="surf-global"
          bridgeFactory={() => globalMock.bridge}
          initialState={state}
          initialSurface="global"
          initialCapabilities={{ canCallTools: true, canMessage: false, canUpdateContext: false }}
          pollIntervalMs={0}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.filter-pill.is-active')?.textContent).toContain('需处理');
    await act(async () => {
      [...container!.querySelectorAll<HTMLButtonElement>('.filter-pill')]
        .find(b => b.textContent?.includes('全部'))!.click();
    });

    expect(container.querySelectorAll('[data-testid="parallel-dept-grid"] .branch-project')).toHaveLength(6);
    expect(container.textContent).toContain('嵌入式硬件自动化标定与光学稳像闭环平台OISCal');
    expect(container.querySelector('[data-testid="card-revise-status"]')?.textContent).toContain('整改');
    expect(container.querySelectorAll('[data-testid="hub-decision-box"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="left-decision-card"]').length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain('18');
    expect(container.textContent).not.toContain('附加为上下文');

    // 2. aux_pane 视图：开启宿主协同并验证 24 项目统计完整
    const auxState = build24ProjectScaleState({ viewHint: 'aux_pane' });
    stateRef.current = auxState;
    const auxMock = makeRegressionBridge({
      stateRef,
      threadRef,
      capabilities: { canCallTools: true, canMessage: true, canUpdateContext: true },
      surfaceHint: 'aux_pane',
    });

    await act(async () => {
      root!.render(
        <App
          key="surf-aux"
          bridgeFactory={() => auxMock.bridge}
          initialState={auxState}
          initialSurface="aux_pane"
          initialCapabilities={{ canCallTools: true, canMessage: true, canUpdateContext: true }}
          pollIntervalMs={0}
        />,
      );
    });
    expect(container.querySelector('.deck-root.surface-aux_pane')).not.toBeNull();
    expect(container.textContent).toContain('24');

    // 3. inline 视图：紧凑内联卡正常渲染
    const inlineState = build24ProjectScaleState({ viewHint: 'inline' });
    stateRef.current = inlineState;
    await act(async () => {
      root!.render(
        <App
          key="surf-inline"
          bridgeFactory={() => auxMock.bridge}
          initialState={inlineState}
          initialSurface="inline"
          initialCapabilities={{ canCallTools: true, canMessage: true, canUpdateContext: true }}
          pollIntervalMs={0}
        />,
      );
    });
    expect(container.querySelector('.filter-pill.is-active')?.textContent).toContain('需处理');
    await act(async () => {
      [...container!.querySelectorAll<HTMLButtonElement>('.filter-pill')]
        .find(b => b.textContent?.includes('全部'))!.click();
    });
    expect(container.querySelector('.deck-root.surface-inline')).not.toBeNull();
    expect(container.querySelectorAll('.project-branches-grid .branch-project')).toHaveLength(5);
    expect(container.textContent).toContain('嵌入式硬件自动化标定与光学稳像闭环平台OISCal');
  });

  it('switches across ice/space/aurora themes and prevents host theme changes from overriding manual lock', async () => {
    const state = build24ProjectScaleState({ viewHint: 'global' });
    const stateRef = { current: state };
    const threadRef = { current: makeMasterThread(4) };
    const mock = makeRegressionBridge({
      stateRef,
      threadRef,
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <App
          bridgeFactory={() => mock.bridge}
          initialState={state}
          initialSurface="global"
          initialCapabilities={{ canCallTools: true, canMessage: false, canUpdateContext: false }}
          pollIntervalMs={0}
        />,
      );
    });

    const selectTheme = (mode: string) => container!.querySelector<HTMLButtonElement>(`[data-testid="theme-${mode}"]`)!.click();
    expect(container.querySelector('[data-testid="theme-system"]')?.getAttribute('aria-pressed')).toBe('true');

    // 切换为冰晶 (ice)
    await act(async () => {
      selectTheme('ice');
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('ice');
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    // 切换为深空 (space)，即使宿主后续推送 light 也不覆盖手动锁定
    await act(async () => {
      selectTheme('space');
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('space');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    applyThemeContext({ theme: 'light' });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('space');

    // 切换为极光 (aurora)
    await act(async () => {
      selectTheme('aurora');
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('aurora');
    applyThemeContext({ theme: 'light' });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('aurora');

    // 切换回 system 后重新跟随宿主明暗变化
    await act(async () => {
      selectTheme('system');
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme-lock')).toBeNull();
    applyThemeContext({ theme: 'dark' });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('space');

    // 打开 SettingsModal 切换主题下拉框应立即生效并持久化，无需额外点击“保存配置并应用”
    mock.controlSettings.mockClear();
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('[data-testid="open-settings-btn"]')?.click();
      await Promise.resolve();
    });
    const modalSelect = container.querySelector<HTMLSelectElement>('[data-testid="settings-theme-select"]')!;
    expect(modalSelect).not.toBeNull();
    await act(async () => {
      modalSelect.value = 'aurora';
      modalSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme')).toBe('aurora');
    expect(document.documentElement.getAttribute('data-deck-theme-lock')).toBe('manual');
    expect(mock.controlSettings).toHaveBeenCalledWith({ action: 'update', themeMode: 'aurora' });

    await act(async () => {
      modalSelect.value = 'system';
      modalSelect.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.documentElement.getAttribute('data-deck-theme-lock')).toBeNull();
  });

  it('preserves upward scroll position when new reports/messages arrive while restoring auto-scroll at bottom', async () => {
    const state = build24ProjectScaleState({ viewHint: 'global' });
    const stateRef = { current: state };
    const threadRef = { current: makeMasterThread(10) };
    const mock = makeRegressionBridge({
      stateRef,
      threadRef,
      capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
      surfaceHint: 'global',
    });

    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      container = document.createElement('div');
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root!.render(
          <App
            bridgeFactory={() => mock.bridge}
            initialState={state}
            initialSurface="global"
            initialCapabilities={{ canCallTools: true, canMessage: false, canUpdateContext: false }}
            pollIntervalMs={0}
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const timeline = container.querySelector<HTMLDivElement>('[data-testid="chat-context-timeline"]')!;
      expect(timeline).not.toBeNull();
      Object.defineProperty(timeline, 'scrollHeight', { value: 1200, configurable: true });
      Object.defineProperty(timeline, 'clientHeight', { value: 300, configurable: true });

      // 模拟用户向上滚动回看历史消息（距离底部 > 48px）
      timeline.scrollTop = 180;
      await act(async () => {
        timeline.dispatchEvent(new Event('scroll'));
      });
      scrollIntoViewMock.mockClear();

      const findRefreshBtn = () =>
        Array.from(container!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes('立即刷新'),
        );

      // 后台新来第 11 条消息/上报并刷新（点击刷新按钮触发 refreshLiveState + thread reload）
      threadRef.current = makeMasterThread(11);
      await act(async () => {
        findRefreshBtn()?.click();
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
      expect(scrollIntoViewMock).not.toHaveBeenCalled();

      // 用户滑回底部（距离底部 <= 48px），第 12 条到来时恢复自动滚底
      timeline.scrollTop = 880;
      await act(async () => {
        timeline.dispatchEvent(new Event('scroll'));
      });
      threadRef.current = makeMasterThread(12);
      await act(async () => {
        findRefreshBtn()?.click();
        for (let i = 0; i < 6; i += 1) {
          await Promise.resolve();
        }
      });
      expect(scrollIntoViewMock).toHaveBeenCalled();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it('recovers from LS disconnect/error alert and pauses/resumes polling around document.hidden', async () => {
    vi.useFakeTimers();
    const state = build24ProjectScaleState({
      viewHint: 'aux_pane',
      runtimeEnv: { hasLsAddress: false, hasCsrfToken: false },
    });
    const stateRef = { current: state };
    const threadRef = { current: makeMasterThread(4) };
    const failNextLiveStateRef = { current: true };

    const mock = makeRegressionBridge({
      stateRef,
      threadRef,
      capabilities: { canCallTools: true, canMessage: true, canUpdateContext: true },
      surfaceHint: 'aux_pane',
      failNextLiveStateRef,
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    let hiddenFlag = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hiddenFlag,
    });

    await act(async () => {
      root!.render(
        <App
          bridgeFactory={() => mock.bridge}
          initialState={state}
          initialSurface="aux_pane"
          initialCapabilities={{ canCallTools: true, canMessage: true, canUpdateContext: true }}
          pollIntervalMs={2000}
        />,
      );
      await Promise.resolve();
    });

    // 初始 LS 环境变量未就绪 -> 显示离线队列
    expect(container.textContent).toContain('○ 离线队列');

    // 触发一次连接断开异常 -> 显示红色告警条
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('LS_RPC_TIMEOUT');

    // 切入后台（document.hidden = true）：先刷新隐藏状态，再推进定时器验证停止轮询
    const callsBeforeHide = mock.getLiveState.mock.calls.length;
    hiddenFlag = true;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6500);
    });
    expect(mock.getLiveState.mock.calls.length).toBe(callsBeforeHide);

    // LS 恢复并切回前台 -> 立即重拉恢复、清除告警条并显示“● 直连就绪”
    failNextLiveStateRef.current = false;
    stateRef.current = build24ProjectScaleState({
      viewHint: 'aux_pane',
      runtimeEnv: { hasLsAddress: true, hasCsrfToken: true },
    });
    hiddenFlag = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mock.getLiveState.mock.calls.length).toBeGreaterThan(callsBeforeHide);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('● 直连就绪');

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => false,
    });
  });
});
