import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openLedgerDb } from '../../src/core/db.js';
import {
  computeProjectStatus,
  deriveStageFromControlAction,
  deriveStageFromReportKind,
} from '../../src/core/state-machine.js';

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

    const baseTicket = {
      id: 't1',
      projectId: 'p1',
      projectName: 'P1',
      title: 'T1',
      goal: 'G1',
      priority: 0,
      pinned: false,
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
});
