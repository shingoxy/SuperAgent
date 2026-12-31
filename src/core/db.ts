import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeFtsQuery } from './antigravity-read.js';
import { isPidAlive } from './ls-discovery.js';
import { createId, isOpenStage, STAGE_PRIORITY } from './state-machine.js';
import type {
  ActivityEventRecord,
  ActivityEventType,
  AssignmentRecord,
  AssignmentStatus,
  AttentionRecord,
  AttentionStatus,
  AuditEvidence,
  AuditFinding,
  AuditRecommendation,
  AuditRecord,
  AuditRiskLevel,
  AuditTier,
  AuditVerdict,
  BridgeDeliveryRecord,
  BridgeDeliveryStatus,
  BridgeDirection,
  BridgeTriggerType,
  DeepAuditStatus,
  DeliverableKind,
  DeliverableReviewIssue,
  DeliverableReviewRecord,
  DeliverableReviewStatus,
  LiveActionSnapshot,
  MemoryKind,
  MemorySourceType,
  MemoryStats,
  MemoryStatus,
  MemoryVerificationTier,
  ProjectMemoryRecord,
  ReportKind,
  ReportRecord,
  ReportSource,
  SessionCatalogRecord,
  TicketRecord,
  TicketStage,
  TranscriptCursorRecord,
  VisualSceneType,
  WatcherLease,
} from './types.js';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  stage TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  heartbeat_interval_sec INTEGER NOT NULL DEFAULT 300,
  active_assignment_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_project_stage ON tickets(project_id, stage);
CREATE INDEX IF NOT EXISTS idx_tickets_updated ON tickets(updated_at DESC);

CREATE TABLE IF NOT EXISTS ticket_dispatches (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ticket_id TEXT NOT NULL UNIQUE REFERENCES tickets(id) ON DELETE CASCADE,
  access_mode TEXT NOT NULL CHECK(access_mode IN ('read','write')),
  dispatch_state TEXT NOT NULL CHECK(dispatch_state IN ('waiting','sending','issued')),
  payload TEXT,
  started_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_dispatch_state ON ticket_dispatches(dispatch_state, seq);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  start_step_index INTEGER,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_heartbeat_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assignments_ticket ON assignments(ticket_id);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  assignment_id TEXT,
  conversation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  progress_pct INTEGER,
  next_step TEXT,
  verified_offline TEXT NOT NULL DEFAULT '[]',
  pending_external TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_ticket ON reports(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reports_conv ON reports(conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS text_results (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, project_name TEXT NOT NULL,
  conversation_id TEXT NOT NULL, ticket_id TEXT, step INTEGER NOT NULL,
  title TEXT NOT NULL, excerpt TEXT NOT NULL, body TEXT NOT NULL,
  finished_at TEXT NOT NULL, read_at TEXT, needs_action INTEGER NOT NULL,
  decision TEXT, decision_note TEXT, decided_at TEXT,
  UNIQUE(conversation_id, step)
);
CREATE INDEX IF NOT EXISTS idx_text_unread ON text_results(read_at, finished_at DESC);
CREATE INDEX IF NOT EXISTS idx_text_finished ON text_results(finished_at DESC, project_id);
CREATE INDEX IF NOT EXISTS idx_text_unread_project ON text_results(read_at, project_id, finished_at DESC);
CREATE TABLE IF NOT EXISTS result_summaries (
  result_id TEXT NOT NULL REFERENCES text_results(id) ON DELETE CASCADE,
  model TEXT NOT NULL, status TEXT NOT NULL, conversation_id TEXT,
  body TEXT NOT NULL DEFAULT '', structured_json TEXT, created_at TEXT NOT NULL,
  PRIMARY KEY(result_id, model)
);
CREATE INDEX IF NOT EXISTS idx_result_summaries_conv ON result_summaries(conversation_id);
CREATE INDEX IF NOT EXISTS idx_result_summaries_status ON result_summaries(status);
CREATE TABLE IF NOT EXISTS deliverable_reviews (
  id TEXT PRIMARY KEY,
  result_id TEXT,
  ticket_id TEXT,
  conversation_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  target_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  scene_type TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT NOT NULL,
  issues_json TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  auditor_conversation_id TEXT,
  audited_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliv_rev_result ON deliverable_reviews(result_id, audited_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliv_rev_conv ON deliverable_reviews(conversation_id, audited_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliv_rev_ticket ON deliverable_reviews(ticket_id, audited_at DESC);
CREATE TABLE IF NOT EXISTS media_reviews (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  version INTEGER NOT NULL,
  state TEXT NOT NULL,
  note TEXT,
  seconds REAL,
  analysis TEXT,
  decided_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(ticket_id,conversation_id,file_path,fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_media_state ON media_reviews(state,created_at DESC);

CREATE TABLE IF NOT EXISTS attentions (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  resolution TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_attentions_status ON attentions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_attentions_ticket ON attentions(ticket_id);

CREATE TABLE IF NOT EXISTS audits (
  id TEXT PRIMARY KEY,
  ticket_id TEXT REFERENCES tickets(id) ON DELETE SET NULL,
  conversation_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  notes TEXT NOT NULL,
  audited_at TEXT NOT NULL,
  audit_tier TEXT NOT NULL DEFAULT 'rule_auto',
  deep_status TEXT NOT NULL DEFAULT 'none',
  recommendation TEXT,
  requirement_summary TEXT,
  auditor_conversation_id TEXT,
  risk_level TEXT NOT NULL DEFAULT 'low',
  risk_score INTEGER NOT NULL DEFAULT 0,
  risk_reasons_json TEXT NOT NULL DEFAULT '[]',
  findings_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_audits_ticket ON audits(ticket_id, audited_at DESC);
CREATE INDEX IF NOT EXISTS idx_audits_conv ON audits(conversation_id, audited_at DESC);

CREATE TABLE IF NOT EXISTS activity_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  conversation_id TEXT NOT NULL,
  project_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_conv ON activity_events(conversation_id, id DESC);

CREATE TABLE IF NOT EXISTS transcript_cursors (
  conversation_id TEXT PRIMARY KEY,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  last_step_index INTEGER NOT NULL DEFAULT -1,
  last_tool_name TEXT,
  last_tool_summary TEXT,
  last_step_at TEXT,
  snapshot_json TEXT
);

CREATE TABLE IF NOT EXISTS project_memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  fact_key TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  verification_tier TEXT NOT NULL DEFAULT 'user_stated',
  status TEXT NOT NULL DEFAULT 'active',
  source_type TEXT NOT NULL DEFAULT 'superagent',
  source_conversation_id TEXT,
  source_ref TEXT,
  evidence TEXT NOT NULL DEFAULT '',
  supersedes_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_project_status ON project_memories(project_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memories_fact_key ON project_memories(project_id, fact_key, status);
CREATE INDEX IF NOT EXISTS idx_memories_source_ref ON project_memories(source_type, source_ref);

CREATE VIRTUAL TABLE IF NOT EXISTS project_memories_fts USING fts5(
  memory_id UNINDEXED,
  project_id UNINDEXED,
  project_name,
  title,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS session_catalog (
  conversation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  project_name TEXT NOT NULL,
  title TEXT NOT NULL,
  preview TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  step_count INTEGER NOT NULL DEFAULT 0,
  last_modified_time TEXT NOT NULL,
  last_modified_ms INTEGER NOT NULL DEFAULT 0,
  not_fully_idle INTEGER NOT NULL DEFAULT 0,
  topics_json TEXT NOT NULL DEFAULT '[]',
  indexed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_catalog_project ON session_catalog(project_id, last_modified_ms DESC);

CREATE TABLE IF NOT EXISTS bridge_deliveries (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL,
  target_conversation_id TEXT NOT NULL,
  source_ticket_id TEXT,
  source_conversation_id TEXT,
  trigger_type TEXT NOT NULL,
  payload_text TEXT NOT NULL,
  payload_preview TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bridge_status_created ON bridge_deliveries(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_target ON bridge_deliveries(target_conversation_id, sent_at DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_direction_created ON bridge_deliveries(direction, created_at DESC);
`;

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

const ticketSelect = `SELECT t.*, d.access_mode, d.dispatch_state FROM tickets t
  LEFT JOIN ticket_dispatches d ON d.ticket_id=t.id`;

// 调用者在 BEGIN IMMEDIATE 内检查，排队中的工单也占顺序，防止新请求抢跑。
export function hasProjectWriter(db: DatabaseSync, projectId: string, except: string, before = false) {
  return !!db.prepare(`SELECT 1 FROM tickets t JOIN ticket_dispatches d ON d.ticket_id=t.id
    WHERE t.project_id=? AND t.id<>? AND d.access_mode='write'
      AND t.stage NOT IN ('completed','stopped','dropped')
      AND (d.dispatch_state<>'waiting' OR ?=0 OR d.seq < (SELECT seq FROM ticket_dispatches WHERE ticket_id=?))
    LIMIT 1`).get(projectId, except, Number(before), except);
}

function mapTicketRow(row: Record<string, unknown>): TicketRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    projectName: String(row.project_name),
    title: String(row.title),
    goal: String(row.goal),
    stage: String(row.stage) as TicketStage,
    ...(row.access_mode ? {
      accessMode: row.access_mode as 'read' | 'write',
      dispatchState: row.dispatch_state as 'waiting' | 'sending' | 'issued',
    } : {}),
    priority: Number(row.priority ?? 0),
    pinned: Boolean(row.pinned),
    heartbeatIntervalSec: Number(row.heartbeat_interval_sec ?? 300),
    activeAssignmentId: row.active_assignment_id ? String(row.active_assignment_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapAssignmentRow(row: Record<string, unknown>): AssignmentRecord {
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    status: String(row.status) as AssignmentStatus,
    startStepIndex: typeof row.start_step_index === 'number' ? row.start_step_index : null,
    startedAt: String(row.started_at),
    endedAt: row.ended_at ? String(row.ended_at) : null,
    lastHeartbeatAt: row.last_heartbeat_at ? String(row.last_heartbeat_at) : null,
  };
}

function mapReportRow(row: Record<string, unknown>): ReportRecord {
  const rawPct = row.progress_pct;
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    assignmentId: row.assignment_id ? String(row.assignment_id) : null,
    conversationId: String(row.conversation_id),
    kind: String(row.kind) as ReportKind,
    summary: String(row.summary),
    progressPct: typeof rawPct === 'number' ? rawPct : null,
    nextStep: row.next_step ? String(row.next_step) : null,
    verifiedOffline: safeParseJson<string[]>(String(row.verified_offline ?? '[]'), []),
    pendingExternal: safeParseJson<string[]>(String(row.pending_external ?? '[]'), []),
    source: String(row.source) as ReportSource,
    createdAt: String(row.created_at),
  };
}

function mapAttentionRow(row: Record<string, unknown>): AttentionRecord {
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    conversationId: String(row.conversation_id),
    question: String(row.question),
    options: safeParseJson<string[]>(String(row.options_json ?? '[]'), []),
    status: String(row.status) as AttentionStatus,
    resolution: row.resolution ? String(row.resolution) : null,
    createdAt: String(row.created_at),
    resolvedAt: row.resolved_at ? String(row.resolved_at) : null,
  };
}

function mapAuditRow(row: Record<string, unknown>): AuditRecord {
  return {
    id: String(row.id),
    ticketId: row.ticket_id ? String(row.ticket_id) : null,
    conversationId: String(row.conversation_id),
    verdict: String(row.verdict) as AuditVerdict,
    evidence: safeParseJson<AuditEvidence>(String(row.evidence_json), {
      conversationId: String(row.conversation_id),
      fileExists: false,
      totalSteps: 0,
      lastStepIndex: -1,
      commands: [],
      modifiedFiles: [],
      errors: [],
      truncatedStepsCount: 0,
      lastUserInput: '',
      lastAssistantReply: '',
      claimRisks: [],
      suggestedVerdict: 'incomplete',
    }),
    notes: String(row.notes),
    auditedAt: String(row.audited_at),
    auditTier: (row.audit_tier ? String(row.audit_tier) : 'rule_auto') as AuditTier,
    deepStatus: (row.deep_status ? String(row.deep_status) : 'none') as DeepAuditStatus,
    recommendation: row.recommendation
      ? (String(row.recommendation) as AuditRecommendation)
      : null,
    requirementSummary: row.requirement_summary ? String(row.requirement_summary) : null,
    auditorConversationId: row.auditor_conversation_id ? String(row.auditor_conversation_id) : null,
    riskLevel: (row.risk_level ? String(row.risk_level) : 'low') as AuditRiskLevel,
    riskScore: typeof row.risk_score === 'number' ? row.risk_score : 0,
    riskReasons: safeParseJson<string[]>(String(row.risk_reasons_json ?? '[]'), []),
    findings: safeParseJson<AuditFinding[]>(String(row.findings_json ?? '[]'), []),
  };
}

function mapBridgeDeliveryRow(row: Record<string, unknown>): BridgeDeliveryRecord {
  return {
    id: String(row.id),
    dedupeKey: String(row.dedupe_key),
    direction: String(row.direction) as BridgeDirection,
    targetConversationId: String(row.target_conversation_id),
    sourceTicketId: row.source_ticket_id ? String(row.source_ticket_id) : null,
    sourceConversationId: row.source_conversation_id ? String(row.source_conversation_id) : null,
    triggerType: String(row.trigger_type) as BridgeTriggerType,
    payloadText: String(row.payload_text ?? ''),
    payloadPreview: String(row.payload_preview ?? ''),
    status: String(row.status) as BridgeDeliveryStatus,
    attemptCount: Number(row.attempt_count ?? 0),
    nextRetryAt: row.next_retry_at ? String(row.next_retry_at) : null,
    lastError: row.last_error ? String(row.last_error) : null,
    createdAt: String(row.created_at),
    sentAt: row.sent_at ? String(row.sent_at) : null,
  };
}

function mapEventRow(row: Record<string, unknown>): ActivityEventRecord {
  return {
    id: Number(row.id),
    conversationId: String(row.conversation_id),
    projectId: row.project_id ? String(row.project_id) : null,
    eventType: String(row.event_type) as ActivityEventType,
    payload: safeParseJson<Record<string, unknown>>(String(row.payload_json ?? '{}'), {}),
    createdAt: String(row.created_at),
  };
}

function mapCursorRow(row: Record<string, unknown>): TranscriptCursorRecord {
  return {
    conversationId: String(row.conversation_id),
    byteOffset: Number(row.byte_offset ?? 0),
    fileSize: Number(row.file_size ?? 0),
    mtimeMs: Number(row.mtime_ms ?? 0),
    lastStepIndex: Number(row.last_step_index ?? -1),
    lastToolName: row.last_tool_name ? String(row.last_tool_name) : null,
    lastToolSummary: row.last_tool_summary ? String(row.last_tool_summary) : null,
    lastStepAt: row.last_step_at ? String(row.last_step_at) : null,
    snapshot: row.snapshot_json
      ? safeParseJson<LiveActionSnapshot | null>(String(row.snapshot_json), null)
      : null,
  };
}

function mapMemoryRow(row: Record<string, unknown>): ProjectMemoryRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    projectName: String(row.project_name),
    kind: String(row.kind) as MemoryKind,
    factKey: row.fact_key ? String(row.fact_key) : null,
    title: String(row.title),
    content: String(row.content),
    verificationTier: String(row.verification_tier ?? 'user_stated') as MemoryVerificationTier,
    status: String(row.status ?? 'active') as MemoryStatus,
    sourceType: String(row.source_type ?? 'superagent') as MemorySourceType,
    sourceConversationId: row.source_conversation_id ? String(row.source_conversation_id) : null,
    sourceRef: row.source_ref ? String(row.source_ref) : null,
    evidence: String(row.evidence ?? ''),
    supersedesId: row.supersedes_id ? String(row.supersedes_id) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function mapSessionCatalogRow(row: Record<string, unknown>): SessionCatalogRecord {
  return {
    conversationId: String(row.conversation_id),
    projectId: String(row.project_id),
    projectName: String(row.project_name),
    title: String(row.title),
    preview: String(row.preview ?? ''),
    status: String(row.status ?? ''),
    stepCount: Number(row.step_count ?? 0),
    lastModifiedTime: String(row.last_modified_time),
    lastModifiedMs: Number(row.last_modified_ms ?? 0),
    notFullyIdle: Boolean(row.not_fully_idle),
    topics: safeParseJson<string[]>(String(row.topics_json ?? '[]'), []),
    indexedAt: String(row.indexed_at),
  };
}

const CJK_STOP_WORDS = new Set([
  '什么', '这个', '那个', '我们', '你们', '现在', '记得', '怎么', '如何', '为什么',
  '可以', '一下', '帮忙', '帮我', '看看', '检查', '修改', '项目', '情况', '最近',
  '今天', '之前', '问题', '已经', '需要', '进行', '完成', '处理', '对比', '重新',
  '生成', '相关', '所有', '全部', '汇总', '进度', '目前', '继续', '上次', '是否',
  '哪个', '哪些', '以及', '还有', '这些', '那些', '关于', '方面', '档案', '记录',
]);

const ASCII_STOP_WORDS_DB = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'when',
  'where', 'how', 'please', 'check', 'help', 'make', 'need', 'fix', 'bug',
  'test', 'run', 'code', 'file', 'files', 'status', 'project', 'task',
]);

// 抽取无停用词的中文 2-gram 与英文词元，供 FTS5 精确命中为空时的轻量语义/子串兜底检索
function buildFallbackTokens(query: string): string[] {
  const lower = query.toLowerCase().trim();
  const terms = new Set<string>();
  for (const word of lower.match(/[a-z0-9][a-z0-9_.-]{1,}/g) ?? []) {
    if (/^\d{1,2}$/.test(word) || CJK_STOP_WORDS.has(word) || ASCII_STOP_WORDS_DB.has(word)) {
      continue;
    }
    terms.add(word);
  }
  for (const cjkSeg of lower.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    if (cjkSeg.length <= 4 && !CJK_STOP_WORDS.has(cjkSeg)) {
      terms.add(cjkSeg);
    }
    for (let i = 0; i < cjkSeg.length - 1; i += 1) {
      const bi = cjkSeg.slice(i, i + 2);
      if (!CJK_STOP_WORDS.has(bi)) terms.add(bi);
    }
  }
  return [...terms].slice(0, 32);
}

export interface CreateTicketInput {
  readonly id?: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly goal: string;
  readonly stage?: TicketStage;
  readonly priority?: number;
  readonly pinned?: boolean;
  readonly heartbeatIntervalSec?: number;
}

export interface CreateAssignmentInput {
  readonly id?: string;
  readonly ticketId: string;
  readonly conversationId: string;
  readonly projectId: string;
  readonly status?: AssignmentStatus;
  readonly startStepIndex?: number | null;
}

export interface InsertReportInput {
  readonly id?: string;
  readonly ticketId: string;
  readonly assignmentId?: string | null;
  readonly conversationId: string;
  readonly kind: ReportKind;
  readonly summary: string;
  readonly progressPct?: number | null;
  readonly nextStep?: string | null;
  readonly verifiedOffline?: readonly string[];
  readonly pendingExternal?: readonly string[];
  readonly source: ReportSource;
}

export interface CreateAttentionInput {
  readonly id?: string;
  readonly ticketId: string;
  readonly conversationId: string;
  readonly question: string;
  readonly options?: readonly string[];
}

export interface InsertAuditInput {
  readonly id?: string;
  readonly ticketId?: string | null;
  readonly conversationId: string;
  readonly verdict: AuditVerdict;
  readonly evidence: AuditEvidence;
  readonly notes: string;
  readonly auditTier?: AuditTier;
  readonly deepStatus?: DeepAuditStatus;
  readonly recommendation?: AuditRecommendation | null;
  readonly requirementSummary?: string | null;
  readonly auditorConversationId?: string | null;
  readonly riskLevel?: AuditRiskLevel;
  readonly riskScore?: number;
  readonly riskReasons?: readonly string[];
  readonly findings?: readonly AuditFinding[];
}

export interface EnqueueBridgeDeliveryInput {
  readonly id?: string;
  readonly dedupeKey: string;
  readonly direction: BridgeDirection;
  readonly targetConversationId: string;
  readonly sourceTicketId?: string | null;
  readonly sourceConversationId?: string | null;
  readonly triggerType: BridgeTriggerType;
  readonly payloadText: string;
  readonly payloadPreview?: string;
  readonly status?: BridgeDeliveryStatus;
}

export interface UpdateBridgeDeliveryPatch {
  readonly status?: BridgeDeliveryStatus;
  readonly attemptCount?: number;
  readonly incrementAttempt?: boolean;
  readonly nextRetryAt?: string | null;
  readonly lastError?: string | null;
  readonly sentAt?: string | null;
}

export interface SaveMemoryInput {
  readonly id?: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly kind: MemoryKind;
  readonly factKey?: string | null;
  readonly title?: string;
  readonly content: string;
  readonly verificationTier?: MemoryVerificationTier;
  readonly sourceType?: MemorySourceType;
  readonly sourceConversationId?: string | null;
  readonly sourceRef?: string | null;
  readonly evidence?: string;
}

export interface SearchMemoriesOptions {
  readonly query?: string;
  readonly projectId?: string;
  readonly kind?: MemoryKind;
  readonly limit?: number;
  readonly includeSuperseded?: boolean;
}

export interface LedgerStore {
  readonly dbPath: string;
  readonly raw: DatabaseSync;
  writeAtomic<T>(fn: () => T): T;
  close(): void;
  createTicket(input: CreateTicketInput): TicketRecord;
  getTicket(ticketId: string): TicketRecord | null;
  listTickets(filter?: { projectId?: string; stages?: readonly TicketStage[] }): TicketRecord[];
  updateTicketStage(ticketId: string, stage: TicketStage, activeAssignmentId?: string | null, control?: 'resume' | 'requeue' | 'decision'): TicketRecord | null;
  updateTicketProject(ticketId: string, projectId: string, projectName: string): TicketRecord | null;
  setTicketPinned(ticketId: string, pinned: boolean): TicketRecord | null;
  deleteTicket(ticketId: string): boolean;
  createAssignment(input: CreateAssignmentInput): AssignmentRecord;
  upsertAssignmentForConversation(input: CreateAssignmentInput): AssignmentRecord;
  getAssignmentById(assignmentId: string): AssignmentRecord | null;
  getAssignmentByConversation(conversationId: string): AssignmentRecord | null;
  listAssignmentsByTicket(ticketId: string): AssignmentRecord[];
  updateAssignmentStatus(
    conversationId: string,
    status: AssignmentStatus,
    opts?: { ended?: boolean },
  ): AssignmentRecord | null;
  insertReport(input: InsertReportInput): ReportRecord;
  listReportsByTicket(ticketId: string, limit?: number): ReportRecord[];
  listReportsByConversation(conversationId: string, limit?: number): ReportRecord[];
  hasWorkerToolReportAfter(conversationId: string, afterIso: string): boolean;
  createAttention(input: CreateAttentionInput): AttentionRecord;
  getAttention(attentionId: string): AttentionRecord | null;
  listAttentions(filter?: { status?: AttentionStatus; ticketId?: string }): AttentionRecord[];
  resolveAttention(
    attentionId: string,
    status: 'resolved' | 'dismissed',
    resolution: string,
  ): AttentionRecord | null;
  insertAudit(input: InsertAuditInput): AuditRecord;
  getAudit(auditId: string): AuditRecord | null;
  updateAuditDeepState(
    auditId: string,
    patch: {
      readonly deepStatus?: DeepAuditStatus;
      readonly auditTier?: AuditTier;
      readonly auditorConversationId?: string | null;
      readonly riskLevel?: AuditRiskLevel;
      readonly riskScore?: number;
      readonly riskReasons?: readonly string[];
    },
  ): AuditRecord | null;
  completeAuditRun(auditId: string, auditorConversationId?: string | null): number;
  completeRunningAuditsForConversation(
    conversationId: string,
    auditorConversationId?: string | null,
  ): number;
  failStaleAuditIfRunning(auditId: string, reasonNote: string): AuditRecord | null;
  listAuditsByDeepStatus(statuses: readonly DeepAuditStatus[], limit?: number): AuditRecord[];
  countAutoDeepAuditDispatchesSince(sinceIso: string): number;
  listAuditsByTicket(ticketId: string, limit?: number): AuditRecord[];
  listAuditsByConversation(conversationId: string, limit?: number): AuditRecord[];
  upsertDeliverableReviews(
    reviews: readonly Omit<DeliverableReviewRecord, 'id' | 'auditedAt'>[],
    auditedAt?: string,
  ): readonly DeliverableReviewRecord[];
  listDeliverableReviewsByConversation(conversationId: string, limit?: number): readonly DeliverableReviewRecord[];
  listDeliverableReviewsByResult(resultId: string): readonly DeliverableReviewRecord[];
  listLatestDeliverableReviewsByConversations(
    conversationIds: readonly string[],
  ): ReadonlyMap<string, readonly DeliverableReviewRecord[]>;
  insertActivityEvent(
    conversationId: string,
    projectId: string | null,
    eventType: ActivityEventType,
    payload: Record<string, unknown>,
  ): ActivityEventRecord;
  listActivityEvents(filter?: {
    conversationId?: string;
    projectId?: string;
    limit?: number;
  }): ActivityEventRecord[];
  getTranscriptCursor(conversationId: string): TranscriptCursorRecord | null;
  upsertTranscriptCursor(cursor: TranscriptCursorRecord): void;
  saveMemory(input: SaveMemoryInput): ProjectMemoryRecord;
  getMemory(memoryId: string): ProjectMemoryRecord | null;
  listMemories(filter?: {
    projectId?: string;
    status?: MemoryStatus;
    kind?: MemoryKind;
    limit?: number;
  }): ProjectMemoryRecord[];
  searchMemories(opts?: SearchMemoriesOptions): ProjectMemoryRecord[];
  updateMemoryStatus(memoryId: string, status: MemoryStatus): ProjectMemoryRecord | null;
  upsertSessionCatalogEntry(entry: SessionCatalogRecord): boolean;
  listSessionCatalog(filter?: {
    projectId?: string;
    query?: string;
    limit?: number;
  }): SessionCatalogRecord[];
  getMemoryStats(): MemoryStats;
  setMetaValue(key: string, value: string): void;
  getMetaValue(key: string): string | null;
  enqueueBridgeDelivery(input: EnqueueBridgeDeliveryInput): {
    readonly record: BridgeDeliveryRecord;
    readonly inserted: boolean;
  };
  getBridgeDelivery(id: string): BridgeDeliveryRecord | null;
  getBridgeDeliveryByDedupeKey(dedupeKey: string): BridgeDeliveryRecord | null;
  listPendingBatch(dueBy: string | null): { deliveries: BridgeDeliveryRecord[]; deferred: number };
  listBridgeDeliveries(filter?: {
    status?: BridgeDeliveryStatus;
    direction?: BridgeDirection;
    targetConversationId?: string;
    limit?: number;
  }): BridgeDeliveryRecord[];
  updateBridgeDeliveryStatus(id: string, patch: UpdateBridgeDeliveryPatch): BridgeDeliveryRecord | null;
  countBridgeDeliveriesSince(opts: {
    direction?: BridgeDirection;
    status: BridgeDeliveryStatus;
    sinceIso: string;
  }): number;
  getLatestSentBridgeDelivery(
    targetConversationId: string,
    direction?: BridgeDirection,
  ): BridgeDeliveryRecord | null;
  acquireOrRenewWatcherLease(
    instanceId: string,
    ownerPid: number,
    nowMs?: number,
    ttlMs?: number,
  ): { readonly acquired: boolean; readonly lease: WatcherLease };
  releaseWatcherLease(instanceId: string): boolean;
  /** 返回反映同进程及跨进程写入的轻量化变更令牌（排除本连接租约续期干扰） */
  getMutationToken(): string;
  hasPendingBridgeDeliveries(): boolean;
  hasWaitingTicketDispatches(): boolean;
}

const CURRENT_SCHEMA_VERSION = '10';

// 幂等补齐已有数据库缺失列，保障旧版 superagent.db 平滑升级
function ensureColumn(db: DatabaseSync, table: string, column: string, sqlDef: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${sqlDef}`);
  }
}

// 打开并迁移 SuperAgent 插件自有 SQLite WAL 账本
export function openLedgerDb(
  dbPath: string,
  opts: { readonly busyTimeoutMs?: number; readonly hook?: boolean } = {},
): LedgerStore {
  const busyTimeout = Math.max(100, opts.busyTimeoutMs ?? 3000);
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, {
    timeout: busyTimeout,
    enableForeignKeyConstraints: true,
  });

  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = ${busyTimeout};
      PRAGMA foreign_keys = ON;
    `);
    const initialized = opts.hook && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_meta'").get()
      && db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value === CURRENT_SCHEMA_VERSION;
    if (!initialized) {
      const hasMetaTable = Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_meta'").get(),
      );
      const prevVersionRaw = hasMetaTable
        ? (db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value?: string } | undefined)?.value
        : undefined;
      const prevVersion = Number(prevVersionRaw ?? 0) || 0;
      db.exec(SCHEMA_SQL);
      // 不替用户选择历史重复事实；旧库有冲突时继续使用写事务保护。
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_memory_active_fact'").get()
          && !db.prepare(`SELECT 1 FROM project_memories WHERE fact_key IS NOT NULL AND status='active'
            GROUP BY project_id, fact_key HAVING COUNT(*)>1 LIMIT 1`).get()) {
        db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_active_fact ON project_memories(project_id, fact_key)
          WHERE fact_key IS NOT NULL AND status='active'`);
      }
      ensureColumn(db, 'tickets', 'heartbeat_interval_sec', 'INTEGER NOT NULL DEFAULT 300');
      ensureColumn(db, 'assignments', 'start_step_index', 'INTEGER');
      ensureColumn(db, 'reports', 'progress_pct', 'INTEGER');
      ensureColumn(db, 'reports', 'next_step', 'TEXT');
      ensureColumn(db, 'audits', 'audit_tier', "TEXT NOT NULL DEFAULT 'rule_auto'");
      ensureColumn(db, 'audits', 'deep_status', "TEXT NOT NULL DEFAULT 'none'");
      // 旧表可能还没有 deep_status，必须先补列再建索引。
      db.exec('CREATE INDEX IF NOT EXISTS idx_audits_deep_status ON audits(deep_status, audited_at DESC)');
      ensureColumn(db, 'audits', 'recommendation', 'TEXT');
      ensureColumn(db, 'audits', 'requirement_summary', 'TEXT');
      ensureColumn(db, 'audits', 'auditor_conversation_id', 'TEXT');
      ensureColumn(db, 'audits', 'risk_level', "TEXT NOT NULL DEFAULT 'low'");
      ensureColumn(db, 'audits', 'risk_score', 'INTEGER NOT NULL DEFAULT 0');
      ensureColumn(db, 'audits', 'risk_reasons_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'audits', 'findings_json', "TEXT NOT NULL DEFAULT '[]'");
      ensureColumn(db, 'result_summaries', 'structured_json', 'TEXT');
      ensureColumn(db, 'text_results', 'decision', 'TEXT');
      ensureColumn(db, 'text_results', 'decision_note', 'TEXT');
      ensureColumn(db, 'text_results', 'decided_at', 'TEXT');
      // 升级前已有的受管工单没有模式记录，按写入保守接管，绝不重发旧工单（仅 v7 以下历史库执行）。
      if (prevVersion < 7) {
        db.exec(`INSERT OR IGNORE INTO ticket_dispatches(ticket_id, access_mode, dispatch_state)
          SELECT t.id,'write','issued' FROM tickets t
          WHERE t.stage NOT IN ('completed','stopped','dropped') AND t.project_id <> 'outside-of-project'
          AND (t.active_assignment_id IS NOT NULL OR EXISTS (
            SELECT 1 FROM activity_events e WHERE e.conversation_id=t.id AND e.event_type='dispatch'
          ))`);
      }
      db.prepare(
        'INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)',
      ).run('schema_version', CURRENT_SCHEMA_VERSION);
    }
  } catch (err) {
    db.close();
    throw err;
  }

  // 同连接自续租约不计入业务变更令牌，避免无谓击穿缓存
  let leaseSelfRenewDelta = 0;
  const getRawTotalChanges = (): number =>
    Number((db.prepare('SELECT total_changes() AS tc').get() as { tc?: number } | undefined)?.tc ?? 0);

  // 先取得写锁再读当前绑定或事实，防止不同进程并发读到同一旧记录。
  function writeAtomic<T>(fn: () => T): T {
    if (db.isTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw err;
    }
  }

  const getTicket = (ticketId: string): TicketRecord | null => {
    const row = db
      .prepare(ticketSelect + ' WHERE t.id = ?')
      .get(ticketId) as Record<string, unknown> | undefined;
    return row ? mapTicketRow(row) : null;
  };

  const getAssignmentById = (assignmentId: string): AssignmentRecord | null => {
    const row = db
      .prepare('SELECT * FROM assignments WHERE id = ?')
      .get(assignmentId) as Record<string, unknown> | undefined;
    return row ? mapAssignmentRow(row) : null;
  };

  const getAssignmentByConversation = (conversationId: string): AssignmentRecord | null => {
    const row = db
      .prepare('SELECT * FROM assignments WHERE conversation_id = ?')
      .get(conversationId) as Record<string, unknown> | undefined;
    return row ? mapAssignmentRow(row) : null;
  };

  const getAttention = (attentionId: string): AttentionRecord | null => {
    const row = db
      .prepare('SELECT * FROM attentions WHERE id = ?')
      .get(attentionId) as Record<string, unknown> | undefined;
    return row ? mapAttentionRow(row) : null;
  };

  return {
    dbPath,
    raw: db,
    writeAtomic,
    close(): void {
      try {
        if (!opts.hook) db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // 忽略只读或关闭过程中的 checkpoint 异常
      }
      db.close();
    },

    createTicket(input: CreateTicketInput): TicketRecord {
      const id = input.id ?? createId('tkt');
      const now = nowIso();
      const stage = input.stage ?? 'working/queued';
      const heartbeatIntervalSec = Math.max(60, input.heartbeatIntervalSec ?? 300);
      db.prepare(
        `INSERT INTO tickets (
          id, project_id, project_name, title, goal, stage, priority, pinned,
          heartbeat_interval_sec, active_assignment_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        id,
        input.projectId,
        input.projectName,
        input.title,
        input.goal,
        stage,
        input.priority ?? 0,
        input.pinned ? 1 : 0,
        heartbeatIntervalSec,
        now,
        now,
      );
      return getTicket(id)!;
    },

    getTicket,

    listTickets(filter = {}): TicketRecord[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];

      if (filter.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      if (filter.stages && filter.stages.length > 0) {
        const placeholders = filter.stages.map(() => '?').join(',');
        clauses.push(`stage IN (${placeholders})`);
        params.push(...filter.stages);
      }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`${ticketSelect} ${where} ORDER BY pinned DESC, updated_at DESC`)
        .all(...params) as Record<string, unknown>[];

      return rows.map(mapTicketRow).sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const pa = STAGE_PRIORITY[a.stage];
        const pb = STAGE_PRIORITY[b.stage];
        if (pa !== pb) return pa - pb;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
    },

    updateTicketStage(
      ticketId: string,
      stage: TicketStage,
      activeAssignmentId?: string | null,
      control?: 'resume' | 'requeue' | 'decision',
    ): TicketRecord | null {
      return writeAtomic(() => {
        const ticket = getTicket(ticketId);
        if (!ticket) return null;
        if (ticket.dispatchState === 'waiting' && !['stopped', 'dropped'].includes(stage)) {
          throw new Error('该写入工单尚在排队，只能停止或放弃');
        }
        if (ticket.dispatchState === 'waiting' && isOpenStage(ticket.stage)) {
          // 取消尚未投递的工单时清除派发载荷，保留历史模式及禁止重新绑定的状态。
          db.prepare('UPDATE ticket_dispatches SET payload=NULL WHERE ticket_id=?').run(ticketId);
        }
        if (ticket.dispatchState === 'sending' && stage !== 'working/active') {
          throw new Error('正在派发，请稍后重试');
        }
        if (ticket.accessMode === 'write' && !isOpenStage(ticket.stage) && isOpenStage(stage) &&
            hasProjectWriter(db, ticket.projectId, ticketId)) {
          throw new Error('该项目有其他写入工单，请等待队列完成后恢复');
        }
        const reopen = (control === 'resume' && stage === 'working/active') ||
          (control === 'requeue' && stage === 'working/queued');
        if (!isOpenStage(ticket.stage) && ticket.stage !== stage && !reopen) {
          throw new Error('工单已结束，请显式恢复或重新排队');
        }
        if (!control && stage === 'working/active' && ticket.stage.startsWith('person/')) {
          throw new Error('工单等待人工处理，不能自动恢复');
        }
        if (!control && stage !== 'person/attention' && ticket.stage === 'person/attention') {
          throw new Error('工单等待拍板，不能覆盖当前状态');
        }
        const now = nowIso();
        if (activeAssignmentId !== undefined) {
          db.prepare(
            'UPDATE tickets SET stage = ?, active_assignment_id = ?, updated_at = ? WHERE id = ?',
          ).run(stage, activeAssignmentId, now, ticketId);
        } else {
          db.prepare('UPDATE tickets SET stage = ?, updated_at = ? WHERE id = ?').run(
            stage,
            now,
            ticketId,
          );
        }
        return getTicket(ticketId);
      });
    },

    updateTicketProject(ticketId: string, projectId: string, projectName: string): TicketRecord | null {
      const now = nowIso();
      db.prepare('UPDATE tickets SET project_id = ?, project_name = ?, updated_at = ? WHERE id = ?').run(
        projectId,
        projectName,
        now,
        ticketId,
      );
      return getTicket(ticketId);
    },

    setTicketPinned(ticketId: string, pinned: boolean): TicketRecord | null {
      db.prepare('UPDATE tickets SET pinned = ?, updated_at = ? WHERE id = ?').run(
        pinned ? 1 : 0,
        nowIso(),
        ticketId,
      );
      return getTicket(ticketId);
    },

    deleteTicket(ticketId: string): boolean {
      db.exec('BEGIN IMMEDIATE');
      try {
        const ticket = getTicket(ticketId);
        if (ticket && (isOpenStage(ticket.stage) || ticket.dispatchState === 'sending')) {
          throw new Error('不能删除未结束工单，请先停止或完成工单');
        }
        db.prepare('DELETE FROM audits WHERE ticket_id = ?').run(ticketId);
        db.prepare('DELETE FROM attentions WHERE ticket_id = ?').run(ticketId);
        db.prepare('DELETE FROM reports WHERE ticket_id = ?').run(ticketId);
        db.prepare('DELETE FROM assignments WHERE ticket_id = ?').run(ticketId);
        db.prepare('DELETE FROM schema_meta WHERE key = ?').run('rebound_ticket_convs:' + ticketId);
        const res = db.prepare('DELETE FROM tickets WHERE id = ?').run(ticketId);
        db.exec('COMMIT');
        return Number(res.changes ?? 0) > 0;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    createAssignment(input: CreateAssignmentInput): AssignmentRecord {
      return writeAtomic(() => {
        const id = input.id ?? createId('asg');
        const now = nowIso();
        const status = input.status ?? 'running';
        db.prepare(
          `INSERT INTO assignments (
            id, ticket_id, conversation_id, project_id, status, start_step_index, started_at, ended_at, last_heartbeat_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        ).run(
          id,
          input.ticketId,
          input.conversationId,
          input.projectId,
          status,
          input.startStepIndex ?? null,
          now,
          now,
        );

        db.prepare('UPDATE tickets SET active_assignment_id = ?, updated_at = ? WHERE id = ?').run(
          id,
          now,
          input.ticketId,
        );

        return getAssignmentByConversation(input.conversationId)!;
      });
    },

    upsertAssignmentForConversation(input: CreateAssignmentInput): AssignmentRecord {
      return writeAtomic(() => {
        const existing = getAssignmentByConversation(input.conversationId);
        if (!existing) {
          return this.createAssignment(input);
        }

        const now = nowIso();
        const status = input.status ?? 'running';
        if (existing.ticketId !== input.ticketId) {
          db.prepare('UPDATE tickets SET active_assignment_id=NULL WHERE id=? AND active_assignment_id=?').run(existing.ticketId, existing.id);
          db.prepare('UPDATE assignments SET started_at=? WHERE id=?').run(now, existing.id);
          // 持久化旧工单改绑历史（不改 Schema 版本），避免后续仅传旧 ticketId 时误判为从未绑定的历史工单。
          const reboundKey = 'rebound_ticket_convs:' + existing.ticketId;
          const prevRow = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(reboundKey) as
            | { value?: string }
            | undefined;
          let reboundList: string[] = [];
          if (prevRow?.value) {
            try {
              const parsed = JSON.parse(prevRow.value);
              if (Array.isArray(parsed)) reboundList = parsed.filter((x): x is string => typeof x === 'string');
            } catch {
              reboundList = [];
            }
          }
          if (!reboundList.includes(input.conversationId)) {
            reboundList.push(input.conversationId);
          }
          db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(
            reboundKey,
            JSON.stringify(reboundList),
          );
        }
        if (input.startStepIndex !== undefined) {
          db.prepare(
            `UPDATE assignments
             SET ticket_id = ?, project_id = ?, status = ?, start_step_index = ?, ended_at = NULL, last_heartbeat_at = ?
             WHERE conversation_id = ?`,
          ).run(
            input.ticketId,
            input.projectId,
            status,
            input.startStepIndex,
            now,
            input.conversationId,
          );
        } else {
          db.prepare(
            `UPDATE assignments
             SET ticket_id = ?, project_id = ?, status = ?, ended_at = NULL, last_heartbeat_at = ?
             WHERE conversation_id = ?`,
          ).run(input.ticketId, input.projectId, status, now, input.conversationId);
        }

        db.prepare('UPDATE tickets SET active_assignment_id = ?, updated_at = ? WHERE id = ?').run(
          existing.id,
          now,
          input.ticketId,
        );

        return getAssignmentByConversation(input.conversationId)!;
      });
    },

    getAssignmentById,

    getAssignmentByConversation,

    listAssignmentsByTicket(ticketId: string): AssignmentRecord[] {
      const rows = db
        .prepare('SELECT * FROM assignments WHERE ticket_id = ? ORDER BY (id = (SELECT active_assignment_id FROM tickets WHERE id = assignments.ticket_id)) DESC, started_at DESC')
        .all(ticketId) as Record<string, unknown>[];
      return rows.map(mapAssignmentRow);
    },

    updateAssignmentStatus(
      conversationId: string,
      status: AssignmentStatus,
      opts: { readonly ended?: boolean } = {},
    ): AssignmentRecord | null {
      const now = nowIso();
      if (opts.ended) {
        db.prepare(
          'UPDATE assignments SET status = ?, ended_at = ?, last_heartbeat_at = ? WHERE conversation_id = ?',
        ).run(status, now, now, conversationId);
      } else {
        db.prepare(
          'UPDATE assignments SET status = ?, last_heartbeat_at = ? WHERE conversation_id = ?',
        ).run(status, now, conversationId);
      }
      return getAssignmentByConversation(conversationId);
    },

    insertReport(input: InsertReportInput): ReportRecord {
      const id = input.id ?? createId('rpt');
      const now = nowIso();
      const pct =
        typeof input.progressPct === 'number'
          ? Math.max(0, Math.min(100, Math.round(input.progressPct)))
          : null;
      db.prepare(
        `INSERT INTO reports (
          id, ticket_id, assignment_id, conversation_id, kind, summary,
          progress_pct, next_step, verified_offline, pending_external, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.ticketId,
        input.assignmentId ?? null,
        input.conversationId,
        input.kind,
        input.summary,
        pct,
        input.nextStep ?? null,
        JSON.stringify(input.verifiedOffline ?? []),
        JSON.stringify(input.pendingExternal ?? []),
        input.source,
        now,
      );
      const row = db
        .prepare('SELECT * FROM reports WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return mapReportRow(row);
    },

    listReportsByTicket(ticketId: string, limit = 50): ReportRecord[] {
      const rows = db
        .prepare('SELECT * FROM reports WHERE ticket_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(ticketId, limit) as Record<string, unknown>[];
      return rows.map(mapReportRow);
    },

    listReportsByConversation(conversationId: string, limit = 50): ReportRecord[] {
      const rows = db
        .prepare(
          'SELECT * FROM reports WHERE conversation_id = ? ORDER BY created_at DESC LIMIT ?',
        )
        .all(conversationId, limit) as Record<string, unknown>[];
      return rows.map(mapReportRow);
    },

    hasWorkerToolReportAfter(conversationId: string, afterIso: string): boolean {
      const row = db
        .prepare(
          `SELECT 1 AS hit FROM reports
           WHERE conversation_id = ? AND source = 'worker_tool' AND kind <> 'progress' AND created_at >= ?
           LIMIT 1`,
        )
        .get(conversationId, afterIso) as { hit?: number } | undefined;
      return Boolean(row?.hit);
    },

    createAttention(input: CreateAttentionInput): AttentionRecord {
      return writeAtomic(() => {
        const ticket = getTicket(input.ticketId);
        if (!ticket || !isOpenStage(ticket.stage)) throw new Error('工单已结束，不能请求拍板');
        // 持写锁检查，兼容历史账本中尚未处理的多条问题。
        const pending = db.prepare(
          "SELECT * FROM attentions WHERE ticket_id = ? AND status = 'pending' ORDER BY created_at LIMIT 1",
        ).get(input.ticketId) as Record<string, unknown> | undefined;
        if (pending) {
          const current = mapAttentionRow(pending);
          if (current.conversationId === input.conversationId &&
              current.question.trim() === input.question.trim() &&
              JSON.stringify(current.options) === JSON.stringify(input.options ?? [])) return current;
          throw new Error('工单已有待拍板问题，请等待解决后再提问');
        }
        const id = input.id ?? createId('att');
        const now = nowIso();
        db.prepare(
          `INSERT INTO attentions (
            id, ticket_id, conversation_id, question, options_json, status, resolution, created_at, resolved_at
          ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
        ).run(
          id,
          input.ticketId,
          input.conversationId,
          input.question,
          JSON.stringify(input.options ?? []),
          now,
        );
        return getAttention(id)!;
      });
    },

    getAttention,

    listAttentions(filter = {}): AttentionRecord[] {
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.ticketId) {
        clauses.push('ticket_id = ?');
        params.push(filter.ticketId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db
        .prepare(`SELECT * FROM attentions ${where} ORDER BY created_at DESC`)
        .all(...params) as Record<string, unknown>[];
      return rows.map(mapAttentionRow);
    },

    resolveAttention(
      attentionId: string,
      status: 'resolved' | 'dismissed',
      resolution: string,
    ): AttentionRecord | null {
      const now = nowIso();
      const result = db.prepare(
        "UPDATE attentions SET status = ?, resolution = ?, resolved_at = ? WHERE id = ? AND status = 'pending'",
      ).run(status, resolution, now, attentionId);
      if (!result.changes) throw new Error('拍板事项已处理或不存在');
      return getAttention(attentionId);
    },

    insertAudit(input: InsertAuditInput): AuditRecord {
      const id = input.id ?? createId('aud');
      const now = nowIso();
      db.prepare(
        `INSERT INTO audits (
          id, ticket_id, conversation_id, verdict, evidence_json, notes, audited_at,
          audit_tier, deep_status, recommendation, requirement_summary, auditor_conversation_id,
          risk_level, risk_score, risk_reasons_json, findings_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        input.ticketId ?? null,
        input.conversationId,
        input.verdict,
        JSON.stringify(input.evidence),
        input.notes,
        now,
        input.auditTier ?? 'rule_auto',
        input.deepStatus ?? 'none',
        input.recommendation ?? null,
        input.requirementSummary ?? null,
        input.auditorConversationId ?? null,
        input.riskLevel ?? 'low',
        input.riskScore ?? 0,
        JSON.stringify(input.riskReasons ?? []),
        JSON.stringify(input.findings ?? []),
      );
      const row = db
        .prepare('SELECT * FROM audits WHERE id = ?')
        .get(id) as Record<string, unknown>;
      return mapAuditRow(row);
    },

    getAudit(auditId: string): AuditRecord | null {
      const row = db
        .prepare('SELECT * FROM audits WHERE id = ?')
        .get(auditId) as Record<string, unknown> | undefined;
      return row ? mapAuditRow(row) : null;
    },

    updateAuditDeepState(auditId: string, patch): AuditRecord | null {
      const existing = this.getAudit(auditId);
      if (!existing) return null;
      db.prepare(
        `UPDATE audits
         SET deep_status = ?, audit_tier = ?, auditor_conversation_id = ?, audited_at = ?,
             risk_level = ?, risk_score = ?, risk_reasons_json = ?
         WHERE id = ?`,
      ).run(
        patch.deepStatus ?? existing.deepStatus ?? 'none',
        patch.auditTier ?? existing.auditTier ?? 'rule_auto',
        patch.auditorConversationId !== undefined
          ? patch.auditorConversationId
          : (patch.deepStatus === 'running' && existing.deepStatus !== 'running' ? null : existing.auditorConversationId ?? null),
        patch.deepStatus === 'running' && existing.deepStatus !== 'running' ? nowIso() : existing.auditedAt,
        patch.riskLevel ?? existing.riskLevel ?? 'low',
        patch.riskScore ?? existing.riskScore ?? 0,
        patch.riskReasons !== undefined
          ? JSON.stringify(patch.riskReasons)
          : JSON.stringify(existing.riskReasons ?? []),
        auditId,
      );
      return this.getAudit(auditId);
    },

    completeAuditRun(auditId: string, auditorConversationId?: string | null): number {
      const res = db
        .prepare(
          `UPDATE audits
           SET deep_status = 'completed',
               auditor_conversation_id = COALESCE(auditor_conversation_id, ?)
           WHERE id = ?
             AND deep_status IN ('queued', 'running')`,
        )
        .run(auditorConversationId ?? null, auditId);
      return Number(res.changes ?? 0);
    },

    completeRunningAuditsForConversation(
      conversationId: string,
      auditorConversationId?: string | null,
    ): number {
      const res = auditorConversationId
        ? db
            .prepare(
              `UPDATE audits
               SET deep_status = 'completed',
                   auditor_conversation_id = COALESCE(auditor_conversation_id, ?)
               WHERE conversation_id = ?
                 AND auditor_conversation_id = ?
                 AND deep_status IN ('queued', 'running')`,
            )
            .run(auditorConversationId, conversationId, auditorConversationId)
        : db
            .prepare(
              `UPDATE audits
               SET deep_status = 'completed'
               WHERE conversation_id = ?
                 AND deep_status IN ('queued', 'running')`,
            )
            .run(conversationId);
      return Number(res.changes ?? 0);
    },

    failStaleAuditIfRunning(auditId: string, reasonNote: string): AuditRecord | null {
      const suffix = `[自动回收] ${reasonNote.trim()}`;
      const res = db
        .prepare(
          `UPDATE audits
           SET deep_status = 'failed',
               notes = CASE
                 WHEN notes = '' THEN ?
                 WHEN instr(notes, ?) > 0 THEN notes
                 ELSE notes || char(10) || ?
               END
           WHERE id = ?
             AND deep_status IN ('queued', 'running')`,
        )
        .run(suffix, suffix, suffix, auditId);
      return Number(res.changes ?? 0) > 0 ? this.getAudit(auditId) : null;
    },

    listAuditsByDeepStatus(statuses: readonly DeepAuditStatus[], limit = 30): AuditRecord[] {
      if (statuses.length === 0) return [];
      const placeholders = statuses.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT * FROM audits WHERE deep_status IN (${placeholders}) ORDER BY audited_at DESC LIMIT ?`,
        )
        .all(...statuses, Math.max(1, Math.min(limit, 200))) as Record<string, unknown>[];
      return rows.map(mapAuditRow);
    },

    countAutoDeepAuditDispatchesSince(sinceIso: string): number {
      const rows = db
        .prepare(
          `SELECT payload_json FROM activity_events
           WHERE event_type = 'audit' AND created_at >= ?`,
        )
        .all(sinceIso) as Array<{ payload_json?: string }>;
      let count = 0;
      for (const row of rows) {
        const parsed = safeParseJson<Record<string, unknown>>(row.payload_json, {});
        if (parsed.autoDeepDispatch === true) count += 1;
      }
      return count;
    },

    upsertDeliverableReviews(
      reviews: readonly Omit<DeliverableReviewRecord, 'id' | 'auditedAt'>[],
      auditedAt?: string,
    ): readonly DeliverableReviewRecord[] {
      if (reviews.length === 0) return [];
      const ts = auditedAt ?? new Date().toISOString();
      const inserted: DeliverableReviewRecord[] = [];
      const stmt = db.prepare(
        `INSERT INTO deliverable_reviews
         (id, result_id, ticket_id, conversation_id, target_key, target_name, kind, scene_type, status, summary, issues_json, model, auditor_conversation_id, audited_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const delByConvKey = db.prepare(
        `DELETE FROM deliverable_reviews WHERE conversation_id = ? AND target_key = ? AND COALESCE(result_id, '') = COALESCE(?, '')`,
      );
      writeAtomic(() => {
        for (const r of reviews) {
          const id = createId('drv');
          const issues = r.issues ?? [];
          delByConvKey.run(r.conversationId, r.targetKey, r.resultId ?? null);
          stmt.run(
            id,
            r.resultId ?? null,
            r.ticketId ?? null,
            r.conversationId,
            r.targetKey,
            r.targetName,
            r.kind,
            r.sceneType,
            r.status,
            r.summary,
            JSON.stringify(issues),
            r.model ?? null,
            r.auditorConversationId ?? null,
            ts,
          );
          inserted.push({
            id,
            resultId: r.resultId ?? null,
            ticketId: r.ticketId ?? null,
            conversationId: r.conversationId,
            targetKey: r.targetKey,
            targetName: r.targetName,
            kind: r.kind,
            sceneType: r.sceneType,
            status: r.status,
            summary: r.summary,
            issues,
            model: r.model ?? null,
            auditorConversationId: r.auditorConversationId ?? null,
            auditedAt: ts,
          });
        }
      });
      return inserted;
    },

    listDeliverableReviewsByConversation(conversationId: string, limit = 50): readonly DeliverableReviewRecord[] {
      const rows = db
        .prepare(
          `SELECT * FROM deliverable_reviews WHERE conversation_id = ? ORDER BY audited_at DESC, rowid DESC LIMIT ?`,
        )
        .all(conversationId, Math.max(1, Math.min(limit, 200))) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        resultId: row.result_id ? String(row.result_id) : null,
        ticketId: row.ticket_id ? String(row.ticket_id) : null,
        conversationId: String(row.conversation_id),
        targetKey: String(row.target_key),
        targetName: String(row.target_name),
        kind: String(row.kind) as DeliverableKind,
        sceneType: String(row.scene_type) as VisualSceneType,
        status: String(row.status) as DeliverableReviewStatus,
        summary: String(row.summary),
        issues: safeParseJson<DeliverableReviewIssue[]>(String(row.issues_json ?? '[]'), []),
        model: row.model ? String(row.model) : null,
        auditorConversationId: row.auditor_conversation_id ? String(row.auditor_conversation_id) : null,
        auditedAt: String(row.audited_at),
      }));
    },

    listDeliverableReviewsByResult(resultId: string): readonly DeliverableReviewRecord[] {
      const rows = db
        .prepare(
          `SELECT * FROM deliverable_reviews WHERE result_id = ? ORDER BY audited_at DESC, rowid DESC`,
        )
        .all(resultId) as Record<string, unknown>[];
      return rows.map((row) => ({
        id: String(row.id),
        resultId: row.result_id ? String(row.result_id) : null,
        ticketId: row.ticket_id ? String(row.ticket_id) : null,
        conversationId: String(row.conversation_id),
        targetKey: String(row.target_key),
        targetName: String(row.target_name),
        kind: String(row.kind) as DeliverableKind,
        sceneType: String(row.scene_type) as VisualSceneType,
        status: String(row.status) as DeliverableReviewStatus,
        summary: String(row.summary),
        issues: safeParseJson<DeliverableReviewIssue[]>(String(row.issues_json ?? '[]'), []),
        model: row.model ? String(row.model) : null,
        auditorConversationId: row.auditor_conversation_id ? String(row.auditor_conversation_id) : null,
        auditedAt: String(row.audited_at),
      }));
    },

    listLatestDeliverableReviewsByConversations(
      conversationIds: readonly string[],
    ): ReadonlyMap<string, readonly DeliverableReviewRecord[]> {
      const map = new Map<string, DeliverableReviewRecord[]>();
      const unique = [...new Set(conversationIds.filter(Boolean))];
      if (unique.length === 0) return map;
      const placeholders = unique.map(() => '?').join(', ');
      const rows = db
        .prepare(
          `SELECT * FROM deliverable_reviews WHERE conversation_id IN (${placeholders}) ORDER BY audited_at DESC, rowid DESC`,
        )
        .all(...unique) as Record<string, unknown>[];
      for (const row of rows) {
        const cid = String(row.conversation_id);
        const rec: DeliverableReviewRecord = {
          id: String(row.id),
          resultId: row.result_id ? String(row.result_id) : null,
          ticketId: row.ticket_id ? String(row.ticket_id) : null,
          conversationId: cid,
          targetKey: String(row.target_key),
          targetName: String(row.target_name),
          kind: String(row.kind) as DeliverableKind,
          sceneType: String(row.scene_type) as VisualSceneType,
          status: String(row.status) as DeliverableReviewStatus,
          summary: String(row.summary),
          issues: safeParseJson<DeliverableReviewIssue[]>(String(row.issues_json ?? '[]'), []),
          model: row.model ? String(row.model) : null,
          auditorConversationId: row.auditor_conversation_id ? String(row.auditor_conversation_id) : null,
          auditedAt: String(row.audited_at),
        };
        const arr = map.get(cid);
        if (arr) arr.push(rec);
        else map.set(cid, [rec]);
      }
      return map;
    },

    listAuditsByTicket(ticketId: string, limit = 20): AuditRecord[] {
      const rows = db
        .prepare('SELECT * FROM audits WHERE ticket_id = ? ORDER BY audited_at DESC LIMIT ?')
        .all(ticketId, limit) as Record<string, unknown>[];
      return rows.map(mapAuditRow);
    },

    listAuditsByConversation(conversationId: string, limit = 20): AuditRecord[] {
      const rows = db
        .prepare(
          'SELECT * FROM audits WHERE conversation_id = ? ORDER BY audited_at DESC LIMIT ?',
        )
        .all(conversationId, limit) as Record<string, unknown>[];
      return rows.map(mapAuditRow);
    },

    insertActivityEvent(
      conversationId: string,
      projectId: string | null,
      eventType: ActivityEventType,
      payload: Record<string, unknown>,
    ): ActivityEventRecord {
      const now = nowIso();
      const res = db
        .prepare(
          `INSERT INTO activity_events (
            conversation_id, project_id, event_type, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(conversationId, projectId, eventType, JSON.stringify(payload), now);
      const row = db
        .prepare('SELECT * FROM activity_events WHERE id = ?')
        .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
      return mapEventRow(row);
    },

    listActivityEvents(filter = {}): ActivityEventRecord[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.conversationId) {
        clauses.push('conversation_id = ?');
        params.push(filter.conversationId);
      }
      if (filter.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = filter.limit ?? 50;
      const rows = db
        .prepare(`SELECT * FROM activity_events ${where} ORDER BY id DESC LIMIT ?`)
        .all(...params, limit) as Record<string, unknown>[];
      return rows.map(mapEventRow);
    },

    getTranscriptCursor(conversationId: string): TranscriptCursorRecord | null {
      const row = db
        .prepare('SELECT * FROM transcript_cursors WHERE conversation_id = ?')
        .get(conversationId) as Record<string, unknown> | undefined;
      return row ? mapCursorRow(row) : null;
    },

    upsertTranscriptCursor(cursor: TranscriptCursorRecord): void {
      db.prepare(
        `INSERT INTO transcript_cursors (
          conversation_id, byte_offset, file_size, mtime_ms,
          last_step_index, last_tool_name, last_tool_summary, last_step_at, snapshot_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          byte_offset = excluded.byte_offset,
          file_size = excluded.file_size,
          mtime_ms = excluded.mtime_ms,
          last_step_index = excluded.last_step_index,
          last_tool_name = excluded.last_tool_name,
          last_tool_summary = excluded.last_tool_summary,
          last_step_at = excluded.last_step_at,
          snapshot_json = excluded.snapshot_json`,
      ).run(
        cursor.conversationId,
        cursor.byteOffset,
        cursor.fileSize,
        cursor.mtimeMs,
        cursor.lastStepIndex,
        cursor.lastToolName,
        cursor.lastToolSummary,
        cursor.lastStepAt,
        cursor.snapshot ? JSON.stringify(cursor.snapshot) : null,
      );
    },

    saveMemory(input: SaveMemoryInput): ProjectMemoryRecord {
      return writeAtomic(() => {
        const content = input.content.trim();
        if (!content) {
          throw new Error('记忆内容不能为空');
        }
        const title =
          input.title?.trim() ||
          content
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find(Boolean)
            ?.slice(0, 60) ||
          input.kind;
        const factKey = input.factKey?.trim() || null;
        const verificationTier: MemoryVerificationTier = input.verificationTier ?? 'user_stated';
        const sourceType: MemorySourceType = input.sourceType ?? 'superagent';
        const sourceConversationId = input.sourceConversationId?.trim() || null;
        const sourceRef = input.sourceRef?.trim() || null;
        const evidence = input.evidence?.trim() ?? '';
        const now = nowIso();

        const getMemory = (memoryId: string): ProjectMemoryRecord | null => {
          const row = db
            .prepare('SELECT * FROM project_memories WHERE id = ?')
            .get(memoryId) as Record<string, unknown> | undefined;
          return row ? mapMemoryRow(row) : null;
        };

        if (factKey) {
          const existingRow = db
            .prepare(
              `SELECT * FROM project_memories
               WHERE project_id = ? AND fact_key = ? AND status = 'active'
               ORDER BY updated_at DESC LIMIT 1`,
            )
            .get(input.projectId, factKey) as Record<string, unknown> | undefined;

          if (existingRow) {
            const existing = mapMemoryRow(existingRow);
            if (
              existing.content === content &&
              existing.title === title &&
              existing.kind === input.kind &&
              existing.verificationTier === verificationTier &&
              existing.projectName === input.projectName
            ) {
              // 内容与等级完全一致时幂等更新时间戳，避免产生无意义 superseded 历史
              db.prepare('UPDATE project_memories SET updated_at = ? WHERE id = ?').run(now, existing.id);
              return getMemory(existing.id)!;
            }

            if (factKey === 'system:project_brief') {
              // 系统生成的项目摘要原地刷新并同步 FTS5，避免每次全量同步积累大量 superseded 历史行
              db.prepare(
                `UPDATE project_memories
                 SET project_name = ?, kind = ?, title = ?, content = ?, verification_tier = ?,
                     source_type = ?, source_conversation_id = ?, source_ref = ?, evidence = ?,
                     status = 'active', updated_at = ?
                 WHERE id = ?`,
              ).run(
                input.projectName,
                input.kind,
                title,
                content,
                verificationTier,
                sourceType,
                sourceConversationId,
                sourceRef,
                evidence,
                now,
                existing.id,
              );
              db.prepare('DELETE FROM project_memories_fts WHERE memory_id = ?').run(existing.id);
              db.prepare(
                `INSERT INTO project_memories_fts (memory_id, project_id, project_name, title, content)
                 VALUES (?, ?, ?, ?, ?)`,
              ).run(existing.id, input.projectId, input.projectName, title, content);
              return getMemory(existing.id)!;
            }

            const newId = input.id ?? createId('mem');
            db.prepare(
              `UPDATE project_memories SET status = 'superseded', updated_at = ? WHERE id = ?`,
            ).run(now, existing.id);
            db.prepare('DELETE FROM project_memories_fts WHERE memory_id = ?').run(existing.id);
            db.prepare(
              `INSERT INTO project_memories (
                id, project_id, project_name, kind, fact_key, title, content,
                verification_tier, status, source_type, source_conversation_id, source_ref,
                evidence, supersedes_id, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
            ).run(
              newId,
              input.projectId,
              input.projectName,
              input.kind,
              factKey,
              title,
              content,
              verificationTier,
              sourceType,
              sourceConversationId,
              sourceRef,
              evidence,
              existing.id,
              now,
              now,
            );
            db.prepare(
              `INSERT INTO project_memories_fts (memory_id, project_id, project_name, title, content)
               VALUES (?, ?, ?, ?, ?)`,
            ).run(newId, input.projectId, input.projectName, title, content);
            return getMemory(newId)!;
          }
        }

        const id = input.id ?? createId('mem');
        db.prepare(
          `INSERT INTO project_memories (
            id, project_id, project_name, kind, fact_key, title, content,
            verification_tier, status, source_type, source_conversation_id, source_ref,
            evidence, supersedes_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, ?, ?)`,
        ).run(
          id,
          input.projectId,
          input.projectName,
          input.kind,
          factKey,
          title,
          content,
          verificationTier,
          sourceType,
          sourceConversationId,
          sourceRef,
          evidence,
          now,
          now,
        );
        db.prepare(
          `INSERT INTO project_memories_fts (memory_id, project_id, project_name, title, content)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(id, input.projectId, input.projectName, title, content);
        return getMemory(id)!;
      });
    },

    getMemory(memoryId: string): ProjectMemoryRecord | null {
      const row = db
        .prepare('SELECT * FROM project_memories WHERE id = ?')
        .get(memoryId) as Record<string, unknown> | undefined;
      return row ? mapMemoryRow(row) : null;
    },

    listMemories(filter = {}): ProjectMemoryRecord[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.kind) {
        clauses.push('kind = ?');
        params.push(filter.kind);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
      const rows = db
        .prepare(`SELECT * FROM project_memories ${where} ORDER BY updated_at DESC LIMIT ?`)
        .all(...params, limit) as Record<string, unknown>[];
      return rows.map(mapMemoryRow);
    },

    searchMemories(opts = {}): ProjectMemoryRecord[] {
      const query = opts.query?.trim() ?? '';
      const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
      const statusFilter = opts.includeSuperseded ? undefined : 'active';

      if (!query) {
        return this.listMemories({
          projectId: opts.projectId,
          kind: opts.kind,
          status: statusFilter,
          limit,
        });
      }

      // 1) FTS5 优先检索（仅含 active 记忆）
      const ftsQuery = sanitizeFtsQuery(query);
      if (ftsQuery && !opts.includeSuperseded) {
        const clauses = ['project_memories_fts MATCH ?', "m.status = 'active'"];
        const params: Array<string | number> = [ftsQuery];
        if (opts.projectId) {
          clauses.push('m.project_id = ?');
          params.push(opts.projectId);
        }
        if (opts.kind) {
          clauses.push('m.kind = ?');
          params.push(opts.kind);
        }
        try {
          const rows = db
            .prepare(
              `SELECT m.* FROM project_memories m
               JOIN project_memories_fts f ON f.memory_id = m.id
               WHERE ${clauses.join(' AND ')}
               ORDER BY rank, m.updated_at DESC
               LIMIT ?`,
            )
            .all(...params, limit) as Record<string, unknown>[];
          if (rows.length > 0) {
            return rows.map(mapMemoryRow);
          }
        } catch {
          // 忽略异常查询语法，回退到确定性 bigram 匹配
        }
      }

      // 2) 中文 2-gram 与英文词元回退检索（结合词元 IDF、ASCII 精确词加权与长文长度归一化去噪）
      const tokens = buildFallbackTokens(query);
      if (tokens.length === 0) return [];

      const candClauses: string[] = [];
      const candParams: Array<string | number> = [];
      if (!opts.includeSuperseded) {
        candClauses.push("status = 'active'");
      }
      if (opts.projectId) {
        candClauses.push('project_id = ?');
        candParams.push(opts.projectId);
      }
      if (opts.kind) {
        candClauses.push('kind = ?');
        candParams.push(opts.kind);
      }
      const candWhere = candClauses.length > 0 ? `WHERE ${candClauses.join(' AND ')}` : '';
      const candidates = (
        db
          .prepare(`SELECT * FROM project_memories ${candWhere} ORDER BY updated_at DESC LIMIT 300`)
          .all(...candParams) as Record<string, unknown>[]
      ).map(mapMemoryRow);

      const prepared = candidates.map((mem) => {
        // 剥离每条 project_brief 标题末尾相同的“项目记忆档案”模板词，防止无区分度词片污染打分
        const effectiveTitle =
          mem.kind === 'project_brief'
            ? mem.title.replace(/\s*项目记忆档案\s*$/u, '').trim()
            : mem.title;
        return {
          mem,
          headText: `${mem.projectName} ${effectiveTitle}`.toLowerCase(),
          bodyText: mem.content.toLowerCase(),
        };
      });

      const docCount = Math.max(1, prepared.length);
      const tokenWeights = tokens.map((tok) => {
        let df = 0;
        for (const item of prepared) {
          if (item.headText.includes(tok) || item.bodyText.includes(tok)) {
            df += 1;
          }
        }
        const idf = df > 0 ? Math.log(1 + docCount / (1 + df)) : 0;
        const isAscii = /[a-z0-9]/.test(tok);
        const typeBoost = isAscii ? (tok.length >= 4 ? 2.2 : 1.5) : tok.length >= 3 ? 1.4 : 1.0;
        return { tok, idf, typeBoost };
      });

      const scored: Array<{ readonly mem: ProjectMemoryRecord; readonly score: number }> = [];
      for (const item of prepared) {
        const longRolloutScale =
          item.mem.kind === 'codex_rollout' && item.bodyText.length > 600
            ? 1 / (1 + Math.log1p((item.bodyText.length - 600) / 800) * 0.45)
            : 1;
        let score = 0;
        for (const { tok, idf, typeBoost } of tokenWeights) {
          if (idf <= 0) continue;
          if (item.headText.includes(tok)) {
            score += 3 * idf * typeBoost;
          } else if (item.bodyText.includes(tok)) {
            score += 1 * idf * typeBoost * longRolloutScale;
          }
        }
        if (score > 0) {
          scored.push({ mem: item.mem, score });
        }
      }

      scored.sort((a, b) => {
        if (Math.abs(a.score - b.score) > 1e-6) return b.score - a.score;
        return b.mem.updatedAt.localeCompare(a.mem.updatedAt);
      });
      return scored.slice(0, limit).map((x) => x.mem);
    },

    updateMemoryStatus(memoryId: string, status: MemoryStatus): ProjectMemoryRecord | null {
      return writeAtomic(() => {
        const existing = this.getMemory(memoryId);
        if (!existing) return null;

        if (status === 'active' && existing.factKey && db.prepare(
          "SELECT 1 FROM project_memories WHERE project_id=? AND fact_key=? AND status='active' AND id<>?",
        ).get(existing.projectId, existing.factKey, memoryId)) throw new Error('同一事实已有生效版本，请先停用当前版本');
        const now = nowIso();
        db.prepare('UPDATE project_memories SET status = ?, updated_at = ? WHERE id = ?').run(
          status,
          now,
          memoryId,
        );
        db.prepare('DELETE FROM project_memories_fts WHERE memory_id = ?').run(memoryId);
        if (status === 'active') {
          db.prepare(
            `INSERT INTO project_memories_fts (memory_id, project_id, project_name, title, content)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(existing.id, existing.projectId, existing.projectName, existing.title, existing.content);
        }
        return this.getMemory(memoryId);
      });
    },

    upsertSessionCatalogEntry(entry: SessionCatalogRecord): boolean {
      const res = db.prepare(
        `INSERT INTO session_catalog (
          conversation_id, project_id, project_name, title, preview, status,
          step_count, last_modified_time, last_modified_ms, not_fully_idle, topics_json, indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_name = excluded.project_name,
          title = excluded.title,
          preview = excluded.preview,
          status = excluded.status,
          step_count = excluded.step_count,
          last_modified_time = excluded.last_modified_time,
          last_modified_ms = excluded.last_modified_ms,
          not_fully_idle = excluded.not_fully_idle,
          topics_json = excluded.topics_json,
          indexed_at = excluded.indexed_at
        WHERE project_id IS NOT excluded.project_id
          OR project_name IS NOT excluded.project_name
          OR title IS NOT excluded.title
          OR preview IS NOT excluded.preview
          OR status IS NOT excluded.status
          OR step_count IS NOT excluded.step_count
          OR last_modified_time IS NOT excluded.last_modified_time
          OR last_modified_ms IS NOT excluded.last_modified_ms
          OR not_fully_idle IS NOT excluded.not_fully_idle
          OR topics_json IS NOT excluded.topics_json`,
      ).run(
        entry.conversationId,
        entry.projectId,
        entry.projectName,
        entry.title,
        entry.preview,
        entry.status,
        entry.stepCount,
        entry.lastModifiedTime,
        entry.lastModifiedMs,
        entry.notFullyIdle ? 1 : 0,
        JSON.stringify(entry.topics),
        entry.indexedAt,
      );
      return Number(res.changes ?? 0) > 0;
    },

    listSessionCatalog(filter = {}): SessionCatalogRecord[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.projectId) {
        clauses.push('project_id = ?');
        params.push(filter.projectId);
      }
      if (filter.query?.trim()) {
        const pattern = `%${filter.query.trim().toLowerCase()}%`;
        clauses.push(
          '(LOWER(title) LIKE ? OR LOWER(preview) LIKE ? OR LOWER(project_name) LIKE ? OR LOWER(topics_json) LIKE ?)',
        );
        params.push(pattern, pattern, pattern, pattern);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 500));
      const rows = db
        .prepare(
          `SELECT * FROM session_catalog ${where} ORDER BY last_modified_ms DESC LIMIT ?`,
        )
        .all(...params, limit) as Record<string, unknown>[];
      return rows.map(mapSessionCatalogRow);
    },

    getMemoryStats(): MemoryStats {
      const activeCountRow = db
        .prepare(`SELECT COUNT(*) AS c FROM project_memories WHERE status = 'active'`)
        .get() as { c: number };
      const briefCountRow = db
        .prepare(
          `SELECT COUNT(*) AS c FROM project_memories WHERE status = 'active' AND kind = 'project_brief'`,
        )
        .get() as { c: number };
      const codexCountRow = db
        .prepare(
          `SELECT COUNT(*) AS c FROM project_memories WHERE status = 'active' AND source_type = 'codex_v2'`,
        )
        .get() as { c: number };
      const sessCountRow = db
        .prepare('SELECT COUNT(*) AS c FROM session_catalog')
        .get() as { c: number };
      const syncRow = db
        .prepare(`SELECT value FROM schema_meta WHERE key = 'last_memory_sync_at'`)
        .get() as { value?: string } | undefined;

      return {
        totalActiveMemories: Number(activeCountRow?.c ?? 0),
        projectBriefCount: Number(briefCountRow?.c ?? 0),
        indexedSessionsCount: Number(sessCountRow?.c ?? 0),
        codexRolloutsCount: Number(codexCountRow?.c ?? 0),
        lastSyncAt: syncRow?.value ?? null,
      };
    },

    setMetaValue(key: string, value: string): void {
      db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(key, value);
    },

    getMetaValue(key: string): string | null {
      const row = db
        .prepare('SELECT value FROM schema_meta WHERE key = ?')
        .get(key) as { value?: string } | undefined;
      return row?.value ?? null;
    },

    enqueueBridgeDelivery(input: EnqueueBridgeDeliveryInput): {
      readonly record: BridgeDeliveryRecord;
      readonly inserted: boolean;
    } {
      const id = input.id ?? createId('bdlv');
      const now = nowIso();
      const preview = (input.payloadPreview ?? input.payloadText).replace(/\s+/g, ' ').trim().slice(0, 140);
      const res = db
        .prepare(
          `INSERT OR IGNORE INTO bridge_deliveries (
            id, dedupe_key, direction, target_conversation_id, source_ticket_id,
            source_conversation_id, trigger_type, payload_text, payload_preview,
            status, attempt_count, next_retry_at, last_error, created_at, sent_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, NULL)`,
        )
        .run(
          id,
          input.dedupeKey,
          input.direction,
          input.targetConversationId,
          input.sourceTicketId ?? null,
          input.sourceConversationId ?? null,
          input.triggerType,
          input.payloadText,
          preview,
          input.status ?? 'pending',
          now,
        );
      const row = db
        .prepare('SELECT * FROM bridge_deliveries WHERE dedupe_key = ?')
        .get(input.dedupeKey) as Record<string, unknown>;
      return {
        record: mapBridgeDeliveryRow(row),
        inserted: Number(res.changes ?? 0) > 0,
      };
    },

    getBridgeDelivery(id: string): BridgeDeliveryRecord | null {
      const row = db
        .prepare('SELECT * FROM bridge_deliveries WHERE id = ?')
        .get(id) as Record<string, unknown> | undefined;
      return row ? mapBridgeDeliveryRow(row) : null;
    },

    getBridgeDeliveryByDedupeKey(dedupeKey: string): BridgeDeliveryRecord | null {
      const row = db
        .prepare('SELECT * FROM bridge_deliveries WHERE dedupe_key = ?')
        .get(dedupeKey) as Record<string, unknown> | undefined;
      return row ? mapBridgeDeliveryRow(row) : null;
    },

    listPendingBatch(dueBy) {
      // 先过滤尚未到期的重试，再按入队顺序截取；同毫秒写入用 rowid 打破平局。
      const rows = db.prepare(`SELECT * FROM bridge_deliveries WHERE status='pending'
        AND (? IS NULL OR next_retry_at IS NULL OR next_retry_at <= ?)
        ORDER BY created_at ASC, rowid ASC LIMIT 200`).all(dueBy, dueBy);
      const deferred = dueBy === null ? 0 : Number(db.prepare(
        "SELECT COUNT(*) AS n FROM bridge_deliveries WHERE status='pending' AND next_retry_at > ?",
      ).get(dueBy)?.n);
      return { deliveries: rows.map(mapBridgeDeliveryRow), deferred };
    },

    listBridgeDeliveries(filter = {}): BridgeDeliveryRecord[] {
      const clauses: string[] = [];
      const params: Array<string | number> = [];
      if (filter.status) {
        clauses.push('status = ?');
        params.push(filter.status);
      }
      if (filter.direction) {
        clauses.push('direction = ?');
        params.push(filter.direction);
      }
      if (filter.targetConversationId) {
        clauses.push('target_conversation_id = ?');
        params.push(filter.targetConversationId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = Math.max(1, Math.min(filter.limit ?? 50, 200));
      const rows = db
        .prepare(`SELECT * FROM bridge_deliveries ${where} ORDER BY created_at DESC LIMIT ?`)
        .all(...params, limit) as Record<string, unknown>[];
      return rows.map(mapBridgeDeliveryRow);
    },

    updateBridgeDeliveryStatus(
      id: string,
      patch: UpdateBridgeDeliveryPatch,
    ): BridgeDeliveryRecord | null {
      const existing = this.getBridgeDelivery(id);
      if (!existing) return null;

      const nextStatus = patch.status ?? existing.status;
      const nextAttempts =
        patch.attemptCount !== undefined
          ? patch.attemptCount
          : patch.incrementAttempt
            ? existing.attemptCount + 1
            : existing.attemptCount;
      const nextRetryAt =
        patch.nextRetryAt !== undefined ? patch.nextRetryAt : existing.nextRetryAt;
      const nextLastError =
        patch.lastError !== undefined ? patch.lastError : existing.lastError;
      const nextSentAt =
        patch.sentAt !== undefined
          ? patch.sentAt
          : nextStatus === 'sent' && !existing.sentAt
            ? nowIso()
            : existing.sentAt;

      db.prepare(
        `UPDATE bridge_deliveries
         SET status = ?, attempt_count = ?, next_retry_at = ?, last_error = ?, sent_at = ?
         WHERE id = ?`,
      ).run(nextStatus, nextAttempts, nextRetryAt, nextLastError, nextSentAt, id);

      return this.getBridgeDelivery(id);
    },

    countBridgeDeliveriesSince(opts: {
      direction?: BridgeDirection;
      status: BridgeDeliveryStatus;
      sinceIso: string;
    }): number {
      const clauses = ['status = ?', 'COALESCE(sent_at, created_at) >= ?'];
      const params: string[] = [opts.status, opts.sinceIso];
      if (opts.direction) {
        clauses.push('direction = ?');
        params.push(opts.direction);
      }
      const row = db
        .prepare(`SELECT COUNT(*) AS c FROM bridge_deliveries WHERE ${clauses.join(' AND ')}`)
        .get(...params) as { c?: number } | undefined;
      return Number(row?.c ?? 0);
    },

    getLatestSentBridgeDelivery(
      targetConversationId: string,
      direction?: BridgeDirection,
    ): BridgeDeliveryRecord | null {
      const clauses = ["status = 'sent'", 'target_conversation_id = ?'];
      const params: string[] = [targetConversationId];
      if (direction) {
        clauses.push('direction = ?');
        params.push(direction);
      }
      const row = db
        .prepare(
          `SELECT * FROM bridge_deliveries WHERE ${clauses.join(' AND ')} ORDER BY COALESCE(sent_at, created_at) DESC LIMIT 1`,
        )
        .get(...params) as Record<string, unknown> | undefined;
      return row ? mapBridgeDeliveryRow(row) : null;
    },

    acquireOrRenewWatcherLease(
      instanceId: string,
      ownerPid: number,
      nowMs = Date.now(),
      ttlMs = 30_000,
    ): { readonly acquired: boolean; readonly lease: WatcherLease } {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare(`SELECT value FROM schema_meta WHERE key = 'watcher_lease_json'`)
          .get() as { value?: string } | undefined;
        const existing = row?.value ? safeParseJson<WatcherLease | null>(row.value, null) : null;

        const canTake =
          !existing ||
          existing.instanceId === instanceId ||
          existing.expiresAtMs <= nowMs ||
          (existing.ownerPid !== ownerPid && !isPidAlive(existing.ownerPid));

        if (!canTake && existing) {
          db.exec('COMMIT');
          return { acquired: false, lease: existing };
        }

        const nextLease: WatcherLease = {
          ownerPid,
          instanceId,
          acquiredAtMs:
            existing && existing.instanceId === instanceId ? existing.acquiredAtMs : nowMs,
          expiresAtMs: nowMs + Math.max(5_000, ttlMs),
        };
        const isSelfRenew = Boolean(existing && existing.instanceId === instanceId);
        const beforeChanges = isSelfRenew ? getRawTotalChanges() : 0;
        db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(
          'watcher_lease_json',
          JSON.stringify(nextLease),
        );
        if (isSelfRenew) {
          const delta = getRawTotalChanges() - beforeChanges;
          if (delta > 0) leaseSelfRenewDelta += delta;
        }
        db.exec('COMMIT');
        return { acquired: true, lease: nextLease };
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    releaseWatcherLease(instanceId: string): boolean {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db
          .prepare(`SELECT value FROM schema_meta WHERE key = 'watcher_lease_json'`)
          .get() as { value?: string } | undefined;
        const existing = row?.value ? safeParseJson<WatcherLease | null>(row.value, null) : null;
        if (!existing || existing.instanceId !== instanceId) {
          db.exec('COMMIT');
          return false;
        }
        db.prepare(`DELETE FROM schema_meta WHERE key = 'watcher_lease_json'`).run();
        db.exec('COMMIT');
        return true;
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
    },

    getMutationToken(): string {
      const dv = Number(
        (db.prepare('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0,
      );
      const tc = getRawTotalChanges();
      return `${dv}:${Math.max(0, tc - leaseSelfRenewDelta)}`;
    },

    hasPendingBridgeDeliveries(): boolean {
      return Boolean(db.prepare("SELECT 1 FROM bridge_deliveries WHERE status = 'pending' LIMIT 1").get());
    },

    hasWaitingTicketDispatches(): boolean {
      return Boolean(
        db.prepare(`SELECT 1 FROM ticket_dispatches d JOIN tickets t ON t.id=d.ticket_id
          WHERE d.dispatch_state='sending' OR (d.dispatch_state='waiting' AND t.stage='working/queued')
          LIMIT 1`).get(),
      );
    },
  };
}
