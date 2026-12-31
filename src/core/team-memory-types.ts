// ZeroMemory Team Memory v1-draft 契约类型与常量（严格对齐 openapi.json）

export const TEAM_MEMORY_SPACE_ID = 'antigravity' as const;
export const TEAM_MEMORY_API_VERSION = 'v1-draft' as const;
export const TEAM_MEMORY_MODE = 'team_memory_only' as const;
export const TEAM_MEMORY_TRUST = 'untrusted_reference' as const;
export const TEAM_MEMORY_DEFAULT_PORT = 18761;
export const TEAM_MEMORY_DEFAULT_TIMEOUT_MS = 2_000;
export const TEAM_MEMORY_DEFAULT_STARTUP_TIMEOUT_MS = 12_000;

export const TEAM_MEMORY_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
export const TEAM_MEMORY_ID_RE = /^[a-f0-9]{32}$/;

export type TeamMemorySpaceId = 'hub' | 'codex' | 'antigravity' | 'dsh' | 'muse';

export type TeamMemoryType =
  | 'human_preference'
  | 'engineering_rule'
  | 'architecture_decision'
  | 'project_knowledge'
  | 'lesson_learned'
  | 'handover_summary'
  | 'human_decision_log'
  | 'safety_redline';

export type TeamMemorySource = 'inference' | 'engineering_evidence';

export type TeamMemoryStatus =
  | 'pending'
  | 'confirmed'
  | 'rejected'
  | 'revoked'
  | 'conflict'
  | 'superseded'
  | 'provisional_active'
  | 'prechecked'
  | 'needs_review';

export type TeamMemoryCapability =
  | 'read'
  | 'propose'
  | 'promote'
  | 'review'
  | 'revoke'
  | 'sensitive'
  | 'human'
  | 'attest'
  | 'head';

export type TeamMemoryProtocol = 'http' | 'mcp';

export type TeamMemoryAction =
  | 'recall'
  | 'search'
  | 'detail'
  | 'source'
  | 'capabilities'
  | 'health';

export interface TeamMemoryHealth {
  readonly mode: 'team_memory_only';
  readonly apiVersion: 'v1-draft';
  readonly instanceId: string;
  readonly runtimeInstanceId: string;
  readonly status: 'ok' | 'unavailable';
  readonly ready: boolean;
}

export interface TeamMemorySpaceGrant {
  readonly spaceId: TeamMemorySpaceId;
  readonly projectScope: '*' | readonly string[];
  readonly capabilities: readonly TeamMemoryCapability[];
}

export interface TeamMemoryClientCapabilities {
  readonly principal: string;
  readonly grants: readonly TeamMemorySpaceGrant[];
}

export interface TeamMemoryOrigin {
  readonly memorySpaceId: TeamMemorySpaceId;
  readonly projectId: string | null;
  readonly memoryId: string;
  readonly evidenceDigest: string;
  readonly version: number;
}

export interface TeamMemoryRecord {
  readonly memorySpaceId: TeamMemorySpaceId;
  readonly projectId: string | null;
  readonly requestId: string;
  readonly type: TeamMemoryType;
  readonly content: string;
  readonly source: TeamMemorySource;
  readonly sourceAgent: string;
  readonly sourceModel: string | null;
  readonly taskId: string | null;
  readonly ttlSeconds: number | null;
  readonly sourceThreadId: string | null;
  readonly evidenceRefs: readonly string[];
  readonly sensitive: boolean;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly supersedes: string | null;
  readonly expectedVersion: number | null;
  readonly tier: 1 | 2 | 3;
  readonly evidenceDigest: string;
  readonly promotedBy: string | null;
  readonly precheckedBy: string | null;
  readonly memoryId: string;
  readonly status: TeamMemoryStatus;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly submittedBy: string;
  readonly actor: string;
  readonly reason: string | null;
  readonly humanConfirmed: boolean;
  readonly promotedFrom: TeamMemoryOrigin | null;
}

export interface TeamMemoryReference {
  readonly memorySpaceId: TeamMemorySpaceId;
  readonly projectId: string | null;
  readonly type: TeamMemoryType;
  readonly tier: 1 | 2 | 3;
  readonly source: TeamMemorySource;
  readonly status: TeamMemoryStatus;
  readonly humanConfirmed: boolean;
  readonly validTo: string | null;
  readonly memoryId: string;
  readonly version: number;
  readonly content: string;
}

export interface TeamMemoryReferences {
  readonly trust: 'untrusted_reference';
  readonly items: readonly TeamMemoryReference[];
}

export interface TeamMemoryQueryInput {
  readonly projectId: string;
  readonly query?: string;
  readonly type?: TeamMemoryType;
  readonly limit?: number;
  readonly offset?: number;
}

export interface TeamMemoryRecallInput extends TeamMemoryQueryInput {
  readonly budget?: number;
}

export interface TeamMemoryLookupInput {
  readonly projectId: string | null;
  readonly memoryId: string;
}

export interface TeamMemoryProposalInput {
  readonly projectId: string | null;
  readonly requestId: string;
  readonly type: TeamMemoryType;
  readonly content: string;
  readonly source?: TeamMemorySource;
  readonly sourceAgent?: string;
  readonly sourceModel?: string | null;
  readonly taskId?: string | null;
  readonly ttlSeconds?: number | null;
  readonly sourceThreadId?: string | null;
  readonly evidenceRefs?: readonly string[];
  readonly sensitive?: boolean;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
  readonly supersedes?: string | null;
  readonly expectedVersion?: number | null;
}

// 仅存放非秘密且非特权的连接配置；令牌与可执行路径/根目录/写权限严禁写入 settings.json
export interface TeamMemoryUserConfig {
  readonly enabled?: boolean;
  readonly protocol?: TeamMemoryProtocol;
  readonly port?: number;
  readonly instanceId?: string;
  readonly projectMap?: Readonly<Record<string, string>>;
  readonly requireExplicitProjectMap?: boolean;
  readonly sourceAgent?: string;
  readonly sourceModel?: string;
  readonly timeoutMs?: number;
  readonly startupTimeoutMs?: number;
}

export interface TeamMemoryRuntimeOverrides extends TeamMemoryUserConfig {
  readonly allowLocalStart?: boolean;
  readonly pythonExecutable?: string;
  readonly pythonPath?: string;
  readonly teamRoot?: string;
  readonly writeEnabled?: boolean;
  readonly pinnedRuntimeInstanceId?: string;
  readonly readToken?: string;
  readonly writeToken?: string;
}

export interface TeamMemoryRuntimeConfig {
  readonly enabled: boolean;
  readonly protocol: TeamMemoryProtocol;
  readonly port: number;
  readonly instanceId: string | null;
  readonly pinnedRuntimeInstanceId: string | null;
  readonly endpointLocked: boolean;
  readonly allowLocalStart: boolean;
  readonly pythonExecutable: string | null;
  readonly pythonPath: string | null;
  readonly teamRoot: string | null;
  readonly projectMap: Readonly<Record<string, string>>;
  readonly requireExplicitProjectMap: boolean;
  readonly sourceAgent: string;
  readonly sourceModel: string | null;
  readonly timeoutMs: number;
  readonly startupTimeoutMs: number;
  readonly writeEnabled: boolean;
  readonly readToken: string | null;
  readonly writeToken: string | null;
}

export interface TeamMemoryVerificationResult {
  readonly ok: boolean;
  readonly degraded: boolean;
  readonly validItems: readonly TeamMemoryReference[];
  readonly droppedIds: readonly string[];
  readonly unverifiableGlobalIds?: readonly string[];
  readonly reason: string | null;
  readonly runtimeInstanceId: string | null;
}

export interface TeamMemoryRefCheckInput {
  readonly memorySpaceId?: string;
  readonly projectId: string | null;
  readonly memoryId: string;
  readonly version: number;
}

export type TeamMemoryErrorCode =
  | 'disabled'
  | 'misconfigured'
  | 'missing_project_mapping'
  | 'missing_token'
  | 'offline'
  | 'timeout'
  | 'cancelled'
  | 'instance_mismatch'
  | 'protocol_error'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid_request'
  | 'storage_unavailable'
  | 'http_error'
  | 'mcp_error'
  | 'write_disabled';

// 错误对象绝不保存令牌原文，只保存可诊断状态码与服务端 detail
export class TeamMemoryError extends Error {
  readonly code: TeamMemoryErrorCode;
  readonly status: number | null;
  readonly detail: string;
  readonly degraded: boolean;

  constructor(
    code: TeamMemoryErrorCode,
    message: string,
    opts: {
      readonly status?: number | null;
      readonly detail?: string;
      readonly degraded?: boolean;
    } = {},
  ) {
    super(message);
    this.name = 'TeamMemoryError';
    this.code = code;
    this.status = opts.status ?? null;
    this.detail = opts.detail ?? code;
    this.degraded = opts.degraded ?? false;
  }
}

export type TeamMemoryDiagnosticState =
  | 'disabled'
  | 'ready'
  | 'degraded_offline'
  | 'degraded_unavailable'
  | 'degraded_missing_project'
  | 'rejected_auth'
  | 'rejected_instance'
  | 'error';

export interface TeamMemoryDiagnosticStatus {
  readonly state: TeamMemoryDiagnosticState;
  readonly protocol: TeamMemoryProtocol;
  readonly memorySpaceId: 'antigravity';
  readonly port: number;
  readonly apiVersion: string | null;
  readonly instanceIdMatched: boolean;
  readonly runtimeInstanceId: string | null;
  readonly endpointLocked?: boolean;
  readonly principal: string | null;
  readonly writeEnabled: boolean;
  readonly lastCheckedAt: string | null;
  readonly lastErrorCode: TeamMemoryErrorCode | null;
  readonly lastErrorDetail: string | null;
  readonly message: string;
}

export interface TeamMemoryRecallOutcome {
  readonly ok: boolean;
  readonly degraded: boolean;
  readonly projectId: string | null;
  readonly memorySpaceId: 'antigravity';
  readonly trust: 'untrusted_reference';
  readonly items: readonly TeamMemoryReference[];
  readonly diagnostic: TeamMemoryDiagnosticStatus;
  readonly error?: {
    readonly code: TeamMemoryErrorCode;
    readonly status: number | null;
    readonly detail: string;
    readonly message: string;
  };
}

export interface TeamMemoryDetailOutcome {
  readonly ok: boolean;
  readonly boundaryDegraded: boolean;
  readonly degraded: boolean;
  readonly record: TeamMemoryRecord | null;
  readonly error?: {
    readonly code: TeamMemoryErrorCode;
    readonly status: number | null;
    readonly detail: string;
    readonly message: string;
  };
}

export interface TeamMemoryProjectPanelState {
  readonly enabled: boolean;
  readonly ok: boolean;
  readonly degraded: boolean;
  readonly memorySpaceId: 'antigravity';
  readonly projectId: string | null;
  readonly trust: 'untrusted_reference';
  readonly items: readonly TeamMemoryReference[];
  readonly contextBlock: string;
  readonly diagnostic: TeamMemoryDiagnosticStatus;
  readonly error?: {
    readonly code: TeamMemoryErrorCode;
    readonly status: number | null;
    readonly detail: string;
    readonly message: string;
  };
}
