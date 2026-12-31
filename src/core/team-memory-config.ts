import fs from 'node:fs';
import path from 'node:path';
import type { DeckUserSettings, ProjectInfo } from './types.js';
import {
  TEAM_MEMORY_DEFAULT_PORT,
  TEAM_MEMORY_DEFAULT_STARTUP_TIMEOUT_MS,
  TEAM_MEMORY_DEFAULT_TIMEOUT_MS,
  TEAM_MEMORY_NAME_RE,
  TEAM_MEMORY_SPACE_ID,
  type TeamMemoryCapability,
  type TeamMemoryClientCapabilities,
  type TeamMemoryProtocol,
  type TeamMemoryRuntimeConfig,
  type TeamMemoryRuntimeOverrides,
  type TeamMemoryUserConfig,
} from './team-memory-types.js';

const FORBIDDEN_PERSISTED_KEYS = new Set([
  'token',
  'readToken',
  'writeToken',
  'readTokenFile',
  'writeTokenFile',
  'bearer',
  'authorization',
  'TEAM_TOKEN',
  'ZERO_API_TOKEN',
  'allowLocalStart',
  'pythonExecutable',
  'pythonPath',
  'teamRoot',
  'writeEnabled',
  'pinnedRuntimeInstanceId',
]);

// 检查 UI 设置接口传入的 teamMemory 补丁是否触碰特权/秘密字段或受控锁定的端点
export function findForbiddenUiTeamMemoryFields(
  raw: unknown,
  endpointLocked: boolean,
): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const src = raw as Record<string, unknown>;
  const violations: string[] = [];
  for (const key of Object.keys(src)) {
    if (FORBIDDEN_PERSISTED_KEYS.has(key) && src[key] !== undefined) {
      violations.push(key);
    }
  }
  if (endpointLocked) {
    if (src.port !== undefined) violations.push('port (endpoint locked)');
    if (src.instanceId !== undefined) violations.push('instanceId (endpoint locked)');
  }
  return violations;
}

function readTokenFromAbsoluteFile(filePathRaw: string | undefined): string | null {
  const filePath = normalizeAbsoluteDir(filePathRaw);
  if (!filePath) return null;
  try {
    const content = fs.readFileSync(filePath, 'utf8').trim();
    return content.length > 0 ? content : null;
  } catch {
    return null;
  }
}

function normalizeOptionalString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizePort(raw: unknown): number | undefined {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof num !== 'number' || !Number.isInteger(num) || num < 1 || num > 65535) {
    return undefined;
  }
  return num;
}

function normalizePositiveInt(raw: unknown, min: number, max: number): number | undefined {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  if (typeof num !== 'number' || !Number.isFinite(num)) return undefined;
  const int = Math.round(num);
  if (int < min || int > max) return undefined;
  return int;
}

function normalizeProtocol(raw: unknown): TeamMemoryProtocol | undefined {
  return raw === 'http' || raw === 'mcp' ? raw : undefined;
}

function normalizeProjectMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const k = key.trim();
    const v = typeof value === 'string' ? value.trim() : '';
    if (!k || !TEAM_MEMORY_NAME_RE.test(v)) continue;
    out[k] = v;
  }
  return out;
}

function normalizeAbsoluteDir(raw: unknown): string | undefined {
  const val = normalizeOptionalString(raw);
  if (!val || !path.isAbsolute(val)) return undefined;
  return path.resolve(val);
}

// 清洗可持久化的非秘密/非特权团队记忆配置，显式剔除令牌、执行路径、根目录与写权限开关
export function sanitizeTeamMemoryUserConfig(raw: unknown): TeamMemoryUserConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const cleaned: Record<string, unknown> = {};

  if (typeof src.enabled === 'boolean') cleaned.enabled = src.enabled;
  const protocol = normalizeProtocol(src.protocol);
  if (protocol) cleaned.protocol = protocol;
  const port = normalizePort(src.port);
  if (port !== undefined) cleaned.port = port;
  const instanceId = normalizeOptionalString(src.instanceId);
  if (instanceId && /^[a-f0-9]{16,128}$/i.test(instanceId)) {
    cleaned.instanceId = instanceId;
  }
  const projectMap = normalizeProjectMap(src.projectMap);
  if (projectMap) cleaned.projectMap = projectMap;
  if (typeof src.requireExplicitProjectMap === 'boolean') {
    cleaned.requireExplicitProjectMap = src.requireExplicitProjectMap;
  }
  const sourceAgent = normalizeOptionalString(src.sourceAgent);
  if (sourceAgent && sourceAgent.length <= 512) cleaned.sourceAgent = sourceAgent;
  const sourceModel = normalizeOptionalString(src.sourceModel);
  if (sourceModel && sourceModel.length <= 512) cleaned.sourceModel = sourceModel;
  const timeoutMs = normalizePositiveInt(src.timeoutMs, 100, 30_000);
  if (timeoutMs !== undefined) cleaned.timeoutMs = timeoutMs;
  const startupTimeoutMs = normalizePositiveInt(src.startupTimeoutMs, 500, 60_000);
  if (startupTimeoutMs !== undefined) cleaned.startupTimeoutMs = startupTimeoutMs;

  return Object.keys(cleaned).length > 0 ? (cleaned as TeamMemoryUserConfig) : undefined;
}

function parseEnvProjectMap(raw: string | undefined): Record<string, string> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    return normalizeProjectMap(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

// 合并 settings 非秘密配置、受控进程环境与内存覆写；绝不读取 ZERO_HOME/ZERO_API_URL/ZERO_API_TOKEN
export function loadTeamMemoryRuntimeConfig(
  settings: DeckUserSettings,
  env: NodeJS.ProcessEnv = process.env,
  overrides: TeamMemoryRuntimeOverrides = {},
): TeamMemoryRuntimeConfig {
  const persisted = sanitizeTeamMemoryUserConfig(settings.teamMemory) ?? {};
  const overrideClean = sanitizeTeamMemoryUserConfig(overrides) ?? {};

  const envEnabled =
    env.SUPERAGENT_TEAM_MEMORY_ENABLED === 'true'
      ? true
      : env.SUPERAGENT_TEAM_MEMORY_ENABLED === 'false'
        ? false
        : undefined;
  const envProtocol = normalizeProtocol(env.SUPERAGENT_TEAM_MEMORY_PROTOCOL);
  const envPort = normalizePort(env.SUPERAGENT_TEAM_MEMORY_PORT);
  const envInstanceId = normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_INSTANCE_ID);
  const envPinnedRuntimeId = normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_RUNTIME_INSTANCE_ID);
  const envAllowLocalStart =
    env.SUPERAGENT_TEAM_MEMORY_ALLOW_LOCAL_START === 'true'
      ? true
      : env.SUPERAGENT_TEAM_MEMORY_ALLOW_LOCAL_START === 'false'
        ? false
        : undefined;
  const envPythonExecutable = normalizeAbsoluteDir(env.SUPERAGENT_TEAM_MEMORY_PYTHON);
  const envPythonPath = normalizeAbsoluteDir(env.SUPERAGENT_TEAM_MEMORY_PYTHONPATH);
  const envTeamRoot = normalizeAbsoluteDir(env.SUPERAGENT_TEAM_MEMORY_ROOT);
  const envProjectMap = parseEnvProjectMap(env.SUPERAGENT_TEAM_MEMORY_PROJECT_MAP);
  const envRequireExplicit =
    env.SUPERAGENT_TEAM_MEMORY_REQUIRE_EXPLICIT_PROJECT_MAP === 'true'
      ? true
      : env.SUPERAGENT_TEAM_MEMORY_REQUIRE_EXPLICIT_PROJECT_MAP === 'false'
        ? false
        : undefined;
  const envSourceAgent = normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_SOURCE_AGENT);
  const envSourceModel = normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_SOURCE_MODEL);
  const envTimeoutMs = normalizePositiveInt(env.SUPERAGENT_TEAM_MEMORY_TIMEOUT_MS, 100, 30_000);
  const envStartupTimeoutMs = normalizePositiveInt(
    env.SUPERAGENT_TEAM_MEMORY_STARTUP_TIMEOUT_MS,
    500,
    60_000,
  );
  const envWriteEnabled =
    env.SUPERAGENT_TEAM_MEMORY_WRITE_ENABLED === 'true'
      ? true
      : env.SUPERAGENT_TEAM_MEMORY_WRITE_ENABLED === 'false'
        ? false
        : undefined;

  const mergedProjectMap: Record<string, string> = {
    ...(persisted.projectMap ?? {}),
    ...(envProjectMap ?? {}),
    ...(overrideClean.projectMap ?? {}),
  };

  const readToken =
    normalizeOptionalString(overrides.readToken) ??
    normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_READ_TOKEN) ??
    readTokenFromAbsoluteFile(env.SUPERAGENT_TEAM_MEMORY_READ_TOKEN_FILE) ??
    null;
  const writeToken =
    normalizeOptionalString(overrides.writeToken) ??
    normalizeOptionalString(env.SUPERAGENT_TEAM_MEMORY_WRITE_TOKEN) ??
    readTokenFromAbsoluteFile(env.SUPERAGENT_TEAM_MEMORY_WRITE_TOKEN_FILE) ??
    null;

  const overridePort = normalizePort(overrides.port);
  const overrideInstanceId = normalizeOptionalString(overrides.instanceId);
  const endpointLocked = Boolean(
    overridePort !== undefined ||
      overrideInstanceId !== undefined ||
      envPort !== undefined ||
      envInstanceId !== undefined,
  );
  const overrideAllowLocalStart =
    typeof overrides.allowLocalStart === 'boolean' ? overrides.allowLocalStart : undefined;
  const overridePythonExe = normalizeAbsoluteDir(overrides.pythonExecutable);
  const overridePythonPath = normalizeAbsoluteDir(overrides.pythonPath);
  const overrideTeamRoot = normalizeAbsoluteDir(overrides.teamRoot);
  const overrideWriteEnabled =
    typeof overrides.writeEnabled === 'boolean' ? overrides.writeEnabled : undefined;
  const overridePinnedRuntimeId = normalizeOptionalString(overrides.pinnedRuntimeInstanceId);

  return {
    enabled: overrideClean.enabled ?? envEnabled ?? persisted.enabled ?? false,
    protocol: overrideClean.protocol ?? envProtocol ?? persisted.protocol ?? 'http',
    port: overridePort ?? envPort ?? persisted.port ?? TEAM_MEMORY_DEFAULT_PORT,
    instanceId: overrideInstanceId ?? envInstanceId ?? persisted.instanceId ?? null,
    pinnedRuntimeInstanceId: overridePinnedRuntimeId ?? envPinnedRuntimeId ?? null,
    endpointLocked,
    allowLocalStart: overrideAllowLocalStart ?? envAllowLocalStart ?? false,
    pythonExecutable: overridePythonExe ?? envPythonExecutable ?? null,
    pythonPath: overridePythonPath ?? envPythonPath ?? null,
    teamRoot: overrideTeamRoot ?? envTeamRoot ?? null,
    projectMap: mergedProjectMap,
    requireExplicitProjectMap:
      overrideClean.requireExplicitProjectMap ??
      envRequireExplicit ??
      persisted.requireExplicitProjectMap ??
      true,
    sourceAgent:
      overrideClean.sourceAgent ?? envSourceAgent ?? persisted.sourceAgent ?? 'zhiqiu',
    sourceModel:
      overrideClean.sourceModel ?? envSourceModel ?? persisted.sourceModel ?? null,
    timeoutMs:
      overrideClean.timeoutMs ?? envTimeoutMs ?? persisted.timeoutMs ?? TEAM_MEMORY_DEFAULT_TIMEOUT_MS,
    startupTimeoutMs:
      overrideClean.startupTimeoutMs ??
      envStartupTimeoutMs ??
      persisted.startupTimeoutMs ??
      TEAM_MEMORY_DEFAULT_STARTUP_TIMEOUT_MS,
    writeEnabled: overrideWriteEnabled ?? envWriteEnabled ?? false,
    readToken,
    writeToken,
  };
}

export type TrustedProjectResolution =
  | { readonly ok: true; readonly projectId: string; readonly deckProjectId: string }
  | { readonly ok: false; readonly reason: 'missing_project_mapping'; readonly message: string };

// 仅从 Deck 可信工程配置解析团队记忆 projectId，缺失映射时停止召回，严禁静默改查 global
export function resolveTrustedTeamProjectId(
  deckProjectId: string | null | undefined,
  projects: readonly ProjectInfo[],
  config: Pick<TeamMemoryRuntimeConfig, 'projectMap' | 'requireExplicitProjectMap'>,
): TrustedProjectResolution {
  const id = deckProjectId?.trim() ?? '';
  if (!id || id === 'global' || id === 'outside-of-project') {
    return {
      ok: false,
      reason: 'missing_project_mapping',
      message: '缺少可信项目 ID，已停止团队项目召回（禁止静默改查 global）',
    };
  }

  const matched = projects.find((p) => p.id === id && !p.isSystem && !p.isOutsideProject);
  if (!matched) {
    return {
      ok: false,
      reason: 'missing_project_mapping',
      message: `项目 ${id} 不在 Deck 可信工程列表中，已停止团队项目召回`,
    };
  }

  const mapped = config.projectMap[id];
  if (mapped) {
    if (!TEAM_MEMORY_NAME_RE.test(mapped)) {
      return {
        ok: false,
        reason: 'missing_project_mapping',
        message: `项目 ${id} 的团队记忆映射名不合法`,
      };
    }
    return { ok: true, projectId: mapped, deckProjectId: id };
  }

  if (config.requireExplicitProjectMap) {
    return {
      ok: false,
      reason: 'missing_project_mapping',
      message: `项目 ${id} 缺少显式 teamMemory.projectMap 映射，已停止团队项目召回（禁止静默改查 global）`,
    };
  }

  if (!TEAM_MEMORY_NAME_RE.test(id)) {
    return {
      ok: false,
      reason: 'missing_project_mapping',
      message: `项目 ${id} 格式不满足团队记忆 projectId 约束`,
    };
  }

  return { ok: true, projectId: id, deckProjectId: id };
}

// 依据服务端返回的 SpaceGrant 核对 antigravity 空间与目标项目/能力授权
export function hasTeamSpaceCapability(
  caps: TeamMemoryClientCapabilities | null | undefined,
  projectId: string | null,
  right: TeamMemoryCapability,
): boolean {
  if (!caps) return false;
  return caps.grants.some(
    (grant) =>
      grant.spaceId === TEAM_MEMORY_SPACE_ID &&
      grant.capabilities.includes(right) &&
      (grant.projectScope === '*' ||
        (projectId !== null && grant.projectScope.includes(projectId))),
  );
}

// 导出可供前端展示的非秘密/非特权运行时生效配置（含受控环境变量合并结果，绝不含令牌或执行路径）
export function toPublicTeamMemoryConfig(
  config: TeamMemoryRuntimeConfig,
): TeamMemoryUserConfig {
  return {
    enabled: config.enabled,
    protocol: config.protocol,
    port: config.port,
    ...(config.instanceId ? { instanceId: config.instanceId } : {}),
    projectMap: { ...config.projectMap },
    requireExplicitProjectMap: config.requireExplicitProjectMap,
  };
}
