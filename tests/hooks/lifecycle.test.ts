import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openLedgerDb } from '../../src/core/db.js';
import { resolvePaths } from '../../src/core/paths.js';
import { handleHookEvent, handleHookStdinText } from '../../src/hooks/lifecycle.js';

const tempDirs: string[] = [];

function makeTempFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-hook-test-'));
  tempDirs.push(root);
  const dataDir = path.join(root, 'plugin_data');
  const projectsDir = path.join(root, 'projects');
  const brainDir = path.join(root, 'brain');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  fs.writeFileSync(
    path.join(projectsDir, 'p1.json'),
    JSON.stringify({
      id: 'proj-1',
      name: 'DemoWorkspace',
      projectResources: { resources: [{ folderUri: 'file:///d%3A/Projects/DemoWorkspace' }] },
    }),
  );

  const paths = resolvePaths({
    dataDir,
    projectsDir,
    brainDir,
    summariesDbPath: path.join(root, 'summaries.db'),
  });
  return { root, paths };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('lifecycle hook (SessionStart / Stop)', () => {
  it('handles SessionStart and Stop fallback without overriding explicit worker_report', () => {
    const { paths } = makeTempFixture();
    const db = openLedgerDb(paths.superagentDbPath);
    const ticket = db.createTicket({
      projectId: 'proj-1',
      projectName: 'SuperAgent',
      title: '测试 Hook',
      goal: '验证生命周期回写',
      stage: 'working/queued',
    });
    db.createAssignment({
      ticketId: ticket.id,
      conversationId: 'conv-hook-1',
      projectId: 'proj-1',
      status: 'pending',
    });
    db.close();

    // 1. SessionStart 激活工单与记录事件
    expect(
      handleHookEvent(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-hook-1',
          workspacePaths: ['D:\\Projects\\DemoWorkspace'],
          modelName: 'gemini-4-neon',
        },
        paths,
      ),
    ).toEqual({});

    let checkDb = openLedgerDb(paths.superagentDbPath);
    expect(checkDb.getTicket(ticket.id)?.stage).toBe('working/active');
    expect(checkDb.getAssignmentByConversation('conv-hook-1')?.status).toBe('running');
    checkDb.close();

    // 2. 写一段 transcript.jsonl 供 Stop Hook 兜底提取摘要
    const txPath = path.join(paths.brainDir, 'conv-hook-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(txPath), { recursive: true });
    fs.writeFileSync(
      txPath,
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T02:30:00Z',
        content: '已完成 M3 模块实现与离线检查。',
      }) + '\n',
      'utf8',
    );

    // 3. Stop(fullyIdle=false) 保持 working/active 并写入 progress 兜底汇报
    expect(
      handleHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: 'conv-hook-1',
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: false,
          transcriptPath: txPath,
        },
        paths,
      ),
    ).toEqual({});

    checkDb = openLedgerDb(paths.superagentDbPath);
    expect(checkDb.getTicket(ticket.id)?.stage).toBe('working/active');
    const reports1 = checkDb.listReportsByConversation('conv-hook-1');
    expect(reports1).toHaveLength(1);
    expect(reports1[0]?.source).toBe('stop_hook');
    expect(reports1[0]?.kind).toBe('progress');

    // 4. 若已有 worker_tool 显式报告，再次 Stop 不再覆盖写入 stop_hook 报告
    checkDb.insertReport({
      ticketId: ticket.id,
      conversationId: 'conv-hook-1',
      kind: 'ready',
      summary: 'Worker 显式汇报已完成',
      source: 'worker_tool',
    });
    checkDb.updateTicketStage(ticket.id, 'person/review');
    checkDb.close();

    handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-hook-1',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: txPath,
      },
      paths,
    );

    checkDb = openLedgerDb(paths.superagentDbPath);
    const reports2 = checkDb.listReportsByConversation('conv-hook-1');
    expect(reports2).toHaveLength(2);
    expect(reports2[0]?.source).toBe('worker_tool');
    expect(checkDb.getTicket(ticket.id)?.stage).toBe('person/review');
    checkDb.close();
  });

  it('handles ERROR stop and non-managed conversations', () => {
    const { paths } = makeTempFixture();
    const db = openLedgerDb(paths.superagentDbPath);
    const t = db.createTicket({
      projectId: 'proj-1',
      projectName: 'SuperAgent',
      title: '报错测试',
      goal: '测试 ERROR 兜底',
      stage: 'working/active',
    });
    db.createAssignment({
      ticketId: t.id,
      conversationId: 'conv-err-1',
      projectId: 'proj-1',
      status: 'running',
    });
    db.close();

    handleHookEvent(
      {
        hookEventName: 'Stop',
        conversationId: 'conv-err-1',
        terminationReason: 'ERROR',
        error: 'Command timeout after 60s',
        fullyIdle: true,
      },
      paths,
    );

    // 非受管对话只记 activity_events
    handleHookEvent(
      {
        hookEventName: 'SessionStart',
        conversationId: 'conv-unmanaged',
        workspacePaths: ['D:\\Projects\\DemoWorkspace'],
      },
      paths,
    );

    const checkDb = openLedgerDb(paths.superagentDbPath);
    expect(checkDb.getTicket(t.id)?.stage).toBe('person/blocked');
    expect(checkDb.listReportsByConversation('conv-err-1')[0]?.kind).toBe('failed');
    expect(checkDb.listActivityEvents({ conversationId: 'conv-unmanaged' })).toHaveLength(1);
    checkDb.close();
  });

  it('fails open on corrupt JSON or unwritable database path', () => {
    const { root, paths } = makeTempFixture();
    expect(handleHookStdinText('{broken-json', { dataDir: paths.dataDir })).toEqual({});

    // 把 superagent.db 占为一个目录，触发 SQLite 打开失败，验证 fail-open 不抛异常
    fs.mkdirSync(paths.superagentDbPath, { recursive: true });
    expect(
      handleHookEvent(
        {
          hookEventName: 'SessionStart',
          conversationId: 'conv-locked',
        },
        paths,
      ),
    ).toEqual({});
    expect(fs.existsSync(paths.hookLogPath)).toBe(true);

    // 确认打包存在时通过 stdin/stdout 也能退出 0 并打印 {}
    const bundlePath = path.resolve(process.cwd(), 'dist', 'hook-lifecycle.mjs');
    if (fs.existsSync(bundlePath)) {
      const stdout = execFileSync('node', [bundlePath], {
        input: '{"hookEventName":"SessionStart","conversationId":"conv-cli"}',
        env: { ...process.env, PLUGIN_DATA: path.join(root, 'cli_data') },
        encoding: 'utf8',
      });
      expect(stdout.trim()).toBe('{}');
    }
  });
});
