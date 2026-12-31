import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { recordIoMetric } from './io-metrics.js';
import { decodeFileUriToPath, parseAntigravityTimestamp } from './paths.js';
import type { ConversationSummary, FtsHit } from './types.js';

export interface ListConversationOptions {
  readonly projectId?: string;
  readonly activeOnly?: boolean;
  readonly sinceMs?: number;
  readonly includeSubagents?: boolean;
  readonly limit?: number;
  /** 可选复用同一轮巡检内已打开的只读句柄（避免同轮反复开关宿主库） */
  readonly db?: DatabaseSync | null;
}

export interface SearchFtsOptions {
  readonly projectId?: string;
  readonly limit?: number;
}

export type ConversationExistenceStatus = 'exists' | 'not_found' | 'read_error';

// 只读核验指定会话 ID 是否存在于 Antigravity 摘要库，严格区分读取异常与明确不存在
export function checkConversationExistsInSummaries(
  dbPath: string,
  conversationId: string,
): ConversationExistenceStatus {
  const cleanId = conversationId.trim();
  if (!cleanId) return 'not_found';
  if (!fs.existsSync(dbPath)) return 'read_error';
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const row = db
      .prepare('SELECT 1 AS ok FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
      .get(cleanId) as { ok?: number } | undefined;
    return row ? 'exists' : 'not_found';
  } catch {
    return 'read_error';
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function parseWorkspaceUris(raw: unknown): readonly string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    }
  } catch {
    // 忽略非 JSON 格式的 workspace_uris
  }
  return [];
}

function mapSummaryRow(row: Record<string, unknown>): ConversationSummary {
  const workspaceUris = parseWorkspaceUris(row.workspace_uris);
  const workspacePaths = workspaceUris.map(decodeFileUriToPath).filter((p) => p.length > 0);
  const lastModifiedTime = String(row.last_modified_time ?? '');
  const lastUserInputTime = String(row.last_user_input_time ?? '');

  return {
    conversationId: String(row.conversation_id),
    title: String(row.title ?? ''),
    preview: String(row.preview ?? ''),
    stepCount: Number(row.step_count ?? 0),
    lastModifiedTime,
    lastModifiedMs: parseAntigravityTimestamp(lastModifiedTime),
    workspaceUris,
    workspacePaths,
    status: String(row.status ?? ''),
    source: String(row.source ?? ''),
    projectId: String(row.project_id ?? ''),
    agentName: String(row.agent_name ?? ''),
    parentConversationId: String(row.parent_conversation_id ?? ''),
    nestingDepth: Number(row.nesting_depth ?? 0),
    notFullyIdle: Boolean(row.not_fully_idle),
    killed: Boolean(row.killed),
    lastUserInputTime,
    lastUserInputMs: parseAntigravityTimestamp(lastUserInputTime),
    lastUserInputStepIndex: Number(row.last_user_input_step_index ?? -1),
    groupId: String(row.group_id ?? ''),
  };
}

const failedReaders = new WeakSet<DatabaseSync>();

function withReadOnlyDb<T>(
  dbPath: string,
  fallback: T,
  fn: (db: DatabaseSync) => T,
  existingDb?: DatabaseSync | null,
): T {
  if (existingDb && existingDb.isOpen) {
    try {
      recordIoMetric('summariesQueries');
      return fn(existingDb);
    } catch {
      failedReaders.add(existingDb);
      return fallback;
    }
  }
  if (!fs.existsSync(dbPath)) return fallback;
  let db: DatabaseSync | null = null;
  try {
    // 严格只读打开宿主库，防止干扰 Antigravity 进程写入
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    recordIoMetric('summariesDbOpens');
    recordIoMetric('summariesQueries');
    return fn(db);
  } catch {
    return fallback;
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

// 每个 MCP 实例只保留一个只读连接，不跨轮次保留事务或游标。
export function createSummariesReader() {
  let db: DatabaseSync | null = null;
  let identity = '';
  let idle: NodeJS.Timeout | undefined;
  let disposed = false;
  function release() {
    clearTimeout(idle);
    try { db?.close(); } catch { /* 连接已失效 */ }
    db = null;
  }
  function run<T>(dbPath: string, fn: (db: DatabaseSync | null) => T): T {
    if (disposed) return withSummariesDb(dbPath, fn);
    try {
      // 正常写入会改变大小和时间，只在文件被替换或连接失效时重开。
      const st = fs.statSync(dbPath, { bigint: true });
      const key = `${dbPath}:${st.dev}:${st.ino}:${st.birthtimeNs}`;
      if (!db?.isOpen || identity !== key) {
        release();
        db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
        recordIoMetric('summariesDbOpens');
        identity = key;
      }
    } catch {
      release();
      return fn(null);
    }
    clearTimeout(idle);
    try {
      const result = fn(db);
      if (failedReaders.has(db)) release();
      else idle = setTimeout(release, 120_000).unref();
      return result;
    } catch (error) {
      release();
      throw error;
    }
  }
  return { run, close() { disposed = true; release(); } };
}

// 独立查询、非服务端调用仍按单轮作用域关闭。
export function withSummariesDb<T>(
  dbPath: string,
  fn: (db: DatabaseSync | null) => T,
): T {
  if (!fs.existsSync(dbPath)) return fn(null);
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    recordIoMetric('summariesDbOpens');
  } catch {
    db = null;
  }
  try {
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

// 仅取活跃子会话的父 ID，避免子会话挤占主会话查询额度。已退出的子会话不提供运行证据。
export function activeParentIds(dbPath: string, existingDb?: DatabaseSync | null): Set<string> {
  return withReadOnlyDb(
    dbPath,
    new Set<string>(),
    (db) => {
      const rows = db.prepare(`SELECT DISTINCT parent_conversation_id FROM conversation_summaries
        WHERE parent_conversation_id <> '' AND killed = 0
        AND (not_fully_idle = 1 OR status = 'CASCADE_RUN_STATUS_RUNNING')`).all();
      return new Set(rows.map((row) => String(row.parent_conversation_id)));
    },
    existingDb,
  );
}

// 查询 conversation_summaries（支持按项目、活跃状态、时间窗与子 Agent 过滤）
export function listConversationSummaries(
  dbPath: string,
  opts: ListConversationOptions = {},
): ConversationSummary[] {
  return withReadOnlyDb(
    dbPath,
    [],
    (db) => {
      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (opts.projectId) {
        clauses.push('project_id = ?');
        params.push(opts.projectId);
      }
      if (opts.activeOnly) {
        clauses.push("(not_fully_idle = 1 OR status = 'CASCADE_RUN_STATUS_RUNNING') AND killed = 0");
      }
      if (!opts.includeSubagents) {
        clauses.push("parent_conversation_id = ''");
      }
      if (opts.sinceMs && opts.sinceMs > 0) {
        // 真实库使用空格分隔 UTC 时间（ASCII ' ' < 'T'），下推前扣减 14h 安全兜底时区偏移，末尾保留精确毫秒过滤
        const sqlSinceBound = new Date(Math.max(0, opts.sinceMs - 14 * 3_600_000))
          .toISOString()
          .replace('T', ' ')
          .replace('Z', '');
        clauses.push('last_modified_time >= ?');
        params.push(sqlSinceBound);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rawLimit = opts.limit ?? 200;
      const sqlLimit = opts.sinceMs ? rawLimit + 32 : rawLimit;

      const rows = db
        .prepare(
          `SELECT
            conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, status, source, project_id, agent_name,
            parent_conversation_id, nesting_depth, not_fully_idle, killed,
            last_user_input_time, last_user_input_step_index, group_id
           FROM conversation_summaries
           ${where}
           ORDER BY last_modified_time DESC
           LIMIT ?`,
        )
        .all(...params, sqlLimit) as Record<string, unknown>[];

      let mapped = rows.map(mapSummaryRow);
      if (opts.sinceMs && opts.sinceMs > 0) {
        mapped = mapped.filter((item) => item.lastModifiedMs >= opts.sinceMs!);
      }
      return mapped.slice(0, rawLimit);
    },
    opts.db,
  );
}

// 获取单条对话汇总元数据
export function getConversationSummary(
  dbPath: string,
  conversationId: string,
  existingDb?: DatabaseSync | null,
): ConversationSummary | null {
  if (!conversationId.trim()) return null;
  return withReadOnlyDb(
    dbPath,
    null,
    (db) => {
      const row = db
        .prepare(
          `SELECT
            conversation_id, title, preview, step_count, last_modified_time,
            workspace_uris, status, source, project_id, agent_name,
            parent_conversation_id, nesting_depth, not_fully_idle, killed,
            last_user_input_time, last_user_input_step_index, group_id
           FROM conversation_summaries
           WHERE conversation_id = ?`,
        )
        .get(conversationId) as Record<string, unknown> | undefined;
      return row ? mapSummaryRow(row) : null;
    },
    existingDb,
  );
}

// 清理用户输入中的 FTS5 保留操作符与特殊符号，避免 MATCH 语法错误
export function sanitizeFtsQuery(raw: string): string {
  const cleaned = raw
    .replace(/["'*():^+\-/\\[\]{}<=&|!~,;.?@#￥$%`]/g, ' ')
    .trim();
  if (!cleaned) return '';

  const tokens = cleaned
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^(AND|OR|NOT|NEAR)$/i.test(t));

  if (tokens.length === 0) return '';
  return tokens.map((token) => `"${token}"`).join(' ');
}

// 使用 conversations_fts 全文索引检索历史对话（JOIN 主表补全标题与项目）
export function searchConversationsFts(
  dbPath: string,
  query: string,
  opts: SearchFtsOptions = {},
): FtsHit[] {
  const ftsQuery = sanitizeFtsQuery(query);
  if (!ftsQuery) return [];
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));

  return withReadOnlyDb(dbPath, [], (db) => {
    const clauses = ['conversations_fts MATCH ?'];
    const params: Array<string | number> = [ftsQuery];

    if (opts.projectId) {
      clauses.push('s.project_id = ?');
      params.push(opts.projectId);
    }

    const sql = `
      SELECT
        f.conversation_id AS conversation_id,
        COALESCE(NULLIF(s.title, ''), f.title, '') AS title,
        COALESCE(s.project_id, '') AS project_id,
        COALESCE(f.project, '') AS project_name,
        COALESCE(s.last_modified_time, f.last_modified_time, '') AS last_modified_time,
        COALESCE(s.step_count, f.step_count, 0) AS step_count,
        snippet(conversations_fts, -1, '[', ']', '...', 16) AS snippet
      FROM conversations_fts f
      LEFT JOIN conversation_summaries s ON s.conversation_id = f.conversation_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY bm25(conversations_fts)
      LIMIT ?
    `;

    const rows = db.prepare(sql).all(...params, limit * 3) as Record<string, unknown>[];
    const dedup = new Map<string, FtsHit>();
    for (const row of rows) {
      const convId = String(row.conversation_id);
      if (dedup.has(convId)) continue;
      const lastModifiedTime = String(row.last_modified_time ?? '');
      dedup.set(convId, {
        conversationId: convId,
        title: String(row.title ?? ''),
        projectId: String(row.project_id ?? ''),
        projectName: String(row.project_name ?? ''),
        lastModifiedTime,
        lastModifiedMs: parseAntigravityTimestamp(lastModifiedTime),
        stepCount: Number(row.step_count ?? 0),
        snippet: String(row.snippet ?? ''),
      });
      if (dedup.size >= limit) break;
    }
    return [...dedup.values()];
  });
}
