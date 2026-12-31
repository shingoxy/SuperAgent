import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { pendingMedia } from '../core/media.js';
import { currentReport } from '../core/text-results.js';
import {
  activeParentIds,
  getConversationSummary,
  listConversationSummaries,
  withSummariesDb,
} from '../core/antigravity-read.js';
import type { LedgerStore } from '../core/db.js';
import {
  recoverStaleDeepAudits,
  DEFAULT_FINISHED_DEEP_AUDIT_GRACE_MS,
  DEFAULT_STALE_DEEP_AUDIT_THRESHOLD_MS,
  runAutoEvidenceAudit,
  shouldAutoAuditFinishedConversation,
  shouldAutoAuditReadyTicket,
} from '../core/auto-audit.js';
import type { ResolvedLsEndpoint } from '../core/ls-discovery.js';
import { getTranscriptPath } from '../core/paths.js';
import { createOutsideProject, loadProjects } from '../core/projects.js';
import { loadDeckSettings } from '../core/settings.js';
import {
  assessProjectForSuperAgent,
  buildSuperAgentBrief,
  computePipelineSteps,
  computeProjectStatus,
  evaluateSummaryPacket,
  isOpenStage,
  PROJECT_STATUS_PRIORITY,
  URGENCY_PRIORITY,
} from '../core/state-machine.js';
import {
  extractAuditEvidence,
  extractLiveActionSnapshot,
  extractTurnDigestFromReply,
  readConversationThreadMessages,
  readTranscriptIncremental,
  type ReadConversationThreadResult,
} from '../core/transcript.js';
import type {
  ActivityEventRecord,
  AssignmentRecord,
  AttentionRecord,
  AuditEvidence,
  AuditRecord,
  AuditReviseStatus,
  BridgeDeliveryRecord,
  ConversationDispatchLink,
  ConversationSummary,
  ConversationThreadPayload,
  ConversationThreadSummary,
  DeckBridgeStatus,
  DeckLiveState,
  DeckUserSettings,
  LiveActionSnapshot,
  ModelOption,
  ProjectDeckCard,
  ProjectInfo,
  ResolvedPaths,
  TicketDetailPayload,
  TicketRecord,
  TurnDigest,
} from '../core/types.js';

// 仅派生普通报告的展示状态，保留工单、独立审核、媒体审核各自的确认流程。
function readTurn(store: LedgerStore, projectId: string, conv: ConversationSummary, audit: AuditRecord | null) {
  if (!audit || audit.conversationId !== conv.conversationId || audit.ticketId ||
      (audit.verdict !== 'pass_offline' && audit.verdict !== 'info_only') ||
      audit.deepStatus === 'queued' || audit.deepStatus === 'running') return false;
  const report = currentReport(store, projectId, conv) as
    | { step: number; read_at: string | null; needs_action: number; decision?: string | null }
    | undefined;
  if (report?.decision === 'approved') return true;
  return Boolean(report?.read_at && !report.needs_action &&
    (audit.evidence.lastStepIndex === conv.stepCount - 1 || audit.evidence.lastStepIndex === report.step) &&
    !store.raw.prepare("SELECT 1 FROM media_reviews WHERE conversation_id=? AND state='pending' LIMIT 1").get(conv.conversationId));
}

export interface LiveStateOptions {
  readonly viewHint?: 'global' | 'aux_pane' | 'inline';
  readonly stallThresholdSec?: number;
  readonly nowMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly lsEndpoint?: ResolvedLsEndpoint | null;
  readonly settings?: DeckUserSettings;
  readonly availableModels?: readonly ModelOption[];
  readonly activeAuditProjectIds?: ReadonlySet<string>;
  readonly bridgeStatus?: DeckBridgeStatus;
  /** 可选传入当前轮已打开的只读 conversation_summaries 句柄 */
  readonly summariesDb?: DatabaseSync | null;
  /** 调用方已执行 stale recovery 时跳过二次恢复扫描 */
  readonly skipStaleAuditRecovery?: boolean;
  /** 调用方传入的在途二审记录（避免重复查询 audits 表） */
  readonly onExpiry?: (deadline: number) => void;
  readonly precomputedActiveAudits?: readonly AuditRecord[];
  /** 回传本轮已读取的近期会话列表，供同轮 collectTextResults 复用 */
  readonly onRecentConversations?: (convs: readonly ConversationSummary[]) => void;
}

export interface TicketDetailQuery {
  readonly ticketId?: string;
  readonly conversationId?: string;
  readonly projectId?: string;
}

const RECENT_TAIL_WINDOW_MS = 30 * 60 * 1000;
const MAX_THREAD_CACHE_SIZE = 64;

const threadParseCache = new Map<
  string,
  {
    readonly size: number;
    readonly mtimeMs: number;
    readonly projSig: string;
    readonly result: ReadConversationThreadResult;
  }
>();

function readThreadCached(
  txPath: string,
  resolveProjectName: (projectId: string) => string | null,
  knownProjects: readonly { readonly id: string; readonly name: string }[],
): ReadConversationThreadResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(txPath);
  } catch {
    threadParseCache.delete(txPath);
    return {
      fileExists: false,
      turnCount: 0,
      messages: [],
      dispatchLinks: [],
      linkedProjectIds: [],
      inferredRole: null,
    };
  }
  const projSig = JSON.stringify(knownProjects);
  const cached = threadParseCache.get(txPath);
  if (
    cached &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.projSig === projSig
  ) {
    return cached.result;
  }
  const result = readConversationThreadMessages(txPath, {
    maxMessages: 40,
    resolveProjectName,
    knownProjects,
  });
  if (threadParseCache.size >= MAX_THREAD_CACHE_SIZE) {
    const oldestKey = threadParseCache.keys().next().value;
    if (oldestKey) threadParseCache.delete(oldestKey);
  }
  threadParseCache.set(txPath, {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    projSig,
    result,
  });
  return result;
}

function getKnownRouteProjects(
  projectMap: ReadonlyMap<string, ProjectInfo>,
): readonly { readonly id: string; readonly name: string }[] {
  return [...projectMap.values()]
    .filter((p) => !p.isSystem && !p.isOutsideProject)
    .map((p) => ({ id: p.id, name: p.name }));
}

function buildSuperAgentThreads(
  paths: ResolvedPaths,
  projectMap: ReadonlyMap<string, ProjectInfo>,
  activeConvs: readonly ConversationSummary[],
  recentConvs: readonly ConversationSummary[],
  allEvents: readonly ActivityEventRecord[],
  masterConversationId: string | null = null,
  summariesDb?: DatabaseSync | null,
): readonly ConversationThreadSummary[] {
  const resolveName = (projectId: string): string | null =>
    projectMap.get(projectId)?.name ?? null;

  const convById = new Map<string, ConversationSummary>();
  for (const c of recentConvs) convById.set(c.conversationId, c);
  for (const c of activeConvs) convById.set(c.conversationId, c);

  const chatEventsByConv = new Map<string, ActivityEventRecord[]>();
  const dispatchEventsByConv = new Map<string, ActivityEventRecord[]>();
  for (const ev of allEvents) {
    if (!ev.conversationId) continue;
    if (ev.eventType === 'chat') {
      const list = chatEventsByConv.get(ev.conversationId) ?? [];
      list.push(ev);
      chatEventsByConv.set(ev.conversationId, list);
    } else if (ev.eventType === 'dispatch') {
      const list = dispatchEventsByConv.get(ev.conversationId) ?? [];
      list.push(ev);
      dispatchEventsByConv.set(ev.conversationId, list);
    }
  }

  const candidateIds: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (id: string): void => {
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    candidateIds.push(clean);
  };

  if (masterConversationId?.trim()) {
    pushCandidate(masterConversationId);
  }
  for (const convId of chatEventsByConv.keys()) {
    pushCandidate(convId);
  }
  for (const c of activeConvs) {
    if (c.nestingDepth === 0 || c.projectId === 'outside-of-project') {
      pushCandidate(c.conversationId);
    }
  }
  for (const c of recentConvs) {
    if (c.projectId === 'outside-of-project') {
      pushCandidate(c.conversationId);
    }
  }
  for (const c of recentConvs) {
    if (candidateIds.length >= 24) break;
    if (c.nestingDepth === 0) {
      pushCandidate(c.conversationId);
    }
  }

  const knownProjects = getKnownRouteProjects(projectMap);
  const summaries: ConversationThreadSummary[] = [];
  for (const convId of candidateIds) {
    const conv = convById.get(convId) ?? getConversationSummary(paths.summariesDbPath, convId, summariesDb);
    const chatEvs = chatEventsByConv.get(convId) ?? [];
    const dispatchEvs = dispatchEventsByConv.get(convId) ?? [];
    if (!conv && chatEvs.length === 0) continue;

    const txPath = getTranscriptPath(paths.brainDir, convId);
    const parsed = readThreadCached(txPath, resolveName, knownProjects);

    const chatTitle = chatEvs
      .map((e) => (typeof e.payload.title === 'string' ? e.payload.title.trim() : ''))
      .find(Boolean);
    const title = conv?.title || chatTitle || `会话 ${convId.slice(0, 8)}`;

    let role: 'superagent' | 'auditor' | 'project' = 'project';
    const isAuditorEvent = chatEvs.some((e) => e.payload.role === 'auditor');
    const isSuperAgentEvent = chatEvs.some(
      (e) =>
        e.payload.role === 'superagent' ||
        e.payload.isSuperAgentMain === true ||
        (e.payload.mode === 'created_conversation' && e.payload.role !== 'auditor'),
    );
    const isMasterPinned = Boolean(
      masterConversationId?.trim() && convId === masterConversationId.trim(),
    );
    if (parsed.inferredRole === 'auditor' || title.includes('深度审核') || isAuditorEvent) {
      role = 'auditor';
    } else if (isMasterPinned || parsed.inferredRole === 'superagent' || isSuperAgentEvent) {
      role = 'superagent';
    }

    // 左侧只保留真正的 SuperAgent 主控篇章，彻底过滤底层项目 Worker 与 Auditor 审核会话
    if (role !== 'superagent') {
      continue;
    }

    const linkedSet = new Set<string>();
    for (const pid of parsed.linkedProjectIds) {
      if (pid && pid !== 'outside-of-project') {
        linkedSet.add(pid);
      }
    }
    for (const ev of chatEvs) {
      if (ev.projectId && ev.projectId !== 'outside-of-project') {
        linkedSet.add(ev.projectId);
      }
    }
    for (const ev of dispatchEvs) {
      if (ev.projectId && ev.projectId !== 'outside-of-project') {
        linkedSet.add(ev.projectId);
      }
    }

    const linkedProjectIds = [...linkedSet];
    const linkedProjectNames = linkedProjectIds.map((pid) => resolveName(pid) ?? pid);
    const primaryProjectId =
      conv?.projectId && conv.projectId !== 'outside-of-project'
        ? conv.projectId
        : linkedProjectIds[0] ?? null;
    const primaryProjectName = primaryProjectId ? resolveName(primaryProjectId) ?? primaryProjectId : null;

    const lastMsg = parsed.messages[parsed.messages.length - 1];
    const latestChatEv = chatEvs[0];
    const chatPreview =
      typeof latestChatEv?.payload.preview === 'string' ? latestChatEv.payload.preview : '';
    const preview = (lastMsg?.text || conv?.preview || chatPreview || '').slice(0, 140);

    const lastModifiedTime = conv?.lastModifiedTime ?? latestChatEv?.createdAt ?? '';
    const lastModifiedMs =
      conv?.lastModifiedMs ?? (lastModifiedTime ? Date.parse(lastModifiedTime) || 0 : 0);
    const isRunning = Boolean(
      conv && (conv.notFullyIdle || conv.status === 'CASCADE_RUN_STATUS_RUNNING'),
    );

    summaries.push({
      conversationId: convId,
      title,
      role,
      primaryProjectId,
      primaryProjectName,
      linkedProjectIds,
      linkedProjectNames,
      status: conv?.status ?? 'CREATED',
      isRunning,
      stepCount: conv?.stepCount ?? parsed.messages.length,
      lastModifiedTime,
      lastModifiedMs,
      preview,
      dispatchedCount: Math.max(parsed.dispatchLinks.length, dispatchEvs.length),
      turnCount: parsed.turnCount,
    });
  }

  summaries.sort((a, b) => {
    const pinnedId = masterConversationId?.trim();
    const aMaster = Boolean(pinnedId && a.conversationId === pinnedId);
    const bMaster = Boolean(pinnedId && b.conversationId === pinnedId);
    if (aMaster !== bMaster) return aMaster ? -1 : 1;
    if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
    if (b.lastModifiedMs !== a.lastModifiedMs) return b.lastModifiedMs - a.lastModifiedMs;
    return a.conversationId.localeCompare(b.conversationId);
  });

  return summaries.slice(0, 20);
}

function syncConversationSnapshot(
  store: LedgerStore,
  paths: ResolvedPaths,
  conversationId: string,
  active: ConversationSummary | undefined,
  hasActiveChild: boolean,
  nowMs: number,
  stallThresholdSec: number,
): LiveActionSnapshot | null {
  const txPath = getTranscriptPath(paths.brainDir, conversationId);
  const prevCursor = store.getTranscriptCursor(conversationId);
  const inc = readTranscriptIncremental(txPath, prevCursor, conversationId);

  if (!inc.fileExists && !active && !prevCursor?.snapshot) return null;

  const snapshot = extractLiveActionSnapshot(
    conversationId,
    inc.newSteps,
    !inc.fileExists ? prevCursor?.snapshot ?? null : inc.reset ? null : inc.nextCursor.snapshot,
    {
      isConversationActive: Boolean(active),
      hostStatus: active?.status,
      hostStepCount: active?.stepCount,
      hasActiveChild,
      nowMs,
      stallThresholdSec,
    },
  );

  if (!inc.fileExists) return { ...snapshot, isStalled: false, runtimeHint: active ? '轨迹暂不可用' : undefined };
  const shouldPersist =
    !prevCursor ||
    inc.reset ||
    inc.newSteps.length > 0 ||
    inc.nextCursor.byteOffset !== prevCursor.byteOffset ||
    prevCursor.snapshot?.isStalled !== snapshot.isStalled ||
    prevCursor.snapshot?.runtimeHint !== snapshot.runtimeHint;

  if (shouldPersist) {
    store.upsertTranscriptCursor({
      ...inc.nextCursor,
      lastToolName: snapshot.toolName,
      lastToolSummary: snapshot.summary,
      lastStepAt: snapshot.lastStepAt,
      snapshot,
    });
  }

  return snapshot;
}

// 融合项目配置、对话索引、增量轨迹游标与工单账本，生成看板态势快照
export function buildLiveState(
  store: LedgerStore,
  paths: ResolvedPaths,
  opts: LiveStateOptions = {},
): DeckLiveState {
  const runWithDb = (summariesDb: DatabaseSync | null): DeckLiveState =>
    buildLiveStateWithDb(store, paths, opts, summariesDb);
  return opts.summariesDb !== undefined
    ? runWithDb(opts.summariesDb)
    : withSummariesDb(paths.summariesDbPath, runWithDb);
}

function buildLiveStateWithDb(
  store: LedgerStore,
  paths: ResolvedPaths,
  opts: LiveStateOptions,
  summariesDb: DatabaseSync | null,
): DeckLiveState {
  const nowMs = opts.nowMs ?? Date.now();
  const stallThresholdSec = opts.stallThresholdSec ?? 180;
  const env = opts.env ?? process.env;

  const loadedProjects = loadProjects(paths.projectsDir);
  const outsideProject = createOutsideProject();
  const projectMap = new Map<string, ProjectInfo>();
  for (const p of loadedProjects) {
    projectMap.set(p.id, p);
  }
  projectMap.set(outsideProject.id, outsideProject);

  const allTickets = store.listTickets();
  const pendingAttentions = store.listAttentions({ status: 'pending' });
  const activeConvs = listConversationSummaries(paths.summariesDbPath, {
    activeOnly: true,
    includeSubagents: false,
    limit: 100,
    db: summariesDb,
  });
  const activeParents = activeConvs.length
    ? activeParentIds(paths.summariesDbPath, summariesDb)
    : new Set<string>();
  const activeById = new Map(activeConvs.map(c => [c.conversationId, c]));
  const recentConvs = listConversationSummaries(paths.summariesDbPath, {
    includeSubagents: false,
    limit: 100,
    db: summariesDb,
  });
  opts.onRecentConversations?.(recentConvs);
  const expire = (deadline: number) => {
    if (deadline > nowMs) opts.onExpiry?.(deadline);
  };
  for (const conv of recentConvs) expire(conv.lastModifiedMs + RECENT_TAIL_WINDOW_MS + 1);

  const activeConvIdSet = new Set(activeConvs.map((c) => c.conversationId));
  const targetSnapshots = new Map<string, LiveActionSnapshot>();

  // 1) 扫描活跃对话
  const convsToScan = new Map<string, boolean>();
  for (const c of activeConvs) {
    convsToScan.set(c.conversationId, true);
  }

  // 2) 扫描打开工单绑定的对话
  const openTicketConvIds = new Set<string>();
  for (const t of allTickets) {
    if (!isOpenStage(t.stage)) continue;
    for (const asg of store.listAssignmentsByTicket(t.id)) {
      openTicketConvIds.add(asg.conversationId);
      if (!convsToScan.has(asg.conversationId)) {
        convsToScan.set(asg.conversationId, activeConvIdSet.has(asg.conversationId));
      }
    }
  }

  // 3) 扫描最近 30 分钟更新过的前 15 条对话以刷新动作胶囊
  let recentAdded = 0;
  for (const c of recentConvs) {
    if (recentAdded >= 15) break;
    if (nowMs - c.lastModifiedMs <= RECENT_TAIL_WINDOW_MS && !convsToScan.has(c.conversationId)) {
      convsToScan.set(c.conversationId, activeConvIdSet.has(c.conversationId));
      recentAdded += 1;
    }
  }

  for (const [convId, isActive] of convsToScan.entries()) {
    const snap = syncConversationSnapshot(store, paths, convId, isActive ? activeById.get(convId) : undefined,
      activeParents.has(convId), nowMs, stallThresholdSec);
    if (snap) {
      targetSnapshots.set(convId, snap);
    }
  }

  // 先提取左侧 SuperAgent 主控篇章列表，避免其无工单时在右侧重复渲染成「未归属项目」列并触发假门禁
  const allRecentEvents = store.listActivityEvents({ limit: 80 });
  const superAgentThreads = buildSuperAgentThreads(
    paths,
    projectMap,
    activeConvs,
    recentConvs,
    allRecentEvents,
    opts.settings?.masterConversationId ?? null,
    summariesDb,
  );
  const superAgentMainConvIds = new Set(superAgentThreads.map((t) => t.conversationId));

  // 优先依据结构化 audits.deep_status 与 activity_events 识别在途及已隔离的独立二审会话（热重启后不丢失）
  const convSummaryById = new Map<string, ConversationSummary>();
  for (const c of recentConvs) convSummaryById.set(c.conversationId, c);
  for (const c of activeConvs) convSummaryById.set(c.conversationId, c);

  const llmAuditMaxMsByProj = new Map<string, number>();
  for (const ev of allRecentEvents) {
    if (ev.eventType !== 'audit' || !ev.projectId) continue;
    const notes = typeof ev.payload.notes === 'string' ? ev.payload.notes : '';
    const isDeepEvent = ev.payload.auditTier === 'deep_ai' || notes.startsWith('[独立二审');
    if (!isDeepEvent) continue;
    const evMs = Date.parse(ev.createdAt) || 0;
    const prev = llmAuditMaxMsByProj.get(ev.projectId) ?? 0;
    if (evMs > prev) llmAuditMaxMsByProj.set(ev.projectId, evMs);
  }

  // 合并僵尸二审回收与在途列表查询，消除同刷新周期重复全表扫描 audits
  const activeAudits = opts.skipStaleAuditRecovery
    ? (opts.precomputedActiveAudits ?? store.listAuditsByDeepStatus(['running', 'queued'], 50))
    : recoverStaleDeepAudits(store, paths, { nowMs, summariesDb }).activeAudits;

  const auditorConvIds = new Set<string>();
  const auditingProjectIds = new Set<string>(opts.activeAuditProjectIds ?? []);
  for (const aud of activeAudits) {
    const started = Date.parse(aud.auditedAt);
    expire(started + DEFAULT_FINISHED_DEEP_AUDIT_GRACE_MS);
    expire(started + DEFAULT_STALE_DEEP_AUDIT_THRESHOLD_MS);
    expire(started + (aud.auditorConversationId ? 600_000 : 90_000));
    if (aud.auditorConversationId) {
      auditorConvIds.add(aud.auditorConversationId);
    }
    const projId =
      (aud.ticketId ? store.getTicket(aud.ticketId)?.projectId : null) ??
      convSummaryById.get(aud.conversationId)?.projectId ??
      getConversationSummary(paths.summariesDbPath, aud.conversationId, summariesDb)?.projectId ??
      null;
    if (!projId || projId === outsideProject.id) continue;

    if (aud.auditorConversationId) {
      const existingAuditor = convSummaryById.get(aud.auditorConversationId);
      if (activeConvIdSet.has(aud.auditorConversationId)) {
        auditingProjectIds.add(projId);
      } else if (!existingAuditor) {
        const audMs = Date.parse(aud.auditedAt) || 0;
        if (audMs > 0 && nowMs - audMs < 10 * 60_000) {
          auditingProjectIds.add(projId);
        }
      }
    } else {
      const audMs = Date.parse(aud.auditedAt) || 0;
      if (audMs > 0 && nowMs - audMs < 90_000) {
        auditingProjectIds.add(projId);
      }
    }
  }

  for (const ev of allRecentEvents) {
    if (ev.eventType !== 'chat' || ev.payload.role !== 'auditor' || !ev.conversationId) continue;
    auditorConvIds.add(ev.conversationId);
    if (!ev.projectId || ev.projectId === outsideProject.id) continue;
    const chatMs = Date.parse(ev.createdAt) || 0;
    const postAuditMs = llmAuditMaxMsByProj.get(ev.projectId) ?? 0;
    if (postAuditMs > 0 && chatMs > 0 && postAuditMs >= chatMs) {
      continue;
    }
    if (activeConvIdSet.has(ev.conversationId)) {
      auditingProjectIds.add(ev.projectId);
      continue;
    }
    const existingConv = convSummaryById.get(ev.conversationId);
    if (!existingConv) expire(chatMs + 60_000);
    if (!existingConv && chatMs > 0 && nowMs - chatMs < 60_000) {
      auditingProjectIds.add(ev.projectId);
    }
  }

  // 将工单、对话与快照按 projectId 聚合
  const ticketsByProject = new Map<string, TicketRecord[]>();
  for (const t of allTickets) {
    const key = projectMap.has(t.projectId) ? t.projectId : outsideProject.id;
    const list = ticketsByProject.get(key) ?? [];
    list.push(t);
    ticketsByProject.set(key, list);
  }

  const activeByProject = new Map<string, ConversationSummary[]>();
  for (const c of activeConvs) {
    const key = projectMap.has(c.projectId) ? c.projectId : outsideProject.id;
    if (
      ((key === outsideProject.id && superAgentMainConvIds.has(c.conversationId)) ||
        auditorConvIds.has(c.conversationId)) &&
      !openTicketConvIds.has(c.conversationId)
    ) {
      continue;
    }
    const list = activeByProject.get(key) ?? [];
    list.push(c);
    activeByProject.set(key, list);
  }

  const recentByProject = new Map<string, ConversationSummary[]>();
  for (const c of recentConvs) {
    const key = projectMap.has(c.projectId) ? c.projectId : outsideProject.id;
    if (
      ((key === outsideProject.id && superAgentMainConvIds.has(c.conversationId)) ||
        auditorConvIds.has(c.conversationId)) &&
      !openTicketConvIds.has(c.conversationId)
    ) {
      continue;
    }
    const list = recentByProject.get(key) ?? [];
    if (list.length < 5) {
      list.push(c);
      recentByProject.set(key, list);
    }
  }

  const attentionByTicket = new Map<string, AttentionRecord>();
  for (const att of pendingAttentions) {
    if (!attentionByTicket.has(att.ticketId)) {
      attentionByTicket.set(att.ticketId, att);
    }
  }

  const maxReviseRounds = (opts.settings ?? loadDeckSettings(paths)).maxAutoReviseRounds ?? 2;
  const workerReviseDeliveries = store
    .listBridgeDeliveries({ direction: 'to_worker', limit: 100 })
    .filter((d) => d.triggerType === 'audit_revise');

  const resolveReviseStatus = (optsRev: {
    readonly conversationId?: string | null;
    readonly ticketId?: string | null;
    readonly latestAudit?: AuditRecord | null;
  }): AuditReviseStatus | null => {
    if (
      optsRev.latestAudit &&
      optsRev.latestAudit.auditTier === 'deep_ai' &&
      optsRev.latestAudit.recommendation &&
      optsRev.latestAudit.recommendation !== 'revise'
    ) {
      return null;
    }
    const auditMatch = optsRev.latestAudit
      ? workerReviseDeliveries.find((d) => d.dedupeKey === `audit_revise:${optsRev.latestAudit!.id}`)
      : undefined;
    const delivery =
      auditMatch ??
      workerReviseDeliveries.find(
        (d) =>
          (optsRev.conversationId && d.targetConversationId === optsRev.conversationId) ||
          (optsRev.ticketId && d.sourceTicketId === optsRev.ticketId),
      );
    if (!delivery) return null;
    const convId = optsRev.conversationId ?? delivery.targetConversationId;
    const tktId = optsRev.ticketId ?? delivery.sourceTicketId;
    const scope = tktId ? `tkt:${tktId}:${convId}` : `conv:${convId}`;
    let round = 1;
    const rawMeta = store.getMetaValue(`revise_round:${scope}`);
    if (rawMeta) {
      try {
        const parsed = JSON.parse(rawMeta) as { round?: number };
        if (typeof parsed.round === 'number' && parsed.round > 0) round = parsed.round;
      } catch {
        // 损坏计数忽略，回退第 1 轮
      }
    }
    const auditId = delivery.dedupeKey.startsWith('audit_revise:')
      ? delivery.dedupeKey.slice('audit_revise:'.length)
      : null;
    return {
      deliveryId: delivery.id,
      auditId,
      status: delivery.status,
      round,
      maxRounds: maxReviseRounds,
      lastError: delivery.lastError ?? null,
      updatedAt: delivery.sentAt ?? delivery.createdAt ?? null,
    };
  };

  const cards: ProjectDeckCard[] = [];
  for (const project of projectMap.values()) {
    const projTickets = ticketsByProject.get(project.id) ?? [];
    const projActive = activeByProject.get(project.id) ?? [];
    const projRecent = recentByProject.get(project.id) ?? [];

    // outside-of-project 仅在存在活跃/近期对话或工单时展示，避免无意义的空系统卡片
    if (
      project.isOutsideProject &&
      projTickets.length === 0 &&
      projActive.length === 0 &&
      projRecent.length === 0
    ) {
      continue;
    }

    const snapshots: LiveActionSnapshot[] = [];
    const seenSnap = new Set<string>();
    for (const c of [...projActive, ...projRecent]) {
      const snap = targetSnapshots.get(c.conversationId);
      if (snap && !seenSnap.has(c.conversationId)) {
        seenSnap.add(c.conversationId);
        snapshots.push(snap);
      }
    }
    const ticketConversations: Pick<AssignmentRecord, 'ticketId' | 'conversationId'>[] = [];
    for (const t of projTickets) {
      if (!isOpenStage(t.stage)) continue;
      const assignments = store.listAssignmentsByTicket(t.id);
      const current = t.activeAssignmentId
        ? assignments.find((a) => a.id === t.activeAssignmentId)
        : assignments.length === 1 ? assignments[0] : undefined;
      if (current?.conversationId) {
        ticketConversations.push({ ticketId: t.id, conversationId: current.conversationId });
      }
      for (const asg of assignments) {
        const snap = targetSnapshots.get(asg.conversationId);
        if (snap && !seenSnap.has(asg.conversationId)) {
          seenSnap.add(asg.conversationId);
          snapshots.push(snap);
        }
      }
    }

    let status = computeProjectStatus(projTickets, projActive, snapshots);
    // 已关闭工单只保留在历史列表，不能成为普通会话的默认操作目标。
    const openTicket = projTickets.find((t) => isOpenStage(t.stage)) ?? null;

    let pendingAttention: AttentionRecord | null = null;
    for (const t of projTickets) {
      const hit = attentionByTicket.get(t.id);
      if (hit) {
        pendingAttention = hit;
        break;
      }
    }

    const primaryConversation = projActive[0] ?? projRecent[0] ?? null;
    // 工单打开时优先定位 activeAssignment 绑定的会话，防止同项目另一无关会话的 L1 审核覆盖工单卡片。
    const openTicketAssignments = openTicket ? store.listAssignmentsByTicket(openTicket.id) : [];
    const preferredTicketAsg = openTicket?.activeAssignmentId
      ? (openTicketAssignments.find((a) => a.id === openTicket.activeAssignmentId) ?? openTicketAssignments[0])
      : openTicketAssignments[0];
    const openTicketConv = preferredTicketAsg
      ? (projActive.find((c) => c.conversationId === preferredTicketAsg.conversationId) ??
          projRecent.find((c) => c.conversationId === preferredTicketAsg.conversationId) ??
          convSummaryById.get(preferredTicketAsg.conversationId) ??
          null)
      : null;
    const finishedCandidate =
      !project.isSystem && !project.isOutsideProject
        ? (projRecent.find(
            (c) =>
              !c.notFullyIdle &&
              c.status !== 'CASCADE_RUN_STATUS_RUNNING' &&
              c.stepCount >= 2 &&
              nowMs - c.lastModifiedMs <= RECENT_TAIL_WINDOW_MS &&
              c.lastModifiedMs >
                (Number(store.getMetaValue(`ack_conv:${c.conversationId}`) ?? 0) || 0) &&
              (openTicket || pendingAttention || !readTurn(store, project.id, c,
                store.listAuditsByConversation(c.conversationId, 1)[0] ?? null)),
          ) ?? null)
        : null;
    const targetDigestConv = openTicketConv ?? finishedCandidate ?? primaryConversation;
    const primarySnapshot = snapshots[0] ?? null;
    const ackMs = targetDigestConv
      ? Number(store.getMetaValue(`ack_conv:${targetDigestConv.conversationId}`) ?? 0) || 0
      : 0;

    const reports = openTicket
      ? store.listReportsByTicket(openTicket.id, 30)
      : targetDigestConv
        ? store.listReportsByConversation(targetDigestConv.conversationId, 10)
        : [];
    const latestReport = reports[0] ?? null;
    const latestWorkerReport = reports.find((r) => r.source === 'worker_tool') ?? null;
    let latestAudit = openTicket
      ? (store.listAuditsByTicket(openTicket.id, 1)[0] ?? null)
      : !project.isOutsideProject && targetDigestConv
        ? (store.listAuditsByConversation(targetDigestConv.conversationId, 1)[0] ?? null)
        : null;

    const isTargetRunning = Boolean(
      targetDigestConv &&
        (targetDigestConv.notFullyIdle || targetDigestConv.status === 'CASCADE_RUN_STATUS_RUNNING'),
    );
    const targetLastUserMs = targetDigestConv?.lastUserInputMs ?? 0;

    if (
      !openTicket &&
      isTargetRunning &&
      latestAudit &&
      (!targetLastUserMs || (Date.parse(latestAudit.auditedAt) || 0) < targetLastUserMs)
    ) {
      latestAudit = null;
    }

    if (openTicket && shouldAutoAuditReadyTicket(openTicket, latestReport, latestAudit)) {
      latestAudit = runAutoEvidenceAudit(store, paths, {
        ticketId: openTicket.id,
        projectId: openTicket.projectId,
        conversationId: latestReport!.conversationId,
        trigger: latestReport!.source === 'stop_hook' ? 'stop_hook_ready' : 'worker_ready',
        pendingExternal: latestReport!.pendingExternal,
      }).audit;
    } else if (
      !project.isSystem &&
      !project.isOutsideProject &&
      targetDigestConv &&
      (!openTicket || openTicket.stage === 'person/review') &&
      shouldAutoAuditFinishedConversation(targetDigestConv, latestAudit, ackMs, nowMs)
    ) {
      const assignedTicketId =
        openTicket &&
        store.getAssignmentByConversation(targetDigestConv.conversationId)?.ticketId === openTicket.id
          ? openTicket.id
          : null;
      latestAudit = runAutoEvidenceAudit(store, paths, {
        ticketId: assignedTicketId,
        projectId: project.id,
        conversationId: targetDigestConv.conversationId,
        trigger: assignedTicketId ? 'stop_hook_ready' : 'conv_turn_finished',
      }).audit;
    }

    let turnDigest: TurnDigest | null = null;
    if (targetDigestConv && !isTargetRunning && !project.isSystem && !project.isOutsideProject) {
      const isRecentFinished =
        !targetDigestConv.notFullyIdle &&
        nowMs - targetDigestConv.lastModifiedMs <= RECENT_TAIL_WINDOW_MS;
      const auditFreshForTurn =
        latestAudit !== null &&
        latestAudit.conversationId === targetDigestConv.conversationId &&
        (!targetLastUserMs || (Date.parse(latestAudit.auditedAt) || 0) >= targetLastUserMs);
      if (isRecentFinished) {
        const replySource = auditFreshForTurn ? latestAudit!.evidence.lastAssistantReply : '';
        if (replySource || latestReport?.summary) {
          const parsed = extractTurnDigestFromReply(
            replySource || latestReport?.summary || targetDigestConv.preview || targetDigestConv.title,
            auditFreshForTurn
              ? {
                  title: targetDigestConv.title,
                  modifiedFiles: latestAudit!.evidence.modifiedFiles,
                  commands: latestAudit!.evidence.commands,
                  errors: latestAudit!.evidence.errors,
                  suggestedVerdict: latestAudit!.verdict,
                }
              : { title: targetDigestConv.title },
          );
          turnDigest = {
            conversationId: targetDigestConv.conversationId,
            title: targetDigestConv.title || '未命名会话',
            whatGenerated: parsed.whatGenerated,
            actionNeeded: parsed.actionNeeded,
            needsUserAction: parsed.needsUserAction,
            modifiedFilesCount: auditFreshForTurn ? latestAudit!.evidence.modifiedFiles.length : 0,
            commandsCount: auditFreshForTurn ? latestAudit!.evidence.commands.length : 0,
            recoveredErrorCount: parsed.recoveredErrorCount,
            finishedAt: targetDigestConv.lastModifiedTime,
            acknowledged: ackMs >= targetDigestConv.lastModifiedMs ||
              (!openTicket && !pendingAttention &&
                ((currentReport(store, project.id, targetDigestConv) as { decision?: string | null } | undefined)?.decision === 'approved' ||
                  (!parsed.needsUserAction && readTurn(store, project.id, targetDigestConv, latestAudit)))),
          };
        }
      }
    }

    if (
      status === 'idle' &&
      turnDigest &&
      !turnDigest.acknowledged &&
      targetDigestConv &&
      nowMs - targetDigestConv.lastModifiedMs <= RECENT_TAIL_WINDOW_MS
    ) {
      status = 'review';
    }

    // 已完成/已确认且当前无打开工单的项目，不再在实时控制面继续挂着陈旧审核红黄标（完整记录仍保留在对照抽屉）
    const latestAuditMs = latestAudit ? Date.parse(latestAudit.auditedAt) || 0 : 0;
    if (
      !openTicket &&
      latestAudit &&
      ((status === 'idle' && (!turnDigest || turnDigest.acknowledged)) ||
        (ackMs > 0 && latestAuditMs > 0 && ackMs >= latestAuditMs))
    ) {
      latestAudit = null;
    }

    const lastWorkerReportAt = latestWorkerReport?.createdAt ?? null;
    const heartbeatRefIso = lastWorkerReportAt ?? openTicket?.createdAt ?? null;
    const heartbeatRefMs = heartbeatRefIso ? Date.parse(heartbeatRefIso) || 0 : 0;
    const secondsSinceWorkerReport =
      heartbeatRefMs > 0 ? Math.max(0, Math.floor((nowMs - heartbeatRefMs) / 1000)) : null;
    const heartbeatOverdue = Boolean(
      openTicket &&
        openTicket.stage === 'working/active' &&
        secondsSinceWorkerReport !== null &&
        secondsSinceWorkerReport >= openTicket.heartbeatIntervalSec,
    );

    const progressReport = reports.find((r) => typeof r.progressPct === 'number');
    const progressPct = progressReport?.progressPct ?? null;

    const summaryPacket = evaluateSummaryPacket({
      ticket: openTicket,
      status,
      reports,
      liveSnapshot: primarySnapshot,
      recentConversation: openTicket ? primaryConversation : targetDigestConv,
    });
    const pipelineSteps = computePipelineSteps({
      status,
      summaryPacket,
      latestAudit,
      ticket: openTicket,
    });
    const attentionAssessment = assessProjectForSuperAgent({
      status,
      ticket: openTicket,
      pendingAttention,
      summaryPacket,
      latestAudit,
      liveSnapshot: snapshots.find(s => s.isStalled) ?? primarySnapshot,
      heartbeatOverdue,
      secondsSinceWorkerReport,
      turnDigest,
    });

    const activityTimes = [
      ...projTickets.map((t) => Date.parse(t.updatedAt) || 0),
      ...projActive.map((c) => c.lastModifiedMs),
      ...projRecent.map((c) => c.lastModifiedMs),
      ...snapshots.map((s) => s.lastStepMs),
    ];
    const lastActivityMs = activityTimes.length > 0 ? Math.max(...activityTimes) : 0;

    const reviseStatus = resolveReviseStatus({
      conversationId: primaryConversation?.conversationId ?? latestAudit?.conversationId ?? null,
      ticketId: openTicket?.id ?? null,
      latestAudit,
    });

    cards.push({
      project,
      status,
      pinned: projTickets.some((t) => isOpenStage(t.stage) && t.pinned),
      activeTicket: openTicket,
      ...(auditingProjectIds.has(project.id) ? { deepAuditRunning: true } : {}),
      ...(reviseStatus ? { reviseStatus } : {}),
      tickets: projTickets,
      ticketConversations,
      pendingAttention,
      latestReport,
      latestAudit,
      activeConversations: projActive,
      recentConversations: projRecent,
      liveSnapshots: snapshots,
      lastActivityMs,
      lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null,
      summaryPacket,
      pipelineSteps,
      attentionAssessment,
      turnDigest,
      lastWorkerReportAt,
      secondsSinceWorkerReport,
      heartbeatOverdue,
      progressPct,
    });
  }

  cards.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const ua = URGENCY_PRIORITY[a.attentionAssessment.urgency];
    const ub = URGENCY_PRIORITY[b.attentionAssessment.urgency];
    if (ua !== ub) return ua - ub;
    const pa = PROJECT_STATUS_PRIORITY[a.status];
    const pb = PROJECT_STATUS_PRIORITY[b.status];
    if (pa !== pb) return pa - pb;
    if (a.lastActivityMs !== b.lastActivityMs) return b.lastActivityMs - a.lastActivityMs;
    if (a.project.isSystem !== b.project.isSystem) return a.project.isSystem ? 1 : -1;
    return a.project.name.localeCompare(b.project.name, 'zh-CN');
  });

  const superAgentBrief = buildSuperAgentBrief(cards);
  const kpis = {
    attention: cards.filter((c) => c.status === 'attention').length,
    blockedOrStalled: cards.filter((c) => c.status === 'blocked' || c.status === 'stalled').length,
    review: cards.filter((c) => c.status === 'review').length,
    working: cards.filter((c) => c.status === 'working').length,
    idleProjects: cards.filter((c) => c.status === 'idle').length,
    totalProjects: cards.length,
    activeConversations: activeConvs.length,
    needsMyAction: superAgentBrief.actionItems.length,
    auditPending: superAgentBrief.auditInboxCount,
    reportOverdue: superAgentBrief.overdueCount,
  };

  return {
    generatedAt: new Date(nowMs).toISOString(),
    ...(opts.viewHint ? { viewHint: opts.viewHint } : {}),
    runtimeEnv: {
      hasLsAddress: Boolean(opts.lsEndpoint?.address || env.ANTIGRAVITY_LS_ADDRESS?.trim()),
      hasCsrfToken: Boolean(opts.lsEndpoint?.csrfToken || env.ANTIGRAVITY_CSRF_TOKEN?.trim()),
    },
    kpis,
    superAgentBrief,
    memoryStats: store.getMemoryStats(),
    ...(opts.settings ? { settings: opts.settings } : {}),
    ...(opts.availableModels ? { availableModels: opts.availableModels } : {}),
    ...(opts.bridgeStatus ? { bridgeStatus: opts.bridgeStatus } : {}),
    attentionQueue: pendingAttentions,
    mediaPending: pendingMedia(store),
    projects: cards,
    recentEvents: store.listActivityEvents({ limit: 30 }),
    superAgentThreads,
  };
}

// 按需聚合指定工单、对话或项目的完整时间线、状态快照与客观审计证据
export function buildTicketDetail(
  store: LedgerStore,
  paths: ResolvedPaths,
  query: TicketDetailQuery,
  opts: { readonly nowMs?: number; readonly stallThresholdSec?: number } = {},
): TicketDetailPayload {
  return withSummariesDb(paths.summariesDbPath, (summariesDb) => {
  const nowMs = opts.nowMs ?? Date.now();
  const stallThresholdSec = opts.stallThresholdSec ?? 180;
  const projects = loadProjects(paths.projectsDir);
  const outside = createOutsideProject();

  let ticket: TicketRecord | null = query.ticketId ? store.getTicket(query.ticketId) : null;
  let primaryConvId = query.conversationId?.trim() || null;

  if (!ticket && primaryConvId) {
    const asg = store.getAssignmentByConversation(primaryConvId);
    if (asg) ticket = store.getTicket(asg.ticketId);
  }

  // 单独查看未受管会话时，不能借用同一项目另一张工单的操作权限与证据。
  if (!ticket && query.projectId && !primaryConvId) {
    const projTickets = store.listTickets({ projectId: query.projectId });
    ticket = projTickets.find((t) => isOpenStage(t.stage)) ?? null;
  }

  const assignments: AssignmentRecord[] = ticket ? store.listAssignmentsByTicket(ticket.id) : [];
  if (ticket && primaryConvId && !assignments.some(a => a.conversationId === primaryConvId)) {
    throw new Error('工单与会话不匹配，请刷新后重试');
  }
  if (!primaryConvId && assignments.length > 0) {
    primaryConvId = assignments[0]!.conversationId;
  }

  const resolvedProjectId = ticket?.projectId ?? query.projectId ?? null;
  let conversations: ConversationSummary[] = [];
  if (resolvedProjectId) {
    conversations = listConversationSummaries(paths.summariesDbPath, {
      projectId: resolvedProjectId,
      includeSubagents: false,
      limit: 12,
      db: summariesDb,
    });
  }
  if (!ticket && !primaryConvId && conversations.length > 0) {
    primaryConvId = conversations[0]!.conversationId;
  }

  const convSummary = primaryConvId
    ? getConversationSummary(paths.summariesDbPath, primaryConvId, summariesDb)
    : null;
  if (convSummary && !conversations.some((c) => c.conversationId === convSummary.conversationId)) {
    conversations = [convSummary, ...conversations];
  }

  const finalProjectId = resolvedProjectId ?? convSummary?.projectId ?? null;
  const project: ProjectInfo | null =
    finalProjectId === outside.id
      ? outside
      : (projects.find((p) => p.id === finalProjectId) ?? null);

  const reports = ticket
    ? store.listReportsByTicket(ticket.id, 30)
    : primaryConvId
      ? store.listReportsByConversation(primaryConvId, 30)
      : [];
  const attentions = ticket ? store.listAttentions({ ticketId: ticket.id }) : [];
  const audits: AuditRecord[] = ticket
    ? store.listAuditsByTicket(ticket.id, 20)
    : primaryConvId
      ? store.listAuditsByConversation(primaryConvId, 20)
      : [];

  const events = ticket
    ? store.listActivityEvents({ projectId: ticket.projectId, limit: 30 })
    : primaryConvId
      ? store.listActivityEvents({ conversationId: primaryConvId, limit: 30 })
      : finalProjectId
        ? store.listActivityEvents({ projectId: finalProjectId, limit: 30 })
        : [];

  const liveSnapshots: LiveActionSnapshot[] = [];
  if (primaryConvId) {
    const isActive = Boolean(
      convSummary && !convSummary.killed && (convSummary.notFullyIdle || convSummary.status === 'CASCADE_RUN_STATUS_RUNNING'),
    );
    const snap = syncConversationSnapshot(
      store,
      paths,
      primaryConvId,
      isActive && convSummary ? convSummary : undefined,
      isActive && activeParentIds(paths.summariesDbPath, summariesDb).has(primaryConvId),
      nowMs,
      stallThresholdSec,
    );
    if (snap) liveSnapshots.push(snap);
  }

  const primaryAsg = primaryConvId
    ? assignments.find((a) => a.conversationId === primaryConvId) ?? null
    : null;
  const detailExtractOpts =
    primaryAsg && typeof primaryAsg.startStepIndex === 'number'
      ? { sinceStepIndex: primaryAsg.startStepIndex }
      : !ticket
        ? { latestTurnOnly: true }
        : {};
  const evidence: AuditEvidence | null = primaryConvId
    ? extractAuditEvidence(
        primaryConvId,
        getTranscriptPath(paths.brainDir, primaryConvId),
        detailExtractOpts,
      )
    : null;

  const isConvRunning = Boolean(
    convSummary && (convSummary.notFullyIdle || convSummary.status === 'CASCADE_RUN_STATUS_RUNNING'),
  );
  const activeConvList = isConvRunning && convSummary ? [convSummary] : [];
  const detailStatus = computeProjectStatus(ticket ? [ticket] : [], activeConvList, liveSnapshots);
  const summaryPacket = evaluateSummaryPacket({
    ticket,
    status: detailStatus,
    reports,
    liveSnapshot: liveSnapshots[0] ?? null,
    recentConversation: convSummary ?? (ticket ? null : conversations[0] ?? null),
  });

  const memoryProjectId = project?.id ?? ticket?.projectId ?? null;
  const memories = memoryProjectId
    ? store.listMemories({ projectId: memoryProjectId, status: 'active', limit: 30 })
    : [];
  const catalogSessions = memoryProjectId
    ? store.listSessionCatalog({ projectId: memoryProjectId, limit: 15 })
    : [];

  const turnDigest: TurnDigest | null =
    !isConvRunning && primaryConvId && evidence && (evidence.lastAssistantReply || reports[0]?.summary)
      ? (() => {
          const parsed = extractTurnDigestFromReply(
            evidence.lastAssistantReply || reports[0]?.summary || convSummary?.preview || '',
            {
              title: convSummary?.title,
              modifiedFiles: evidence.modifiedFiles,
              commands: evidence.commands,
              errors: evidence.errors,
              suggestedVerdict: audits[0]?.verdict ?? evidence.suggestedVerdict,
            },
          );
          const ackMs = Number(store.getMetaValue(`ack_conv:${primaryConvId}`) ?? 0) || 0;
          return {
            conversationId: primaryConvId,
            title: convSummary?.title || ticket?.title || '对话详情',
            whatGenerated: parsed.whatGenerated,
            actionNeeded: parsed.actionNeeded,
            needsUserAction: parsed.needsUserAction,
            modifiedFilesCount: evidence.modifiedFiles.length,
            commandsCount: evidence.commands.length,
            recoveredErrorCount: parsed.recoveredErrorCount,
            finishedAt: convSummary?.lastModifiedTime ?? new Date(nowMs).toISOString(),
            acknowledged: Boolean(convSummary && (ackMs >= convSummary.lastModifiedMs ||
              (!ticket &&
                ((currentReport(store, finalProjectId ?? '', convSummary) as { decision?: string | null } | undefined)?.decision === 'approved' ||
                  (!parsed.needsUserAction && readTurn(store, finalProjectId ?? '', convSummary, audits[0] ?? null)))))),
          };
        })()
      : null;

  const latestDetailAudit = audits[0] ?? null;
  let detailReviseStatus: AuditReviseStatus | null = null;
  if (
    !latestDetailAudit?.recommendation ||
    latestDetailAudit.recommendation === 'revise'
  ) {
    const revList: BridgeDeliveryRecord[] = store
      .listBridgeDeliveries({ direction: 'to_worker', limit: 60 })
      .filter((d) => d.triggerType === 'audit_revise');
    const matched =
      (latestDetailAudit
        ? revList.find((d) => d.dedupeKey === `audit_revise:${latestDetailAudit.id}`)
        : undefined) ??
      revList.find(
        (d) =>
          (primaryConvId && d.targetConversationId === primaryConvId) ||
          (ticket && d.sourceTicketId === ticket.id),
      );
    if (matched) {
      const convKey = primaryConvId ?? matched.targetConversationId;
      const tktKey = ticket?.id ?? matched.sourceTicketId;
      const scopeKey = tktKey ? `tkt:${tktKey}:${convKey}` : `conv:${convKey}`;
      let round = 1;
      const rawRound = store.getMetaValue(`revise_round:${scopeKey}`);
      if (rawRound) {
        try {
          const parsed = JSON.parse(rawRound) as { round?: number };
          if (typeof parsed.round === 'number' && parsed.round > 0) round = parsed.round;
        } catch {
          // 忽略损坏计数
        }
      }
      const settingsMax = loadDeckSettings(paths).maxAutoReviseRounds ?? 2;
      const auditId = matched.dedupeKey.startsWith('audit_revise:')
        ? matched.dedupeKey.slice('audit_revise:'.length)
        : null;
      detailReviseStatus = {
        deliveryId: matched.id,
        auditId,
        status: matched.status,
        round,
        maxRounds: settingsMax,
        lastError: matched.lastError ?? null,
        updatedAt: matched.sentAt ?? matched.createdAt ?? null,
      };
    }
  }

  return {
    selectedConversationId: primaryConvId,
    ticket,
    project,
    assignments,
    reports,
    attentions,
    audits,
    events,
    liveSnapshots,
    evidence,
    conversations,
    summaryPacket,
    ...(detailReviseStatus ? { reviseStatus: detailReviseStatus } : {}),
    turnDigest,
    memories,
    catalogSessions,
  };
  });
}

// 按需读取单个对话的多轮上下文消息与跨项目派单关联链路
export function buildConversationThread(
  store: LedgerStore,
  paths: ResolvedPaths,
  conversationId: string,
  opts: { readonly maxMessages?: number; readonly masterConversationId?: string | null } = {},
): ConversationThreadPayload {
  return withSummariesDb(paths.summariesDbPath, (summariesDb) => {
  const loadedProjects = loadProjects(paths.projectsDir);
  const outside = createOutsideProject();
  const projectMap = new Map<string, ProjectInfo>();
  for (const p of loadedProjects) {
    projectMap.set(p.id, p);
  }
  projectMap.set(outside.id, outside);
  const resolveName = (pid: string): string | null => projectMap.get(pid)?.name ?? null;

  const summaryCache = new Map<string, ConversationSummary | null>();
  const readSummary = (cid: string): ConversationSummary | null => {
    if (summaryCache.has(cid)) return summaryCache.get(cid)!;
    const hit = getConversationSummary(paths.summariesDbPath, cid, summariesDb);
    summaryCache.set(cid, hit);
    return hit;
  };

  const conv = readSummary(conversationId);
  const convEvents = store.listActivityEvents({ conversationId, limit: 80 });
  const knownProjects = getKnownRouteProjects(projectMap);
  const txPath = getTranscriptPath(paths.brainDir, conversationId);
  const maxMessages = opts.maxMessages ?? 40;
  const parsed =
    maxMessages === 40
      ? readThreadCached(txPath, resolveName, knownProjects)
      : readConversationThreadMessages(txPath, {
          maxMessages,
          resolveProjectName: resolveName,
          knownProjects,
        });

  const chatTitle = convEvents
    .filter((e) => e.eventType === 'chat')
    .map((e) => (typeof e.payload.title === 'string' ? e.payload.title.trim() : ''))
    .find(Boolean);
  const title = conv?.title || chatTitle || `会话 ${conversationId.slice(0, 8)}`;

  let role: 'superagent' | 'auditor' | 'project' = 'project';
  const isAuditorEvent = convEvents.some((e) => e.payload.role === 'auditor');
  const isSuperAgentEvent = convEvents.some(
    (e) =>
      e.payload.role === 'superagent' ||
      e.payload.isSuperAgentMain === true ||
      (e.payload.mode === 'created_conversation' && e.payload.role !== 'auditor'),
  );
  const isMasterPinned = Boolean(
    opts.masterConversationId?.trim() && conversationId === opts.masterConversationId.trim(),
  );
  if (parsed.inferredRole === 'auditor' || title.includes('深度审核') || isAuditorEvent) {
    role = 'auditor';
  } else if (isMasterPinned || parsed.inferredRole === 'superagent' || isSuperAgentEvent) {
    role = 'superagent';
  }

  const linkedSet = new Set<string>();
  if (role === 'project' && conv?.projectId && conv.projectId !== 'outside-of-project') {
    linkedSet.add(conv.projectId);
  }
  for (const pid of parsed.linkedProjectIds) {
    if (pid && (pid !== 'outside-of-project' || role === 'project')) {
      linkedSet.add(pid);
    }
  }
  for (const ev of convEvents) {
    if (ev.projectId && ev.projectId !== 'outside-of-project') {
      linkedSet.add(ev.projectId);
    }
  }

  const linkedProjectIds = [...linkedSet];
  const linkedProjectNames = linkedProjectIds.map((pid) => resolveName(pid) ?? pid);
  const primaryProjectId =
    conv?.projectId && conv.projectId !== 'outside-of-project'
      ? conv.projectId
      : linkedProjectIds[0] ?? null;
  const primaryProjectName = primaryProjectId
    ? resolveName(primaryProjectId) ?? primaryProjectId
    : null;

  // 基于真实工单、指派和审计记录回填回执字段，严禁按标题或展示顺序猜测归属
  const enrichDispatchLink = (link: ConversationDispatchLink): ConversationDispatchLink => {
    const ticket = link.ticketId ? store.getTicket(link.ticketId) : null;
    const projectId = link.projectId ?? ticket?.projectId ?? null;
    const projectName =
      link.projectName ??
      ticket?.projectName ??
      (projectId ? resolveName(projectId) ?? null : null);

    let matchedAssignment: AssignmentRecord | null = null;
    if (link.targetConversationId) {
      const byConv = store.getAssignmentByConversation(link.targetConversationId);
      if (byConv && (!ticket || byConv.ticketId === ticket.id)) {
        matchedAssignment = byConv;
      }
    } else if (ticket) {
      const candidates = store.listAssignmentsByTicket(ticket.id);
      if (link.assignmentId) {
        matchedAssignment = candidates.find((a) => a.id === link.assignmentId) ?? null;
      } else if (candidates.length === 1) {
        matchedAssignment = candidates[0] ?? null;
      }
    }

    const assignmentId = link.assignmentId ?? matchedAssignment?.id ?? null;
    const targetConversationId =
      link.targetConversationId ?? matchedAssignment?.conversationId ?? null;
    const convSummary = targetConversationId
      ? readSummary(targetConversationId)
      : null;
    const sessionTitle = link.sessionTitle ?? convSummary?.title ?? null;

    const audits = targetConversationId
      ? store.listAuditsByConversation(targetConversationId, 5)
      : ticket
        ? store.listAuditsByTicket(ticket.id, 5)
        : [];
    const latestAudit = audits[0] ?? null;
    const auditStatus =
      link.auditStatus ??
      (latestAudit
        ? latestAudit.deepStatus === 'running'
          ? 'running'
          : latestAudit.deepStatus === 'queued'
            ? 'queued'
            : latestAudit.verdict
        : null);

    const dispatchKind =
      link.dispatchKind ??
      (link.error || matchedAssignment?.status === 'failed'
        ? 'failed'
        : ticket?.stage === 'working/queued'
          ? 'queued'
          : null);

    return {
      ...link,
      projectId,
      projectName,
      targetConversationId,
      ...(assignmentId ? { assignmentId } : {}),
      ...(dispatchKind ? { dispatchKind } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
      ...(auditStatus ? { auditStatus } : {}),
    };
  };

  const enrichedLinks = parsed.dispatchLinks.map(enrichDispatchLink);
  const enrichedMessages = parsed.messages.map((msg) =>
    msg.dispatchLink ? { ...msg, dispatchLink: enrichDispatchLink(msg.dispatchLink) } : msg,
  );

  return {
    conversationId,
    title,
    role,
    primaryProjectId,
    primaryProjectName,
    linkedProjectIds,
    linkedProjectNames,
    isRunning: Boolean(
      conv && (conv.notFullyIdle || conv.status === 'CASCADE_RUN_STATUS_RUNNING'),
    ),
    fileExists: parsed.fileExists,
    turnCount: parsed.turnCount,
    messages: enrichedMessages,
    dispatchLinks: enrichedLinks,
  };
  });
}
