import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openLedgerDb } from '../../src/core/db.js';
import {
  assessProjectForSuperAgent,
  buildSuperAgentBrief,
  computePipelineSteps,
  computeProjectStatus,
  deriveStageFromControlAction,
  deriveStageFromReportKind,
  evaluateSummaryPacket,
} from '../../src/core/state-machine.js';
import type { ProjectDeckCard, TicketRecord } from '../../src/core/types.js';

const tempDirs: string[] = [];

function makeTempDbPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-db-test-'));
  tempDirs.push(dir);
  return path.join(dir, 'superagent.db');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SQLite WAL ledger & state machine', () => {
  it('adds deep_status before creating the audit index on legacy ledgers', () => {
    const file = makeTempDbPath();
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE audits(id TEXT PRIMARY KEY,ticket_id TEXT,conversation_id TEXT,
      verdict TEXT,evidence_json TEXT,notes TEXT,audited_at TEXT);
      INSERT INTO audits(id) VALUES('legacy')`);
    old.close();
    const store = openLedgerDb(file);
    try {
      expect(store.raw.prepare('SELECT deep_status FROM audits').get()?.deep_status).toBe('none');
      expect(store.raw.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_audits_deep_status'").get()).toBeDefined();
    } finally { store.close(); }
  });

  it.each(['stopped','dropped'] as const)('ignores %s queue rows for adaptive polling', stage => {
    const store = openLedgerDb(makeTempDbPath());
    try {
      const {id} = store.createTicket({projectId:'p',projectName:'P',title:'t',goal:'g'});
      store.raw.prepare("INSERT INTO ticket_dispatches(ticket_id,access_mode,dispatch_state,payload) VALUES(?,'write','waiting','{}')").run(id);
      expect(store.hasWaitingTicketDispatches()).toBe(true);
      store.updateTicketStage(id,stage);
      expect(store.hasWaitingTicketDispatches()).toBe(false);
      expect(store.raw.prepare('SELECT payload FROM ticket_dispatches').get()?.payload).toBeNull();
    } finally { store.close(); }
  });

  it('serializes attention retries across ledger connections and retains the first decision', () => {
    const file = makeTempDbPath();
    const first = openLedgerDb(file);
    const second = openLedgerDb(file);
    try {
      const ticket = first.createTicket({ projectId: 'p', projectName: 'P', title: '测试', goal: '测试' });
      const input = { ticketId: ticket.id, conversationId: 'c', question: '是否继续？' };
      const pending = first.createAttention(input);
      expect(second.createAttention(input).id).toBe(pending.id);
      expect(() => second.createAttention({ ...input, question: '是否修改？' })).toThrow('已有待拍板');
      first.resolveAttention(pending.id, 'resolved', '继续');
      expect(() => second.resolveAttention(pending.id, 'dismissed', '忽略')).toThrow('已处理');
      expect(second.getAttention(pending.id)?.resolution).toBe('继续');
      expect(second.createAttention({ ...input, question: '是否修改？' }).id).not.toBe(pending.id);
    } finally {
      second.close();
      first.close();
    }
  });

  it.each(['completed', 'stopped', 'dropped'] as const)('protects %s until explicitly reopened', stage => {
    const db = openLedgerDb(makeTempDbPath());
    try {
      const { id } = db.createTicket({ projectId: 'p', projectName: 'P', title: '测试', goal: '测试', stage });
      for (const next of ['working/active', 'working/queued', 'person/review', 'person/attention'] as const) {
        expect(() => db.updateTicketStage(id, next)).toThrow('已结束');
      }
      expect(db.getTicket(id)?.stage).toBe(stage);
      expect(db.updateTicketStage(id, 'working/queued', undefined, 'requeue')?.stage).toBe('working/queued');
      db.updateTicketStage(id, 'stopped');
      expect(db.updateTicketStage(id, 'working/active', undefined, 'resume')?.stage).toBe('working/active');
    } finally {
      db.close();
    }
  });

  it('supports full ticket/assignment/report/attention/audit lifecycle and cascade delete', () => {
    const db = openLedgerDb(makeTempDbPath());
    try {
      const ticket = db.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '验证校准逻辑',
        goal: '运行单元测试并返回证据',
      });
      expect(ticket.stage).toBe('working/queued');

      const assignment = db.createAssignment({
        ticketId: ticket.id,
        conversationId: 'conv-100',
        projectId: 'proj-1',
        status: 'running',
      });
      expect(assignment.conversationId).toBe('conv-100');

      const updated = db.updateTicketStage(ticket.id, 'working/active');
      expect(updated?.activeAssignmentId).toBe(assignment.id);

      // 外键约束拒绝无效 ticketId
      expect(() =>
        db.createAssignment({
          ticketId: 'tkt_missing',
          conversationId: 'conv-bad',
          projectId: 'proj-1',
        }),
      ).toThrow();

      const rpt = db.insertReport({
        ticketId: ticket.id,
        assignmentId: assignment.id,
        conversationId: 'conv-100',
        kind: 'ready',
        summary: '离线构建通过，待真机测试',
        verifiedOffline: ['pnpm test pass'],
        pendingExternal: ['硬件实机验收'],
        source: 'worker_tool',
      });
      expect(rpt.verifiedOffline).toEqual(['pnpm test pass']);
      expect(db.hasWorkerToolReportAfter('conv-100', '2020-01-01T00:00:00Z')).toBe(true);

      const att = db.createAttention({
        ticketId: ticket.id,
        conversationId: 'conv-100',
        question: '是否合并到 main 分支？',
        options: ['立即合并', '暂缓'],
      });
      expect(att.status).toBe('pending');
      const resolved = db.resolveAttention(att.id, 'resolved', '立即合并');
      expect(resolved?.status).toBe('resolved');

      db.setTicketPinned(ticket.id, true);
      expect(db.getTicket(ticket.id)?.pinned).toBe(true);

      expect(() => db.deleteTicket(ticket.id)).toThrow('未结束');
      expect(db.getAssignmentByConversation('conv-100')?.ticketId).toBe(ticket.id);
      db.updateTicketStage(ticket.id, 'stopped');
      expect(db.deleteTicket(ticket.id)).toBe(true);
      expect(db.getTicket(ticket.id)).toBeNull();
      expect(db.listAssignmentsByTicket(ticket.id)).toHaveLength(0);
      expect(db.listReportsByTicket(ticket.id)).toHaveLength(0);
      expect(db.listAttentions({ ticketId: ticket.id })).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('derives stages and computes project status with strict priority', () => {
    expect(deriveStageFromReportKind('waiting')).toBe('person/attention');
    expect(deriveStageFromReportKind('ready')).toBe('person/review');
    expect(deriveStageFromReportKind('failed')).toBe('person/blocked');
    expect(deriveStageFromControlAction('approve')).toBe('completed');

    const baseTicket: TicketRecord = {
      id: 't1',
      projectId: 'p1',
      projectName: 'P1',
      title: 'T1',
      goal: 'G1',
      stage: 'working/active',
      priority: 0,
      pinned: false,
      heartbeatIntervalSec: 300,
      activeAssignmentId: null,
      createdAt: '2026-12-13T00:00:00Z',
      updatedAt: '2026-12-13T00:00:00Z',
    };

    expect(
      computeProjectStatus([{ ...baseTicket, stage: 'person/review' }], [], [
        {
          conversationId: 'c1',
          stepIndex: 1,
          stepType: 'GENERIC',
          toolName: 'run_command',
          summary: '测试',
          status: 'DONE',
          lastStepAt: null,
          lastStepMs: 1000,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          model: null,
          isStalled: true,
          silentSeconds: 200,
        },
      ]),
    ).toBe('stalled');

    expect(
      computeProjectStatus(
        [
          { ...baseTicket, stage: 'person/review' },
          { ...baseTicket, id: 't2', stage: 'person/attention' },
        ],
        [],
        [],
      ),
    ).toBe('attention');
  });

  it('migrates legacy v1 schema columns idempotently and persists progressPct/nextStep', () => {
    const dbPath = makeTempDbPath();
    // 构造缺省新列的旧版 schema_version='1' 数据库
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
      CREATE TABLE tickets (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_name TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL DEFAULT '',
        stage TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        active_assignment_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE assignments (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        status TEXT NOT NULL,
        started_at TEXT NOT NULL,
        ended_at TEXT,
        last_heartbeat_at TEXT
      );
      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        ticket_id TEXT NOT NULL,
        assignment_id TEXT,
        conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        verified_offline TEXT NOT NULL DEFAULT '[]',
        pending_external TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    legacy.close();

    const db = openLedgerDb(dbPath);
    try {
      const ticket = db.createTicket({
        projectId: 'proj-legacy',
        projectName: 'DemoLegacy',
        title: '迁移验证工单',
        goal: '验证旧表迁移',
        heartbeatIntervalSec: 180,
      });
      expect(ticket.heartbeatIntervalSec).toBe(180);

      const progressReport = db.insertReport({
        ticketId: ticket.id,
        conversationId: 'conv-legacy-1',
        kind: 'progress',
        summary: '已完成模块 A 改造，正在运行离线测试',
        progressPct: 65,
        nextStep: '运行 vitest 全量测试并提交 ready 汇总',
        source: 'worker_tool',
      });
      expect(progressReport.progressPct).toBe(65);
      expect(progressReport.nextStep).toBe('运行 vitest 全量测试并提交 ready 汇总');

      const reports = db.listReportsByTicket(ticket.id);
      expect(reports[0]?.progressPct).toBe(65);
      expect(reports[0]?.nextStep).toBe('运行 vitest 全量测试并提交 ready 汇总');
    } finally {
      db.close();
    }

    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = inspectDb
        .prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`)
        .get() as { value: string };
      expect(row.value).toBe('10');

      const textCols = inspectDb.prepare('PRAGMA table_info(text_results)').all() as Array<{ name: string }>;
      expect(textCols.map((c) => c.name)).toEqual(
        expect.arrayContaining(['decision', 'decision_note', 'decided_at']),
      );

      const asgCols = inspectDb.prepare('PRAGMA table_info(assignments)').all() as Array<{
        name: string;
      }>;
      expect(asgCols.map((c) => c.name)).toContain('start_step_index');

      const auditCols = inspectDb.prepare('PRAGMA table_info(audits)').all() as Array<{
        name: string;
      }>;
      expect(auditCols.map((c) => c.name)).toEqual(
        expect.arrayContaining([
          'audit_tier',
          'deep_status',
          'recommendation',
          'requirement_summary',
          'auditor_conversation_id',
          'risk_level',
          'risk_score',
          'risk_reasons_json',
          'findings_json',
        ]),
      );

      const bridgeTable = inspectDb
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'bridge_deliveries'`,
        )
        .get() as { name?: string } | undefined;
      expect(bridgeTable?.name).toBe('bridge_deliveries');
    } finally {
      inspectDb.close();
    }
  });

  it('evaluates summary gate, 4-step pipeline, urgency highlight, and SuperAgent brief', () => {
    const ticket: TicketRecord = {
      id: 't_eval',
      projectId: 'proj-eval',
      projectName: 'DemoEval',
      title: '完成改造',
      goal: '验证双轨门禁',
      stage: 'working/active',
      priority: 0,
      pinned: false,
      heartbeatIntervalSec: 300,
      activeAssignmentId: 'asg_eval',
      createdAt: '2026-12-13T00:00:00Z',
      updatedAt: '2026-12-13T00:05:00Z',
    };

    // 1. 执行中仅有 progress 汇报时，Summary Gate 拦截不放行审核
    const workingPacket = evaluateSummaryPacket({
      ticket,
      status: 'working',
      reports: [
        {
          id: 'rpt_p',
          ticketId: ticket.id,
          assignmentId: 'asg_eval',
          conversationId: 'conv-eval',
          kind: 'progress',
          summary: '进行到 50%',
          progressPct: 50,
          nextStep: '完成单测',
          verifiedOffline: [],
          pendingExternal: [],
          source: 'worker_tool',
          createdAt: '2026-12-13T00:04:00Z',
        },
      ],
      liveSnapshot: null,
      recentConversation: null,
    });
    expect(workingPacket.ready).toBe(false);
    expect(workingPacket.source).toBe('none');
    expect(workingPacket.blockedReason).toContain('仍在执行中');

    // 2. Worker 提交 ready 汇报后放行审核，4 段轨道进入送审待核验
    const readyPacket = evaluateSummaryPacket({
      ticket: { ...ticket, stage: 'person/review' },
      status: 'review',
      reports: [
        {
          id: 'rpt_r',
          ticketId: ticket.id,
          assignmentId: 'asg_eval',
          conversationId: 'conv-eval',
          kind: 'ready',
          summary: '已完成修改并通过离线测试',
          progressPct: 100,
          nextStep: '等待二审与真机验证',
          verifiedOffline: ['pnpm test pass'],
          pendingExternal: ['实机 UI 目视'],
          source: 'worker_tool',
          createdAt: '2026-12-13T00:06:00Z',
        },
      ],
      liveSnapshot: null,
      recentConversation: null,
    });
    expect(readyPacket.ready).toBe(true);
    expect(readyPacket.source).toBe('worker_report');

    const reviewSteps = computePipelineSteps({
      status: 'review',
      summaryPacket: readyPacket,
      latestAudit: null,
      ticket: { ...ticket, stage: 'person/review' },
    });
    expect(reviewSteps).toEqual({
      execute: 'done',
      summarize: 'done',
      auditSubmit: 'active',
      verified: 'pending',
    });

    // 3. 普通已完成对话自动汇聚汇总包
    const autoPacket = evaluateSummaryPacket({
      ticket: null,
      status: 'idle',
      reports: [],
      liveSnapshot: null,
      recentConversation: {
        conversationId: 'conv-auto',
        title: '常规梳理',
        preview: '已完成文档更新与校对',
        stepCount: 4,
        lastModifiedTime: '2026-12-13T01:00:00Z',
        lastModifiedMs: Date.parse('2026-12-13T01:00:00Z'),
        workspaceUris: [],
        workspacePaths: [],
        status: 'COMPLETED',
        source: 'desktop',
        projectId: 'proj-eval',
        agentName: '',
        parentConversationId: '',
        nestingDepth: 0,
        notFullyIdle: false,
        killed: false,
        lastUserInputTime: '2026-12-13T00:59:00Z',
        lastUserInputMs: Date.parse('2026-12-13T00:59:00Z'),
        lastUserInputStepIndex: 0,
        groupId: '',
      },
    });
    expect(autoPacket.ready).toBe(true);
    expect(autoPacket.source).toBe('auto_summary');

    // 4. 汇报逾期与审核矛盾判定及 SuperAgent 总编简报汇聚
    const overdueAssessment = assessProjectForSuperAgent({
      status: 'working',
      ticket,
      pendingAttention: null,
      summaryPacket: workingPacket,
      latestAudit: null,
      liveSnapshot: null,
      heartbeatOverdue: true,
      secondsSinceWorkerReport: 420,
    });
    expect(overdueAssessment.highlighted).toBe(true);
    expect(overdueAssessment.urgency).toBe('high');
    expect(overdueAssessment.reasonCode).toBe('report_overdue');

    const contradictionSteps = computePipelineSteps({
      status: 'blocked',
      summaryPacket: readyPacket,
      latestAudit: {
        id: 'aud_bad',
        ticketId: ticket.id,
        conversationId: 'conv-eval',
        verdict: 'contradiction',
        evidence: {
          conversationId: 'conv-eval',
          fileExists: true,
          totalSteps: 3,
          lastStepIndex: 2,
          commands: [],
          modifiedFiles: [],
          errors: [
            {
              stepIndex: 2,
              toolName: 'run_command',
              status: 'ERROR',
              message: 'exit 1',
              createdAt: '2026-12-13T00:06:30Z',
            },
          ],
          truncatedStepsCount: 0,
          lastUserInput: '请完成改造',
          lastAssistantReply: '已完成',
          claimRisks: ['声明与命令结果矛盾'],
          suggestedVerdict: 'contradiction',
        },
        notes: '矛盾',
        auditedAt: '2026-12-13T00:07:00Z',
      },
      ticket,
    });
    expect(contradictionSteps.verified).toBe('blocked');

    const cardOverdue: ProjectDeckCard = {
      project: {
        id: 'proj-overdue',
        name: 'DemoOverdue',
        folderPaths: [],
        folderUris: [],
        isSystem: false,
        isOutsideProject: false,
      },
      status: 'working',
      pinned: false,
      activeTicket: ticket,
      tickets: [ticket],
      pendingAttention: null,
      latestReport: null,
      latestAudit: null,
      activeConversations: [],
      recentConversations: [],
      liveSnapshots: [],
      lastActivityMs: 0,
      lastActivityAt: null,
      summaryPacket: workingPacket,
      pipelineSteps: computePipelineSteps({
        status: 'working',
        summaryPacket: workingPacket,
        latestAudit: null,
        ticket,
      }),
      attentionAssessment: overdueAssessment,
      lastWorkerReportAt: null,
      secondsSinceWorkerReport: 420,
      heartbeatOverdue: true,
      progressPct: 50,
    };

    const cardReady: ProjectDeckCard = {
      ...cardOverdue,
      project: { ...cardOverdue.project, id: 'proj-ready', name: 'DemoReady' },
      status: 'review',
      summaryPacket: readyPacket,
      pipelineSteps: reviewSteps,
      attentionAssessment: assessProjectForSuperAgent({
        status: 'review',
        ticket: { ...ticket, stage: 'person/review' },
        pendingAttention: null,
        summaryPacket: readyPacket,
        latestAudit: null,
        liveSnapshot: null,
        heartbeatOverdue: false,
        secondsSinceWorkerReport: 10,
      }),
      heartbeatOverdue: false,
      progressPct: 100,
    };

    const brief = buildSuperAgentBrief([cardOverdue, cardReady]);
    expect(brief.overdueCount).toBe(1);
    expect(brief.auditInboxCount).toBe(1);
    expect(brief.auditBlockedProjects).toEqual(['DemoOverdue']);
    expect(brief.actionItems.map((x) => x.projectName)).toEqual(['DemoOverdue', 'DemoReady']);
    expect(brief.headline).toContain('1 项高优异常/拍板');
  });

  it('upserts assignments per conversation and updates ticket project cleanly', () => {
    const db = openLedgerDb(makeTempDbPath());
    try {
      const t1 = db.createTicket({
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        title: '任务 1',
        goal: '测试绑定 1',
      });
      const t2 = db.createTicket({
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        title: '任务 2',
        goal: '测试重绑到同一会话',
      });

      const a1 = db.upsertAssignmentForConversation({
        ticketId: t1.id,
        conversationId: 'conv-rebind',
        projectId: t1.projectId,
        status: 'running',
      });
      expect(a1.ticketId).toBe(t1.id);

      const moved = db.updateTicketProject(t2.id, 'proj-real', 'DemoReal');
      expect(moved?.projectId).toBe('proj-real');
      expect(moved?.projectName).toBe('DemoReal');

      // 同一 conversationId 再次绑定新工单时复用记录而非触发 UNIQUE 冲突
      const a2 = db.upsertAssignmentForConversation({
        ticketId: t2.id,
        conversationId: 'conv-rebind',
        projectId: 'proj-real',
        status: 'running',
      });
      expect(a2.id).toBe(a1.id);
      expect(a2.ticketId).toBe(t2.id);
      expect(a2.projectId).toBe('proj-real');
      expect(db.getTicket(t2.id)?.activeAssignmentId).toBe(a1.id);
    } finally {
      db.close();
    }
  });

  it('persists assignments.startStepIndex, structured audits columns, and bridge_deliveries Outbox CRUD in v4', () => {
    const db = openLedgerDb(makeTempDbPath());
    try {
      const ticket = db.createTicket({
        projectId: 'proj-v4',
        projectName: 'DemoV4',
        title: 'Schema v4 持久化',
        goal: '测试起始步号、结构化审计列与 Outbox CRUD',
      });

      const asg1 = db.createAssignment({
        ticketId: ticket.id,
        conversationId: 'conv-v4-1',
        projectId: 'proj-v4',
        status: 'running',
        startStepIndex: 4,
      });
      expect(asg1.startStepIndex).toBe(4);
      expect(db.getAssignmentByConversation('conv-v4-1')?.startStepIndex).toBe(4);

      const asgRebound = db.upsertAssignmentForConversation({
        ticketId: ticket.id,
        conversationId: 'conv-v4-1',
        projectId: 'proj-v4',
        status: 'running',
        startStepIndex: 9,
      });
      expect(asgRebound.startStepIndex).toBe(9);

      const audit = db.insertAudit({
        ticketId: ticket.id,
        conversationId: 'conv-v4-1',
        verdict: 'contradiction',
        notes: '结构化二审测试',
        auditTier: 'deep_ai',
        deepStatus: 'completed',
        recommendation: 'revise',
        requirementSummary: '发现缺失单测覆盖',
        auditorConversationId: 'conv-aud-v4',
        riskLevel: 'high',
        riskScore: 85,
        riskReasons: ['modified_core', 'missing_test'],
        findings: [
          {
            severity: 'high',
            title: '缺少边界测试',
            filePath: 'src/core/db.ts',
            evidence: 'commands=0',
            recommendation: '补充单测后再交付',
          },
        ],
        evidence: {
          conversationId: 'conv-v4-1',
          fileExists: true,
          totalSteps: 5,
          lastStepIndex: 4,
          commands: [],
          modifiedFiles: ['src/core/db.ts'],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '请升级 Schema',
          lastAssistantReply: '已完成',
          claimRisks: ['未执行测试命令'],
          suggestedVerdict: 'incomplete',
        },
      });
      expect(audit.auditTier).toBe('deep_ai');
      expect(audit.deepStatus).toBe('completed');
      expect(audit.recommendation).toBe('revise');
      expect(audit.requirementSummary).toBe('发现缺失单测覆盖');
      expect(audit.auditorConversationId).toBe('conv-aud-v4');
      expect(audit.riskLevel).toBe('high');
      expect(audit.riskScore).toBe(85);
      expect(audit.riskReasons).toEqual(['modified_core', 'missing_test']);
      expect(audit.findings).toHaveLength(1);
      expect(db.listAuditsByConversation('conv-v4-1', 1)[0]?.recommendation).toBe('revise');

      const d1 = db.enqueueBridgeDelivery({
        dedupeKey: 'v4:outbox:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-v4',
        sourceTicketId: ticket.id,
        sourceConversationId: 'conv-v4-1',
        triggerType: 'worker_attention',
        payloadText: '需要拍板',
      });
      const d1Dup = db.enqueueBridgeDelivery({
        dedupeKey: 'v4:outbox:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-v4',
        triggerType: 'worker_attention',
        payloadText: '重复入队不应插入',
      });
      expect(d1.inserted).toBe(true);
      expect(d1Dup.inserted).toBe(false);
      expect(db.getBridgeDeliveryByDedupeKey('v4:outbox:1')?.id).toBe(d1.record.id);
      expect(db.listBridgeDeliveries({ status: 'pending' })).toHaveLength(1);

      const sentAt = new Date().toISOString();
      const updated = db.updateBridgeDeliveryStatus(d1.record.id, {
        status: 'sent',
        incrementAttempt: true,
        sentAt,
      });
      expect(updated?.status).toBe('sent');
      expect(updated?.attemptCount).toBe(1);
      expect(
        db.countBridgeDeliveriesSince({
          direction: 'to_commander',
          status: 'sent',
          sinceIso: new Date(Date.now() - 60_000).toISOString(),
        }),
      ).toBe(1);
      expect(db.getLatestSentBridgeDelivery('conv-master-v4', 'to_commander')?.id).toBe(
        d1.record.id,
      );

      // Stage 2 新增持久化方法：getAudit / updateAuditDeepState / listAuditsByDeepStatus / completeRunningAuditsForConversation / countAutoDeepAuditDispatchesSince
      const fetchedAudit = db.getAudit(audit.id);
      expect(fetchedAudit?.id).toBe(audit.id);
      expect(db.getAudit('aud_nonexistent')).toBeNull();

      const autoRuleAudit = db.insertAudit({
        ticketId: ticket.id,
        conversationId: 'conv-v4-deep',
        verdict: 'pass_offline',
        notes: '[自动对拍] 改 3 文件',
        auditTier: 'rule_auto',
        deepStatus: 'none',
        riskLevel: 'high',
        riskScore: 70,
        riskReasons: ['跨 2 个源码模块改动'],
        evidence: {
          conversationId: 'conv-v4-deep',
          fileExists: true,
          totalSteps: 4,
          lastStepIndex: 3,
          commands: [],
          modifiedFiles: ['src/core/a.ts', 'src/mcp/b.ts', 'src/ui/c.tsx'],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '',
          lastAssistantReply: '',
          claimRisks: [],
          suggestedVerdict: 'pass_offline',
        },
      });

      const updatedDeep = db.updateAuditDeepState(autoRuleAudit.id, {
        deepStatus: 'running',
        auditTier: 'deep_ai',
        auditorConversationId: 'conv-aud-running',
        riskLevel: 'high',
        riskScore: 75,
        riskReasons: ['跨 2 个源码模块改动', '触发独立二审'],
      });
      expect(updatedDeep?.deepStatus).toBe('running');
      expect(updatedDeep?.auditorConversationId).toBe('conv-aud-running');
      expect(db.listAuditsByDeepStatus(['running', 'queued']).map((a) => a.id)).toEqual([
        autoRuleAudit.id,
      ]);

      const closedCount = db.completeRunningAuditsForConversation('conv-v4-deep', 'conv-aud-running');
      expect(closedCount).toBe(1);
      expect(db.getAudit(autoRuleAudit.id)?.deepStatus).toBe('completed');
      expect(db.listAuditsByDeepStatus(['running'])).toHaveLength(0);

      db.insertActivityEvent('conv-v4-deep', 'proj-v4', 'audit', {
        autoDeepDispatch: true,
        auditorConversationId: 'conv-aud-running',
      });
      db.insertActivityEvent('conv-v4-deep', 'proj-v4', 'audit', {
        autoDeepDispatch: false,
      });
      expect(
        db.countAutoDeepAuditDispatchesSince(new Date(Date.now() - 60_000).toISOString()),
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it('uses SQLite indexes on hot queries (no full audits/bridge scan), skips redundant catalog writes, and keeps mutation token stable on lease self-renewal', () => {
    const dbPath = makeTempDbPath();
    // 构造模拟 v7 旧库（含已完成工单但无 ticket_dispatches 行），验证升至 v8 仅补索引而不误写历史工单
    const v7Db = new DatabaseSync(dbPath);
    v7Db.exec(`
      CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7');
      CREATE TABLE tickets (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
        title TEXT NOT NULL, goal TEXT NOT NULL, stage TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        heartbeat_interval_sec INTEGER NOT NULL DEFAULT 300, active_assignment_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE ticket_dispatches (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, ticket_id TEXT NOT NULL UNIQUE,
        access_mode TEXT NOT NULL, dispatch_state TEXT NOT NULL, payload TEXT, started_ms INTEGER
      );
      CREATE TABLE assignments (
        id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, conversation_id TEXT NOT NULL UNIQUE,
        project_id TEXT NOT NULL, status TEXT NOT NULL, start_step_index INTEGER,
        started_at TEXT NOT NULL, ended_at TEXT, last_heartbeat_at TEXT
      );
      CREATE TABLE reports (
        id TEXT PRIMARY KEY, ticket_id TEXT NOT NULL, assignment_id TEXT, conversation_id TEXT NOT NULL,
        kind TEXT NOT NULL, summary TEXT NOT NULL, progress_pct INTEGER, next_step TEXT,
        verified_offline TEXT NOT NULL DEFAULT '[]', pending_external TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE audits (
        id TEXT PRIMARY KEY, ticket_id TEXT, conversation_id TEXT NOT NULL, verdict TEXT NOT NULL,
        evidence_json TEXT NOT NULL, notes TEXT NOT NULL, audited_at TEXT NOT NULL,
        audit_tier TEXT NOT NULL DEFAULT 'rule_auto', deep_status TEXT NOT NULL DEFAULT 'none',
        recommendation TEXT, requirement_summary TEXT, auditor_conversation_id TEXT,
        risk_level TEXT NOT NULL DEFAULT 'low', risk_score INTEGER NOT NULL DEFAULT 0,
        risk_reasons_json TEXT NOT NULL DEFAULT '[]', findings_json TEXT NOT NULL DEFAULT '[]'
      );
      INSERT INTO tickets VALUES ('t_v7', 'proj-v7', 'V7Proj', '历史进行中工单', 'goal', 'working/active', 0, 0, 300, 'a_v7', '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z');
    `);
    v7Db.close();

    const store = openLedgerDb(dbPath);
    try {
      expect(store.getMetaValue('schema_version')).toBe('10');
      const revCols = store.raw.prepare('PRAGMA table_info(deliverable_reviews)').all() as Array<{ name?: string }>;
      expect(revCols.map((c) => c.name)).toContain('scene_type');
      const insertedRevs = store.upsertDeliverableReviews([{
        resultId: 'r1',
        ticketId: 't_v7',
        conversationId: 'c_v9',
        targetKey: 'image:0:shot.png',
        targetName: 'shot.png',
        kind: 'image',
        sceneType: 'character',
        status: 'defect',
        summary: '右手多指',
        issues: [{ severity: 'high', location: '右手', detail: '可见 6 根手指', suggestion: '局部重绘' }],
        model: 'flash',
        auditorConversationId: 'aud_1',
      }]);
      expect(insertedRevs).toHaveLength(1);
      expect(store.listDeliverableReviewsByResult('r1')[0]?.issues[0]?.detail).toBe('可见 6 根手指');
      expect(store.listLatestDeliverableReviewsByConversations(['c_v9']).get('c_v9')?.[0]?.status).toBe('defect');
      expect(
        store.raw.prepare('SELECT COUNT(*) AS c FROM ticket_dispatches').get() as { c: number },
      ).toEqual({ c: 0 });

      // 验证关键热查询的 EXPLAIN QUERY PLAN 均命中索引，无全表 SCAN
      const eqpAudits = store.raw
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM audits WHERE deep_status IN ('running', 'queued') ORDER BY audited_at DESC LIMIT 50",
        )
        .all()
        .map((r) => String(r.detail ?? ''))
        .join(' | ');
      expect(eqpAudits).toContain('idx_audits_deep_status');
      expect(eqpAudits).not.toContain('SCAN audits');

      const eqpTextFinished = store.raw
        .prepare("EXPLAIN QUERY PLAN SELECT id FROM text_results WHERE finished_at >= '2026-12-01T00:00:00Z'")
        .all()
        .map((r) => String(r.detail ?? ''))
        .join(' | ');
      expect(eqpTextFinished).toContain('idx_text_finished');

      const eqpSummaryConv = store.raw
        .prepare("EXPLAIN QUERY PLAN SELECT 1 FROM result_summaries WHERE conversation_id = 'c1' LIMIT 1")
        .all()
        .map((r) => String(r.detail ?? ''))
        .join(' | ');
      expect(eqpSummaryConv).toContain('idx_result_summaries_conv');

      const eqpBridgeDir = store.raw
        .prepare(
          "EXPLAIN QUERY PLAN SELECT * FROM bridge_deliveries WHERE direction = 'to_worker' ORDER BY created_at DESC LIMIT 100",
        )
        .all()
        .map((r) => String(r.detail ?? ''))
        .join(' | ');
      expect(eqpBridgeDir).toContain('idx_bridge_direction_created');
      expect(eqpBridgeDir).not.toContain('SCAN bridge_deliveries');

      // 验证 session_catalog 无变化更新跳过写入（WHERE 条件生效）
      const entry = {
        conversationId: 'conv-cat-1',
        projectId: 'proj-1',
        projectName: 'Proj1',
        title: '标题 A',
        preview: '摘要 A',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 4,
        lastModifiedTime: '2026-12-24T01:00:00Z',
        lastModifiedMs: 1798074000000,
        notFullyIdle: false,
        topics: ['test'],
        indexedAt: '2026-12-24T01:00:00Z',
      };
      expect(store.upsertSessionCatalogEntry(entry)).toBe(true);
      expect(store.upsertSessionCatalogEntry({ ...entry, indexedAt: '2026-12-24T02:00:00Z' })).toBe(
        false,
      );
      expect(
        store.upsertSessionCatalogEntry({ ...entry, stepCount: 6, indexedAt: '2026-12-24T03:00:00Z' }),
      ).toBe(true);

      // 验证同实例 lease 续期不改变 mutationToken，业务写入会立即改变 mutationToken
      expect(store.acquireOrRenewWatcherLease('inst-tok', process.pid, 1000, 30_000).acquired).toBe(true);
      const tok1 = store.getMutationToken();
      expect(store.acquireOrRenewWatcherLease('inst-tok', process.pid, 5000, 30_000).acquired).toBe(true);
      expect(store.getMutationToken()).toBe(tok1);
      store.setMetaValue('ack_conv:test', '123');
      expect(store.getMutationToken()).not.toBe(tok1);
    } finally {
      store.close();
    }
  });
});
