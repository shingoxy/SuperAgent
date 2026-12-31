import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ProjectInfo } from './types.js';
import {
  hasTeamSpaceCapability,
  resolveTrustedTeamProjectId,
} from './team-memory-config.js';
import {
  buildMinimalPythonEnv,
  requestLoopbackVerified,
  StrictPinnedLoopbackAgent,
  TeamMemoryProcessManager,
} from './team-memory-process.js';
import {
  TEAM_MEMORY_ID_RE,
  TEAM_MEMORY_NAME_RE,
  TEAM_MEMORY_SPACE_ID,
  TEAM_MEMORY_TRUST,
  TeamMemoryError,
  type TeamMemoryClientCapabilities,
  type TeamMemoryDetailOutcome,
  type TeamMemoryDiagnosticState,
  type TeamMemoryDiagnosticStatus,
  type TeamMemoryErrorCode,
  type TeamMemoryHealth,
  type TeamMemoryLookupInput,
  type TeamMemoryProposalInput,
  type TeamMemoryQueryInput,
  type TeamMemoryRecallInput,
  type TeamMemoryRecallOutcome,
  type TeamMemoryRecord,
  type TeamMemoryRefCheckInput,
  type TeamMemoryReference,
  type TeamMemoryReferences,
  type TeamMemoryRuntimeConfig,
  type TeamMemoryVerificationResult,
} from './team-memory-types.js';

const VALID_MEMORY_TYPES = new Set([
  'human_preference',
  'engineering_rule',
  'architecture_decision',
  'project_knowledge',
  'lesson_learned',
  'handover_summary',
  'human_decision_log',
  'safety_redline',
]);
const VALID_MEMORY_SOURCES = new Set(['inference', 'engineering_evidence']);
const VALID_ALL_STATUSES = new Set([
  'pending',
  'confirmed',
  'rejected',
  'revoked',
  'conflict',
  'superseded',
  'provisional_active',
  'prechecked',
  'needs_review',
]);
const VALID_SPACES = new Set(['hub', 'codex', 'antigravity', 'dsh', 'muse']);
const VALID_CAPS = new Set([
  'read',
  'propose',
  'promote',
  'review',
  'revoke',
  'sensitive',
  'human',
  'attest',
  'head',
]);

const READ_MCP_TOOL_ALLOWLIST = new Set([
  'team_capabilities',
  'team_recall',
  'team_search',
  'team_detail',
  'team_source',
]);

const WRITE_MCP_TOOL_ALLOWLIST = new Set(['team_propose']);

// 客户端侧严禁模型或调用方提交自批/篡改字段
const FORBIDDEN_PROPOSAL_FIELDS = [
  'humanConfirmed',
  'status',
  'tier',
  'hardwareVerified',
  'promotedBy',
  'precheckedBy',
  'submittedBy',
  'actor',
  'version',
  'memoryId',
  'evidenceDigest',
  'promotedFrom',
  'createdAt',
  'updatedAt',
  'reason',
];

function mapDetailToError(
  detail: string,
  status: number | null,
): TeamMemoryError {
  // stdio 路径传 status=null 时保留 null，不伪造原始 HTTP 状态码
  if (status === 401 || detail === 'unauthorized') {
    return new TeamMemoryError('unauthorized', '团队记忆认证失败', {
      status,
      detail,
    });
  }
  if (status === 403 || detail === 'forbidden') {
    return new TeamMemoryError('forbidden', '团队记忆权限不足', {
      status,
      detail,
    });
  }
  if (status === 404 || detail === 'not_found') {
    return new TeamMemoryError('not_found', '团队记忆条目不存在或不可见', {
      status,
      detail,
    });
  }
  if (
    status === 409 ||
    detail === 'key_reused' ||
    detail === 'stale_version' ||
    detail === 'invalid_state' ||
    detail === 'invalid_replacement' ||
    detail === 'expired' ||
    detail === 'future_replacement' ||
    detail === 'already_promoted' ||
    detail === 'ineligible' ||
    detail === 'precheck_required'
  ) {
    return new TeamMemoryError('conflict', `团队记忆版本或状态冲突 (${detail})`, {
      status,
      detail,
    });
  }
  if (
    status === 422 ||
    detail === 'invalid_request' ||
    detail === 'invalid_interval' ||
    detail === 'invalid_action' ||
    detail === 'future_ttl'
  ) {
    return new TeamMemoryError('invalid_request', `团队记忆请求不合法 (${detail})`, {
      status,
      detail,
    });
  }
  if (status === 503 || detail === 'storage_unavailable') {
    return new TeamMemoryError('storage_unavailable', '团队记忆存储不可用', {
      status,
      detail,
      degraded: true,
    });
  }
  return new TeamMemoryError('http_error', `团队记忆请求失败 (${detail})`, {
    status,
    detail,
  });
}

function buildDiagnostic(
  config: TeamMemoryRuntimeConfig,
  patch: Partial<TeamMemoryDiagnosticStatus> & {
    readonly state: TeamMemoryDiagnosticState;
    readonly message: string;
  },
): TeamMemoryDiagnosticStatus {
  return {
    state: patch.state,
    protocol: config.protocol,
    memorySpaceId: TEAM_MEMORY_SPACE_ID,
    port: config.port,
    apiVersion: patch.apiVersion ?? null,
    instanceIdMatched: patch.instanceIdMatched ?? false,
    runtimeInstanceId: patch.runtimeInstanceId ?? null,
    endpointLocked: config.endpointLocked,
    principal: patch.principal ?? null,
    writeEnabled: config.writeEnabled && Boolean(config.writeToken),
    lastCheckedAt: new Date().toISOString(),
    lastErrorCode: patch.lastErrorCode ?? null,
    lastErrorDetail: patch.lastErrorDetail ?? null,
    message: patch.message,
  };
}

function toDiagnosticState(code: TeamMemoryErrorCode): TeamMemoryDiagnosticState {
  if (code === 'disabled') return 'disabled';
  if (code === 'offline' || code === 'timeout' || code === 'cancelled') return 'degraded_offline';
  if (code === 'storage_unavailable') return 'degraded_unavailable';
  if (code === 'missing_project_mapping') return 'degraded_missing_project';
  if (code === 'unauthorized' || code === 'forbidden') return 'rejected_auth';
  if (code === 'instance_mismatch' || code === 'protocol_error') return 'rejected_instance';
  return 'error';
}

interface TeamMemoryTransport {
  call<T>(
    op:
      | 'capabilities'
      | 'recall'
      | 'search'
      | 'detail'
      | 'source'
      | 'propose',
    payload?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly data: T; readonly health: TeamMemoryHealth }>;
  close(): Promise<void>;
}

// 默认回环 HTTP 传输：串行互斥 + 专用 StrictPinnedLoopbackAgent，保证每笔 Bearer 只落在刚刚完成 /health 校验的同一连接上
function createHttpTransport(
  config: TeamMemoryRuntimeConfig,
  processManager: TeamMemoryProcessManager,
  token: string,
): TeamMemoryTransport {
  const agent = new StrictPinnedLoopbackAgent();
  let serialChain: Promise<void> = Promise.resolve();
  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = serialChain.then(fn, fn);
    serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
  return {
    call<T>(op: string, payload?: Record<string, unknown>, signal?: AbortSignal) {
      return runSerialized(async () => {
        if (signal?.aborted) {
          throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
            degraded: true,
            detail: 'aborted',
          });
        }
        if (!config.instanceId) {
          throw new TeamMemoryError('misconfigured', '缺少预置 teamMemory.instanceId', {
            detail: 'missing_instance_id',
          });
        }
        processManager.assertOwnedProcessAlive();
        const method = op === 'capabilities' ? 'GET' : 'POST';
        const body = method === 'POST' ? JSON.stringify(payload ?? {}) : undefined;
        const execVerified = () =>
          requestLoopbackVerified({
            port: config.port,
            expectedInstanceId: config.instanceId!,
            pinnedRuntimeInstanceId: processManager.effectivePinnedRuntimeId,
            method,
            path: `/team/v1/${op}`,
            headers: {
              Authorization: `Bearer ${token}`,
              ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body,
            timeoutMs: config.timeoutMs,
            agent,
            signal,
          });
        let verified: Awaited<ReturnType<typeof execVerified>>;
        try {
          verified = await execVerified();
        } catch (err) {
          const canStart =
            config.allowLocalStart &&
            err instanceof TeamMemoryError &&
            err.code === 'offline' &&
            err.detail === 'connection_refused';
          if (!canStart) throw err;
          await processManager.ensureReady();
          verified = await execVerified();
        }
        if (!verified.sameSocketReused) {
          throw new TeamMemoryError(
            'instance_mismatch',
            '认证请求未复用已校验 /health 连接',
            { detail: 'verified_socket_mismatch' },
          );
        }
        const { response: res, health } = verified;

        let parsed: unknown;
        try {
          parsed = JSON.parse(res.body);
        } catch {
          throw new TeamMemoryError('protocol_error', `响应非合法 JSON (HTTP ${res.statusCode})`, {
            status: res.statusCode,
            detail: 'non_json_response',
          });
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          const detail =
            parsed &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            typeof (parsed as Record<string, unknown>).detail === 'string'
              ? String((parsed as Record<string, unknown>).detail)
              : `http_${res.statusCode}`;
          throw mapDetailToError(detail, res.statusCode);
        }

        return { data: parsed as T, health };
      });
    },
    async close() {
      agent.destroy();
    },
  };
}

// MCP stdio 传输：独立子进程绑定单枚令牌，仅放行白名单工具，检查 isError + structuredContent.detail
function createMcpStdioTransport(
  config: TeamMemoryRuntimeConfig,
  processManager: TeamMemoryProcessManager,
  token: string,
  allowlist: ReadonlySet<string>,
  baseEnv: NodeJS.ProcessEnv,
): TeamMemoryTransport {
  let clientPromise: Promise<{
    readonly client: Client;
    readonly transport: StdioClientTransport;
  }> | null = null;

  async function ensureClient() {
    if (clientPromise) return clientPromise;
    if (!config.pythonExecutable || !config.instanceId) {
      throw new TeamMemoryError(
        'misconfigured',
        'MCP stdio 模式需要 pythonExecutable 与预置 instanceId',
        { detail: 'invalid_mcp_config' },
      );
    }
    const envExtras: Record<string, string> = {
      TEAM_PORT: String(config.port),
      TEAM_INSTANCE_ID: config.instanceId,
      TEAM_TOKEN: token,
    };
    if (config.pythonPath) {
      envExtras.PYTHONPATH = config.pythonPath;
    }

    const transport = new StdioClientTransport({
      command: config.pythonExecutable,
      args: ['-m', 'zero_memory.team', 'mcp', '--port', String(config.port)],
      env: buildMinimalPythonEnv(baseEnv, envExtras),
      stderr: 'pipe',
    });
    // 吞掉 stderr 防止日志污染协议 stdout，也不向模型回显
    const stderrStream = transport.stderr as { resume?: () => void } | null;
    stderrStream?.resume?.();

    const client = new Client({ name: 'superagent-deck-team-memory', version: '1.0.0' }, {});
    clientPromise = client
      .connect(transport)
      .then(() => ({ client, transport }))
      .catch(async (err) => {
        clientPromise = null;
        await transport.close().catch(() => {});
        throw new TeamMemoryError(
          'mcp_error',
          `连接 Team Memory MCP stdio 失败: ${err instanceof Error ? err.message : String(err)}`,
          { degraded: true, detail: 'mcp_connect_failed' },
        );
      });
    return clientPromise;
  }

  return {
    async call<T>(op: string, payload?: Record<string, unknown>, signal?: AbortSignal) {
      if (signal?.aborted) {
        throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
          degraded: true,
          detail: 'aborted',
        });
      }
      const toolName = `team_${op}`;
      if (!allowlist.has(toolName)) {
        throw new TeamMemoryError('forbidden', `MCP 工具不在当前适配器白名单内: ${toolName}`, {
          status: 403,
          detail: 'tool_not_allowed',
        });
      }
      const health = await processManager.ensureReady();
      if (signal?.aborted) {
        throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
          degraded: true,
          detail: 'aborted',
        });
      }
      const { client } = await ensureClient();
      const args = op === 'capabilities' ? {} : { payload: payload ?? {} };
      let result: Awaited<ReturnType<Client['callTool']>>;
      try {
        result = await client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: config.timeoutMs, ...(signal ? { signal } : {}) },
        );
      } catch (err) {
        if (signal?.aborted) {
          throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
            degraded: true,
            detail: 'aborted',
          });
        }
        const msg = err instanceof Error ? err.message : String(err);
        if (/timed?\s*out/i.test(msg)) {
          throw new TeamMemoryError('timeout', `MCP 调用超时 (${config.timeoutMs}ms)`, {
            degraded: true,
            detail: 'timeout',
          });
        }
        if (/connect|econnrefused|refused|network|socket/i.test(msg)) {
          throw new TeamMemoryError('offline', `MCP 连接或传输异常: ${msg}`, {
            degraded: true,
            detail: 'mcp_transport_error',
          });
        }
        throw new TeamMemoryError('mcp_error', `MCP 调用异常: ${msg}`, {
          degraded: true,
          detail: 'mcp_call_failed',
        });
      }

      if (signal?.aborted) {
        throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
          degraded: true,
          detail: 'aborted',
        });
      }

      if (result.isError) {
        const firstText = Array.isArray(result.content)
          ? String((result.content[0] as { text?: string } | undefined)?.text ?? '')
          : '';
        if (/unexpected team instance|health|mode|apiVersion/i.test(firstText)) {
          throw new TeamMemoryError('instance_mismatch', 'MCP 实例校验失败', {
            detail: 'instance_id_mismatch',
          });
        }
        if (/validation error|invalid/i.test(firstText)) {
          throw new TeamMemoryError('invalid_request', 'MCP 参数校验失败', {
            status: null,
            detail: 'mcp_validation_error',
          });
        }
        if (/timed?\s*out/i.test(firstText)) {
          throw new TeamMemoryError('timeout', firstText, {
            degraded: true,
            detail: 'timeout',
          });
        }
        if (/connect|econnrefused|refused|network|socket/i.test(firstText)) {
          throw new TeamMemoryError('offline', firstText, {
            degraded: true,
            detail: 'mcp_transport_error',
          });
        }
        throw new TeamMemoryError('mcp_error', firstText || 'MCP 工具返回错误', {
          detail: 'mcp_tool_error',
        });
      }

      const sc = result.structuredContent;
      if (!sc || typeof sc !== 'object' || Array.isArray(sc)) {
        throw new TeamMemoryError('protocol_error', 'MCP 响应缺少合法 structuredContent', {
          detail: 'missing_structured_content',
        });
      }
      if ('detail' in sc) {
        const detail = (sc as Record<string, unknown>).detail;
        if (typeof detail === 'string') {
          throw mapDetailToError(detail, null);
        }
        throw new TeamMemoryError('protocol_error', 'MCP 错误响应 detail 字段不合法', {
          detail: 'invalid_error_envelope',
        });
      }
      return { data: sc as T, health };
    },
    async close() {
      const pending = clientPromise;
      clientPromise = null;
      if (!pending) return;
      try {
        const { client, transport } = await pending;
        await client.close().catch(() => {});
        await transport.close().catch(() => {});
      } catch {
        // 连接失败已清理
      }
    },
  };
}

function validateCapabilitiesPayload(raw: unknown): TeamMemoryClientCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TeamMemoryError('protocol_error', 'capabilities 响应格式不合法', {
      detail: 'invalid_capabilities_response',
    });
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.principal !== 'string' ||
    !TEAM_MEMORY_NAME_RE.test(obj.principal) ||
    !Array.isArray(obj.grants)
  ) {
    throw new TeamMemoryError('protocol_error', 'capabilities 缺少合法 principal 或 grants', {
      detail: 'invalid_capabilities_fields',
    });
  }
  for (const grant of obj.grants) {
    if (!grant || typeof grant !== 'object' || Array.isArray(grant)) {
      throw new TeamMemoryError('protocol_error', 'grant 格式不合法', {
        detail: 'invalid_grant',
      });
    }
    const g = grant as Record<string, unknown>;
    if (typeof g.spaceId !== 'string' || !VALID_SPACES.has(g.spaceId)) {
      throw new TeamMemoryError('protocol_error', 'grant spaceId 不合法', {
        detail: 'invalid_grant_space',
      });
    }
    const validScope =
      g.projectScope === '*' ||
      (Array.isArray(g.projectScope) &&
        g.projectScope.every((p) => typeof p === 'string' && TEAM_MEMORY_NAME_RE.test(p)));
    const validCaps =
      Array.isArray(g.capabilities) &&
      g.capabilities.every((c) => typeof c === 'string' && VALID_CAPS.has(c));
    if (!validScope || !validCaps) {
      throw new TeamMemoryError('protocol_error', 'grant projectScope 或 capabilities 不合法', {
        detail: 'invalid_grant_fields',
      });
    }
  }
  return obj as unknown as TeamMemoryClientCapabilities;
}

// 校验 tier / status / humanConfirmed / projectId / source / validFrom / validTo 契约不变量（对照 team.py）
function validateTierStatusInvariants(
  rec: Record<string, unknown>,
  label: string,
): { readonly validFromMs: number | null; readonly validToMs: number | null } {
  if (rec.tier !== 1 && rec.tier !== 2 && rec.tier !== 3) {
    throw new TeamMemoryError('protocol_error', `${label} 条目 tier 不合法`, {
      detail: 'invalid_tier',
    });
  }
  if (typeof rec.status !== 'string' || !VALID_ALL_STATUSES.has(rec.status)) {
    throw new TeamMemoryError('protocol_error', `${label} 条目 status 不合法`, {
      detail: 'invalid_status',
    });
  }
  if (typeof rec.humanConfirmed !== 'boolean') {
    throw new TeamMemoryError('protocol_error', `${label} 条目缺少 boolean humanConfirmed`, {
      detail: 'invalid_human_confirmed',
    });
  }
  if (typeof rec.source !== 'string' || !VALID_MEMORY_SOURCES.has(rec.source)) {
    throw new TeamMemoryError('protocol_error', `${label} 条目 source 不合法`, {
      detail: 'invalid_source',
    });
  }

  let validFromMs: number | null = null;
  if (rec.validFrom !== null && rec.validFrom !== undefined) {
    if (typeof rec.validFrom !== 'string' || !Number.isFinite(Date.parse(rec.validFrom))) {
      throw new TeamMemoryError('protocol_error', `${label} 条目 validFrom 不合法`, {
        detail: 'invalid_valid_from',
      });
    }
    validFromMs = Date.parse(rec.validFrom);
  }
  let validToMs: number | null = null;
  if (rec.validTo !== null && rec.validTo !== undefined) {
    if (typeof rec.validTo !== 'string' || !Number.isFinite(Date.parse(rec.validTo))) {
      throw new TeamMemoryError('protocol_error', `${label} 条目 validTo 不合法`, {
        detail: 'invalid_valid_to',
      });
    }
    validToMs = Date.parse(rec.validTo);
  }
  if (validFromMs !== null && validToMs !== null && validFromMs >= validToMs) {
    throw new TeamMemoryError('protocol_error', `${label} 条目时间区间不合法`, {
      detail: 'invalid_interval',
    });
  }

  const status = rec.status;
  const tier = rec.tier;
  const humanConfirmed = rec.humanConfirmed;
  const projectId = rec.projectId;

  if (status === 'confirmed' && (!humanConfirmed || tier === 3)) {
    throw new TeamMemoryError('protocol_error', `${label} confirmed 状态与人审/tier 冲突`, {
      detail: 'invalid_confirmed_invariant',
    });
  }
  if (status !== 'confirmed' && humanConfirmed) {
    throw new TeamMemoryError('protocol_error', `${label} 非 confirmed 状态不得标为 humanConfirmed=true`, {
      detail: 'invalid_human_confirmed_state',
    });
  }
  if (
    status === 'provisional_active' &&
    (humanConfirmed ||
      tier !== 3 ||
      validToMs === null ||
      projectId === null ||
      rec.source !== 'engineering_evidence')
  ) {
    throw new TeamMemoryError('protocol_error', `${label} provisional_active 字段组合违反契约`, {
      detail: 'invalid_provisional_invariant',
    });
  }
  if (
    tier === 3 &&
    (validToMs === null ||
      projectId === null ||
      humanConfirmed ||
      status === 'confirmed' ||
      status === 'prechecked')
  ) {
    throw new TeamMemoryError('protocol_error', `${label} tier=3 字段组合违反契约`, {
      detail: 'invalid_tier3_invariant',
    });
  }
  if (tier === 2 && status === 'provisional_active') {
    throw new TeamMemoryError('protocol_error', `${label} tier=2 不得为 provisional_active`, {
      detail: 'invalid_tier2_invariant',
    });
  }
  return { validFromMs, validToMs };
}

// 逐条强校验 Reference 响应：空间、项目边界、枚举、活跃状态、人类确认约束与 validTo 有效期
function validateReferenceItem(
  raw: unknown,
  expectedProjectId: string,
  nowMs: number,
): TeamMemoryReference {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TeamMemoryError('protocol_error', 'recall 条目不是合法对象', {
      detail: 'invalid_reference_item',
    });
  }
  const item = raw as Record<string, unknown>;
  if (item.memorySpaceId !== TEAM_MEMORY_SPACE_ID) {
    throw new TeamMemoryError('protocol_error', `recall 返回了非预期空间: ${String(item.memorySpaceId)}`, {
      detail: 'unexpected_memory_space',
    });
  }
  if (item.projectId !== null && item.projectId !== expectedProjectId) {
    throw new TeamMemoryError('protocol_error', `recall 返回了越界项目: ${String(item.projectId)}`, {
      detail: 'unexpected_project_scope',
    });
  }
  if (typeof item.type !== 'string' || !VALID_MEMORY_TYPES.has(item.type)) {
    throw new TeamMemoryError('protocol_error', 'recall 条目 type 不合法', {
      detail: 'invalid_reference_type',
    });
  }
  if (item.status !== 'confirmed' && item.status !== 'provisional_active') {
    throw new TeamMemoryError('protocol_error', `recall 返回了非活跃状态: ${String(item.status)}`, {
      detail: 'inactive_reference_status',
    });
  }
  const { validToMs } = validateTierStatusInvariants(item, 'recall');
  if (validToMs !== null && validToMs <= nowMs) {
    throw new TeamMemoryError('protocol_error', 'recall 返回了已过期 validTo 的条目', {
      detail: 'expired_reference_returned',
    });
  }
  if (typeof item.memoryId !== 'string' || !TEAM_MEMORY_ID_RE.test(item.memoryId)) {
    throw new TeamMemoryError('protocol_error', 'recall 条目 memoryId 不合法', {
      detail: 'invalid_memory_id',
    });
  }
  if (typeof item.version !== 'number' || !Number.isInteger(item.version) || item.version < 1) {
    throw new TeamMemoryError('protocol_error', 'recall 条目 version 不合法', {
      detail: 'invalid_version',
    });
  }
  if (typeof item.content !== 'string' || item.content.length < 1 || item.content.length > 16_000) {
    throw new TeamMemoryError('protocol_error', 'recall 条目 content 不合法', {
      detail: 'invalid_content',
    });
  }
  return item as unknown as TeamMemoryReference;
}

function validateReferencesPayload(
  raw: unknown,
  expectedProjectId: string,
  nowMs = Date.now(),
): TeamMemoryReferences {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TeamMemoryError('protocol_error', 'recall 响应格式不合法', {
      detail: 'invalid_recall_response',
    });
  }
  const obj = raw as Record<string, unknown>;
  if (obj.trust !== TEAM_MEMORY_TRUST || !Array.isArray(obj.items)) {
    throw new TeamMemoryError('protocol_error', 'recall 响应缺少 untrusted_reference 标记', {
      detail: 'invalid_recall_trust',
    });
  }
  return {
    trust: TEAM_MEMORY_TRUST,
    items: obj.items.map((item) => validateReferenceItem(item, expectedProjectId, nowMs)),
  };
}

// 按端点契约分别校验 Memory 响应：search 限活跃非敏感、detail/source 强核 memoryId 允许合法历史态、propose 限 v1 初始态
function validateMemoryRecord(
  raw: unknown,
  opts: {
    readonly mode: 'search' | 'detail' | 'source' | 'propose';
    readonly expectedProjectId: string | null;
    readonly expectedMemoryId?: string;
    readonly nowMs?: number;
  },
): TeamMemoryRecord {
  const nowMs = opts.nowMs ?? Date.now();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TeamMemoryError('protocol_error', `${opts.mode} 响应格式不合法`, {
      detail: 'invalid_memory_record',
    });
  }
  const rec = raw as Record<string, unknown>;
  if (rec.memorySpaceId !== TEAM_MEMORY_SPACE_ID) {
    throw new TeamMemoryError('protocol_error', `${opts.mode} 返回了非预期空间: ${String(rec.memorySpaceId)}`, {
      detail: 'unexpected_memory_space',
    });
  }
  const allowGlobal = opts.mode === 'search';
  const scopeOk =
    opts.expectedProjectId === null
      ? rec.projectId === null
      : rec.projectId === opts.expectedProjectId || (allowGlobal && rec.projectId === null);
  if (!scopeOk) {
    throw new TeamMemoryError('protocol_error', `${opts.mode} 返回了越界作用域: ${String(rec.projectId)}`, {
      detail: 'unexpected_project_scope',
    });
  }
  if (
    typeof rec.memoryId !== 'string' ||
    !TEAM_MEMORY_ID_RE.test(rec.memoryId) ||
    typeof rec.requestId !== 'string' ||
    !TEAM_MEMORY_NAME_RE.test(rec.requestId) ||
    typeof rec.sourceAgent !== 'string' ||
    rec.sourceAgent.trim().length < 1 ||
    rec.sourceAgent.length > 512 ||
    typeof rec.evidenceDigest !== 'string' ||
    typeof rec.submittedBy !== 'string' ||
    !TEAM_MEMORY_NAME_RE.test(rec.submittedBy) ||
    typeof rec.actor !== 'string' ||
    !TEAM_MEMORY_NAME_RE.test(rec.actor) ||
    typeof rec.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(rec.createdAt)) ||
    typeof rec.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(rec.updatedAt)) ||
    typeof rec.version !== 'number' ||
    !Number.isInteger(rec.version) ||
    rec.version < 1 ||
    typeof rec.type !== 'string' ||
    !VALID_MEMORY_TYPES.has(rec.type) ||
    typeof rec.content !== 'string' ||
    rec.content.length < 1 ||
    rec.content.length > 16_000
  ) {
    throw new TeamMemoryError('protocol_error', `${opts.mode} 响应字段未通过契约校验`, {
      detail: 'invalid_memory_fields',
    });
  }
  if (opts.mode === 'detail' || opts.mode === 'source') {
    if (!opts.expectedMemoryId || rec.memoryId !== opts.expectedMemoryId) {
      throw new TeamMemoryError('protocol_error', `${opts.mode} 返回的 memoryId 与请求不一致`, {
        detail: 'memory_id_mismatch',
      });
    }
  }
  const { validFromMs, validToMs } = validateTierStatusInvariants(rec, opts.mode);
  if (opts.mode === 'search') {
    if (rec.sensitive === true || (rec.sensitive !== undefined && typeof rec.sensitive !== 'boolean')) {
      throw new TeamMemoryError('protocol_error', 'search 返回了敏感或非法 sensitive 字段条目', {
        detail: 'sensitive_record_in_search',
      });
    }
    if (rec.status !== 'confirmed' && rec.status !== 'provisional_active') {
      throw new TeamMemoryError('protocol_error', `search 返回了非活跃状态: ${String(rec.status)}`, {
        detail: 'inactive_search_status',
      });
    }
    if (validFromMs !== null && validFromMs > nowMs + 5_000) {
      throw new TeamMemoryError('protocol_error', 'search 返回了尚未生效的条目', {
        detail: 'future_record_in_search',
      });
    }
    if (validToMs !== null && validToMs <= nowMs) {
      throw new TeamMemoryError('protocol_error', 'search 返回了已过期条目', {
        detail: 'expired_record_in_search',
      });
    }
  } else if (opts.mode === 'propose') {
    if (rec.version !== 1 || rec.humanConfirmed !== false) {
      throw new TeamMemoryError('protocol_error', 'propose 回执必须为 version=1 且 humanConfirmed=false', {
        detail: 'invalid_propose_receipt',
      });
    }
    const validPending = rec.status === 'pending' && rec.tier === 1;
    // 写入幂等重试会返回原始 v1 回执，不代表条目当前仍活跃，因此此处不要求 validTo 晚于当前时间
    const validProvisional =
      rec.status === 'provisional_active' &&
      rec.tier === 3 &&
      validToMs !== null &&
      rec.projectId !== null &&
      rec.source === 'engineering_evidence';
    if (!validPending && !validProvisional) {
      throw new TeamMemoryError('protocol_error', 'propose 回执状态与 tier 违反契约', {
        detail: 'invalid_propose_status',
      });
    }
  }
  return rec as unknown as TeamMemoryRecord;
}

const GENERIC_TASK_TITLES = new Set([
  '修复', '排查', '问题', '任务', '优化', '更新', '检查', '处理', '改造', '调整',
  '修复 bug', '修bug', '修复问题', '排查问题', '检查问题', '优化代码', '更新配置',
  'fix', 'bug', 'fix bug', 'task', 'todo', 'test', 'update', 'check', 'review',
]);

const RECALL_STOP_WORDS = new Set([
  '修复', '排查', '问题', '任务', '优化', '更新', '检查', '处理', '针对', '全面',
  '进行', '需要', '请帮', '帮我', '补齐', '阶段', '出现', '一下', '这个', '那个',
  '关于', '以及', '然后', '或者', '已经', '目前', '现在', '看下', '看看', '团队',
  '参考', '修改', '调整', '我们', '继续', '使用', '支持', '实现', '完成', '确认',
  'bug', 'fix', 'test', 'tests', 'update', 'check', 'task', 'the', 'and', 'for', 'with',
]);

// 从标题与正文中确定性提取高区分度检索词（解决通用标题、长句任务在 FTS5 trigram 下漏召回）
export function extractTeamRecallQueries(
  title: string,
  prompt = '',
  maxQueries = 4,
): string[] {
  const limit = Math.max(1, Math.min(8, maxQueries));
  const cleanTitle = title.replace(/\s+/g, ' ').trim();
  const cleanPrompt = prompt.replace(/\s+/g, ' ').trim();
  const combined = `${cleanTitle} ${cleanPrompt}`.trim();
  if (!combined) return [];

  const result: string[] = [];
  const seen = new Set<string>();
  const push = (term: string): void => {
    const t = term.trim();
    if (t.length < 2 || t.length > 64) return;
    const key = t.toLowerCase();
    if (seen.has(key) || RECALL_STOP_WORDS.has(key)) return;
    if (result.length >= limit) return;
    seen.add(key);
    result.push(t);
  };

  // 1) 若标题简洁且非通用词，保留原标题优先命中精确短语
  const lowerTitle = cleanTitle.toLowerCase();
  if (
    cleanTitle.length >= 2 &&
    cleanTitle.length <= 16 &&
    !GENERIC_TASK_TITLES.has(lowerTitle) &&
    !/^(修复|排查|处理|检查)\s*(bug|问题|故障)$/i.test(cleanTitle)
  ) {
    push(cleanTitle);
  }

  // 2) 高区分度十六进制寄存器 / 错误码（如 0xF454）
  for (const hex of combined.match(/0x[0-9a-fA-F]{2,}/g) ?? []) {
    push(hex);
  }

  // 3) 英文型号/标识（含数字或下划线/连字符的标识优先，排除纯通用词）
  const techTokens = combined.match(/[A-Za-z][A-Za-z0-9_.-]{2,31}/g) ?? [];
  const rankedTech = [...techTokens].sort((a, b) => {
    const aSpec = /[0-9_.-]/.test(a) ? 0 : 1;
    const bSpec = /[0-9_.-]/.test(b) ? 0 : 1;
    if (aSpec !== bSpec) return aSpec - bSpec;
    return b.length - a.length;
  });
  for (const tok of rankedTech) {
    if (tok.toLowerCase().startsWith('proj-')) continue;
    push(tok);
  }

  // 4) 中文高区分度术语：从短语切分并优先 3-4 字核心词，同时补充标题前 2 字核心词以覆盖短语变体（如“复位校验”→“复位”）
  if (/^[\u4e00-\u9fff]{4,8}$/.test(cleanTitle) && !GENERIC_TASK_TITLES.has(lowerTitle)) {
    candidateCjkPushHead(cleanTitle.slice(0, 2));
  }
  const cjkChunks = combined.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  const candidateCjk: string[] = [];
  function candidateCjkPushHead(head: string) {
    push(head);
  }
  for (const chunk of cjkChunks) {
    // 剔除常见前置/后置虚词，提取连续实词片段
    const stripped = chunk
      .replace(/^(针对|请帮我|帮我|关于|排查|修复|检查|修改|调整|优化|补齐|全面)/, '')
      .replace(/(阶段|问题|任务|情况|方案|流程|用例|偏移|偏差)$/, '');
    const base = stripped.length >= 2 ? stripped : chunk;
    if (base.length <= 4) {
      candidateCjk.push(base);
    } else {
      // 取 4 字窗口与末尾 2-3 字子串，提高 FTS5 trigram 命中率
      for (let i = 0; i <= base.length - 4 && i <= 12; i += 2) {
        candidateCjk.push(base.slice(i, i + 4));
      }
      candidateCjk.push(base.slice(0, 3));
      candidateCjk.push(base.slice(-2));
    }
  }
  for (const seg of candidateCjk) {
    push(seg);
  }

  return result;
}

export interface ScopedRequestGate {
  begin(scopeKey: string): { readonly gen: number; readonly scopeKey: string; readonly signal: AbortSignal };
  isCurrent(gen: number, scopeKey: string): boolean;
  cancelAll(): void;
  currentScope(): string | null;
}

// 项目切换与会话取消护栏：单调代数 + 自动 Abort 上一个在途请求，防止乱序旧响应回写
export function createScopedRequestGate(): ScopedRequestGate {
  let activeGen = 0;
  let activeScope: string | null = null;
  let activeController: AbortController | null = null;

  return {
    begin(scopeKey) {
      if (activeController && !activeController.signal.aborted) {
        activeController.abort();
      }
      activeGen += 1;
      activeScope = scopeKey;
      activeController = new AbortController();
      return { gen: activeGen, scopeKey, signal: activeController.signal };
    },
    isCurrent(gen, scopeKey) {
      return gen === activeGen && scopeKey === activeScope;
    },
    cancelAll() {
      activeGen += 1;
      activeScope = null;
      if (activeController && !activeController.signal.aborted) {
        activeController.abort();
      }
      activeController = null;
    },
    currentScope() {
      return activeScope;
    },
  };
}

export interface TeamMemoryReadAdapter {
  health(): Promise<TeamMemoryHealth>;
  capabilities(): Promise<TeamMemoryClientCapabilities>;
  recall(input: TeamMemoryRecallInput, opts?: { readonly signal?: AbortSignal }): Promise<TeamMemoryReferences>;
  search(input: TeamMemoryQueryInput, opts?: { readonly signal?: AbortSignal }): Promise<{ readonly items: readonly TeamMemoryRecord[] }>;
  detail(input: TeamMemoryLookupInput, opts?: { readonly signal?: AbortSignal }): Promise<TeamMemoryDetailOutcome>;
  source(input: TeamMemoryLookupInput, opts?: { readonly signal?: AbortSignal }): Promise<TeamMemoryDetailOutcome>;
  recallForDeckProject(
    deckProjectId: string | null | undefined,
    projects: readonly ProjectInfo[],
    opts?: {
      readonly query?: string;
      readonly prompt?: string;
      readonly strategy?: 'baseline' | 'multi_term';
      readonly type?: TeamMemoryRecallInput['type'];
      readonly limit?: number;
      readonly offset?: number;
      readonly budget?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<TeamMemoryRecallOutcome>;
  verifyReferences(
    deckProjectId: string | null | undefined,
    projects: readonly ProjectInfo[],
    refs: readonly TeamMemoryRefCheckInput[],
    opts?: { readonly signal?: AbortSignal },
  ): Promise<TeamMemoryVerificationResult>;
  getDiagnosticStatus(): TeamMemoryDiagnosticStatus;
  close(): Promise<void>;
}

export interface TeamMemoryWriteAdapter {
  propose(input: TeamMemoryProposalInput): Promise<TeamMemoryRecord>;
  close(): Promise<void>;
}

export interface TeamMemoryService {
  readonly config: TeamMemoryRuntimeConfig;
  readonly processManager: TeamMemoryProcessManager;
  readonly reader: TeamMemoryReadAdapter;
  readonly writer: TeamMemoryWriteAdapter | null;
  getDiagnosticStatus(): TeamMemoryDiagnosticStatus;
  close(): Promise<void>;
}

// 构造只读适配器：固定 memorySpaceId="antigravity"，禁止省略 projectId 改查 global
function createReadAdapter(
  config: TeamMemoryRuntimeConfig,
  processManager: TeamMemoryProcessManager,
  transport: TeamMemoryTransport | null,
): TeamMemoryReadAdapter {
  let cachedCaps: TeamMemoryClientCapabilities | null = null;
  let cachedCapsRuntimeId: string | null = null;
  let diagnostic: TeamMemoryDiagnosticStatus = buildDiagnostic(
    config,
    config.enabled
      ? {
          state: config.readToken ? 'degraded_offline' : 'error',
          lastErrorCode: config.readToken ? null : 'missing_token',
          message: config.readToken ? '等待按需探活' : '缺少只读 Bearer 令牌',
        }
      : { state: 'disabled', message: '团队记忆未启用' },
  );

  function recordSuccess(health: TeamMemoryHealth, principal?: string): TeamMemoryDiagnosticStatus {
    const next = buildDiagnostic(config, {
      state: 'ready',
      apiVersion: health.apiVersion,
      instanceIdMatched: true,
      runtimeInstanceId: health.runtimeInstanceId,
      principal: principal ?? diagnostic.principal,
      message: '已连接并完成实例校验',
    });
    diagnostic = next;
    return next;
  }

  function recordError(err: TeamMemoryError): TeamMemoryDiagnosticStatus {
    const next = buildDiagnostic(config, {
      state: toDiagnosticState(err.code),
      lastErrorCode: err.code,
      lastErrorDetail: err.detail,
      message: err.message,
    });
    diagnostic = next;
    return next;
  }

  function requireTransport(): TeamMemoryTransport {
    if (!config.enabled) {
      const err = new TeamMemoryError('disabled', '团队记忆未启用', { degraded: true });
      recordError(err);
      throw err;
    }
    if (!transport || !config.readToken) {
      const err = new TeamMemoryError('missing_token', '缺少只读团队记忆令牌', {
        detail: 'missing_read_token',
      });
      recordError(err);
      throw err;
    }
    return transport;
  }

  function requireProjectId(projectId: string): string {
    const trimmed = projectId?.trim() ?? '';
    if (!trimmed || !TEAM_MEMORY_NAME_RE.test(trimmed)) {
      const err = new TeamMemoryError(
        'missing_project_mapping',
        '必须提供合法的 projectId，禁止省略后改查 global',
        { detail: 'missing_project_id', degraded: true },
      );
      recordError(err);
      throw err;
    }
    return trimmed;
  }

  async function ensureCaps(signal?: AbortSignal): Promise<TeamMemoryClientCapabilities> {
    const tx = requireTransport();
    if (signal?.aborted) {
      throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
        degraded: true,
        detail: 'aborted',
      });
    }
    // 仅在已有能力缓存时先复核运行实例是否变化；冷启动直接走 tx.call 同连接探活并鉴权，避免多余连接
    if (cachedCaps) {
      try {
        const currentHealth = await processManager.ensureReady();
        if (cachedCapsRuntimeId === currentHealth.runtimeInstanceId) {
          return cachedCaps;
        }
      } catch (err) {
        cachedCaps = null;
        cachedCapsRuntimeId = null;
        const tmErr =
          err instanceof TeamMemoryError
            ? err
            : new TeamMemoryError('offline', String(err), { degraded: true });
        recordError(tmErr);
        throw tmErr;
      }
      cachedCaps = null;
      cachedCapsRuntimeId = null;
    }
    try {
      const res = await tx.call<unknown>('capabilities', undefined, signal);
      const caps = validateCapabilitiesPayload(res.data);
      cachedCaps = caps;
      cachedCapsRuntimeId = res.health.runtimeInstanceId;
      recordSuccess(res.health, caps.principal);
      return caps;
    } catch (err) {
      cachedCaps = null;
      cachedCapsRuntimeId = null;
      const tmErr =
        err instanceof TeamMemoryError
          ? err
          : new TeamMemoryError('http_error', String(err));
      recordError(tmErr);
      throw tmErr;
    }
  }

  async function lookupOp(
    op: 'detail' | 'source',
    input: TeamMemoryLookupInput,
    signal?: AbortSignal,
  ): Promise<TeamMemoryDetailOutcome> {
    const tx = requireTransport();
    if (signal?.aborted) {
      return {
        ok: false,
        boundaryDegraded: false,
        degraded: true,
        record: null,
        error: {
          code: 'cancelled',
          status: null,
          detail: 'aborted',
          message: '团队记忆请求已取消',
        },
      };
    }
    if (!TEAM_MEMORY_ID_RE.test(input.memoryId)) {
      return {
        ok: false,
        boundaryDegraded: false,
        degraded: false,
        record: null,
        error: {
          code: 'invalid_request',
          status: 422,
          detail: 'invalid_memory_id',
          message: 'memoryId 必须是 32 位小写十六进制',
        },
      };
    }
    if (input.projectId !== null && !TEAM_MEMORY_NAME_RE.test(input.projectId)) {
      return {
        ok: false,
        boundaryDegraded: false,
        degraded: false,
        record: null,
        error: {
          code: 'invalid_request',
          status: 422,
          detail: 'invalid_project_id',
          message: 'projectId 不合法',
        },
      };
    }

    try {
      const res = await tx.call<unknown>(
        op,
        {
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          projectId: input.projectId,
          memoryId: input.memoryId,
        },
        signal,
      );
      if (cachedCapsRuntimeId && res.health.runtimeInstanceId !== cachedCapsRuntimeId) {
        cachedCaps = null;
        cachedCapsRuntimeId = null;
      }
      const record = validateMemoryRecord(res.data, {
        mode: op,
        expectedProjectId: input.projectId,
        expectedMemoryId: input.memoryId,
      });
      recordSuccess(res.health);
      return {
        ok: true,
        boundaryDegraded: false,
        degraded: false,
        record,
      };
    } catch (err) {
      const tmErr =
        err instanceof TeamMemoryError
          ? err
          : new TeamMemoryError('http_error', String(err));
      // 单项目授权查询 global 引用详情返回 403 时，保留引用并显式提示权限边界，不污染主诊断状态
      if (input.projectId === null && tmErr.code === 'forbidden') {
        return {
          ok: false,
          boundaryDegraded: true,
          degraded: false,
          record: null,
          error: {
            code: 'forbidden',
            status: tmErr.status,
            detail: tmErr.detail,
            message: '当前项目令牌无权直接查询 global 引用详情（已保留召回引用，未扩大授权）',
          },
        };
      }
      if (tmErr.code === 'unauthorized' || tmErr.code === 'forbidden') {
        cachedCaps = null;
        cachedCapsRuntimeId = null;
      }
      if (tmErr.degraded && tmErr.code !== 'cancelled') {
        recordError(tmErr);
      }
      return {
        ok: false,
        boundaryDegraded: false,
        degraded: tmErr.degraded,
        record: null,
        error: {
          code: tmErr.code,
          status: tmErr.status,
          detail: tmErr.detail,
          message: tmErr.message,
        },
      };
    }
  }

  async function recallWithHealth(
    input: TeamMemoryRecallInput,
    signal?: AbortSignal,
  ): Promise<{
    readonly references: TeamMemoryReferences;
    readonly health: TeamMemoryHealth;
    readonly diagnosticSnapshot: TeamMemoryDiagnosticStatus;
  }> {
    const tx = requireTransport();
    const projectId = requireProjectId(input.projectId);
    const caps = await ensureCaps(signal);
    if (!hasTeamSpaceCapability(caps, projectId, 'read')) {
      const err = new TeamMemoryError(
        'forbidden',
        `当前主体无权读取 antigravity/${projectId}`,
        { status: 403, detail: 'forbidden' },
      );
      recordError(err);
      throw err;
    }
    try {
      const res = await tx.call<unknown>(
        'recall',
        {
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          projectId,
          query: (input.query ?? '').slice(0, 256),
          ...(input.type ? { type: input.type } : {}),
          limit: Math.max(1, Math.min(100, input.limit ?? 10)),
          offset: Math.max(0, input.offset ?? 0),
          budget: Math.max(1, Math.min(32_000, input.budget ?? 1200)),
        },
        signal,
      );
      if (cachedCapsRuntimeId && res.health.runtimeInstanceId !== cachedCapsRuntimeId) {
        cachedCaps = null;
        cachedCapsRuntimeId = null;
      }
      const diagnosticSnapshot = recordSuccess(res.health, caps.principal);
      return {
        references: validateReferencesPayload(res.data, projectId),
        health: res.health,
        diagnosticSnapshot,
      };
    } catch (err) {
      const tmErr =
        err instanceof TeamMemoryError
          ? err
          : new TeamMemoryError('http_error', String(err));
      if (tmErr.code === 'unauthorized' || tmErr.code === 'forbidden') {
        cachedCaps = null;
        cachedCapsRuntimeId = null;
      }
      if (tmErr.code !== 'cancelled') {
        recordError(tmErr);
      }
      throw tmErr;
    }
  }

  return {
    async health() {
      try {
        const info = await processManager.ensureReady();
        recordSuccess(info);
        return info;
      } catch (err) {
        const tmErr =
          err instanceof TeamMemoryError
            ? err
            : new TeamMemoryError('offline', String(err), { degraded: true });
        recordError(tmErr);
        throw tmErr;
      }
    },

    async capabilities() {
      cachedCaps = null;
      cachedCapsRuntimeId = null;
      return ensureCaps();
    },

    async recall(input, opts = {}) {
      const { references } = await recallWithHealth(input, opts.signal);
      return references;
    },

    async search(input, opts = {}) {
      const tx = requireTransport();
      const projectId = requireProjectId(input.projectId);
      const caps = await ensureCaps(opts.signal);
      if (!hasTeamSpaceCapability(caps, projectId, 'read')) {
        const err = new TeamMemoryError(
          'forbidden',
          `当前主体无权检索 antigravity/${projectId}`,
          { status: 403, detail: 'forbidden' },
        );
        recordError(err);
        throw err;
      }
      try {
        const res = await tx.call<{ readonly items: readonly TeamMemoryRecord[] }>(
          'search',
          {
            memorySpaceId: TEAM_MEMORY_SPACE_ID,
            projectId,
            query: (input.query ?? '').slice(0, 256),
            ...(input.type ? { type: input.type } : {}),
            limit: Math.max(1, Math.min(100, input.limit ?? 10)),
            offset: Math.max(0, input.offset ?? 0),
          },
          opts.signal,
        );
        if (cachedCapsRuntimeId && res.health.runtimeInstanceId !== cachedCapsRuntimeId) {
          cachedCaps = null;
          cachedCapsRuntimeId = null;
        }
        const rawSearch = res.data as unknown as Record<string, unknown>;
        if (!rawSearch || !Array.isArray(rawSearch.items)) {
          throw new TeamMemoryError('protocol_error', 'search 响应格式不合法', {
            detail: 'invalid_search_response',
          });
        }
        const validated = rawSearch.items.map((item) =>
          validateMemoryRecord(item, { mode: 'search', expectedProjectId: projectId }),
        );
        recordSuccess(res.health, caps.principal);
        return { items: validated };
      } catch (err) {
        const tmErr =
          err instanceof TeamMemoryError
            ? err
            : new TeamMemoryError('http_error', String(err));
        if (tmErr.code === 'unauthorized' || tmErr.code === 'forbidden') {
          cachedCaps = null;
          cachedCapsRuntimeId = null;
        }
        if (tmErr.code !== 'cancelled') {
          recordError(tmErr);
        }
        throw tmErr;
      }
    },

    detail(input, opts = {}) {
      return lookupOp('detail', input, opts.signal);
    },

    source(input, opts = {}) {
      return lookupOp('source', input, opts.signal);
    },

    async recallForDeckProject(deckProjectId, projects, opts = {}) {
      if (!config.enabled) {
        return {
          ok: false,
          degraded: true,
          projectId: null,
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          trust: TEAM_MEMORY_TRUST,
          items: [],
          diagnostic,
        };
      }
      const resolved = resolveTrustedTeamProjectId(deckProjectId, projects, config);
      if (!resolved.ok) {
        const localDiag = buildDiagnostic(config, {
          state: 'degraded_missing_project',
          lastErrorCode: 'missing_project_mapping',
          lastErrorDetail: resolved.reason,
          message: resolved.message,
        });
        diagnostic = localDiag;
        return {
          ok: false,
          degraded: true,
          projectId: null,
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          trust: TEAM_MEMORY_TRUST,
          items: [],
          diagnostic: localDiag,
          error: {
            code: 'missing_project_mapping',
            status: null,
            detail: resolved.reason,
            message: resolved.message,
          },
        };
      }

      let localDiag: TeamMemoryDiagnosticStatus = diagnostic;
      try {
        const strategy = opts.strategy ?? 'multi_term';
        const rawQuery = (opts.query ?? '').trim();
        const rawPrompt = (opts.prompt ?? '').trim();
        const budget = Math.max(1, Math.min(32_000, opts.budget ?? 1200));
        const limit = Math.max(1, Math.min(100, opts.limit ?? 10));

        let queries: string[];
        if (strategy === 'baseline' || (!rawQuery && !rawPrompt)) {
          queries = [(rawQuery || rawPrompt).slice(0, 256)];
        } else {
          const extracted = extractTeamRecallQueries(rawQuery, rawPrompt, 4);
          queries = extracted.length > 0 ? extracted : [(rawQuery || rawPrompt).slice(0, 256)];
        }

        const merged: TeamMemoryReference[] = [];
        const seenIds = new Set<string>();
        let remaining = budget;
        let firstRuntimeId: string | null = null;
        for (const q of queries) {
          if (opts.signal?.aborted) {
            throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
              degraded: true,
              detail: 'aborted',
            });
          }
          if (remaining <= 0 || merged.length >= limit) break;
          const step = await recallWithHealth(
            {
              projectId: resolved.projectId,
              query: q,
              type: opts.type,
              limit,
              offset: opts.offset,
              budget: remaining,
            },
            opts.signal,
          );
          localDiag = step.diagnosticSnapshot;
          if (!firstRuntimeId) {
            firstRuntimeId = step.health.runtimeInstanceId;
          } else if (step.health.runtimeInstanceId !== firstRuntimeId) {
            throw new TeamMemoryError('instance_mismatch', '多词召回期间运行实例发生变化，已中止本次合并', {
              detail: 'runtime_changed_during_recall',
            });
          }
          for (const item of step.references.items) {
            if (seenIds.has(item.memoryId)) continue;
            if (item.content.length > remaining) continue;
            seenIds.add(item.memoryId);
            merged.push(item);
            remaining -= item.content.length;
            if (merged.length >= limit) break;
          }
        }
        // 多词逐次查询后执行一次单事务活跃快照对账，剔除查询窗口内已被撤销/替代/冲突/过期的条目
        let finalItems: TeamMemoryReference[] = merged;
        if (queries.length > 1 && merged.length > 0) {
          if (opts.signal?.aborted) {
            throw new TeamMemoryError('cancelled', '团队记忆请求已取消', {
              degraded: true,
              detail: 'aborted',
            });
          }
          const snapStep = await recallWithHealth(
            {
              projectId: resolved.projectId,
              query: '',
              type: opts.type,
              limit: 100,
              offset: 0,
              budget: 32_000,
            },
            opts.signal,
          );
          localDiag = snapStep.diagnosticSnapshot;
          if (firstRuntimeId && snapStep.health.runtimeInstanceId !== firstRuntimeId) {
            throw new TeamMemoryError('instance_mismatch', '快照对账期间运行实例发生变化，已中止', {
              detail: 'runtime_changed_during_reconcile',
            });
          }
          const snapMap = new Map(snapStep.references.items.map((x) => [x.memoryId, x]));
          const nowMs = Date.now();
          const reconciled: TeamMemoryReference[] = [];
          const canLookupGlobal = hasTeamSpaceCapability(cachedCaps, null, 'read');
          for (const candidate of merged) {
            const live = snapMap.get(candidate.memoryId);
            if (live) {
              if (
                live.version === candidate.version &&
                live.status === candidate.status &&
                (!live.validTo || Date.parse(live.validTo) > nowMs)
              ) {
                reconciled.push(live);
              }
              continue;
            }
            // 快照达上限时对授权可查条目补查 detail 确认；单项目授权不探测 global detail，保守丢弃而不影响其他项目条目
            if (
              snapStep.references.items.length >= 100 &&
              (candidate.projectId !== null || canLookupGlobal)
            ) {
              const det = await this.detail(
                {
                  projectId: candidate.projectId,
                  memoryId: candidate.memoryId,
                },
                { signal: opts.signal },
              );
              if (
                det.ok &&
                det.record &&
                det.record.memoryId === candidate.memoryId &&
                det.record.projectId === candidate.projectId &&
                det.record.sensitive !== true &&
                det.record.version === candidate.version &&
                (det.record.status === 'confirmed' || det.record.status === 'provisional_active') &&
                (!det.record.validFrom || Date.parse(det.record.validFrom) <= nowMs + 5_000) &&
                (!det.record.validTo || Date.parse(det.record.validTo) > nowMs)
              ) {
                reconciled.push(candidate);
              }
            }
          }
          finalItems = reconciled;
        }
        return {
          ok: true,
          degraded: false,
          projectId: resolved.projectId,
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          trust: TEAM_MEMORY_TRUST,
          items: finalItems,
          diagnostic: localDiag,
        };
      } catch (err) {
        const tmErr =
          err instanceof TeamMemoryError
            ? err
            : new TeamMemoryError('http_error', String(err));
        const degraded =
          tmErr.degraded ||
          tmErr.code === 'offline' ||
          tmErr.code === 'timeout' ||
          tmErr.code === 'cancelled' ||
          tmErr.code === 'storage_unavailable';
        const errDiag =
          tmErr.code === 'cancelled'
            ? buildDiagnostic(config, {
                state: 'degraded_offline',
                lastErrorCode: 'cancelled',
                lastErrorDetail: tmErr.detail,
                message: tmErr.message,
              })
            : diagnostic;
        return {
          ok: false,
          degraded,
          projectId: resolved.projectId,
          memorySpaceId: TEAM_MEMORY_SPACE_ID,
          trust: TEAM_MEMORY_TRUST,
          items: [],
          diagnostic: errDiag,
          error: {
            code: tmErr.code,
            status: tmErr.status,
            detail: tmErr.detail,
            message: tmErr.message,
          },
        };
      }
    },

    async verifyReferences(deckProjectId, projects, refs, opts = {}) {
      if (refs.length === 0) {
        return {
          ok: true,
          degraded: false,
          validItems: [],
          droppedIds: [],
          reason: null,
          runtimeInstanceId: diagnostic.runtimeInstanceId,
        };
      }
      if (opts.signal?.aborted) {
        return {
          ok: false,
          degraded: true,
          validItems: [],
          droppedIds: refs.map((r) => r.memoryId),
          reason: 'aborted',
          runtimeInstanceId: diagnostic.runtimeInstanceId,
        };
      }
      if (!config.enabled) {
        return {
          ok: false,
          degraded: true,
          validItems: [],
          droppedIds: refs.map((r) => r.memoryId),
          reason: 'team_memory_disabled',
          runtimeInstanceId: null,
        };
      }
      const resolved = resolveTrustedTeamProjectId(deckProjectId, projects, config);
      if (!resolved.ok) {
        return {
          ok: false,
          degraded: true,
          validItems: [],
          droppedIds: refs.map((r) => r.memoryId),
          reason: resolved.reason,
          runtimeInstanceId: diagnostic.runtimeInstanceId,
        };
      }
      try {
        const snapStep = await recallWithHealth(
          {
            projectId: resolved.projectId,
            query: '',
            limit: 100,
            offset: 0,
            budget: 32_000,
          },
          opts.signal,
        );
        const snapshot = snapStep.references;
        const snapMap = new Map(snapshot.items.map((x) => [x.memoryId, x]));
        const nowMs = Date.now();
        const validItems: TeamMemoryReference[] = [];
        const droppedIds: string[] = [];
        const unverifiableGlobalIds: string[] = [];
        const canLookupGlobal = hasTeamSpaceCapability(cachedCaps, null, 'read');
        for (const ref of refs) {
          if (ref.memorySpaceId !== undefined && ref.memorySpaceId !== TEAM_MEMORY_SPACE_ID) {
            droppedIds.push(ref.memoryId);
            continue;
          }
          if (ref.projectId !== null && ref.projectId !== resolved.projectId) {
            droppedIds.push(ref.memoryId);
            continue;
          }
          const live = snapMap.get(ref.memoryId);
          if (
            live &&
            live.memorySpaceId === TEAM_MEMORY_SPACE_ID &&
            live.version === ref.version &&
            live.projectId === ref.projectId &&
            (!live.validTo || Date.parse(live.validTo) > nowMs)
          ) {
            validItems.push(live);
            continue;
          }
          if (snapshot.items.length >= 100) {
            if (ref.projectId === null && !canLookupGlobal) {
              // 单项目授权不越权探测 global detail(null)，保守排除该引用而不影响项目内其他有效记忆
              droppedIds.push(ref.memoryId);
              unverifiableGlobalIds.push(ref.memoryId);
              continue;
            }
            const det = await this.detail(
              {
                projectId: ref.projectId,
                memoryId: ref.memoryId,
              },
              { signal: opts.signal },
            );
            if (
              det.ok &&
              det.record &&
              det.record.memorySpaceId === TEAM_MEMORY_SPACE_ID &&
              det.record.memoryId === ref.memoryId &&
              det.record.projectId === ref.projectId &&
              det.record.sensitive !== true &&
              det.record.version === ref.version &&
              (det.record.status === 'confirmed' || det.record.status === 'provisional_active') &&
              (!det.record.validFrom || Date.parse(det.record.validFrom) <= nowMs + 5_000) &&
              (!det.record.validTo || Date.parse(det.record.validTo) > nowMs)
            ) {
              validItems.push({
                memorySpaceId: det.record.memorySpaceId,
                projectId: det.record.projectId,
                type: det.record.type,
                tier: det.record.tier,
                source: det.record.source,
                status: det.record.status,
                humanConfirmed: det.record.humanConfirmed,
                validTo: det.record.validTo,
                memoryId: det.record.memoryId,
                version: det.record.version,
                content: det.record.content,
              });
              continue;
            }
          }
          droppedIds.push(ref.memoryId);
        }
        return {
          ok: droppedIds.length === 0,
          degraded: false,
          validItems,
          droppedIds,
          ...(unverifiableGlobalIds.length > 0 ? { unverifiableGlobalIds } : {}),
          reason: droppedIds.length > 0 ? 'references_invalidated' : null,
          runtimeInstanceId: snapStep.health.runtimeInstanceId,
        };
      } catch (err) {
        const tmErr =
          err instanceof TeamMemoryError ? err : new TeamMemoryError('http_error', String(err));
        return {
          ok: false,
          degraded: true,
          validItems: [],
          droppedIds: refs.map((r) => r.memoryId),
          reason: tmErr.detail,
          runtimeInstanceId: diagnostic.runtimeInstanceId,
        };
      }
    },

    getDiagnosticStatus() {
      return diagnostic;
    },

    async close() {
      cachedCaps = null;
      cachedCapsRuntimeId = null;
      await transport?.close();
    },
  };
}

// 独立写入适配器：必须显式开启 writeEnabled 且单独传入 writeToken，禁止自批字段
function createWriteAdapter(
  config: TeamMemoryRuntimeConfig,
  transport: TeamMemoryTransport,
): TeamMemoryWriteAdapter {
  return {
    async propose(input) {
      if (!config.writeEnabled || !config.writeToken) {
        throw new TeamMemoryError('write_disabled', '团队记忆写入适配器未显式开启', {
          status: 403,
          detail: 'write_disabled',
        });
      }
      const rawInput = input as unknown as Record<string, unknown>;
      for (const forbiddenKey of FORBIDDEN_PROPOSAL_FIELDS) {
        if (forbiddenKey in rawInput && rawInput[forbiddenKey] !== undefined) {
          throw new TeamMemoryError(
            'invalid_request',
            `提议不允许提交服务端控制或自批字段: ${forbiddenKey}`,
            { status: 422, detail: 'invalid_request' },
          );
        }
      }
      const source = input.source ?? 'inference';
      const evidenceRefs = input.evidenceRefs ?? [];
      if (source === 'engineering_evidence' && evidenceRefs.length === 0) {
        throw new TeamMemoryError(
          'invalid_request',
          'engineering_evidence 提议必须提供非空 evidenceRefs',
          { status: 422, detail: 'invalid_request' },
        );
      }

      const payload: Record<string, unknown> = {
        memorySpaceId: TEAM_MEMORY_SPACE_ID,
        projectId: input.projectId,
        requestId: input.requestId,
        type: input.type,
        content: input.content,
        source,
        sourceAgent: input.sourceAgent?.trim() || config.sourceAgent,
        sourceModel: input.sourceModel !== undefined ? input.sourceModel : config.sourceModel,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
        ...(input.sourceThreadId !== undefined ? { sourceThreadId: input.sourceThreadId } : {}),
        evidenceRefs,
        sensitive: input.sensitive ?? false,
        ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
        ...(input.validTo !== undefined ? { validTo: input.validTo } : {}),
        ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      };

      const res = await transport.call<unknown>('propose', payload);
      return validateMemoryRecord(res.data, {
        mode: 'propose',
        expectedProjectId: input.projectId,
      });
    },
    async close() {
      await transport.close();
    },
  };
}

// 创建统一的 Team Memory 服务（默认只读；写入适配器独立凭证且显式开启）
export function createTeamMemoryService(
  config: TeamMemoryRuntimeConfig,
  baseEnv: NodeJS.ProcessEnv = process.env,
): TeamMemoryService {
  const processManager = new TeamMemoryProcessManager(config, baseEnv);

  const readTransport =
    config.enabled && config.readToken
      ? config.protocol === 'mcp'
        ? createMcpStdioTransport(
            config,
            processManager,
            config.readToken,
            READ_MCP_TOOL_ALLOWLIST,
            baseEnv,
          )
        : createHttpTransport(config, processManager, config.readToken)
      : null;

  const reader = createReadAdapter(config, processManager, readTransport);

  const writeTransport =
    config.enabled && config.writeEnabled && config.writeToken
      ? config.protocol === 'mcp'
        ? createMcpStdioTransport(
            config,
            processManager,
            config.writeToken,
            WRITE_MCP_TOOL_ALLOWLIST,
            baseEnv,
          )
        : createHttpTransport(config, processManager, config.writeToken)
      : null;

  const writer = writeTransport ? createWriteAdapter(config, writeTransport) : null;

  return {
    config,
    processManager,
    reader,
    writer,
    getDiagnosticStatus() {
      return reader.getDiagnosticStatus();
    },
    async close() {
      await reader.close();
      await writer?.close();
      await processManager.stop();
    },
  };
}
