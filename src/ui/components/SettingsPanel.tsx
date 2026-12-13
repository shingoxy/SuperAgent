import React, { useEffect, useRef, useState } from 'react';
import type {
  AuditorCleanupPolicy,
  DeckUserSettings,
  MemoryConsentStatus,
  MemoryStats,
  ModelOption,
  RoleModelSettings,
} from '../../core/types.js';
import type { UiSettingsControlInput } from '../bridge.js';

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
  readonly availableModels: readonly ModelOption[];
  readonly busy: boolean;
  readonly onClose: () => void;
  readonly onSave: (params: UiSettingsControlInput) => Promise<void>;
}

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
export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  settings,
  memoryStats,
  availableModels,
  busy,
  onClose,
  onSave,
}) => {
  const [storageDir, setStorageDir] = useState(settings.memoryStorageDir ?? '');
  const [masterConvId, setMasterConvId] = useState(settings.masterConversationId ?? '');
  const [autoLlmAudit, setAutoLlmAudit] = useState(settings.autoLlmAudit !== false);
  const [auditorCleanupPolicy, setAuditorCleanupPolicy] = useState<AuditorCleanupPolicy>(
    settings.auditorCleanupPolicy ?? 'archive_then_delete',
  );
  const [models, setModels] = useState<RoleModelSettings>(settings.models);
  const wasOpenRef = useRef(false);

  // 仅在弹窗从关闭切为打开时同步一次配置，防止后台 2s 轮询覆盖用户未保存的模型选择
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setStorageDir(settings.memoryStorageDir ?? '');
      setMasterConvId(settings.masterConversationId ?? '');
      setAutoLlmAudit(settings.autoLlmAudit !== false);
      setAuditorCleanupPolicy(settings.auditorCleanupPolicy ?? 'archive_then_delete');
      setModels(settings.models);
    }
    wasOpenRef.current = open;
  }, [open, settings]);

  if (!open) return null;

  const superOptions = buildOptionsWithCurrent(availableModels, models.superagent);
  const workerOptions = buildOptionsWithCurrent(availableModels, models.worker);
  const auditorOptions = buildOptionsWithCurrent(availableModels, models.auditor);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        className="detail-drawer settings-drawer"
        data-testid="settings-panel"
        aria-label="模型与记忆设置"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="card-head" style={{ paddingBottom: 10, borderBottom: '1px solid var(--rule)' }}>
          <div>
            <div className="card-meta" style={{ fontWeight: 700 }}>
              SuperAgent Deck 运行配置
            </div>
            <h2 className="card-title" style={{ fontSize: 16, marginTop: 2 }}>
              三角色模型选择 & 长期记忆存储位置
            </h2>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        <section className="drawer-section" style={{ marginTop: 12 }}>
          <strong style={{ fontSize: 13 }}>🎭 三角色默认模型与主控会话</strong>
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
            <label className="settings-check" style={{ marginTop: 4 }}>
              <input
                type="checkbox"
                data-testid="settings-auto-audit-checkbox"
                checked={autoLlmAudit}
                disabled={busy}
                onChange={(e) => setAutoLlmAudit(e.target.checked)}
              />
              复杂/易错任务（多文件代码改动、硬风险或报错）完工后自动触发独立 LLM 二审（改文档/小改动自动跳过）
            </label>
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

          <div className="card-actions" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn btn-primary"
              data-testid="settings-save-btn"
              disabled={busy}
              onClick={() =>
                void onSave({
                  action: 'update',
                  memoryStorageDir: storageDir.trim(),
                  masterConversationId: masterConvId.trim() || null,
                  autoLlmAudit,
                  auditorCleanupPolicy,
                  models,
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
                    memoryStorageDir: storageDir.trim(),
                    autoLlmAudit,
                    auditorCleanupPolicy,
                    models,
                    includeCodex: true,
                  })
                }
              >
                授权并立即扫描建库
              </button>
            )}
          </div>
        </section>
      </aside>
    </div>
  );
};
