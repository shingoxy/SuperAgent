import fs from 'node:fs';
import path from 'node:path';
import { recordIoMetric } from './io-metrics.js';
import { sanitizeTeamMemoryUserConfig } from './team-memory-config.js';
import type { TeamMemoryUserConfig } from './team-memory-types.js';
import type {
  AuditorCleanupPolicy,
  AutoAuditPolicy,
  DeckThemeMode,
  DeckUserSettings,
  MemoryConsentStatus,
  ResolvedPaths,
  RoleModelSettings,
} from './types.js';

export const DEFAULT_ROLE_MODELS: RoleModelSettings = {
  superagent: 'pro',
  worker: 'flash',
  auditor: 'pro',
};

export const DEFAULT_AUTO_AUDIT_POLICY: AutoAuditPolicy = 'risk_based';
export const DEFAULT_MAX_AUTO_AUDITS_PER_HOUR = 8;
export const DEFAULT_MAX_AUTO_REVISE_ROUNDS = 2;
export const DEFAULT_THEME_MODE: DeckThemeMode = 'system';

interface PersistedSettingsFile {
  autoTextSummary?: boolean;
  summaryEnabledAt?: string | null;
  summaryModel?: string;
  visualAuditModel?: string | null;
  autoVisualAuditForTickets?: boolean;
  autoAuditProjectDirectTickets?: boolean;
  authorizedMediaDirs?: string[];
  memoryConsent?: MemoryConsentStatus;
  memoryConsentAt?: string | null;
  memoryStorageDir?: string | null;
  masterConversationId?: string | null;
  autoLlmAudit?: boolean;
  autoAuditPolicy?: AutoAuditPolicy;
  maxAutoAuditsPerHour?: number;
  watcherEnabled?: boolean;
  auditorCleanupPolicy?: AuditorCleanupPolicy;
  maxAutoReviseRounds?: number;
  themeMode?: DeckThemeMode;
  models?: Partial<RoleModelSettings>;
  teamMemory?: TeamMemoryUserConfig;
}

export interface SaveDeckSettingsPatch {
  readonly autoTextSummary?: boolean;
  readonly summaryModel?: string;
  readonly visualAuditModel?: string | null;
  readonly autoVisualAuditForTickets?: boolean;
  readonly autoAuditProjectDirectTickets?: boolean;
  readonly authorizedMediaDirs?: readonly string[];
  readonly memoryConsent?: MemoryConsentStatus;
  readonly memoryConsentAt?: string | null;
  readonly memoryStorageDir?: string | null;
  readonly masterConversationId?: string | null;
  readonly autoLlmAudit?: boolean;
  readonly autoAuditPolicy?: AutoAuditPolicy;
  readonly maxAutoAuditsPerHour?: number;
  readonly watcherEnabled?: boolean;
  readonly auditorCleanupPolicy?: AuditorCleanupPolicy;
  readonly maxAutoReviseRounds?: number;
  readonly themeMode?: DeckThemeMode;
  readonly models?: Partial<RoleModelSettings>;
  readonly teamMemory?: TeamMemoryUserConfig;
}

export function getSettingsFilePath(dataDir: string): string {
  return path.join(dataDir, 'settings.json');
}

function normalizeModelId(raw: unknown, fallback: string): string {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
}

function normalizeCleanupPolicy(raw: unknown): AuditorCleanupPolicy {
  return raw === 'archive_only' || raw === 'off' ? raw : 'archive_then_delete';
}

function normalizeThemeMode(raw: unknown): DeckThemeMode {
  return raw === 'ice' || raw === 'space' || raw === 'aurora' ? raw : DEFAULT_THEME_MODE;
}

function normalizeAuthorizedMediaDirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || /^[\\/]{2}/.test(trimmed)) continue;
    const resolved = path.resolve(trimmed);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeAutoAuditPolicy(rawPolicy: unknown, legacyAutoLlmAudit: unknown): AutoAuditPolicy {
  if (rawPolicy === 'risk_based' || rawPolicy === 'off' || rawPolicy === 'all_code_changes') {
    return rawPolicy;
  }
  return legacyAutoLlmAudit === false ? 'off' : DEFAULT_AUTO_AUDIT_POLICY;
}

function normalizeMaxAutoAudits(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_AUTO_AUDITS_PER_HOUR;
  }
  return Math.max(1, Math.min(100, Math.round(raw)));
}

function normalizeMaxAutoReviseRounds(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_MAX_AUTO_REVISE_ROUNDS;
  }
  return Math.max(1, Math.min(5, Math.round(raw)));
}

function computeActiveDbPath(defaultDbPath: string, storageDir: string | null): string {
  if (!storageDir) return defaultDbPath;
  return path.join(storageDir, 'superagent.db');
}

const settingsCache = new Map<
  string,
  { readonly sig: string; readonly defaultDbPath: string; readonly settings: DeckUserSettings }
>();

function statSettingsSig(settingsPath: string): string {
  try {
    const st = fs.statSync(settingsPath);
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'missing';
  }
}

// 读取用户授权状态、自定义 Memory 存储目录及三角色默认模型配置（缺省 fail-open，命中 stat 未变时复用缓存）
export function loadDeckSettings(paths: ResolvedPaths): DeckUserSettings {
  const settingsPath = getSettingsFilePath(paths.dataDir);
  const sig = statSettingsSig(settingsPath);
  const cached = settingsCache.get(settingsPath);
  if (cached && cached.sig === sig && cached.defaultDbPath === paths.superagentDbPath) {
    recordIoMetric('settingsCacheHits');
    return cached.settings;
  }

  let raw: PersistedSettingsFile = {};
  if (sig !== 'missing') {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed as PersistedSettingsFile;
      }
    } catch {
      raw = {};
    }
  }

  const consent: MemoryConsentStatus =
    raw.memoryConsent === 'granted' || raw.memoryConsent === 'declined'
      ? raw.memoryConsent
      : 'pending';
  const consentAt =
    typeof raw.memoryConsentAt === 'string' && raw.memoryConsentAt.trim()
      ? raw.memoryConsentAt.trim()
      : null;
  const storageDir =
    typeof raw.memoryStorageDir === 'string' && raw.memoryStorageDir.trim()
      ? path.resolve(raw.memoryStorageDir.trim())
      : null;
  const masterConversationId =
    typeof raw.masterConversationId === 'string' && raw.masterConversationId.trim()
      ? raw.masterConversationId.trim()
      : null;
  const autoAuditPolicy = normalizeAutoAuditPolicy(raw.autoAuditPolicy, raw.autoLlmAudit);
  const autoLlmAudit = autoAuditPolicy !== 'off';
  const maxAutoAuditsPerHour = normalizeMaxAutoAudits(raw.maxAutoAuditsPerHour);
  const watcherEnabled = raw.watcherEnabled === false ? false : true;
  const auditorCleanupPolicy = normalizeCleanupPolicy(raw.auditorCleanupPolicy);
  const maxAutoReviseRounds = normalizeMaxAutoReviseRounds(raw.maxAutoReviseRounds);
  const themeMode = normalizeThemeMode(raw.themeMode);
  const models: RoleModelSettings = {
    superagent: normalizeModelId(raw.models?.superagent, DEFAULT_ROLE_MODELS.superagent),
    worker: normalizeModelId(raw.models?.worker, DEFAULT_ROLE_MODELS.worker),
    auditor: normalizeModelId(raw.models?.auditor, DEFAULT_ROLE_MODELS.auditor),
  };

  const autoTextSummary = raw.autoTextSummary === false ? false : true;
  const visualAuditModel =
    typeof raw.visualAuditModel === 'string' && raw.visualAuditModel.trim()
      ? raw.visualAuditModel.trim()
      : null;
  const autoVisualAuditForTickets = raw.autoVisualAuditForTickets === false ? false : true;
  const autoAuditProjectDirectTickets = raw.autoAuditProjectDirectTickets === true;
  const authorizedMediaDirs = normalizeAuthorizedMediaDirs(raw.authorizedMediaDirs);
  const teamMemory = sanitizeTeamMemoryUserConfig(raw.teamMemory);
  const resolved: DeckUserSettings = {
    autoTextSummary,
    summaryEnabledAt: autoTextSummary && typeof raw.summaryEnabledAt === 'string' ? raw.summaryEnabledAt : null,
    summaryModel: normalizeModelId(raw.summaryModel, 'flash'),
    visualAuditModel,
    autoVisualAuditForTickets,
    autoAuditProjectDirectTickets,
    authorizedMediaDirs,
    memoryConsent: consent,
    memoryConsentAt: consentAt,
    memoryStorageDir: storageDir,
    activeDbPath: computeActiveDbPath(paths.superagentDbPath, storageDir),
    defaultDbPath: paths.superagentDbPath,
    masterConversationId,
    autoLlmAudit,
    autoAuditPolicy,
    maxAutoAuditsPerHour,
    watcherEnabled,
    auditorCleanupPolicy,
    maxAutoReviseRounds,
    themeMode,
    models,
    ...(teamMemory ? { teamMemory } : {}),
  };
  if (settingsCache.size >= 32) {
    const oldest = settingsCache.keys().next().value;
    if (oldest) settingsCache.delete(oldest);
  }
  settingsCache.set(settingsPath, {
    sig,
    defaultDbPath: paths.superagentDbPath,
    settings: resolved,
  });
  return resolved;
}

// 校验并持久化 settings.json（空字符串存储目录表示还原默认插件数据目录）
export function saveDeckSettings(
  paths: ResolvedPaths,
  patch: SaveDeckSettingsPatch,
  persist = true,
): DeckUserSettings {
  const current = loadDeckSettings(paths);

  let nextStorageDir = current.memoryStorageDir;
  if (patch.memoryStorageDir !== undefined) {
    if (patch.memoryStorageDir === null || !patch.memoryStorageDir.trim()) {
      nextStorageDir = null;
    } else {
      const trimmed = patch.memoryStorageDir.trim();
      if (!path.isAbsolute(trimmed)) {
        throw new Error(`记忆存储目录必须是绝对路径: ${trimmed}`);
      }
      const resolved = path.resolve(trimmed);
      fs.mkdirSync(resolved, { recursive: true });
      nextStorageDir = resolved;
    }
  }

  const nextConsent = patch.memoryConsent ?? current.memoryConsent;
  const nextConsentAt =
    patch.memoryConsentAt !== undefined
      ? patch.memoryConsentAt
      : patch.memoryConsent && patch.memoryConsent !== current.memoryConsent
        ? new Date().toISOString()
        : current.memoryConsentAt;

  const nextModels: RoleModelSettings = {
    superagent: normalizeModelId(patch.models?.superagent, current.models.superagent),
    worker: normalizeModelId(patch.models?.worker, current.models.worker),
    auditor: normalizeModelId(patch.models?.auditor, current.models.auditor),
  };

  const nextMasterConvId =
    patch.masterConversationId !== undefined
      ? typeof patch.masterConversationId === 'string' && patch.masterConversationId.trim()
        ? patch.masterConversationId.trim()
        : null
      : current.masterConversationId ?? null;
  const currentPolicy = current.autoAuditPolicy ?? (current.autoLlmAudit === false ? 'off' : DEFAULT_AUTO_AUDIT_POLICY);
  const nextAuditPolicy: AutoAuditPolicy =
    patch.autoAuditPolicy === 'risk_based' ||
    patch.autoAuditPolicy === 'off' ||
    patch.autoAuditPolicy === 'all_code_changes'
      ? patch.autoAuditPolicy
      : typeof patch.autoLlmAudit === 'boolean'
        ? patch.autoLlmAudit
          ? currentPolicy === 'off'
            ? DEFAULT_AUTO_AUDIT_POLICY
            : currentPolicy
          : 'off'
        : currentPolicy;
  const nextAutoLlmAudit = nextAuditPolicy !== 'off';
  const nextMaxAutoAudits =
    patch.maxAutoAuditsPerHour !== undefined
      ? normalizeMaxAutoAudits(patch.maxAutoAuditsPerHour)
      : normalizeMaxAutoAudits(current.maxAutoAuditsPerHour);
  const nextWatcherEnabled =
    typeof patch.watcherEnabled === 'boolean'
      ? patch.watcherEnabled
      : current.watcherEnabled !== false;
  const nextCleanupPolicy =
    patch.auditorCleanupPolicy !== undefined
      ? normalizeCleanupPolicy(patch.auditorCleanupPolicy)
      : normalizeCleanupPolicy(current.auditorCleanupPolicy);
  const nextMaxAutoReviseRounds =
    patch.maxAutoReviseRounds !== undefined
      ? normalizeMaxAutoReviseRounds(patch.maxAutoReviseRounds)
      : normalizeMaxAutoReviseRounds(current.maxAutoReviseRounds);
  const nextThemeMode =
    patch.themeMode !== undefined
      ? normalizeThemeMode(patch.themeMode)
      : normalizeThemeMode(current.themeMode);

  const autoTextSummary = patch.autoTextSummary ?? current.autoTextSummary ?? true;
  const visualAuditModel =
    patch.visualAuditModel !== undefined
      ? (typeof patch.visualAuditModel === 'string' && patch.visualAuditModel.trim()
          ? patch.visualAuditModel.trim()
          : null)
      : (current.visualAuditModel ?? null);
  const autoVisualAuditForTickets =
    typeof patch.autoVisualAuditForTickets === 'boolean'
      ? patch.autoVisualAuditForTickets
      : (current.autoVisualAuditForTickets ?? true);
  const autoAuditProjectDirectTickets =
    typeof patch.autoAuditProjectDirectTickets === 'boolean'
      ? patch.autoAuditProjectDirectTickets
      : (current.autoAuditProjectDirectTickets ?? false);
  const authorizedMediaDirs =
    patch.authorizedMediaDirs !== undefined
      ? normalizeAuthorizedMediaDirs(patch.authorizedMediaDirs)
      : normalizeAuthorizedMediaDirs(current.authorizedMediaDirs);
  const nextTeamMemory =
    patch.teamMemory !== undefined
      ? sanitizeTeamMemoryUserConfig(patch.teamMemory)
      : sanitizeTeamMemoryUserConfig(current.teamMemory);
  const summarySettings = {
    autoTextSummary,
    summaryEnabledAt: autoTextSummary ? current.summaryEnabledAt ?? new Date().toISOString() : null,
    summaryModel: normalizeModelId(patch.summaryModel, current.summaryModel || 'flash'),
    visualAuditModel,
    autoVisualAuditForTickets,
    autoAuditProjectDirectTickets,
    authorizedMediaDirs,
  };
  const toPersist: PersistedSettingsFile = {
    ...summarySettings,
    memoryConsent: nextConsent,
    memoryConsentAt: nextConsentAt,
    memoryStorageDir: nextStorageDir,
    masterConversationId: nextMasterConvId,
    autoLlmAudit: nextAutoLlmAudit,
    autoAuditPolicy: nextAuditPolicy,
    maxAutoAuditsPerHour: nextMaxAutoAudits,
    watcherEnabled: nextWatcherEnabled,
    auditorCleanupPolicy: nextCleanupPolicy,
    maxAutoReviseRounds: nextMaxAutoReviseRounds,
    themeMode: nextThemeMode,
    models: nextModels,
    ...(nextTeamMemory ? { teamMemory: nextTeamMemory } : {}),
  };

  const nextSettings: DeckUserSettings = {
    ...summarySettings,
    memoryConsent: nextConsent,
    memoryConsentAt: nextConsentAt,
    memoryStorageDir: nextStorageDir,
    activeDbPath: computeActiveDbPath(paths.superagentDbPath, nextStorageDir),
    defaultDbPath: paths.superagentDbPath,
    masterConversationId: nextMasterConvId,
    autoLlmAudit: nextAutoLlmAudit,
    autoAuditPolicy: nextAuditPolicy,
    maxAutoAuditsPerHour: nextMaxAutoAudits,
    watcherEnabled: nextWatcherEnabled,
    auditorCleanupPolicy: nextCleanupPolicy,
    maxAutoReviseRounds: nextMaxAutoReviseRounds,
    themeMode: nextThemeMode,
    models: nextModels,
    ...(nextTeamMemory ? { teamMemory: nextTeamMemory } : {}),
  };

  fs.mkdirSync(paths.dataDir, { recursive: true });
  if (persist) {
    const target = getSettingsFilePath(paths.dataDir);
    const tmp = target + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(toPersist, null, 2), 'utf8');
    fs.renameSync(tmp, target);
    settingsCache.set(target, {
      sig: statSettingsSig(target),
      defaultDbPath: paths.superagentDbPath,
      settings: nextSettings,
    });
  }

  return nextSettings;
}

export function isSameFsPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}
