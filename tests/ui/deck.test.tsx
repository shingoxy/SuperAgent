// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DeckLiveState,
  ProjectDeckCard,
  ProjectStatus,
  TicketDetailPayload,
} from '../../src/core/types.js';
import { App } from '../../src/ui/App';
import type { DeckBridge, DeckSurface, HostCapabilitiesSummary } from '../../src/ui/bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeCard(id: string, name: string, status: ProjectStatus): ProjectDeckCard {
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
    activeTicket:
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
            activeAssignmentId: `asg_${id}`,
            createdAt: '2026-12-13T02:00:00Z',
            updatedAt: '2026-12-13T02:05:00Z',
          },
    tickets: [],
    pendingAttention:
      status === 'attention'
        ? {
            id: `att_${id}`,
            ticketId: `tkt_${id}`,
            conversationId: `conv_${id}`,
            question: '是否合并 PR？',
            options: ['立即合并', '先保留'],
            status: 'pending',
            resolution: null,
            createdAt: '2026-12-13T02:04:00Z',
            resolvedAt: null,
          }
        : null,
    latestReport: null,
    latestAudit:
      status === 'review'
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
        : null,
    activeConversations: [],
    recentConversations: [],
    liveSnapshots:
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
        : [],
    lastActivityMs: Date.now(),
    lastActivityAt: '2026-12-13T02:05:00Z',
  };
}

function makeMockState(cards: ProjectDeckCard[], viewHint?: DeckSurface): DeckLiveState {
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
    },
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
    expect(container.querySelector('.card-working')).not.toBeNull();

    // 2) aux_pane 视图：开启消息与上下文按钮并校验点击回调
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

  it('maps 5 luminous status classes, collapses 22+ idle projects, opens drawer, and pauses when hidden', async () => {
    const cards: ProjectDeckCard[] = [
      makeCard('p_att', 'ProjAttention', 'attention'),
      makeCard('p_blk', 'ProjBlocked', 'blocked'),
      makeCard('p_stl', 'ProjStalled', 'stalled'),
      makeCard('p_rev', 'ProjReview', 'review'),
      makeCard('p_wrk', 'ProjWorking', 'working'),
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

    expect(container.querySelector('.card-attention')).not.toBeNull();
    expect(container.querySelector('.card-blocked')).not.toBeNull();
    expect(container.querySelector('.card-stalled')).not.toBeNull();
    expect(container.querySelector('.card-review')).not.toBeNull();
    expect(container.querySelector('.card-working')).not.toBeNull();
    expect(container.textContent).toContain('静默超时 — 疑似等待人工工具审批或卡死');

    // 默认折叠 20 个空闲项目为芯片
    expect(container.querySelector('[data-testid="idle-chips-list"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="idle-expanded-grid"]')).toBeNull();

    const toggleBtn = container.querySelector('[data-testid="toggle-idle-btn"]') as HTMLButtonElement;
    await act(async () => {
      toggleBtn.click();
    });
    expect(container.querySelector('[data-testid="idle-expanded-grid"]')).not.toBeNull();

    // 点击查看证据打开详情抽屉
    const inspectBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('查看证据'),
    )!;
    await act(async () => {
      inspectBtn.click();
    });
    expect(mock.getTicketDetail).toHaveBeenCalledTimes(1);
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
