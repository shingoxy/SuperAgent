// 进程内轻量级 I/O 与缓存命中诊断计数器（纯内存统计，不产生额外磁盘或 SQLite 读写）

export type IoMetricsKey =
  | 'liveStateBuilds'
  | 'liveStateCacheHits'
  | 'watcherSharedLiveHits'
  | 'summariesDbOpens'
  | 'summariesQueries'
  | 'textInboxQueries'
  | 'textInboxCacheHits'
  | 'watcherTicks'
  | 'watcherFastSkippedTicks'
  | 'sessionCatalogWrites'
  | 'sessionCatalogSkips'
  | 'projectsCacheHits'
  | 'mediaHashBytes'
  | 'mediaHashCacheHits'
  | 'settingsCacheHits';

export interface IoMetricsSnapshot {
  readonly startedAt: string;
  readonly uptimeSec: number;
  readonly counters: Readonly<Record<IoMetricsKey, number>>;
}

const ALL_KEYS: readonly IoMetricsKey[] = [
  'liveStateBuilds',
  'liveStateCacheHits',
  'watcherSharedLiveHits',
  'summariesDbOpens',
  'summariesQueries',
  'textInboxQueries',
  'textInboxCacheHits',
  'watcherTicks',
  'watcherFastSkippedTicks',
  'sessionCatalogWrites',
  'sessionCatalogSkips',
  'projectsCacheHits',
  'mediaHashBytes',
  'mediaHashCacheHits',
  'settingsCacheHits',
];

function createEmptyCounters(): Record<IoMetricsKey, number> {
  return {
    liveStateBuilds: 0,
    liveStateCacheHits: 0,
    watcherSharedLiveHits: 0,
    summariesDbOpens: 0,
    summariesQueries: 0,
    textInboxQueries: 0,
    textInboxCacheHits: 0,
    watcherTicks: 0,
    watcherFastSkippedTicks: 0,
    sessionCatalogWrites: 0,
    sessionCatalogSkips: 0,
    projectsCacheHits: 0,
    mediaHashBytes: 0,
    mediaHashCacheHits: 0,
    settingsCacheHits: 0,
  };
}

let startedMs = Date.now();
let startedAtIso = new Date(startedMs).toISOString();
let counters: Record<IoMetricsKey, number> = createEmptyCounters();

// 记录单次或批量 I/O 诊断计数
export function recordIoMetric(key: IoMetricsKey, delta = 1): void {
  if (!Number.isFinite(delta) || delta === 0) return;
  counters[key] += delta;
}

// 读取当前进程级 I/O 与缓存命中快照
export function getIoMetricsSnapshot(nowMs = Date.now()): IoMetricsSnapshot {
  const snapshotCounters = createEmptyCounters();
  for (const key of ALL_KEYS) {
    snapshotCounters[key] = counters[key];
  }
  return {
    startedAt: startedAtIso,
    uptimeSec: Math.max(0, Math.round((nowMs - startedMs) / 1000)),
    counters: snapshotCounters,
  };
}

// 重置计数器（仅用于单测与离线基准对比）
export function resetIoMetrics(nowMs = Date.now()): void {
  startedMs = nowMs;
  startedAtIso = new Date(nowMs).toISOString();
  counters = createEmptyCounters();
}
