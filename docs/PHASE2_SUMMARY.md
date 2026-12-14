# 第二阶段完成总结与第三阶段交接指南（Phase 2 Summary & Phase 3 Handoff）

**基线代码提交**：`724910d`（`main` 分支，Phase 2 P2-1 ～ P2-3 全量合并后基线）<br>
**状态结论**：**第二阶段（P2-1 ～ P2-3）已完成核心实现、自动化单测、单文件构建与严格插件校验（`verified_offline`）**；真实 Antigravity App 宿主下的长程交互、流光视觉与实机唤醒效果标记为 **`pending_real_device`**，并与第三阶段稳态加固清单（[MAIN_PHASE3_IMPLEMENTATION_PLAN.md](./MAIN_PHASE3_IMPLEMENTATION_PLAN.md)）一并移交 Phase 3 统筹收口。

---

## 一、Phase 2（P2-1 ～ P2-3）实际交付清单

| 阶段 | 核心目标 | 实际落地模块与契约 | 离线状态 |
| :--- | :--- | :--- | :--- |
| **P2-1** | **内嵌后台事件桥、防丢 Outbox 与双端闭环** | 放弃早期 `sidecars/watcher/ + agentapi` 设想，直接将无头轮询事件桥内嵌于 `dist/mcp-server.mjs`（`src/core/watcher.ts`）：<br>· `schema_meta.watcher_lease` PID + TTL（`DEFAULT_LEASE_TTL_MS = 30_000`）单活租约锁；<br>· SQLite `bridge_deliveries` Outbox（`pending` / `sent` / `skipped` / `suppressed` / `failed`，`dedupe_key` 幂等，`MAX_DELIVERY_ATTEMPTS = 12` 退避，目标忙态 `BUSY_RETRY_DELAY_MS = 5_000` 延迟补发）；<br>· 默认 `WatcherPolicy`（6 秒巡检、10 秒合并窗口、30 秒冷却、20 次/小时主控唤醒上限）；<br>· 「拍板回推原 Worker」与「`worker_ask_attention` / `worker_stalled` / `audit_high_risk` 唤醒主控」双端闭环，并暴露 App-only `ui_bridge_control`。 | ✅ 已离线验证 |
| **P2-2** | **风险分级按需二审、Token 护栏与结构化审计** | · 新增确定性零 Token 风险评估器 `src/core/audit-risk.ts`（`classifyModifiedFile` + `evaluateAuditRisk`），输出 `none` / `low` / `medium` / `high` 风险评分与原因；<br>· 默认 `autoAuditPolicy = 'risk_based'`，仅中高风险/硬风险改动触发独立二审并受 `maxAutoAuditsPerHour`（默认 `8`）熔断保护；<br>· Schema 升级至 **`v4`**，为 `assignments` 增加 `start_step_index`，为 `audits` 增加 `audit_tier` / `deep_status` / `recommendation` / `requirement_summary` / `auditor_conversation_id` / `risk_level` / `risk_score` / `risk_reasons_json` / `findings_json`，消除旧版字符串前缀硬匹配；<br>· 独立审核完成后按 `auditorCleanupPolicy` 清理隔离审核会话。 | ✅ 已离线验证 |
| **P2-3** | **UI 体积治理与确定性多信号路由器** | · `src/ui/bridge.ts` 剥离直接 `zod/v4` 冗余依赖并清理死样式，把 `dist/deck.html` 收拢回 `500.5 KB`（`512,489 B`）；<br>· 新增 `src/core/router.ts` 与 App-only 工具 `ui_route_preview`，融合项目名、路径边界、`project_memories`（FTS5 + 2-gram）与 `session_catalog` 活跃线索给出多候选评分、原因及仅唯一空闲时的安全会话建议；<br>· `TaskComposer` 集成防抖 `route-preview-bar` 与三角色模型默认策略透传。 | ✅ 已离线验证 |

---

## 二、Phase 2 后系统接口快照（Schema v4 + 20 Tools）

* **SQLite Schema `v4`**（`src/core/db.ts`）：**11 张基础表**（`schema_meta`、`tickets`、`assignments`、`reports`、`attentions`、`audits`、`activity_events`、`transcript_cursors`、`project_memories`、`session_catalog`、`bridge_deliveries`）+ **1 张 FTS5 虚表**（`project_memories_fts`）。
* **MCP 接口总计 `20` 个工具 + `1` 个 UI 资源**：
  * `ui://superagent-deck/deck.html`（MCP App 资源）；
  * **11 个模型可见工具（`visibility: ["model", "app"]`）**：`open_deck`、`deck_overview`、`project_inspect`、`ticket_dispatch`、`ticket_audit_evidence`、`attention_resolve`、`worker_report`、`worker_ask_attention`、`memory_recall`、`memory_save`、`memory_sync`；
  * **9 个纯前端零 Token 工具（`visibility: ["app"]`）**：`ui_get_live_state`、`ui_get_ticket_detail`、`ui_ticket_control`、`ui_send_message`、`ui_memory_control`、`ui_settings_control`、`ui_bridge_control`、`ui_get_conversation_thread`、`ui_route_preview`。

---

## 三、验证边界声明与 Phase 3 交接事项

### 3.1 验证层级严格区分
* **已离线验证（Phase 2 基线）**：TypeScript 类型检查、Vitest 单元/集成/Mock UI 测试、`esbuild + Vite singlefile` 构建及 `agy plugin validate --strict` 均已在离线 Mock 环境中通过。
* **待 Antigravity App 实机验收（`pending_real_device`）**：
  1. 关闭 Deck 页面后后台 Watcher 持续巡检、主控忙态排队与空闲后 `bridge_deliveries` 自动唤醒投递；
  2. `risk_based` 真实低/高风险对话触发对比、每小时配额熔断与结构化 `findings` 卡片视觉检查；
  3. 真实 22+ 项目环境下 `route-preview-bar` 候选命中感、流光视觉与亮/暗主题同步观感；
  4. Phase 1 延续的审核会话自动清理写 RPC 生效确认。

### 3.2 Phase 3 已锁定范围与前置约束
在启动第三阶段前已对齐并锁定以下产品边界（详见 [MAIN_PHASE3_IMPLEMENTATION_PLAN.md](./MAIN_PHASE3_IMPLEMENTATION_PLAN.md)）：
1. **暂不接入外部只读数据源**：`ExternalSourceAdapter`（`PROJECTS.md` / `ZeroMemory` / `Orca`）继续延后，Phase 3 聚焦内部闭环稳定性、路由降噪与可观测性；
2. **退回整改支持有界自动回推**：独立二审给出 `revise` 时允许通过 `audit_revise` 回推原 Worker，由 `maxAutoReviseRounds`（默认 `2`，上限 `1..5`）封顶并在超限/失效时升级为 `person/attention`；
3. **暂不开展 `DISABLED_BY_ADMIN` 启动自愈 PoC**：`RefreshMcpServers` 类宿主冷启动超时自愈留待后续评估；
4. **路由真实基线回归入库**：基于只读备份建立的真实库路由评测（`tests/core/router-real-baseline.test.ts`）纳入 Phase 3 持续回归门禁。
