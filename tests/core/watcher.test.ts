import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { getIoMetricsSnapshot, resetIoMetrics } from '../../src/core/io-metrics.js';
import { liveStateTtlMs, createLiveStateCache } from '../../src/mcp/live-state-cache.js';
import { openLedgerDb } from '../../src/core/db.js';
import { clearLsEndpointCache } from '../../src/core/ls-discovery.js';
import { resolvePaths } from '../../src/core/paths.js';
import { saveDeckSettings } from '../../src/core/settings.js';
import type { ResolvedPaths } from '../../src/core/types.js';
import {
  attemptSingleBridgeDelivery,
  buildBridgeStatusSummary,
  computeAdaptiveWatcherIntervalMs,
  countActualCommanderWakeupsLastHour,
  DEFAULT_WATCHER_POLICY,
  flushPendingBridgeDeliveries,
  loadWatcherPolicy,
  recoverStaleDeepAudits,
  runWatcherTick,
  saveWatcherPolicy,
  syncRecentSessionCatalog,
} from '../../src/core/watcher.js';

const tempDirs: string[] = [];

interface WatcherTestFixture {
  readonly root: string;
  readonly paths: ResolvedPaths;
  readonly env: NodeJS.ProcessEnv;
}

function createWatcherFixture(): WatcherTestFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-watcher-test-'));
  tempDirs.push(root);

  const dataDir = path.join(root, 'plugin_data');
  const projectsDir = path.join(root, 'projects');
  const summariesDbPath = path.join(root, 'conversation_summaries.db');
  const brainDir = path.join(root, 'brain');
  const daemonDir = path.join(root, 'daemon');
  const codexMemoriesV2Dir = path.join(root, 'codex_v2');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.mkdirSync(codexMemoriesV2Dir, { recursive: true });

  for (const [id, name] of [
    ['proj-1', 'DemoOne'],
    ['proj-2', 'DemoTwo'],
    ['proj-3', 'DemoThree'],
  ]) {
    fs.writeFileSync(
      path.join(projectsDir, `${id}.json`),
      JSON.stringify({
        id,
        name,
        projectResources: {
          resources: [{ folderUri: `file:///d%3A/Projects/${name}` }],
        },
      }),
    );
  }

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
  `);
  db.close();

  const paths = resolvePaths({
    dataDir,
    projectsDir,
    summariesDbPath,
    brainDir,
    daemonDir,
    codexMemoriesV2Dir,
  });
  const env: NodeJS.ProcessEnv = {
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:41999',
    ANTIGRAVITY_CSRF_TOKEN: 'csrf-watcher-test',
  };
  return { root, paths, env };
}

function insertSummaryRow(
  summariesDbPath: string,
  row: {
    readonly conversationId: string;
    readonly parentId?: string;
    readonly title: string;
    readonly preview: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly stepCount: number;
    readonly notFullyIdle: boolean;
    readonly status: string;
    readonly lastModifiedIso: string;
  },
): void {
  const db = new DatabaseSync(summariesDbPath);
  try {
    db.prepare(
      `INSERT OR REPLACE INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time, workspace_uris,
        status, project_id, parent_conversation_id, not_fully_idle, killed, last_user_input_time
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      row.conversationId,
      row.title,
      row.preview,
      row.stepCount,
      row.lastModifiedIso,
      `["file:///d%3A/Projects/${row.projectName}"]`,
      row.status,
      row.projectId,
      row.parentId ?? '',
      row.notFullyIdle ? 1 : 0,
      row.lastModifiedIso,
    );
  } finally {
    db.close();
  }
}

function writeTranscriptSteps(
  brainDir: string,
  conversationId: string,
  steps: readonly Record<string, unknown>[],
): void {
  const dir = path.join(brainDir, conversationId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    steps.map((s) => JSON.stringify(s)).join('\n') + '\n',
    'utf8',
  );
}

afterEach(() => {
  clearLsEndpointCache();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('background event bridge & persistent Outbox (watcher.ts)', () => {
  it('enforces single-active SQLite lease with live-PID blocking, dead-PID takeover, TTL expiry, and owner release', () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const a1 = store.acquireOrRenewWatcherLease('inst-A', process.pid, 10_000, 30_000);
      expect(a1.acquired).toBe(true);
      expect(a1.lease.ownerPid).toBe(process.pid);

      // 另一实例遇到存活 PID 且未过期时抢锁失败
      const b1 = store.acquireOrRenewWatcherLease('inst-B', process.pid, 20_000, 30_000);
      expect(b1.acquired).toBe(false);
      expect(b1.lease.instanceId).toBe('inst-A');

      // 持有者自己续约成功
      const a2 = store.acquireOrRenewWatcherLease('inst-A', process.pid, 25_000, 10_000);
      expect(a2.acquired).toBe(true);
      expect(a2.lease.expiresAtMs).toBe(35_000);

      // 非持有者无权释放租约
      expect(store.releaseWatcherLease('inst-B')).toBe(false);

      // 过期后其他实例可接管租约
      const b2 = store.acquireOrRenewWatcherLease('inst-B', process.pid, 35_001, 20_000);
      expect(b2.acquired).toBe(true);
      expect(b2.lease.instanceId).toBe('inst-B');
      expect(store.releaseWatcherLease('inst-B')).toBe(true);

      // 持有者 PID 已死亡时，即使未到期也可立即被接管
      const deadLock = store.acquireOrRenewWatcherLease('inst-dead', 999_999_001, 40_000, 60_000);
      expect(deadLock.acquired).toBe(true);
      const b3 = store.acquireOrRenewWatcherLease('inst-B', process.pid, 41_000, 30_000);
      expect(b3.acquired).toBe(true);
      expect(b3.lease.instanceId).toBe('inst-B');
    } finally {
      store.close();
    }
  });

  it('响应丢失后停止自动重投，状态未知时不尝试投递', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const settings = saveDeckSettings(fx.paths,{masterConversationId:'master',memoryConsent:'granted'});
      saveWatcherPolicy(store,{coalesceWindowSec:0,cooldownSec:0});
      let known = false, sends = 0;
      const fetchImpl: typeof fetch = async url => {
        if (String(url).endsWith('/GetConversation')) return Response.json(known ?
          {conversation:{state:{runState:'RUN_STATE_IDLE'}}} : {});
        if (String(url).endsWith('/SendUserCascadeMessage')) { sends++; throw new Error('response lost'); }
        return Response.json({});
      };
      const ctx = {store,paths:fx.paths,env:fx.env,settings,fetchImpl};
      const entry = store.enqueueBridgeDelivery({dedupeKey:'response-lost',direction:'to_commander',
        targetConversationId:'master',sourceConversationId:'worker',triggerType:'worker_attention',payloadText:'test'});
      const flush = () => flushPendingBridgeDeliveries(ctx,{ignoreSchedule:true,ignoreLimits:true});
      await flush();
      expect(sends).toBe(0);
      expect(store.getBridgeDelivery(entry.record.id)?.status).toBe('pending');
      known=true;
      await flush();
      await flush();
      expect(sends).toBe(1);
      expect(store.getBridgeDelivery(entry.record.id)?.status).toBe('failed');
    } finally {store.close();}
  });

  it('guarantees dedupe_key idempotency and blocks self-wakeups cleanly', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    let sendCount = 0;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), {
          status: 200,
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        sendCount += 1;
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      const settings = saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
      });
      saveWatcherPolicy(store, { coalesceWindowSec: 0 });

      const first = store.enqueueBridgeDelivery({
        dedupeKey: 'dup:key:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-worker-1',
        triggerType: 'worker_attention',
        payloadText: '测试幂等入队',
      });
      const second = store.enqueueBridgeDelivery({
        dedupeKey: 'dup:key:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-worker-1',
        triggerType: 'worker_attention',
        payloadText: '重复文本不应覆盖',
      });
      expect(first.inserted).toBe(true);
      expect(second.inserted).toBe(false);
      expect(second.record.id).toBe(first.record.id);

      // 自唤醒（source === target 且 direction = to_commander）必须在投递与冲刷阶段都被直接跳过
      const selfSingle = store.enqueueBridgeDelivery({
        dedupeKey: 'self:single',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-master-1',
        triggerType: 'worker_attention',
        payloadText: '单条自唤醒测试',
      });
      const singleRes = await attemptSingleBridgeDelivery(
        { store, paths: fx.paths, settings, env: fx.env, fetchImpl },
        selfSingle.record,
      );
      expect(singleRes.mode).toBe('skipped');
      expect(singleRes.delivery.status).toBe('skipped');
      expect(singleRes.delivery.lastError).toBe('self_wake_blocked');

      const selfFlush = store.enqueueBridgeDelivery({
        dedupeKey: 'self:flush',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-master-1',
        triggerType: 'worker_stalled',
        payloadText: '批冲洗自唤醒测试',
      });
      // 先完成第一条正常消息，再检查批冲洗会跳过 self:flush
      store.updateBridgeDeliveryStatus(first.record.id, { status: 'sent', sentAt: new Date().toISOString() });
      saveWatcherPolicy(store, { cooldownSec: 0 });
      const flushRes = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
      });
      expect(flushRes.skippedCount).toBe(1);
      expect(store.getBridgeDelivery(selfFlush.record.id)?.status).toBe('skipped');
      expect(sendCount).toBe(0);
    } finally {
      store.close();
    }
  });

  it('expires a continuously busy message after a day without sending it', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const settings = saveDeckSettings(fx.paths, { masterConversationId: 'master' });
      const fetchImpl: typeof fetch = async () =>
        new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_RUNNING' } } }));
      const ctx = { store, paths: fx.paths, env: fx.env, settings, fetchImpl };
      const nowMs = Date.now();
      const {record} = store.enqueueBridgeDelivery({ dedupeKey: 'busy-day', direction: 'to_worker', payloadText: 'once',
        triggerType: 'attention_resolved', targetConversationId: 'worker' });
      expect((await flushPendingBridgeDeliveries({ ...ctx, nowMs })).deferredCount).toBe(1);
      expect((await flushPendingBridgeDeliveries({ ...ctx, nowMs: nowMs + 86_400_001 })).failedCount).toBe(1);
      expect(store.getBridgeDelivery(record.id)?.status).toBe('failed');
    } finally { store.close(); }
  });

  it('claims a delivery once across immediate send and watcher flush', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const settings = saveDeckSettings(fx.paths, { masterConversationId: 'master' });
      let sends = 0;
      const fetchImpl: typeof fetch = async input => {
        if (String(input).endsWith('/SendUserCascadeMessage')) sends++;
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }));
      };
      const ctx = { store, paths: fx.paths, env: fx.env, settings, fetchImpl };
      for (const direction of ['to_worker', 'to_commander'] as const) {
        const item = store.enqueueBridgeDelivery({ dedupeKey: direction, direction, payloadText: 'once',
          triggerType: direction === 'to_worker' ? 'attention_resolved' : 'audit_master_report',
          targetConversationId: direction === 'to_worker' ? 'worker' : 'master' }).record;
        await Promise.all([attemptSingleBridgeDelivery(ctx, item), flushPendingBridgeDeliveries(ctx)]);
        expect(store.getBridgeDelivery(item.id)?.status).toBe('sent');
        await attemptSingleBridgeDelivery(ctx, item);
      }
      expect(sends).toBe(2);
    } finally { store.close(); }
  });

  it('skips stale decisions and rechecks revisions after asynchronous busy checks', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const projectId = 'p', conversationId = 'conv-worker-1';
      const make = (title: string) => store.createTicket({ projectId, projectName: 'Demo', title, goal: title });
      const old = make('old'), current = make('current');
      const bind = (ticketId: string) => store.upsertAssignmentForConversation({ projectId, ticketId, conversationId });
      bind(current.id);
      let sends = 0;
      const fetchImpl: typeof fetch = async (input) => {
        if (String(input).endsWith('/GetConversation')) bind(current.id);
        if (String(input).endsWith('/SendUserCascadeMessage')) sends++;
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }));
      };
      for (const triggerType of ['attention_resolved','audit_revise','media_review','direct_chat_sync'] as const) {
        if (triggerType === 'audit_revise') bind(old.id);
        const { record } = store.enqueueBridgeDelivery({ dedupeKey: triggerType, direction: 'to_worker',
          sourceTicketId: old.id, targetConversationId: conversationId, triggerType, payloadText: 'old' });
        const result = await flushPendingBridgeDeliveries({ store, paths: fx.paths, env: fx.env, fetchImpl });
        expect(store.getBridgeDelivery(record.id)?.status).toBe('skipped');
        expect(result.skippedCount).toBe(1);
        expect(sends).toBe(0);
      }
    } finally { store.close(); }
  });

  it('selects oldest due deliveries before limiting the batch even behind 201 future retries', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      const nowMs = Date.now();
      for (let i = 0; i < 202; i++) {
        store.enqueueBridgeDelivery({ dedupeKey: String(i), direction: 'to_commander', targetConversationId: 'self',
          sourceConversationId: 'self', triggerType: 'audit_master_report', payloadText: 'test' });
      }
      store.raw.prepare("UPDATE bridge_deliveries SET created_at=?, next_retry_at=? WHERE dedupe_key!='0'")
        .run(new Date(nowMs).toISOString(), new Date(nowMs+60000).toISOString());
      store.raw.exec("UPDATE bridge_deliveries SET created_at='2020-01-01T00:00:00.000Z' WHERE dedupe_key='0'");
      saveWatcherPolicy(store, { coalesceWindowSec: 0, cooldownSec: 0 });
      await flushPendingBridgeDeliveries({ store, paths: fx.paths, env: fx.env, nowMs });
      expect(store.getBridgeDeliveryByDedupeKey('0')?.status).toBe('skipped');
      expect(store.getBridgeDeliveryByDedupeKey('1')?.status).toBe('pending');
      const due = store.listPendingBatch(new Date(nowMs + 60000).toISOString());
      expect(due.deliveries).toHaveLength(200);
      expect(due.deliveries[0]?.dedupeKey).toBe('1');
      expect(due.deliveries.at(-1)?.dedupeKey).toBe('200');
      const ctx = { store, paths: fx.paths, env: fx.env, nowMs: nowMs + 60000 };
      expect((await flushPendingBridgeDeliveries(ctx)).skippedCount).toBe(200);
      expect(store.getBridgeDeliveryByDedupeKey('201')?.status).toBe('pending');
      expect((await flushPendingBridgeDeliveries(ctx)).skippedCount).toBe(1);
      expect(store.getBridgeDeliveryByDedupeKey('201')?.status).toBe('skipped');
    } finally { store.close(); }
  });

  it('defers deliveries while targets are busy and flushes both to_worker and to_commander on idle', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const runStates = new Map<string, string>([
      ['conv-master-1', 'RUN_STATE_RUNNING'],
      ['conv-worker-1', 'RUN_STATE_RUNNING'],
    ]);
    const deliveredTo: Array<{ readonly cascadeId: string; readonly text: string }> = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        const cid = String(body.conversationId ?? '');
        return new Response(
          JSON.stringify({ conversation: { state: { runState: runStates.get(cid) ?? 'RUN_STATE_IDLE' } } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const items = (body.items as Array<{ text?: string }>) ?? [];
        deliveredTo.push({ cascadeId: String(body.cascadeId ?? ''), text: items[0]?.text ?? '' });
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      const settings = saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
      });
      saveWatcherPolicy(store, { coalesceWindowSec: 0, cooldownSec: 0 });

      const cmdItem = store.enqueueBridgeDelivery({
        dedupeKey: 'busy:cmd:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-worker-1',
        triggerType: 'audit_master_report',
        payloadText: '主控二审结论回传',
      }).record;
      const wrkItem = store.enqueueBridgeDelivery({
        dedupeKey: 'busy:wrk:1',
        direction: 'to_worker',
        targetConversationId: 'conv-worker-1',
        triggerType: 'attention_resolved',
        payloadText: '用户拍板请采用方案 A',
      }).record;

      const t0 = Date.now();
      const flushBusy = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0,
      });
      expect(flushBusy.sentCount).toBe(0);
      expect(flushBusy.deferredCount).toBe(2);
      expect(deliveredTo).toHaveLength(0);

      // Worker 先转空闲（超过 5s 重试延迟）：仅 Worker 收到拍板，Busy 主控继续留队
      runStates.set('conv-worker-1', 'RUN_STATE_IDLE');
      const flushWorkerIdle = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0 + 6_000,
      });
      expect(flushWorkerIdle.sentCount).toBe(1);
      expect(flushWorkerIdle.deferredCount).toBe(1);
      expect(deliveredTo.map((d) => d.cascadeId)).toEqual(['conv-worker-1']);
      expect(store.getBridgeDelivery(wrkItem.id)?.status).toBe('sent');
      expect(store.getBridgeDelivery(cmdItem.id)?.status).toBe('pending');

      // 主控也转空闲：自动补发主控通知
      runStates.set('conv-master-1', 'RUN_STATE_IDLE');
      const flushAllIdle = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0 + 12_000,
      });
      expect(flushAllIdle.sentCount).toBe(1);
      expect(flushAllIdle.deferredCount).toBe(0);
      expect(deliveredTo.map((d) => d.cascadeId)).toEqual(['conv-worker-1', 'conv-master-1']);
      expect(store.getBridgeDelivery(cmdItem.id)?.status).toBe('sent');
    } finally {
      store.close();
    }
  });

  it('coalesces multiple commander alerts within 10s window into one wakeup without double-counting', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const sentBodies: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), {
          status: 200,
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        const items = (body.items as Array<{ text?: string }>) ?? [];
        sentBodies.push(items[0]?.text ?? '');
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      const settings = saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
      });
      expect(loadWatcherPolicy(store)).toEqual(DEFAULT_WATCHER_POLICY);

      const d1 = store.enqueueBridgeDelivery({
        dedupeKey: 'coal:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w1',
        triggerType: 'worker_attention',
        payloadText: '项目 A 等待拍板',
        payloadPreview: '项目 A 待拍板',
      }).record;
      const d2 = store.enqueueBridgeDelivery({
        dedupeKey: 'coal:2',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w2',
        triggerType: 'worker_stalled',
        payloadText: '项目 B 静默超时',
        payloadPreview: '项目 B 静默',
      }).record;

      const earliestMs = Math.min(Date.parse(d1.createdAt), Date.parse(d2.createdAt));

      // t+5s 仍处于 10s 合并窗口内：两条均暂缓
      const earlyFlush = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: earliestMs + 5_000,
      });
      expect(earlyFlush.sentCount).toBe(0);
      expect(earlyFlush.deferredCount).toBe(2);
      expect(sentBodies).toHaveLength(0);

      // t+11s 超过 10s 合并窗口：两条合并为 1 条 SendUserCascadeMessage
      const mergedFlush = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: earliestMs + 11_000,
      });
      expect(mergedFlush.sentCount).toBe(2);
      expect(mergedFlush.deferredCount).toBe(0);
      expect(sentBodies).toHaveLength(1);
      expect(sentBodies[0]).toContain('[SuperAgent Deck 事件汇总 · 共 2 条通知]');
      expect(sentBodies[0]).toContain('项目 A 等待拍板');
      expect(sentBodies[0]).toContain('项目 B 静默超时');

      const secondary = store.getBridgeDelivery(d2.id);
      expect(secondary?.status).toBe('sent');
      expect(secondary?.lastError).toBe(`coalesced_with:${d1.id}`);
      expect(countActualCommanderWakeupsLastHour(store, earliestMs + 11_000)).toBe(1);
    } finally {
      store.close();
    }
  });

  it('enforces 30s cooldown and hourly circuit breaker for commander while keeping to_worker active', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const sentTargets: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), {
          status: 200,
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        sentTargets.push(String(body.cascadeId ?? ''));
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      const settings = saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
      });
      saveWatcherPolicy(store, {
        coalesceWindowSec: 0,
        cooldownSec: 30,
        maxWakeupsPerHour: 2,
      });

      const t0 = Date.now();
      store.enqueueBridgeDelivery({
        dedupeKey: 'lim:cmd:1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w1',
        triggerType: 'audit_master_report',
        payloadText: '唤醒 1',
      });
      const r1 = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0,
      });
      expect(r1.sentCount).toBe(1);

      // 10s 内触发冷却拦截
      const cmd2 = store.enqueueBridgeDelivery({
        dedupeKey: 'lim:cmd:2',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w1',
        triggerType: 'audit_master_report',
        payloadText: '唤醒 2',
      }).record;
      const r2 = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0 + 10_000,
      });
      expect(r2.sentCount).toBe(0);
      expect(r2.deferredCount).toBe(1);
      expect(store.getBridgeDelivery(cmd2.id)?.status).toBe('pending');

      // 超过 30s 冷却后成功发第 2 条（达到每小时上限 2）
      const r3 = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0 + 31_000,
      });
      expect(r3.sentCount).toBe(1);

      // 再过 31s 后发第 3 条：触发小时熔断 suppressed，但同期 to_worker 仍正常发出
      const cmd3 = store.enqueueBridgeDelivery({
        dedupeKey: 'lim:cmd:3',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w1',
        triggerType: 'audit_master_report',
        payloadText: '唤醒 3 应被熔断',
      }).record;
      const wrk = store.enqueueBridgeDelivery({
        dedupeKey: 'lim:wrk:1',
        direction: 'to_worker',
        targetConversationId: 'conv-w2',
        triggerType: 'attention_resolved',
        payloadText: '人工拍板放行',
      }).record;

      const r4 = await flushPendingBridgeDeliveries({
        store,
        paths: fx.paths,
        settings,
        env: fx.env,
        fetchImpl,
        nowMs: t0 + 62_000,
      });
      expect(r4.sentCount).toBe(1);
      expect(r4.suppressedCount).toBe(1);
      expect(store.getBridgeDelivery(cmd3.id)?.status).toBe('suppressed');
      expect(store.getBridgeDelivery(cmd3.id)?.lastError).toBe('circuit_breaker_hourly_limit');
      expect(store.getBridgeDelivery(wrk.id)?.status).toBe('sent');
      expect(sentTargets).toEqual(['conv-master-1', 'conv-master-1', 'conv-w2']);

      const status = buildBridgeStatusSummary(store, settings, { nowMs: t0 + 62_000 });
      expect(status.circuitOpen).toBe(true);
      expect(status.sentLastHour).toBe(2);
      expect(status.maxWakeupsPerHour).toBe(2);
    } finally {
      store.close();
    }
  });

  it('respects watcherEnabled=false in runWatcherTick and non-forced flush while allowing to_worker', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const sentTargets: string[] = [];

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), {
          status: 200,
        });
      }
      if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        sentTargets.push(String(body.cascadeId ?? ''));
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
        watcherEnabled: false,
      });
      const tkt = store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoOne',
        title: '禁用事件桥测试',
        goal: '验证不自动唤醒主控',
      });
      store.createAttention({
        ticketId: tkt.id,
        conversationId: 'conv-w1',
        question: '关闭开关后是否还唤醒？',
      });

      const cmd = store.enqueueBridgeDelivery({
        dedupeKey: 'disabled:cmd',
        direction: 'to_commander',
        targetConversationId: 'conv-master-1',
        sourceConversationId: 'conv-w1',
        triggerType: 'worker_attention',
        payloadText: '遗留主控消息',
      }).record;
      const wrk = store.enqueueBridgeDelivery({
        dedupeKey: 'disabled:wrk',
        direction: 'to_worker',
        targetConversationId: 'conv-w1',
        triggerType: 'attention_resolved',
        payloadText: '人工批复继续',
      }).record;

      const tick = await runWatcherTick({
        store,
        paths: fx.paths,
        instanceId: 'inst-off',
        env: fx.env,
        fetchImpl,
        nowMs: Date.now() + 20_000,
      });
      expect(tick.leaseHeld).toBe(true);
      expect(tick.enqueuedCount).toBe(0);
      expect(tick.flush.sentCount).toBe(1);
      expect(tick.flush.deferredCount).toBe(1);
      expect(store.getBridgeDelivery(wrk.id)?.status).toBe('sent');
      expect(store.getBridgeDelivery(cmd.id)?.status).toBe('pending');
      expect(sentTargets).toEqual(['conv-w1']);
    } finally {
      store.close();
    }
  });

  it('父会话等待子任务时不告警，自动丢弃排队中的旧静默告警', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    try {
      saveDeckSettings(fx.paths, { masterConversationId:'master', watcherEnabled:true, autoLlmAudit:false });
      saveWatcherPolicy(store,{coalesceWindowSec:0,cooldownSec:0});
      const created = new Date(Date.now()-900_000).toISOString();
      const parent = {conversationId:'video',title:'剪辑',preview:'',projectId:'proj-2',projectName:'DemoTwo',
        stepCount:2,notFullyIdle:true,status:'CASCADE_RUN_STATUS_IDLE',lastModifiedIso:created};
      insertSummaryRow(fx.paths.summariesDbPath,parent);
      insertSummaryRow(fx.paths.summariesDbPath,{...parent,conversationId:'child',parentId:'video',status:'CASCADE_RUN_STATUS_RUNNING'});
      writeTranscriptSteps(fx.paths.brainDir,'video',[{step_index:1,type:'PLANNER_RESPONSE',status:'PENDING',
        created_at:created,tool_calls:[{name:'run_command',args:{}}]}]);
      const old=store.enqueueBridgeDelivery({dedupeKey:'stalled:video:1',direction:'to_commander',
        targetConversationId:'master',sourceConversationId:'video',triggerType:'worker_stalled',payloadText:'旧静默告警'});
      const res=await runWatcherTick({store,paths:fx.paths,instanceId:'bg',env:fx.env,nowMs:Date.now()+1000,
        fetchImpl:async()=>new Response('{}',{status:200})});
      const card=res.liveState?.projects.find(c=>c.project.id==='proj-2');
      expect(card?.status).toBe('working');
      expect(card?.liveSnapshots[0]?.runtimeHint).toBe('子 Agent 执行中');
      expect(res.enqueuedCount).toBe(0);
      expect(store.getBridgeDelivery(old.record.id)?.lastError).toBe('stale_execution_alert');
    } finally { store.close(); }
  });

  it('runs headless ticks to advance transcript_cursors, run L1 audit, sync session_catalog, and enqueue high-priority alerts', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const nowMs = Date.now();
    const isoAt = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

    try {
      saveDeckSettings(fx.paths, {
        memoryConsent: 'granted',
        masterConversationId: 'conv-master-1',
        watcherEnabled: true,
        autoLlmAudit: false,
      });
      saveWatcherPolicy(store, { coalesceWindowSec: 0, cooldownSec: 0 });

      // proj-1: pending attention
      const tAtt = store.createTicket({
        projectId: 'proj-1',
        projectName: 'DemoOne',
        title: '待拍板工单',
        goal: '验证 attention 唤醒',
      });
      store.createAttention({
        ticketId: tAtt.id,
        conversationId: 'conv-att-1',
        question: '选方案 X 还是 Y？',
        options: ['方案 X', '方案 Y'],
      });
      store.updateTicketStage(tAtt.id, 'person/attention');

      // proj-2: running & stalled > 180s
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-stall-1',
        title: '卡死审批任务',
        preview: '等待命令执行',
        projectId: 'proj-2',
        projectName: 'DemoTwo',
        stepCount: 2,
        notFullyIdle: true,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        lastModifiedIso: isoAt(-400_000),
      });
      writeTranscriptSteps(fx.paths.brainDir, 'conv-stall-1', [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: isoAt(-420_000),
          content: '执行长命令',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'PENDING',
          created_at: isoAt(-400_000),
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm build"', toolSummary: '"Build"' } }],
        },
      ]);

      // proj-3: 刚结束但改后未重跑 -> 无头 L1 自动对拍检出 contradiction -> high_risk 唤醒
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-contra-1',
        title: '改后未测任务',
        preview: '全部测试已通过',
        projectId: 'proj-3',
        projectName: 'DemoThree',
        stepCount: 6,
        notFullyIdle: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedIso: isoAt(-15_000),
      });
      writeTranscriptSteps(fx.paths.brainDir, 'conv-contra-1', [
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: isoAt(-40_000),
          content: '修改并测试',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoAt(-35_000),
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Test"' } }],
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: isoAt(-30_000),
          content: 'Command exited with code 0.\npassed',
        },
        {
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoAt(-20_000),
          tool_calls: [{ name: 'edit_file', args: { Path: '"src/core.ts"' } }],
        },
        {
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: isoAt(-18_000),
          content: 'Edited src/core.ts',
        },
        {
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: isoAt(-15_000),
          content: '全部测试已通过！',
        },
      ]);

      const sentPayloads: string[] = [];
      let catalogSyncedAt = 0;
      let liveCallbackCount = 0;
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/product.v1.ConversationService/GetConversation')) {
          return new Response(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }), {
            status: 200,
          });
        }
        if (url.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          const items = (body.items as Array<{ text?: string }>) ?? [];
          sentPayloads.push(items[0]?.text ?? '');
          return new Response('{}', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      };

      const res = await runWatcherTick({
        store,
        paths: fx.paths,
        instanceId: 'inst-headless',
        env: fx.env,
        fetchImpl,
        nowMs,
        lastCatalogSyncMs: 0,
        onCatalogSynced: (ts) => {
          catalogSyncedAt = ts;
        },
        onLiveState: () => {
          liveCallbackCount += 1;
        },
      });

      expect(res.leaseHeld).toBe(true);
      expect(res.enqueuedCount).toBe(3);
      expect(res.flush.sentCount).toBe(3);
      expect(liveCallbackCount).toBe(1);
      expect(catalogSyncedAt).toBe(nowMs);

      // 脱离 UI 轮询后 transcript_cursors、session_catalog 与 L1 自动对拍仍正常落盘
      expect(store.getTranscriptCursor('conv-stall-1')?.lastStepIndex).toBe(1);
      expect(store.getTranscriptCursor('conv-contra-1')?.lastStepIndex).toBe(5);
      expect(store.listSessionCatalog({ limit: 10 }).length).toBeGreaterThanOrEqual(2);
      const audits = store.listAuditsByConversation('conv-contra-1', 5);
      expect(audits[0]?.verdict).toBe('contradiction');

      // 三类高优唤醒合并发给主控
      expect(sentPayloads).toHaveLength(1);
      expect(sentPayloads[0]).toContain('[SuperAgent Deck 事件汇总 · 共 3 条通知]');
      expect(sentPayloads[0]).toContain('选方案 X 还是 Y');
      expect(sentPayloads[0]).toContain('DemoTwo');
      expect(sentPayloads[0]).toContain('DemoThree');
    } finally {
      store.close();
    }
  });

  it('recovers stale or terminated deep audits without overwriting completed audits and preserves failure events', () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const nowMs = Date.UTC(2026, 11, 14, 12, 0, 0);
    const emptyEvidence = {
      conversationId: 'c',
      fileExists: true,
      totalSteps: 2,
      lastStepIndex: 1,
      commands: [],
      modifiedFiles: ['src/a.ts'],
      errors: [],
      truncatedStepsCount: 0,
      lastUserInput: 'do',
      lastAssistantReply: 'done',
      claimRisks: [],
      suggestedVerdict: 'pass_offline' as const,
    };

    try {
      // 1) 超过 30 分钟仍 running 的僵尸审核 -> 自动回收为 failed 并留存事件
      const staleAud = store.insertAudit({
        conversationId: 'conv-stale-1',
        verdict: 'pass_offline',
        evidence: { ...emptyEvidence, conversationId: 'conv-stale-1' },
        notes: '[自动对拍]',
        deepStatus: 'running',
        auditorConversationId: 'conv-aud-timeout',
      });
      store.raw
        .prepare('UPDATE audits SET audited_at = ? WHERE id = ?')
        .run(new Date(nowMs - 35 * 60_000).toISOString(), staleAud.id);

      // 2) 审计会话已被终止 (killed) 且无裁决 -> 立即回收为 failed
      const killedAud = store.insertAudit({
        conversationId: 'conv-killed-1',
        verdict: 'pass_offline',
        evidence: { ...emptyEvidence, conversationId: 'conv-killed-1' },
        notes: '[自动对拍]',
        deepStatus: 'running',
        auditorConversationId: 'conv-aud-killed',
      });
      store.raw
        .prepare('UPDATE audits SET audited_at = ? WHERE id = ?')
        .run(new Date(nowMs - 30_000).toISOString(), killedAud.id);
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-aud-killed',
        title: '被终止的审计',
        preview: '',
        projectId: 'outside-of-project',
        projectName: 'outside',
        stepCount: 2,
        notFullyIdle: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedIso: new Date(nowMs - 10_000).toISOString(),
      });
      const sumDb = new DatabaseSync(fx.paths.summariesDbPath);
      try {
        sumDb
          .prepare('UPDATE conversation_summaries SET killed = 1 WHERE conversation_id = ?')
          .run('conv-aud-killed');
      } finally {
        sumDb.close();
      }

      // 3) 已有 newer completed 记录 -> 不得覆盖 completed，并将同会话残余 running 收口为 completed
      const oldRunning = store.insertAudit({
        conversationId: 'conv-done-1',
        verdict: 'pass_offline',
        evidence: { ...emptyEvidence, conversationId: 'conv-done-1' },
        notes: '[自动对拍]',
        deepStatus: 'running',
      });
      store.raw
        .prepare('UPDATE audits SET audited_at = ? WHERE id = ?')
        .run(new Date(nowMs - 40 * 60_000).toISOString(), oldRunning.id);
      const completedAud = store.insertAudit({
        conversationId: 'conv-done-1',
        verdict: 'pass_offline',
        evidence: { ...emptyEvidence, conversationId: 'conv-done-1' },
        notes: '[独立二审] 通过',
        auditTier: 'deep_ai',
        deepStatus: 'completed',
        auditorConversationId: 'conv-aud-done',
      });
      store.raw
        .prepare('UPDATE audits SET audited_at = ? WHERE id = ?')
        .run(new Date(nowMs - 5 * 60_000).toISOString(), completedAud.id);

      const res = recoverStaleDeepAudits(store, fx.paths, { nowMs });
      expect(res.failedAuditIds.slice().sort()).toEqual([killedAud.id, staleAud.id].sort());
      expect(res.completedCount).toBe(1);
      expect(store.getAudit(staleAud.id)?.deepStatus).toBe('failed');
      expect(store.getAudit(staleAud.id)?.notes).toContain('[自动回收]');
      expect(store.getAudit(killedAud.id)?.deepStatus).toBe('failed');
      expect(store.getAudit(oldRunning.id)?.deepStatus).toBe('completed');
      expect(store.getAudit(completedAud.id)?.deepStatus).toBe('completed');
      expect(
        store
          .listActivityEvents({ conversationId: 'conv-stale-1', limit: 5 })
          .some((e) => e.eventType === 'audit' && e.payload.auditStaleRecovered === true),
      ).toBe(true);
    } finally {
      store.close();
    }
  });

  it('delivers to_worker audit_revise deliveries even when to_commander hourly circuit breaker is open', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const nowMs = Date.now();
    const workerReceived: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const u = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (u.endsWith('/product.v1.ConversationService/GetConversation')) {
        return new Response(
          JSON.stringify({ conversation: { id: body.conversationId, status: 'CASCADE_RUN_STATUS_IDLE' } }),
          { status: 200 },
        );
      }
      if (u.endsWith('/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage')) {
        workerReceived.push(String(body.cascadeId ?? body.conversationId ?? ''));
        return new Response('{}', { status: 200 });
      }
      return new Response('{}', { status: 200 });
    };

    try {
      saveDeckSettings(fx.paths, { watcherEnabled: true, masterConversationId: 'conv-master-cb' });
      saveWatcherPolicy(store, { maxWakeupsPerHour: 1, cooldownSec: 0, coalesceWindowSec: 0 });
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-master-cb',
        title: 'Master',
        preview: '',
        projectId: 'outside-of-project',
        projectName: 'outside',
        stepCount: 2,
        notFullyIdle: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedIso: new Date(nowMs - 10_000).toISOString(),
      });
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-worker-revise',
        title: 'Worker Revise',
        preview: '',
        projectId: 'proj-1',
        projectName: 'DemoOne',
        stepCount: 4,
        notFullyIdle: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedIso: new Date(nowMs - 5_000).toISOString(),
      });

      // 消耗完 1/h 主控唤醒配额 -> 触发主控熔断
      const { record: priorMaster } = store.enqueueBridgeDelivery({
        dedupeKey: 'prior-master-1',
        direction: 'to_commander',
        targetConversationId: 'conv-master-cb',
        triggerType: 'worker_ready',
        payloadText: '已消耗配额',
      });
      store.updateBridgeDeliveryStatus(priorMaster.id, {
        status: 'sent',
        incrementAttempt: true,
        sentAt: new Date(nowMs - 30_000).toISOString(),
      });

      const { record: cmdSuppressed } = store.enqueueBridgeDelivery({
        dedupeKey: 'cmd-after-limit',
        direction: 'to_commander',
        targetConversationId: 'conv-master-cb',
        triggerType: 'worker_ready',
        payloadText: '应被主控熔断压制',
      });
      const { record: workerRevise } = store.enqueueBridgeDelivery({
        dedupeKey: 'audit_revise:aud-cb-1',
        direction: 'to_worker',
        targetConversationId: 'conv-worker-revise',
        triggerType: 'audit_revise',
        payloadText: '[独立二审退回整改 · 第 1/2 轮] 请补充单测',
      });

      const flushRes = await flushPendingBridgeDeliveries(
        { store, paths: fx.paths, env: fx.env, fetchImpl, nowMs },
        { ignoreSchedule: true },
      );

      expect(flushRes.sentCount).toBe(1);
      expect(flushRes.suppressedCount).toBe(1);
      expect(workerReceived).toEqual(['conv-worker-revise']);
      expect(store.getBridgeDelivery(workerRevise.id)?.status).toBe('sent');
      expect(store.getBridgeDelivery(cmdSuppressed.id)?.status).toBe('suppressed');
    } finally {
      store.close();
    }
  });

  it('fast-skips watcher ticks when watcherEnabled=false and queues are empty, skips unchanged session_catalog writes, and adapts polling intervals', async () => {
    const fx = createWatcherFixture();
    const store = openLedgerDb(fx.paths.superagentDbPath);
    const nowMs = Date.now();
    try {
      insertSummaryRow(fx.paths.summariesDbPath, {
        conversationId: 'conv-idle-cat',
        title: '空闲任务',
        preview: '已完成',
        projectId: 'proj-1',
        projectName: 'DemoOne',
        stepCount: 4,
        notFullyIdle: false,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedIso: new Date(nowMs - 10_000).toISOString(),
      });

      resetIoMetrics();
      const firstWritten = syncRecentSessionCatalog(store, fx.paths, nowMs);
      expect(firstWritten).toBe(1);
      const tokenAfterSync = store.getMutationToken();
      const secondWritten = syncRecentSessionCatalog(store, fx.paths, nowMs + 60_000);
      expect(secondWritten).toBe(0);
      expect(store.getMutationToken()).toBe(tokenAfterSync);
      expect(getIoMetricsSnapshot().counters.sessionCatalogSkips).toBe(1);

      // watcherEnabled=false 且 Outbox/写入队列为空时：零宿主库扫描快退
      saveDeckSettings(fx.paths, { watcherEnabled: false, memoryConsent: 'granted' });
      resetIoMetrics();
      const skippedTick = await runWatcherTick({
        store,
        paths: fx.paths,
        instanceId: 'inst-fast-skip',
        env: fx.env,
        nowMs: nowMs + 120_000,
      });
      expect(skippedTick.leaseHeld).toBe(true);
      expect(skippedTick.liveState).toBeNull();
      expect(getIoMetricsSnapshot().counters.watcherFastSkippedTicks).toBe(1);
      expect(getIoMetricsSnapshot().counters.summariesDbOpens).toBe(0);

      // 自适应巡检周期：禁用空闲=60s，全空闲=45s，待拍板=15s，执行中=6s
      expect(
        computeAdaptiveWatcherIntervalMs({
          watcherEnabled: false,
          policyPollIntervalSec: 6,
          liveState: null,
        }),
      ).toBe(60_000);
      const baseLive = {
        generatedAt: new Date(nowMs).toISOString(),
        runtimeEnv: { hasLsAddress: true, hasCsrfToken: true },
        kpis: {
          attention: 0,
          blockedOrStalled: 0,
          review: 0,
          working: 0,
          idleProjects: 3,
          totalProjects: 3,
          activeConversations: 0,
          needsMyAction: 0,
          auditPending: 0,
          reportOverdue: 0,
        },
        superAgentBrief: {
          headline: 'ok',
          subheadline: '',
          actionItems: [],
          auditInboxCount: 0,
          auditBlockedProjects: [],
          overdueCount: 0,
        },
        attentionQueue: [],
        projects: [],
        recentEvents: [],
      };
      expect(
        computeAdaptiveWatcherIntervalMs({
          watcherEnabled: true,
          policyPollIntervalSec: 6,
          liveState: baseLive,
        }),
      ).toBe(45_000);
      expect(
        computeAdaptiveWatcherIntervalMs({
          watcherEnabled: true,
          policyPollIntervalSec: 6,
          liveState: { ...baseLive, kpis: { ...baseLive.kpis, attention: 1, needsMyAction: 1 } },
        }),
      ).toBe(15_000);
      const inbox = {unread:1,latest:[]};
      expect(computeAdaptiveWatcherIntervalMs({
        watcherEnabled:true, policyPollIntervalSec:6, liveState:{...baseLive,textInbox:inbox},
      })).toBe(15_000);
      const now = Date.now();
      expect(liveStateTtlMs(store,baseLive,now,180)).toBe(50_000);
      expect(liveStateTtlMs(store,baseLive,now,180,inbox)).toBe(20_000);
      const active = {...baseLive,kpis:{...baseLive.kpis,working:1}};
      const ttlMs = liveStateTtlMs(store,active,now,180);
      expect(ttlMs).toBe(12_000);
      const cache = createLiveStateCache();
      cache.set({signature:'a',builtAtMs:now,ttlMs,textInboxNextExpiryMs:Infinity,postProcessed:true,
        lsEndpoint:null,baseLive:active,textInbox:inbox,trackedTranscripts:[]});
      expect(cache.get('a',now+6000,true)?.baseLive).toBe(active);
      expect(cache.get('b',now+6000,true)).toBeNull();
      expect(cache.get('a',now+12000,true)).toBeNull();
      cache.set({signature:'a',builtAtMs:now,ttlMs,textInboxNextExpiryMs:now+2600,postProcessed:true,
        lsEndpoint:null,baseLive:active,textInbox:inbox,trackedTranscripts:[]});
      expect(cache.get('a',now+2000,true)?.textInbox?.unread).toBe(1);
      expect(cache.get('a',now+2600,true)).toBeNull();
      expect(cache.get('b',now+100,true)).toBeNull();
      const timed = {...active,projects:[{
        activeTicket:{stage:'working/active',createdAt:new Date(now-59000).toISOString(),heartbeatIntervalSec:60},
        liveSnapshots:[{lastStepMs:now-178000}],
      }]} as unknown as typeof baseLive;
      expect(liveStateTtlMs(store,timed,now,180)).toBe(1000);
      expect(liveStateTtlMs(store,timed,now+1000,180)).toBe(1000);
      expect(
        computeAdaptiveWatcherIntervalMs({
          watcherEnabled: true,
          policyPollIntervalSec: 6,
          liveState: { ...baseLive, kpis: { ...baseLive.kpis, working: 1 } },
        }),
      ).toBe(6_000);
    } finally {
      store.close();
    }
  });
});
