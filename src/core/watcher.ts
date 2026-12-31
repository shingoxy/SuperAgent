import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { listConversationSummaries, withSummariesDb } from './antigravity-read.js';
import { recoverStaleDeepAudits } from './auto-audit.js';
import { appendBridgeLog, sanitizeBridgeLogText } from './bridge-log.js';
import type { LedgerStore } from './db.js';
import { recordIoMetric } from './io-metrics.js';
import { resolveLanguageServerEndpoint, type ResolvedLsEndpoint } from './ls-discovery.js';
import { extractTopicsFromText, matchProjectForPathOrText } from './memory-sync.js';
import { createOutsideProject, loadProjects } from './projects.js';
import { isOpenStage } from './ticket-stage.js';
import { loadDeckSettings } from './settings.js';
import type {
  BridgeDeliveryRecord,
  ConversationSummary,
  DeckBridgeStatus,
  DeckLiveState,
  DeckUserSettings,
  ProjectInfo,
  ResolvedPaths,
  SessionCatalogRecord,
  WatcherPolicy,
} from './types.js';
import { checkConversationBusy, sendSuperAgentMessage } from '../mcp/dispatch.js';
import { buildLiveState } from '../mcp/live-state.js';

export { recoverStaleDeepAudits };

export const DEFAULT_WATCHER_POLICY: WatcherPolicy = {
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
};

const WATCHER_POLICY_META_KEY = 'watcher_policy_json';
const DEFAULT_LEASE_TTL_MS = 30_000;
const BUSY_RETRY_DELAY_MS = 5_000;
const MAX_DELIVERY_ATTEMPTS = 12;
const CATALOG_SYNC_INTERVAL_MS = 60_000;

export interface WatcherRuntimeContext {
  readonly readSummaries?: typeof withSummariesDb;
  readonly store: LedgerStore;
  readonly paths: ResolvedPaths;
  readonly instanceId: string;
  readonly ownerPid?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: number;
  readonly leaseTtlMs?: number;
  readonly activeAuditProjectIds?: ReadonlySet<string>;
  readonly onLiveState?: (
    live: DeckLiveState,
    settings: DeckUserSettings,
    lsEndpoint: ResolvedLsEndpoint | null,
    nowMs: number,
    extra?: {
      readonly summariesDb?: DatabaseSync | null;
      readonly recentConversations?: readonly ConversationSummary[];
      readonly fromSharedCache?: boolean;
      readonly nextExpiryMs?: number;
    },
  ) => DeckLiveState | void;
  readonly getSharedLiveState?: (
    nowMs: number,
    settings: DeckUserSettings,
    lsEndpoint: ResolvedLsEndpoint | null,
  ) => DeckLiveState | null;
  readonly onWriteQueuePending?: (lsEndpoint: ResolvedLsEndpoint | null) => void;
  readonly onDeliveriesChanged?: () => void;
  readonly lastCatalogSyncMs?: number;
  readonly onCatalogSynced?: (nowMs: number) => void;
}

export interface ImmediateBridgeDeliveryOutcome {
  readonly delivery: BridgeDeliveryRecord;
  readonly delivered: boolean;
  readonly mode: 'sent_existing' | 'busy' | 'unavailable' | 'skipped';
  readonly targetBusy?: boolean;
  readonly targetRunState?: string;
  readonly error?: string;
}

export interface FlushDeliveriesResult {
  readonly sentCount: number;
  readonly deferredCount: number;
  readonly suppressedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly lastError: string | null;
}

export interface WatcherTickResult {
  readonly leaseHeld: boolean;
  readonly enqueuedCount: number;
  readonly flush: FlushDeliveriesResult;
  readonly liveState: DeckLiveState | null;
}

export interface WatcherLoopController {
  readonly instanceId: string;
  isLeaseHeld(): boolean;
  getLastError(): string | null;
  runOnce(): Promise<WatcherTickResult>;
  notifyActivity?(): void;
  stop(): void;
}

export interface AdaptiveWatcherIntervalInput {
  readonly watcherEnabled: boolean;
  readonly policyPollIntervalSec: number;
  readonly liveState: DeckLiveState | null;
  readonly enqueuedCount?: number;
  readonly deferredCount?: number;
  readonly hasPendingDeliveries?: boolean;
  readonly hasWaitingDispatches?: boolean;
}

// 依据当前项目活跃度与队列深度计算后台 Watcher 自适应巡检间隔，空闲时安全退避降低读盘
export function computeAdaptiveWatcherIntervalMs(input: AdaptiveWatcherIntervalInput): number {
  const baseMs = Math.max(2, input.policyPollIntervalSec) * 1000;
  if (!input.watcherEnabled && !input.hasPendingDeliveries && !input.hasWaitingDispatches) {
    return Math.max(baseMs, 60_000);
  }
  if (
    (input.enqueuedCount ?? 0) > 0 ||
    (input.deferredCount ?? 0) > 0 ||
    input.hasPendingDeliveries ||
    input.hasWaitingDispatches
  ) {
    return baseMs;
  }
  const live = input.liveState;
  if (!live) {
    return Math.max(baseMs, 45_000);
  }
  if (
    live.kpis.working > 0 ||
    live.kpis.activeConversations > 0 ||
    live.projects.some((p) => p.deepAuditRunning)
  ) {
    return baseMs;
  }
  if (
    live.kpis.needsMyAction > 0 ||
    live.kpis.attention > 0 ||
    live.kpis.review > 0 ||
    live.kpis.blockedOrStalled > 0 ||
    (live.mediaPending?.length ?? 0) > 0 ||
    (live.textInbox?.unread ?? 0) > 0
  ) {
    return Math.max(baseMs, 15_000);
  }
  return Math.max(baseMs, 45_000);
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

// 从 schema_meta 读取事件桥策略并安全回退默认值
export function loadWatcherPolicy(store: LedgerStore): WatcherPolicy {
  const raw = store.getMetaValue(WATCHER_POLICY_META_KEY);
  if (!raw) return DEFAULT_WATCHER_POLICY;
  try {
    const parsed = JSON.parse(raw) as Partial<WatcherPolicy> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_WATCHER_POLICY;
    return {
      notifyWorkerOnResolve:
        typeof parsed.notifyWorkerOnResolve === 'boolean'
          ? parsed.notifyWorkerOnResolve
          : DEFAULT_WATCHER_POLICY.notifyWorkerOnResolve,
      wakeOnAttention:
        typeof parsed.wakeOnAttention === 'boolean'
          ? parsed.wakeOnAttention
          : DEFAULT_WATCHER_POLICY.wakeOnAttention,
      wakeOnStalled:
        typeof parsed.wakeOnStalled === 'boolean'
          ? parsed.wakeOnStalled
          : DEFAULT_WATCHER_POLICY.wakeOnStalled,
      wakeOnAuditHighRisk:
        typeof parsed.wakeOnAuditHighRisk === 'boolean'
          ? parsed.wakeOnAuditHighRisk
          : DEFAULT_WATCHER_POLICY.wakeOnAuditHighRisk,
      wakeOnWorkerReady:
        typeof parsed.wakeOnWorkerReady === 'boolean'
          ? parsed.wakeOnWorkerReady
          : DEFAULT_WATCHER_POLICY.wakeOnWorkerReady,
      wakeOnReportOverdue:
        typeof parsed.wakeOnReportOverdue === 'boolean'
          ? parsed.wakeOnReportOverdue
          : DEFAULT_WATCHER_POLICY.wakeOnReportOverdue,
      coalesceWindowSec: clampInt(
        parsed.coalesceWindowSec,
        DEFAULT_WATCHER_POLICY.coalesceWindowSec,
        0,
        300,
      ),
      cooldownSec: clampInt(parsed.cooldownSec, DEFAULT_WATCHER_POLICY.cooldownSec, 0, 600),
      maxWakeupsPerHour: clampInt(
        parsed.maxWakeupsPerHour,
        DEFAULT_WATCHER_POLICY.maxWakeupsPerHour,
        1,
        200,
      ),
      pollIntervalSec: clampInt(
        parsed.pollIntervalSec,
        DEFAULT_WATCHER_POLICY.pollIntervalSec,
        2,
        120,
      ),
    };
  } catch {
    return DEFAULT_WATCHER_POLICY;
  }
}

// 持久化事件桥策略补丁
export function saveWatcherPolicy(
  store: LedgerStore,
  patch: Partial<WatcherPolicy>,
): WatcherPolicy {
  const current = loadWatcherPolicy(store);
  const next: WatcherPolicy = {
    notifyWorkerOnResolve:
      typeof patch.notifyWorkerOnResolve === 'boolean'
        ? patch.notifyWorkerOnResolve
        : current.notifyWorkerOnResolve,
    wakeOnAttention:
      typeof patch.wakeOnAttention === 'boolean'
        ? patch.wakeOnAttention
        : current.wakeOnAttention,
    wakeOnStalled:
      typeof patch.wakeOnStalled === 'boolean' ? patch.wakeOnStalled : current.wakeOnStalled,
    wakeOnAuditHighRisk:
      typeof patch.wakeOnAuditHighRisk === 'boolean'
        ? patch.wakeOnAuditHighRisk
        : current.wakeOnAuditHighRisk,
    wakeOnWorkerReady:
      typeof patch.wakeOnWorkerReady === 'boolean'
        ? patch.wakeOnWorkerReady
        : current.wakeOnWorkerReady,
    wakeOnReportOverdue:
      typeof patch.wakeOnReportOverdue === 'boolean'
        ? patch.wakeOnReportOverdue
        : current.wakeOnReportOverdue,
    coalesceWindowSec: clampInt(
      patch.coalesceWindowSec,
      current.coalesceWindowSec,
      0,
      300,
    ),
    cooldownSec: clampInt(patch.cooldownSec, current.cooldownSec, 0, 600),
    maxWakeupsPerHour: clampInt(
      patch.maxWakeupsPerHour,
      current.maxWakeupsPerHour,
      1,
      200,
    ),
    pollIntervalSec: clampInt(patch.pollIntervalSec, current.pollIntervalSec, 2, 120),
  };
  store.setMetaValue(WATCHER_POLICY_META_KEY, JSON.stringify(next));
  return next;
}

// 解析置顶总控会话 ID：优先显式配置，回退最近一次非审核员主控会话事件
export function resolveMasterConversationId(
  store: LedgerStore,
  settings: DeckUserSettings,
): string | null {
  const explicit = settings.masterConversationId?.trim();
  if (explicit) return explicit;
  const ev = store
    .listActivityEvents({ limit: 40 })
    .find(
      (e) =>
        e.eventType === 'chat' &&
        e.conversationId &&
        e.payload.role !== 'auditor' &&
        (e.payload.isSuperAgentMain === true || e.payload.role === 'superagent'),
    );
  return ev?.conversationId?.trim() || null;
}

// 计算近 1 小时实际触发的主控唤醒次数（同批合并的附属记录不重复计入）
export function countActualCommanderWakeupsLastHour(
  store: LedgerStore,
  nowMs = Date.now(),
): number {
  const sinceIso = new Date(nowMs - 3_600_000).toISOString();
  const rows = store.raw
    .prepare(
      `SELECT COUNT(*) AS c FROM bridge_deliveries
       WHERE direction = 'to_commander'
         AND trigger_type <> 'direct_chat_sync' AND status = 'sent'
         AND COALESCE(sent_at, created_at) >= ?
         AND (last_error IS NULL OR last_error NOT LIKE 'coalesced_with:%')`,
    )
    .get(sinceIso) as { c?: number } | undefined;
  return Number(rows?.c ?? 0);
}

// 生成给 DeckliveState 与 ui_bridge_control 的紧凑事件桥状态摘要
export function buildBridgeStatusSummary(
  store: LedgerStore,
  settings: DeckUserSettings,
  runtime: {
    readonly leaseHeld?: boolean;
    readonly lastError?: string | null;
    readonly nowMs?: number;
  } = {},
): DeckBridgeStatus {
  const nowMs = runtime.nowMs ?? Date.now();
  const policy = loadWatcherPolicy(store);
  const pendingCount = store.countBridgeDeliveriesSince({ status: 'pending', sinceIso: '' });
  const failedList = store.listBridgeDeliveries({ status: 'failed', limit: 200 });
  const sentLastHour = countActualCommanderWakeupsLastHour(store, nowMs);
  return {
    enabled: settings.watcherEnabled !== false,
    leaseHeld: Boolean(runtime.leaseHeld),
    masterConversationId: resolveMasterConversationId(store, settings),
    pendingCount,
    failedCount: failedList.length,
    sentLastHour,
    maxWakeupsPerHour: policy.maxWakeupsPerHour,
    circuitOpen: sentLastHour >= policy.maxWakeupsPerHour,
    lastError: runtime.lastError ?? failedList[0]?.lastError ?? null,
  };
}

function isAuditorConversation(store: LedgerStore, conversationId: string): boolean {
  return store
    .listActivityEvents({ conversationId, limit: 10 })
    .some((e) => e.eventType === 'chat' && e.payload.role === 'auditor');
}

function nextBackoffIso(attemptCountAfterFail: number, nowMs: number): string {
  const delayMs = Math.min(120_000, BUSY_RETRY_DELAY_MS * 2 ** Math.min(4, attemptCountAfterFail));
  return new Date(nowMs + delayMs).toISOString();
}

// 重试时清空上次错误，重新给予完整等待窗口。兼容旧队列中未记录首次忙态时间的项。
function busyExpired(item: BridgeDeliveryRecord, now: number): boolean {
  if (!item.lastError?.startsWith('target_busy:')) return false;
  const start = Number(item.lastError.split(':')[1]) || Date.parse(item.createdAt);
  return now - start >= 86_400_000;
}

function busyReason(item: BridgeDeliveryRecord, now: number, state?: string | null): string {
  const start = item.lastError?.startsWith('target_busy:') && Number(item.lastError.split(':')[1]);
  return `target_busy:${start || now}:${state ?? 'RUNNING'}`;
}

// 即时投递和后台批处理共用同一原子抢占。崩溃后租约到期可重试。
function claimDelivery(store: LedgerStore, item: BridgeDeliveryRecord): (() => void) | null {
  const key = 'delivery_claim:' + item.id;
  const now = Date.now();
  const token = String(now + 120_000);
  const result = store.raw.prepare(`INSERT INTO schema_meta(key,value)
    SELECT ?,? FROM bridge_deliveries WHERE id=? AND status='pending'
    AND attempt_count=? AND next_retry_at IS ?
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(value AS INTEGER)<=?`)
    .run(key, token, item.id, item.attemptCount, item.nextRetryAt, now);
  if (!result.changes) return null;
  return () => {
    if (store.raw.isOpen) store.raw.prepare('DELETE FROM schema_meta WHERE key=? AND value=?').run(key, token);
  };
}

// 执行单条 Outbox 消息的即时投递尝试：忙态留队待补发、成功置 sent、失败按指数退避
export async function attemptSingleBridgeDelivery(
  ctx: {
    readonly store: LedgerStore;
    readonly paths: ResolvedPaths;
    readonly settings: DeckUserSettings;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly nowMs?: number;
  },
  delivery: BridgeDeliveryRecord,
): Promise<ImmediateBridgeDeliveryOutcome> {
  const release = claimDelivery(ctx.store, delivery);
  if (!release) return { delivery: ctx.store.getBridgeDelivery(delivery.id) ?? delivery, delivered: false, mode: 'skipped' };
  try {
    return await deliverClaimed(ctx, delivery);
  } finally {
    release();
  }
}

async function deliverClaimed(
  ctx: Parameters<typeof attemptSingleBridgeDelivery>[0],
  delivery: BridgeDeliveryRecord,
): Promise<ImmediateBridgeDeliveryOutcome> {
  const env = ctx.env ?? process.env;
  const fetchFn = ctx.fetchImpl ?? fetch;
  const nowMs = ctx.nowMs ?? Date.now();
  const nowStr = new Date(nowMs).toISOString();

  // 无工单的直聊仅在目标仍未绑定时可投递。主控消息的来源工单不属于目标会话。
  const stillBound = () => {
    if (delivery.direction !== 'to_worker') return true;
    const asg = ctx.store.getAssignmentByConversation(delivery.targetConversationId);
    if (!asg) return delivery.sourceTicketId === null;
    const ticket = ctx.store.getTicket(asg.ticketId);
    if (!ticket || ticket.projectId !== asg.projectId || asg.ticketId !== delivery.sourceTicketId) return false;
    // 迟到的自动整改不能在写入权已转交后再次唤醒原 Worker。
    return delivery.triggerType !== 'audit_revise' || (ticket.accessMode !== 'read' && isOpenStage(ticket.stage));
  };
  const skipRebound = (): ImmediateBridgeDeliveryOutcome => {
    const skipped = ctx.store.updateBridgeDeliveryStatus(delivery.id, {
      status: 'skipped', nextRetryAt: null, lastError: '原会话绑定已变更，取消投递',
    }) ?? delivery;
    return { delivery: skipped, delivered: false, mode: 'skipped' };
  };
  if (!stillBound()) return skipRebound();

  // 严禁自唤醒：来源会话等于目标会话时直接跳过
  if (
    delivery.direction === 'to_commander' &&
    delivery.sourceConversationId &&
    delivery.sourceConversationId === delivery.targetConversationId
  ) {
    const skipped =
      ctx.store.updateBridgeDeliveryStatus(delivery.id, {
        status: 'skipped',
        lastError: 'self_wake_blocked',
      }) ?? delivery;
    return { delivery: skipped, delivered: false, mode: 'skipped' };
  }

  if (busyExpired(delivery, nowMs)) {
    const failed = ctx.store.updateBridgeDeliveryStatus(delivery.id, {
      status: 'failed', nextRetryAt: null, lastError: '目标持续忙碌超过 24 小时，请确认后手动重试',
    }) ?? delivery;
    return { delivery: failed, delivered: false, mode: 'unavailable', error: failed.lastError ?? undefined };
  }
  const busyInfo = await checkConversationBusy(
    ctx.paths,
    env,
    fetchFn,
    delivery.targetConversationId,
  );
  if (!stillBound()) return skipRebound();
  if (busyInfo.busy) {
    const deferred =
      ctx.store.updateBridgeDeliveryStatus(delivery.id, {
        status: 'pending',
        nextRetryAt: new Date(nowMs + BUSY_RETRY_DELAY_MS).toISOString(),
        lastError: busyReason(delivery, nowMs, busyInfo.runState),
      }) ?? delivery;
    return {
      delivery: deferred,
      delivered: false,
      mode: 'busy',
      targetBusy: true,
      targetRunState: busyInfo.runState,
      error: `目标会话正在执行中（${busyInfo.runState}），已排队等待空闲补发`,
    };
  }

  const masterId = resolveMasterConversationId(ctx.store, ctx.settings);
  let bindingChanged = false;
  const sendRes = await sendSuperAgentMessage(
    ctx.store,
    ctx.paths,
    {
      conversationId: delivery.targetConversationId,
      message: delivery.payloadText,
    },
    {
      env,
      fetchImpl: fetchFn,
      defaultModels: ctx.settings.models,
      masterConversationId: masterId,
      skipFollowUpContext: true,
      canSendFollowUp: () => {
        bindingChanged = !stillBound();
        return !bindingChanged;
      },
    },
  );
  if (bindingChanged) return skipRebound();

  if (sendRes.delivered) {
    const sent =
      ctx.store.updateBridgeDeliveryStatus(delivery.id, {
        status: 'sent',
        incrementAttempt: true,
        nextRetryAt: null,
        lastError: null,
        sentAt: nowStr,
      }) ?? delivery;
    appendBridgeLog(ctx.paths.dataDir, {
      level: 'info',
      source: 'watcher',
      event: 'delivery_sent',
      deliveryId: sent.id,
      direction: sent.direction,
      triggerType: sent.triggerType,
      status: sent.status,
    });
    return { delivery: sent, delivered: true, mode: 'sent_existing' };
  }

  if (sendRes.mode === 'busy') {
    const deferred =
      ctx.store.updateBridgeDeliveryStatus(delivery.id, {
        status: 'pending',
        nextRetryAt: new Date(nowMs + BUSY_RETRY_DELAY_MS).toISOString(),
        lastError: busyReason(delivery, nowMs, sendRes.targetRunState),
      }) ?? delivery;
    return {
      delivery: deferred,
      delivered: false,
      mode: 'busy',
      targetBusy: true,
      targetRunState: sendRes.targetRunState,
      error: sendRes.error,
    };
  }

  const nextAttempts = delivery.attemptCount + 1;
  const isTerminal = sendRes.uncertain || nextAttempts >= MAX_DELIVERY_ATTEMPTS;
  const rawErr = sendRes.error ?? 'delivery_unavailable';
  const failedOrPending =
    ctx.store.updateBridgeDeliveryStatus(delivery.id, {
      status: isTerminal ? 'failed' : 'pending',
      attemptCount: nextAttempts,
      nextRetryAt: isTerminal ? null : nextBackoffIso(nextAttempts, nowMs),
      lastError: rawErr,
    }) ?? delivery;
  appendBridgeLog(ctx.paths.dataDir, {
    level: isTerminal ? 'error' : 'warn',
    source: 'watcher',
    event: isTerminal ? 'delivery_failed' : 'delivery_retry_scheduled',
    deliveryId: failedOrPending.id,
    direction: failedOrPending.direction,
    triggerType: failedOrPending.triggerType,
    status: failedOrPending.status,
    detail: rawErr,
  });
  if (isTerminal) {
    try {
      ctx.store.insertActivityEvent(failedOrPending.targetConversationId, null, 'chat', {
        bridgeDeliveryFailed: true,
        deliveryId: failedOrPending.id,
        direction: failedOrPending.direction,
        triggerType: failedOrPending.triggerType,
        summary: `Outbox 投递失败(${failedOrPending.triggerType}): ${sanitizeBridgeLogText(rawErr)}`,
      });
    } catch {
      // 日志事件记录失败不影响主流程
    }
  }
  return {
    delivery: failedOrPending,
    delivered: false,
    mode: 'unavailable',
    error: sendRes.error,
  };
}

function buildCoalescedCommanderText(batch: readonly BridgeDeliveryRecord[]): string {
  const header = `[SuperAgent Deck 事件汇总 · 共 ${batch.length} 条通知]`;
  const bullets = batch.map((it, idx) => `${idx + 1}. [${it.triggerType}] ${it.payloadPreview}`);
  const bodies: string[] = [];
  let budget = 5_500;
  for (const it of batch) {
    const chunk = it.payloadText.trim();
    if (!chunk) continue;
    if (budget <= 120) break;
    const clipped = chunk.length > budget ? `${chunk.slice(0, budget)}…` : chunk;
    bodies.push(clipped);
    budget -= clipped.length + 6;
  }
  return [header, ...bullets, '', '---', ...bodies].join('\n');
}

// 冲刷 Outbox 中所有到期的待投递消息（先处理拍板回传 Worker，再按六重护栏处理唤醒主控）
export async function flushPendingBridgeDeliveries(
  ctx: {
    readonly live?: DeckLiveState;
    readonly store: LedgerStore;
    readonly paths: ResolvedPaths;
    readonly settings?: DeckUserSettings;
    readonly env?: NodeJS.ProcessEnv;
    readonly fetchImpl?: typeof fetch;
    readonly nowMs?: number;
  },
  opts: {
    readonly force?: boolean;
    readonly ignoreSchedule?: boolean;
    readonly ignoreLimits?: boolean;
  } = {},
): Promise<FlushDeliveriesResult> {
  const nowMs = ctx.nowMs ?? Date.now();
  const settings = ctx.settings ?? loadDeckSettings(ctx.paths);
  const policy = loadWatcherPolicy(ctx.store);
  const env = ctx.env ?? process.env;
  const fetchFn = ctx.fetchImpl ?? fetch;

  const { deliveries: allPending, deferred } = ctx.store.listPendingBatch(
    opts.ignoreSchedule ? null : new Date(nowMs).toISOString(),
  );

  let sentCount = 0;
  let deferredCount = deferred;
  let suppressedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let lastError: string | null = null;

  const dueWorker: BridgeDeliveryRecord[] = [];
  const dueCommanderByTarget = new Map<string, BridgeDeliveryRecord[]>();

  for (const item of allPending) {
    if (item.direction === 'to_worker' || item.triggerType === 'direct_chat_sync') {
      dueWorker.push(item);
    } else if (item.direction === 'to_commander') {
      const list = dueCommanderByTarget.get(item.targetConversationId) ?? [];
      list.push(item);
      dueCommanderByTarget.set(item.targetConversationId, list);
    }
  }

  // 1) 先发送用户的拍板回传（to_worker 不受自动唤醒熔断与开关压制）
  for (const item of dueWorker) {
    const res = await attemptSingleBridgeDelivery(
      { store: ctx.store, paths: ctx.paths, settings, env, fetchImpl: fetchFn, nowMs },
      item,
    );
    if (res.delivered) sentCount += 1;
    else if (res.mode === 'skipped') skippedCount += 1;
    else if (res.delivery.status === 'failed') {
      failedCount += 1;
      lastError = res.error ?? res.delivery.lastError;
    } else {
      deferredCount += 1;
      if (res.error && !res.targetBusy) lastError = res.error;
    }
  }

  // 2) 再发送唤醒主控的消息（严格执行六重防风暴护栏）
  if (settings.watcherEnabled === false && !opts.force) {
    return {
      sentCount,
      deferredCount: deferredCount + [...dueCommanderByTarget.values()].reduce((a, b) => a + b.length, 0),
      suppressedCount,
      skippedCount,
      failedCount,
      lastError,
    };
  }

  const masterId = resolveMasterConversationId(ctx.store, settings);

  for (const [targetId, rawBatch] of dueCommanderByTarget.entries()) {
    const releases: Array<() => void> = [];
    try {
      const batch: BridgeDeliveryRecord[] = [];
      for (const item of rawBatch) {
        const release = claimDelivery(ctx.store, item);
        if (!release) continue;
        releases.push(release);
        // 主控忙时告警可能延后，已恢复或已进入下一步的会话不再补发旧告警。
        if (item.triggerType === 'worker_stalled' && ctx.live && !ctx.live.projects.some(card =>
          card.status === 'stalled' && card.liveSnapshots.some(s => s.isStalled &&
            s.conversationId === item.sourceConversationId && item.dedupeKey === `stalled:${s.conversationId}:${s.stepIndex}`))) {
          ctx.store.updateBridgeDeliveryStatus(item.id, { status: 'skipped', lastError: 'stale_execution_alert' });
          skippedCount++;
          continue;
        }
        if (busyExpired(item, nowMs)) {
          ctx.store.updateBridgeDeliveryStatus(item.id, {
            status: 'failed', nextRetryAt: null, lastError: '目标持续忙碌超过 24 小时，请确认后手动重试',
          });
          failedCount++;
          continue;
        }
        if (item.sourceConversationId && item.sourceConversationId === targetId) {
          ctx.store.updateBridgeDeliveryStatus(item.id, {
            status: 'skipped',
            lastError: 'self_wake_blocked',
          });
          skippedCount += 1;
          continue;
        }
        batch.push(item);
      }
      if (batch.length === 0) continue;

      // 护栏：小时熔断上限
      if (!opts.ignoreLimits) {
        const sentLastHour = countActualCommanderWakeupsLastHour(ctx.store, nowMs);
        if (sentLastHour >= policy.maxWakeupsPerHour) {
          for (const item of batch) {
            ctx.store.updateBridgeDeliveryStatus(item.id, {
              status: 'suppressed',
              lastError: 'circuit_breaker_hourly_limit',
            });
            suppressedCount += 1;
          }
          appendBridgeLog(ctx.paths.dataDir, {
            level: 'warn',
            source: 'watcher',
            event: 'commander_suppressed_circuit_breaker',
            direction: 'to_commander',
            status: 'suppressed',
            detail: `count=${batch.length} limit=${policy.maxWakeupsPerHour}`,
          });
          lastError = `近 1 小时自动唤醒已达上限 (${policy.maxWakeupsPerHour})`;
          continue;
        }

        // 护栏：同目标冷却间隔
        if (policy.cooldownSec > 0) {
          const latestSent = ctx.store.getLatestSentBridgeDelivery(targetId, 'to_commander');
          const lastSentMs = latestSent?.sentAt ? Date.parse(latestSent.sentAt) || 0 : 0;
          if (lastSentMs > 0 && nowMs - lastSentMs < policy.cooldownSec * 1000) {
            deferredCount += batch.length;
            continue;
          }
        }
      }

      // 护栏：10s 批合并窗口（非审核直报类的后台通知均需等待窗口凑齐后合并单次唤醒）
      if (
        !opts.ignoreSchedule &&
        policy.coalesceWindowSec > 0 &&
        batch.every((item) => item.triggerType !== 'audit_master_report')
      ) {
        const earliestCreatedMs = Math.min(...batch.map((item) => Date.parse(item.createdAt) || nowMs));
        if (nowMs - earliestCreatedMs < policy.coalesceWindowSec * 1000) {
          deferredCount += batch.length;
          continue;
        }
      }

      // 护栏：目标空闲门禁
      const busyInfo = await checkConversationBusy(ctx.paths, env, fetchFn, targetId);
      if (busyInfo.busy) {
        const retryAt = new Date(nowMs + BUSY_RETRY_DELAY_MS).toISOString();
        for (const item of batch) {
          ctx.store.updateBridgeDeliveryStatus(item.id, {
            status: 'pending',
            nextRetryAt: retryAt,
            lastError: busyReason(item, nowMs, busyInfo.runState),
          });
        }
        deferredCount += batch.length;
        continue;
      }

      const messageText =
        batch.length === 1 ? batch[0]!.payloadText : buildCoalescedCommanderText(batch);
      const sendRes = await sendSuperAgentMessage(
        ctx.store,
        ctx.paths,
        {
          conversationId: targetId,
          message: messageText,
        },
        {
          env,
          fetchImpl: fetchFn,
          defaultModels: settings.models,
          masterConversationId: masterId,
          skipFollowUpContext: true,
        },
      );

      if (sendRes.delivered) {
        const sentIso = new Date(nowMs).toISOString();
        const primary = batch[0]!;
        ctx.store.updateBridgeDeliveryStatus(primary.id, {
          status: 'sent',
          incrementAttempt: true,
          nextRetryAt: null,
          lastError: null,
          sentAt: sentIso,
        });
        for (let i = 1; i < batch.length; i += 1) {
          ctx.store.updateBridgeDeliveryStatus(batch[i]!.id, {
            status: 'sent',
            incrementAttempt: true,
            nextRetryAt: null,
            lastError: `coalesced_with:${primary.id}`,
            sentAt: sentIso,
          });
        }
        sentCount += batch.length;
      } else if (sendRes.mode === 'busy') {
        const retryAt = new Date(nowMs + BUSY_RETRY_DELAY_MS).toISOString();
        for (const item of batch) {
          ctx.store.updateBridgeDeliveryStatus(item.id, {
            status: 'pending',
            nextRetryAt: retryAt,
            lastError: busyReason(item, nowMs, sendRes.targetRunState),
          });
        }
        deferredCount += batch.length;
      } else {
        const errMsg = sendRes.error ?? 'delivery_unavailable';
        lastError = errMsg;
        for (const item of batch) {
          const nextAttempts = item.attemptCount + 1;
          const isTerminal = sendRes.uncertain || nextAttempts >= MAX_DELIVERY_ATTEMPTS;
          ctx.store.updateBridgeDeliveryStatus(item.id, {
            status: isTerminal ? 'failed' : 'pending',
            attemptCount: nextAttempts,
            nextRetryAt: isTerminal ? null : nextBackoffIso(nextAttempts, nowMs),
            lastError: errMsg,
          });
          if (isTerminal) failedCount += 1;
          else deferredCount += 1;
        }
      }
    } finally {
      for (const release of releases) release();
    }
  }

  return {
    sentCount,
    deferredCount,
    suppressedCount,
    skippedCount,
    failedCount,
    lastError,
  };
}

// 轻量增量同步最近活跃的顶级会话至 session_catalog（不扫描磁盘 Codex 文件；无变化行跳过 SQLite 写入）
export function syncRecentSessionCatalog(
  store: LedgerStore,
  paths: ResolvedPaths,
  nowMs = Date.now(),
  summariesDb?: DatabaseSync | null,
): number {
  const loadedProjects = loadProjects(paths.projectsDir);
  const outside = createOutsideProject();
  const projectMap = new Map<string, ProjectInfo>();
  for (const p of loadedProjects) projectMap.set(p.id, p);
  projectMap.set(outside.id, outside);

  const recent = listConversationSummaries(paths.summariesDbPath, {
    includeSubagents: false,
    limit: 30,
    db: summariesDb,
  });
  if (recent.length === 0) return 0;

  const placeholders = recent.map(() => '?').join(',');
  const existingRows = store.raw
    .prepare(
      `SELECT conversation_id, project_id, project_name, title, preview, status,
              step_count, last_modified_time, last_modified_ms, not_fully_idle, topics_json
       FROM session_catalog
       WHERE conversation_id IN (${placeholders})`,
    )
    .all(...recent.map((c) => c.conversationId)) as Array<Record<string, unknown>>;
  const existingById = new Map<string, Record<string, unknown>>();
  for (const row of existingRows) {
    existingById.set(String(row.conversation_id), row);
  }

  const nowIso = new Date(nowMs).toISOString();
  const dirtyEntries: SessionCatalogRecord[] = [];
  let unchangedCount = 0;

  for (const c of recent) {
    let proj: ProjectInfo | null =
      c.projectId && c.projectId !== 'outside-of-project'
        ? (projectMap.get(c.projectId) ?? null)
        : null;
    if (!proj) {
      proj = matchProjectForPathOrText(
        loadedProjects,
        c.workspacePaths[0] ?? '',
        c.title,
        c.preview,
      );
    }
    const finalProj = proj ?? outside;
    const entry: SessionCatalogRecord = {
      conversationId: c.conversationId,
      projectId: finalProj.id,
      projectName: finalProj.name,
      title: c.title.trim() || c.preview.trim().slice(0, 48) || '未命名会话',
      preview: c.preview.trim().slice(0, 240),
      status: c.status,
      stepCount: c.stepCount,
      lastModifiedTime: c.lastModifiedTime,
      lastModifiedMs: c.lastModifiedMs,
      notFullyIdle: c.notFullyIdle,
      topics: extractTopicsFromText(`${c.title} ${c.preview}`),
      indexedAt: nowIso,
    };

    const existing = existingById.get(entry.conversationId);
    if (
      existing &&
      String(existing.project_id) === entry.projectId &&
      String(existing.project_name) === entry.projectName &&
      String(existing.title) === entry.title &&
      String(existing.preview) === entry.preview &&
      String(existing.status) === entry.status &&
      Number(existing.step_count) === entry.stepCount &&
      String(existing.last_modified_time) === entry.lastModifiedTime &&
      Number(existing.last_modified_ms) === entry.lastModifiedMs &&
      Boolean(existing.not_fully_idle) === entry.notFullyIdle &&
      String(existing.topics_json) === JSON.stringify(entry.topics)
    ) {
      unchangedCount += 1;
      continue;
    }

    dirtyEntries.push(entry);
  }

  if (dirtyEntries.length === 0) {
    recordIoMetric('sessionCatalogSkips', unchangedCount);
    return 0;
  }

  let written = 0;
  store.writeAtomic(() => {
    for (const entry of dirtyEntries) {
      if (store.upsertSessionCatalogEntry(entry)) {
        written += 1;
      }
    }
  });
  if (written > 0) recordIoMetric('sessionCatalogWrites', written);
  if (unchangedCount > 0) recordIoMetric('sessionCatalogSkips', unchangedCount);
  return written;
}

function enqueueHighPriorityEvents(
  store: LedgerStore,
  live: DeckLiveState,
  policy: WatcherPolicy,
  masterConvId: string,
  nowMs: number,
): number {
  let enqueued = 0;
  const projectNameByTicket = new Map<string, string>();
  for (const card of live.projects) {
    for (const t of card.tickets) {
      projectNameByTicket.set(t.id, card.project.name);
    }
  }

  // 1) 待拍板请求（worker_ask_attention）
  if (policy.wakeOnAttention) {
    for (const att of live.attentionQueue) {
      if (att.conversationId === masterConvId) continue;
      if (isAuditorConversation(store, att.conversationId)) continue;
      const projName = projectNameByTicket.get(att.ticketId) ?? '受管项目';
      const optLine =
        att.options.length > 0 ? `\n- 建议选项：${att.options.join(' / ')}` : '';
      const text = [
        `[SuperAgent Deck 待拍板唤醒 · ${projName}]`,
        `- 工单：${att.ticketId} · 对话：${att.conversationId}`,
        `- 问题：${att.question}${optLine}`,
        `请研判后调用 attention_resolve(attentionId="${att.id}", decision="resolve", note="...")，系统将自动把决策回推原 Worker。`,
      ].join('\n');
      const res = store.enqueueBridgeDelivery({
        dedupeKey: `att_ask:${att.id}`,
        direction: 'to_commander',
        targetConversationId: masterConvId,
        sourceTicketId: att.ticketId,
        sourceConversationId: att.conversationId,
        triggerType: 'worker_attention',
        payloadText: text,
        payloadPreview: `${projName} 待拍板：${att.question}`,
      });
      if (res.inserted) enqueued += 1;
    }
  }

  // 2) 执行异常、高危二审、可选完工与逾期提醒
  for (const card of live.projects) {
    if (card.project.isSystem || card.project.isOutsideProject) continue;

    if (policy.wakeOnStalled && card.status === 'stalled') {
      const snap = card.liveSnapshots.find((s) => s.isStalled);
      if (
        snap &&
        snap.conversationId !== masterConvId &&
        !isAuditorConversation(store, snap.conversationId)
      ) {
        const text = [
          `[SuperAgent Deck 执行待查 · ${card.project.name}]`,
          `- 对话：${snap.conversationId}${card.activeTicket ? ` · 工单 ${card.activeTicket.id}` : ''}`,
          `- ${snap.runtimeHint || '执行待查'}，末条动作：${snap.summary}（${snap.silentSeconds}s 前）`,
          '请核对当前会话的工具状态，再决定是否需要人工介入。',
        ].join('\n');
        const res = store.enqueueBridgeDelivery({
          dedupeKey: `stalled:${snap.conversationId}:${snap.stepIndex}`,
          direction: 'to_commander',
          targetConversationId: masterConvId,
          sourceTicketId: card.activeTicket?.id ?? null,
          sourceConversationId: snap.conversationId,
          triggerType: 'worker_stalled',
          payloadText: text,
          payloadPreview: `${card.project.name} ${snap.runtimeHint || '执行待查'} (${snap.summary})`,
        });
        if (res.inserted) enqueued += 1;
      }
    }

    if (
      policy.wakeOnAuditHighRisk &&
      card.latestAudit &&
      (card.latestAudit.verdict === 'contradiction' || card.latestAudit.verdict === 'failed') &&
      !card.turnDigest?.acknowledged
    ) {
      const aud = card.latestAudit;
      if (
        aud.conversationId !== masterConvId &&
        !isAuditorConversation(store, aud.conversationId) &&
        !store.getBridgeDeliveryByDedupeKey(`audit_master:${aud.id}`)
      ) {
        const text = [
          `[SuperAgent Deck 高危审核告警 · ${card.project.name}]`,
          `- 对话：${aud.conversationId}${aud.ticketId ? ` · 工单 ${aud.ticketId}` : ''}`,
          `- 裁决：${aud.verdict} · ${aud.notes}`,
          `请主控核查证据并在必要时退回重改或提请用户拍板。`,
        ].join('\n');
        const res = store.enqueueBridgeDelivery({
          dedupeKey: `audit_high_risk:${aud.id}`,
          direction: 'to_commander',
          targetConversationId: masterConvId,
          sourceTicketId: aud.ticketId,
          sourceConversationId: aud.conversationId,
          triggerType: 'audit_high_risk',
          payloadText: text,
          payloadPreview: `${card.project.name} 审核[${aud.verdict}]：${aud.notes}`,
        });
        if (res.inserted) enqueued += 1;
      }
    }

    if (
      policy.wakeOnWorkerReady &&
      card.activeTicket?.stage === 'person/review' &&
      card.latestReport?.kind === 'ready' &&
      card.latestReport.conversationId !== masterConvId
    ) {
      const rpt = card.latestReport;
      const media = live.mediaPending?.find((m) => m.conversationId === rpt.conversationId);
      const review = media ? `待人工目视：${media.images} 张图片、${media.videos} 个视频，请在 Deck 成果待审中查看。` : '';
      const text = [
        `[SuperAgent Deck 完工汇总 · ${card.project.name}]`,
        ...(review ? [review] : []),
        `- 工单：${card.activeTicket.id} (${card.activeTicket.title}) · 对话：${rpt.conversationId}`,
        `- 摘要：${rpt.summary}`,
      ].join('\n');
      const res = store.enqueueBridgeDelivery({
        dedupeKey: `worker_ready:${card.activeTicket.id}:${rpt.id}`,
        direction: 'to_commander',
        targetConversationId: masterConvId,
        sourceTicketId: card.activeTicket.id,
        sourceConversationId: rpt.conversationId,
        triggerType: 'worker_ready',
        payloadText: text,
        payloadPreview: `${card.project.name} 已完工待验：${review}${rpt.summary}`,
      });
      if (res.inserted) enqueued += 1;
    }

    if (policy.wakeOnReportOverdue && card.heartbeatOverdue && card.activeTicket) {
      const bucket = Math.floor(nowMs / 1_800_000);
      const min = Math.max(1, Math.round((card.secondsSinceWorkerReport ?? 300) / 60));
      const text = [
        `[SuperAgent Deck 心跳汇报逾期 · ${card.project.name}]`,
        `- 工单：${card.activeTicket.id} (${card.activeTicket.title})`,
        `- 已约 ${min} 分钟未收到 worker_report 进度汇报`,
      ].join('\n');
      const res = store.enqueueBridgeDelivery({
        dedupeKey: `report_overdue:${card.activeTicket.id}:${bucket}`,
        direction: 'to_commander',
        targetConversationId: masterConvId,
        sourceTicketId: card.activeTicket.id,
        sourceConversationId: null,
        triggerType: 'report_overdue',
        payloadText: text,
        payloadPreview: `${card.project.name} 心跳逾期约 ${min} 分钟`,
      });
      if (res.inserted) enqueued += 1;
    }
  }

  return enqueued;
}

// 执行单轮事件桥巡检：抢占单活租约 -> 按开关/共享缓存获取实时状态 -> 入队高优异常 -> 冲刷 Outbox
export async function runWatcherTick(ctx: WatcherRuntimeContext): Promise<WatcherTickResult> {
  const emptyFlush: FlushDeliveriesResult = {
    sentCount: 0,
    deferredCount: 0,
    suppressedCount: 0,
    skippedCount: 0,
    failedCount: 0,
    lastError: null,
  };
  const nowMs = ctx.nowMs ?? Date.now();
  const ownerPid = ctx.ownerPid ?? process.pid;
  const ttl = ctx.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const leaseRes = ctx.store.acquireOrRenewWatcherLease(
    ctx.instanceId,
    ownerPid,
    nowMs,
    ttl,
  );
  if (!leaseRes.acquired) {
    return {
      leaseHeld: false,
      enqueuedCount: 0,
      flush: emptyFlush,
      liveState: null,
    };
  }

  recordIoMetric('watcherTicks');
  const env = ctx.env ?? process.env;
  const fetchFn = ctx.fetchImpl ?? fetch;
  const settings = loadDeckSettings(ctx.paths);

  // 关闭后台事件桥时仅在有待投递 Outbox 或排队写入工单时唤醒，否则直接零扫描快退
  if (settings.watcherEnabled === false) {
    const hasPending = ctx.store.hasPendingBridgeDeliveries();
    const hasWaiting = ctx.store.hasWaitingTicketDispatches();
    if (!hasPending && !hasWaiting) {
      recordIoMetric('watcherFastSkippedTicks');
      return {
        leaseHeld: true,
        enqueuedCount: 0,
        flush: emptyFlush,
        liveState: null,
      };
    }

    const lsEndpoint = await resolveLanguageServerEndpoint({
      env,
      daemonDir: ctx.paths.daemonDir,
      fetchImpl: fetchFn,
    });
    if (hasWaiting && lsEndpoint) {
      ctx.onWriteQueuePending?.(lsEndpoint);
    }
    if (!hasPending) {
      return {
        leaseHeld: true,
        enqueuedCount: 0,
        flush: emptyFlush,
        liveState: null,
      };
    }

    const heartbeat = setInterval(() => {
      try {
        if (ctx.store.raw.isOpen) {
          ctx.store.acquireOrRenewWatcherLease(ctx.instanceId, ownerPid, Date.now(), ttl);
        }
      } catch { /* 单条投递仍有独立抢占保护 */ }
    }, Math.max(1000, Math.floor(ttl / 3)));
    heartbeat.unref();
    try {
      const flush = await flushPendingBridgeDeliveries({
        store: ctx.store,
        paths: ctx.paths,
        settings,
        env,
        fetchImpl: fetchFn,
        nowMs,
      });
      if (flush.sentCount > 0 || flush.failedCount > 0 || flush.suppressedCount > 0) {
        ctx.onDeliveriesChanged?.();
      }
      return {
        leaseHeld: true,
        enqueuedCount: 0,
        flush,
        liveState: null,
      };
    } finally {
      clearInterval(heartbeat);
    }
  }

  const policy = loadWatcherPolicy(ctx.store);
  const lsEndpoint = await resolveLanguageServerEndpoint({
    env,
    daemonDir: ctx.paths.daemonDir,
    fetchImpl: fetchFn,
  });

  const sharedLive = ctx.getSharedLiveState?.(nowMs, settings, lsEndpoint) ?? null;
  const readSummaries = ctx.readSummaries ?? withSummariesDb;
  let live: DeckLiveState;

  if (sharedLive) {
    recordIoMetric('watcherSharedLiveHits');
    live = sharedLive;
    if (
      settings.memoryConsent === 'granted' &&
      nowMs - (ctx.lastCatalogSyncMs ?? 0) >= CATALOG_SYNC_INTERVAL_MS
    ) {
      try {
        readSummaries(ctx.paths.summariesDbPath, db =>
          syncRecentSessionCatalog(ctx.store, ctx.paths, nowMs, db));
        ctx.onCatalogSynced?.(nowMs);
      } catch {
        // 增量索引失败不影响事件桥主流程
      }
    }
    const maybeUpdated = ctx.onLiveState?.(live, settings, lsEndpoint, nowMs, {
      fromSharedCache: true,
    });
    if (maybeUpdated) live = maybeUpdated;
  } else {
    live = readSummaries(ctx.paths.summariesDbPath, (summariesDb) => {
      if (
        settings.memoryConsent === 'granted' &&
        nowMs - (ctx.lastCatalogSyncMs ?? 0) >= CATALOG_SYNC_INTERVAL_MS
      ) {
        try {
          syncRecentSessionCatalog(ctx.store, ctx.paths, nowMs, summariesDb);
          ctx.onCatalogSynced?.(nowMs);
        } catch {
          // 增量索引失败不影响事件桥主流程
        }
      }

      const recoveredStale = recoverStaleDeepAudits(ctx.store, ctx.paths, {
        nowMs,
        summariesDb,
      });
      if (recoveredStale.failedAuditIds.length > 0) {
        appendBridgeLog(ctx.paths.dataDir, {
          level: 'warn',
          source: 'watcher',
          event: 'stale_deep_audits_recovered',
          detail: `failed=${recoveredStale.failedAuditIds.length} completed=${recoveredStale.completedCount}`,
        });
      }

      let recentConvs: readonly ConversationSummary[] = [];
      let nextExpiryMs = Infinity;
      let built = buildLiveState(ctx.store, ctx.paths, {
        onExpiry: deadline => { nextExpiryMs = Math.min(nextExpiryMs, deadline); },
        nowMs,
        env,
        lsEndpoint,
        settings,
        activeAuditProjectIds: ctx.activeAuditProjectIds,
        bridgeStatus: buildBridgeStatusSummary(ctx.store, settings, { leaseHeld: true }),
        summariesDb,
        skipStaleAuditRecovery: true,
        precomputedActiveAudits: recoveredStale.activeAudits,
        onRecentConversations: (rc) => {
          recentConvs = rc;
        },
      });

      const updated = ctx.onLiveState?.(built, settings, lsEndpoint, nowMs, {
        summariesDb,
        recentConversations: recentConvs,
        fromSharedCache: false,
        nextExpiryMs,
      });
      if (updated) built = updated;
      return built;
    });
  }

  let enqueuedCount = 0;
  const masterConvId = resolveMasterConversationId(ctx.store, settings);
  if (masterConvId) {
    enqueuedCount = enqueueHighPriorityEvents(ctx.store, live, policy, masterConvId, nowMs);
  }

  const heartbeat = setInterval(() => {
    try {
      if (ctx.store.raw.isOpen) ctx.store.acquireOrRenewWatcherLease(ctx.instanceId, ownerPid, Date.now(), ttl);
    } catch { /* 单条投递仍有独立抢占保护 */ }
  }, Math.max(1000, Math.floor(ttl / 3)));
  heartbeat.unref();
  try {
    const flush = await flushPendingBridgeDeliveries({
      live,
      store: ctx.store,
      paths: ctx.paths,
      settings,
      env,
      fetchImpl: fetchFn,
      nowMs,
    });
    if (enqueuedCount > 0 || flush.sentCount > 0 || flush.failedCount > 0 || flush.suppressedCount > 0) {
      ctx.onDeliveriesChanged?.();
    }

    return {
      leaseHeld: true,
      enqueuedCount,
      flush,
      liveState: live,
    };
  } finally {
    clearInterval(heartbeat);
  }
}

// 创建随 MCP Server 生命周期运行的后台事件桥控制器（支持跨盘切库后动态取最新 store 与空闲自适应退避）
export function createWatcherLoop(opts: {
  readonly getStore: () => LedgerStore;
  readonly paths: ResolvedPaths;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly activeAuditProjectIds?: ReadonlySet<string>;
  readonly getActiveAuditProjectIds?: () => ReadonlySet<string>;
  readonly onLiveState?: WatcherRuntimeContext['onLiveState'];
  readonly getSharedLiveState?: WatcherRuntimeContext['getSharedLiveState'];
  readonly readSummaries?: typeof withSummariesDb;
  readonly onWriteQueuePending?: WatcherRuntimeContext['onWriteQueuePending'];
  readonly onDeliveriesChanged?: WatcherRuntimeContext['onDeliveriesChanged'];
  readonly pollIntervalMs?: number;
}): WatcherLoopController {
  const instanceId = `w_${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
  let stopped = false;
  let tickInFlight = false;
  let leaseHeld = false;
  let lastError: string | null = null;
  let lastCatalogSyncMs = 0;
  let currentDelayMs = opts.pollIntervalMs ?? DEFAULT_WATCHER_POLICY.pollIntervalSec * 1000;
  let nextLeaseTtlMs = Math.max(DEFAULT_LEASE_TTL_MS, currentDelayMs + 30_000);

  const executeTick = async (): Promise<WatcherTickResult> => {
    if (stopped || tickInFlight) {
      return {
        leaseHeld,
        enqueuedCount: 0,
        flush: {
          sentCount: 0,
          deferredCount: 0,
          suppressedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          lastError,
        },
        liveState: null,
      };
    }
    tickInFlight = true;
    try {
      const store = opts.getStore();
      const res = await runWatcherTick({
        store,
        paths: opts.paths,
        instanceId,
        env: opts.env,
        fetchImpl: opts.fetchImpl,
        leaseTtlMs: nextLeaseTtlMs,
        activeAuditProjectIds: opts.getActiveAuditProjectIds?.() ?? opts.activeAuditProjectIds,
        onLiveState: opts.onLiveState,
        getSharedLiveState: opts.getSharedLiveState,
        readSummaries: opts.readSummaries,
        onWriteQueuePending: opts.onWriteQueuePending,
        onDeliveriesChanged: opts.onDeliveriesChanged,
        lastCatalogSyncMs,
        onCatalogSynced: (ts) => {
          lastCatalogSyncMs = ts;
        },
      });
      leaseHeld = res.leaseHeld;
      if (res.flush.lastError) {
        lastError = res.flush.lastError;
      } else if (res.flush.sentCount > 0) {
        lastError = null;
      }

      if (opts.pollIntervalMs !== undefined) {
        currentDelayMs = Math.max(1000, opts.pollIntervalMs);
      } else {
        let policyPollIntervalSec = DEFAULT_WATCHER_POLICY.pollIntervalSec;
        try {
          policyPollIntervalSec = loadWatcherPolicy(store).pollIntervalSec;
        } catch {
          // 读取策略失败回退默认值
        }
        const settings = loadDeckSettings(opts.paths);
        currentDelayMs = computeAdaptiveWatcherIntervalMs({
          watcherEnabled: settings.watcherEnabled !== false,
          policyPollIntervalSec,
          liveState: res.liveState,
          enqueuedCount: res.enqueuedCount,
          deferredCount: res.flush.deferredCount,
          hasPendingDeliveries: store.hasPendingBridgeDeliveries(),
          hasWaitingDispatches: store.hasWaitingTicketDispatches(),
        });
      }
      nextLeaseTtlMs = Math.max(DEFAULT_LEASE_TTL_MS, currentDelayMs + 30_000);
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      appendBridgeLog(opts.paths.dataDir, {
        level: 'error',
        source: 'watcher',
        event: 'watcher_tick_error',
        detail: lastError,
      });
      return {
        leaseHeld,
        enqueuedCount: 0,
        flush: {
          sentCount: 0,
          deferredCount: 0,
          suppressedCount: 0,
          skippedCount: 0,
          failedCount: 0,
          lastError,
        },
        liveState: null,
      };
    } finally {
      tickInFlight = false;
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (overrideMs?: number) => {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    let delayMs = overrideMs;
    if (delayMs === undefined) {
      if (opts.pollIntervalMs !== undefined) {
        delayMs = Math.max(1000, opts.pollIntervalMs);
      } else {
        delayMs = Math.max(1000, currentDelayMs);
      }
    }
    timer = setTimeout(() => {
      void executeTick().finally(() => schedule());
    }, Math.max(500, delayMs));
    timer.unref();
  };

  // 启动首轮按当前策略基础间隔触发，随后按活跃度动态调整
  try {
    currentDelayMs =
      opts.pollIntervalMs ?? loadWatcherPolicy(opts.getStore()).pollIntervalSec * 1000;
  } catch {
    currentDelayMs = opts.pollIntervalMs ?? DEFAULT_WATCHER_POLICY.pollIntervalSec * 1000;
  }
  schedule();

  return {
    instanceId,
    isLeaseHeld: () => leaseHeld,
    getLastError: () => lastError,
    runOnce: executeTick,
    notifyActivity(): void {
      if (stopped || tickInFlight || opts.pollIntervalMs !== undefined) return;
      let baseMs = DEFAULT_WATCHER_POLICY.pollIntervalSec * 1000;
      try {
        baseMs = loadWatcherPolicy(opts.getStore()).pollIntervalSec * 1000;
      } catch {
        // 忽略策略读取异常
      }
      if (currentDelayMs > baseMs) {
        currentDelayMs = baseMs;
        nextLeaseTtlMs = Math.max(DEFAULT_LEASE_TTL_MS, currentDelayMs + 30_000);
        schedule(Math.min(1000, baseMs));
      }
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      leaseHeld = false;
      try {
        opts.getStore().releaseWatcherLease(instanceId);
      } catch {
        // 忽略关闭释放租约异常
      }
    },
  };
}
