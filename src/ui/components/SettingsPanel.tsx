import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  TeamMemoryDiagnosticStatus,
  TeamMemoryProtocol,
  TeamMemoryUserConfig,
} from '../../core/team-memory-types.js';
import type {
  AuditorCleanupPolicy,
  AutoAuditPolicy,
  BridgeDeliveryRecord,
  BridgeDeliveryStatus,
  DeckBridgeStatus,
  DeckThemeMode,
  DeckUserSettings,
  MemoryConsentStatus,
  MemoryStats,
  ModelOption,
  RoleModelSettings,
  WatcherPolicy,
} from '../../core/types.js';
import type {
  UiBridgeControlInput,
  UiBridgeControlResult,
  UiSettingsControlInput,
} from '../bridge.js';

export interface MemoryConsentBannerProps {
  readonly settings: DeckUserSettings;
  readonly busy: boolean;
  readonly onSubmit: (params: UiSettingsControlInput) => Promise<void>;
}

// 首次打开 Deck 时的记忆授权引导卡：先征得同意并允许自选存储盘符（避开 C 盘空间限制），再扫描全部项目与历史会话
export const MemoryConsentBanner: React.FC<MemoryConsentBannerProps> = ({
  settings,
  busy,
  onSubmit,
}) => {
  const [storageDir, setStorageDir] = useState(settings.memoryStorageDir ?? '');
  const [includeCodex, setIncludeCodex] = useState(true);

  useEffect(() => {
    setStorageDir(settings.memoryStorageDir ?? '');
  }, [settings.memoryStorageDir]);

  return (
    <section
      className="consent-banner"
      data-testid="memory-consent-banner"
      aria-label="首次开启长期记忆授权"
    >
      <div className="consent-head">
        <strong>🧠 授权 SuperAgent 扫描全部项目与对话生成长期记忆？</strong>
        <span className="stamp st-amber">首次初始化</span>
      </div>
      <p className="card-meta" style={{ margin: '4px 0 8px' }}>
        同意后 SuperAgent 将只读扫描本机所有项目文件夹、历史会话标题/摘要及 Codex 历史档案，用于精准识别跨项目指令与历史记忆。默认落在用户目录（C 盘），建议下方指定到 D/E 盘目录：
      </p>
      <div className="consent-row">
        <input
          type="text"
          className="composer-input"
          data-testid="consent-storage-dir-input"
          aria-label="记忆存储目录"
          placeholder={`留空默认：${settings.defaultDbPath}`}
          value={storageDir}
          disabled={busy}
          onChange={(e) => setStorageDir(e.target.value)}
        />
        <label className="composer-check">
          <input
            type="checkbox"
            checked={includeCodex}
            disabled={busy}
            onChange={(e) => setIncludeCodex(e.target.checked)}
          />
          包含 Codex memories_v2
        </label>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="consent-grant-btn"
          disabled={busy}
          onClick={() =>
            void onSubmit({
              action: 'grant_memory_consent',
              ...(storageDir.trim() ? { memoryStorageDir: storageDir.trim() } : {}),
              includeCodex,
            })
          }
        >
          {busy ? '扫描并建库中...' : '同意并扫描生成 Memory'}
        </button>
        <button
          type="button"
          className="btn"
          data-testid="consent-decline-btn"
          disabled={busy}
          onClick={() => void onSubmit({ action: 'decline_memory_consent' })}
        >
          暂不开启
        </button>
      </div>
    </section>
  );
};

export interface SettingsModalProps {
  readonly open: boolean;
  readonly settings: DeckUserSettings;
  readonly memoryStats?: MemoryStats | null;
  readonly bridgeStatus?: DeckBridgeStatus | null;
  readonly teamMemoryStatus?: TeamMemoryDiagnosticStatus | null;
  readonly teamMemoryEffective?: TeamMemoryUserConfig | null;
  readonly availableModels: readonly ModelOption[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSave: (params: UiSettingsControlInput) => Promise<void>;
  readonly onThemeModeChange?: (mode: DeckThemeMode) => Promise<void>;
  readonly onFlushBridge?: () => Promise<void>;
  readonly onBridgeControl?: (params: UiBridgeControlInput) => Promise<UiBridgeControlResult | void>;
}

const DELIVERY_STATUS_META: Readonly<
  Record<BridgeDeliveryStatus, { readonly label: string; readonly cls: string }>
> = {
  pending: { label: '等待投递', cls: 'st-amber' },
  sent: { label: '已发送', cls: 'st-green' },
  failed: { label: '投递失败', cls: 'st-red' },
  skipped: { label: '已跳过', cls: 'st-muted' },
  suppressed: { label: '策略压制', cls: 'st-amber' },
};

const DEFAULT_LOCAL_POLICY: WatcherPolicy = {
  notifyWorkerOnResolve: true,
  wakeOnAttention: true,
  wakeOnStalled: true,
  wakeOnAuditHighRisk: true,
  wakeOnWorkerReady: false,
  wakeOnReportOverdue: false,
  coalesceWindowSec: 10,
  cooldownSec: 120,
  maxWakeupsPerHour: 20,
  pollIntervalSec: 4,
};

const CONSENT_LABELS: Record<MemoryConsentStatus, string> = {
  granted: '已授权并启用（已完成建库）',
  pending: '待授权（尚未开启全机自动扫描）',
  declined: '已暂缓开启',
};

function formatModelOptionLabel(opt: ModelOption): string {
  return typeof opt.remainingPct === 'number'
    ? `${opt.label} · 余量 ${opt.remainingPct}%`
    : opt.label;
}

function buildOptionsWithCurrent(
  availableModels: readonly ModelOption[],
  currentId: string,
): readonly ModelOption[] {
  if (availableModels.some((m) => m.id === currentId)) {
    return availableModels;
  }
  return [
    { id: currentId, label: `${currentId} (当前自定义)`, tier: 'catalog', remainingPct: null },
    ...availableModels,
  ];
}

// 顶层设置抽屉：管理记忆库存储路径迁移、授权恢复，以及 SuperAgent / Worker / Auditor 三角色默认模型
function formatProjectMap(map?: Readonly<Record<string, string>>): string {
  return Object.entries(map ?? {})
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function parseProjectMap(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  memoryStats,
  bridgeStatus,
  teamMemoryStatus,
  teamMemoryEffective,
  availableModels,
  busy,
  onClose,
  onSave,
  onThemeModeChange,
  onFlushBridge,
  onBridgeControl,
}) => {
  const [storageDir, setStorageDir] = useState(settings.memoryStorageDir ?? '');
  const [masterConvId, setMasterConvId] = useState(settings.masterConversationId ?? '');
  const [autoAuditPolicy, setAutoAuditPolicy] = useState<AutoAuditPolicy>(
    settings.autoAuditPolicy ?? (settings.autoLlmAudit === false ? 'off' : 'risk_based'),
  );
  const [maxAutoAuditsPerHour, setMaxAutoAuditsPerHour] = useState<number>(
    settings.maxAutoAuditsPerHour ?? 8,
  );
  const [maxAutoReviseRounds, setMaxAutoReviseRounds] = useState<number>(
    settings.maxAutoReviseRounds ?? 2,
  );
  const [watcherEnabled, setWatcherEnabled] = useState(settings.watcherEnabled !== false);
  const [auditorCleanupPolicy, setAuditorCleanupPolicy] = useState<AuditorCleanupPolicy>(
    settings.auditorCleanupPolicy ?? 'archive_then_delete',
  );
  const [themeMode, setThemeMode] = useState<DeckThemeMode>(settings.themeMode ?? 'system');
  const [models, setModels] = useState<RoleModelSettings>(settings.models);
  const [autoTextSummary, setAutoTextSummary] = useState(settings.autoTextSummary ?? true);
  const [summaryModel, setSummaryModel] = useState(settings.summaryModel ?? 'flash');
  const [visualAuditModel, setVisualAuditModel] = useState(settings.visualAuditModel ?? '');
  const [autoVisualAuditForTickets, setAutoVisualAuditForTickets] = useState(
    settings.autoVisualAuditForTickets ?? true,
  );
  const [autoAuditProjectDirectTickets, setAutoAuditProjectDirectTickets] = useState(
    settings.autoAuditProjectDirectTickets === true,
  );
  const [authorizedMediaDirsText, setAuthorizedMediaDirsText] = useState(
    (settings.authorizedMediaDirs ?? []).join('\n'),
  );
  const tmInit = teamMemoryEffective ?? settings.teamMemory;
  const [tmEnabled, setTmEnabled] = useState(tmInit?.enabled === true);
  const [tmProtocol, setTmProtocol] = useState<TeamMemoryProtocol>(tmInit?.protocol ?? 'http');
  const [tmPort, setTmPort] = useState(tmInit?.port ?? 18761);
  const [tmInstanceId, setTmInstanceId] = useState(tmInit?.instanceId ?? '');
  const [tmRequireMap, setTmRequireMap] = useState(tmInit?.requireExplicitProjectMap !== false);
  const [tmProjectMapText, setTmProjectMapText] = useState(formatProjectMap(tmInit?.projectMap));
  const [tmDirty, setTmDirty] = useState(false);
  const [liveBridgeStatus, setLiveBridgeStatus] = useState<DeckBridgeStatus | null>(
    bridgeStatus ?? null,
  );
  const [deliveries, setDeliveries] = useState<readonly BridgeDeliveryRecord[]>([]);
  const [policyForm, setPolicyForm] = useState<WatcherPolicy>(DEFAULT_LOCAL_POLICY);
  const [policyDirty, setPolicyDirty] = useState(false);
  const [bridgeBusy, setBridgeBusy] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [bridgeErr, setBridgeErr] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const policyDirtyRef = useRef(false);
  policyDirtyRef.current = policyDirty;

  const runBridgeAction = useCallback(
    async (params: UiBridgeControlInput, opts: { readonly syncPolicy?: boolean } = {}) => {
      if (!onBridgeControl) return;
      setBridgeBusy(true);
      setBridgeErr(null);
      if (params.action === 'retry' && params.deliveryId) {
        setRetryingId(params.deliveryId);
      }
      try {
        const res = await onBridgeControl(params);
        if (res) {
          setLiveBridgeStatus(res.bridgeStatus);
          setDeliveries(res.deliveries);
          if (opts.syncPolicy || !policyDirtyRef.current) {
            setPolicyForm(res.policy);
            setPolicyDirty(false);
          }
          setWatcherEnabled(res.bridgeStatus.enabled);
        }
      } catch (err) {
        if (params.action === 'set_enabled') {
          setWatcherEnabled(settings.watcherEnabled !== false);
        }
        setBridgeErr(err instanceof Error ? err.message : String(err));
      } finally {
        setBridgeBusy(false);
        setRetryingId(null);
      }
    },
    [onBridgeControl, settings.watcherEnabled],
  );

  // 仅在弹窗从关闭切为打开时同步一次配置，防止后台 2s 轮询覆盖用户未保存的模型与桥接策略选择
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setStorageDir(settings.memoryStorageDir ?? '');
      setMasterConvId(settings.masterConversationId ?? '');
      setAutoAuditPolicy(
        settings.autoAuditPolicy ?? (settings.autoLlmAudit === false ? 'off' : 'risk_based'),
      );
      setMaxAutoAuditsPerHour(settings.maxAutoAuditsPerHour ?? 8);
      setMaxAutoReviseRounds(settings.maxAutoReviseRounds ?? 2);
      setWatcherEnabled(settings.watcherEnabled !== false);
      setAuditorCleanupPolicy(settings.auditorCleanupPolicy ?? 'archive_then_delete');
      setThemeMode(settings.themeMode ?? 'system');
      setModels(settings.models);
      setAutoTextSummary(settings.autoTextSummary ?? true);
      setSummaryModel(settings.summaryModel ?? 'flash');
      setVisualAuditModel(settings.visualAuditModel ?? '');
      setAutoVisualAuditForTickets(settings.autoVisualAuditForTickets ?? true);
      setAutoAuditProjectDirectTickets(settings.autoAuditProjectDirectTickets === true);
      setAuthorizedMediaDirsText((settings.authorizedMediaDirs ?? []).join('\n'));
      const tm = teamMemoryEffective ?? settings.teamMemory;
      setTmEnabled(tm?.enabled === true);
      setTmProtocol(tm?.protocol ?? 'http');
      setTmPort(tm?.port ?? 18761);
      setTmInstanceId(tm?.instanceId ?? '');
      setTmRequireMap(tm?.requireExplicitProjectMap !== false);
      setTmProjectMapText(formatProjectMap(tm?.projectMap));
      setTmDirty(false);
      setLiveBridgeStatus(bridgeStatus ?? null);
      setPolicyDirty(false);
      policyDirtyRef.current = false;
      setBridgeErr(null);
      if (onBridgeControl) {
        void runBridgeAction({ action: 'list_deliveries', limit: 30 }, { syncPolicy: true });
      }
    }
    wasOpenRef.current = open;
  }, [bridgeStatus, onBridgeControl, open, runBridgeAction, settings, teamMemoryEffective]);

  // 首次点开弹窗后若轮询才补齐受控环境生效配置，在未手动改动时同步展示，避免覆盖未保存草稿
  useEffect(() => {
    if (open && !tmDirty && teamMemoryEffective) {
      setTmEnabled(teamMemoryEffective.enabled === true);
      setTmProtocol(teamMemoryEffective.protocol ?? 'http');
      setTmPort(teamMemoryEffective.port ?? 18761);
      setTmInstanceId(teamMemoryEffective.instanceId ?? '');
      setTmRequireMap(teamMemoryEffective.requireExplicitProjectMap !== false);
      setTmProjectMapText(formatProjectMap(teamMemoryEffective.projectMap));
    }
  }, [open, tmDirty, teamMemoryEffective]);

  useEffect(() => {
    if (open && bridgeStatus) {
      setLiveBridgeStatus(bridgeStatus);
    }
  }, [bridgeStatus, open]);

  if (!open) return null;

  const superOptions = buildOptionsWithCurrent(availableModels, models.superagent);
  const workerOptions = buildOptionsWithCurrent(availableModels, models.worker);
  const auditorOptions = buildOptionsWithCurrent(availableModels, models.auditor);
  const auditorLabel =
    availableModels.find((m) => m.id === models.auditor)?.label ?? models.auditor;
  const parsedMediaDirs = authorizedMediaDirsText
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const hasUnsavedChanges =
    models.superagent !== settings.models.superagent ||
    models.worker !== settings.models.worker ||
    models.auditor !== settings.models.auditor ||
    summaryModel !== (settings.summaryModel ?? 'flash') ||
    autoTextSummary !== (settings.autoTextSummary ?? true) ||
    (visualAuditModel.trim() || null) !== (settings.visualAuditModel ?? null) ||
    autoVisualAuditForTickets !== (settings.autoVisualAuditForTickets ?? true) ||
    autoAuditProjectDirectTickets !== (settings.autoAuditProjectDirectTickets === true) ||
    parsedMediaDirs.join('\n') !== (settings.authorizedMediaDirs ?? []).join('\n') ||
    autoAuditPolicy !== (settings.autoAuditPolicy ?? (settings.autoLlmAudit === false ? 'off' : 'risk_based')) ||
    maxAutoAuditsPerHour !== (settings.maxAutoAuditsPerHour ?? 8) ||
    maxAutoReviseRounds !== (settings.maxAutoReviseRounds ?? 2) ||
    auditorCleanupPolicy !== (settings.auditorCleanupPolicy ?? 'archive_then_delete') ||
    (masterConvId.trim() || null) !== (settings.masterConversationId ?? null) ||
    storageDir.trim() !== (settings.memoryStorageDir ?? '') ||
    themeMode !== (settings.themeMode ?? 'system') ||
    tmDirty;

  const endpointLocked = teamMemoryStatus?.endpointLocked === true;
  const teamMemoryPatch: TeamMemoryUserConfig = {
    enabled: tmEnabled,
    protocol: tmProtocol,
    ...(endpointLocked
      ? {}
      : {
          port: Math.max(1, Math.min(65535, Math.round(Number(tmPort) || 18761))),
          ...(tmInstanceId.trim() ? { instanceId: tmInstanceId.trim() } : {}),
        }),
    requireExplicitProjectMap: tmRequireMap,
    projectMap: parseProjectMap(tmProjectMapText),
  };

  const savePayload = {
    memoryStorageDir: storageDir.trim(),
    masterConversationId: masterConvId.trim() || null,
    autoLlmAudit: autoAuditPolicy !== 'off',
    autoAuditPolicy,
    maxAutoAuditsPerHour,
    maxAutoReviseRounds,
    watcherEnabled,
    auditorCleanupPolicy,
    themeMode,
    models,
    summaryModel,
    autoTextSummary,
    visualAuditModel: visualAuditModel.trim() || null,
    autoVisualAuditForTickets,
    autoAuditProjectDirectTickets,
    authorizedMediaDirs: parsedMediaDirs,
    ...(tmDirty ? { teamMemory: teamMemoryPatch } : {}),
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="detail-drawer settings-drawer"
        data-testid="settings-panel"
        aria-label="模型与记忆设置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head settings-drawer-head">
          <div>
            <div className="card-meta" style={{ fontWeight: 700 }}>
              SuperAgent Deck 运行配置
            </div>
            <h2 className="card-title" style={{ fontSize: 16, marginTop: 2 }}>
              模型与长期记忆
            </h2>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="settings-drawer-body">
        <section className="drawer-section" style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 13 }}>主控、执行、审核与总结模型</strong>
          <div className="settings-field" style={{ marginTop: 8 }}>
            <label htmlFor="settings-master-conv-input">SuperAgent 主控会话 ID</label>
            <input
              id="settings-master-conv-input"
              type="text"
              className="composer-input"
              data-testid="settings-master-conv-input"
              placeholder="留空自动匹配；主控模型可直接在该会话窗口中切换"
              value={masterConvId}
              disabled={busy}
              onChange={(e) => setMasterConvId(e.target.value)}
            />
          </div>

          <div className="settings-field">
            <label htmlFor="model-select-superagent">
              新建主控篇章默认模型（已有主控沿用会话内所选模型）
            </label>
            <select
              id="model-select-superagent"
              className="tree-select"
              data-testid="model-select-superagent"
              value={models.superagent}
              disabled={busy}
              onChange={(e) => setModels((m) => ({ ...m, superagent: e.target.value }))}
            >
              {superOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatModelOptionLabel(opt)}
                </option>
              ))}
            </select>
          </div>

          <div className="settings-field">
            <label htmlFor="model-select-worker">默认派活 Worker 执行模型</label>
            <select
              id="model-select-worker"
              className="tree-select"
              data-testid="model-select-worker"
              value={models.worker}
              disabled={busy}
              onChange={(e) => setModels((m) => ({ ...m, worker: e.target.value }))}
            >
              {workerOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatModelOptionLabel(opt)}
                </option>
              ))}
            </select>
          </div>

          <div className="settings-field">
            <label htmlFor="model-select-auditor">独立审核 Auditor 复核模型</label>
            <select
              id="model-select-auditor"
              className="tree-select"
              data-testid="model-select-auditor"
              value={models.auditor}
              disabled={busy}
              onChange={(e) => setModels((m) => ({ ...m, auditor: e.target.value }))}
            >
              {auditorOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {formatModelOptionLabel(opt)}
                </option>
              ))}
            </select>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="model-select-summary">轻量整理模型（交付总结 / 结论提炼）</label>
              <select className="tree-select" id="model-select-summary" value={summaryModel} disabled={busy}
                onChange={e => setSummaryModel(e.target.value)}>
                {buildOptionsWithCurrent(availableModels, summaryModel).map(opt =>
                  <option key={opt.id} value={opt.id}>{formatModelOptionLabel(opt)}</option>)}
              </select>
              <label><input type="checkbox" checked={autoTextSummary} disabled={busy}
                onChange={e => setAutoTextSummary(e.target.checked)} /> 自动整理新完成的交付结论与聊天</label>
              <small>默认开启，仅对开启后的新交付生效（不会倒扫历史旧报告）。可随时在交付验收台手动切换模型重新整理。</small>
            </div>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="model-select-visual-audit">视觉先审模型（图片/视频瑕疵检查）</label>
              <select className="tree-select" id="model-select-visual-audit" value={visualAuditModel} disabled={busy}
                onChange={e => setVisualAuditModel(e.target.value)}>
                <option value="">跟随独立审核模型 ({auditorLabel})</option>
                {buildOptionsWithCurrent(availableModels, visualAuditModel || models.auditor).map(opt =>
                  <option key={opt.id} value={opt.id}>{formatModelOptionLabel(opt)}</option>)}
              </select>
              <label><input type="checkbox" checked={autoVisualAuditForTickets} disabled={busy}
                onChange={e => setAutoVisualAuditForTickets(e.target.checked)} /> 派发工单含图片/视频时自动触发视觉先审</label>
              <label><input type="checkbox" data-testid="settings-direct-ticket-audit-checkbox" checked={autoAuditProjectDirectTickets} disabled={busy}
                onChange={e => setAutoAuditProjectDirectTickets(e.target.checked)} /> 项目内直接发起的「项目工单」也自动触发严格审核/视觉先审（默认关闭以省 Token）</label>
              <small>人物/写实画面重点查多手多脚与畸变，常规配图重点查逻辑、字体和排版。</small>
            </div>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="settings-authorized-media-dirs">项目外授权媒体/文档白名单目录（每行一个绝对路径，如 OneDrive 交付目录）</label>
              <textarea
                id="settings-authorized-media-dirs"
                className="composer-input"
                data-testid="settings-authorized-media-dirs"
                rows={2}
                placeholder="例如：D:\OneDrive\Private\Outputs"
                value={authorizedMediaDirsText}
                disabled={busy}
                onChange={(e) => setAuthorizedMediaDirsText(e.target.value)}
              />
              <small>未加入白名单的项目外路径禁止自动发给视觉模型或内置文档预览（仍支持人工打开/复制）。</small>
            </div>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="settings-audit-policy">自动独立二审触发策略（省 Token 门禁）</label>
              <select
                id="settings-audit-policy"
                className="tree-select"
                data-testid="settings-audit-policy-select"
                value={autoAuditPolicy}
                disabled={busy}
                onChange={(e) => setAutoAuditPolicy(e.target.value as AutoAuditPolicy)}
              >
                <option value="risk_based">按风险分级按需二审（推荐：仅高风险/跨模块/架构改动触发）</option>
                <option value="all_code_changes">全部代码改动均自动二审（消耗较高）</option>
                <option value="off">关闭自动二审（仅保留 L1 对拍与手动复核）</option>
              </select>
            </div>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="settings-max-audits">每小时自动 LLM 二审上限（默认 8 次/h）</label>
              <input
                id="settings-max-audits"
                type="number"
                min={1}
                max={100}
                className="composer-input"
                data-testid="settings-max-audits-input"
                value={maxAutoAuditsPerHour}
                disabled={busy || autoAuditPolicy === 'off'}
                onChange={(e) =>
                  setMaxAutoAuditsPerHour(Math.max(1, Math.min(100, Number(e.target.value) || 8)))
                }
              />
            </div>
            <div className="settings-field" style={{ marginTop: 6 }}>
              <label htmlFor="settings-max-revise">退回整改自动循环上限（1-5 轮，默认 2）</label>
              <input
                id="settings-max-revise"
                type="number"
                min={1}
                max={5}
                className="composer-input"
                data-testid="settings-max-revise-input"
                value={maxAutoReviseRounds}
                disabled={busy}
                onChange={(e) =>
                  setMaxAutoReviseRounds(Math.max(1, Math.min(5, Number(e.target.value) || 2)))
                }
              />
            </div>
          </div>
          <div className="settings-field">
            <label htmlFor="settings-auditor-cleanup">独立二审孤立会话自动清理策略</label>
            <select
              id="settings-auditor-cleanup"
              className="tree-select"
              data-testid="settings-auditor-cleanup-select"
              value={auditorCleanupPolicy}
              disabled={busy}
              onChange={(e) => setAuditorCleanupPolicy(e.target.value as AuditorCleanupPolicy)}
            >
              <option value="archive_then_delete">自动归档，超出 10 条或 24 小时后删除（推荐）</option>
              <option value="archive_only">仅自动归档隐藏（长期保留轨迹）</option>
              <option value="off">关闭自动清理</option>
            </select>
          </div>
          <div className="settings-field">
            <label htmlFor="settings-theme-mode">界面配色主题（默认跟随宿主/系统，手选持久化）</label>
            <select
              id="settings-theme-mode"
              className="tree-select"
              data-testid="settings-theme-select"
              value={themeMode}
              disabled={busy}
              onChange={(e) => {
                const next = e.target.value as DeckThemeMode;
                setThemeMode(next);
                if (onThemeModeChange) {
                  void onThemeModeChange(next);
                }
              }}
            >
              <option value="system">跟随系统 / 宿主明暗（亮色冰晶 · 暗色深空）</option>
              <option value="ice">冰晶 · 日间（Ice）</option>
              <option value="space">深空 · 夜间（Space）</option>
              <option value="aurora">极光 · 自选（Aurora）</option>
            </select>
          </div>
          <label className="settings-check" style={{ marginTop: 6 }}>
            <input
              type="checkbox"
              data-testid="settings-watcher-checkbox"
              checked={watcherEnabled}
              disabled={busy || bridgeBusy}
              onChange={(e) => {
                const checked = e.target.checked;
                setWatcherEnabled(checked);
                if (onBridgeControl) {
                  void runBridgeAction({ action: 'set_enabled', enabled: checked });
                }
              }}
            />
            启用后台事件桥与自动唤醒（忙态排队补发 + 拍板/整改回推 Worker + 异常唤醒）
          </label>
          <div className="bridge-ops-box" data-testid="settings-bridge-ops">
            {(liveBridgeStatus ?? bridgeStatus) && (
              <div
                className="card-meta"
                style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
                data-testid="settings-bridge-status"
              >
                <span>
                  事件桥：待补发 <strong>{(liveBridgeStatus ?? bridgeStatus)!.pendingCount}</strong> ·
                  失败 <strong>{(liveBridgeStatus ?? bridgeStatus)!.failedCount}</strong> · 近1h唤醒{' '}
                  <strong>
                    {(liveBridgeStatus ?? bridgeStatus)!.sentLastHour}/
                    {(liveBridgeStatus ?? bridgeStatus)!.maxWakeupsPerHour}
                  </strong>
                  {(liveBridgeStatus ?? bridgeStatus)!.circuitOpen ? '（已熔断）' : ''}
                </span>
                {(onBridgeControl || onFlushBridge) && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid="settings-flush-bridge-btn"
                    disabled={busy || bridgeBusy}
                    onClick={() =>
                      onBridgeControl
                        ? void runBridgeAction({ action: 'flush' })
                        : void onFlushBridge?.()
                    }
                  >
                    立即补发
                  </button>
                )}
                {onBridgeControl && (
                  <button
                    type="button"
                    className="btn btn-compact"
                    data-testid="settings-refresh-bridge-btn"
                    disabled={busy || bridgeBusy}
                    onClick={() => void runBridgeAction({ action: 'list_deliveries', limit: 30 })}
                  >
                    刷新队列
                  </button>
                )}
              </div>
            )}

            {bridgeErr && (
              <div className="risk-box" style={{ marginTop: 6 }} data-testid="bridge-ops-error" role="alert">
                事件桥操作失败：{bridgeErr}
              </div>
            )}

            {onBridgeControl && (
              <>
                <div className="bridge-policy-grid">
                  <label className="settings-field">
                    <span>合并窗口(秒)</span>
                    <input
                      type="number"
                      min={0}
                      max={300}
                      className="composer-input"
                      data-testid="bridge-policy-coalesce"
                      value={policyForm.coalesceWindowSec}
                      disabled={bridgeBusy}
                      onChange={(e) => {
                        setPolicyDirty(true);
                        setPolicyForm((p) => ({
                          ...p,
                          coalesceWindowSec: Math.max(0, Math.min(300, Number(e.target.value) || 0)),
                        }));
                      }}
                    />
                  </label>
                  <label className="settings-field">
                    <span>冷却秒数(秒)</span>
                    <input
                      type="number"
                      min={0}
                      max={600}
                      className="composer-input"
                      data-testid="bridge-policy-cooldown"
                      value={policyForm.cooldownSec}
                      disabled={bridgeBusy}
                      onChange={(e) => {
                        setPolicyDirty(true);
                        setPolicyForm((p) => ({
                          ...p,
                          cooldownSec: Math.max(0, Math.min(600, Number(e.target.value) || 0)),
                        }));
                      }}
                    />
                  </label>
                  <label className="settings-field">
                    <span>1h唤醒配额</span>
                    <input
                      type="number"
                      min={1}
                      max={200}
                      className="composer-input"
                      data-testid="bridge-policy-max-wakeups"
                      value={policyForm.maxWakeupsPerHour}
                      disabled={bridgeBusy}
                      onChange={(e) => {
                        setPolicyDirty(true);
                        setPolicyForm((p) => ({
                          ...p,
                          maxWakeupsPerHour: Math.max(1, Math.min(200, Number(e.target.value) || 20)),
                        }));
                      }}
                    />
                  </label>
                  <label className="settings-field">
                    <span>巡检周期(秒)</span>
                    <input
                      type="number"
                      min={2}
                      max={120}
                      className="composer-input"
                      data-testid="bridge-policy-poll"
                      value={policyForm.pollIntervalSec}
                      disabled={bridgeBusy}
                      onChange={(e) => {
                        setPolicyDirty(true);
                        setPolicyForm((p) => ({
                          ...p,
                          pollIntervalSec: Math.max(2, Math.min(120, Number(e.target.value) || 4)),
                        }));
                      }}
                    />
                  </label>
                </div>
                <div className="bridge-policy-toggles" data-testid="bridge-policy-toggles">
                  {(
                    [
                      ['notifyWorkerOnResolve', '拍板回推原 Worker', 'bridge-policy-notify-worker'],
                      ['wakeOnAttention', '待拍板唤醒主控', 'bridge-policy-wake-attention'],
                      ['wakeOnStalled', '执行待查时唤醒主控', 'bridge-policy-wake-stalled'],
                      ['wakeOnAuditHighRisk', '高危二审唤醒主控', 'bridge-policy-wake-audit'],
                      ['wakeOnWorkerReady', 'Worker 完工自动汇报', 'bridge-policy-wake-ready'],
                      ['wakeOnReportOverdue', '进度逾期唤醒主控', 'bridge-policy-wake-overdue'],
                    ] as const
                  ).map(([field, label, testId]) => (
                    <label key={field} className="bridge-policy-toggle">
                      <input
                        type="checkbox"
                        data-testid={testId}
                        checked={policyForm[field]}
                        disabled={bridgeBusy}
                        onChange={(e) => {
                          setPolicyDirty(true);
                          setPolicyForm((p) => ({ ...p, [field]: e.target.checked }));
                        }}
                      />
                      <span>{label}</span>
                    </label>
                  ))}
                </div>
                <div className="card-actions" style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className="btn btn-compact btn-primary"
                    data-testid="settings-save-policy-btn"
                    disabled={bridgeBusy}
                    onClick={() => void runBridgeAction({ action: 'update_policy', policy: policyForm }, { syncPolicy: true })}
                  >
                    {bridgeBusy ? '保存中...' : '保存桥接策略'}
                  </button>
                </div>

                {deliveries.length > 0 && (
                  <div className="bridge-deliveries-list" data-testid="bridge-deliveries-list">
                    {deliveries.slice(0, 12).map((d) => {
                      const meta = DELIVERY_STATUS_META[d.status];
                      return (
                        <div key={d.id} className="bridge-delivery-row" data-testid={`bridge-row-${d.id}`}>
                          <div className="bridge-delivery-main">
                            <span className={`stamp ${meta.cls}`}>{meta.label}</span>
                            <span className="stamp st-muted">
                              {d.direction === 'to_worker' ? '→ Worker' : '→ 主控'}
                            </span>
                            <span className="mono card-meta">{d.triggerType}</span>
                            <span className="mono card-meta">{d.targetConversationId.slice(0, 8)}</span>
                            <span className="card-meta">尝试 {d.attemptCount}次</span>
                          </div>
                          {d.lastError && (
                            <div className="card-meta" style={{ color: 'var(--c-red)' }}>
                              {d.lastError}
                            </div>
                          )}
                          {d.status === 'failed' && (
                            <button
                              type="button"
                              className="btn btn-compact"
                              data-testid={`bridge-retry-${d.id}`}
                              disabled={bridgeBusy || retryingId === d.id}
                              onClick={() => void runBridgeAction({ action: 'retry', deliveryId: d.id })}
                            >
                              {retryingId === d.id ? '重试中...' : '重试'}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </div>
        </section>

        <section className="drawer-section" style={{ marginTop: 10 }}>
          <strong style={{ fontSize: 13 }}>💾 Memory 数据库存储位置与授权</strong>
          <div className="card-meta" style={{ marginTop: 4 }} data-testid="settings-consent-status">
            当前授权状态：<strong>{CONSENT_LABELS[settings.memoryConsent]}</strong>
          </div>
          <div className="card-meta mono" style={{ marginTop: 2, wordBreak: 'break-all' }}>
            当前活跃库：{settings.activeDbPath}
          </div>
          {memoryStats && (
            <div className="card-meta" style={{ marginTop: 2 }} data-testid="settings-memory-stats">
              当前库规模：已建档 <strong>{memoryStats.totalActiveMemories}</strong> 条有效记忆 · 索引{' '}
              <strong>{memoryStats.indexedSessionsCount}</strong> 个历史会话
            </div>
          )}

          <div className="settings-field" style={{ marginTop: 10 }}>
            <label htmlFor="settings-storage-dir-input">
              自定义存储目录（建议 D:\ / E:\ 等非系统盘，切换时自动迁移旧库；留空恢复默认）
            </label>
            <input
              id="settings-storage-dir-input"
              type="text"
              className="composer-input"
              data-testid="settings-storage-dir-input"
              placeholder={`默认目录：${settings.defaultDbPath}`}
              value={storageDir}
              disabled={busy}
              onChange={(e) => setStorageDir(e.target.value)}
            />
          </div>
        </section>

        <section className="drawer-section" style={{ marginTop: 10 }} data-testid="settings-team-memory">
          <strong style={{ fontSize: 13 }}>Team Memory (antigravity · 只读)</strong>
          {teamMemoryStatus && (
            <div className="card-meta" style={{ marginTop: 4 }} data-testid="settings-team-memory-status">
              <span className={`stamp ${teamMemoryStatus.state === 'ready' ? 'st-green' : 'st-amber'}`}>
                {teamMemoryStatus.state}
              </span>{' '}
              {teamMemoryStatus.protocol}:{teamMemoryStatus.port}
              {teamMemoryStatus.principal ? ` · ${teamMemoryStatus.principal}` : ''} · {teamMemoryStatus.message}
            </div>
          )}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 6 }}>
            <label className="composer-check">
              <input
                type="checkbox"
                data-testid="tm-enabled"
                checked={tmEnabled}
                disabled={busy}
                onChange={(e) => { setTmEnabled(e.target.checked); setTmDirty(true); }}
              />
              启用
            </label>
            <label className="composer-check">
              <input
                type="checkbox"
                data-testid="tm-require-map"
                checked={tmRequireMap}
                disabled={busy}
                onChange={(e) => { setTmRequireMap(e.target.checked); setTmDirty(true); }}
              />
              强制项目映射
            </label>
          </div>
          <div className="bridge-policy-grid" style={{ marginTop: 6 }}>
            <label className="settings-field">
              <span>协议</span>
              <select
                className="composer-select"
                data-testid="tm-protocol"
                value={tmProtocol}
                disabled={busy}
                onChange={(e) => { setTmProtocol(e.target.value as TeamMemoryProtocol); setTmDirty(true); }}
              >
                <option value="http">http</option>
                <option value="mcp">mcp</option>
              </select>
            </label>
            <label className="settings-field">
              <span>端口{endpointLocked ? ' (受控锁定)' : ''}</span>
              <input
                type="number"
                className="composer-input"
                data-testid="tm-port"
                min={1}
                max={65535}
                value={tmPort}
                disabled={busy || endpointLocked}
                onChange={(e) => { setTmPort(Number(e.target.value) || 18761); setTmDirty(true); }}
              />
            </label>
          </div>
          <div className="settings-field" style={{ marginTop: 6 }}>
            <label htmlFor="tm-instance-id">instanceId{endpointLocked ? ' (受控锁定)' : ''}</label>
            <input
              id="tm-instance-id"
              type="text"
              className="composer-input mono"
              data-testid="tm-instance-id"
              value={tmInstanceId}
              disabled={busy || endpointLocked}
              onChange={(e) => { setTmInstanceId(e.target.value); setTmDirty(true); }}
            />
          </div>
          <div className="settings-field" style={{ marginTop: 6 }}>
            <label htmlFor="tm-project-map">projectMap (每行 deckId=teamId)</label>
            <textarea
              id="tm-project-map"
              rows={2}
              className="composer-input mono"
              data-testid="tm-project-map"
              value={tmProjectMapText}
              disabled={busy}
              onChange={(e) => { setTmProjectMapText(e.target.value); setTmDirty(true); }}
            />
          </div>
          <div className="card-meta" style={{ marginTop: 4 }}>
            令牌仅从 SUPERAGENT_TEAM_MEMORY_READ_TOKEN / READ_TOKEN_FILE 注入，不写入 settings.json。
          </div>
        </section>
        </div>

        <footer className="settings-drawer-footer" data-testid="settings-drawer-footer">
          <small
            className="card-meta"
            style={hasUnsavedChanges ? { color: 'var(--c-amber)', fontWeight: 600 } : undefined}
            data-testid="settings-dirty-hint"
          >
            {hasUnsavedChanges ? '有未保存的配置更改' : '当前配置已保存'}
          </small>
          <div className="card-actions" style={{ marginTop: 0 }}>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="settings-save-btn"
              disabled={busy}
              onClick={() =>
                void onSave({
                  action: 'update',
                  ...savePayload,
                })
              }
            >
              {busy ? '应用中...' : '保存配置并应用'}
            </button>
            {settings.memoryConsent !== 'granted' && (
              <button
                type="button"
                className="btn btn-emerald"
                data-testid="settings-grant-consent-btn"
                disabled={busy}
                onClick={() =>
                  void onSave({
                    action: 'grant_memory_consent',
                    ...savePayload,
                    includeCodex: true,
                  })
                }
              >
                授权并立即扫描建库
              </button>
            )}
          </div>
        </footer>
      </aside>
    </div>
  );
};
