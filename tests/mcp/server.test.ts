import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getIoMetricsSnapshot, resetIoMetrics } from '../../src/core/io-metrics.js';
import { clearLsEndpointCache } from '../../src/core/ls-discovery.js';
import * as watcher from '../../src/core/watcher.js';
import { handleHookEvent } from '../../src/hooks/lifecycle.js';
import { cleanupAuditorConversations, dispatchTicket, drainWriteQueue } from '../../src/mcp/dispatch.js';
import { APP_RESOURCE_URI, createSuperAgentServer } from '../../src/mcp/server.js';

const tempDirs: string[] = [];

function createTestFixtureEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mcp-test-'));
  tempDirs.push(root);

  const dataDir = path.join(root, 'plugin_data');
  const projectsDir = path.join(root, 'projects');
  const summariesDbPath = path.join(root, 'conversation_summaries.db');
  const brainDir = path.join(root, 'brain');
  const daemonDir = path.join(root, 'daemon');
  const codexMemoriesV2Dir = path.join(root, 'codex_v2');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(codexMemoriesV2Dir, { recursive: true });

  fs.writeFileSync(
    path.join(projectsDir, 'proj-1.json'),
    JSON.stringify({
      id: 'proj-1',
      name: 'DemoProject',
      projectResources: {
        resources: [{ folderUri: 'file:///d%3A/Projects/DemoGroup/DemoProject' }],
      },
    }),
  );

  const db = new DatabaseSync(summariesDbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      source text NOT NULL DEFAULT "",
      project_id text NOT NULL DEFAULT "",
      agent_name text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT "",
      winning_conversation_id text NOT NULL DEFAULT "",
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL,
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT "",
      raw_summary blob,
      group_id text NOT NULL DEFAULT ""
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED,
      last_modified_time UNINDEXED,
      step_count UNINDEXED,
      last_step_created_at UNINDEXED,
      archived UNINDEXED,
      user_step_byte_offsets UNINDEXED,
      agent_step_byte_offsets UNINDEXED,
      title, workspace, project, user_body, agent_body,
      tokenize = 'unicode61 remove_diacritics 2'
    );
  `);
  const nowMs = Date.now();
  const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

  db.prepare(
    `INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
      status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'conv-rpc-1',
    '校准任务',
    '正在运行单元测试',
    4,
    isoAt(-5_000),
    '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
    'CASCADE_RUN_STATUS_RUNNING',
    'proj-1',
    '',
    1,
    0,
    isoAt(-15_000),
  );
  db.prepare(
    `INSERT INTO conversations_fts (
      conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time,
      step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets,
      title, workspace, project, user_body, agent_body
    ) VALUES (?, 0, 0, 4, ?, 4, ?, 0, '[]', '[]', ?, ?, ?, ?, ?)`,
  ).run(
    'conv-rpc-1',
    isoAt(-5_000),
    isoAt(-5_000),
    '校准任务',
    'DemoProject',
    'DemoProject',
    '测试 RunCalibration 流程',
    'RunCalibration 单元测试通过',
  );
  db.close();

  const txDir = path.join(brainDir, 'conv-rpc-1', '.system_generated', 'logs');
  fs.mkdirSync(txDir, { recursive: true });
  const txLines = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: isoAt(-15_000),
      content: '<USER_REQUEST>\nRun calibration unit tests\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoAt(-12_000),
      model: 'gemini-4-neon',
      tool_calls: [
        { name: 'edit_file', args: { Path: '"src/Calibrator.cpp"' } },
        { name: 'run_command', args: { CommandLine: '"ctest -R Calibration"', toolSummary: '"Run Calibration tests"' } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: isoAt(-10_000),
      content: 'Edited src/Calibrator.cpp',
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      created_at: isoAt(-8_000),
      content: 'Command exited with code 0.\n100% tests passed',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: isoAt(-5_000),
      content: '离线单元测试已通过，待外部硬件实机验证。',
    },
  ];
  fs.writeFileSync(
    path.join(txDir, 'transcript.jsonl'),
    txLines.map((l) => JSON.stringify(l)).join('\n') + '\n',
    'utf8',
  );

  return { root, dataDir, projectsDir, summariesDbPath, brainDir, daemonDir, codexMemoriesV2Dir };
}

afterEach(() => {
  clearLsEndpointCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('SuperAgent MCP Server', () => {
  it('serializes writes per project and dispatches the next ticket automatically on acceptance', async () => {
    const fx = createTestFixtureEnv();
    fs.writeFileSync(path.join(fx.projectsDir, 'proj-2.json'), JSON.stringify({id:'proj-2', name:'Other'}));
    const calls: {title:string; prompt:{text:string}[]}[] = [];
    const srv = createSuperAgentServer({...fx, env: {
      ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:59999', ANTIGRAVITY_CSRF_TOKEN:'test',
    }, fetchImpl: async (url, init) => {
      expect(String(url)).toContain('CreateConversation');
      calls.push(JSON.parse(String(init?.body)));
      return Response.json({conversation:{id:'worker-'+calls.length}});
    }});
    const [a,b] = InMemoryTransport.createLinkedPair();
    const client = new Client({name:'parallel',version:'1'});
    await Promise.all([srv.mcpServer.connect(b),client.connect(a)]);
    const call = (name:string, args:Record<string,unknown>) => client.callTool({name,arguments:args});
    const dispatch = async (title:string, extra={}) => {
      const response = await call('ticket_dispatch',{projectId:'proj-1', title, prompt:title, ...extra});
      expect(response.isError).not.toBe(true);
      return response.structuredContent as {mode:string;ticket:{id:string}; conversationId:string|null};
    };
    try {
      const first = await dispatch('first');
      const second = await dispatch('second');
      const third = await dispatch('third');
      expect(second).toMatchObject({mode:'queued',conversationId:null,ticket:{stage:'working/queued'}});
      expect(third.mode).toBe('queued');
      expect((await dispatch('inspect',{accessMode:'read'})).mode).toBe('direct_rpc');
      expect((await dispatch('other',{projectId:'proj-2'})).mode).toBe('direct_rpc');
      expect(calls.map(c=>c.title)).toEqual(['first','inspect','other']);
      expect(calls[1]!.prompt[0]!.text).toContain('只读工单');
      expect((await call('ticket_dispatch',{bindTicketId:second.ticket.id,conversationId:'bypass'})).isError).toBe(true);
      const control = (ticketId:string,action:string)=>call('ui_ticket_control',{ticketId,action});
      expect((await control(first.ticket.id,'delete')).isError).toBe(true);
      expect(srv.store.getTicket(second.ticket.id)?.dispatchState).toBe('waiting');
      expect(srv.store.getAssignmentByConversation(first.conversationId!)?.ticketId).toBe(first.ticket.id);
      expect((await control(second.ticket.id,'resume')).isError).toBe(true);
      expect((await control(first.ticket.id,'review')).isError).not.toBe(true);
      expect(calls).toHaveLength(3);
      {
        const sdb = new DatabaseSync(fx.summariesDbPath);
        sdb.prepare(
          `INSERT INTO conversation_summaries (
            conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
            status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
          ) VALUES (?, ?, '', 2, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
        ).run(first.conversationId!, 'first', new Date().toISOString(), new Date().toISOString());
        sdb.close();
      }
      await control(first.ticket.id,'approve');
      await vi.waitFor(()=>expect(srv.store.getTicket(second.ticket.id)?.stage).toBe('working/active'));
      expect((await control(first.ticket.id,'requeue')).isError).toBe(true);
      await control(second.ticket.id,'stop');
      await vi.waitFor(()=>expect(srv.store.getTicket(third.ticket.id)?.stage).toBe('working/active'));
      expect(calls.map(c=>c.title)).toEqual(['first','inspect','other','second','third']);
    } finally { await client.close(); await srv.close(); }
  });

  it('persists queued writes across restart, skips cancelled work and claims once across connections', async () => {
    const fx = createTestFixtureEnv();
    const env = {ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:59999',ANTIGRAVITY_CSRF_TOKEN:'test'};
    const sent:string[] = [];
    const opts = {env,fetchImpl: async (_url:unknown, init?:RequestInit)=>{
      sent.push(JSON.parse(String(init?.body)).title);
      return Response.json({conversation:{id:'conv-'+sent.length}});
    }};
    const start = () => createSuperAgentServer({...fx,...opts});
    const srv = start();
    const send = (title:string)=>dispatchTicket(srv.store,srv.paths,{projectId:'proj-1',title,prompt:title},opts);
    const [first,cancel,next] = await Promise.all([send('first'),send('cancel'),send('next')]);
    expect(sent).toEqual(['first']);
    srv.store.updateTicketStage(cancel.ticket.id,'dropped');
    srv.store.updateTicketStage(first.ticket.id,'completed');
    await srv.close();
    const a=start(), b=start();
    try {
      await Promise.all([a,b].map(server=>drainWriteQueue(server.store,server.paths,opts,()=>false)));
      expect(sent).toEqual(['first','next']);
      expect(a.store.getTicket(next.ticket.id)?.stage).toBe('working/active');
      expect(b.store.getTicket(cancel.ticket.id)?.stage).toBe('dropped');
    } finally { await a.close(); await b.close(); }
  });

  it('defers busy targets, detects rebinding and never replays an interrupted send or changed attachment', async () => {
    const fx = createTestFixtureEnv();
    let busy = true;
    const sent:string[] = [];
    const opts = {
      env:{ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:59999',ANTIGRAVITY_CSRF_TOKEN:'test'},
      fetchImpl: async (url:unknown,init?:RequestInit)=>{
        if (String(url).endsWith('GetConversation')) {
          return Response.json({conversation:{state:{runState:busy?'RUN_STATE_RUNNING':'RUN_STATE_IDLE'}}});
        }
        const body = JSON.parse(String(init?.body));
        sent.push(body.title ?? body.cascadeId);
        return Response.json({conversation:{id:'conv-'+sent.length}});
      },
    };
    const srv = createSuperAgentServer({...fx,...opts});
    const {store,paths} = srv;
    const drain = () => drainWriteQueue(store,paths,opts,()=>false);
    const send = (title:string,extra={}) => dispatchTicket(store,paths,{projectId:'proj-1',title,prompt:title,...extra},opts);
    try {
      const a = await send('a');
      const b = await send('b',{targetConversationId:'busy-target'});
      const c = await send('c',{attachments:[{name:'data.txt',mimeType:'text/plain',dataBase64:'YWJj'}]});
      const d = await send('d');
      const e = await send('e',{targetConversationId:'rebound'});
      expect(b.mode).toBe('queued');
      store.updateTicketStage(a.ticket.id,'stopped');
      await drain();
      expect(store.getTicket(b.ticket.id)?.dispatchState).toBe('waiting');
      expect(sent).toEqual(['a']);
      busy=false;
      await drain();
      expect(sent).toEqual(['a','busy-target']);
      const payload = String(store.raw.prepare('SELECT payload FROM ticket_dispatches WHERE ticket_id=?').get(c.ticket.id)?.payload);
      expect(payload).not.toContain('YWJj');
      fs.writeFileSync(JSON.parse(payload).files[0].localPath,'xyz');
      store.updateTicketStage(b.ticket.id,'completed');
      await drain();
      expect(store.getTicket(c.ticket.id)?.stage).toBe('person/blocked');
      store.updateTicketStage(c.ticket.id,'dropped');
      store.raw.prepare("UPDATE ticket_dispatches SET dispatch_state='sending',started_ms=1 WHERE ticket_id=?").run(d.ticket.id);
      await drain();
      expect(store.getTicket(d.ticket.id)?.stage).toBe('person/blocked');
      store.updateTicketStage(d.ticket.id,'stopped');
      store.createAssignment({ticketId:a.ticket.id,projectId:'proj-1',conversationId:'rebound'});
      await drain();
      expect(store.getTicket(e.ticket.id)?.stage).toBe('person/blocked');
      expect(sent).toEqual(['a','busy-target']);
    } finally { await srv.close(); }
  });

  it('keeps a stopped writer fenced while the host still reports its session running', async () => {
    const fx = createTestFixtureEnv();
    const srv = createSuperAgentServer({...fx,env:{}});
    const {store,paths} = srv;
    const opts = {env:{ANTIGRAVITY_LS_ADDRESS:'127.0.0.1:59999',ANTIGRAVITY_CSRF_TOKEN:'test'},
      fetchImpl:vi.fn(async()=>Response.json({conversation:{id:'conv-rpc-1'}}))};
    try {
      const send = () => dispatchTicket(store,paths,{projectId:'proj-1',title:'write',prompt:'write'},opts);
      const first = await send();
      store.updateTicketStage(first.ticket.id,'stopped');
      const next = await send();
      expect(next.mode).toBe('queued');
      await drainWriteQueue(store,paths,opts,()=>false);
      expect(opts.fetchImpl).toHaveBeenCalledTimes(1);
    } finally { await srv.close(); }
  });

  it('keeps queued ticket controls independent of a recent conversation and its attention', async () => {
    const srv = createSuperAgentServer({ ...createTestFixtureEnv(), env: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'queue', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const projectId = 'proj-1', conversationId = 'conv-rpc-1';
      const make = (title: string) => srv.store.createTicket({ projectId, projectName: 'demo', title, goal: title });
      const old = make('old'), queue = make('queue');
      srv.store.createAssignment({ projectId, conversationId, ticketId: old.id });
      const att = srv.store.createAttention({ ticketId: old.id, conversationId, question: 'test' });
      const detail = await client.callTool({ name: 'ui_get_ticket_detail', arguments: { ticketId: queue.id, projectId } });
      expect(detail.structuredContent).toMatchObject({ selectedConversationId: null, assignments: [], evidence: null });
      const control = (action: string, extra = {}) => client.callTool({ name: 'ui_ticket_control',
        arguments: { action, ticketId: queue.id, ...extra } });
      expect((await control('stop', { attentionId: att.id })).isError).toBe(true);
      expect(srv.store.getAttention(att.id)?.status).toBe('pending');
      expect(srv.store.getTicket(queue.id)?.stage).toBe('working/queued');
      expect((await client.callTool({ name: 'ui_ticket_control',
        arguments: { action: 'pin', conversationId } })).isError).toBe(true);
      expect((await control('pin')).isError).not.toBe(true);
      expect(srv.store.getTicket(queue.id)?.pinned).toBe(true);
      expect(srv.store.getTicket(old.id)?.pinned).toBe(false);
      const other = srv.store.createTicket({projectId:'other', projectName:'Other', title:'other', goal:'test'});
      srv.store.createAssignment({ projectId, conversationId: 'no-summary', ticketId: queue.id });
      expect((await client.callTool({ name: 'ticket_dispatch', arguments: {
        bindTicketId: other.id, conversationId: 'no-summary',
      } })).isError).toBe(true);
    } finally { await client.close(); await srv.close(); }
  });

  it('isolates unbound decisions, blocks busy rebinds and keeps the old store usable on migration failure', async () => {
    const fx = createTestFixtureEnv();
    const srv = createSuperAgentServer({ ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999', ANTIGRAVITY_CSRF_TOKEN: 'test' },
      fetchImpl: async () => new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_RUNNING' } } })),
    });
    const [a,b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'isolation', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const projectId = 'proj-1', conversationId = 'conv-rpc-1';
      const ticket = srv.store.createTicket({ projectId, projectName: 'Demo', title: 'active', goal: 'test', stage: 'working/active' });
      await client.callTool({ name: 'attention_resolve', arguments: { projectId, conversationId, decision: 'approve', notifyWorker: false } });
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('working/active');
      expect((await client.callTool({ name: 'ticket_dispatch', arguments: {
        bindTicketId: ticket.id, conversationId, deliverPrompt: true,
      } })).isError).toBe(true);
      expect(srv.store.getAssignmentByConversation(conversationId)).toBeNull();
      const memoryStorageDir = path.join(fx.root, 'invalid-ledger');
      fs.mkdirSync(memoryStorageDir);
      fs.writeFileSync(path.join(memoryStorageDir, 'superagent.db'), 'not-sqlite'.repeat(100));
      expect((await client.callTool({ name: 'ui_settings_control', arguments: { action: 'update', memoryStorageDir } })).isError).toBe(true);
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('working/active');
      expect((await client.callTool({ name: 'ui_get_live_state', arguments: {} })).isError).not.toBe(true);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('rejects stale, missing and unbound explicit worker tickets without mutating the ledger', async () => {
    const srv = createSuperAgentServer({ ...createTestFixtureEnv(), env: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'binding', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const { store } = srv;
      const projectId = 'proj-1';
      const make = (title: string) => store.createTicket({ projectId, projectName: 'Demo', title, goal: title });
      const old = make('old'), current = make('current');
      const conversationId = 'conv-rpc-1';
      store.createAssignment({ projectId, conversationId, ticketId: current.id });
      const report = (ticketId: string, cid = conversationId) => client.callTool({
        name: 'worker_report', arguments: { conversationId: cid, ticketId, kind: 'ready', summary: 'delayed' },
      });
      expect((await report(old.id)).isError).toBe(true);
      expect((await report('missing')).isError).toBe(true);
      expect((await report(current.id, 'unbound')).isError).toBe(true);
      expect((await client.callTool({ name: 'worker_ask_attention',
        arguments: { conversationId, ticketId: old.id, question: 'delayed?' } })).isError).toBe(true);
      expect(store.getAssignmentByConversation('unbound')).toBeNull();
      expect(store.raw.prepare('SELECT COUNT(*) AS n FROM reports').get()?.n).toBe(0);
      expect(store.getTicket(old.id)?.stage).toBe(old.stage);
      expect(store.getTicket(current.id)?.stage).toBe(current.stage);
      const other = store.createTicket({ projectId: 'proj-2', projectName: 'Other', title: 'other', goal: 'test' });
      store.upsertAssignmentForConversation({ conversationId, projectId: other.projectId, ticketId: other.id });
      expect((await report(other.id)).isError).toBe(true);
      store.upsertAssignmentForConversation({ conversationId, projectId, ticketId: current.id });
      expect((await report(current.id)).isError).not.toBe(true);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('routes media review by registered version and rejects stale, outside and duplicate decisions', async () => {
    const fx = createTestFixtureEnv();
    const folder = path.join(fx.root, 'art');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(fx.projectsDir, 'proj-1.json'), JSON.stringify({
      id: 'proj-1', name: 'Demo', projectResources: { resources: [{ folderUri: folder }] },
    }));
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    for (const name of ['first.png', 'second.png', 'legacy.png', '../outside.png']) {
      fs.writeFileSync(path.join(folder, name), image);
    }
    fs.writeFileSync(path.join(folder, 'invalid.png'), 'not an image');
    const srv = createSuperAgentServer({ ...fx, env: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'media', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    const report = (files: string[], extra = {}) => client.callTool({
      name: 'worker_report', arguments: { conversationId: 'conv-rpc-1', kind: 'progress',
        summary: '输出 legacy.png', artifacts: files.map((file) => ({ path: file, title: '片头' })), ...extra },
    });
    const media = async (action: string, extra = {}) => {
      const r = await client.callTool({ name: 'ui_media_review', arguments: { action, ...extra } });
      return { isError: r.isError, structuredContent: r.structuredContent as Record<string, unknown> };
    };
    try {
      for (const file of ['invalid.png', '../outside.png', 'missing.mp4']) {
        expect((await report(['first.png', file])).isError).toBe(true);
      }
      expect((await media('list')).structuredContent?.items).toEqual([]);
      const result = await report(['first.png', 'second.png']);
      expect(result.isError).not.toBe(true);
      await report(['second.png']);
      const items = (await media('list')).structuredContent?.items as Array<{ id: string; ticketId: string; version: number }>;
      expect(items.map((m) => m.version)).toEqual([2, 1]);
      const { id, ticketId } = items[0]!;
      const control = () => client.callTool({ name: 'ui_ticket_control', arguments: { action: 'approve', ticketId } });
      expect((await client.callTool({ name: 'ui_ticket_control', arguments: { action: 'ack', ticketId } })).isError).toBe(true);
      expect((await control()).isError).toBe(true);
      expect((await client.callTool({ name: 'attention_resolve', arguments: { ticketId, decision: 'approve' } })).isError).toBe(true);
      const live = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      expect(live.structuredContent).toMatchObject({ mediaPending: [{
        ticketId, images: 2, videos: 0, conversationId: 'conv-rpc-1',
        covers: items.map(({ id }, order) => ({ id, order, mime: 'image/png' })),
      }] });
      expect((await media('list', { ticketId, pendingOnly: true })).structuredContent?.items).toHaveLength(2);
      expect((await media('list', { ticketId: 'unrelated', pendingOnly: true })).structuredContent?.items).toEqual([]);
      expect((await media('read', { id })).structuredContent?.data).toBe(image.toString('base64'));
      expect((await media('read', { id, offset: image.length })).isError).toBe(true);
      expect((await media('precheck', { id })).isError).not.toBe(true);
      expect((await report([], { mediaAnalysis: { id, summary: '首帧清晰' } })).isError).not.toBe(true);
      expect((await media('list')).structuredContent?.items).toMatchObject([{ analysis: '首帧清晰', state: 'pending' }, {}]);
      expect((await media('revise', { id })).isError).toBe(true);
      expect((await media('approve', { id })).structuredContent?.delivery).toBe('pending');
      expect((await media('approve', { id })).isError).toBe(true);
      expect((await control()).isError).toBe(true);
      const prior = items[1]!.id;
      fs.appendFileSync(path.join(folder, 'first.png'), 'changed');
      expect((await media('approve', { id: prior })).isError).toBe(true);
      expect((await media('read', { id: prior })).isError).toBe(true);
      expect((await media('revise', { id: prior, note: '重交旧版本' })).isError).not.toBe(true);
      const record = srv.store.getBridgeDeliveryByDedupeKey('media:decision:' + prior);
      expect(record?.targetConversationId).toBe('conv-rpc-1');
      expect(record?.payloadText).toContain('重交旧版本');
      const transcript = path.join(fx.brainDir, 'conv-rpc-1', '.system_generated', 'logs', 'transcript.jsonl');
      for (const name of ['past.png','user.png','partial.png']) fs.writeFileSync(path.join(folder, name), image);
      const entry = (source: string, content: string) =>
        JSON.stringify({ step_index: 5, source, type: 'PLANNER_RESPONSE', status: 'DONE', content });
      fs.appendFileSync(transcript, [
        entry('USER','输入 user.png'), entry('MODEL','已交付 [图片](past.png)'), entry('MODEL','输出 partial.png'),
      ].join('\n'));
      expect((await media('discover')).structuredContent?.discovered).toBe(2);
      expect((await media('discover')).structuredContent?.discovered).toBe(0);
      const candidates = ((await media('list')).structuredContent?.items as Array<{id: string; title: string}>);
      const candidate = candidates[0]!;
      expect(candidate.title).toBe('past.png');
      expect((await media('dismiss', { id: candidates[1]!.id })).isError).not.toBe(true);
      expect((await media('adopt', { id: candidate.id })).isError).not.toBe(true);
      expect((await media('list', { pendingOnly: true })).structuredContent?.items).toHaveLength(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });
  it('registers required UI resource and tools with exact Antigravity _meta', async () => {
    const fx = createTestFixtureEnv();
    const devHtml = path.join(fx.root, 'dev-deck.html');
    fs.writeFileSync(devHtml, '<!doctype html><html><body>dev-override</body></html>', 'utf8');

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: { SUPERAGENT_DEV_HTML: devHtml },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const resList = await client.listResources();
      expect(resList.resources.some((r) => r.uri === APP_RESOURCE_URI)).toBe(true);
      const readRes = await client.readResource({ uri: APP_RESOURCE_URI });
      expect(readRes.contents[0]?.mimeType).toBe('text/html;profile=mcp-app');
      expect((readRes.contents[0] as { text?: string }).text).toContain('dev-override');

      const toolsRes = await client.listTools();
      const toolMap = new Map(toolsRes.tools.map((t) => [t.name, t]));
      expect([...toolMap.keys()].sort()).toEqual(
        [
          'open_deck',
          'deck_overview',
          'project_inspect',
          'ticket_dispatch',
          'ticket_audit_evidence',
          'attention_resolve',
          'worker_report',
          'worker_ask_attention',
          'memory_recall',
          'memory_save',
          'memory_sync',
          'ui_get_live_state',
          'ui_get_ticket_detail',
          'ui_ticket_control',
          'ui_send_message',
          'ui_memory_control',
          'ui_settings_control',
          'ui_bridge_control',
          'ui_get_conversation_thread',
          'ui_route_preview',
          'ui_media_review',
          'ui_text_results',
        ].sort(),
      );

      const openDeckMeta = toolMap.get('open_deck')?._meta as Record<string, unknown>;
      expect((openDeckMeta['com.google.antigravity/ui'] as { entrypoints: unknown[] }).entrypoints).toEqual([
        { type: 'aux_pane', title: 'SuperAgent Deck', hideFloatingComposer: true },
        { type: 'global', title: 'SuperAgent Deck' },
      ]);

      const overviewMeta = toolMap.get('deck_overview')?._meta as Record<string, unknown>;
      expect(overviewMeta['com.google.antigravity/ui']).toBeUndefined();
      expect((overviewMeta.ui as { resourceUri: string }).resourceUri).toBe(APP_RESOURCE_URI);

      for (const appTool of [
        'ui_get_live_state',
        'ui_get_ticket_detail',
        'ui_ticket_control',
        'ui_send_message',
        'ui_memory_control',
        'ui_settings_control',
        'ui_bridge_control',
        'ui_get_conversation_thread',
        'ui_route_preview',
        'ui_media_review',
        'ui_text_results',
      ]) {
        const meta = toolMap.get(appTool)?._meta as { ui?: { visibility?: string[] } };
        expect(meta.ui?.visibility).toEqual(['app']);
      }
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('supports direct_rpc dispatch, shell_fallback + bind, worker reporting, audit, and ui controls', async () => {
    const fx = createTestFixtureEnv();
    const capturedPrompts: string[] = [];
    let rpcSeq = 0;
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:59999',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
      },
      fetchImpl: async (url, init) => {
        if (String(url).includes('GetCascadeModelConfigData')) {
          return new Response(JSON.stringify({ clientModelConfigs: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (typeof init?.body === 'string') {
          const parsed = JSON.parse(init.body) as { prompt?: Array<{ text?: string }> };
          const text = parsed.prompt?.[0]?.text;
          if (text) capturedPrompts.push(text);
        }
        rpcSeq += 1;
        return new Response(JSON.stringify({ conversation: { id: `conv-rpc-${rpcSeq}` } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // open_deck({}) 不再强制覆写 viewHint='aux_pane'，交由前端按宿主能力识别 global/aux_pane
      const openEmpty = await client.callTool({ name: 'open_deck', arguments: {} });
      expect(openEmpty.structuredContent).toMatchObject({ initialFilter: 'overview' });
      const openAll = await client.callTool({ name: 'open_deck', arguments: { filter: 'all' } });
      expect(openAll.structuredContent).toMatchObject({ initialFilter: 'all' });
      expect(openEmpty.isError).not.toBe(true);
      const openSc = openEmpty.structuredContent as {
        viewHint?: string;
        superAgentBrief: { headline: string };
      };
      expect(openSc.viewHint).toBeUndefined();
      expect(openSc.superAgentBrief.headline).toBeTruthy();

      const inspect = await client.callTool({
        name: 'project_inspect',
        arguments: { query: 'RunCalibration' },
      });
      const inspectSc = inspect.structuredContent as { ftsHits: unknown[]; projectCount: number };
      expect(inspectSc.projectCount).toBe(2);
      expect(inspectSc.ftsHits).toHaveLength(1);

      const rpcDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '跑 Gain 单测',
          prompt: '执行 ctest 并上报',
          heartbeatIntervalMin: 3,
        },
      });
      const rpcSc = rpcDispatch.structuredContent as {
        mode: string;
        ticket: { id: string; stage: string; heartbeatIntervalSec: number };
        conversationId: string;
      };
      expect(rpcSc.mode).toBe('direct_rpc');
      expect(rpcSc.conversationId).toBe('conv-rpc-1');
      expect(rpcSc.ticket.stage).toBe('working/active');
      expect(rpcSc.ticket.heartbeatIntervalSec).toBe(180);
      expect(capturedPrompts[0]).toContain('每隔约 3 分钟');
      expect(capturedPrompts[0]).toContain('worker_report');

      // 执行中汇报进度：45% + nextStep，此时 Summary Gate 应拦截不进审核收件箱
      await client.callTool({
        name: 'worker_report',
        arguments: {
          conversationId: 'conv-rpc-1',
          kind: 'progress',
          summary: '正在运行 Calibration 离线回归',
          progressPct: 45,
          nextStep: '收集单测结果并准备汇总包',
        },
      });
      const liveWhileWorking = await client.callTool({
        name: 'ui_get_live_state',
        arguments: {},
      });
      const workingSc = liveWhileWorking.structuredContent as {
        superAgentBrief: { auditBlockedProjects: string[]; auditInboxCount: number };
        projects: Array<{
          project: { id: string };
          progressPct: number | null;
          summaryPacket: { ready: boolean; source: string };
          pipelineSteps: { execute: string; summarize: string };
        }>;
      };
      const workingProj = workingSc.projects.find((p) => p.project.id === 'proj-1')!;
      expect(workingProj.progressPct).toBe(45);
      expect(workingProj.summaryPacket.ready).toBe(false);
      expect(workingProj.pipelineSteps.execute).toBe('active');
      expect(workingSc.superAgentBrief.auditBlockedProjects).toContain('DemoProject');
      expect(workingSc.superAgentBrief.auditInboxCount).toBe(0);

      // Worker 请求拍板 -> SuperAgent 拍板 -> Worker 完工上报 -> 二审抽证 -> UI 控制审批
      await client.callTool({
        name: 'worker_ask_attention',
        arguments: {
          conversationId: 'conv-rpc-1',
          question: '是否使用默认增益步长？',
          options: ['使用默认', '加大步长'],
        },
      });
      const liveAfterAtt = await client.callTool({
        name: 'ui_get_live_state',
        arguments: { viewHint: 'global' },
      });
      const liveSc = liveAfterAtt.structuredContent as {
        kpis: { attention: number };
        attentionQueue: Array<{ id: string }>;
      };
      expect(liveSc.kpis.attention).toBe(1);
      const ticketId = rpcSc.ticket.id;
      const ask = (question: string) => client.callTool({
        name: 'worker_ask_attention',
        arguments: { conversationId: 'conv-rpc-1', ticketId, question, options: ['使用默认', '加大步长'] },
      });
      const lateReport = (kind: string) => client.callTool({
        name: 'worker_report', arguments: { conversationId: 'conv-rpc-1', ticketId, kind, summary: '迟到上报' },
      });
      expect((await ask('是否使用默认增益步长？')).structuredContent)
        .toMatchObject({ attention: { id: liveSc.attentionQueue[0]!.id } });
      expect((await ask('另一个问题？')).isError).toBe(true);
      expect(srv.store.listAttentions({ ticketId, status: 'pending' })).toHaveLength(1);
      expect(srv.store.listActivityEvents({ projectId: 'proj-1' }).filter(e => e.eventType === 'attention')).toHaveLength(1);
      for (const kind of ['progress', 'ready', 'blocked', 'dropped']) expect((await lateReport(kind)).isError).toBe(true);
      expect(srv.store.getTicket(ticketId)?.stage).toBe('person/attention');
      expect(srv.store.listReportsByTicket(ticketId)).toHaveLength(1);

      await client.callTool({
        name: 'attention_resolve',
        arguments: {
          attentionId: liveSc.attentionQueue[0]!.id,
          decision: 'resolve',
          note: '使用默认',
        },
      });

      expect((await client.callTool({ name: 'attention_resolve', arguments: {
        attentionId: liveSc.attentionQueue[0]!.id, decision: 'reject',
      } })).isError).toBe(true);
      expect(srv.store.getTicket(ticketId)?.stage).toBe('working/active');
      const submitReady = () => client.callTool({
        name: 'worker_report',
        arguments: {
          conversationId: 'conv-rpc-1',
          kind: 'ready',
          summary: '离线测试通过',
          progressPct: 100,
          nextStep: '等待独立审核官对拍与人工验收',
          verifiedOffline: ['ctest -R Calibration exit 0'],
          pendingExternal: ['外部硬件真机验收'],
        },
      });
      const readyRes = await submitReady();
      expect((await submitReady()).isError).toBe(true);
      expect((await lateReport('progress')).isError).toBe(true);
      expect(srv.store.getTicket(ticketId)?.stage).toBe('person/review');
      expect(srv.store.listReportsByTicket(ticketId)).toHaveLength(2);
      const readySc = readyRes.structuredContent as {
        audit?: { verdict: string; notes: string };
      };
      expect(readySc.audit?.verdict).toBe('pass_with_pending');
      expect(readySc.audit?.notes).toContain('[自动对拍]');

      const liveAfterReady = await client.callTool({
        name: 'ui_get_live_state',
        arguments: {},
      });
      const readyLiveSc = liveAfterReady.structuredContent as {
        kpis: { auditPending: number; needsMyAction: number };
        superAgentBrief: { auditInboxCount: number };
        projects: Array<{
          project: { id: string };
          summaryPacket: { ready: boolean; source: string };
          latestAudit: { verdict: string; notes: string } | null;
          pipelineSteps: { summarize: string; auditSubmit: string; verified: string };
          attentionAssessment: { highlighted: boolean; reasonCode: string };
        }>;
      };
      const readyProj = readyLiveSc.projects.find((p) => p.project.id === 'proj-1')!;
      expect(readyProj.summaryPacket.ready).toBe(true);
      expect(readyProj.summaryPacket.source).toBe('worker_report');
      expect(readyProj.latestAudit?.verdict).toBe('pass_with_pending');
      expect(readyProj.pipelineSteps.summarize).toBe('done');
      expect(readyProj.pipelineSteps.auditSubmit).toBe('done');
      expect(readyProj.pipelineSteps.verified).toBe('done');
      expect(readyProj.attentionAssessment.highlighted).toBe(true);
      expect(readyLiveSc.kpis.auditPending).toBe(0);
      expect(readyLiveSc.superAgentBrief.auditInboxCount).toBe(0);

      const audit = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: { ticketId: rpcSc.ticket.id },
      });
      const auditSc = audit.structuredContent as {
        evidence: { suggestedVerdict: string; modifiedFiles: string[]; commands: unknown[] };
      };
      expect(auditSc.evidence.suggestedVerdict).toBe('pass_with_pending');
      expect(auditSc.evidence.modifiedFiles).toEqual(['src/Calibrator.cpp']);
      expect(auditSc.evidence.commands).toHaveLength(1);

      const detail = await client.callTool({
        name: 'ui_get_ticket_detail',
        arguments: { ticketId: rpcSc.ticket.id },
      });
      const detailSc = detail.structuredContent as {
        reports: unknown[];
        audits: unknown[];
        summaryPacket: { ready: boolean; source: string } | null;
      };
      expect(detailSc.reports).toHaveLength(2);
      expect(detailSc.audits).toHaveLength(2);
      expect(detailSc.summaryPacket?.ready).toBe(true);
      expect(detailSc.summaryPacket?.source).toBe('worker_report');

      const overview = await client.callTool({ name: 'deck_overview', arguments: {} });
      expect((overview.structuredContent as { viewHint: string }).viewHint).toBe('inline');

      await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'reaudit', ticketId: rpcSc.ticket.id, note: 'UI触发对拍' },
      });
      const auditEvents = srv.store
        .listActivityEvents({ projectId: 'proj-1' })
        .filter((ev) => ev.eventType === 'audit');
      expect(auditEvents.some((ev) => ev.payload.notes === 'UI触发对拍')).toBe(true);

      {
        const sdb = new DatabaseSync(fx.summariesDbPath);
        sdb.prepare("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0 WHERE conversation_id='conv-rpc-1'").run();
        sdb.close();
      }
      await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: rpcSc.ticket.id },
      });
      expect(srv.store.getTicket(rpcSc.ticket.id)?.stage).toBe('completed');
      expect((await lateReport('progress')).isError).toBe(true);
      expect((await ask('重新打开？')).isError).toBe(true);
      expect(srv.store.getTicket(ticketId)?.stage).toBe('completed');

      // role='superagent' 统筹派单：注入 /superagent 编排契约与 superagent-orchestrate 标签
      const saDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'outside-of-project',
          title: '跨项目巡检编排',
          prompt: '巡检失败用例并安排复核',
          role: 'superagent',
        },
      });
      const saSc = saDispatch.structuredContent as {
        mode: string;
        requestBody: { tags: string[]; prompt: Array<{ text: string }> };
      };
      expect(saSc.mode).toBe('direct_rpc');
      expect(saSc.requestBody.tags).toContain('superagent-orchestrate');
      expect(saSc.requestBody.prompt[0]?.text).toContain('SuperAgent 总控身份');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('falls back to shell_fallback when LS env is absent and supports bindTicketId', async () => {
    const fx = createTestFixtureEnv();
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: 'Shell 降级工单',
          prompt: '验证降级回填',
        },
      });
      const sc = res.structuredContent as {
        mode: string;
        ticket: { id: string; stage: string };
        pwshSnippet: string;
      };
      expect(sc.mode).toBe('shell_fallback');
      expect(sc.ticket.stage).toBe('working/queued');
      expect(sc.pwshSnippet).toContain('CreateConversation');

      const bound = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          bindTicketId: sc.ticket.id,
          conversationId: 'conv-shell-bound-1',
        },
      });
      const boundSc = bound.structuredContent as {
        mode: string;
        ticket: { stage: string };
        conversationId: string;
      };
      expect(boundSc.mode).toBe('bound');
      expect(boundSc.ticket.stage).toBe('working/active');
      expect(boundSc.conversationId).toBe('conv-shell-bound-1');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('auto-discovers LS from daemonDir when env is absent and delivers tasks to targetConversationId & bound conversations', async () => {
    const fx = createTestFixtureEnv();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb
      .prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = 0 WHERE conversation_id = ?')
      .run('CASCADE_RUN_STATUS_IDLE', 'conv-rpc-1');
    sumDb.close();
    fs.writeFileSync(
      path.join(fx.daemonDir, 'hub_55555.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 55555,
        csrfToken: 'daemon-token',
        lsVersion: '2.40.0',
      }),
    );

    const cascadeRequests: Array<{ url: string; csrf: string; body: Record<string, unknown> }> = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
      fetchImpl: async (url, init) => {
        const u = String(url);
        const csrf = String((init?.headers as Record<string, string> | undefined)?.['x-antigravity-csrf-token'] ?? '');
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
        }
        if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
          return new Response(JSON.stringify({ conversation: { id: 'conv-auto-1' } }), { status: 200 });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          cascadeRequests.push({ url: u, csrf, body });
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) 无 env 时通过 daemon/hub_*.json 自动检测到活跃 LS
      const live = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const liveSc = live.structuredContent as {
        runtimeEnv: { hasLsAddress: boolean; hasCsrfToken: boolean };
      };
      expect(liveSc.runtimeEnv).toEqual({ hasLsAddress: true, hasCsrfToken: true });

      // 2) 新建会话自动走 daemon_hub 完成 CreateConversation
      const autoDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '自动发现派单',
          accessMode: 'read',
          prompt: '执行巡检',
        },
      });
      const autoSc = autoDispatch.structuredContent as {
        mode: string;
        lsSource: string;
        conversationId: string;
        deliveredToConversation: boolean;
      };
      expect(autoSc.mode).toBe('direct_rpc');
      expect(autoSc.lsSource).toBe('daemon_hub');
      expect(autoSc.conversationId).toBe('conv-auto-1');
      expect(autoSc.deliveredToConversation).toBe(true);

      // 3) targetConversationId 直接通过 SendUserCascadeMessage 注入既有会话
      const targetDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '直投已有会话',
          prompt: '继续检查错误并汇报',
          targetConversationId: 'conv-rpc-1',
        },
      });
      const targetSc = targetDispatch.structuredContent as {
        mode: string;
        conversationId: string;
        deliveredToConversation: boolean;
        ticket: { id: string; stage: string };
      };
      expect(targetSc.mode).toBe('direct_rpc');
      expect(targetSc.conversationId).toBe('conv-rpc-1');
      expect(targetSc.deliveredToConversation).toBe(true);
      expect(targetSc.ticket.stage).toBe('working/active');
      expect(cascadeRequests[0]?.csrf).toBe('daemon-token');
      expect(cascadeRequests[0]?.body.cascadeId).toBe('conv-rpc-1');
      expect(cascadeRequests[0]?.body.blocking).toBe(false);

      {
        const sdb = new DatabaseSync(fx.summariesDbPath);
        sdb.prepare("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0 WHERE conversation_id='conv-rpc-1'").run();
        sdb.close();
      }
      await client.callTool({name:'ui_ticket_control', arguments:{ticketId:targetSc.ticket.id, action:'approve'}});
      // 4) bindTicketId + deliverPrompt=true 自动修正 outside-of-project 归属、复用 assignment 并推送消息
      const queuedTicket = srv.store.createTicket({
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        title: '待绑定跨项目任务',
        goal: '绑定到 conv-rpc-1 后立即下发正文',
        stage: 'working/queued',
      });
      const rebound = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          bindTicketId: queuedTicket.id,
          conversationId: 'conv-rpc-1',
          deliverPrompt: true,
        },
      });
      const reboundSc = rebound.structuredContent as {
        mode: string;
        deliveredToConversation: boolean;
        ticket: { id: string; projectId: string; projectName: string; stage: string };
      };
      expect(reboundSc.mode).toBe('bound');
      expect(reboundSc.deliveredToConversation).toBe(true);
      expect(reboundSc.ticket.projectId).toBe('proj-1');
      expect(reboundSc.ticket.projectName).toBe('DemoProject');
      expect(reboundSc.ticket.stage).toBe('working/active');
      expect(cascadeRequests).toHaveLength(2);
      expect(cascadeRequests[1]?.body.cascadeId).toBe('conv-rpc-1');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('supports free-form SuperAgent chat without creating forced tickets via ui_send_message', async () => {
    const fx = createTestFixtureEnv();
    fs.writeFileSync(
      path.join(fx.daemonDir, 'hub_55556.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 55556,
        csrfToken: 'chat-token',
        lsVersion: '2.40.0',
      }),
    );

    const createBodies: Array<Record<string, unknown>> = [];
    const cascadeBodies: Array<Record<string, unknown>> = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
        }
        if (u.endsWith('/GetConversation')) {
          return Response.json({conversation:{state:{runState:'RUN_STATE_IDLE'}}});
        }
        if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
          createBodies.push(body);
          return new Response(JSON.stringify({ conversation: { id: 'conv-chat-1' } }), { status: 200 });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          cascadeBodies.push(body);
          if (body.cascadeId === 'lost-response') throw new Error('response lost');
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const ticketsBefore = srv.store.listTickets().length;

      // 1) 首轮自由对话：不传 conversationId -> 新建对话，注入温和意图判断提示，且不强行建工单
      const firstChat = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          message: '我刚把硬件板卡重新接线了一遍，等会再上电测',
          projectId: 'proj-1',
        },
      });
      const firstSc = firstChat.structuredContent as {
        mode: string;
        conversationId: string;
        delivered: boolean;
      };
      expect(firstSc.mode).toBe('created_conversation');
      expect(firstSc.conversationId).toBe('conv-chat-1');
      expect(firstSc.delivered).toBe(true);
      expect(srv.store.listTickets()).toHaveLength(ticketsBefore);
      expect(createBodies[0]?.tags).toEqual(['superagent-deck', 'superagent-chat']);
      const firstPrompt = ((createBodies[0]?.prompt as Array<{ text: string }>)?.[0]?.text ?? '');
      expect(firstPrompt).toContain('SuperAgent 自由沟通模式 · 请自主判断用户意图');
      expect(firstPrompt).toContain('DemoProject (projectId=proj-1)');

      // 2) 后续轮次：传入已有主控 conversationId -> 注入紧凑实时态势与记忆快照（仍不重复首轮框定提示，且不覆盖会话自选模型）
      const secondChat = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          message: '顺便问下目前整体进展怎样',
          conversationId: 'conv-chat-1',
        },
      });
      const secondSc = secondChat.structuredContent as {
        mode: string;
        conversationId: string;
        delivered: boolean;
      };
      expect(secondSc.mode).toBe('sent_existing');
      expect(secondSc.delivered).toBe(true);
      expect(srv.store.listTickets()).toHaveLength(ticketsBefore);
      const followUpText = ((cascadeBodies[0]?.items as Array<{ text: string }>)?.[0]?.text ?? '');
      expect(followUpText).toContain('[SuperAgent 实时态势与记忆快照');
      expect(followUpText).toContain('顺便问下目前整体进展怎样');
      expect(followUpText).not.toContain('自由沟通模式');
      expect(cascadeBodies[0]?.model).toBeUndefined();
      await client.callTool({name:'ui_send_message', arguments:{conversationId:'lost-response',message:'test'}});
      expect(cascadeBodies.filter(b=>b.cascadeId==='lost-response')).toHaveLength(1);
      cascadeBodies.pop();
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('runs cold-start memory/session sync, supports memory_save/recall/sync/ui_memory_control, and injects memory context into chats', async () => {
    const fx = createTestFixtureEnv();
    fs.writeFileSync(
      path.join(fx.codexMemoriesV2Dir, '2026-12-13T01-00-00-demo1-hall_gain.md'),
      [
        'thread_id: th-demo-99',
        'updated_at: 2026-12-13T01:00:00Z',
        'cwd: D:\\Projects\\DemoGroup\\DemoProject',
        'git_branch: main',
        '',
        '已完成 Gain 离线测试矩阵，待真机上电复核。',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(fx.daemonDir, 'hub_55557.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 55557,
        csrfToken: 'mem-token',
        lsVersion: '2.40.0',
      }),
    );

    const createBodies: Array<Record<string, unknown>> = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
        }
        if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
          createBodies.push(body);
          return new Response(JSON.stringify({ conversation: { id: 'conv-mem-chat-1' } }), { status: 200 });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) 首次打开未授权前：memoryConsent === 'pending'，不擅自扫描本地项目与 Codex 记忆库
      const beforeConsent = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const beforeSc = beforeConsent.structuredContent as {
        settings?: { memoryConsent: string; models: { superagent: string; worker: string; auditor: string } };
        memoryStats?: {
          totalActiveMemories: number;
          indexedSessionsCount: number;
          codexRolloutsCount: number;
        };
      };
      expect(beforeSc.settings?.memoryConsent).toBe('pending');
      expect(beforeSc.memoryStats?.indexedSessionsCount).toBe(0);
      expect(beforeSc.memoryStats?.codexRolloutsCount).toBe(0);

      // 2) 用户点击同意并指定自定义存储目录（如非 C 盘目录）+ 设定三角色模型 -> 自动迁库、热重开并开始扫描建库
      const customStorageDir = path.join(fx.root, 'CustomMemoryDrive', 'SuperAgentMem');
      const grantRes = await client.callTool({
        name: 'ui_settings_control',
        arguments: {
          action: 'grant_memory_consent',
          memoryStorageDir: customStorageDir,
          models: {
            superagent: 'MODEL_PLACEHOLDER_M532',
            worker: 'flash_lite',
            auditor: 'MODEL_PLACEHOLDER_M402',
          },
          includeCodex: true,
        },
      });
      const grantSc = grantRes.structuredContent as {
        settings: { memoryConsent: string; activeDbPath: string; models: { worker: string; auditor: string } };
        migratedDb: boolean;
        stats: { totalActiveMemories: number; indexedSessionsCount: number; codexRolloutsCount: number };
      };
      expect(grantSc.settings.memoryConsent).toBe('granted');
      expect(grantSc.migratedDb).toBe(true);
      expect(grantSc.settings.activeDbPath).toBe(path.join(customStorageDir, 'superagent.db'));
      expect(fs.existsSync(grantSc.settings.activeDbPath)).toBe(true);
      expect(grantSc.stats.indexedSessionsCount).toBe(1);
      expect(grantSc.stats.codexRolloutsCount).toBe(1);
      expect(grantSc.stats.totalActiveMemories >= 2).toBe(true);

      // 3) memory_save 保存约束并以 factKey 自动取代
      await client.callTool({
        name: 'memory_save',
        arguments: {
          projectId: 'proj-1',
          kind: 'constraint',
          factKey: 'hw:flash',
          content: '板卡暂缺夹具，本周禁止上电烧录',
          verificationTier: 'user_stated',
        },
      });
      await client.callTool({
        name: 'memory_save',
        arguments: {
          projectId: 'proj-1',
          kind: 'constraint',
          factKey: 'hw:flash',
          content: '夹具已到位，可执行 Hall 闭环测试',
          verificationTier: 'user_stated',
        },
      });

      const recallRes = await client.callTool({
        name: 'memory_recall',
        arguments: { query: '夹具闭环', projectId: 'proj-1' },
      });
      const recallSc = recallRes.structuredContent as {
        memories: Array<{ id: string; content: string }>;
        sessions: Array<{ conversationId: string }>;
        contextBlock: string;
      };
      expect(recallSc.memories.some((m) => m.content.includes('夹具已到位'))).toBe(true);
      expect(recallSc.sessions.some((s) => s.conversationId === 'conv-rpc-1')).toBe(true);
      expect(recallSc.contextBlock).toContain('DemoProject');

      // 4) 自由对话使用配置好的 SuperAgent 模型并注入记忆上下文；role='auditor' 走独立审核模型
      await client.callTool({
        name: 'ui_send_message',
        arguments: { message: '帮我看下 DemoProject 下一步怎么测' },
      });
      expect(createBodies[0]?.model).toBe('MODEL_PLACEHOLDER_M532');
      const firstPrompt = ((createBodies[0]?.prompt as Array<{ text: string }>)?.[0]?.text ?? '');
      expect(firstPrompt).toContain('SuperAgent 长期记忆上下文');
      expect(firstPrompt).toContain('DemoProject');

      await client.callTool({
        name: 'ui_send_message',
        arguments: {
          role: 'auditor',
          projectId: 'proj-1',
          message: '请深度核对 DemoProject 证据',
        },
      });
      expect(createBodies[1]?.model).toBe('MODEL_PLACEHOLDER_M402');
      expect(createBodies[1]?.tags).toEqual(['superagent-deck', 'superagent-audit']);
      expect(createBodies[1]?.projectId).toBeUndefined();

      const dispatched = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '验证默认 Worker 模型继承',
          prompt: '运行离线测试',
        },
      });
      expect((dispatched.structuredContent as { requestBody?: { model?: string } }).requestBody?.model).toBe(
        'flash_lite',
      );

      // 5) ui_memory_control 支持前端保存、作废与同步，且 ui_get_ticket_detail 返回项目记忆与会话索引
      const uiSaveRes = await client.callTool({
        name: 'ui_memory_control',
        arguments: {
          action: 'save',
          projectId: 'proj-1',
          kind: 'user_note',
          content: '前端补充：保持 Release 产物留档',
        },
      });
      const savedId = (uiSaveRes.structuredContent as { memory: { id: string } }).memory.id;

      const detailRes = await client.callTool({
        name: 'ui_get_ticket_detail',
        arguments: { projectId: 'proj-1' },
      });
      const detailSc = detailRes.structuredContent as {
        memories: Array<{ id: string }>;
        catalogSessions: Array<{ conversationId: string }>;
      };
      expect(detailSc.memories.some((m) => m.id === savedId)).toBe(true);
      expect(detailSc.catalogSessions.some((s) => s.conversationId === 'conv-rpc-1')).toBe(true);

      await client.callTool({
        name: 'ui_memory_control',
        arguments: { action: 'archive', memoryId: savedId },
      });
      const detailAfter = await client.callTool({
        name: 'ui_get_ticket_detail',
        arguments: { projectId: 'proj-1' },
      });
      const detailAfterSc = detailAfter.structuredContent as {
        memories: Array<{ id: string }>;
      };
      expect(detailAfterSc.memories.some((m) => m.id === savedId)).toBe(false);

      const syncRes = await client.callTool({
        name: 'memory_sync',
        arguments: { includeCodex: true },
      });
      const syncSc = syncRes.structuredContent as {
        report: { codexRolloutsSaved: number; briefsUpdated: number };
      };
      expect(syncSc.report.codexRolloutsSaved).toBe(1);
      expect(syncSc.report.briefsUpdated).toBe(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('auto-audits Stop Hook ready tickets once in buildLiveState and highlights post-edit contradictions', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-stop-audit-1';
    const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-13T04:10:00Z',
        content: '<USER_REQUEST>\nFix Gain and test\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T04:10:05Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"ctest"', toolSummary: '"Run ctest"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T04:10:10Z',
        content: 'Command exited with code 0.\n100% tests passed',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T04:10:15Z',
        tool_calls: [{ name: 'edit_file', args: { Path: '"src/Gain.cpp"' } }],
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-13T04:10:16Z',
        content: 'Edited src/Gain.cpp',
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-13T04:10:20Z',
        content: '全部测试已通过！',
      },
    ];
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const d = await client.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: 'Stop Hook 自动对拍测试', prompt: '修改并测试' },
      });
      const ticketId = (d.structuredContent as { ticket: { id: string } }).ticket.id;
      await client.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: ticketId, conversationId: convId },
      });

      // Stop Hook 保持极轻量：仅写 ready 兜底汇报并推进到 person/review，不在 Hook 内跑全量对拍
      handleHookEvent(
        {
          hookEventName: 'Stop',
          conversationId: convId,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
        },
        srv.paths,
      );
      expect(srv.store.getTicket(ticketId)?.stage).toBe('person/review');
      expect(srv.store.listAuditsByTicket(ticketId)).toHaveLength(0);

      // 首次拉取 live-state 时触发方案 A 自动对拍（检出改后未重跑 -> contradiction + critical 高亮）
      const live1 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const live1Sc = live1.structuredContent as {
        projects: Array<{
          project: { id: string };
          latestAudit: { verdict: string; notes: string } | null;
          attentionAssessment: { urgency: string; reasonCode: string };
        }>;
        recentEvents: Array<{ eventType: string; payload: { verdict?: string; auto?: boolean } }>;
      };
      const proj = live1Sc.projects.find((p) => p.project.id === 'proj-1')!;
      expect(proj.latestAudit?.verdict).toBe('contradiction');
      expect(proj.latestAudit?.notes).toContain('[自动对拍·Stop兜底]');
      expect(proj.attentionAssessment.urgency).toBe('critical');
      expect(proj.attentionAssessment.reasonCode).toBe('audit_contradiction');
      expect(
        live1Sc.recentEvents.some(
          (ev) => ev.eventType === 'audit' && ev.payload.verdict === 'contradiction' && ev.payload.auto === true,
        ),
      ).toBe(true);
      expect(srv.store.listAuditsByTicket(ticketId)).toHaveLength(1);

      // 二次轮询严格幂等：不重复插入审计记录
      await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      expect(srv.store.listAuditsByTicket(ticketId)).toHaveLength(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('auto-audits unmanaged finished conversations as info_only, builds turnDigest, and clears on ack', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-phase2-plan-1';

    // 将 summariesDb 中的会话切换为一个刚刚结束的普通规划对话（非建单模式）
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    const nowIso = new Date().toISOString();
    sumDb.prepare('DELETE FROM conversation_summaries').run();
    sumDb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      '制定 Phase 2 实施计划',
      '制定 Phase 2 实施计划',
      18,
      nowIso,
      '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
      'CASCADE_RUN_STATUS_IDLE',
      'proj-1',
      '',
      0,
      0,
      nowIso,
    );
    sumDb.close();

    const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    const steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '<USER_REQUEST>\n制定 Phase 2 实施计划\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        content: [
          '已完成 Phase 1 文档与源码核对，并给出 Phase 2 三步演进路线。',
          '- 请确认：接下来先推进 Sidecar 自动唤醒还是方案 B 深度二审？',
        ].join('\n'),
      },
    ];
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const live1 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const live1Sc = live1.structuredContent as {
        projects: Array<{
          project: { id: string };
          status: string;
          latestAudit: { verdict: string; notes: string } | null;
          turnDigest?: { whatGenerated: string; actionNeeded: string; needsUserAction: boolean; acknowledged: boolean } | null;
          attentionAssessment: { highlighted: boolean; reasonLabel: string };
        }>;
      };
      const proj = live1Sc.projects.find((p) => p.project.id === 'proj-1')!;
      expect(proj.status).toBe('review');
      expect(proj.latestAudit?.verdict).toBe('info_only');
      expect(proj.latestAudit?.notes).toContain('[自动对拍·普通会话]');
      expect(proj.turnDigest?.whatGenerated).toContain('Phase 2 三步演进路线');
      expect(proj.turnDigest?.actionNeeded).toContain('Sidecar');
      expect(proj.turnDigest?.needsUserAction).toBe(true);
      expect(proj.turnDigest?.acknowledged).toBe(false);
      expect(proj.attentionAssessment.highlighted).toBe(true);
      expect(proj.attentionAssessment.reasonLabel).toBe('待你确认');

      // 用户点击「已阅确认」(ack) 后，卡片回到 idle 且 digest 标为已确认
      await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'ack', conversationId: convId },
      });
      const live2 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const live2Sc = live2.structuredContent as {
        projects: Array<{
          project: { id: string };
          status: string;
          turnDigest?: { acknowledged: boolean } | null;
        }>;
      };
      const proj2 = live2Sc.projects.find((p) => p.project.id === 'proj-1')!;
      expect(proj2.status).toBe('idle');
      expect(proj2.turnDigest?.acknowledged).toBe(true);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('persists image & file attachments and delivers media/items natively on existing and new conversations', async () => {
    const fx = createTestFixtureEnv();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb
      .prepare('UPDATE conversation_summaries SET status = ?, not_fully_idle = 0 WHERE conversation_id = ?')
      .run('CASCADE_RUN_STATUS_IDLE', 'conv-rpc-1');
    sumDb.close();
    fs.writeFileSync(path.join(fx.daemonDir, 'hub_att.json'), '{}');

    const rpcCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      rpcCalls.push({ url, body });
      if (url.includes('GetCascadeModelConfigData')) {
        return new Response(JSON.stringify({ clientModelConfigs: [] }), { status: 200 });
      }
      if (url.includes('CreateConversation')) {
        return new Response(
          JSON.stringify({ conversation: { id: `conv-att-${rpcCalls.length}` } }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43210',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-att',
      },
      fetchImpl: fetchMock,
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    const pngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    const txtB64 = Buffer.from('attachment sample text').toString('base64');

    try {
      // 1) 发往已有会话：通过 SendUserCascadeMessage 原生投递图片 media 与文件 item
      const sendExisting = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: 'conv-rpc-1',
          projectId: 'proj-1',
          message: '请看这张截图与日志附件',
          attachments: [
            { name: 'bug.png', mimeType: 'image/png', dataBase64: pngB64 },
            { name: 'log.txt', mimeType: 'text/plain', dataBase64: txtB64 },
          ],
        },
      });
      const existingSc = sendExisting.structuredContent as {
        mode: string;
        delivered: boolean;
        attachmentCount?: number;
        attachmentPaths?: string[];
      };
      expect(existingSc.mode).toBe('sent_existing');
      expect(existingSc.delivered).toBe(true);
      expect(existingSc.attachmentCount).toBe(2);
      expect(existingSc.attachmentPaths).toHaveLength(2);
      for (const p of existingSc.attachmentPaths ?? []) {
        expect(fs.existsSync(p)).toBe(true);
        expect(p).toContain(`${path.sep}attachments${path.sep}`);
      }
      expect(JSON.stringify(sendExisting)).not.toContain(pngB64);

      const sendCall1 = rpcCalls.find((c) => c.url.includes('SendUserCascadeMessage'))!;
      expect(sendCall1.body.cascadeId).toBe('conv-rpc-1');
      const items1 = sendCall1.body.items as Array<Record<string, unknown>>;
      expect(String(items1[0]?.text)).toContain('[附带图片/附件]');
      expect(items1[1]).toEqual({
        item: { file: { absoluteUri: expect.stringMatching(/^file:\/\/\/.*log\.txt$/) } },
      });
      const media1 = sendCall1.body.media as Array<Record<string, unknown>>;
      expect(media1).toEqual([
        expect.objectContaining({
          mimeType: 'image/png',
          inlineData: pngB64,
          uri: expect.stringMatching(/^file:\/\/\/.*bug\.png$/),
        }),
      ]);

      // 2) 新建对话 + 附件：先 CreateConversation（省略 prompt）再 SendUserCascadeMessage 携带 media
      rpcCalls.length = 0;
      const sendNew = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          projectId: 'proj-1',
          message: '分析附件图片',
          attachments: [{ name: 'shot.png', mimeType: 'image/png', dataBase64: pngB64 }],
        },
      });
      const newSc = sendNew.structuredContent as {
        mode: string;
        conversationId: string;
        delivered: boolean;
        attachmentCount?: number;
      };
      expect(newSc.mode).toBe('created_conversation');
      expect(newSc.delivered).toBe(true);
      expect(newSc.attachmentCount).toBe(1);
      const createChatCall = rpcCalls.find((c) => c.url.includes('CreateConversation'))!;
      expect(createChatCall.body.prompt).toBeUndefined();
      const followSendChat = rpcCalls.find((c) => c.url.includes('SendUserCascadeMessage'))!;
      expect(followSendChat.body.cascadeId).toBe(newSc.conversationId);
      expect((followSendChat.body.media as Array<{ inlineData: string }>)[0]?.inlineData).toBe(pngB64);

      // 3) 建工单派活 + 附件：同样走 CreateConversation（无 prompt）+ SendUserCascadeMessage
      rpcCalls.length = 0;
      const dispatched = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '带截图派单测试',
          prompt: '请排查截图异常',
          attachments: [{ name: 'panel.png', mimeType: 'image/png', dataBase64: pngB64 }],
        },
      });
      const dispatchSc = dispatched.structuredContent as {
        mode: string;
        conversationId: string;
        deliveredToConversation: boolean;
        attachmentCount?: number;
      };
      expect(dispatchSc.mode).toBe('direct_rpc');
      expect(dispatchSc.deliveredToConversation).toBe(true);
      expect(dispatchSc.attachmentCount).toBe(1);
      const createTicketCall = rpcCalls.find((c) => c.url.includes('CreateConversation'))!;
      expect(createTicketCall.body.prompt).toBeUndefined();
      const followSendTicket = rpcCalls.find((c) => c.url.includes('SendUserCascadeMessage'))!;
      expect(followSendTicket.body.cascadeId).toBe(dispatchSc.conversationId);
      expect((followSendTicket.body.media as Array<{ inlineData: string }>)[0]?.inlineData).toBe(
        pngB64,
      );
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('clears stale turnDigest and audit when user resumes an unmanaged conversation outside Deck, then evaluates only the latest turn', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-direct-resume-1';
    const nowMs = Date.now();
    const t1UserIso = new Date(nowMs - 120_000).toISOString();
    const t1DoneIso = new Date(nowMs - 60_000).toISOString();

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb.prepare('DELETE FROM conversation_summaries').run();
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        convId,
        '项目日常跟进会话',
        '项目日常跟进会话',
        6,
        t1DoneIso,
        '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
        'CASCADE_RUN_STATUS_IDLE',
        'proj-1',
        '',
        0,
        0,
        t1UserIso,
      );
    sumDb.close();

    const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    const turn1Steps = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: t1UserIso,
        content: '<USER_REQUEST>\n跑一下第一轮测试\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t1UserIso,
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: t1DoneIso,
        content: 'Command exited with code 0.',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: t1DoneIso,
        content: '第一轮构建与测试已完成，整体运行正常。',
      },
    ];
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      turn1Steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
      'utf8',
    );

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 项目留有已完成工单，当前普通会话不能借用历史工单或它的会话。
      const historical = srv.store.createTicket({
        projectId: 'proj-1', projectName: 'DemoProject', title: '历史任务', goal: '历史任务', stage: 'completed',
      });
      srv.store.createAssignment({ projectId: 'proj-1', ticketId: historical.id, conversationId: 'conv-old', status: 'ended' });
      // 1) 第 1 轮完成时产出 turnDigest 与 pass_offline 审计
      const live1 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const proj1 = (
        live1.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: { verdict: string } | null;
            turnDigest?: { whatGenerated: string; needsUserAction: boolean } | null;
            attentionAssessment: { highlighted: boolean; reasonLabel: string };
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1')!;
      expect(proj1.latestAudit?.verdict).toBe('pass_offline');
      expect(proj1.turnDigest?.whatGenerated).toContain('第一轮构建与测试已完成');
      expect(proj1.turnDigest?.needsUserAction).toBe(false);
      expect(proj1).toMatchObject({
        activeTicket: null, tickets: [{ id: historical.id }], ticketConversations: [],
        turnDigest: { conversationId: convId }, latestAudit: { ticketId: null, conversationId: convId },
      });
      const detail = await client.callTool({ name: 'ui_get_ticket_detail', arguments: { projectId: 'proj-1' } });
      expect(detail.structuredContent).toMatchObject({ ticket: null, selectedConversationId: convId });
      const audit = await client.callTool({ name: 'ui_ticket_control', arguments: { action: 'reaudit', conversationId: convId } });
      expect(audit.structuredContent).toMatchObject({ audit: { ticketId: null, conversationId: convId } });
      expect(srv.store.listAuditsByTicket(historical.id)).toHaveLength(0);
      const history = await client.callTool({ name: 'ui_get_ticket_detail', arguments: { ticketId: historical.id } });
      expect(history.structuredContent).toMatchObject({ ticket: { id: historical.id }, selectedConversationId: 'conv-old' });

      // 2) 用户直接去原会话续派第 2 轮（不经 Deck，且未点 ack）：会话进入运行中，旧 digest 与旧审计立即消失
      await new Promise((r) => setTimeout(r, 20));
      const t2UserIso = new Date().toISOString();
      const sumDb2 = new DatabaseSync(fx.summariesDbPath);
      sumDb2
        .prepare(
          'UPDATE conversation_summaries SET status = ?, not_fully_idle = 1, last_user_input_time = ?, last_modified_time = ?, step_count = 8 WHERE conversation_id = ?',
        )
        .run('CASCADE_RUN_STATUS_RUNNING', t2UserIso, t2UserIso, convId);
      sumDb2.close();

      const liveRunning = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const projRunning = (
        liveRunning.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: unknown;
            turnDigest?: unknown;
            attentionAssessment: { highlighted: boolean; reasonLabel: string };
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1')!;
      expect(projRunning.status).toBe('working');
      expect(projRunning.turnDigest ?? null).toBeNull();
      expect(projRunning.latestAudit).toBeNull();
      expect(projRunning.attentionAssessment.highlighted).toBe(false);

      // 3) 第 2 轮结束时仅抽取第 2 轮产物，且正文中叙述“待你确认”字样不会误报需要用户确认
      await new Promise((r) => setTimeout(r, 20));
      const t2DoneIso = new Date().toISOString();
      const turn2Steps = [
        ...turn1Steps,
        {
          step_index: 4,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: t2UserIso,
          content: '<USER_REQUEST>\n说明第 2 轮改造结论\n</USER_REQUEST>',
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: t2DoneIso,
          content: [
            '第二轮已完成说明：修复并发活跃会话时生成 turnDigest 高亮到 待你确认 的判断条件。',
            '所有改动已收口，无额外问题。',
          ].join('\n'),
        },
      ];
      fs.writeFileSync(
        path.join(txDir, 'transcript.jsonl'),
        turn2Steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
        'utf8',
      );

      const sumDb3 = new DatabaseSync(fx.summariesDbPath);
      sumDb3
        .prepare(
          'UPDATE conversation_summaries SET status = ?, not_fully_idle = 0, last_modified_time = ?, step_count = 10 WHERE conversation_id = ?',
        )
        .run('CASCADE_RUN_STATUS_IDLE', t2DoneIso, convId);
      sumDb3.close();

      const liveDone = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const projDone = (
        liveDone.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: { verdict: string } | null;
            turnDigest?: {
              whatGenerated: string;
              actionNeeded: string;
              needsUserAction: boolean;
              recoveredErrorCount?: number;
            } | null;
            attentionAssessment: {
              highlighted: boolean;
              reasonLabel: string;
              auditStage?: string;
              triageSummary?: string;
            };
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1')!;
      expect(projDone.status).toBe('review');
      expect(projDone.latestAudit?.verdict).toBe('info_only');
      expect(projDone.turnDigest?.whatGenerated).toContain('第二轮已完成说明');
      expect(projDone.turnDigest?.whatGenerated).not.toContain('第一轮构建');
      expect(projDone.turnDigest?.needsUserAction).toBe(false);
      expect(projDone.turnDigest?.actionNeeded).toBe('');
      expect(projDone.attentionAssessment.highlighted).toBe(false);
      expect(projDone.attentionAssessment.reasonLabel).toBe('已完成 · 已初筛');
      expect(projDone.attentionAssessment.auditStage).toBe('auto_audited');
      expect(projDone.attentionAssessment.triageSummary).toMatch(/已初筛|已过滤/);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('lists superAgentThreads with dispatch links and serves ui_get_conversation_thread', async () => {
    const fx = createTestFixtureEnv();
    const saConvId = 'conv-sa-thread-1';
    const workerConvId = 'conv-worker-9999';
    const tsIso = new Date().toISOString();

    const saTxDir = path.join(fx.brainDir, saConvId, '.system_generated', 'logs');
    fs.mkdirSync(saTxDir, { recursive: true });
    fs.writeFileSync(
      path.join(saTxDir, 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: tsIso,
          content: '<USER_REQUEST>\n[SuperAgent 自由沟通模式 · 请自主判断用户意图]\n\n---\n排查 DemoProject 构建失败\n</USER_REQUEST>',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tsIso,
          content: '已派发工单给 DemoProject 排查构建问题。',
          tool_calls: [
            {
              name: 'mcp_superagent-deck_core_ticket_dispatch',
              args: { projectId: '"proj-1"', title: '"排查构建失败"' },
            },
          ],
        },
        {
          step_index: 2,
          source: 'SYSTEM',
          type: 'GENERIC',
          status: 'DONE',
          created_at: tsIso,
          content: JSON.stringify({
            ticketId: 'tkt_bld_1',
            projectId: 'proj-1',
            projectName: 'DemoProject',
            title: '排查构建失败',
            conversationId: workerConvId,
          }),
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
      )
      .run(
        saConvId,
        'SuperAgent 构建协调',
        '已派发工单',
        4,
        tsIso,
        '[]',
        'CASCADE_RUN_STATUS_IDLE',
        'antigravity',
        'outside-of-project',
        'SuperAgent',
        tsIso,
      );
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
      )
      .run(
        workerConvId,
        '底层 Worker 执行日志',
        '正在修改代码',
        12,
        tsIso,
        '[]',
        'CASCADE_RUN_STATUS_IDLE',
        'antigravity',
        'proj-1',
        'Worker',
        tsIso,
      );
    sumDb.close();

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });
    srv.store.insertActivityEvent(saConvId, null, 'chat', {
      mode: 'created_conversation',
      role: 'superagent',
      isSuperAgentMain: true,
      title: 'SuperAgent 构建协调',
      delivered: true,
    });
    // 模拟在项目卡片上直接给 Worker 会话发原地回复，不应混入左侧 SuperAgent 频道列表
    srv.store.insertActivityEvent(workerConvId, 'proj-1', 'chat', {
      mode: 'sent_existing',
      role: 'existing',
      delivered: true,
      preview: '帮我再跑一遍单测',
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const liveRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const threads = (
        liveRes.structuredContent as {
          superAgentThreads?: Array<{
            conversationId: string;
            role: string;
            turnCount: number;
            linkedProjectIds: string[];
            dispatchedCount: number;
          }>;
        }
      ).superAgentThreads ?? [];
      const saThread = threads.find((t) => t.conversationId === saConvId);
      expect(saThread).toBeDefined();
      expect(saThread?.role).toBe('superagent');
      expect(saThread?.turnCount).toBe(1);
      expect(saThread?.linkedProjectIds).toContain('proj-1');
      expect(saThread?.dispatchedCount).toBe(1);
      expect(threads.some((t) => t.conversationId === workerConvId)).toBe(false);
      const outsideProj = (
        liveRes.structuredContent as {
          projects: Array<{ project: { id: string } }>;
        }
      ).projects.find((p) => p.project.id === 'outside-of-project');
      expect(outsideProj).toBeUndefined();

      const threadRes = await client.callTool({
        name: 'ui_get_conversation_thread',
        arguments: { conversationId: saConvId },
      });
      const payload = threadRes.structuredContent as {
        conversationId: string;
        role: string;
        turnCount: number;
        linkedProjectIds: string[];
        messages: Array<{ role: string; text: string }>;
        dispatchLinks: Array<{ projectId: string; ticketId: string }>;
      };
      expect(payload.conversationId).toBe(saConvId);
      expect(payload.role).toBe('superagent');
      expect(payload.turnCount).toBe(1);
      expect(payload.linkedProjectIds).toEqual(['proj-1']);
      expect(payload.messages.map((m) => m.role)).toEqual(['user', 'dispatch', 'assistant']);
      expect(payload.messages[0]?.text).toBe('排查 DemoProject 构建失败');
      expect(payload.dispatchLinks[0]).toMatchObject({
        projectId: 'proj-1',
        ticketId: 'tkt_bld_1',
      });
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('blocks interrupting running conversations in ticket_dispatch and ui_send_message unless forceInterrupt is true', async () => {
    const fx = createTestFixtureEnv();
    const busyLiveConvId = 'conv-running-live';
    const busyDbConvId = 'conv-running-db';
    const tsIso = new Date().toISOString();

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 1, 0, ?, 0, '')`,
      )
      .run(
        busyDbConvId,
        'Busy Worker DB',
        '执行中',
        5,
        tsIso,
        '[]',
        'CASCADE_RUN_STATUS_RUNNING',
        'antigravity',
        'proj-1',
        'Worker',
        tsIso,
      );
    sumDb.close();

    const sendCalls: string[] = [];
    const createCalls: string[] = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:49999',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      },
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/GetConversation')) {
          if (body.conversationId === busyLiveConvId) {
            return new Response(
              JSON.stringify({
                conversation: {
                  id: busyLiveConvId,
                  state: { runState: 'RUN_STATE_RUNNING' },
                },
              }),
              { status: 200 },
            );
          }
          return new Response('not found', { status: 404 });
        }
        if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
          createCalls.push(String(body.title ?? ''));
          return new Response(JSON.stringify({ conversation: { id: 'conv-fresh-safe-1' } }), {
            status: 200,
          });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          sendCalls.push(String(body.cascadeId ?? ''));
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) GetConversation 返回 RUN_STATE_RUNNING 时，ticket_dispatch(targetConversationId) 默认拦截且不留孤儿工单
      const blockedDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '追加测试任务',
          prompt: '不要打断原任务',
          targetConversationId: busyLiveConvId,
        },
      });
      expect(blockedDispatch.isError).toBe(true);
      expect((blockedDispatch.content as Array<{ text?: string }>)[0]?.text).toContain('正在执行中');
      expect(sendCalls).toEqual([]);
      expect(srv.store.listTickets()).toHaveLength(0);

      const unknown = await client.callTool({name:'ticket_dispatch',
        arguments:{projectId:'proj-1',title:'无法确认',prompt:'等待',targetConversationId:'unknown-id'}});
      expect(unknown.isError).toBe(true);
      expect(sendCalls).toEqual([]);
      expect(srv.store.listTickets()).toHaveLength(0);

      // 省略 targetConversationId 时，正常新建独立 Worker 会话执行，互不打断
      const safeDispatch = await client.callTool({
        name: 'ticket_dispatch',
        arguments: {
          projectId: 'proj-1',
          title: '新开独立任务',
          prompt: '并行运行不冲突',
        },
      });
      expect(safeDispatch.isError).not.toBe(true);
      expect((safeDispatch.structuredContent as { conversationId: string }).conversationId).toBe(
        'conv-fresh-safe-1',
      );
      expect(createCalls).toEqual(['新开独立任务']);

      // 2) GetConversation 不可用(404)但 summaries.db 标记 not_fully_idle=1 时，ui_send_message 返回 busy 且不发消息
      const blockedChat = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: busyDbConvId,
          projectId: 'proj-1',
          message: '中途插一句话',
        },
      });
      expect(blockedChat.structuredContent).toMatchObject({
        mode: 'busy',
        delivered: false,
        targetBusy: true,
      });
      expect(sendCalls).toEqual([]);

      // 3) 显式传 forceInterrupt=true 时允许强制送达
      const forcedChat = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: busyDbConvId,
          projectId: 'proj-1',
          message: '用户确认强行打断并重来',
          forceInterrupt: true,
        },
      });
      expect(forcedChat.structuredContent).toMatchObject({
        mode: 'sent_existing',
        delivered: true,
      });
      expect(sendCalls).toEqual([busyDbConvId]);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('pins masterConversationId, injects live progress + memory on master follow-ups without overriding model, and unwraps bubbles', async () => {
    const fx = createTestFixtureEnv();
    const pinnedConvId = 'conv-pinned-master';
    const outsideRandomConvId = 'conv-outside-random';
    const tsIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(fx.daemonDir, 'hub_55559.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 55559,
        csrfToken: 'master-csrf',
        lsVersion: '2.40.0',
      }),
    );

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
      )
      .run(
        pinnedConvId,
        '指定主控总话',
        '这是我的主控会话',
        4,
        tsIso,
        '[]',
        'CASCADE_RUN_STATUS_IDLE',
        'antigravity',
        'outside-of-project',
        'Assistant',
        tsIso,
      );
    sumDb
      .prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
      )
      .run(
        outsideRandomConvId,
        '普通外部闲聊',
        '评估某个无关网页插件',
        8,
        tsIso,
        '[]',
        'CASCADE_RUN_STATUS_IDLE',
        'antigravity',
        'outside-of-project',
        'Code',
        tsIso,
      );
    sumDb.close();

    const masterTxDir = path.join(fx.brainDir, pinnedConvId, '.system_generated', 'logs');
    fs.mkdirSync(masterTxDir, { recursive: true });
    fs.writeFileSync(
      path.join(masterTxDir, 'transcript.jsonl'),
      [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: tsIso,
          content:
            '[SuperAgent 实时态势与记忆快照 · 以下供意图判断与路由参考]\n当前活跃/受管项目:\n- DemoProject (projectId=proj-1): conv-rpc[RUNNING:"RPC 活跃测试会话"]\n\n---\n检查 DemoProject 进度',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tsIso,
          content: 'DemoProject 的 conv-rpc-1 正在执行中。',
        },
      ]
        .map((s) => JSON.stringify(s))
        .join('\n') + '\n',
      'utf8',
    );

    const cascadeBodies: Array<Record<string, unknown>> = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          cascadeBodies.push(body);
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({
        name: 'memory_save',
        arguments: {
          projectId: 'proj-1',
          kind: 'decision',
          factKey: 'demo:plan',
          content: 'DemoProject 当前优先完成固件校准重构',
          verificationTier: 'user_stated',
        },
      });

      const saveRes = await client.callTool({
        name: 'ui_settings_control',
        arguments: {
          action: 'update',
          masterConversationId: pinnedConvId,
        },
      });
      const saveSc = saveRes.structuredContent as {
        settings: { masterConversationId?: string | null };
      };
      expect(saveSc.settings.masterConversationId).toBe(pinnedConvId);

      const liveRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const threads =
        (
          liveRes.structuredContent as {
            superAgentThreads?: Array<{ conversationId: string; role: string }>;
          }
        ).superAgentThreads ?? [];
      expect(threads[0]?.conversationId).toBe(pinnedConvId);
      expect(threads[0]?.role).toBe('superagent');
      expect(threads.some((t) => t.conversationId === outsideRandomConvId)).toBe(false);

      const threadRes = await client.callTool({
        name: 'ui_get_conversation_thread',
        arguments: { conversationId: pinnedConvId },
      });
      const threadPayload = threadRes.structuredContent as {
        role: string;
        messages: Array<{ role: string; text: string }>;
      };
      expect(threadPayload.role).toBe('superagent');
      expect(threadPayload.messages[0]?.text).toBe('检查 DemoProject 进度');

      const sendRes = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: pinnedConvId,
          message: '检查 DemoProject 进度',
        },
      });
      expect(sendRes.structuredContent).toMatchObject({
        mode: 'sent_existing',
        conversationId: pinnedConvId,
        delivered: true,
      });
      expect(cascadeBodies).toHaveLength(1);
      expect(cascadeBodies[0]?.model).toBeUndefined();
      const injected = String(((cascadeBodies[0]?.items as Array<{ text: string }>)?.[0]?.text ?? ''));
      expect(injected).toContain('[SuperAgent 实时态势与记忆快照');
      expect(injected).toContain('DemoProject (projectId=proj-1)');
      expect(injected).toContain('conv-rpc-1');
      expect(injected).toContain('RUNNING');
      expect(injected).toContain('固件校准重构');
      expect(injected).toContain('检查 DemoProject 进度');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('acknowledges unmanaged finished conversations via attention_resolve(conversationId / projectId) and clears review status', async () => {
    const fx = createTestFixtureEnv();
    const unmgConv1 = 'conv-unmg-done-1';
    const unmgConv2 = 'conv-unmg-done-2';
    const nowIso = new Date(Date.now() - 10_000).toISOString();

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb.prepare('DELETE FROM conversation_summaries').run();
    const insertConv = sumDb.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
    );
    insertConv.run(
      unmgConv1,
      '无工单收口对话 1',
      '已完成修复并推至 main',
      6,
      nowIso,
      '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
      'CASCADE_RUN_STATUS_IDLE',
      'antigravity',
      'proj-1',
      'Worker',
      nowIso,
    );
    sumDb.close();

    const writeTx = (convId: string, replyText: string) => {
      const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
      fs.mkdirSync(txDir, { recursive: true });
      fs.writeFileSync(
        path.join(txDir, 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: nowIso,
            content: '请收口当前改动',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            content: replyText,
          },
        ]
          .map((s) => JSON.stringify(s))
          .join('\n') + '\n',
        'utf8',
      );
    };
    writeTx(unmgConv1, '已完成修改并推至远端，请确认。');

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const beforeRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const beforeProj = (
        beforeRes.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: { id: string; verdict: string } | null;
            turnDigest?: { conversationId: string; acknowledged: boolean } | null;
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(beforeProj?.status).toBe('review');
      expect(beforeProj?.latestAudit?.verdict).toBe('info_only');
      expect(beforeProj?.turnDigest?.conversationId).toBe(unmgConv1);
      expect(beforeProj?.turnDigest?.acknowledged).toBe(false);

      // 模拟跨项目已完结历史工单绑定到同一对话，不得把 audit 克隆复制到未归属项目
      const closedTicket = srv.store.createTicket({
        projectId: 'outside-of-project',
        projectName: '未归属项目',
        title: '历史已完结工单',
        goal: '验证跨项目已完结工单不外溢历史审核记录',
      });
      const closedAsg = srv.store.upsertAssignmentForConversation({
        ticketId: closedTicket.id,
        conversationId: unmgConv1,
        projectId: 'outside-of-project',
        status: 'idle',
      });
      srv.store.updateTicketStage(closedTicket.id, 'completed', closedAsg.id);
      srv.store.insertAudit({
        ticketId: closedTicket.id,
        conversationId: unmgConv1,
        verdict: 'pass_with_pending',
        evidence: {
          conversationId: unmgConv1,
          fileExists: true,
          totalSteps: 2,
          lastStepIndex: 1,
          commands: [],
          modifiedFiles: [],
          errors: [],
          truncatedStepsCount: 0,
          lastUserInput: '请收口当前改动',
          lastAssistantReply: '已完成修改并推至远端，请确认。',
          claimRisks: [],
          suggestedVerdict: 'pass_with_pending',
        },
        notes: '已完结工单历史记录',
      });
      const dupCheckRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const outsideCheck = (
        dupCheckRes.structuredContent as {
          projects: Array<{ project: { id: string }; latestAudit: unknown }>;
        }
      ).projects.find((p) => p.project.id === 'outside-of-project');
      expect(outsideCheck?.latestAudit ?? null).toBeNull();

      const resolveRes = await client.callTool({
        name: 'attention_resolve',
        arguments: {
          conversationId: unmgConv1,
          decision: 'approve',
          note: '用户确认 OK 视为完成',
        },
      });
      expect(
        (
          resolveRes.structuredContent as {
            acknowledgedConversations: Array<{ conversationId: string }>;
          }
        ).acknowledgedConversations.map((x) => x.conversationId),
      ).toEqual([unmgConv1]);

      const afterRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const afterProj = (
        afterRes.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: unknown;
            turnDigest?: { acknowledged: boolean } | null;
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(afterProj?.status).toBe('idle');
      expect(afterProj?.turnDigest?.acknowledged).toBe(true);
      expect(afterProj?.latestAudit).toBeNull();

      // 验证完整审核历史仍在详情抽屉可查
      const detailRes = await client.callTool({
        name: 'ui_get_ticket_detail',
        arguments: { projectId: 'proj-1', conversationId: unmgConv1 },
      });
      expect(
        (detailRes.structuredContent as { audits: Array<unknown> }).audits.length,
      ).toBeGreaterThanOrEqual(1);

      // 新增第二条无工单已完成对话后，仅传 projectId + decision="ack" 也能清除待确认状态
      const laterIso = new Date(Date.now() - 2_000).toISOString();
      const sumDb2 = new DatabaseSync(fx.summariesDbPath);
      sumDb2
        .prepare(
          `INSERT INTO conversation_summaries
           (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
        )
        .run(
          unmgConv2,
          '无工单收口对话 2',
          '已完成第二批验证',
          4,
          laterIso,
          '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
          'CASCADE_RUN_STATUS_IDLE',
          'antigravity',
          'proj-1',
          'Worker',
          laterIso,
        );
      sumDb2.close();
      writeTx(unmgConv2, '已完成第二批验证。');

      const midRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const midProj = (
        midRes.structuredContent as { projects: Array<{ project: { id: string }; status: string }> }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(midProj?.status).toBe('review');

      await client.callTool({
        name: 'attention_resolve',
        arguments: {
          projectId: 'proj-1',
          decision: 'ack',
        },
      });

      const finalRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const finalProj = (
        finalRes.structuredContent as {
          projects: Array<{
            project: { id: string };
            status: string;
            latestAudit: unknown;
            turnDigest?: { acknowledged: boolean } | null;
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(finalProj?.status).toBe('idle');
      expect(finalProj?.turnDigest?.acknowledged).toBe(true);
      expect(finalProj?.latestAudit).toBeNull();
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('skips auto LLM audit on read-only Q&A, triggers isolated outside-of-project Auditor once for code edits, and delivers verdict to master without interrupting running master', async () => {
    const fx = createTestFixtureEnv();
    fs.writeFileSync(
      path.join(fx.daemonDir, 'hub_49991.json'),
      JSON.stringify({
        pid: process.pid,
        httpPort: 49991,
        csrfToken: 'aud-csrf',
        lsVersion: '2.40.0',
      }),
    );
    fs.mkdirSync(fx.dataDir, { recursive: true });
    fs.writeFileSync(
      path.join(fx.dataDir, 'settings.json'),
      JSON.stringify({
        memoryConsent: 'granted',
        memoryConsentAt: new Date(Date.now() - 60_000).toISOString(),
        masterConversationId: 'conv-master-1',
        autoLlmAudit: true,
        models: { superagent: 'pro', worker: 'flash', auditor: 'flash' },
      }),
    );

    const qaConvId = 'conv-qa-only-1';
    const qaIso = new Date(Date.now() - 25_000).toISOString();
    const docConvId = 'conv-doc-md-1';
    const docIso = new Date(Date.now() - 18_000).toISOString();
    const simpleConvId = 'conv-simple-one-1';
    const simpleIso = new Date(Date.now() - 12_000).toISOString();
    const codeConvId = 'conv-code-edit-1';
    const codeIso = new Date(Date.now() - 5_000).toISOString();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    try {
      sumDb.prepare('DELETE FROM conversation_summaries WHERE conversation_id = ?').run('conv-rpc-1');
      const insertConv = sumDb.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
      );
      insertConv.run(
        qaConvId,
        '只读问答对话',
        '已梳理架构方案',
        4,
        qaIso,
        '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
        'CASCADE_RUN_STATUS_IDLE',
        'antigravity',
        'proj-1',
        'Worker',
        qaIso,
      );
    } finally {
      sumDb.close();
    }

    const qaTxDir = path.join(fx.brainDir, qaConvId, '.system_generated', 'logs');
    fs.mkdirSync(qaTxDir, { recursive: true });
    fs.writeFileSync(
      path.join(qaTxDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: qaIso,
          content: '请帮我分析架构方案，暂不改代码',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: qaIso,
          content: '已给出三种方案优缺点对比。',
        }),
      ].join('\n') + '\n',
    );

    let masterBusy = false;
    const createBodies: Array<Record<string, unknown>> = [];
    const sendCascadeBodies: Array<Record<string, unknown>> = [];
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
      fetchImpl: async (url, init) => {
        const u = String(url);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
          return new Response(JSON.stringify({ conversations: [] }), { status: 200 });
        }
        if (u.endsWith('/product.v1.ConversationService/GetConversation')) {
          return new Response(
            JSON.stringify({
              conversation: {
                id: body.conversationId,
                state: { runState: masterBusy ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' },
              },
            }),
            { status: 200 },
          );
        }
        if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
          createBodies.push(body);
          return new Response(JSON.stringify({ conversation: { id: 'conv-aud-iso-1' } }), {
            status: 200,
          });
        }
        if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          sendCascadeBodies.push(body);
          return new Response('{}', { status: 200 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) 纯只读问答（0 文件改动）：仅做零 Token 初筛，不拉起 Auditor LLM
      const qaLiveRes = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 25));
      expect(createBodies).toHaveLength(0);
      const qaCard = (
        qaLiveRes.structuredContent as {
          projects: Array<{ project: { id: string }; deepAuditRunning?: boolean; latestAudit: { verdict: string } | null }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(qaCard?.latestAudit?.verdict).toBe('info_only');
      expect(qaCard?.deepAuditRunning).toBeUndefined();

      // 1b) 仅改 .md 文档：不视为复杂代码任务，跳过自动二审
      const sumDbDoc = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDbDoc
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
          )
          .run(
            docConvId,
            '更新 README 文档',
            '补充使用说明',
            4,
            docIso,
            '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
            'CASCADE_RUN_STATUS_IDLE',
            'antigravity',
            'proj-1',
            'Worker',
            docIso,
          );
      } finally {
        sumDbDoc.close();
      }
      const docTxDir = path.join(fx.brainDir, docConvId, '.system_generated', 'logs');
      fs.mkdirSync(docTxDir, { recursive: true });
      fs.writeFileSync(
        path.join(docTxDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: docIso, content: '帮我更新一下 README.md' }),
          JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: docIso, tool_calls: [{ name: 'edit_file', args: { Path: '"README.md"' } }] }),
          JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: docIso, content: '已更新 README.md。' }),
        ].join('\n') + '\n',
      );
      await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(createBodies).toHaveLength(0);

      // 1c) 单文件小改且单测通过无报错：属于简单低风险任务，跳过自动二审
      const sumDbSimple = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDbSimple
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
          )
          .run(
            simpleConvId,
            '微调单个常量并验证',
            '修改 src/minor.ts 并通过测试',
            4,
            simpleIso,
            '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
            'CASCADE_RUN_STATUS_IDLE',
            'antigravity',
            'proj-1',
            'Worker',
            simpleIso,
          );
      } finally {
        sumDbSimple.close();
      }
      const simpleTxDir = path.join(fx.brainDir, simpleConvId, '.system_generated', 'logs');
      fs.mkdirSync(simpleTxDir, { recursive: true });
      fs.writeFileSync(
        path.join(simpleTxDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: simpleIso, content: '调整 src/minor.ts 文案' }),
          JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: simpleIso, tool_calls: [{ name: 'edit_file', args: { Path: '"src/minor.ts"' } }, { name: 'run_command', args: { CommandLine: '"pnpm test"' } }] }),
          JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: simpleIso, content: 'Command exited with code 0.\nAll passed.' }),
          JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: simpleIso, content: '已微调 src/minor.ts 并通过 pnpm test。' }),
        ].join('\n') + '\n',
      );
      await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(createBodies).toHaveLength(0);

      // 2) 写入复杂多文件逻辑改代码 + 跑命令 + 带 truncated_fields 的新会话，验证无噪音风险且幂等只拉起 1 次隔离二审
      const sumDb2 = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDb2
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
          )
          .run(
            codeConvId,
            '实现核心逻辑修复',
            '修改了 src/app.ts 并通过测试',
            6,
            codeIso,
            '["file:///d%3A/Projects/DemoGroup/DemoProject"]',
            'CASCADE_RUN_STATUS_IDLE',
            'antigravity',
            'proj-1',
            'Worker',
            codeIso,
          );
      } finally {
        sumDb2.close();
      }

      const codeTicket = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '核心逻辑修复',
        goal: '修复空指针并跑测试',
      });
      srv.store.updateTicketStage(codeTicket.id, 'person/review');
      srv.store.createAssignment({
        ticketId: codeTicket.id,
        conversationId: codeConvId,
        projectId: 'proj-1',
        status: 'idle',
      });
      const codeTxDir = path.join(fx.brainDir, codeConvId, '.system_generated', 'logs');
      fs.mkdirSync(codeTxDir, { recursive: true });
      fs.writeFileSync(
        path.join(codeTxDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: codeIso,
            content: '修复 DemoProject 中的空指针并跑测试',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: codeIso,
            tool_calls: [
              { name: 'edit_file', args: { Path: '"src/app.ts"' } },
              { name: 'edit_file', args: { Path: '"src/mcp/service.ts"' } },
              {
                name: 'run_command',
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run unit tests"' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 2,
            source: 'SYSTEM',
            type: 'GENERIC',
            status: 'DONE',
            created_at: codeIso,
            truncated_fields: ['content'],
            content: 'Command exited with code 0.\nAll passed.',
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: codeIso,
            content: '已修改 src/app.ts，运行 pnpm test 全部通过（exit 0）。',
          }),
        ].join('\n') + '\n',
      );

      const codeLive1 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 35));
      expect(createBodies).toHaveLength(1);
      expect(createBodies[0]?.projectId).toBeUndefined();
      expect(createBodies[0]?.model).toBe('flash');
      expect(createBodies[0]?.tags).toEqual(['superagent-deck', 'superagent-audit']);
      const audPrompt = ((createBodies[0]?.prompt as Array<{ text: string }>)?.[0]?.text ?? '');
      expect(audPrompt).toContain('[独立只读证据审核模式');
      expect(audPrompt).toContain('src/app.ts');
      expect(audPrompt).toContain('ticket_audit_evidence');

      const codeCard1 = (
        codeLive1.structuredContent as {
          projects: Array<{
            project: { id: string };
            deepAuditRunning?: boolean;
            latestAudit: { evidence: { claimRisks: string[] }; notes: string } | null;
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(codeCard1?.deepAuditRunning).toBe(true);
      expect(codeCard1?.latestAudit?.evidence.claimRisks).toEqual([]);
      expect(codeCard1?.latestAudit?.notes).toContain('改 2 文件');

      // 把生成的 conv-aud-iso-1 写入 summaries，验证再次轮询不会重复派发，且不会回流到 proj-1
      const sumDb3 = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDb3
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, 0, 0, ?, 0, '')`,
          )
          .run(
            'conv-aud-iso-1',
            '深度审核 · DemoProject',
            '审核中',
            2,
            codeIso,
            '[]',
            'CASCADE_RUN_STATUS_IDLE',
            'antigravity',
            'outside-of-project',
            'Auditor',
            codeIso,
          );
      } finally {
        sumDb3.close();
      }

      const codeLive2 = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 25));
      expect(createBodies).toHaveLength(1);
      const codeCard2 = (
        codeLive2.structuredContent as {
          projects: Array<{
            project: { id: string };
            recentConversations: Array<{ conversationId: string }>;
          }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(
        codeCard2?.recentConversations.some((c) => c.conversationId === 'conv-aud-iso-1'),
      ).toBe(false);

      // 3) 独立审核员调用 ticket_audit_evidence 提交语义裁决并回传 idle 主控（跳过跟进态势拼接且不传 model）
      const submitRes = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: codeConvId,
          verdict: 'pass_offline',
          recommendation: 'approve',
          requirementSummary: '已完成空指针修复且全量测试通过',
          notes: '已核 src/app.ts 与 pnpm test exit=0，建议放行',
          notifyMaster: true,
        },
      });
      const submitSc = submitRes.structuredContent as {
        audit: { verdict: string; notes: string };
        masterDelivery?: { masterConversationId: string; delivered: boolean; mode: string };
      };
      expect(submitSc.audit.verdict).toBe('pass_offline');
      expect(submitSc.audit.notes).toContain('[独立二审 · [放行] pass_offline]');
      expect(submitSc.masterDelivery?.masterConversationId).toBe('conv-master-1');
      expect(submitSc.masterDelivery?.delivered).toBe(true);
      expect(sendCascadeBodies).toHaveLength(1);
      const sentItems = (sendCascadeBodies[0]?.items as Array<{ text?: string }>) ?? [];
      const sentText = sentItems[0]?.text ?? '';
      expect(sentText).toContain('[独立审核 Agent 二审回传 · DemoProject]');
      expect(sentText).not.toContain('[SuperAgent 实时态势与记忆快照');
      expect(sendCascadeBodies[0]?.model).toBeUndefined();

      // 二审落盘后，proj-1 的 deepAuditRunning 熄灭
      const afterAuditLive = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const afterCard = (
        afterAuditLive.structuredContent as {
          projects: Array<{ project: { id: string }; deepAuditRunning?: boolean }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(afterCard?.deepAuditRunning).toBeUndefined();

      // 4) 当主控会话正在 RUNNING 时，notifyMaster 不中断运行中主控（mode: 'busy'），但审核结论仍正常落盘
      masterBusy = true;
      const busySubmit = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: codeConvId,
          verdict: 'incomplete',
          recommendation: 'revise',
          requirementSummary: '发现遗漏边界检查',
          notifyMaster: true,
        },
      });
      const busySc = busySubmit.structuredContent as {
        audit: { verdict: string };
        masterDelivery?: { delivered: boolean; mode: string; targetBusy?: boolean };
      };
      expect(busySc.audit.verdict).toBe('incomplete');
      expect(busySc.masterDelivery?.mode).toBe('busy');
      expect(busySc.masterDelivery?.targetBusy).toBe(true);
      expect(busySc.masterDelivery?.delivered).toBe(false);
      expect(sendCascadeBodies).toHaveLength(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('persists autoLlmAudit=false via ui_settings_control and skips auto LLM trigger when disabled', async () => {
    const fx = createTestFixtureEnv();
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const updateRes = await client.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'update', autoLlmAudit: false, auditorCleanupPolicy: 'archive_only' },
      });
      const sc = updateRes.structuredContent as {
        settings: { autoLlmAudit?: boolean; auditorCleanupPolicy?: string };
      };
      expect(sc.settings.autoLlmAudit).toBe(false);
      expect(sc.settings.auditorCleanupPolicy).toBe('archive_only');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('auto-archives finished superagent-audit chats, deletes aged/overflow ones safely, and skips running or master chats', async () => {
    const fx = createTestFixtureEnv();
    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });

    const nowMs = Date.now();
    const recentIdle = new Date(nowMs - 120_000).toISOString();
    const freshIdle = new Date(nowMs - 10_000).toISOString();
    const expiredIdle = new Date(nowMs - 26 * 60 * 60 * 1000).toISOString();
    const updatedCalls: Array<{ conversationId: string; archived: boolean }> = [];
    const deletedIds: string[] = [];

    try {
      const result = await cleanupAuditorConversations(srv.store, srv.paths, {
        policy: 'archive_then_delete',
        lsEndpoint: { address: '127.0.0.1:49992', csrfToken: 'c-csrf', source: 'env' },
        masterConversationId: 'conv-master-keep',
        nowMs,
        maxKeepArchived: 2,
        fetchImpl: async (url, init) => {
          const u = String(url);
          const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
          if (u.endsWith('/product.v1.ConversationService/ListConversations')) {
            return new Response(
              JSON.stringify({
                conversations: [
                  {
                    id: 'conv-master-keep',
                    metadata: { tags: ['superagent-audit'], createTime: expiredIdle },
                    annotations: { archived: false },
                    state: { runState: 'RUN_STATE_IDLE', updateTime: expiredIdle },
                  },
                  {
                    id: 'conv-aud-running',
                    metadata: { tags: ['superagent-audit'], createTime: expiredIdle },
                    annotations: { archived: false },
                    state: { runState: 'RUN_STATE_RUNNING', updateTime: expiredIdle },
                  },
                  {
                    id: 'conv-aud-fresh',
                    metadata: { tags: ['superagent-audit'], createTime: freshIdle },
                    annotations: { archived: false },
                    state: { runState: 'RUN_STATE_IDLE', updateTime: freshIdle },
                  },
                  {
                    id: 'conv-aud-archive-me',
                    metadata: { tags: ['superagent-audit'], createTime: recentIdle },
                    annotations: { archived: false },
                    state: { runState: 'RUN_STATE_IDLE', updateTime: recentIdle },
                  },
                  {
                    id: 'conv-aud-old-overflow',
                    metadata: { tags: ['superagent-audit'], createTime: expiredIdle },
                    annotations: { archived: true },
                    state: { runState: 'RUN_STATE_IDLE', updateTime: expiredIdle },
                  },
                  {
                    id: 'conv-normal-untagged',
                    metadata: { tags: ['superagent-chat'], createTime: expiredIdle },
                    annotations: { archived: false },
                    state: { runState: 'RUN_STATE_IDLE', updateTime: expiredIdle },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (u.endsWith('/product.v1.ConversationService/UpdateConversation')) {
            updatedCalls.push({
              conversationId: String(body.conversationId),
              archived: Boolean((body.annotations as { archived?: boolean } | undefined)?.archived),
            });
            return new Response('{}', { status: 200 });
          }
          if (u.endsWith('/product.v1.ConversationService/DeleteConversation')) {
            deletedIds.push(String(body.conversationId));
            return new Response('{}', { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      expect(updatedCalls).toEqual([{ conversationId: 'conv-aud-archive-me', archived: true }]);
      expect(deletedIds).toEqual(['conv-aud-old-overflow']);
      expect(result.archivedIds).toEqual(['conv-aud-archive-me']);
      expect(result.deletedIds).toEqual(['conv-aud-old-overflow']);
    } finally {
      await srv.close();
    }
  });

  it('queues busy-master audit reports in bridge_deliveries and delivers via ui_bridge_control', async () => {
    const fx = createTestFixtureEnv();
    const runStates = new Map<string, string>([
      ['conv-master-q', 'RUN_STATE_RUNNING'],
      ['conv-worker-q', 'RUN_STATE_IDLE'],
    ]);
    const sentMessages: Array<{ readonly cascadeId: string; readonly text: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/CreateConversation')) return new Response('unsupported',{status:404});
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        const cid = String(body.conversationId ?? '');
        return new Response(
          JSON.stringify({ conversation: { state: { runState: runStates.get(cid) ?? 'RUN_STATE_IDLE' } } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentMessages.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-bridge-test',
      },
      fetchImpl,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-bridge-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({
        name: 'ui_settings_control',
        arguments: {
          action: 'update',
          masterConversationId: 'conv-master-q',
        },
      });
      const disp = await client.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: 'Outbox 队列测试', prompt: '测试忙态补发' },
      });
      const ticketId = (disp.structuredContent as { ticket: { id: string } }).ticket.id;
      await client.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: ticketId, conversationId: 'conv-worker-q' },
      });
      expect(srv.store.getAssignmentByConversation('conv-worker-q')?.startStepIndex).toBe(0);

      // 主控 RUNNING 时二审回传进入 pending 队列，不丢失消息
      const audRes = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ticketId,
          conversationId: 'conv-worker-q',
          verdict: 'pass_offline',
          recommendation: 'approve',
          requirementSummary: '所有单测通过',
          notifyMaster: true,
        },
      });
      const audSc = audRes.structuredContent as {
        audit: {
          id: string;
          auditTier?: string;
          deepStatus?: string;
          recommendation?: string;
        };
        masterDelivery?: {
          mode: string;
          queued?: boolean;
          deliveryId?: string;
          delivered: boolean;
          targetBusy?: boolean;
        };
      };
      expect(audSc.audit.auditTier).toBe('deep_ai');
      expect(audSc.audit.deepStatus).toBe('completed');
      expect(audSc.audit.recommendation).toBe('approve');
      expect(audSc.masterDelivery?.mode).toBe('busy');
      expect(audSc.masterDelivery?.targetBusy).toBe(true);
      expect(audSc.masterDelivery?.queued).toBe(true);
      expect(audSc.masterDelivery?.delivered).toBe(false);
      expect(audSc.masterDelivery?.deliveryId).toBeTruthy();
      expect(sentMessages).toHaveLength(0);

      const liveBusy = await client.callTool({ name: 'ui_get_live_state', arguments: {} });
      const liveBridge = (
        liveBusy.structuredContent as { bridgeStatus?: { pendingCount: number } }
      ).bridgeStatus;
      expect(liveBridge?.pendingCount).toBe(1);

      // 主控转 IDLE 后执行 ui_bridge_control(flush) 自动补发
      runStates.set('conv-master-q', 'RUN_STATE_IDLE');
      const flushRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'flush' },
      });
      const flushSc = flushRes.structuredContent as {
        bridgeStatus: { pendingCount: number; sentLastHour: number };
        flushResult?: { sentCount: number };
      };
      expect(flushSc.flushResult?.sentCount).toBe(1);
      expect(flushSc.bridgeStatus.pendingCount).toBe(0);
      expect(sentMessages).toHaveLength(1);
      expect(sentMessages[0]?.cascadeId).toBe('conv-master-q');
      expect(sentMessages[0]?.text).toContain('[独立审核 Agent 二审回传 · DemoProject]');

      // 策略更新、开关控制与失败记录手动 retry
      const polRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'update_policy', policy: { maxWakeupsPerHour: 12 } },
      });
      expect(
        (polRes.structuredContent as { policy: { maxWakeupsPerHour: number } }).policy
          .maxWakeupsPerHour,
      ).toBe(12);

      const disRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'set_enabled', enabled: false },
      });
      expect(
        (disRes.structuredContent as { bridgeStatus: { enabled: boolean } }).bridgeStatus.enabled,
      ).toBe(false);

      const failedRow = srv.store.enqueueBridgeDelivery({
        dedupeKey: 'manual:retry:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-q',
        sourceConversationId: 'conv-worker-q',
        triggerType: 'worker_attention',
        payloadText: '手动重试消息',
        status: 'failed',
      }).record;
      const retryRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'retry', deliveryId: failedRow.id },
      });
      expect(
        (
          retryRes.structuredContent as {
            retryOutcome?: { delivered: boolean };
          }
        ).retryOutcome?.delivered,
      ).toBe(true);

      const listRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'list_deliveries', limit: 10 },
      });
      expect(
        (listRes.structuredContent as { deliveries: unknown[] }).deliveries.length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('pushes pending attention resolutions back to workers via attention_resolve and ui_ticket_control without waking unmanaged chats', async () => {
    const fx = createTestFixtureEnv();
    const runStates = new Map<string, string>([
      ['conv-w-idle', 'RUN_STATE_IDLE'],
      ['conv-w-busy', 'RUN_STATE_RUNNING'],
      ['conv-w-ctrl', 'RUN_STATE_IDLE'],
      ['conv-unmanaged-done', 'RUN_STATE_IDLE'],
    ]);
    {
      const nowIso = new Date().toISOString();
      const sdb = new DatabaseSync(fx.summariesDbPath);
      const ins = sdb.prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
        ) VALUES (?, ?, '', 2, ?, '[]', ?, 'proj-1', '', ?, 0, ?)`,
      );
      ins.run('conv-w-idle', 'idle worker', nowIso, 'CASCADE_RUN_STATUS_IDLE', 0, nowIso);
      ins.run('conv-w-busy', 'busy worker', nowIso, 'CASCADE_RUN_STATUS_RUNNING', 1, nowIso);
      sdb.close();
    }
    const sentMessages: Array<{ readonly cascadeId: string; readonly text: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/CreateConversation')) return new Response('unsupported',{status:404});
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        const cid = String(body.conversationId ?? '');
        return new Response(
          JSON.stringify({ conversation: { state: { runState: runStates.get(cid) ?? 'RUN_STATE_IDLE' } } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentMessages.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41998',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-worker-push',
      },
      fetchImpl,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-worker-push-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) attention_resolve 处理 pending 请求 -> idle Worker 立即收到拍板回传
      const d1 = await client.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: 'Worker 拍板回传', prompt: '执行' },
      });
      const t1 = (d1.structuredContent as { ticket: { id: string } }).ticket.id;
      await client.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: t1, conversationId: 'conv-w-idle' },
      });
      const ask1 = await client.callTool({
        name: 'worker_ask_attention',
        arguments: { conversationId: 'conv-w-idle', question: '确认采用方案 B？' },
      });
      const att1 = (ask1.structuredContent as { attention: { id: string } }).attention.id;

      const res1 = await client.callTool({
        name: 'attention_resolve',
        arguments: { attentionId: att1, decision: 'resolve', note: '确认采用方案 B' },
      });
      const res1Sc = res1.structuredContent as {
        workerDelivery?: { targetConversationId: string; delivered: boolean; mode: string };
      };
      expect(res1Sc.workerDelivery?.targetConversationId).toBe('conv-w-idle');
      expect(res1Sc.workerDelivery?.delivered).toBe(true);
      expect(res1Sc.workerDelivery?.mode).toBe('sent_existing');
      expect(sentMessages[0]?.cascadeId).toBe('conv-w-idle');
      expect(sentMessages[0]?.text).toContain('确认采用方案 B');

      await client.callTool({name:'ui_ticket_control', arguments:{ticketId:t1, action:'approve'}});
      // 2) busy Worker 拍板先入队，转 idle 后通过 flush 补发
      const d2 = await client.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: 'Busy Worker 队列', prompt: '执行' },
      });
      const t2 = (d2.structuredContent as { ticket: { id: string } }).ticket.id;
      await client.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: t2, conversationId: 'conv-w-busy' },
      });
      const ask2 = await client.callTool({
        name: 'worker_ask_attention',
        arguments: { conversationId: 'conv-w-busy', question: '等待确认' },
      });
      const att2 = (ask2.structuredContent as { attention: { id: string } }).attention.id;

      const res2 = await client.callTool({
        name: 'attention_resolve',
        arguments: { attentionId: att2, decision: 'resolve', note: '继续执行步骤 2' },
      });
      const res2Sc = res2.structuredContent as {
        workerDelivery?: { queued?: boolean; mode: string; delivered: boolean };
      };
      expect(res2Sc.workerDelivery?.mode).toBe('busy');
      expect(res2Sc.workerDelivery?.queued).toBe(true);
      expect(res2Sc.workerDelivery?.delivered).toBe(false);

      runStates.set('conv-w-busy', 'RUN_STATE_IDLE');
      {
        const sdb = new DatabaseSync(fx.summariesDbPath);
        sdb.prepare("UPDATE conversation_summaries SET status='CASCADE_RUN_STATUS_IDLE', not_fully_idle=0 WHERE conversation_id='conv-w-busy'").run();
        sdb.close();
      }
      const flushWorker = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'flush' },
      });
      expect(
        (flushWorker.structuredContent as { flushResult?: { sentCount: number } }).flushResult
          ?.sentCount,
      ).toBe(1);
      expect(sentMessages[1]?.cascadeId).toBe('conv-w-busy');
      expect(sentMessages[1]?.text).toContain('继续执行步骤 2');

      // 3) 无工单已结束会话 approve/ack（没有 pending attention）绝不唤醒原对话
      const msgCountBeforeAck = sentMessages.length;
      const unmanagedAck = await client.callTool({
        name: 'attention_resolve',
        arguments: {
          decision: 'approve',
          projectId: 'proj-1',
          conversationId: 'conv-unmanaged-done',
          note: '已知悉',
        },
      });
      expect(
        (unmanagedAck.structuredContent as { workerDelivery?: unknown }).workerDelivery,
      ).toBeUndefined();
      expect(sentMessages).toHaveLength(msgCountBeforeAck);

      await client.callTool({name:'ui_ticket_control', arguments:{ticketId:t2, action:'approve'}});
      // 4) ui_ticket_control(resume) 解决 pending attention 时自动把指令发回 Worker
      const d3 = await client.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: '看板恢复测试', prompt: '执行' },
      });
      const t3 = (d3.structuredContent as { ticket: { id: string } }).ticket.id;
      await client.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: t3, conversationId: 'conv-w-ctrl' },
      });
      const ask3 = await client.callTool({
        name: 'worker_ask_attention',
        arguments: { conversationId: 'conv-w-ctrl', question: '看板拍板' },
      });
      const att3 = (ask3.structuredContent as { attention: { id: string } }).attention.id;

      const ctrlRes = await client.callTool({
        name: 'ui_ticket_control',
        arguments: {
          action: 'resume',
          ticketId: t3,
          attentionId: att3,
          note: '从看板恢复执行',
        },
      });
      expect(
        (
          ctrlRes.structuredContent as {
            workerDelivery?: { targetConversationId: string; delivered: boolean };
          }
        ).workerDelivery,
      ).toMatchObject({
        targetConversationId: 'conv-w-ctrl',
        delivered: true,
      });
      expect(sentMessages[sentMessages.length - 1]?.text).toContain('从看板恢复执行');

      // 5) ui_settings_control 支持读写 watcherEnabled
      const setRes = await client.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'update', watcherEnabled: false },
      });
      expect(
        (setRes.structuredContent as { settings: { watcherEnabled?: boolean } }).settings
          .watcherEnabled,
      ).toBe(false);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('supports Stage 2 risk_based / all_code_changes / hourly quota, startStepIndex slicing, hot-restart durability & structured findings', async () => {
    const fx = createTestFixtureEnv();
    const nowMs = Date.now();
    const smallIso = new Date(nowMs - 40_000).toISOString();
    const highIso = new Date(nowMs - 30_000).toISOString();
    const hotIso = new Date(nowMs - 20_000).toISOString();
    const createBodies: Array<Record<string, unknown>> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/GetConversation')) {
        return Response.json({conversation:{state:{runState:'RUN_STATE_IDLE'}}});
      }
      if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
        createBodies.push(body);
        return new Response(
          JSON.stringify({ conversation: { id: `conv-aud-s2-${createBodies.length}` } }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const makeSrv = () =>
      createSuperAgentServer({
        dataDir: fx.dataDir,
        projectsDir: fx.projectsDir,
        summariesDbPath: fx.summariesDbPath,
        brainDir: fx.brainDir,
        daemonDir: fx.daemonDir,
        codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41997',
          ANTIGRAVITY_CSRF_TOKEN: 'csrf-stage2-risk',
        },
        fetchImpl,
      });

    const srv1 = makeSrv();
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    const client1 = new Client({ name: 'test-stage2-client-1', version: '1.0.0' }, {});
    await Promise.all([srv1.mcpServer.connect(st1), client1.connect(ct1)]);

    let client1Closed = false;
    try {
      await client1.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'grant_memory_consent' },
      });
      await client1.callTool({
        name: 'ui_settings_control',
        arguments: {
          action: 'update',
          masterConversationId: 'conv-master-s2',
          autoAuditPolicy: 'all_code_changes',
          maxAutoAuditsPerHour: 1,
        },
      });

      // 1) 在 all_code_changes + maxAutoAuditsPerHour=1 下：首个小源码改动触发，随后新出现的高风险改动被配额熔断
      const sumDb1 = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDb1
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'antigravity', 'proj-1', 'Worker', '', 0, 0, 0, ?, 0, '')`,
          )
          .run('conv-s2-small', '小改动测试', 'tiny.ts', 4, smallIso, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', smallIso);
      } finally {
        sumDb1.close();
      }

      const writeTx = (cid: string, iso: string, files: string[]) => {
        const dir = path.join(fx.brainDir, cid, '.system_generated', 'logs');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'transcript.jsonl'),
          [
            JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: iso, content: '修改并测试' }),
            JSON.stringify({
              step_index: 1,
              source: 'MODEL',
              type: 'PLANNER_RESPONSE',
              status: 'DONE',
              created_at: iso,
              tool_calls: [
                ...files.map((p) => ({ name: 'edit_file', args: { Path: JSON.stringify(p) } })),
                { name: 'run_command', args: { CommandLine: '"pnpm test"' } },
              ],
            }),
            JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: iso, content: 'Command exited with code 0.' }),
            JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: iso, content: '已完成并通过测试' }),
          ].join('\n') + '\n',
        );
      };

      const tSmall = srv1.store.createTicket({ projectId: 'proj-1', projectName: 'DemoProject', title: '小改动', goal: 'tiny' });
      srv1.store.updateTicketStage(tSmall.id, 'person/review');
      srv1.store.createAssignment({ ticketId: tSmall.id, conversationId: 'conv-s2-small', projectId: 'proj-1', status: 'idle' });
      writeTx('conv-s2-small', smallIso, ['src/features/tiny.ts']);
      await client1.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 25));
      expect(createBodies).toHaveLength(1);

      // 完成 conv-s2-small 二审，使卡片不再被 deepAuditRunning 阻挡，随后新出现的高风险改动命中小时配额熔断
      await client1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: 'conv-s2-small',
          verdict: 'pass_offline',
          recommendation: 'approve',
          requirementSummary: '微调确认通过',
          notes: '完结首个二审以验证全局配额护栏',
          notifyMaster: false,
        },
      });

      const sumDb2 = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDb2
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, ?, ?, ?, ?, ?, 'CASCADE_RUN_STATUS_IDLE', 'antigravity', 'proj-1', 'Worker', '', 0, 0, 0, ?, 0, '')`,
          )
          .run('conv-s2-quota-cut', '核心db改动', 'db.ts', 4, highIso, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', highIso);
      } finally {
        sumDb2.close();
      }
      const tHigh = srv1.store.createTicket({ projectId: 'proj-1', projectName: 'DemoProject', title: '高风险改动', goal: 'db' });
      srv1.store.updateTicketStage(tHigh.id, 'person/review');
      srv1.store.createAssignment({ ticketId: tHigh.id, conversationId: 'conv-s2-quota-cut', projectId: 'proj-1', status: 'idle' });
      writeTx('conv-s2-quota-cut', highIso, ['src/core/db.ts']);
      await client1.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 25));
      expect(createBodies).toHaveLength(1);
      expect(
        srv1.store.countAutoDeepAuditDispatchesSince(new Date(nowMs - 3_600_000).toISOString()),
      ).toBe(1);
      expect(
        srv1.store
          .listActivityEvents({ limit: 20 })
          .some((ev) => ev.eventType === 'audit' && ev.payload.skippedQuota === true),
      ).toBe(true);

      // policy='off' 同步关闭 autoLlmAudit；切回 risk_based 后继续验证切片与热重启
      const offRes = await client1.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'update', autoAuditPolicy: 'off' },
      });
      expect(
        (offRes.structuredContent as { settings: { autoLlmAudit?: boolean; autoAuditPolicy?: string } }).settings,
      ).toMatchObject({ autoAuditPolicy: 'off', autoLlmAudit: false });

      await client1.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'update', autoAuditPolicy: 'risk_based', maxAutoAuditsPerHour: 8 },
      });

      // 2) assignments.start_step_index 切片抽证：复用既有会话时排除绑定前的旧编辑与旧失败命令
      const reusedCid = 'conv-reused-slice';
      const reusedDir = path.join(fx.brainDir, reusedCid, '.system_generated', 'logs');
      fs.mkdirSync(reusedDir, { recursive: true });
      fs.writeFileSync(
        path.join(reusedDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: smallIso, content: '旧轮次任务' }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: smallIso,
            tool_calls: [
              { name: 'edit_file', args: { Path: '"src/legacy_broken.ts"' } },
              { name: 'run_command', args: { CommandLine: '"pnpm fail-old"' } },
            ],
          }),
          JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: smallIso, content: 'Command exited with code 1.' }),
        ].join('\n') + '\n',
      );

      const dispRes = await client1.callTool({
        name: 'ticket_dispatch',
        arguments: { projectId: 'proj-1', title: '切片工单测试', prompt: '修改 clean.ts' },
      });
      const sliceTicketId = (dispRes.structuredContent as { ticket: { id: string } }).ticket.id;
      await client1.callTool({
        name: 'ticket_dispatch',
        arguments: { bindTicketId: sliceTicketId, conversationId: reusedCid, deliverPrompt: true },
      });
      expect(srv1.store.getAssignmentByConversation(reusedCid)?.startStepIndex).toBe(3);

      fs.appendFileSync(
        path.join(reusedDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: highIso, content: '新轮次开始' }),
          JSON.stringify({
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: highIso,
            tool_calls: [
              { name: 'edit_file', args: { Path: '"src/features/clean.ts"' } },
              { name: 'run_command', args: { CommandLine: '"pnpm test"' } },
            ],
          }),
          JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'GENERIC', status: 'DONE', created_at: highIso, content: 'Command exited with code 0.' }),
        ].join('\n') + '\n',
      );

      const readySlice = await client1.callTool({
        name: 'worker_report',
        arguments: { conversationId: reusedCid, kind: 'ready', summary: '仅完成 clean.ts' },
      });
      const readyAudit = (
        readySlice.structuredContent as {
          audit: { verdict: string; riskLevel?: string; evidence: { modifiedFiles: string[]; commands: Array<{ exitCode: number | null }> } };
        }
      ).audit;
      expect(readyAudit.evidence.modifiedFiles).toEqual(['src/features/clean.ts']);
      expect(readyAudit.evidence.commands).toHaveLength(1);
      expect(readyAudit.verdict).toBe('pass_offline');
      expect(readyAudit.riskLevel).toBe('low');

      const deepSlice = await client1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: reusedCid,
          verdict: 'pass_offline',
          recommendation: 'approve',
          requirementSummary: '切片复核 clean.ts 通过',
          notes: '人工触发结构化二审',
          auditorConversationId: 'conv-aud-slice',
          findings: [
            {
              severity: 'low',
              title: '命名清晰',
              filePath: 'src/features/clean.ts',
              evidence: 'pnpm test exit=0',
              recommendation: '可合入',
            },
          ],
          notifyMaster: false,
        },
      });
      const deepSliceAudit = (
        deepSlice.structuredContent as {
          audit: { auditTier?: string; deepStatus?: string; findings?: unknown[]; evidence: { modifiedFiles: string[] } };
        }
      ).audit;
      expect(deepSliceAudit.auditTier).toBe('deep_ai');
      expect(deepSliceAudit.deepStatus).toBe('completed');
      expect(deepSliceAudit.findings).toHaveLength(1);
      expect(deepSliceAudit.evidence.modifiedFiles).toEqual(['src/features/clean.ts']);

      // 3) 热重启幂等性：deep_status='running' 落盘后重建服务器实例，不再重复触发二审且保留运行态标记
      const sumDbHot = new DatabaseSync(fx.summariesDbPath);
      try {
        sumDbHot
          .prepare(
            `INSERT INTO conversation_summaries
             (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
             VALUES (?, '热重启幂等会话', 'server.ts', 4, ?, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', 'CASCADE_RUN_STATUS_IDLE', 'antigravity', 'proj-1', 'Worker', '', 0, 0, 0, ?, 0, '')`,
          )
          .run('conv-hot-restart', hotIso, hotIso);
      } finally {
        sumDbHot.close();
      }
      writeTx('conv-hot-restart', hotIso, ['src/mcp/server.ts']);
      const createsBeforeHot = createBodies.length;
      await client1.callTool({ name: 'ui_get_live_state', arguments: {} });
      await new Promise((r) => setTimeout(r, 25));
      expect(createBodies.length).toBe(createsBeforeHot + 1);
      expect(srv1.store.listAuditsByDeepStatus(['running'])).toHaveLength(1);

      await client1.close();
      await srv1.close();
      client1Closed = true;

      const srv2 = makeSrv();
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      const client2 = new Client({ name: 'test-stage2-client-2', version: '1.0.0' }, {});
      await Promise.all([srv2.mcpServer.connect(st2), client2.connect(ct2)]);
      try {
        const liveAfterRestart = await client2.callTool({ name: 'ui_get_live_state', arguments: {} });
        await new Promise((r) => setTimeout(r, 25));
        expect(createBodies.length).toBe(createsBeforeHot + 1);
        const cardHot = (
          liveAfterRestart.structuredContent as {
            projects: Array<{ project: { id: string }; deepAuditRunning?: boolean }>;
          }
        ).projects.find((p) => p.project.id === 'proj-1');
        expect(cardHot?.deepAuditRunning).toBe(true);
      } finally {
        await client2.close();
        await srv2.close();
      }
    } finally {
      if (!client1Closed) {
        await client1.close();
        await srv1.close();
      }
    }
  });

  it('supports Stage 3 memory_recall routeSuggestions and ui_route_preview anti-interruption & disambiguation', async () => {
    const fx = createTestFixtureEnv();
    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      path.join(fx.projectsDir, 'proj-2.json'),
      JSON.stringify({
        id: 'proj-2',
        name: 'OISCal_2025',
        projectResources: {
          resources: [{ folderUri: 'file:///d%3A/Projects/OIS_Tester/OISCal_2025' }],
        },
      }),
    );
    fs.writeFileSync(
      path.join(fx.projectsDir, 'proj-3.json'),
      JSON.stringify({
        id: 'proj-3',
        name: 'AW86100_SoC_SDK_V1.0.1',
        projectResources: {
          resources: [{ folderUri: 'file:///d%3A/Projects/AW86100_SoC_SDK_V1.0.1' }],
        },
      }),
    );

    const sumDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const stmt = sumDb.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, 5, ?, ?, ?, 'antigravity', ?, 'Worker', '', 0, ?, 0, ?, 0, '')`,
      );
      stmt.run(
        'conv-aw100-idle-1',
        'AW86100 PGA 校验任务',
        '已完成离线单测',
        nowIso,
        '["file:///d%3A/Projects/AW86100_SoC_SDK_V1.0.1"]',
        'CASCADE_RUN_STATUS_IDLE',
        'proj-3',
        0,
        nowIso,
      );
      stmt.run(
        'conv-ois-run-1',
        'OISCal FindBestGain 调试',
        '正在运行中',
        nowIso,
        '["file:///d%3A/Projects/OIS_Tester/OISCal_2025"]',
        'CASCADE_RUN_STATUS_RUNNING',
        'proj-2',
        1,
        nowIso,
      );
    } finally {
      sumDb.close();
    }

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-stage3-route-client', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(st), client.connect(ct)]);

    try {
      // 1) memory_recall 返回 routeSuggestions 且识别运行中项目禁止复用会话
      const recallRes = await client.callTool({
        name: 'memory_recall',
        arguments: { query: 'OISCal_2025 FindBestGain' },
      });
      const recallSc = recallRes.structuredContent as {
        routeSuggestions?: {
          confidence: string;
          safeIdleConversationId: string | null;
          ambiguityReason: string | null;
          candidates: Array<{ projectId: string; runningCount: number }>;
        };
      };
      expect(recallSc.routeSuggestions?.confidence).toBe('high');
      expect(recallSc.routeSuggestions?.candidates[0]?.projectId).toBe('proj-2');
      expect(recallSc.routeSuggestions?.candidates[0]?.runningCount).toBe(1);
      expect(recallSc.routeSuggestions?.safeIdleConversationId).toBeNull();
      expect(recallSc.routeSuggestions?.ambiguityReason).toContain('运行中会话');

      // 2) ui_route_preview 单一空闲项目高置信推荐安全空闲会话
      const previewAw = await client.callTool({
        name: 'ui_route_preview',
        arguments: { query: '继续处理 AW86100_SoC_SDK_V1.0.1 PGA 校验任务' },
      });
      const awRoute = (
        previewAw.structuredContent as {
          route: {
            confidence: string;
            safeIdleConversationId: string | null;
            candidates: Array<{ projectId: string }>;
          };
        }
      ).route;
      expect(awRoute.confidence).toBe('high');
      expect(awRoute.candidates[0]?.projectId).toBe('proj-3');
      expect(awRoute.safeIdleConversationId).toBe('conv-aw100-idle-1');

      // 3) ui_route_preview 识别双项目歧义
      const previewAmb = await client.callTool({
        name: 'ui_route_preview',
        arguments: { query: '同时查看 AW86100_SoC_SDK_V1.0.1 和 OISCal_2025 状态' },
      });
      const ambRoute = (
        previewAmb.structuredContent as {
          route: { confidence: string; safeIdleConversationId: string | null };
        }
      ).route;
      expect(ambRoute.confidence).toBe('ambiguous');
      expect(ambRoute.safeIdleConversationId).toBeNull();

      // 4) ensureTicketForConversation 拒绝为 summaries 与 brain 均不存在的伪造会话 ID 建单
      const badReport = await client.callTool({
        name: 'worker_report',
        arguments: {
          conversationId: '00000000-fake-4444-8888-doesnotexist',
          kind: 'progress',
          summary: '伪造 ID 不应入库',
        },
      });
      expect(badReport.isError).toBe(true);
      const badAsk = await client.callTool({
        name: 'worker_ask_attention',
        arguments: {
          conversationId: '00000000-fake-4444-8888-doesnotexist',
          question: '伪造 ID 不应建单',
        },
      });
      expect(badAsk.isError).toBe(true);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('unifies manual deep_audit scheduling with auto audit state, rejects multi-session guesses, and persists themeMode', async () => {
    const fx = createTestFixtureEnv();
    const nowIso = new Date().toISOString();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const stmt = sumDb.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, 5, ?, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', 'CASCADE_RUN_STATUS_IDLE', 'antigravity', 'proj-1', 'Worker', '', 0, 0, 0, ?, 0, '')`,
      );
      stmt.run('conv-man-a', '候选 A', '修改 A', nowIso, nowIso);
      stmt.run('conv-man-b', '候选 B', '修改 B', nowIso, nowIso);
    } finally {
      sumDb.close();
    }

    const createCalls: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/product.v1.ConversationService/CreateConversation')) {
        createCalls.push(body);
        return new Response(
          JSON.stringify({ conversation: { id: `conv-aud-manual-${createCalls.length}` } }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 200 });
    };

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41996',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-p3-1-deep',
      },
      fetchImpl,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-p3-1-deep', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(st), client.connect(ct)]);

    try {
      // 1) 未传 conversationId 且项目有多个候选会话时拒绝猜第一个，要求明确指定
      const multiErr = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'deep_audit', projectId: 'proj-1' },
      });
      expect(multiErr.isError).toBe(true);

      // 2) 明确指定 conv-man-b + ticketId：走统一深审引擎，写 deep_status='running' 并绑定 auditor_conversation_id
      const tkt = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '人工深审目标 B',
        goal: '验证 B 会话',
        stage: 'person/review',
      });
      const unrelated = await client.callTool({ name: 'ui_ticket_control',
        arguments: { action: 'deep_audit', ticketId: tkt.id, conversationId: 'conv-man-b' } });
      expect(unrelated.isError).toBe(true);
      srv.store.createAssignment({ projectId: 'proj-1', ticketId: tkt.id, conversationId: 'conv-man-b' });
      const triggerOk = await client.callTool({
        name: 'ui_ticket_control',
        arguments: {
          action: 'deep_audit',
          projectId: 'proj-1',
          ticketId: tkt.id,
          conversationId: 'conv-man-b',
          note: '请重点检查 B 改动',
        },
      });
      expect(triggerOk.isError).not.toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(createCalls).toHaveLength(1);
      const auditsB = srv.store.listAuditsByConversation('conv-man-b', 5);
      expect(auditsB[0]?.ticketId).toBe(tkt.id);
      expect(auditsB[0]?.deepStatus).toBe('running');
      expect(auditsB[0]?.auditorConversationId).toBe('conv-aud-manual-1');

      // 3) 已有 running 深审时并发/再次触发幂等拒绝，不重复拉起第二份审计会话
      const dupErr = await client.callTool({
        name: 'ui_ticket_control',
        arguments: {
          action: 'deep_audit',
          projectId: 'proj-1',
          ticketId: tkt.id,
          conversationId: 'conv-man-b',
        },
      });
      expect(dupErr.isError).toBe(true);
      expect(createCalls).toHaveLength(1);

      // 4) themeMode 持久化
      const themeRes = await client.callTool({
        name: 'ui_settings_control',
        arguments: { action: 'update', themeMode: 'aurora' },
      });
      expect(
        (themeRes.structuredContent as { settings: { themeMode?: string } }).settings.themeMode,
      ).toBe('aurora');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('enriches dispatch receipts without guessing and supports ui_send_message dedupeKey + enqueueOnBusy', async () => {
    const fx = createTestFixtureEnv();
    const nowIso = new Date().toISOString();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const stmt = sumDb.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, 5, ?, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', ?, 'antigravity', ?, 'Agent', '', 0, ?, 0, ?, 0, '')`,
      );
      stmt.run('conv-master-p32', 'SuperAgent 主控', '', nowIso, 'CASCADE_RUN_STATUS_RUNNING', 'outside-of-project', 1, nowIso);
      stmt.run('conv-worker-p32', 'Demo 修复 Worker 会话', '', nowIso, 'CASCADE_RUN_STATUS_IDLE', 'proj-1', 0, nowIso);
    } finally {
      sumDb.close();
    }

    const sendCalls: Array<{ conversationId: string; text: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/product.v1.ConversationService/GetConversation')) {
        const cid = String(body.conversationId ?? '');
        return new Response(
          JSON.stringify({
            conversation: {
              id: cid,
              status: cid === 'conv-master-p32' ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
            },
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        sendCalls.push({
          conversationId: String(body.cascadeId ?? body.conversationId ?? ''),
          text: String((body.items as Array<{ text?: string }>)?.[0]?.text ?? ''),
        });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41997',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-p3-2-send',
      },
      fetchImpl,
    });

    // 为工单 1 造一个明确绑定会话，为工单 2 造多会话歧义以验证不猜测
    try {
      const tktSingle = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '可确认回执工单',
        goal: '验证真实回填',
        stage: 'person/review',
      });
      const asgSingle = srv.store.upsertAssignmentForConversation({
        ticketId: tktSingle.id,
        conversationId: 'conv-worker-p32',
        projectId: 'proj-1',
        status: 'ended',
      });
      srv.store.updateTicketStage(tktSingle.id, 'person/review', asgSingle.id);
      srv.store.insertAudit({
        ticketId: tktSingle.id,
        conversationId: 'conv-worker-p32',
        auditTier: 'deep_ai',
        deepStatus: 'completed',
        verdict: 'pass_offline',
        recommendation: 'approve',
        evidence: {
          conversationId: 'conv-worker-p32',
          fileExists: true,
          totalSteps: 5,
          lastStepIndex: 5,
          modifiedFiles: [],
          commands: [],
          errors: [],
          truncatedStepsCount: 0,
          claimRisks: [],
          suggestedVerdict: 'pass_offline',
          lastAssistantReply: '已通过',
          lastUserInput: '',
        },
        notes: '[独立二审通过]',
      });

      const tktAmb = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '多会话无主绑定工单',
        goal: '验证不猜测',
        stage: 'working/active',
      });
      srv.store.upsertAssignmentForConversation({
        ticketId: tktAmb.id,
        conversationId: 'conv-amb-1',
        projectId: 'proj-1',
        status: 'running',
      });
      srv.store.upsertAssignmentForConversation({
        ticketId: tktAmb.id,
        conversationId: 'conv-amb-2',
        projectId: 'proj-1',
        status: 'running',
      });

      const masterBrainDir = path.join(fx.brainDir, 'conv-master-p32', '.system_generated', 'logs');
      fs.mkdirSync(masterBrainDir, { recursive: true });
      fs.writeFileSync(
        path.join(masterBrainDir, 'transcript.jsonl'),
        [
          {
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: nowIso,
            content: '<USER_REQUEST>\n派发任务\n</USER_REQUEST>',
          },
          {
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            tool_calls: [
              { name: 'ticket_dispatch', args: { projectId: '"proj-1"', title: '"可确认回执工单"' } },
              { name: 'ticket_dispatch', args: { projectId: '"proj-1"', title: '"多会话无主绑定工单"' } },
            ],
          },
          {
            step_index: 2,
            source: 'SYSTEM',
            type: 'GENERIC',
            status: 'DONE',
            created_at: nowIso,
            content: JSON.stringify({
              mode: 'direct_rpc',
              ticketId: tktSingle.id,
              conversationId: 'conv-worker-p32',
            }),
          },
          {
            step_index: 3,
            source: 'SYSTEM',
            type: 'GENERIC',
            status: 'DONE',
            created_at: nowIso,
            content: JSON.stringify({
              mode: 'shell_fallback',
              ticketId: tktAmb.id,
            }),
          },
          {
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            content: '已处理两次派发。',
          },
        ]
          .map((s) => JSON.stringify(s))
          .join('\n') + '\n',
        'utf8',
      );

      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'test-p3-2-backend', version: '1.0.0' }, {});
      await Promise.all([srv.mcpServer.connect(st), client.connect(ct)]);

      try {
      // 1) 回执回填：唯一归属补齐 assignmentId/sessionTitle/auditStatus；多候选绝不猜测
      const threadRes = await client.callTool({
        name: 'ui_get_conversation_thread',
        arguments: { conversationId: 'conv-master-p32' },
      });
      const threadSc = threadRes.structuredContent as {
        dispatchLinks: Array<{
          ticketId: string | null;
          assignmentId?: string | null;
          sessionTitle?: string | null;
          auditStatus?: string | null;
          targetConversationId: string | null;
          dispatchKind?: string | null;
        }>;
      };
      expect(threadSc.dispatchLinks).toHaveLength(2);
      expect(threadSc.dispatchLinks[0]).toMatchObject({
        ticketId: tktSingle.id,
        assignmentId: asgSingle.id,
        sessionTitle: 'Demo 修复 Worker 会话',
        auditStatus: 'pass_offline',
        dispatchKind: 'new',
      });
      expect(threadSc.dispatchLinks[1]).toMatchObject({
        ticketId: tktAmb.id,
        targetConversationId: null,
        dispatchKind: 'queued',
      });
      expect(threadSc.dispatchLinks[1]?.assignmentId).toBeUndefined();

      // 2) 非 auditor 角色禁止把 targetConversationId 当收件方混用
      const mixErr = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          message: '误传参数',
          targetConversationId: 'conv-worker-p32',
        },
      });
      expect(mixErr.isError).toBe(true);

      // 3) 主控忙碌 + enqueueOnBusy=true -> 真实入队 Outbox，不重复发送，相同 dedupeKey 幂等
      const busyQueued = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: 'conv-master-p32',
          role: 'superagent',
          message: '直聊同步：已补充复测用例',
          dedupeKey: 'return-sync-demo-1',
          enqueueOnBusy: true,
        },
      });
      const busySc = busyQueued.structuredContent as {
        mode: string;
        delivered: boolean;
        queued?: boolean;
        deliveryId?: string;
        deduplicated?: boolean;
      };
      expect(busySc.mode).toBe('busy');
      expect(busySc.delivered).toBe(false);
      expect(busySc.queued).toBe(true);
      expect(busySc.deliveryId).toBeTruthy();

      const outboxRow = srv.store.getBridgeDeliveryByDedupeKey('return-sync-demo-1');
      expect(outboxRow?.direction).toBe('to_commander');
      expect(outboxRow?.triggerType).toBe('direct_chat_sync');
      expect(outboxRow?.status).toBe('pending');

      const busyDup = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: 'conv-master-p32',
          role: 'superagent',
          message: '直聊同步：已补充复测用例',
          dedupeKey: 'return-sync-demo-1',
          enqueueOnBusy: true,
        },
      });
      expect(
        (busyDup.structuredContent as { deduplicated?: boolean; queued?: boolean; delivered: boolean }),
      ).toMatchObject({
        delivered: false,
        queued: true,
        deduplicated: true,
      });

      // 4) 空闲 Worker 直聊发送一次 + 同 dedupeKey 幂等不二次 SendUserCascadeMessage
      const directOk = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: 'conv-worker-p32',
          projectId: 'proj-1',
          message: '请继续补充边缘用例',
          dedupeKey: 'direct-send-1',
        },
      });
      expect(
        (directOk.structuredContent as { delivered: boolean; mode: string }),
      ).toMatchObject({
        mode: 'sent_existing',
        delivered: true,
      });
      expect(sendCalls).toHaveLength(1);

      const directDup = await client.callTool({
        name: 'ui_send_message',
        arguments: {
          conversationId: 'conv-worker-p32',
          projectId: 'proj-1',
          message: '请继续补充边缘用例',
          dedupeKey: 'direct-send-1',
        },
      });
      expect(
        (directDup.structuredContent as { delivered: boolean; deduplicated?: boolean }),
      ).toMatchObject({
        delivered: true,
        deduplicated: true,
      });
      expect(sendCalls).toHaveLength(1);
    } finally {
      await client.close();
    }
    } finally {
      await srv.close();
    }
  });

  it('routes deep_ai revise back to original worker with bounded rounds, escalates on cap/invalid target, and keeps non-revise out of loop', async () => {
    const fx = createTestFixtureEnv();
    const nowIso = new Date().toISOString();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const stmt = sumDb.prepare(
        `INSERT INTO conversation_summaries
         (conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, source, project_id, agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, last_user_input_time, last_user_input_step_index, group_id)
         VALUES (?, ?, ?, 6, ?, '["file:///d%3A/Projects/DemoGroup/DemoProject"]', 'CASCADE_RUN_STATUS_IDLE', 'antigravity', ?, 'Worker', '', 0, 0, 0, ?, 0, '')`,
      );
      stmt.run('conv-master-rev', 'SuperAgent Master', '', nowIso, 'outside-of-project', nowIso);
      stmt.run('conv-w-rev-ok', 'Demo 整改测试会话', '已尝试修复', nowIso, 'proj-1', nowIso);
    } finally {
      sumDb.close();
    }

    const txDir = path.join(fx.brainDir, 'conv-w-rev-ok', '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '<USER_REQUEST>\n实现校验逻辑\n</USER_REQUEST>',
      }) + '\n',
      'utf8',
    );

    const deliveredMsgs: Array<{ conversationId: string; text: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(
          JSON.stringify({
            conversation: { id: body.conversationId, status: 'CASCADE_RUN_STATUS_IDLE' },
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        deliveredMsgs.push({
          conversationId: String(body.cascadeId ?? body.conversationId ?? ''),
          text: String((body.items as Array<{ text?: string }>)?.[0]?.text ?? ''),
        });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    const serverOpts = {
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41998',
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-p3-3-rev',
      },
      fetchImpl,
    };

    let srv = createSuperAgentServer(serverOpts);
    try {
      const tkt = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '验证 P3-3 退回整改闭环',
        goal: '实现并测试校验',
        stage: 'person/review',
      });
      srv.store.upsertAssignmentForConversation({
        ticketId: tkt.id,
        conversationId: 'conv-w-rev-ok',
        projectId: 'proj-1',
        status: 'ended',
      });

      const [ct1, st1] = InMemoryTransport.createLinkedPair();
      const c1 = new Client({ name: 'test-p3-3-a', version: '1.0.0' }, {});
      await Promise.all([srv.mcpServer.connect(st1), c1.connect(ct1)]);

      // 设置 maxAutoReviseRounds=1 + masterConversationId
      const setRes = await c1.callTool({
        name: 'ui_settings_control',
        arguments: {
          action: 'update',
          masterConversationId: 'conv-master-rev',
          maxAutoReviseRounds: 1,
        },
      });
      expect(
        (setRes.structuredContent as { settings: { maxAutoReviseRounds?: number } }).settings
          .maxAutoReviseRounds,
      ).toBe(1);

      // 1) 非 deep_ai(manual_rule) 不触发 audit_revise
      const manualRule = await c1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ticketId: tkt.id,
          conversationId: 'conv-w-rev-ok',
          notes: '规则检查',
        },
      });
      expect((manualRule.structuredContent as { reviseDelivery?: unknown }).reviseDelivery).toBeUndefined();

      // 2) deep_ai + recommendation='revise' (第 1/1 轮) -> 自动投递结构化 findings 给原 Worker，且可从 live-state/detail 查到 reviseStatus
      const reviseRequest = {
        name: 'ticket_audit_evidence',
        arguments: {
          ticketId: tkt.id,
          conversationId: 'conv-w-rev-ok',
          verdict: 'incomplete',
          recommendation: 'revise',
          requirementSummary: '缺少边界单测',
          findings: [
            {
              severity: 'high',
              title: '未覆盖空字符串校验',
              filePath: 'src/validator.ts',
              evidence: 'vitest 输出未见空串测试',
              recommendation: '补充 empty string 用例后重新跑 test',
            },
          ],
          notes: '请补单测后再审',
        },
      };
      const rev1 = await c1.callTool(reviseRequest);
      const beforeRetry = srv.store.listAuditsByTicket(tkt.id, 50).length;
      const sentBeforeRetry = deliveredMsgs.length;
      const duplicate = await c1.callTool(reviseRequest);
      expect(duplicate.structuredContent).toMatchObject({ deduplicated: true });
      expect(srv.store.listAuditsByTicket(tkt.id, 50)).toHaveLength(beforeRetry);
      expect(deliveredMsgs).toHaveLength(sentBeforeRetry);
      const rev1Sc = rev1.structuredContent as {
        audit: { id: string };
        reviseDelivery?: { deliveryId: string; status: string; delivered: boolean; round: number; maxRounds: number };
      };
      expect(rev1Sc.reviseDelivery).toMatchObject({
        status: 'sent',
        delivered: true,
        round: 1,
        maxRounds: 1,
      });
      const workerReviseMsg = deliveredMsgs.find((m) => m.conversationId === 'conv-w-rev-ok');
      expect(workerReviseMsg?.text).toContain('第 1/1 轮');
      expect(workerReviseMsg?.text).toContain('未覆盖空字符串校验');
      expect(workerReviseMsg?.text).toContain('src/validator.ts');

      const liveRes = await c1.callTool({ name: 'ui_get_live_state', arguments: {} });
      const liveCard = (
        liveRes.structuredContent as {
          projects: Array<{ project: { id: string }; reviseStatus?: { status: string; round: number } }>;
        }
      ).projects.find((p) => p.project.id === 'proj-1');
      expect(liveCard?.reviseStatus).toMatchObject({ status: 'sent', round: 1 });

      const detRes = await c1.callTool({
        name: 'ui_get_ticket_detail',
        arguments: { ticketId: tkt.id, conversationId: 'conv-w-rev-ok' },
      });
      expect(
        (detRes.structuredContent as { reviseStatus?: { status: string; round: number } }).reviseStatus,
      ).toMatchObject({ status: 'sent', round: 1 });

      // 对同一条 audit_revise 执行 ui_bridge_control(retry) 不应增加轮次计数
      expect((await c1.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'retry', deliveryId: rev1Sc.reviseDelivery!.deliveryId },
      })).isError).toBe(true);

      await c1.close();
      await srv.close();

      // 3) 重启恢复后第 2 次仍给 revise -> 超过 maxAutoReviseRounds=1，停止自动退回并升级为 person/attention
      srv = createSuperAgentServer(serverOpts);
      const [ct2, st2] = InMemoryTransport.createLinkedPair();
      const c2 = new Client({ name: 'test-p3-3-b', version: '1.0.0' }, {});
      await Promise.all([srv.mcpServer.connect(st2), c2.connect(ct2)]);

      const rev2 = await c2.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ticketId: tkt.id,
          conversationId: 'conv-w-rev-ok',
          verdict: 'contradiction',
          recommendation: 'revise',
          requirementSummary: '依然失败',
          notes: '第 2 次仍未通过',
        },
      });
      const rev2Sc = rev2.structuredContent as {
        reviseDelivery?: unknown;
        reviseEscalation?: { escalated: boolean; reason: string; round: number; maxRounds: number };
      };
      expect(rev2Sc.reviseDelivery).toBeUndefined();
      expect(rev2Sc.reviseEscalation).toMatchObject({
        escalated: true,
        reason: 'max_revise_rounds_reached',
        round: 1,
        maxRounds: 1,
      });
      expect(srv.store.getTicket(tkt.id)?.stage).toBe('person/attention');

      // 4) 原会话不存在或失效时直接升级 attention 且不写 Outbox
      const badRev = await c2.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: '00000000-missing-worker-9999',
          verdict: 'incomplete',
          recommendation: 'revise',
          notes: '目标会话已失效',
        },
      });
      expect(
        (badRev.structuredContent as { reviseEscalation?: { escalated: boolean; reason: string } })
          .reviseEscalation,
      ).toMatchObject({
        escalated: true,
        reason: 'target_conversation_invalid',
      });

      // 5) recommendation='approve' 或 'needs_human' 不入 audit_revise，且保持 person/review 待人工放行
      const tktApp = srv.store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoProject',
        title: '放行保留人工确认工单',
        goal: 'approve 不跳过人工确认',
        stage: 'person/review',
      });
      const mismatch = await c2.callTool({ name: 'ticket_audit_evidence',
        arguments: { ticketId: tktApp.id, conversationId: 'conv-w-rev-ok', recommendation: 'approve' } });
      expect(mismatch.isError).toBe(true);
      srv.store.upsertAssignmentForConversation({ ticketId: tktApp.id, conversationId: 'conv-w-rev-ok', projectId: 'proj-1' });
      const appRes = await c2.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ticketId: tktApp.id,
          conversationId: 'conv-w-rev-ok',
          verdict: 'pass_offline',
          recommendation: 'approve',
          requirementSummary: '全部通过',
          notes: '建议放行',
        },
      });
      expect((appRes.structuredContent as { reviseDelivery?: unknown }).reviseDelivery).toBeUndefined();
      expect(srv.store.getTicket(tktApp.id)?.stage).toBe('person/review');

      await c2.close();
    } finally {
      await srv.close();
    }
  });

  it('passes unread results to both rebuilt and cached watcher ticks', async () => {
    const fx = createTestFixtureEnv();
    const loop = vi.spyOn(watcher, 'createWatcherLoop');
    const srv = createSuperAgentServer({...fx,env:{},enableBackgroundWatcher:true,watcherPollIntervalMs:60000});
    try {
      const controller = loop.mock.results[0]!.value as watcher.WatcherLoopController;
      srv.store.raw.prepare(`INSERT INTO text_results
        (id,project_id,project_name,conversation_id,step,title,excerpt,body,finished_at,needs_action)
        VALUES('report','proj-1','demo','conv-test',1,'t','e','b',?,0)`).run(new Date().toISOString());
      resetIoMetrics();
      expect((await controller.runOnce()).liveState?.textInbox?.unread).toBe(1);
      expect((await controller.runOnce()).liveState?.textInbox?.unread).toBe(1);
      expect(getIoMetricsSnapshot().counters.watcherSharedLiveHits).toBe(1);
    } finally {
      loop.mockRestore();
      await srv.close();
    }
  });

  it('hits shared LiveState cache on unchanged consecutive polls, invalidates on mutations, and exposes ioMetrics on ui_bridge_control', async () => {
    const fx = createTestFixtureEnv();
    const sumDb = new DatabaseSync(fx.summariesDbPath);
    sumDb.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', not_fully_idle = 0");
    sumDb.close();

    const srv = createSuperAgentServer({
      dataDir: fx.dataDir,
      projectsDir: fx.projectsDir,
      summariesDbPath: fx.summariesDbPath,
      brainDir: fx.brainDir,
      daemonDir: fx.daemonDir,
      codexMemoriesV2Dir: fx.codexMemoriesV2Dir,
      env: {},
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'io-cache-test', version: '1.0.0' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);

    try {
      resetIoMetrics();
      await client.callTool({ name: 'ui_get_live_state', arguments: { viewHint: 'global' } });
      expect(getIoMetricsSnapshot().counters.liveStateBuilds).toBe(1);
      expect(getIoMetricsSnapshot().counters.liveStateCacheHits).toBe(0);

      // 第二次短时间拉取直接命中共享 LiveState 缓存（零二次构表）
      const second = await client.callTool({ name: 'ui_get_live_state', arguments: { viewHint: 'aux_pane' } });
      expect(getIoMetricsSnapshot().counters.liveStateBuilds).toBe(1);
      expect(getIoMetricsSnapshot().counters.liveStateCacheHits).toBe(1);
      expect((second.structuredContent as { viewHint?: string }).viewHint).toBe('aux_pane');

      // open_deck 也可复用已计算的 baseLive
      const openDeck = await client.callTool({ name: 'open_deck', arguments: {} });
      expect(getIoMetricsSnapshot().counters.liveStateBuilds).toBe(1);
      expect(getIoMetricsSnapshot().counters.liveStateCacheHits).toBe(2);
      expect((openDeck.structuredContent as { viewHint?: string }).viewHint).toBeUndefined();

      await client.callTool({ name: 'ui_get_live_state', arguments: { forceRefresh: true } });
      expect(getIoMetricsSnapshot().counters.liveStateBuilds).toBe(2);

      // 业务写入使共享缓存立即失效，下一次轮询重新计算
      await client.callTool({
        name: 'ui_memory_control',
        arguments: { action: 'save', projectId: 'proj-1', content: '新关键事实使缓存失效' },
      });
      await client.callTool({ name: 'ui_get_live_state', arguments: { viewHint: 'global' } });
      expect(getIoMetricsSnapshot().counters.liveStateBuilds).toBe(3);

      // ui_bridge_control 返回轻量化进程级 ioMetrics 诊断信息
      const bridgeRes = await client.callTool({
        name: 'ui_bridge_control',
        arguments: { action: 'status' },
      });
      const sc = bridgeRes.structuredContent as {
        ioMetrics?: { counters?: { liveStateBuilds?: number; liveStateCacheHits?: number } };
      };
      expect(sc.ioMetrics?.counters?.liveStateBuilds).toBe(3);
      expect(sc.ioMetrics?.counters?.liveStateCacheHits).toBe(2);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('validates local action ops on ui_text_results and ui_media_review without invalidating cache', async () => {
    const fx = createTestFixtureEnv();
    const file = path.join(fx.root, 'deleted.mp4');
    fs.writeFileSync(file, Buffer.from('0000001866747970', 'hex'));
    const resultId = 'b'.repeat(64);
    const srv = createSuperAgentServer({ ...fx, env: {} });
    srv.store.raw.prepare(`INSERT INTO text_results
      (id,project_id,project_name,conversation_id,step,title,excerpt,body,finished_at,needs_action)
      VALUES(?,'proj-1','Demo','conv-1',1,'结果','摘要',?,?,0)`)
      .run(resultId, '视频：' + pathToFileURL(file).href, new Date().toISOString());
    srv.store.setMetaValue('report_files:' + resultId, JSON.stringify([{
      fingerprint: 'c'.repeat(64),
      bytes: 999,
      modifiedMs: Date.now(),
    }]));

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'local-ops', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const missingOp = await client.callTool({ name: 'ui_text_results', arguments: { action: 'local', id: resultId, index: 0 } });
      expect(missingOp.isError).toBe(true);
      const changed = await client.callTool({ name: 'ui_text_results', arguments: { action: 'local', id: resultId, index: 0, op: 'copy_file' } });
      expect(changed.isError).toBe(true);
      expect((changed.content as Array<{ text?: string }>)?.[0]?.text).toContain('原报告附件已变化');
      const missingMediaOp = await client.callTool({
        name: 'ui_media_review',
        arguments: { action: 'local', id: '00000000-0000-4000-8000-000000000001' },
      });
      expect(missingMediaOp.isError).toBe(true);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('supports dossier, doc preview, deliverableReviews writeback, and non-truncated fullMessageId loading', async () => {
    const fx = createTestFixtureEnv();
    fs.writeFileSync(path.join(fx.projectsDir, 'proj-1.json'), JSON.stringify({
      id: 'proj-1',
      name: 'Demo',
      projectResources: { resources: [{ folderUri: fx.root }] },
    }));
    const docFile = path.join(fx.root, 'report.md');
    fs.writeFileSync(docFile, '# 交付说明\n全部完成。', 'utf8');
    const longBody = '详'.repeat(2800) + `\n文档：${pathToFileURL(docFile).href}`;
    const resultId = 'd'.repeat(64);
    const convId = 'conv-full-msg';
    const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: new Date().toISOString(),
        content: longBody,
      }) + '\n',
    );
    const srv = createSuperAgentServer({ ...fx, env: {} });
    const ticket = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: '交付', goal: 'doc' });
    srv.store.createAssignment({ ticketId: ticket.id, conversationId: convId, projectId: 'proj-1', status: 'idle' });
    srv.store.raw.prepare(`INSERT INTO text_results
      (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action)
      VALUES(?,'proj-1','Demo',?,?,1,'交付','摘要',?,?,0)`).run(resultId, convId, ticket.id, longBody, new Date().toISOString());

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'dossier', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const threadRes = await client.callTool({ name: 'ui_get_conversation_thread', arguments: { conversationId: convId } });
      const msg = (threadRes.structuredContent as { messages: Array<{ truncated?: boolean; totalChars?: number; text: string }> }).messages[0]!;
      expect(msg.truncated).toBe(true);
      expect(msg.totalChars).toBeGreaterThan(2400);
      expect(msg.text.length).toBe(2400);

      const fullRes = await client.callTool({ name: 'ui_get_conversation_thread', arguments: { conversationId: convId, fullMessageId: 'a-1' } });
      const fullMsg = (fullRes.structuredContent as { fullMessage?: { text: string } }).fullMessage;
      expect(fullMsg?.text).toBe(longBody);

      await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId,
          ticketId: ticket.id,
          verdict: 'pass_with_pending',
          recommendation: 'revise',
          resultId,
          deliverableReviews: [{
            targetKey: 'image:0:hero.png',
            targetName: 'hero.png',
            kind: 'image',
            sceneType: 'character',
            status: 'defect',
            summary: '左手多指',
            issues: [{ severity: 'high', location: '左手', detail: '6根手指' }],
          }],
          notifyMaster: false,
        },
      });

      const dossierRes = await client.callTool({ name: 'ui_text_results', arguments: { action: 'dossier', id: resultId } });
      const dossier = (dossierRes.structuredContent as {
        dossier?: {
          deliverables: Array<{ kind: string; name: string }>;
          deliverableReviews: Array<{ status: string; targetName: string }>;
        };
      }).dossier;
      expect(dossier?.deliverables.some((d) => d.kind === 'document' && d.name === 'report.md')).toBe(true);
      expect(dossier?.deliverableReviews[0]).toMatchObject({ status: 'defect', targetName: 'hero.png' });

      const docRes = await client.callTool({ name: 'ui_text_results', arguments: { action: 'read_doc', id: resultId, docIndex: 0 } });
      expect((docRes.structuredContent as { docPreview?: { text: string } }).docPreview?.text).toContain('全部完成');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('supports ui_text_results decide approve (no wake) and reject (requires note, sends feedback)', async () => {
    const fx = createTestFixtureEnv();
    const summariesDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const insertConv = summariesDb.prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
        ) VALUES (?, ?, '', 2, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
      );
      const nowStr = new Date().toISOString();
      insertConv.run('conv-free', '自由对话', nowStr, nowStr);
      insertConv.run('conv-tkt', '受管工单对话', nowStr, nowStr);
    } finally {
      summariesDb.close();
    }

    const sendCalls: Array<{ url: string; body: string }> = [];
    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const urlStr = String(url ?? '');
      if (urlStr.includes('SendUserCascadeMessage')) {
        sendCalls.push({ url: urlStr, body: String(init?.body ?? '') });
      }
      return new Response('{}', { status: 200 });
    });
    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const freeId = 'c'.repeat(64);
    const tktResultId = 'd'.repeat(64);
    const ticket = srv.store.createTicket({
      projectId: 'proj-1',
      projectName: 'Demo',
      title: '验收拍板测试',
      goal: 'verify decide',
    });
    srv.store.updateTicketStage(ticket.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: 'conv-tkt' });

    srv.store.raw.prepare(`INSERT INTO text_results
      (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action)
      VALUES(?,'proj-1','Demo','conv-free',NULL,1,'自由方案','摘要','请选 A 还是 B？',?,1)`)
      .run(freeId, new Date().toISOString());
    srv.store.raw.prepare(`INSERT INTO text_results
      (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action)
      VALUES(?,'proj-1','Demo','conv-tkt',?,1,'工单交付','摘要','已完成待验收',?,1)`)
      .run(tktResultId, ticket.id, new Date().toISOString());

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'decide-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      // 自由对话 approve：仅标已通过/已阅/needs_action=0，绝不发送消息唤醒原会话
      const freeApprove = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: freeId, decision: 'approve' },
      });
      expect(freeApprove.isError).toBeUndefined();
      expect(sendCalls).toHaveLength(0);
      const freeRow = srv.store.raw.prepare('SELECT decision, read_at, needs_action FROM text_results WHERE id=?').get(freeId) as {
        decision: string; read_at: string | null; needs_action: number;
      };
      expect(freeRow.decision).toBe('approved');
      expect(freeRow.read_at).toBeTruthy();
      expect(freeRow.needs_action).toBe(0);

      // reject 缺理由必须报错且不发消息
      const missingReason = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: freeId, decision: 'reject', note: '   ' },
      });
      expect(missingReason.isError).toBe(true);
      expect((missingReason.content as Array<{ text?: string }>)?.[0]?.text).toContain('评语和理由');
      expect(sendCalls).toHaveLength(0);

      // 自由对话 reject 带理由：发送退回消息并写入 rejected 与理由
      const freeReject = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: freeId, decision: 'reject', note: '请改用双面 FPC 方案 B' },
      });
      expect(freeReject.isError).toBeUndefined();
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.body ?? '').toContain('请改用双面 FPC 方案 B');
      const freeAfterReject = srv.store.raw.prepare('SELECT decision, decision_note FROM text_results WHERE id=?').get(freeId) as {
        decision: string; decision_note: string;
      };
      expect(freeAfterReject).toMatchObject({ decision: 'rejected', decision_note: '请改用双面 FPC 方案 B' });

      // 受管工单 reject：发回原 Worker 并将工单回到 working/active
      sendCalls.length = 0;
      const tktReject = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: tktResultId, decision: 'reject', note: '补充真机测试截图' },
      });
      expect(tktReject.isError).toBeUndefined();
      expect(sendCalls).toHaveLength(1);
      expect(sendCalls[0]?.body ?? '').toContain('补充真机测试截图');
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('working/active');

      // 受管工单 approve：置 completed 且不唤醒原 Worker
      sendCalls.length = 0;
      const tktApprove = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: tktResultId, decision: 'approve' },
      });
      expect(tktApprove.isError).toBeUndefined();
      expect(sendCalls).toHaveLength(0);
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('completed');

      // H3: 已完成工单禁止直接退回唤醒 Worker
      sendCalls.length = 0;
      const rejectClosed = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: tktResultId, decision: 'reject', note: '完成后尝试直接退回' },
      });
      expect(rejectClosed.isError).toBe(true);
      expect((rejectClosed.content as Array<{ text?: string }>)?.[0]?.text).toContain('终态');
      expect(sendCalls).toHaveLength(0);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('blocks media-pending & historical approvals (H1/H2), locks visual_unavailable & dedupes audits (H5), and streams >64k message slices (M7)', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-h125';
    const summariesDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const nowStr = new Date().toISOString();
      summariesDb.prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
        ) VALUES (?, 'H125', '', 6, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
      ).run(convId, nowStr, nowStr);
    } finally {
      summariesDb.close();
    }
    const huge = '甲'.repeat(70_000);
    const txDir = path.join(fx.brainDir, convId, '.system_generated', 'logs');
    fs.mkdirSync(txDir, { recursive: true });
    fs.writeFileSync(
      path.join(txDir, 'transcript.jsonl'),
      JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date().toISOString(), content: huge }) + '\n',
    );

    const srv = createSuperAgentServer({ ...fx, env: {} });
    const ticket = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'H125工单', goal: 'guard' });
    srv.store.updateTicketStage(ticket.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convId });
    const att = srv.store.createAttention({ ticketId: ticket.id, conversationId: convId, question: '待确认', options: [] });
    const step1Id = '1'.repeat(64);
    const step3Id = '3'.repeat(64);
    const nowIso = new Date().toISOString();
    const ins = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    ins.run(step1Id, 'proj-1', 'Demo', convId, ticket.id, 1, '第1轮', '摘要1', '正文1', nowIso, 1);
    ins.run(step3Id, 'proj-1', 'Demo', convId, ticket.id, 3, '第3轮', '摘要3', '正文3', nowIso, 1);

    // 写入一条 pending 正式媒体审核
    srv.store.raw.prepare(
      `INSERT INTO media_reviews (id,ticket_id,conversation_id,project_id,file_path,fingerprint,title,mime,bytes,version,state,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run('00000000-0000-4000-8000-000000000099', ticket.id, convId, 'proj-1', path.join(fx.root, 'a.png'), 'f'.repeat(64), 'a.png', 'image/png', 10, 1, 'pending', nowIso);

    // 预置 visual_unavailable 记录
    srv.store.upsertDeliverableReviews([{
      resultId: step3Id,
      ticketId: ticket.id,
      conversationId: convId,
      targetKey: 'image:0:hero.png',
      targetName: 'hero.png',
      kind: 'image',
      sceneType: 'character',
      status: 'visual_unavailable',
      summary: '未授权路径',
      issues: [],
      model: 'flash',
      auditorConversationId: null,
    }]);

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'h125-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      // H1: 有待审正式媒体时交付验收台不得直接批准结束工单，attention 保持 pending
      const blockedByMedia = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: step3Id, decision: 'approve' },
      });
      expect(blockedByMedia.isError).toBe(true);
      expect((blockedByMedia.content as Array<{ text?: string }>)?.[0]?.text).toContain('待审图片和视频');
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('person/review');
      expect(srv.store.getAttention(att.id)?.status).toBe('pending');

      // 移除待审媒体后验证 H2: 历史报告（step 1）不得关闭工单或误批 step 3
      srv.store.raw.prepare("UPDATE media_reviews SET state='approved' WHERE ticket_id=?").run(ticket.id);
      const histApprove = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: step1Id, decision: 'approve' },
      });
      expect(histApprove.isError).toBe(true);
      expect((histApprove.content as Array<{ text?: string }>)?.[0]?.text).toContain('历史轮次');
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('person/review');
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(step3Id) as { decision: string | null }).decision).toBeNull();

      // H5: 禁止将 visual_unavailable 伪造覆写为 pass，且无 auditorConversationId 的重复提交必须去重
      const auditArgs = {
        conversationId: convId,
        ticketId: ticket.id,
        verdict: 'pass_offline',
        recommendation: 'approve',
        resultId: step3Id,
        notes: '尝试覆写',
        deliverableReviews: [{
          targetKey: 'image:0:hero.png',
          targetName: 'hero.png',
          kind: 'image',
          sceneType: 'character',
          status: 'pass',
          summary: '假称已看图',
          issues: [],
        }],
        notifyMaster: false,
      };
      await client.callTool({ name: 'ticket_audit_evidence', arguments: auditArgs });
      const reviews = srv.store.listDeliverableReviewsByResult(step3Id);
      expect(reviews.find((r) => r.targetKey === 'image:0:hero.png')?.status).toBe('visual_unavailable');

      const auditsAfterFirst = srv.store.listAuditsByConversation(convId, 10).length;
      const dupRes = await client.callTool({ name: 'ticket_audit_evidence', arguments: auditArgs });
      expect((dupRes.structuredContent as { deduplicated?: boolean }).deduplicated).toBe(true);
      expect(srv.store.listAuditsByConversation(convId, 10).length).toBe(auditsAfterFirst);

      // M7: 70,000 字长消息流式分片读取不发生二次静默截断
      const p1 = (await client.callTool({
        name: 'ui_get_conversation_thread',
        arguments: { conversationId: convId, fullMessageId: 'a-5', fullMessageOffset: 0 },
      })).structuredContent as { fullMessage: { text: string; nextOffset: number; truncated: boolean; totalChars: number } };
      expect(p1.fullMessage.truncated).toBe(true);
      expect(p1.fullMessage.totalChars).toBe(70_000);
      expect(p1.fullMessage.text.length).toBe(64_000);

      const p2 = (await client.callTool({
        name: 'ui_get_conversation_thread',
        arguments: { conversationId: convId, fullMessageId: 'a-5', fullMessageOffset: p1.fullMessage.nextOffset },
      })).structuredContent as { fullMessage: { text: string; nextOffset: number; truncated: boolean; totalChars: number } };
      expect(p2.fullMessage.truncated).toBe(false);
      expect(p1.fullMessage.text + p2.fullMessage.text).toBe(huge);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('R1: blocks approving older assignment step 3 when activeAssignment is B step 1 and avoids cross-assignment ack', async () => {
    const fx = createTestFixtureEnv();
    const convA = 'conv-r1-a';
    const convB = 'conv-r1-b';
    const nowStr = new Date().toISOString();
    const summariesDb = new DatabaseSync(fx.summariesDbPath);
    try {
      const ins = summariesDb.prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
          status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
        ) VALUES (?, ?, '', ?, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
      );
      ins.run(convA, '旧会话A', 4, nowStr, nowStr);
      ins.run(convB, '当前会话B', 2, nowStr, nowStr);
    } finally {
      summariesDb.close();
    }
    const srv = createSuperAgentServer({ ...fx, env: {} });
    const ticket = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'R1工单', goal: 'r1' });
    srv.store.updateTicketStage(ticket.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convA });
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convB });
    const att = srv.store.createAttention({ ticketId: ticket.id, conversationId: convB, question: '请确认B', options: [] });
    const a1 = 'a'.repeat(63) + '1';
    const a3 = 'a'.repeat(63) + '3';
    const b1 = 'b'.repeat(63) + '1';
    const insRes = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    insRes.run(a1, 'proj-1', 'Demo', convA, ticket.id, 1, 'A1', 's', 'body', nowStr, 1);
    insRes.run(a3, 'proj-1', 'Demo', convA, ticket.id, 3, 'A3', 's', 'body', nowStr, 1);
    insRes.run(b1, 'proj-1', 'Demo', convB, ticket.id, 1, 'B1', 's', 'body', nowStr, 1);

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'r1-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const dA = ((await client.callTool({ name: 'ui_text_results', arguments: { action: 'dossier', id: a3 } })).structuredContent as { dossier: { isLatestTicketDelivery: boolean } }).dossier;
      const dB = ((await client.callTool({ name: 'ui_text_results', arguments: { action: 'dossier', id: b1 } })).structuredContent as { dossier: { isLatestTicketDelivery: boolean } }).dossier;
      expect(dA.isLatestTicketDelivery).toBe(false);
      expect(dB.isLatestTicketDelivery).toBe(true);

      const rej = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: a3, decision: 'approve' } });
      expect(rej.isError).toBe(true);
      expect((rej.content as Array<{ text?: string }>)?.[0]?.text).toContain('历史执行会话');

      const rowB = srv.store.raw.prepare('SELECT read_at, needs_action FROM text_results WHERE id=?').get(b1) as { read_at: string | null; needs_action: number };
      expect(rowB.read_at).toBeNull();
      expect(rowB.needs_action).toBe(1);
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('person/review');
      expect(srv.store.getAttention(att.id)?.status).toBe('pending');
      expect(srv.store.getMetaValue('ack_conv:' + convA)).toBeNull();
      expect(srv.store.getMetaValue('ack_conv:' + convB)).toBeNull();

      // 批准当前有效会话 B Step 1 时不得批量确认旧会话 A 或清空 A 的未读报告
      const okB = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: b1, decision: 'approve' } });
      expect(okB.isError).toBeUndefined();
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('completed');
      expect(srv.store.getMetaValue('ack_conv:' + convA)).toBeNull();
      const rowA3 = srv.store.raw.prepare('SELECT read_at FROM text_results WHERE id=?').get(a3) as { read_at: string | null };
      expect(rowA3.read_at).toBeNull();
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('R2: aborts reject when step 5 arrives during GetConversation and blocks resend on uncertain delivery', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-r2';
    const baseMs = Date.now() - 10_000;
    const baseIso = new Date(baseMs).toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, 'R2', '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    ).run(convId, baseIso, baseIso);
    sdb.close();

    let sendCalls = 0;
    let simulateStep5 = true;
    let simulate500 = false;
    const step3Id = 'c'.repeat(63) + '3';
    const step5Id = 'c'.repeat(63) + '5';
    let srvRef!: ReturnType<typeof createSuperAgentServer>;
    let ticketId = '';
    const fetchMock = vi.fn(async (url: unknown) => {
      const u = String(url ?? '');
      if (u.includes('GetConversation')) {
        if (simulateStep5) {
          simulateStep5 = false;
          const laterIso = new Date(baseMs + 5000).toISOString();
          const wdb = new DatabaseSync(fx.summariesDbPath);
          wdb.prepare('UPDATE conversation_summaries SET step_count=6, last_modified_time=? WHERE conversation_id=?').run(laterIso, convId);
          wdb.close();
          srvRef.store.raw.prepare(
            'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          ).run(step5Id, 'proj-1', 'Demo', convId, ticketId, 5, 'Step5', 's', 'b', laterIso, 1);
        }
        return new Response(JSON.stringify({ conversation: { status: 'CASCADE_RUN_STATUS_IDLE' } }), { status: 200 });
      }
      if (u.includes('SendUserCascadeMessage')) {
        sendCalls += 1;
        if (simulate500) return new Response('err', { status: 500 });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    srvRef = srv;
    const ticket = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'R2工单', goal: 'r2' });
    ticketId = ticket.id;
    srv.store.updateTicketStage(ticket.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convId });
    srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ).run(step3Id, 'proj-1', 'Demo', convId, ticket.id, 3, 'Step3', 's', 'b', baseIso, 1);

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'r2-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const raced = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: step3Id, decision: 'reject', note: '退回第3步' },
      });
      expect(raced.isError).toBe(true);
      expect(sendCalls).toBe(0);
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(step3Id) as { decision: string | null }).decision).toBeNull();
      expect(srv.store.getTicket(ticket.id)?.stage).toBe('person/review');

      // 模拟送达状态未知（500）：不标 rejected 且重复调用不重发
      simulate500 = true;
      const unc1 = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: step5Id, decision: 'reject', note: '退回第5步' },
      });
      expect(unc1.isError).toBe(true);
      expect((unc1.content as Array<{ text?: string }>)?.[0]?.text).toContain('未知');
      expect(sendCalls).toBe(1);
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(step5Id) as { decision: string | null }).decision).toBeNull();

      const unc2 = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'decide', id: step5Id, decision: 'reject', note: '退回第5步' },
      });
      expect(unc2.isError).toBe(true);
      expect(sendCalls).toBe(1);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('R3: enforces audit run identity, blocks batchless visual pass, rejects cross-report/stale/failed runs, and dedupes atomically', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-r3';
    const nowStr = new Date().toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, 'R3', '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    ).run(convId, nowStr, nowStr);
    sdb.close();

    const srv = createSuperAgentServer({ ...fx, env: {} });
    const ticket = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'R3工单', goal: 'r3' });
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convId });
    const resA = '1'.repeat(63) + 'a';
    const resB = '2'.repeat(63) + 'b';
    const insRes = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    insRes.run(resA, 'proj-1', 'Demo', convId, ticket.id, 1, '报告A', 's', 'b', nowStr, 0);
    insRes.run(resB, 'proj-1', 'Demo', convId, ticket.id, 3, '报告B', 's', 'b', nowStr, 0);

    const makeStub = (id: string, deepStatus: 'running' | 'failed') =>
      srv.store.insertAudit({
        id,
        ticketId: ticket.id,
        conversationId: convId,
        verdict: 'incomplete',
        notes: id,
        auditTier: 'manual_rule',
        deepStatus,
        evidence: {
          conversationId: convId, fileExists: false, totalSteps: 0, lastStepIndex: 1,
          commands: [], modifiedFiles: [], errors: [], truncatedStepsCount: 0,
          lastUserInput: '', lastAssistantReply: '', claimRisks: [], suggestedVerdict: 'incomplete',
        },
      });
    const seedRun = (runId: string, stubId: string, runSeq: number, resultId: string, preparedTargets: Array<{ key: string; name: string; kind: 'image'; fingerprint: null }>) => {
      srv.store.setMetaValue('audit_run_id:' + runId, JSON.stringify({
        auditRunId: runId, stubAuditId: stubId, runSeq, projectId: 'proj-1', ticketId: ticket.id,
        conversationId: convId, resultId, model: 'flash', createdAt: nowStr,
        preparedTargets, preparedKeys: preparedTargets.map((p) => p.key), unavailableTargets: [],
      }));
    };

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'r3-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      // 1) 无批次提交视觉 pass 禁止写为 pass
      await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId, ticketId: ticket.id, resultId: resA,
          verdict: 'pass_offline', recommendation: 'approve', notes: '无批次尝试',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: 'ok', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(srv.store.listDeliverableReviewsByResult(resA)[0]?.status).toBe('visual_unavailable');

      // 准备批次 1（绑定报告 A，runSeq=1）、批次 2（绑定报告 A，runSeq=2）、失败批次 F（runSeq=3）
      makeStub('aud_stub_1', 'running');
      makeStub('aud_stub_2', 'running');
      makeStub('aud_stub_f', 'failed');
      seedRun('run_1', 'aud_stub_1', 1, resA, [{ key: 'image:0:hero.png', name: 'hero.png', kind: 'image', fingerprint: null }]);
      seedRun('run_2', 'aud_stub_2', 2, resA, [{ key: 'image:0:hero.png', name: 'hero.png', kind: 'image', fingerprint: null }]);
      seedRun('run_f', 'aud_stub_f', 3, resA, [{ key: 'image:0:hero.png', name: 'hero.png', kind: 'image', fingerprint: null }]);

      // 2) 用 A 的批次 run_1 回传报告 B 必须拒绝
      const cross = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId, ticketId: ticket.id, auditRunId: 'run_1', resultId: resB,
          verdict: 'pass_offline', recommendation: 'approve', notes: '跨报告',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: 'ok', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(cross.isError).toBe(true);
      expect(srv.store.listDeliverableReviewsByResult(resB)).toHaveLength(0);

      // 3) 相同批次 run_2 重复提交两次（仅落 1 条），且不得误完成仍 running 的 aud_stub_1
      const payload2 = {
        conversationId: convId, ticketId: ticket.id, auditRunId: 'run_2', resultId: resA,
        verdict: 'pass_offline', recommendation: 'approve', notes: '同内容结论',
        deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: '视觉通过', issues: [] }],
        notifyMaster: false,
      };
      const first2 = await client.callTool({ name: 'ticket_audit_evidence', arguments: payload2 });
      expect(first2.isError).toBeUndefined();
      expect(srv.store.listDeliverableReviewsByResult(resA)[0]?.status).toBe('pass');
      expect(srv.store.getAudit('aud_stub_1')?.deepStatus).toBe('running');
      expect(srv.store.getAudit('aud_stub_2')?.deepStatus).toBe('completed');
      const countAfterRun2 = srv.store.listAuditsByConversation(convId, 20).length;
      const dup2 = await client.callTool({ name: 'ticket_audit_evidence', arguments: payload2 });
      expect((dup2.structuredContent as { deduplicated?: boolean }).deduplicated).toBe(true);
      expect(srv.store.listAuditsByConversation(convId, 20).length).toBe(countAfterRun2);

      // 4) 不同有效批次（run_3 seq=4）内容完全相同，不得错误去重
      makeStub('aud_stub_3', 'running');
      seedRun('run_3', 'aud_stub_3', 4, resA, [{ key: 'image:0:hero.png', name: 'hero.png', kind: 'image', fingerprint: null }]);
      const run3Res = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: { ...payload2, auditRunId: 'run_3' },
      });
      expect(run3Res.isError).toBeUndefined();
      expect((run3Res.structuredContent as { deduplicated?: boolean }).deduplicated).toBeUndefined();
      // makeStub('aud_stub_3', 'running') 新增 1 条存根，回传完成再新增 1 条审核记录
      expect(srv.store.listAuditsByConversation(convId, 20).length).toBe(countAfterRun2 + 2);

      // 5) 失败批次 run_f 和过期旧批次 run_1 晚到回传均必须拒绝，且不得覆盖 run_3 的通过结论
      const failRes = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ...payload2, auditRunId: 'run_f',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'defect', summary: '失败覆盖', issues: [] }],
        },
      });
      expect(failRes.isError).toBe(true);
      const staleRes = await client.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          ...payload2, auditRunId: 'run_1',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'defect', summary: '过期覆盖', issues: [] }],
        },
      });
      expect(staleRes.isError).toBe(true);
      expect(srv.store.listDeliverableReviewsByResult(resA)[0]?.status).toBe('pass');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('R4: approving step 3 does not advance ack_conv over uningested host step 5 while allowing normal system tail', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-r4';
    const tailConvId = 'conv-r4-tail';
    const hostMs = Date.now() - 1_000;
    const oldIso = new Date(hostMs - 10_000).toISOString();
    const hostIso = new Date(hostMs).toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    const ins = sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', ?, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    );
    ins.run(convId, 'R4', 6, hostIso, oldIso);
    ins.run(tailConvId, 'R4Tail', 5, hostIso, oldIso);
    sdb.close();

    const srv = createSuperAgentServer({ ...fx, env: {} });
    const step3Id = '4'.repeat(63) + '3';
    const tail3Id = '5'.repeat(63) + '3';
    const insRes = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    insRes.run(step3Id, 'proj-1', 'Demo', convId, null, 3, '第3步', 's', 'b', oldIso, 1);
    insRes.run(tail3Id, 'proj-1', 'Demo', tailConvId, null, 3, '尾随第3步', 's', 'b', oldIso, 0);
    srv.store.setMetaValue('report_tail:' + tailConvId, '4/3');

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'r4-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const ok = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: step3Id, decision: 'approve' } });
      expect(ok.isError).toBeUndefined();
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(step3Id) as { decision: string }).decision).toBe('approved');
      // 宿主已到第 5 步（step_count=6，未入库），ack_conv 不得被推进到 hostMs
      expect(Number(srv.store.getMetaValue('ack_conv:' + convId) ?? '0')).toBeLessThan(hostMs);

      // 正常 SYSTEM_MESSAGE 尾随（report_tail=4/3, step_count=5）批准第 3 步可以推进 ack_conv
      const okTail = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: tail3Id, decision: 'approve' } });
      expect(okTail.isError).toBeUndefined();
      expect(Number(srv.store.getMetaValue('ack_conv:' + tailConvId) ?? '0')).toBeGreaterThanOrEqual(hostMs);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('F1: blocks managed ticket approval over uningested host turn, keeps older reports non-approved, and allows system tail', async () => {
    const fx = createTestFixtureEnv();
    const convLag = 'conv-f1-lag';
    const convBatch = 'conv-f1-batch';
    const convTail = 'conv-f1-tail';
    const hostMs = Date.now() - 1_000;
    const oldIso = new Date(hostMs - 10_000).toISOString();
    const hostIso = new Date(hostMs).toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    const ins = sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', ?, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    );
    ins.run(convLag, 'F1滞后', 6, hostIso, oldIso);
    ins.run(convBatch, 'F1多轮未读', 4, hostIso, oldIso);
    ins.run(convTail, 'F1尾随', 5, hostIso, oldIso);
    sdb.close();

    const srv = createSuperAgentServer({ ...fx, env: {} });
    const insRes = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    // a) 受管工单仅入库 Step 3，宿主已结束 Step 5（step_count=6）
    const tLag = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1-A', goal: 'lag' });
    srv.store.updateTicketStage(tLag.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tLag.id, conversationId: convLag });
    const attLag = srv.store.createAttention({ ticketId: tLag.id, conversationId: convLag, question: '待确认A', options: [] });
    const tQueued = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: '排队写入', goal: 'wait', stage: 'working/queued' });
    srv.store.raw.prepare("INSERT INTO ticket_dispatches (ticket_id, access_mode, dispatch_state) VALUES (?, 'write', 'waiting')").run(tQueued.id);
    const lag3 = '6'.repeat(63) + '3';
    insRes.run(lag3, 'proj-1', 'Demo', convLag, tLag.id, 3, 'Lag3', 's', 'b', oldIso, 1);

    // b) 同会话 Step 1 与 Step 3 均未读（step_count=4），仅批准最新轮次
    const tBatch = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1-B', goal: 'batch' });
    srv.store.updateTicketStage(tBatch.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tBatch.id, conversationId: convBatch });
    const b1 = '7'.repeat(63) + '1';
    const b3 = '7'.repeat(63) + '3';
    insRes.run(b1, 'proj-1', 'Demo', convBatch, tBatch.id, 1, 'B1', 's', 'b', oldIso, 1);
    insRes.run(b3, 'proj-1', 'Demo', convBatch, tBatch.id, 3, 'B3', 's', 'b', hostIso, 1);

    // c) 正常 SYSTEM_MESSAGE 尾随（step_count=5, report_tail='4/3'）
    const tTail = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1-C', goal: 'tail' });
    srv.store.updateTicketStage(tTail.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tTail.id, conversationId: convTail });
    const tail3 = '8'.repeat(63) + '3';
    insRes.run(tail3, 'proj-1', 'Demo', convTail, tTail.id, 3, 'T3', 's', 'b', oldIso, 0);
    srv.store.setMetaValue('report_tail:' + convTail, '4/3');

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'f1-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      // a) 三个批准入口都必须拦截，工单不 completed，pendingAttention 不解除，写入队列不推进，ack_conv 不推进
      for (const call of [
        client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: lag3, decision: 'approve' } }),
        client.callTool({ name: 'ui_ticket_control', arguments: { action: 'approve', ticketId: tLag.id, conversationId: convLag } }),
        client.callTool({ name: 'attention_resolve', arguments: { ticketId: tLag.id, conversationId: convLag, decision: 'approve', notifyWorker: false } }),
      ]) {
        const res = await call;
        expect(res.isError).toBe(true);
        expect((res.content as Array<{ text?: string }>)?.[0]?.text).toContain('更新轮次');
      }
      expect(srv.store.getTicket(tLag.id)?.stage).toBe('person/review');
      expect(srv.store.getAttention(attLag.id)?.status).toBe('pending');
      expect((srv.store.raw.prepare('SELECT dispatch_state FROM ticket_dispatches WHERE ticket_id=?').get(tQueued.id) as { dispatch_state: string }).dispatch_state).toBe('waiting');
      expect(srv.store.getMetaValue('ack_conv:' + convLag)).toBeNull();

      // b) 普通 ui_ticket_control(approve) 只将 Step 3 写 approved，Step 1 仅标已读
      const okBatch = await client.callTool({ name: 'ui_ticket_control', arguments: { action: 'approve', ticketId: tBatch.id } });
      expect(okBatch.isError).toBeUndefined();
      const rowB1 = srv.store.raw.prepare('SELECT decision, read_at FROM text_results WHERE id=?').get(b1) as { decision: string | null; read_at: string | null };
      const rowB3 = srv.store.raw.prepare('SELECT decision, read_at FROM text_results WHERE id=?').get(b3) as { decision: string | null; read_at: string | null };
      expect(rowB1.decision).toBeNull();
      expect(rowB1.read_at).toBeTruthy();
      expect(rowB3.decision).toBe('approved');

      // c) 正常系统通知尾随仍可完成最新有效工单
      const okTail = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: tail3, decision: 'approve' } });
      expect(okTail.isError).toBeUndefined();
      expect(srv.store.getTicket(tTail.id)?.stage).toBe('completed');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('F2: preserves concurrent person/attention and new pendingAttention added during SendUserCascadeMessage', async () => {
    const fx = createTestFixtureEnv();
    const convA = 'conv-f2-a';
    const convB = 'conv-f2-b';
    const convC = 'conv-f2-c';
    const baseIso = new Date(Date.now() - 5_000).toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    const ins = sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    );
    ins.run(convA, 'F2A', baseIso, baseIso);
    ins.run(convB, 'F2B', baseIso, baseIso);
    ins.run(convC, 'F2C', baseIso, baseIso);
    sdb.close();

    let srvRef!: ReturnType<typeof createSuperAgentServer>;
    let mode: 'stage_and_att' | 'att_only' | 'normal' = 'stage_and_att';
    let tAId = '';
    let tBId = '';
    let newAttAId = '';
    let newAttBId = '';
    const sentByConv = new Map<string, number>();

    const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url ?? '');
      if (u.includes('GetConversation')) {
        return new Response(JSON.stringify({ conversation: { status: 'CASCADE_RUN_STATUS_IDLE' } }), { status: 200 });
      }
      if (u.includes('SendUserCascadeMessage')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { cascadeId?: string };
        const cid = parsed.cascadeId ?? '';
        sentByConv.set(cid, (sentByConv.get(cid) ?? 0) + 1);
        if (mode === 'stage_and_att') {
          srvRef.store.updateTicketStage(tAId, 'person/attention', undefined, 'decision');
          newAttAId = srvRef.store.createAttention({ ticketId: tAId, conversationId: convA, question: '并发新拍板A', options: [] }).id;
        } else if (mode === 'att_only') {
          newAttBId = srvRef.store.createAttention({ ticketId: tBId, conversationId: convB, question: '同阶段新拍板B', options: [] }).id;
        }
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    });

    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999', ANTIGRAVITY_CSRF_TOKEN: 'tok' },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    srvRef = srv;
    const insRes = srv.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    const tA = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F2-A', goal: 'a' });
    tAId = tA.id;
    srv.store.updateTicketStage(tA.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tA.id, conversationId: convA });
    const rA = '9'.repeat(63) + 'a';
    insRes.run(rA, 'proj-1', 'Demo', convA, tA.id, 3, 'RA', 's', 'b', baseIso, 1);

    const tB = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F2-B', goal: 'b' });
    tBId = tB.id;
    srv.store.updateTicketStage(tB.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tB.id, conversationId: convB });
    const rB = '9'.repeat(63) + 'b';
    insRes.run(rB, 'proj-1', 'Demo', convB, tB.id, 3, 'RB', 's', 'b', baseIso, 1);

    const tC = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F2-C', goal: 'c' });
    srv.store.updateTicketStage(tC.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tC.id, conversationId: convC });
    const oldAttC = srv.store.createAttention({ ticketId: tC.id, conversationId: convC, question: '原有问题C', options: [] });
    const rC = '9'.repeat(63) + 'c';
    insRes.run(rC, 'proj-1', 'Demo', convC, tC.id, 3, 'RC', 's', 'b', baseIso, 1);

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'f2-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      // a) 投递期间工单转为 person/attention 并新增 pendingAttention -> 必须保留新状态与新问题，不标 rejected，不自动重发
      mode = 'stage_and_att';
      const driftA = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: rA, decision: 'reject', note: '退回A' } });
      expect(driftA.isError).toBe(true);
      expect((driftA.content as Array<{ text?: string }>)?.[0]?.text).toContain('并发变化');
      expect(sentByConv.get(convA)).toBe(1);
      expect(srv.store.getTicket(tA.id)?.stage).toBe('person/attention');
      expect(srv.store.getAttention(newAttAId)?.status).toBe('pending');
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(rA) as { decision: string | null }).decision).toBeNull();
      expect(srv.store.listActivityEvents({ conversationId: convA, limit: 5 }).some((e) => e.payload.controlAction === 'reject_concurrent_drift')).toBe(true);

      // 再次调用同理由命中防重复键，不得再次发送 HTTP 消息
      const retryA = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: rA, decision: 'reject', note: '退回A' } });
      expect(retryA.isError).toBe(true);
      expect(sentByConv.get(convA)).toBe(1);

      // b) 仅新增 pendingAttention 但阶段未变 -> 仍须识别集合变化并保留新问题 pending
      mode = 'att_only';
      const driftB = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: rB, decision: 'reject', note: '退回B' } });
      expect(driftB.isError).toBe(true);
      expect(sentByConv.get(convB)).toBe(1);
      expect(srv.store.getTicket(tB.id)?.stage).toBe('person/review');
      expect(srv.store.getAttention(newAttBId)?.status).toBe('pending');
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(rB) as { decision: string | null }).decision).toBeNull();

      // c) 无并发变化时，正常退回进入 working/active，并关闭基线内旧待拍板
      mode = 'normal';
      const okC = await client.callTool({ name: 'ui_text_results', arguments: { action: 'decide', id: rC, decision: 'reject', note: '退回C' } });
      expect(okC.isError).toBeUndefined();
      expect(sentByConv.get(convC)).toBe(1);
      expect(srv.store.getTicket(tC.id)?.stage).toBe('working/active');
      expect(srv.store.getAttention(oldAttC.id)?.status).toBe('resolved');
      expect((srv.store.raw.prepare('SELECT decision FROM text_results WHERE id=?').get(rC) as { decision: string | null }).decision).toBe('rejected');
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('F3: rejects unattributed visual pass when a visual batch is running, supports unique auditorConversationId, and dedupes across two DB connections', async () => {
    const fx = createTestFixtureEnv();
    const convId = 'conv-f3';
    const convNoBatch = 'conv-f3-nobatch';
    const nowStr = new Date().toISOString();
    const sdb = new DatabaseSync(fx.summariesDbPath);
    const ins = sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    );
    ins.run(convId, 'F3', nowStr, nowStr);
    ins.run(convNoBatch, 'F3NoBatch', nowStr, nowStr);
    sdb.close();

    const srv1 = createSuperAgentServer({ ...fx, env: {} });
    const srv2 = createSuperAgentServer({ ...fx, env: {} });
    const ticket = srv1.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F3工单', goal: 'f3' });
    srv1.store.createAssignment({ projectId: 'proj-1', ticketId: ticket.id, conversationId: convId });
    const resMain = 'f'.repeat(63) + '1';
    const resNoBatch = 'f'.repeat(63) + '2';
    const insRes = srv1.store.raw.prepare(
      'INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    insRes.run(resMain, 'proj-1', 'Demo', convId, ticket.id, 3, '主报告', 's', 'b', nowStr, 0);
    insRes.run(resNoBatch, 'proj-1', 'Demo', convNoBatch, null, 1, '无批次报告', 's', 'b', nowStr, 0);

    const makeStub = (id: string, audConvId: string | null) =>
      srv1.store.insertAudit({
        id, ticketId: ticket.id, conversationId: convId, verdict: 'incomplete', notes: id,
        auditTier: 'manual_rule', deepStatus: 'running', auditorConversationId: audConvId,
        evidence: {
          conversationId: convId, fileExists: false, totalSteps: 0, lastStepIndex: 3,
          commands: [], modifiedFiles: [], errors: [], truncatedStepsCount: 0,
          lastUserInput: '', lastAssistantReply: '', claimRisks: [], suggestedVerdict: 'incomplete',
        },
      });
    const seedRun = (runId: string, stubId: string, runSeq: number, audConvId: string) => {
      const json = JSON.stringify({
        auditRunId: runId, stubAuditId: stubId, runSeq, projectId: 'proj-1', ticketId: ticket.id,
        conversationId: convId, auditorConversationId: audConvId, resultId: resMain, model: 'flash', createdAt: nowStr,
        preparedTargets: [{ key: 'image:0:hero.png', name: 'hero.png', kind: 'image', fingerprint: null }],
        preparedKeys: ['image:0:hero.png'], unavailableTargets: [],
      });
      srv1.store.setMetaValue('audit_run_id:' + runId, json);
      srv1.store.setMetaValue('audit_run_id:' + stubId, json);
      srv1.store.setMetaValue('audit_run_conv:' + convId, json);
      srv1.store.setMetaValue('audit_run_aud:' + audConvId, json);
      const rawIds = srv1.store.getMetaValue('audit_run_aud_ids:' + audConvId);
      const ids = rawIds ? (JSON.parse(rawIds) as string[]) : [];
      if (!ids.includes(runId)) ids.push(runId);
      srv1.store.setMetaValue('audit_run_aud_ids:' + audConvId, JSON.stringify(ids));
    };

    const [a1, b1] = InMemoryTransport.createLinkedPair();
    const [a2, b2] = InMemoryTransport.createLinkedPair();
    const c1 = new Client({ name: 'f3-1', version: '1' }, {});
    const c2 = new Client({ name: 'f3-2', version: '1' }, {});
    await Promise.all([srv1.mcpServer.connect(b1), c1.connect(a1), srv2.mcpServer.connect(b2), c2.connect(a2)]);
    try {
      // b) 暂无任何批次时提交视觉 pass 降级为 visual_unavailable
      await c1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convNoBatch, resultId: resNoBatch,
          verdict: 'pass_offline', recommendation: 'approve', notes: '无批次',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: 'ok', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(srv1.store.listDeliverableReviewsByResult(resNoBatch)[0]?.status).toBe('visual_unavailable');

      // a) 有运行中视觉批次 run_vis_2 时，无任何审核身份回传 pass 必须拒绝，运行批次保持 running 且不写 pass
      makeStub('aud_vis_2', 'aud-conv-vis-2');
      seedRun('run_vis_2', 'aud_vis_2', 2, 'aud-conv-vis-2');
      const unauthPass = await c1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId, ticketId: ticket.id,
          verdict: 'pass_offline', recommendation: 'approve', notes: '无身份借用',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: '冒充通过', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(unauthPass.isError).toBe(true);
      expect(srv1.store.getAudit('aud_vis_2')?.deepStatus).toBe('running');
      expect(srv1.store.listDeliverableReviewsByResult(resMain)).toHaveLength(0);

      // d) 省略 auditRunId，显式提供唯一匹配的 auditorConversationId 允许兼容完成
      const compatOk = await c1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId, ticketId: ticket.id, auditorConversationId: 'aud-conv-vis-2',
          verdict: 'pass_offline', recommendation: 'approve', notes: '唯一 auditorConversationId',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: '已看图通过', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(compatOk.isError).toBeUndefined();
      expect(srv1.store.getAudit('aud_vis_2')?.deepStatus).toBe('completed');
      expect(srv1.store.listDeliverableReviewsByResult(resMain)[0]?.status).toBe('pass');

      // 同一 auditorConversationId 绑定两个运行中批次时拒绝歧义回传
      makeStub('aud_amb_1', 'aud-conv-amb');
      makeStub('aud_amb_2', 'aud-conv-amb');
      seedRun('run_amb_1', 'aud_amb_1', 3, 'aud-conv-amb');
      seedRun('run_amb_2', 'aud_amb_2', 4, 'aud-conv-amb');
      const ambig = await c1.callTool({
        name: 'ticket_audit_evidence',
        arguments: {
          conversationId: convId, ticketId: ticket.id, auditorConversationId: 'aud-conv-amb',
          verdict: 'pass_offline', recommendation: 'approve', notes: '歧义会话',
          deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: 'ok', issues: [] }],
          notifyMaster: false,
        },
      });
      expect(ambig.isError).toBe(true);
      expect(srv1.store.getAudit('aud_amb_1')?.deepStatus).toBe('running');
      expect(srv1.store.getAudit('aud_amb_2')?.deepStatus).toBe('running');

      // c) + e) 显式 auditRunId 由两个独立数据库连接并发提交 -> 仅写 1 条正式审核结果
      makeStub('aud_dual_1', 'aud-conv-dual');
      seedRun('run_dual_1', 'aud_dual_1', 5, 'aud-conv-dual');
      const dualArgs = {
        conversationId: convId, ticketId: ticket.id, auditRunId: 'run_dual_1', resultId: resMain,
        verdict: 'pass_offline', recommendation: 'approve', notes: '双连接并发提交',
        deliverableReviews: [{ targetKey: 'image:0:hero.png', targetName: 'hero.png', kind: 'image', sceneType: 'character', status: 'pass', summary: '并发通过', issues: [] }],
        notifyMaster: false,
      };
      const [r1, r2] = await Promise.all([
        c1.callTool({ name: 'ticket_audit_evidence', arguments: dualArgs }),
        c2.callTool({ name: 'ticket_audit_evidence', arguments: dualArgs }),
      ]);
      expect(r1.isError).toBeUndefined();
      expect(r2.isError).toBeUndefined();
      const dedupeFlags = [
        Boolean((r1.structuredContent as { deduplicated?: boolean })?.deduplicated),
        Boolean((r2.structuredContent as { deduplicated?: boolean })?.deduplicated),
      ].sort();
      expect(dedupeFlags).toEqual([false, true]);
      const dualRows = srv1.store
        .listAuditsByConversation(convId, 30)
        .filter((x) => x.auditTier === 'deep_ai' && x.notes.includes('双连接并发提交'));
      expect(dualRows).toHaveLength(1);
      expect(srv1.store.getAudit('aud_dual_1')?.deepStatus).toBe('completed');
    } finally {
      await Promise.all([c1.close(), c2.close()]);
      await Promise.all([srv1.close(), srv2.close()]);
    }
  });

  it('F1-B: blocks approval when host summary is missing or worker is running without text_results, while allowing idle formal worker reports', async () => {
    const fx = createTestFixtureEnv();
    const sentMessages: Array<{ cascadeId: string; text: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentMessages.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), { status: 200 });
    };

    const convMissing = 'conv-f1b-missing';
    const convRunning = 'conv-f1b-running';
    const convIdleCtrl = 'conv-f1b-idle-ctrl';
    const convIdleAtt = 'conv-f1b-idle-att';
    const hostMs = Date.now() - 1_000;
    const oldIso = new Date(hostMs - 10_000).toISOString();
    const hostIso = new Date(hostMs).toISOString();

    const sdb = new DatabaseSync(fx.summariesDbPath);
    const insConv = sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', ?, ?, '[]', ?, 'proj-1', '', ?, 0, ?)`,
    );
    // 场景 A：convMissing 故意不写入 conversation_summaries
    // 场景 B：convRunning 处于运行中且无 text_results
    insConv.run(convRunning, 'F1B运行中', 2, hostIso, 'CASCADE_RUN_STATUS_RUNNING', 1, oldIso);
    // 兼容场景：宿主空闲、无 text_results、仅正式 worker_report(ready)
    insConv.run(convIdleCtrl, 'F1B空闲UI', 2, hostIso, 'CASCADE_RUN_STATUS_IDLE', 0, oldIso);
    insConv.run(convIdleAtt, 'F1B空闲Att', 2, hostIso, 'CASCADE_RUN_STATUS_IDLE', 0, oldIso);
    sdb.close();

    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42999', ANTIGRAVITY_CSRF_TOKEN: 'csrf-f1b' },
      fetchImpl,
    });

    const tQueued = srv.store.createTicket({
      projectId: 'proj-1',
      projectName: 'Demo',
      title: '排队写入F1B',
      goal: 'wait',
      stage: 'working/queued',
    });
    srv.store.raw
      .prepare("INSERT INTO ticket_dispatches (ticket_id, access_mode, dispatch_state) VALUES (?, 'write', 'waiting')")
      .run(tQueued.id);

    // 场景 A：有效 Assignment + 已有 text_results + pendingAttention + 宿主摘要缺失
    const tMissing = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1B-A', goal: 'missing' });
    srv.store.updateTicketStage(tMissing.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tMissing.id, conversationId: convMissing });
    const attMissing = srv.store.createAttention({ ticketId: tMissing.id, conversationId: convMissing, question: '待确认A', options: [] });
    const resMissing = '9'.repeat(63) + '1';
    srv.store.raw
      .prepare('INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(resMissing, 'proj-1', 'Demo', convMissing, tMissing.id, 1, 'M1', 's', 'b', oldIso, 1);

    // 场景 B：有效 Assignment + 宿主运行中 + 无 text_results + pendingAttention
    const tRunning = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1B-B', goal: 'running' });
    srv.store.updateTicketStage(tRunning.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tRunning.id, conversationId: convRunning });
    const attRunning = srv.store.createAttention({ ticketId: tRunning.id, conversationId: convRunning, question: '待确认B', options: [] });

    // 合法无文字报告兼容场景
    const tIdleCtrl = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1B-Idle-Ctrl', goal: 'ok1' });
    srv.store.updateTicketStage(tIdleCtrl.id, 'working/active');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tIdleCtrl.id, conversationId: convIdleCtrl });

    const tIdleAtt = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1B-Idle-Att', goal: 'ok2' });
    srv.store.updateTicketStage(tIdleAtt.id, 'working/active');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tIdleAtt.id, conversationId: convIdleAtt });

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'f1b-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const assertBlockedInvariants = (
        ticketId: string,
        attId: string,
        convId: string,
        reportId?: string,
      ) => {
        expect(srv.store.getTicket(ticketId)?.stage).toBe('person/review');
        expect(srv.store.getAttention(attId)?.status).toBe('pending');
        expect(
          (srv.store.raw.prepare('SELECT dispatch_state FROM ticket_dispatches WHERE ticket_id=?').get(tQueued.id) as { dispatch_state: string }).dispatch_state,
        ).toBe('waiting');
        expect(srv.store.getMetaValue('ack_conv:' + convId)).toBeNull();
        expect(sentMessages).toHaveLength(0);
        expect(
          (srv.store.raw.prepare('SELECT count(*) n FROM bridge_deliveries').get() as { n: number }).n,
        ).toBe(0);
        if (reportId) {
          const row = srv.store.raw
            .prepare('SELECT decision, read_at FROM text_results WHERE id=?')
            .get(reportId) as { decision: string | null; read_at: string | null };
          expect(row.decision).toBeNull();
          expect(row.read_at).toBeNull();
        }
      };

      // 1) 宿主摘要缺失 + 已有文字报告 -> ui_ticket_control(approve) 拒绝
      const rA1 = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: tMissing.id, conversationId: convMissing },
      });
      expect(rA1.isError).toBe(true);
      expect((rA1.content as Array<{ text?: string }>)?.[0]?.text).toContain('宿主状态摘要');
      assertBlockedInvariants(tMissing.id, attMissing.id, convMissing, resMissing);

      // 2) 宿主摘要缺失 + 已有文字报告 -> attention_resolve(approve) 拒绝
      const rA2 = await client.callTool({
        name: 'attention_resolve',
        arguments: { ticketId: tMissing.id, conversationId: convMissing, decision: 'approve', notifyWorker: false },
      });
      expect(rA2.isError).toBe(true);
      expect((rA2.content as Array<{ text?: string }>)?.[0]?.text).toContain('宿主状态摘要');
      assertBlockedInvariants(tMissing.id, attMissing.id, convMissing, resMissing);

      // 3) Worker 运行中 + 无文字报告 -> ui_ticket_control(approve) 拒绝
      const rB1 = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: tRunning.id, conversationId: convRunning },
      });
      expect(rB1.isError).toBe(true);
      expect((rB1.content as Array<{ text?: string }>)?.[0]?.text).toContain('运行中');
      assertBlockedInvariants(tRunning.id, attRunning.id, convRunning);

      // 4) Worker 运行中 + 无文字报告 -> attention_resolve(approve) 拒绝
      const rB2 = await client.callTool({
        name: 'attention_resolve',
        arguments: { ticketId: tRunning.id, conversationId: convRunning, decision: 'approve', notifyWorker: false },
      });
      expect(rB2.isError).toBe(true);
      expect((rB2.content as Array<{ text?: string }>)?.[0]?.text).toContain('运行中');
      assertBlockedInvariants(tRunning.id, attRunning.id, convRunning);

      // 6) 合法宿主空闲且无 text_results 的正式 worker_report(ready) 仍可完成验收且不唤醒 Worker
      const wr1 = await client.callTool({
        name: 'worker_report',
        arguments: { conversationId: convIdleCtrl, ticketId: tIdleCtrl.id, kind: 'ready', summary: '无文字报告正式交付1' },
      });
      expect(wr1.isError).not.toBe(true);
      const okCtrl = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: tIdleCtrl.id },
      });
      expect(okCtrl.isError).toBeUndefined();
      expect(srv.store.getTicket(tIdleCtrl.id)?.stage).toBe('completed');
      expect(sentMessages).toHaveLength(0);

      const wr2 = await client.callTool({
        name: 'worker_report',
        arguments: { conversationId: convIdleAtt, ticketId: tIdleAtt.id, kind: 'ready', summary: '无文字报告正式交付2' },
      });
      expect(wr2.isError).not.toBe(true);
      const okAtt = await client.callTool({
        name: 'attention_resolve',
        arguments: { ticketId: tIdleAtt.id, conversationId: convIdleAtt, decision: 'approve', notifyWorker: false },
      });
      expect(okAtt.isError).toBeUndefined();
      expect(srv.store.getTicket(tIdleAtt.id)?.stage).toBe('completed');
      expect(sentMessages).toHaveLength(0);
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('F1-B consistency 1: rejects CASCADE_RUN_STATUS_UNKNOWN uniformly across dossier and all three approval entrypoints', async () => {
    const fx = createTestFixtureEnv();
    const sentMessages: Array<{ cascadeId: string; text: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentMessages.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), { status: 200 });
    };

    const convId = 'conv-f1b-unknown';
    const hostMs = Date.now() - 1_000;
    const oldIso = new Date(hostMs - 10_000).toISOString();
    const hostIso = new Date(hostMs).toISOString();

    const sdb = new DatabaseSync(fx.summariesDbPath);
    sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', 4, ?, '[]', 'CASCADE_RUN_STATUS_UNKNOWN', 'proj-1', '', 0, 0, ?)`,
    ).run(convId, 'F1B未知状态', hostIso, oldIso);
    sdb.close();

    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43001', ANTIGRAVITY_CSRF_TOKEN: 'csrf-f1b-unk' },
      fetchImpl,
    });

    const tQueued = srv.store.createTicket({
      projectId: 'proj-1',
      projectName: 'Demo',
      title: '排队写入UNKNOWN',
      goal: 'wait',
      stage: 'working/queued',
    });
    srv.store.raw
      .prepare("INSERT INTO ticket_dispatches (ticket_id, access_mode, dispatch_state) VALUES (?, 'write', 'waiting')")
      .run(tQueued.id);

    const tUnknown = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: 'F1B-UNKNOWN', goal: 'unk' });
    srv.store.updateTicketStage(tUnknown.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: tUnknown.id, conversationId: convId });
    const attUnknown = srv.store.createAttention({ ticketId: tUnknown.id, conversationId: convId, question: '待拍板UNKNOWN', options: [] });
    const resUnknown = 'a'.repeat(63) + '3';
    srv.store.raw
      .prepare('INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(resUnknown, 'proj-1', 'Demo', convId, tUnknown.id, 3, 'U3', 's', 'b', hostIso, 1);

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'f1b-unknown-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const dossier = await client.callTool({
        name: 'ui_text_results',
        arguments: { action: 'dossier', id: resUnknown },
      });
      expect(dossier.isError).toBeUndefined();
      expect(
        (dossier.structuredContent as { dossier: { isLatestTicketDelivery: boolean } }).dossier
          .isLatestTicketDelivery,
      ).toBe(false);

      const assertUnknownInvariants = () => {
        expect(srv.store.getTicket(tUnknown.id)?.stage).toBe('person/review');
        expect(srv.store.getAttention(attUnknown.id)?.status).toBe('pending');
        expect(
          (srv.store.raw.prepare('SELECT dispatch_state FROM ticket_dispatches WHERE ticket_id=?').get(tQueued.id) as { dispatch_state: string }).dispatch_state,
        ).toBe('waiting');
        expect(srv.store.getMetaValue('ack_conv:' + convId)).toBeNull();
        expect((srv.store.raw.prepare('SELECT count(*) n FROM bridge_deliveries').get() as { n: number }).n).toBe(0);
        expect(sentMessages).toHaveLength(0);
        const row = srv.store.raw
          .prepare('SELECT read_at, decision FROM text_results WHERE id=?')
          .get(resUnknown) as { read_at: string | null; decision: string | null };
        expect(row.read_at).toBeNull();
        expect(row.decision).toBeNull();
      };

      for (const call of [
        { name: 'ui_text_results', arguments: { action: 'decide', id: resUnknown, decision: 'approve' } },
        { name: 'ui_ticket_control', arguments: { action: 'approve', ticketId: tUnknown.id } },
        { name: 'attention_resolve', arguments: { decision: 'approve', ticketId: tUnknown.id, notifyWorker: false } },
      ]) {
        const res = await client.callTool(call);
        expect(res.isError).toBe(true);
        assertUnknownInvariants();
      }
    } finally {
      await client.close();
      await srv.close();
    }
  });

  it('F1-B consistency 2: blocks ticketId-only approval of rebound old ticket while allowing never-bound historical ticket', async () => {
    const fx = createTestFixtureEnv();
    const sentMessages: Array<{ cascadeId: string; text: string }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentMessages.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), { status: 200 });
    };

    const convId = 'conv-f1b-rebind';
    const hostMs = Date.now() - 1_000;
    const oldIso = new Date(hostMs - 10_000).toISOString();
    const hostIso = new Date(hostMs).toISOString();

    const sdb = new DatabaseSync(fx.summariesDbPath);
    sdb.prepare(
      `INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, '', 4, ?, '[]', 'CASCADE_RUN_STATUS_IDLE', 'proj-1', '', 0, 0, ?)`,
    ).run(convId, 'F1B改绑会话', hostIso, oldIso);
    sdb.close();

    const srv = createSuperAgentServer({
      ...fx,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:43002', ANTIGRAVITY_CSRF_TOKEN: 'csrf-f1b-rebind' },
      fetchImpl,
    });

    const tQueued = srv.store.createTicket({
      projectId: 'proj-1',
      projectName: 'Demo',
      title: '排队写入REBIND',
      goal: 'wait',
      stage: 'working/queued',
    });
    srv.store.raw
      .prepare("INSERT INTO ticket_dispatches (ticket_id, access_mode, dispatch_state) VALUES (?, 'write', 'waiting')")
      .run(tQueued.id);

    const t1 = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: '旧工单T1', goal: 't1' });
    srv.store.updateTicketStage(t1.id, 'person/review');
    srv.store.createAssignment({ projectId: 'proj-1', ticketId: t1.id, conversationId: convId });
    const resT1 = 'b'.repeat(63) + '3';
    srv.store.raw
      .prepare('INSERT INTO text_results (id,project_id,project_name,conversation_id,ticket_id,step,title,excerpt,body,finished_at,needs_action) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(resT1, 'proj-1', 'Demo', convId, t1.id, 3, 'T1-S3', 's', 'b', hostIso, 1);
    srv.store.insertReport({
      ticketId: t1.id,
      conversationId: convId,
      kind: 'ready',
      summary: 'T1 ready',
      source: 'worker_tool',
    });
    const attT1 = srv.store.createAttention({ ticketId: t1.id, conversationId: convId, question: 'T1待拍板', options: [] });

    // 正常改绑会话 C 到 T2：T1.activeAssignmentId 被清空且 listAssignmentsByTicket(T1) 为空
    const t2 = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: '新工单T2', goal: 't2' });
    srv.store.upsertAssignmentForConversation({ projectId: 'proj-1', ticketId: t2.id, conversationId: convId });
    expect(srv.store.getTicket(t1.id)?.activeAssignmentId).toBeNull();
    expect(srv.store.listAssignmentsByTicket(t1.id)).toEqual([]);

    // 合法历史未绑定工单（从未绑定任何 Worker）
    const tUnbound = srv.store.createTicket({ projectId: 'proj-1', projectName: 'Demo', title: '历史未绑定', goal: 'legacy' });
    srv.store.updateTicketStage(tUnbound.id, 'person/review');

    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'f1b-rebind-test', version: '1' }, {});
    await Promise.all([srv.mcpServer.connect(b), client.connect(a)]);
    try {
      const assertReboundInvariants = () => {
        expect(srv.store.getTicket(t1.id)?.stage).toBe('person/review');
        expect(srv.store.getAttention(attT1.id)?.status).toBe('pending');
        expect(
          (srv.store.raw.prepare('SELECT dispatch_state FROM ticket_dispatches WHERE ticket_id=?').get(tQueued.id) as { dispatch_state: string }).dispatch_state,
        ).toBe('waiting');
        expect((srv.store.raw.prepare('SELECT count(*) n FROM bridge_deliveries').get() as { n: number }).n).toBe(0);
        expect(sentMessages).toHaveLength(0);
        expect(srv.store.getMetaValue('ack_conv:' + convId)).toBeNull();
        const row = srv.store.raw
          .prepare('SELECT read_at, decision FROM text_results WHERE id=?')
          .get(resT1) as { read_at: string | null; decision: string | null };
        expect(row.read_at).toBeNull();
        expect(row.decision).toBeNull();
      };

      // 两个入口均不传 conversationId，仅传旧 ticketId
      const rCtrl = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: t1.id },
      });
      expect(rCtrl.isError).toBe(true);
      assertReboundInvariants();

      const rAtt = await client.callTool({
        name: 'attention_resolve',
        arguments: { decision: 'approve', ticketId: t1.id, notifyWorker: false },
      });
      expect(rAtt.isError).toBe(true);
      assertReboundInvariants();

      // 从未绑定过 Worker 的合法历史工单仍可正常通过
      const rUnbound = await client.callTool({
        name: 'ui_ticket_control',
        arguments: { action: 'approve', ticketId: tUnbound.id },
      });
      expect(rUnbound.isError).toBeUndefined();
      expect(srv.store.getTicket(tUnbound.id)?.stage).toBe('completed');
    } finally {
      await client.close();
      await srv.close();
    }
  });
});
