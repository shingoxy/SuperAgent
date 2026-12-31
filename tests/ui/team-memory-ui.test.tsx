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
import type { TeamMemoryDiagnosticStatus } from '../../src/core/team-memory-types.js';
import type {
  DeckLiveState,
  DeckUserSettings,
  ProjectDeckCard,
  TicketDetailPayload,
} from '../../src/core/types.js';
import { App } from '../../src/ui/App';
import type { DeckBridge } from '../../src/ui/bridge';
import { DetailDrawer } from '../../src/ui/components/DetailDrawer';
import { SettingsModal } from '../../src/ui/components/SettingsPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(node);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

const baseSettings: DeckUserSettings = {
  memoryConsent: 'granted',
  memoryConsentAt: '2026-12-31T08:00:00Z',
  memoryStorageDir: null,
  activeDbPath: 'E:\\tmp\\superagent.db',
  defaultDbPath: 'E:\\tmp\\superagent.db',
  models: { superagent: 'pro', worker: 'flash', auditor: 'pro' },
};

const readyDiag: TeamMemoryDiagnosticStatus = {
  state: 'ready',
  protocol: 'http',
  memorySpaceId: 'antigravity',
  port: 18761,
  apiVersion: 'v1-draft',
  instanceIdMatched: true,
  runtimeInstanceId: 'rt-1',
  principal: 'zhiqiu-reader',
  writeEnabled: false,
  lastCheckedAt: '2026-12-31T08:00:00Z',
  lastErrorCode: null,
  lastErrorDetail: null,
  message: '已连接并完成实例校验',
};

function makeDetail(teamMemory: TicketDetailPayload['teamMemory']): TicketDetailPayload {
  return {
    ticket: null,
    project: {
      id: 'proj-deck-a',
      name: 'DemoA',
      folderPaths: ['D:\\Projects\\DemoA'],
      folderUris: [],
      isSystem: false,
      isOutsideProject: false,
    },
    assignments: [],
    reports: [],
    attentions: [],
    audits: [],
    events: [],
    liveSnapshots: [],
    evidence: null,
    conversations: [],
    summaryPacket: null,
    teamMemory,
  };
}

describe('Team Memory UI components', () => {
  it('edits non-secret teamMemory settings and projectMap without rendering token inputs', async () => {
    const onSave = vi.fn(async () => {});
    const el = mount(
      <SettingsModal
        open={true}
        settings={baseSettings}
        teamMemoryStatus={readyDiag}
        availableModels={[]}
        busy={false}
        onClose={() => {}}
        onSave={onSave}
      />,
    );

    expect(el.querySelector('[data-testid="settings-team-memory"]')).not.toBeNull();
    expect(el.querySelector('[data-testid="settings-team-memory-status"]')?.textContent).toContain('zhiqiu-reader');
    expect(el.querySelector('input[type="password"]')).toBeNull();
    expect(el.textContent).toContain('SUPERAGENT_TEAM_MEMORY_READ_TOKEN');

    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

    await act(async () => {
      (el.querySelector('[data-testid="tm-enabled"]') as HTMLInputElement).click();
      const inst = el.querySelector('[data-testid="tm-instance-id"]') as HTMLInputElement;
      inputSetter.call(inst, '0123456789abcdef0123456789abcdef');
      inst.dispatchEvent(new Event('input', { bubbles: true }));
      const mapEl = el.querySelector('[data-testid="tm-project-map"]') as HTMLTextAreaElement;
      setter.call(mapEl, 'proj-deck-a=demo-a\nproj-deck-b=demo-b');
      mapEl.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      (el.querySelector('[data-testid="settings-save-btn"]') as HTMLButtonElement).click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    const savedArg = (onSave.mock.calls[0] as unknown[])[0] as { teamMemory?: Record<string, unknown> };
    expect(savedArg.teamMemory).toEqual({
      enabled: true,
      protocol: 'http',
      port: 18761,
      instanceId: '0123456789abcdef0123456789abcdef',
      requireExplicitProjectMap: true,
      projectMap: { 'proj-deck-a': 'demo-a', 'proj-deck-b': 'demo-b' },
    });
    expect(el.querySelector('[data-testid="tm-allow-start"]')).toBeNull();
  });

  it('locks port and instanceId inputs when endpointLocked is true', () => {
    const el = mount(
      <SettingsModal
        open={true}
        settings={baseSettings}
        teamMemoryStatus={{ ...readyDiag, endpointLocked: true }}
        availableModels={[]}
        busy={false}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    expect((el.querySelector('[data-testid="tm-port"]') as HTMLInputElement).disabled).toBe(true);
    expect((el.querySelector('[data-testid="tm-instance-id"]') as HTMLInputElement).disabled).toBe(true);
    expect(el.textContent).toContain('受控锁定');
  });

  it('displays env-driven teamMemoryEffective and status even when settings.teamMemory is empty', () => {
    const el = mount(
      <SettingsModal
        open={true}
        settings={baseSettings}
        teamMemoryStatus={{ ...readyDiag, port: 18763, endpointLocked: true }}
        teamMemoryEffective={{
          enabled: true,
          protocol: 'http',
          port: 18763,
          instanceId: '0f1e78a25f6244c4a30063834ceff601',
          projectMap: { 'p2b-teammem-demo': 'p2b-demo' },
          requireExplicitProjectMap: true,
        }}
        availableModels={[]}
        busy={false}
        onClose={() => {}}
        onSave={async () => {}}
      />,
    );
    expect((el.querySelector('[data-testid="tm-enabled"]') as HTMLInputElement).checked).toBe(true);
    const portEl = el.querySelector('[data-testid="tm-port"]') as HTMLInputElement;
    expect(portEl.value).toBe('18763');
    expect(portEl.disabled).toBe(true);
    const instEl = el.querySelector('[data-testid="tm-instance-id"]') as HTMLInputElement;
    expect(instEl.value).toBe('0f1e78a25f6244c4a30063834ceff601');
    expect(instEl.disabled).toBe(true);
    expect((el.querySelector('[data-testid="tm-project-map"]') as HTMLTextAreaElement).value).toBe(
      'p2b-teammem-demo=p2b-demo',
    );
    const statusText = el.querySelector('[data-testid="settings-team-memory-status"]')?.textContent ?? '';
    expect(statusText).toContain('ready');
    expect(statusText).toContain('zhiqiu-reader');
  });

  it('renders confirmed global and provisional Tier 3 references in DetailDrawer', () => {
    const el = mount(
      <DetailDrawer
        detail={makeDetail({
          enabled: true,
          ok: true,
          degraded: false,
          memorySpaceId: 'antigravity',
          projectId: 'demo-a',
          trust: 'untrusted_reference',
          items: [
            {
              memorySpaceId: 'antigravity',
              projectId: null,
              type: 'engineering_rule',
              tier: 1,
              source: 'engineering_evidence',
              status: 'confirmed',
              humanConfirmed: true,
              validTo: null,
              memoryId: '0123456789abcdef0123456789abcdef',
              version: 2,
              content: '全局规则正文',
            },
            {
              memorySpaceId: 'antigravity',
              projectId: 'demo-a',
              type: 'lesson_learned',
              tier: 3,
              source: 'engineering_evidence',
              status: 'provisional_active',
              humanConfirmed: false,
              validTo: '2026-12-31T12:00:00Z',
              memoryId: 'fedcba9876543210fedcba9876543210',
              version: 1,
              content: '临时采集证据正文',
            },
          ],
          contextBlock: '',
          diagnostic: readyDiag,
        })}
        loading={false}
        onClose={() => {}}
        onControl={() => {}}
      />,
    );

    const section = el.querySelector('[data-testid="drawer-team-memory"]');
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('antigravity/demo-a');
    expect(section?.textContent).toContain('untrusted_reference');
    expect(section?.textContent).toContain('global');
    expect(section?.textContent).toContain('已人审');
    expect(section?.textContent).toContain('未人审·到期 2026-12-31T12:00:00Z');
  });

  it('renders degraded banners for missing mapping, offline service, and 403 forbidden', () => {
    const cases: Array<{
      readonly state: TeamMemoryDiagnosticStatus['state'];
      readonly status: number | null;
      readonly message: string;
    }> = [
      { state: 'degraded_missing_project', status: null, message: '缺少显式映射' },
      { state: 'degraded_offline', status: null, message: '服务离线' },
      { state: 'rejected_auth', status: 403, message: '权限不足' },
    ];

    for (const tc of cases) {
      const el = mount(
        <DetailDrawer
          detail={makeDetail({
            enabled: true,
            ok: false,
            degraded: tc.state !== 'rejected_auth',
            memorySpaceId: 'antigravity',
            projectId: tc.state === 'degraded_missing_project' ? null : 'demo-a',
            trust: 'untrusted_reference',
            items: [],
            contextBlock: '',
            diagnostic: { ...readyDiag, state: tc.state, message: tc.message },
            error: {
              code: tc.state === 'rejected_auth' ? 'forbidden' : 'offline',
              status: tc.status,
              detail: tc.state,
              message: tc.message,
            },
          })}
          loading={false}
          onClose={() => {}}
          onControl={() => {}}
        />,
      );
      const banner = el.querySelector('[data-testid="drawer-team-memory-degraded"]');
      expect(banner?.textContent).toContain(tc.state);
      expect(banner?.textContent).toContain(tc.message);
      if (tc.status) {
        expect(banner?.textContent).toContain(`HTTP ${tc.status}`);
      }
      act(() => root!.unmount());
      root = null;
      container?.remove();
      container = null;
    }
  });

  it('discards stale slow project-A Team Memory detail response after switching to project-B (D06)', async () => {
    const makeAttnCard = (id: string, name: string): ProjectDeckCard => {
      const ticket = {
        id: `tkt_${id}`,
        projectId: id,
        projectName: name,
        title: `${name} 任务`,
        goal: '测试切项目隔离',
        stage: 'person/attention' as const,
        priority: 0,
        pinned: false,
        heartbeatIntervalSec: 300,
        activeAssignmentId: `asg_${id}`,
        createdAt: '2026-12-31T08:00:00Z',
        updatedAt: '2026-12-31T08:05:00Z',
      };
      const pendingAttention = {
        id: `att_${id}`,
        ticketId: ticket.id,
        conversationId: `conv_${id}`,
        question: `确认 ${name}`,
        options: ['确认'],
        status: 'pending' as const,
        resolution: null,
        createdAt: '2026-12-31T08:04:00Z',
        resolvedAt: null,
      };
      const summaryPacket = evaluateSummaryPacket({
        ticket,
        status: 'attention',
        reports: [],
        liveSnapshot: null,
        recentConversation: null,
      });
      return {
        project: {
          id,
          name,
          folderPaths: [`E:\\Projects\\${name}`],
          folderUris: [],
          isSystem: false,
          isOutsideProject: false,
        },
        status: 'attention',
        pinned: false,
        activeTicket: ticket,
        tickets: [ticket],
        pendingAttention,
        latestReport: null,
        latestAudit: null,
        activeConversations: [],
        recentConversations: [],
        liveSnapshots: [],
        lastActivityMs: Date.now(),
        lastActivityAt: '2026-12-31T08:05:00Z',
        summaryPacket,
        pipelineSteps: computePipelineSteps({ status: 'attention', summaryPacket, latestAudit: null, ticket }),
        attentionAssessment: assessProjectForSuperAgent({
          status: 'attention',
          ticket,
          pendingAttention,
          summaryPacket,
          latestAudit: null,
          liveSnapshot: null,
          heartbeatOverdue: false,
          secondsSinceWorkerReport: null,
        }),
        lastWorkerReportAt: null,
        secondsSinceWorkerReport: null,
        heartbeatOverdue: false,
        progressPct: null,
      };
    };

    const cardA = makeAttnCard('proj-switch-a', 'SwitchA');
    const cardB = makeAttnCard('proj-switch-b', 'SwitchB');
    const superAgentBrief = buildSuperAgentBrief([cardA, cardB]);
    const state: DeckLiveState = {
      generatedAt: '2026-12-31T08:05:00Z',
      viewHint: 'aux_pane',
      runtimeEnv: { hasLsAddress: true, hasCsrfToken: true },
      kpis: {
        attention: 2,
        blockedOrStalled: 0,
        review: 0,
        working: 0,
        idleProjects: 0,
        totalProjects: 2,
        activeConversations: 2,
        needsMyAction: superAgentBrief.actionItems.length,
        auditPending: 0,
        reportOverdue: 0,
      },
      superAgentBrief,
      memoryStats: {
        totalActiveMemories: 0,
        projectBriefCount: 0,
        indexedSessionsCount: 0,
        codexRolloutsCount: 0,
        lastSyncAt: null,
      },
      settings: baseSettings,
      availableModels: [],
      attentionQueue: [cardA.pendingAttention!, cardB.pendingAttention!],
      projects: [cardA, cardB],
      recentEvents: [],
    };

    const makeProjectDetail = (card: ProjectDeckCard, teamProj: string, sentinel: string): TicketDetailPayload => ({
      ticket: card.activeTicket,
      project: card.project,
      assignments: [],
      reports: [],
      attentions: card.pendingAttention ? [card.pendingAttention] : [],
      audits: [],
      events: [],
      liveSnapshots: [],
      evidence: null,
      conversations: [],
      summaryPacket: card.summaryPacket,
      teamMemory: {
        enabled: true,
        ok: true,
        degraded: false,
        memorySpaceId: 'antigravity',
        projectId: teamProj,
        trust: 'untrusted_reference',
        items: [
          {
            memorySpaceId: 'antigravity',
            projectId: teamProj,
            type: 'lesson_learned',
            tier: 1,
            source: 'engineering_evidence',
            status: 'confirmed',
            humanConfirmed: true,
            validTo: null,
            memoryId: teamProj === 'demo-a' ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa11' : 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb22',
            version: 1,
            content: sentinel,
          },
        ],
        contextBlock: '',
        diagnostic: readyDiag,
      },
    });

    let resolveA!: (val: TicketDetailPayload) => void;
    const promiseA = new Promise<TicketDetailPayload>((resolve) => { resolveA = resolve; });
    const bridge: DeckBridge = {
      connect: async () => ({
        capabilities: { canCallTools: true, canMessage: false, canUpdateContext: false },
        surfaceHint: 'aux_pane',
      }),
      disconnect: () => {},
      getLiveState: async () => state,
      getTicketDetail: async (q) =>
        q.projectId === 'proj-switch-a'
          ? promiseA
          : makeProjectDetail(cardB, 'demo-b', 'SENTINEL_UI_PROJ_B'),
      getConversationThread: async () => { throw new Error('unused'); },
      controlTicket: async () => ({ ok: true }),
      dispatchTicket: async () => { throw new Error('unused'); },
      sendSuperAgentMessage: async () => { throw new Error('unused'); },
      controlMemory: async () => ({ memories: [], stats: state.memoryStats }),
      controlSettings: async () => ({ settings: baseSettings }),
      controlBridge: async () => { throw new Error('unused'); },
      previewRoute: async () => { throw new Error('unused'); },
      sendMessageToAgent: async () => true,
      attachContextToAgent: async () => true,
      openWorkspaceFolder: async () => true,
    };

    const el = mount(<App bridgeFactory={() => bridge} initialState={state} pollIntervalMs={0} />);
    await act(async () => { await Promise.resolve(); });

    const pills = Array.from(el.querySelectorAll<HTMLButtonElement>('[data-testid="superagent-highlight-strip"] .highlight-pill'));
    const pillA = pills.find((b) => b.textContent?.includes('SwitchA'));
    const pillB = pills.find((b) => b.textContent?.includes('SwitchB'));
    expect(pillA).toBeDefined();
    expect(pillB).toBeDefined();

    await act(async () => { pillA!.click(); });
    await act(async () => { pillB!.click(); await Promise.resolve(); });
    // 项目 A 慢响应晚到，必须被 detailRequest 单调代数丢弃
    await act(async () => {
      resolveA(makeProjectDetail(cardA, 'demo-a', 'SENTINEL_UI_PROJ_A'));
      await promiseA;
      await Promise.resolve();
    });

    const drawerText = el.querySelector('[data-testid="drawer-team-memory"]')?.textContent ?? '';
    expect(drawerText).toContain('SENTINEL_UI_PROJ_B');
    expect(drawerText).not.toContain('SENTINEL_UI_PROJ_A');
  });
});
