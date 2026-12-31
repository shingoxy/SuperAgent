import fs from 'node:fs';
import type { LedgerStore } from '../core/db.js';
import type { ResolvedLsEndpoint } from '../core/ls-discovery.js';
import { getTranscriptPath } from '../core/paths.js';
import { getProjectsSignature } from '../core/projects.js';
import { getSettingsFilePath } from '../core/settings.js';
import type { DeckLiveState, ResolvedPaths } from '../core/types.js';

// 覆盖至少一次默认巡检（活跃 6 秒、待处理 15 秒），每轮仍校验签名与到期时间。
const LIVE_CACHE_ACTIVE_TTL_MS = 12000;
const LIVE_CACHE_PENDING_TTL_MS = 20000;
const LIVE_CACHE_IDLE_TTL_MS = 50000;
const MAX_TRACKED_TRANSCRIPTS = 48;

export interface TrackedTranscriptSig {
  readonly path: string;
  readonly sig: string;
}

export interface LiveStateCacheEntry {
  readonly signature: string;
  readonly builtAtMs: number;
  readonly ttlMs: number;
  readonly textInboxNextExpiryMs: number;
  readonly postProcessed: boolean;
  readonly lsEndpoint: ResolvedLsEndpoint | null;
  readonly baseLive: DeckLiveState;
  readonly textInbox?: DeckLiveState['textInbox'];
  readonly trackedTranscripts: readonly TrackedTranscriptSig[];
}

export interface LiveStateCache {
  get(signature: string, nowMs: number, requirePostProcessed: boolean): LiveStateCacheEntry | null;
  set(entry: LiveStateCacheEntry): void;
  invalidate(): void;
}

function statFileSig(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.dev}:${st.ino}:${st.birthtimeMs}:${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

function readSliceHex(filePath: string, offset: number, length: number): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('hex');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

// 仅读取 SQLite 头变更计数与 WAL/SHM 元数据字节，避免为感知外部提交而扫表
function computeSummariesDbSignature(dbPath: string): string {
  const mainStat = statFileSig(dbPath);
  if (mainStat === 'missing') return 'missing';
  const changeCounter = readSliceHex(dbPath, 24, 4);
  const walPath = `${dbPath}-wal`;
  const walStat = statFileSig(walPath);
  const walHeader = walStat !== 'missing' ? readSliceHex(walPath, 0, 32) : '';
  const shmStat = statFileSig(`${dbPath}-shm`);
  const shmHeader = shmStat !== 'missing' ? readSliceHex(`${dbPath}-shm`, 0, 48) : '';
  return `${mainStat}|${changeCounter}|${walStat}|${walHeader}|${shmHeader}`;
}

export function collectTrackedTranscriptSigs(
  paths: ResolvedPaths,
  live: DeckLiveState,
): readonly TrackedTranscriptSig[] {
  const convIds = new Set<string>();
  for (const t of live.superAgentThreads ?? []) {
    if (t.conversationId) convIds.add(t.conversationId);
  }
  for (const card of live.projects) {
    for (const s of card.liveSnapshots) {
      if (s.conversationId) convIds.add(s.conversationId);
    }
    for (const c of card.activeConversations) {
      if (c.conversationId) convIds.add(c.conversationId);
    }
    for (const tc of card.ticketConversations ?? []) {
      if (tc.conversationId) convIds.add(tc.conversationId);
    }
    for (const c of card.recentConversations) {
      if (c.conversationId) convIds.add(c.conversationId);
    }
  }
  const tracked: TrackedTranscriptSig[] = [];
  for (const cid of convIds) {
    if (tracked.length >= MAX_TRACKED_TRANSCRIPTS) break;
    try {
      const txPath = getTranscriptPath(paths.brainDir, cid);
      tracked.push({ path: txPath, sig: statFileSig(txPath) });
    } catch {
      // 忽略非法 conversationId
    }
  }
  return tracked;
}

export function computeExternalSignature(params: {
  readonly store: LedgerStore;
  readonly paths: ResolvedPaths;
  readonly lsEndpoint: ResolvedLsEndpoint | null;
  readonly env: NodeJS.ProcessEnv;
  readonly stallThresholdSec: number;
  readonly activeAuditSig: string;
  readonly bridgeRuntimeSig: string;
}): string {
  const token =
    typeof params.store.getMutationToken === 'function' ? params.store.getMutationToken() : '';
  const summariesSig = computeSummariesDbSignature(params.paths.summariesDbPath);
  const settingsSig = statFileSig(getSettingsFilePath(params.paths.dataDir));
  const projectsSig = getProjectsSignature(params.paths.projectsDir);
  return [
    params.store.dbPath,
    token,
    summariesSig,
    settingsSig,
    projectsSig,
    params.lsEndpoint?.address ?? '',
    params.env.ANTIGRAVITY_LS_ADDRESS ?? '',
    params.env.ANTIGRAVITY_CSRF_TOKEN ?? '',
    String(params.stallThresholdSec),
    params.activeAuditSig,
    params.bridgeRuntimeSig,
  ].join('||');
}

export function createLiveStateCache(): LiveStateCache {
  let entry: LiveStateCacheEntry | null = null;

  return {
    get(signature: string, nowMs: number, requirePostProcessed: boolean): LiveStateCacheEntry | null {
      if (!entry) return null;
      if (entry.signature !== signature) return null;
      if (requirePostProcessed && !entry.postProcessed) return null;
      if (nowMs < entry.builtAtMs || nowMs - entry.builtAtMs >= entry.ttlMs) return null;
      if (nowMs >= entry.textInboxNextExpiryMs) return null;
      for (const item of entry.trackedTranscripts) {
        if (statFileSig(item.path) !== item.sig) {
          return null;
        }
      }
      return entry;
    },
    set(next: LiveStateCacheEntry): void {
      if (
        entry &&
        entry.signature === next.signature &&
        entry.postProcessed &&
        !next.postProcessed &&
        next.builtAtMs - entry.builtAtMs < entry.ttlMs
      ) {
        return;
      }
      entry = next;
    },
    invalidate(): void {
      entry = null;
    },
  };
}

export function stripViewFields(live: DeckLiveState): DeckLiveState {
  const { viewHint: _vh, availableModels: _am, ...rest } = live;
  return rest;
}

// 签名变化仍立即失效；纯时间驱动的状态不能等到整段 TTL 用完。
export function liveStateTtlMs(store: LedgerStore, live: DeckLiveState, now: number,
  stallThresholdSec: number, inbox?: DeckLiveState['textInbox']) {
  const active = live.kpis.activeConversations || live.kpis.working ||
    live.projects.some(p => p.deepAuditRunning) ||
    store.raw.prepare("SELECT 1 FROM result_summaries WHERE status='running' LIMIT 1").get();
  const pending = live.kpis.needsMyAction || live.kpis.attention || live.kpis.review ||
    live.kpis.blockedOrStalled || live.mediaPending?.length || inbox?.unread || live.bridgeStatus?.pendingCount;
  let ttl = active ? LIVE_CACHE_ACTIVE_TTL_MS : pending ? LIVE_CACHE_PENDING_TTL_MS : LIVE_CACHE_IDLE_TTL_MS;
  const limit = (deadline: number) => {
    if (deadline > now) ttl = Math.min(ttl, deadline - now);
  };
  for (const card of live.projects) {
    const ticket = card.activeTicket;
    if (ticket?.stage === 'working/active') {
      limit(Date.parse(card.lastWorkerReportAt ?? ticket.createdAt) + ticket.heartbeatIntervalSec * 1000);
    }
    for (const snap of card.liveSnapshots) limit(snap.lastStepMs + stallThresholdSec * 1000);
  }
  return ttl;
}

export function overlayLiveView(
  baseLive: DeckLiveState,
  opts: {
    readonly viewHint?: 'global' | 'aux_pane' | 'inline';
    readonly availableModels?: DeckLiveState['availableModels'];
  },
): DeckLiveState {
  return {
    ...baseLive,
    ...(opts.viewHint ? { viewHint: opts.viewHint } : {}),
    ...(opts.availableModels ? { availableModels: opts.availableModels } : {}),
  };
}
