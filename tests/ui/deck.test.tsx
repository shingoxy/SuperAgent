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
  AuditRecord,
  DeckLiveState,
  LiveActionSnapshot,
  ProjectDeckCard,
  ProjectStatus,
  ReportRecord,
  TicketDetailPayload,
  TicketRecord,
} from '../../src/core/types.js';
import { App } from '../../src/ui/App';
import type { DeckBridge, DeckSurface, HostCapabilitiesSummary } from '../../src/ui/bridge';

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
    attentionQueue: cards.flatMap((c) => (c.pendingAttention ? [c.pendingAttention] : [])),
    projects: cards,
    recentEvents: [],
  };
}

function createMockBridge(opts: {
  capabilities: HostCapabilitiesSummary;
  surfaceHint: DeckSurface;
  state: DeckLiveState;
  detail?: TicketDetailPayload;
}) {
  const sendMessageToAgent = vi.fn(async () => true);
  const attachContextToAgent = vi.fn(async () => true);
  const controlTicket = vi.fn(async () => ({}));
  const getTicketDetail = vi.fn(
    async (): Promise<TicketDetailPayload> =>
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
      },
  );

  const bridge: DeckBridge = {
    connect: async () => ({ capabilities: opts.capabilities, surfaceHint: opts.surfaceHint }),
    disconnect: () => {},
    getLiveState: async () => opts.state,
    getTicketDetail,
    controlTicket,
    sendMessageToAgent,
    attachContextToAgent,
    openWorkspaceFolder: async () => true,
  };

  return { bridge, sendMessageToAgent, attachContextToAgent, controlTicket, getTicketDetail };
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

    expect(container.textContent).not.toContain('发给 SuperAgent 二审');
    expect(container.textContent).not.toContain('附加为上下文');
    expect(container.querySelector('.fx-working')).not.toBeNull();
    expect(container.querySelector('[data-testid="parallel-dept-grid"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="auditor-column"]')).not.toBeNull();

    // 2) aux_pane 视图：展示分段标签，开启消息与上下文按钮并校验点击回调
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
    expect(auxMock.sendMessageToAgent).toHaveBeenCalledTimes(1);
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
    expect(container.textContent).toContain('静默超时 — 疑似等待人工工具审批或卡死');

    // 4层汇报树骨架（Owner / Hub / SVG 连线 / Worker 子卡与 4 段进度条 / 底部最新上报）
    expect(container.querySelector('[data-testid="owner-node"]')?.textContent).toContain('负责人');
    expect(container.querySelector('[data-testid="superagent-hub"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="org-tree-links"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="report-feed"]')?.textContent).toContain('最新上报');
    expect(container.querySelectorAll('.worker-node').length).toBeGreaterThanOrEqual(5);
    expect(container.querySelector('.step-track')?.querySelectorAll('.seg')).toHaveLength(4);

    // Hub 内联待拍板卡片（.hub-question）直接拍板恢复
    const hubDecisionBox = container.querySelector('[data-testid="hub-decision-box"]');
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

    // 顶层 SuperAgent 高亮待办条 + 心跳逾期指示 + 右翼审核门禁与收件箱
    expect(container.querySelector('[data-testid="superagent-highlight-strip"]')).not.toBeNull();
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
      b.textContent?.includes('全部项目'),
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

    // 默认折叠 20 个空闲项目为芯片
    expect(container.querySelector('[data-testid="idle-chips-list"]')).not.toBeNull();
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
});
