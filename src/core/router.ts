import path from 'node:path';
import { listConversationSummaries } from './antigravity-read.js';
import type { LedgerStore } from './db.js';
import { loadProjects } from './projects.js';
import { isOpenStage } from './state-machine.js';
import type {
  ConversationSummary,
  MemoryKind,
  ProjectInfo,
  ResolvedPaths,
  RouteCandidate,
  RouteConfidence,
  RoutePlanResult,
} from './types.js';

export interface RouteQueryOptions {
  readonly projects?: readonly ProjectInfo[];
  readonly explicitProjectId?: string | null;
  readonly recentConvs?: readonly ConversationSummary[];
  readonly limit?: number;
  readonly nowMs?: number;
}

const ASCII_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'have',
  'what',
  'when',
  'where',
  'how',
  'please',
  'check',
  'help',
  'make',
  'need',
  'fix',
  'bug',
  'test',
  'run',
  'code',
  'file',
  'files',
  'status',
  'project',
  'task',
]);

const GENERIC_DIR_SEGMENTS = new Set([
  'projects',
  'project',
  'users',
  'documents',
  'workspace',
  'workspaces',
  'desktop',
  'repos',
  'repo',
  'code',
  'src',
  'app',
  'apps',
  'work',
  'dev',
  'windows',
  'private',
]);

const CJK_GENERIC_BIGRAMS = new Set([
  '发布', '审核',
  '什么',
  '怎么',
  '如何',
  '为什么',
  '我们',
  '你们',
  '这个',
  '那个',
  '现在',
  '一下',
  '帮忙',
  '帮我',
  '看看',
  '检查',
  '修改',
  '项目',
  '问题',
  '情况',
  '进度',
  '最近',
  '继续',
  '上次',
  '目前',
  '是否',
  '记得',
  '可以',
  '之前',
  '已经',
  '需要',
  '进行',
  '完成',
  '处理',
  '对比',
  '原始',
  '重新',
  '生成',
  '相关',
  '所有',
  '全部',
  '汇总',
  '记忆',
  '档案',
  '记录',
]);

const CROSS_PROJECT_INTENT_RE =
  /(?:(?:所有|全部|各|每个|多个|跨).{0,16}(?:项目|工程|仓库)|(?:横向|跨项目).{0,8}(?:对比|比较|汇总|巡检|排查)|(?:项目|工程).{0,6}(?:总汇总|全部汇总|横向对比))/i;

// 识别显式跨项目汇总/横向对比意图，防止路由高置信锁定到单一项目
export function detectCrossProjectIntent(query: string): boolean {
  const clean = query.trim();
  if (!clean) return false;
  if (CROSS_PROJECT_INTENT_RE.test(clean)) return true;
  return /\b(?:all|every|across)\s+(?:[a-z0-9_-]+\s+){0,2}projects?\b/i.test(clean);
}

const CONCURRENT_IDLE_WINDOW_MS = 2 * 60 * 60 * 1000;
const RECENT_IDLE_REUSE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTextForMatch(raw: string): string {
  return raw.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
}

function matchesAsciiBoundary(queryLower: string, termLower: string): boolean {
  if (!termLower) return false;
  if (/^[a-z0-9._-]+$/i.test(termLower) && termLower.length <= 5) {
    const re = new RegExp(`(?<![a-z0-9])${escapeRegExp(termLower)}(?![a-z0-9])`, 'i');
    return re.test(queryLower);
  }
  return queryLower.includes(termLower);
}

function matchesTerm(textLower: string, term: string, isAscii: boolean): boolean {
  return isAscii ? matchesAsciiBoundary(textLower, term) : textLower.includes(term);
}

// 抽取可用于跨项目匹配的 ASCII 词项与中文 2-gram 词片
export function extractQueryMatchTerms(query: string): {
  readonly asciiTerms: readonly string[];
  readonly cjkBigrams: readonly string[];
} {
  const asciiTerms: string[] = [];
  const seenAscii = new Set<string>();
  for (const m of query.toLowerCase().matchAll(/[a-z0-9][a-z0-9._-]{1,}/g)) {
    const tok = m[0];
    if (/^\d{1,2}$/.test(tok) || ASCII_STOP_WORDS.has(tok) || seenAscii.has(tok)) continue;
    seenAscii.add(tok);
    asciiTerms.push(tok);
  }

  const cjkBigrams: string[] = [];
  const seenCjk = new Set<string>();
  for (const m of query.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const span = m[0];
    if (span.length >= 2 && span.length <= 4 && !CJK_GENERIC_BIGRAMS.has(span) && !seenCjk.has(span)) {
      seenCjk.add(span);
      cjkBigrams.push(span);
    }
    for (let i = 0; i <= span.length - 2; i += 1) {
      const bg = span.slice(i, i + 2);
      if (!CJK_GENERIC_BIGRAMS.has(bg) && !seenCjk.has(bg)) {
        seenCjk.add(bg);
        cjkBigrams.push(bg);
      }
    }
  }

  return { asciiTerms, cjkBigrams };
}

function isRunningConv(c: Pick<ConversationSummary, 'notFullyIdle' | 'status'>): boolean {
  return Boolean(c.notFullyIdle || c.status === 'CASCADE_RUN_STATUS_RUNNING');
}

// 确定性多信号跨项目路由器（零 LLM）：融合显式项目/目录/ID、FTS5 记忆、会话目录活跃度并执行防打断空闲会话门禁
export function routeQueryAcrossProjects(
  store: LedgerStore,
  paths: ResolvedPaths,
  query: string,
  opts: RouteQueryOptions = {},
): RoutePlanResult {
  const cleanQuery = query.trim();
  const limit = Math.max(1, Math.min(opts.limit ?? 3, 10));
  const nowMs = opts.nowMs ?? Date.now();

  const rawProjects = opts.projects ?? loadProjects(paths.projectsDir);
  const projectMap = new Map<string, ProjectInfo>();
  for (const p of rawProjects) {
    if (p.isOutsideProject) continue;
    if (!p.isSystem || (opts.explicitProjectId && p.id === opts.explicitProjectId)) {
      projectMap.set(p.id, p);
    }
  }

  if (projectMap.size === 0) {
    return {
      query: cleanQuery,
      confidence: 'none',
      ambiguityReason: null,
      safeIdleConversationId: null,
      candidates: [],
    };
  }

  const recentConvs =
    opts.recentConvs ??
    listConversationSummaries(paths.summariesDbPath, {
      includeSubagents: false,
      limit: 60,
    });
  const convById = new Map<string, ConversationSummary>();
  const liveConvsByProj = new Map<string, ConversationSummary[]>();
  for (const c of recentConvs) {
    convById.set(c.conversationId, c);
    if (!projectMap.has(c.projectId)) continue;
    const list = liveConvsByProj.get(c.projectId) ?? [];
    list.push(c);
    liveConvsByProj.set(c.projectId, list);
  }

  const allTickets = store.listTickets();
  const openTicketsByProj = new Map<string, number>();
  for (const t of allTickets) {
    if (!isOpenStage(t.stage) || !projectMap.has(t.projectId)) continue;
    openTicketsByProj.set(t.projectId, (openTicketsByProj.get(t.projectId) ?? 0) + 1);
  }

  const catalogEntries = store.listSessionCatalog({ limit: 120 });
  const catalogByProj = new Map<string, typeof catalogEntries>();
  for (const entry of catalogEntries) {
    if (!projectMap.has(entry.projectId)) continue;
    const list = catalogByProj.get(entry.projectId) ?? [];
    list.push(entry);
    catalogByProj.set(entry.projectId, list);
  }

  const explicitPid =
    opts.explicitProjectId &&
    opts.explicitProjectId !== 'global' &&
    opts.explicitProjectId !== 'outside-of-project' &&
    projectMap.has(opts.explicitProjectId)
      ? opts.explicitProjectId
      : null;

  // 提取显式提及的工单 ID、完整 UUID 或 8 位短会话前缀
  const queryLower = cleanQuery.toLowerCase();
  const queryNorm = normalizeTextForMatch(cleanQuery);
  const { asciiTerms, cjkBigrams } = extractQueryMatchTerms(cleanQuery);

  const explicitTicketProjIds = new Map<string, string>();
  for (const m of cleanQuery.matchAll(/\btkt_[a-z0-9_]+\b/gi)) {
    const tkt = store.getTicket(m[0]);
    if (tkt && projectMap.has(tkt.projectId)) {
      explicitTicketProjIds.set(tkt.projectId, tkt.id);
    }
  }

  const explicitConvHitsByProj = new Map<string, { readonly convId: string; readonly isIdle: boolean }>();
  const candidateTokens = [...cleanQuery.matchAll(/\b[a-z0-9][a-z0-9_-]{7,}\b/gi)].map((m) =>
    m[0].toLowerCase(),
  );
  if (candidateTokens.length > 0) {
    for (const c of recentConvs) {
      if (!projectMap.has(c.projectId)) continue;
      const cidLower = c.conversationId.toLowerCase();
      if (candidateTokens.some((tok) => cidLower === tok || cidLower.startsWith(tok))) {
        explicitConvHitsByProj.set(c.projectId, {
          convId: c.conversationId,
          isIdle: !isRunningConv(c),
        });
      }
    }
    for (const s of catalogEntries) {
      if (!projectMap.has(s.projectId) || explicitConvHitsByProj.has(s.projectId)) continue;
      const cidLower = s.conversationId.toLowerCase();
      if (candidateTokens.some((tok) => cidLower === tok || cidLower.startsWith(tok))) {
        explicitConvHitsByProj.set(s.projectId, {
          convId: s.conversationId,
          isIdle: !s.notFullyIdle,
        });
      }
    }
  }

  // FTS5 + 2-gram 记忆匹配按项目聚合（扩大检索上限，按词元跨项目特异度加权去噪）
  interface MatchedMemoryInfo {
    readonly kind: MemoryKind;
    readonly title: string;
    readonly headLower: string;
    readonly bodyLower: string;
  }
  const memoryHitsByProj = new Map<string, MatchedMemoryInfo[]>();
  const queryTerms = [
    ...asciiTerms.map((t) => ({ term: t, isAscii: true })),
    ...cjkBigrams.map((t) => ({ term: t, isAscii: false })),
  ];
  const termProjDf = new Map<string, number>();

  if (cleanQuery.length > 0) {
    for (const mem of store.searchMemories({ query: cleanQuery, limit: 60 })) {
      if (!projectMap.has(mem.projectId)) continue;
      const cleanTitle =
        mem.kind === 'project_brief'
          ? mem.title.replace(/\s*项目记忆档案\s*$/u, '').trim() || mem.projectName
          : mem.title;
      const list = memoryHitsByProj.get(mem.projectId) ?? [];
      list.push({
        kind: mem.kind,
        title: mem.title,
        headLower: `${mem.projectName} ${cleanTitle}`.toLowerCase(),
        bodyLower: mem.content.toLowerCase(),
      });
      memoryHitsByProj.set(mem.projectId, list);
    }

    for (const { term, isAscii } of queryTerms) {
      let df = 0;
      for (const hits of memoryHitsByProj.values()) {
        if (hits.some((m) => matchesTerm(m.headLower, term, isAscii) || matchesTerm(m.bodyLower, term, isAscii))) {
          df += 1;
        }
      }
      termProjDf.set(term, df);
    }
  }
  const hitProjCount = Math.max(1, memoryHitsByProj.size);
  const crossProjectIntent = detectCrossProjectIntent(cleanQuery);

  // 逐个项目计算多信号相关性得分
  interface ScoredInternal {
    readonly candidate: RouteCandidate;
    readonly hasExplicitNameOrPath: boolean;
    readonly idleLastModifiedList: readonly { readonly id: string; readonly ms: number }[];
  }

  const scored: ScoredInternal[] = [];
  for (const proj of projectMap.values()) {
    let score = 0;
    const reasons: string[] = [];
    let hasExplicitNameOrPath = false;

    if (explicitPid === proj.id) {
      score += 110;
      hasExplicitNameOrPath = true;
      reasons.push('显式指定项目');
    }

    const hitTicketId = explicitTicketProjIds.get(proj.id);
    if (hitTicketId) {
      score += 110;
      hasExplicitNameOrPath = true;
      reasons.push(`提及工单 ${hitTicketId}`);
    }

    const hitConv = explicitConvHitsByProj.get(proj.id);
    if (hitConv) {
      score += 95;
      hasExplicitNameOrPath = true;
      reasons.push(`提及会话 ${hitConv.convId.slice(0, 8)}`);
    }

    // 项目名匹配（支持完整匹配与 OISCal_2025 / AW86100_SoC 等分隔符特征分段）
    const pNameLower = proj.name.toLowerCase().trim();
    const pNameNorm = normalizeTextForMatch(proj.name);
    if (cleanQuery.length > 0 && pNameLower) {
      const exactNameHit =
        matchesAsciiBoundary(queryLower, pNameLower) ||
        (pNameNorm.length >= 2 && queryNorm.includes(pNameNorm));
      if (exactNameHit) {
        score += 90;
        hasExplicitNameOrPath = true;
        reasons.push(`直接点名「${proj.name}」`);
      } else {
        const nameSegments = proj.name
          .split(/[\s_/\\.-]+/)
          .map((s) => s.trim().toLowerCase())
          .filter((s) => s.length >= 4 && !GENERIC_DIR_SEGMENTS.has(s) && !ASCII_STOP_WORDS.has(s));
        const segHit = nameSegments.find((seg) => matchesAsciiBoundary(queryLower, seg));
        if (segHit) {
          score += 55;
          hasExplicitNameOrPath = true;
          reasons.push(`命中项目特征词「${segHit}」`);
        }
      }
    }

    // 本地目录名 / folderPath 关键片段匹配
    if (cleanQuery.length > 0 && !hasExplicitNameOrPath) {
      for (const fp of proj.folderPaths) {
        const base = path.win32.basename(fp).trim().toLowerCase();
        if (
          base.length >= 3 &&
          !GENERIC_DIR_SEGMENTS.has(base) &&
          (matchesAsciiBoundary(queryLower, base) || queryNorm.includes(normalizeTextForMatch(base)))
        ) {
          score += 75;
          hasExplicitNameOrPath = true;
          reasons.push(`命中目录 ${path.win32.basename(fp)}`);
          break;
        }
      }
    }

    // 长期记忆 FTS5 + 2-gram 得分（按唯一词元特异度 IDF 加权，避免通用长文与模板标题均沾封顶）
    const memHits = memoryHitsByProj.get(proj.id) ?? [];
    if (memHits.length > 0) {
      let totalNonBriefCount = 0;
      for (const m of memHits) {
        if (m.kind !== 'project_brief') totalNonBriefCount += 1;
      }
      const matchedMemIndices = new Set<number>();
      const matchedForProj: Array<{ readonly term: string; readonly contribution: number }> = [];
      if (queryTerms.length > 0) {
        for (const { term, isAscii } of queryTerms) {
          let bestMatch = 0;
          for (let memIdx = 0; memIdx < memHits.length; memIdx += 1) {
            const m = memHits[memIdx]!;
            const kindBase =
              m.kind === 'project_brief'
                ? 0.9
                : m.kind === 'codex_rollout'
                  ? m.bodyLower.length > 600
                    ? 0.72
                    : 0.92
                  : 1.15;
            if (matchesTerm(m.headLower, term, isAscii)) {
              bestMatch = Math.max(bestMatch, 1.35 * kindBase);
              matchedMemIndices.add(memIdx);
            } else if (matchesTerm(m.bodyLower, term, isAscii)) {
              bestMatch = Math.max(bestMatch, 1.0 * kindBase);
              matchedMemIndices.add(memIdx);
            }
          }
          if (bestMatch > 0) {
            const df = Math.max(1, termProjDf.get(term) ?? 1);
            const projIdf = 1 + Math.log((hitProjCount + 1) / (df + 0.5));
            const termTypeBoost = isAscii ? (term.length >= 4 ? 1.45 : 1.15) : term.length >= 3 ? 1.25 : 1.0;
            matchedForProj.push({
              term,
              contribution: bestMatch * projIdf * termTypeBoost,
            });
          }
        }
      }
      const matchedNonBriefCount =
        queryTerms.length > 0
          ? [...matchedMemIndices].filter((idx) => memHits[idx]!.kind !== 'project_brief').length
          : totalNonBriefCount;

      // 去除被更长匹配词元包含的重叠子 2-gram，防止单个复合词（如“振动台”“小游戏”）被重复计分
      matchedForProj.sort((a, b) => b.term.length - a.term.length || b.contribution - a.contribution);
      const keptTerms: string[] = [];
      let termWeightedSum = 0;
      for (const item of matchedForProj) {
        if (keptTerms.some((longer) => longer.includes(item.term))) continue;
        keptTerms.push(item.term);
        termWeightedSum += item.contribution;
      }

      // 若查询全部为通用词被过滤但 FTS5 仍返回命中，保留适度基础分
      const rawMemPts =
        termWeightedSum > 0
          ? termWeightedSum * 8.5 + Math.min(3, matchedNonBriefCount) * 3.5 + (memHits.length > 1 ? 2 : 0)
          : (memHits[0]!.kind === 'project_brief' ? 16 : 22) + Math.min(2, Math.max(0, memHits.length - 1)) * 6;
      const memPts = Math.min(68, Math.round(rawMemPts));
      score += memPts;
      const sampleTitle = memHits[0]!.title.slice(0, 24);
      reasons.push(`命中 ${memHits.length} 条记忆 (${sampleTitle})`);
    }

    // 会话目录 & 近期会话标题/话题/预览匹配（过滤系统审计衍生会话，避免“审核”等词误匹配）
    const pLiveConvs = liveConvsByProj.get(proj.id) ?? [];
    const pCatalog = catalogByProj.get(proj.id) ?? [];
    const sessTexts = new Map<string, { readonly title: string; readonly corpus: string }>();
    for (const c of pLiveConvs) {
      const title = c.title || c.preview.slice(0, 24) || c.conversationId.slice(0, 8);
      if (title.startsWith('深度审核 ·')) continue;
      sessTexts.set(c.conversationId, {
        title,
        corpus: `${c.title} ${c.preview}`.toLowerCase(),
      });
    }
    for (const s of pCatalog) {
      const title = s.title || s.preview.slice(0, 24) || s.conversationId.slice(0, 8);
      if (title.startsWith('深度审核 ·')) continue;
      if (!sessTexts.has(s.conversationId)) {
        sessTexts.set(s.conversationId, {
          title,
          corpus: `${s.title} ${s.topics.join(' ')} ${s.preview}`.toLowerCase(),
        });
      }
    }

    let matchedSessions = 0;
    let firstSessTitle = '';
    for (const { title, corpus } of sessTexts.values()) {
      const asciiMatched = asciiTerms.filter((t) => matchesAsciiBoundary(corpus, t)).length;
      const cjkMatched = cjkBigrams.filter((g) => corpus.includes(g)).length;
      if (asciiMatched > 0 || cjkMatched >= 2 || (asciiTerms.length === 0 && cjkMatched > 0)) {
        matchedSessions += 1;
        if (!firstSessTitle) firstSessTitle = title.slice(0, 24);
      }
    }
    if (matchedSessions > 0) {
      const sessPts = Math.min(36, 20 + (matchedSessions - 1) * 10);
      score += sessPts;
      reasons.push(`命中 ${matchedSessions} 个会话 (${firstSessTitle})`);
    }

    // 整理活跃与空闲会话清单，执行防打断空闲会话筛选
    const activeIds: string[] = [];
    const idleItems: Array<{ readonly id: string; readonly ms: number }> = [];
    const seenConvIds = new Set<string>();
    for (const c of pLiveConvs) {
      seenConvIds.add(c.conversationId);
      if (isRunningConv(c)) activeIds.push(c.conversationId);
      else idleItems.push({ id: c.conversationId, ms: c.lastModifiedMs });
    }
    for (const s of pCatalog) {
      if (seenConvIds.has(s.conversationId)) continue;
      seenConvIds.add(s.conversationId);
      if (s.notFullyIdle || s.status === 'CASCADE_RUN_STATUS_RUNNING') activeIds.push(s.conversationId);
      else idleItems.push({ id: s.conversationId, ms: s.lastModifiedMs });
    }
    idleItems.sort((a, b) => b.ms - a.ms);
    const idleIds = idleItems.map((i) => i.id);
    const openTicketCount = openTicketsByProj.get(proj.id) ?? 0;

    // 仅在已有语义命中时叠加微弱活跃/新鲜度加分，防止无关项目抢占
    if (score > 0) {
      const latestMs = idleItems[0]?.ms ?? 0;
      if (activeIds.length > 0) score += 5;
      else if (latestMs > 0 && nowMs - latestMs <= 86_400_000) score += 4;
      else if (latestMs > 0 && nowMs - latestMs <= RECENT_IDLE_REUSE_MAX_AGE_MS) score += 2;
    }

    // 防打断门禁：仅当无 RUNNING 会话且不存在近期并发多会话（或显式指定了某个空闲会话 ID）时才允许推荐复用
    let projSafeIdleId: string | null = null;
    if (hitConv && hitConv.isIdle && activeIds.length === 0) {
      projSafeIdleId = hitConv.convId;
    } else if (activeIds.length === 0 && openTicketCount <= 1 && idleItems.length > 0) {
      const newest = idleItems[0]!;
      const second = idleItems[1];
      const isRecentEnough = newest.ms <= 0 || nowMs - newest.ms <= RECENT_IDLE_REUSE_MAX_AGE_MS;
      const hasConcurrentSecond =
        second !== undefined &&
        newest.ms > 0 &&
        second.ms > 0 &&
        Math.abs(newest.ms - second.ms) < CONCURRENT_IDLE_WINDOW_MS;
      if (isRecentEnough && !hasConcurrentSecond) {
        projSafeIdleId = newest.id;
      }
    }

    if (score > 0) {
      scored.push({
        candidate: {
          projectId: proj.id,
          projectName: proj.name,
          score,
          reasons,
          activeConversationIds: activeIds,
          idleConversationIds: idleIds.slice(0, 4),
          runningCount: activeIds.length,
          openTicketCount,
          safeIdleConversationId: projSafeIdleId,
        },
        hasExplicitNameOrPath,
        idleLastModifiedList: idleItems,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.candidate.score !== a.candidate.score) return b.candidate.score - a.candidate.score;
    if (b.candidate.openTicketCount !== a.candidate.openTicketCount) {
      return b.candidate.openTicketCount - a.candidate.openTicketCount;
    }
    if (b.candidate.runningCount !== a.candidate.runningCount) {
      return b.candidate.runningCount - a.candidate.runningCount;
    }
    return a.candidate.projectName.localeCompare(b.candidate.projectName, 'zh-CN');
  });

  const topScored = scored.slice(0, limit);
  const candidates = topScored.map((s) => s.candidate);
  const top1 = topScored[0];
  const top2 = topScored[1];

  let confidence: RouteConfidence = 'none';
  let ambiguityReason: string | null = null;
  let safeIdleConversationId: string | null = null;

  if (top1 && top1.candidate.score >= 20) {
    const hasPinnedTarget =
      Boolean(explicitPid) ||
      explicitTicketProjIds.has(top1.candidate.projectId) ||
      explicitConvHitsByProj.has(top1.candidate.projectId);
    const bothExplicit = Boolean(
      top2 && top1.hasExplicitNameOrPath && top2.hasExplicitNameOrPath,
    );
    const tooClose = Boolean(
      top2 &&
        top2.candidate.score >= 25 &&
        top1.candidate.score - top2.candidate.score <= 18 &&
        !(top1.hasExplicitNameOrPath && !top2.hasExplicitNameOrPath),
    );

    if (crossProjectIntent && !hasPinnedTarget) {
      confidence = scored.length >= 2 ? 'ambiguous' : 'medium';
      ambiguityReason = `检测到跨项目/全局汇总意图，不直接锁定单个项目（首选候选：${top1.candidate.projectName}）`;
    } else if (bothExplicit || tooClose) {
      confidence = 'ambiguous';
      ambiguityReason = `多个项目相关性接近：${top1.candidate.projectName} (${top1.candidate.score}分) 与 ${top2!.candidate.projectName} (${top2!.candidate.score}分)，请先向用户确认目标项目`;
    } else if (
      top1.candidate.score >= 70 ||
      (top1.candidate.score >= 50 && (!top2 || top1.candidate.score - top2.candidate.score >= 25))
    ) {
      confidence = 'high';
      safeIdleConversationId = top1.candidate.safeIdleConversationId;
      if (!safeIdleConversationId) {
        if (top1.candidate.runningCount > 0) {
          ambiguityReason = `目标项目「${top1.candidate.projectName}」存在 ${top1.candidate.runningCount} 个运行中会话，严禁复用以免打断；如需操作请新建独立会话`;
        } else if (top1.idleLastModifiedList.length >= 2) {
          ambiguityReason = `目标项目「${top1.candidate.projectName}」存在多个近期并行空闲会话，不建议自动猜复用`;
        }
      }
    } else {
      confidence = 'medium';
    }
  }

  return {
    query: cleanQuery,
    confidence,
    ambiguityReason,
    safeIdleConversationId,
    candidates,
  };
}
