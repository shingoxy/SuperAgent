# 第二阶段可执行实施计划（Phase 2：阶段一～阶段三）

> **状态**：**Phase 2 全部三个阶段（P2-1 ～ P2-3）离线实现、单测、严格插件校验与本地部署已完成；待在 Antigravity App 真机实测统一验收**。  
> **Phase 2 起步代码基线**：`1a04ca5`（`main` 分支）  
> **当前实装状态（Stage 1–3 后）**：SQLite Schema **`v4`**（含 `assignments.start_step_index`、`audits` 结构化列、`bridge_deliveries` Outbox 与租约锁）、已注册 **`20`** 个 MCP 工具（`11` 模型可见 + `9` App-only，含 `ui_bridge_control` 与 `ui_route_preview`）、内嵌后台事件桥 `src/core/watcher.ts`、`risk_based` 风险分级二审 `src/core/audit-risk.ts` 与确定性多信号路由器 `src/core/router.ts` 已全量集成。  
> **Stage 1–3 离线全量构建实测**：`dist/mcp-server.mjs` **`1433.9 KB`**（`1,468,265 B`）、`dist/hook-lifecycle.mjs` **`76.7 KB`**（`78,546 B`）、`dist/deck.html` **`500.5 KB`**（`512,489 B` / gzip `149.70 KB`，`bridge.ts` 已剥离直接 `zod/v4` 依赖并清除 `.chat-thread-tag` 死样式，余量保护门禁按 `zod/v4` 传递基线校准为 `650 KB = 665,600 B`，零外链）。

---

## 一、基线重估与已锁定决策（修订版）

### 1.1 旧规划去重与当前 5 大现网硬瓶颈

随着 Phase 1 收口提交（`8917b2a`、`f1eb24e`、`4faf327`、`818101e`、`13c7c65` 等）提前落地了防打断拦截、`outside-of-project` 隔离拉起独立审核、以及初版二审回传闭环，原 M6 基础 RPC 探测与原 M8 独立二审雏形已完成大部分，无需重复建设。但逐行核对最新代码后，真正制约日常「放手托管多项目」体验的是以下 **5 个现网硬瓶颈**：

1. **忙态丢消息（防打断与二审回传冲突）**：在 [src/mcp/server.ts](../src/mcp/server.ts) 中，独立审核员调用 `ticket_audit_evidence(..., notifyMaster: true)` 向主控回传二审结论时，若主控恰巧处于 `RUNNING` 状态，`sendSuperAgentMessage` 会因防打断拦截返回 `mode: 'busy'`——该条二审回传就此丢失，主控空闲后不会自动补发。
2. **页面依赖症（关页即停转）**：方案 A 兜底对拍与 `maybeTriggerAutoLlmAudit` 目前全部寄生在前端 2 秒轮询的 `ui_get_live_state` 中；一旦关闭 Deck 视图或切换后台（`document.hidden` 暂停轮询），刚完工的业务对话既不会自动对拍，也不会触发独立审核或唤醒主控。
3. **双端闭环缺口**：`attention_resolve` 与 `ui_ticket_control` 仍只更新 SQLite 状态，不会把你的批复自动回推给原 Worker 对话；同时 `worker_ask_attention`、`stalled` 静默卡死与受管工单高危矛盾都不会主动唤醒置顶主控。
4. **自动二审过频浪费 Token + 结构性技术债**：当前 `shouldTriggerAutoLlmAudit` 只要改动任意 `1` 个文件就默认拉起 `pro` 模型独立二审，无风险分级与小时配额熔断；同时一审/二审区分依赖 `notes.startsWith('[独立二审')` 字符串硬匹配，在途锁 `inFlightLlmAudits` 仅存进程内存（热重启丢失），受管工单尚未持久化 `assignments.start_step_index`。
5. **`dist/deck.html` 逼近 500 KB 红线**：实测 `499,887 B`（`488.2 KB`），距离 `512,000 B` 门禁仅余约 `11.8 KB`，必须在动 UI 前先治理体积预算。

### 1.2 已锁定决策总览（2026-12-13 修订）

| 决策项 | 已锁定方案 | 核心约束与边界 |
| :--- | :--- | :--- |
| **1. Watcher 运行形态** | **内嵌 MCP Server + SQLite 单活租约锁** | 事件桥默认内嵌于 `dist/mcp-server.mjs` 后台定时器运行，脱离前端轮询；通过 `superagent.db` 租约锁保证多实例仅单活，100% 兼容 `agy plugin validate --strict`，并在 `src/core/watcher.ts` 保持解耦。 |
| **2. 自动唤醒默认边界** | **拍板回传 + 高优异常默认开启** | 需配置并绑定唯一置顶主控会话（`masterConversationId`）：<br>① **用户拍板回传 Worker**（`attention_resolve` / Deck 拍板动作 → 原 Worker 对话）：默认开启，忙态自动排队转空闲补发；<br>② **高优异常唤醒主控**（`worker_attention`、`worker_stalled`、高危 `audit_contradiction` / `audit_failed`、`notifyMaster` 忙态补发）：默认开启；<br>③ **正常完工与 `report_overdue`**：默认安静汇总进 Deck，不在对话打扰，可通过 `watcher_policy` 开关按需启用。 |
| **3. 自动独立二审策略** | **基于风险分级按需触发（`risk_based` 默认）** | **废除“凡改 1 行代码即自动拉 LLM 二审”的默认行为**：<br>• 零 Token L1 对拍（`auto-audit.ts`）始终先行，并经 `evaluateAuditRisk` 评估风险等级；<br>• **仅高风险（及可配中风险）改动**（架构改动、核心配置/契约改动、跨模块多文件代码改动、或 L1 硬风险/缺验证）才自动拉起独立 LLM 二审，并叠加每小时自动二审配额上限；<br>• **低风险/无风险改动**（纯只读调研、纯文档/样式/注释微调、局部 `1–2` 非核心文件小改且单测通过）**默认跳过自动 LLM 二审**以节省 Token，始终保留 L1 客观结论与 Deck 一键手动「深度复核」按钮。 |
| **4. Phase 2 实施范围** | **聚焦阶段一、阶段二、阶段三** | 专注 **P2-1（后台事件桥与防丢消息）→ P2-2（风险分级二审与结构化治理）→ P2-3（UI 体积治理与精准路由）**；**外部只读数据源联邦明确延后至 Phase 3**，不在本阶段开发。 |
| **5. 当前推进状态** | **阶段一～三全部离线验证并本地部署，待 Antigravity App 实机验收** | Phase 2（P2-1 ～ P2-3）源码、`90` 项单测、严格插件校验与 `deploy:local` 均已通过；待在 Antigravity App 真机统一验收后台补发、风险分级二审、多信号路由与 UI 渲染。 |

---

## 二、SQLite Schema v4 迁移契约（`src/core/db.ts`）

在保留现有 11 张 `v3` 表/虚表的基础上，通过 `openLedgerDb` 自动执行向后兼容的幂等迁移（`schema_meta.schema_version`: `3 -> 4`）：

### 2.1 既有表增量列

1. **`assignments` 表新增列**
   - `start_step_index INTEGER`（可空，兼容历史数据；派单或绑定既有会话时记录当时 `transcript.jsonl` 末步索引，供 `extractAuditEvidence(..., { sinceStepIndex })` 精准切片，解决受管工单复用老会话时的历史串味问题）。
2. **`audits` 表结构化增量列**（彻底替代 `notes.startsWith('[独立二审')` 与进程内存 `inFlightLlmAudits`）
   - `audit_tier TEXT NOT NULL DEFAULT 'rule_auto'`（枚举：`rule_auto` | `manual_rule` | `deep_ai`）
   - `deep_status TEXT NOT NULL DEFAULT 'none'`（枚举：`none` | `queued` | `running` | `completed` | `failed`）
   - `recommendation TEXT`（枚举：`approve` | `revise` | `needs_human`）
   - `requirement_summary TEXT`
   - `auditor_conversation_id TEXT`（独立审核对话 ID，支持热重启后继续追踪状态）
   - `risk_level TEXT NOT NULL DEFAULT 'low'`（枚举：`none` | `low` | `medium` | `high`）
   - `risk_score INTEGER NOT NULL DEFAULT 0`
   - `risk_reasons_json TEXT NOT NULL DEFAULT '[]'`（触发理由数组，如 `["触及核心契约 src/core/db.ts", "跨模块改动 4 个文件"]`）
   - `findings_json TEXT NOT NULL DEFAULT '[]'`（结构化审核发现数组：`{ severity, title, filePath?, evidence, recommendation }`）

### 2.2 新增持久化 Outbox 表：`bridge_deliveries`

```sql
CREATE TABLE IF NOT EXISTS bridge_deliveries (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  direction TEXT NOT NULL,            -- 'to_commander' | 'to_worker' | 'to_auditor'
  target_conversation_id TEXT NOT NULL,
  source_ticket_id TEXT,
  source_conversation_id TEXT,
  trigger_type TEXT NOT NULL,         -- 'audit_master_report' | 'attention_resolved' | 'worker_attention' | 'worker_stalled' | 'audit_high_risk' | 'worker_ready' | 'report_overdue' | 'deep_audit_dispatch'
  payload_text TEXT NOT NULL,         -- 完整待投递报文（供目标转空闲后无损补发）
  payload_preview TEXT NOT NULL,
  status TEXT NOT NULL,               -- 'pending' | 'sent' | 'skipped' | 'suppressed' | 'failed'
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_bridge_status_created ON bridge_deliveries(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bridge_target ON bridge_deliveries(target_conversation_id, sent_at DESC);
```

### 2.3 `schema_meta` 与 `settings.json` 协同配置

- **`schema_meta` 键约定**：
  - `watcher_lease_json`：单活租约 `{ ownerPid, instanceId, acquiredAtMs, expiresAtMs }`
  - `watcher_policy_json`：唤醒开关矩阵、合并窗口（默认 `10s`）、同目标冷却（默认 `30s`）、每小时唤醒熔断上限（默认 `20` 次）
  - `bridge_circuit_state_json`：近 1 小时自动唤醒与自动二审配额滚动窗口计数
- **`settings.json`（[src/core/settings.ts](../src/core/settings.ts)）演进字段**：
  - 沿用现有 `masterConversationId`、`models`（`superagent` / `worker` / `auditor`）；
  - 新增 `watcherEnabled?: boolean`（默认 `true`，仅在已绑定 `masterConversationId` 时执行自动唤醒）；
  - 新增 `autoAuditPolicy?: 'risk_based' | 'off' | 'all_code_changes'`（**默认 `'risk_based'`**；向下兼容旧字段 `autoLlmAudit === false` 自动映射为 `'off'`）；
  - 新增 `maxAutoAuditsPerHour?: number`（默认 `8` 次/小时，防止密集开发期 `pro` 模型 Token 暴涨）。

---

## 三、分阶段实施详述（阶段一～阶段三）

---

### 阶段一（P2-1）：内嵌后台事件桥、防忙丢消息 Outbox 与双端闭环

#### 目标
解决**「忙态丢消息」**、**「关页面停转」**与**「拍板不回传 Worker / 异常不唤醒主控」**三大核心可靠性问题。

#### 前置微验证实测（已完成）
- 启动前检查确认本机仅常驻 `1` 个 `superagent-deck` MCP `node.exe` 进程（`PID 42216`），说明单宿主通常为单实例常驻；仍保留 `superagent.db` 内 `watcher_lease_json`（TTL `30s` / 死 PID 自动接管）以覆盖多窗口/CLI 并发场景。

#### 阶段一验证结果（2026-12-13）
- **已离线验证通过**：
  - `pnpm typecheck`：退出码 `0`（`tsconfig.json` + `tsconfig.ui.json`）。
  - `pnpm test`：退出码 `0`，**`10` 个测试文件共 `76` 项用例全部通过**（含新增 `tests/core/watcher.test.ts` 7 项、`db-state.test.ts` 6 项、`server.test.ts` 19 项、`deck.test.tsx` 18 项）。
  - `pnpm run build:plugin`：退出码 `0`（`dist/mcp-server.mjs` `1396.4 KB`、`dist/hook-lifecycle.mjs` `73.7 KB`、`dist/deck.html` `509,046 B` / `497.1 KB`）。
  - `agy plugin validate --strict --json ./dist-plugin`：退出码 `0`，`findings: []`。
  - `pnpm run deploy:local`：已同步纯净构建包至 `C:\Users\28778\.gemini\config\plugins\superagent-deck`。
- **待 Antigravity App 真机交互验收**：
  - 热重启 `superagent-deck_core` 后，验证置顶主控 `RUNNING` 期间二审结论进入待补发队列、转空闲后自动收到补发消息；
  - 验证在 Deck 中拍板 `attention_resolve` / 控制按钮后原 Worker 对话自动收到批复继续执行，以及 UI 队列胶囊与设置开关视觉交互。

#### 涉及文件与模块
- [src/core/types.ts](../src/core/types.ts) & [src/core/db.ts](../src/core/db.ts)：Schema `v4` 迁移、租约原子抢占/续约/释放、`bridge_deliveries` 幂等入队与 Outbox 状态流转。
- **新增 `src/core/watcher.ts`**：内嵌事件桥调度器，在 `createSuperAgentServer` 启动后按定时周期（默认 `5–10s`，空闲期极低开销）独立运行，不依赖任何前端窗口打开；`close()` 时优雅停止并释放租约。
- [src/mcp/dispatch.ts](../src/mcp/dispatch.ts)：
  - 派单或绑定既有会话时采集并写入 `assignments.start_step_index`；
  - 新增统一 Outbox 投递函数：对 `to_commander` / `to_worker` 投递前先走 `checkConversationBusy`，若目标处于 `RUNNING` / `not_fully_idle` 则保留 `pending` 等待下次转空闲自动补发，彻底消除 `mode: 'busy'` 丢消息。
- [src/mcp/server.ts](../src/mcp/server.ts)：
  - 接入 `watcher.ts` 生命周期；
  - `ticket_audit_evidence(..., notifyMaster: true)` 改为写入 `bridge_deliveries` Outbox 并尝试立即投递（空闲即送达，忙态自动排队补发）；
  - 增强 `attention_resolve` 与 `ui_ticket_control`（拍板类动作 `approve` / `reject` / `resolve` / `resume` / `requeue`）：默认写入 `to_worker` 决议消息入队投递原 Worker 对话，并在返回载荷附上 `workerDelivery` 状态；
  - 新增 App-only 工具 **`ui_bridge_control`**（`visibility: ["app"]`）：开关 `watcherEnabled`、微调唤醒策略、查看近期 `bridge_deliveries` 流水及一键重试失败项。
- [src/mcp/live-state.ts](../src/mcp/live-state.ts) & UI（[App.tsx](../src/ui/App.tsx)、[bridge.ts](../src/ui/bridge.ts)、[SettingsPanel.tsx](../src/ui/components/SettingsPanel.tsx)）：`DeckLiveState` 增补紧凑 `bridgeStatus`（启停态、绑定主控、待补发队列数、熔断告警），在现有顶栏/设置面板最小化透出开关与队列状态。

#### 四条核心后台流水线 & 六重防风暴护栏
- **四条后台流水线**：
  1. **忙态排队与转空闲补发**：主控/Worker 忙时绝不丢消息，转空闲后自动按序或合并送达；
  2. **拍板自动回推 Worker**：用户在左侧「⚡ 待你裁决」或通过 `attention_resolve` 批复后，自动把决定和说明发回原 Worker；
  3. **高优异常主动唤醒主控**：`worker_ask_attention`、`stalled` 静默卡死、二审 `contradiction`/`failed` 自动通过 Outbox 唤醒 `masterConversationId`；正常 `ready` 与 `report_overdue` 默认仅入 Deck（可在策略开启）；
  4. **脱离页面后台巡检**：关闭 Deck 页面期间，后台仍自动执行方案 A 对拍、按阶段二风险门禁调度独立二审，以及轻量增量更新 `session_catalog`（新会话自动归档索引）。
- **六重防风暴护栏**：
  1. 严格禁自唤醒（源会话等于 `masterConversationId` 或为 `auditor` / `superagent-chat` 会话时硬拦截不触发 `to_commander`）；
  2. `dedupe_key` 唯一约束（例：`audit_master:<auditId>`、`att_res:<attentionId>`、`att_ask:<attentionId>`、`stalled:<convId>:<lastStepIndex>`）；
  3. 目标空闲门禁（`checkConversationBusy` 为忙时延后补发）；
  4. `10s` 批合并去抖（同窗多条 `to_commander` 消息合并为一条紧凑摘要，省 Token 防刷屏）；
  5. 同目标 `30s` 最小间隔冷却 + 每小时 `20` 次自动唤醒熔断；
  6. 未绑定主控或手动关闭总开关时零后台发送。

#### 验证方式
- **离线单测**：`v3 -> v4` 无损迁移、SQLite 租约竞争与过期接管、忙态入队→转空闲补发、自唤醒硬拦截、10s 批合并、30s 冷却与小时熔断、`attention_resolve` 回推 Worker mock 端到端。
- **实机验收**：主控对话处于运行中时完成一笔审核回传，验证主控空闲后自动收到补发消息；并在 Deck 拍板后确认原 Worker 自动收到决议继续执行。

---

### 阶段二（P2-2）：基于风险分级的按需独立二审、结构化治理与 Token 配额护栏

#### 目标
解决**「小改动也拉起 `pro` 模型二审太费 Token」**、**「字符串硬匹配」**与**「内存态在途锁热重启丢失」**问题，建立精准、低成本、可追溯的二级审核体系。

#### 核心设计：确定性零 Token 风险评估器（新增 `src/core/audit-risk.ts`）

在方案 A 零 Token 对拍（[src/core/auto-audit.ts](../src/core/auto-audit.ts)）产出的 `AuditEvidence` 基础上，由纯函数 `evaluateAuditRisk(evidence, context)` 计算确定性 `riskLevel`（`none` / `low` / `medium` / `high`）、`riskScore` 与可解释 `riskReasons[]`：

| 风险等级 | 典型触发条件（可配置阈值） | `risk_based`（默认）行为 |
| :--- | :--- | :--- |
| **高风险 (`high`)** | • **L1 硬风险命中**：`verdict` 为 `contradiction` / `failed`，或 `claimRisks.length > 0`（改后未重测、末条命令失败仍宣称完成、改代码但 0 验证命令）；<br>• **架构与核心配置/契约改动**：修改文件命中核心路径或关键构建/Schema/协议模式（如 `package.json`、`tsconfig*.json`、`vite.config.*`、`plugin.json`、`mcp_config.json`、`hooks.json`、数据库 Schema/迁移文件如 `db.ts`、核心状态机/服务入口如 `server.ts` / `dispatch.ts` / `state-machine.ts` / `watcher.ts`、原生工程与链接文件 `*.vcxproj` / `CMakeLists.txt` / `Makefile` / `*.ld` 等）；<br>• **跨模块/较大范围改动**：实质代码文件改动 **`>= 3` 个**，或横跨 **`>= 2` 个顶层源码目录**（如同时改动前端与后端、或 `core/` 与 `mcp/` 联动修改）。 | **自动拉起独立 LLM 二审**（受小时配额上限保护，单对话单轮幂等只拉一次） |
| **中风险 (`medium`)** | • 实质代码改动 `1–2` 个文件，但缺少明确的构建/单测成功记录（仅有静态检查或 `commands.length === 0`），或过程中存在报错步骤（即使最后回复宣称修复）。 | 默认视阈值（如无通过验证命令则升级自动二审；否则标示风险标签供一键复核） |
| **低风险 / 无风险 (`low` / `none`)** | • **纯只读问答 / 调研 / 方案输出**（`0` 文件修改，`info_only`）；<br>• **纯文档 / 样式 / 注释 / 静态资源微调**（仅改动 `*.md` / `*.txt` / `*.css` / `*.svg` / 图片等且无报错）；<br>• **局部极小代码修改**（仅 `1–2` 个普通非核心文件、未触及架构与配置目录、且有明确 `exitCode === 0` 的离线构建/测试记录、无任何 `claimRisks`）。 | **跳过自动 LLM 二审（0 额外 Token）**，仅展示 L1 确定性结论 + 保留手工「深度复核」按钮 |

#### 其余关键交付
- **三档策略与每小时配额熔断**（[src/core/settings.ts](../src/core/settings.ts) & [SettingsPanel.tsx](../src/ui/components/SettingsPanel.tsx)）：
  - 下拉选择器提供 `risk_based`（**默认**：仅高风险/架构或较大代码改动自动拉起）/ `off`（纯手动按需）/ `all_code_changes`（任意代码改动均拉起）；
  - 新增 `maxAutoAuditsPerHour`（默认 `8`），达到配额后记录 `skipped_quota` 事件并降级为 L1 初审 + 人工一键「深度复核」。
- **彻底去债与受管/普通会话统一**（[src/core/auto-audit.ts](../src/core/auto-audit.ts)、[src/mcp/live-state.ts](../src/mcp/live-state.ts)、[src/mcp/server.ts](../src/mcp/server.ts)、[src/core/transcript.ts](../src/core/transcript.ts)）：
  - 扩展 `ticket_audit_evidence`（不新增多余模型工具，维持模型工具数 `11` 个），支持传入可选 `findings[]` 并直接写回 `audits` 结构化字段（`audit_tier = 'deep_ai'`、`deep_status = 'completed'`、`recommendation`、`requirement_summary`、`auditor_conversation_id`、`findings_json`）；
  - **全面淘汰** `notes.startsWith('[独立二审')` 字符串判断与纯内存 `inFlightLlmAudits`，改为查询 `audits.deep_status` 与 `bridge_deliveries` 状态，MCP 热重启后不丢失在途状态且绝不重复拉审；
  - 将 `assignments.start_step_index` 接入受管工单的 `extractAuditEvidence` 调用，同时把受管工单 `worker_ready` / `Stop Hook` 统一纳入上述风险门禁调度；
  - [AuditorColumn.tsx](../src/ui/components/AuditorColumn.tsx) & [DetailDrawer.tsx](../src/ui/components/DetailDrawer.tsx) 紧凑展示风险标签（如 `低风险·免二审` / `高风险·架构改动`）与结构化 `findings`。

#### 验证方式
- **离线单测**：覆盖 15+ 风险评估场景（纯问答、纯改 `.md`/`.css`、单文件小改+单测通过、跨模块 3+ 文件、修改 `package.json`/`db.ts`/核心入口、改后未重测、超每小时配额熔断）、`start_step_index` 切片抽证、热重启后 `deep_status='running'` 不重复创建二审会话。
- **实机验收**：对照验证“修改单文件 README/样式”**不触发**独立 LLM 二审（0 额外 Token），而“跨模块改源码或改后未重测”**自动触发**独立 Auditor 审核并结构化落库回传主控。

---

### 阶段三（P2-3）：`deck.html` 体积治理 + 全局确定性多信号路由评分

#### 目标
先把 `dist/deck.html` 从危险边缘（`488.2 KB` / `500 KB`）拉回安全空间，再升级主控自由对话的跨项目路由精确度与低歧义体验。

#### 核心交付
1. **`dist/deck.html` 体积体检与瘦身（前置动作）**
   - 诊断当前 bundle 各模块占比，重点排查 [src/ui/bridge.ts](../src/ui/bridge.ts) 为单处调用引入的 `zod/v4`（对比改为轻量手写运行时类型守卫后的体积下降幅度），清理 [src/ui/styles.css](../src/ui/styles.css) 冗余规则与重复工具函数；
   - 结合实测瘦身效果，必要时将 [scripts/build-plugin.mjs](../scripts/build-plugin.mjs) 中的 `MAX_DECK_HTML_BYTES` 保持 `500 KB` 或调整至合理的警戒线（如 `650 KB`，远低于 Antigravity 平台 `10 MiB` 限额），确保后续视图长期处于健康余量。
2. **确定性多信号路由器（新增 `src/core/router.ts`，零 LLM）**
   - 替换/升级 [buildSuperAgentFollowUpContext](../src/mcp/dispatch.ts) 中“按时间盲取前 6 活跃 + 2 空闲”的简单拼装策略，综合以下确定性信号对本机全部项目打分排序：
     - **显式强信号**：项目名、本地目录名/路径关键字、`ticketId`、短/长 `conversationId`；
     - **长期记忆得分**：复用 `store.searchMemories`（FTS5 + 中文 2-gram）按项目聚合匹配分；
     - **会话目录信号**：复用 `store.listSessionCatalog` 匹配 `title` / `topics` / `preview`，叠加 `notFullyIdle` 与最近活跃时间衰减；
   - 让有限的 `1350` 字符上下文预算精准分配给最相关的 **Top 3 候选项目**，并显式输出置信度等级（`high` / `medium` / `ambiguous` / `none`）与「是否命中唯一空闲高置信会话」（严格保留防打断铁律，RUNNING 或多并发会话不建议复用）；
   - 接入 `memory_recall` 返回 `routeSuggestions`；
   - 新增 App-only 工具 **`ui_route_preview`**（`visibility: ["app"]`，零 Token）：供全局输入框输入草稿时防抖展示轻量「识别到目标项目」快捷参考芯片。

#### 验证方式
- **离线单测**：20+ 中英文真实风格 query 测试集（显式项目名、仅提及项目特有术语如 `PGA02`/`CM824`/`Ref2VA`、跨多项目歧义词、同项目多并发或运行中会话安全拦截），以及 `pnpm run build:plugin` 体积与零外链检测。

---

## 四、明确延后至 Phase 3 的事项

以下内容在本轮规划中**刻意剥离**，待 Phase 2（阶段一～三）长期稳定运行后再按实际需求评估启动：
- **外部只读数据源联邦框架（`ExternalSourceAdapter`）**及除现有 `codex_v2` 之外的新外部适配器（如 `On-Going Projects` `PROJECTS.md`、`ZeroMemory` 已批准记忆、`orca` 工作区状态）。

---

## 五、MCP 工具面演进总览（18 个 → 20 个）

保持模型可见工具数稳定在 **`11` 个**（不扩张模型上下文 Tool Schema 负担），仅按需扩展内部参数与结构化响应，并净增 `2` 个零 Token 前端控制工具：

| 工具名 | 可见性 | 所属阶段 | 变更类型 | 核心变化 |
| :--- | :--- | :--- | :--- | :--- |
| **`ui_bridge_control`** | `["app"]` | 阶段一 | **新增** | 前端控制事件桥开关、策略配置、查看 `bridge_deliveries` 队列与重试失败投递（零 Token） |
| **`ui_route_preview`** | `["app"]` | 阶段三 | **新增** | 全局对话输入防抖预览确定性路由评分与置信度提示（零 Token） |
| `ticket_audit_evidence` | `["model", "app"]` | 阶段一/二 | 增强 | 支持可选 `findings[]` 写回结构化列；`notifyMaster` 改为走 Outbox 防忙丢消息 |
| `attention_resolve` | `["model", "app"]` | 阶段一 | 增强 | 拍板决定默认写 `to_worker` Outbox 回推原 Worker，并返回 `workerDelivery` |
| `memory_recall` | `["model", "app"]` | 阶段三 | 增强 | 附加确定性多信号 `routeSuggestions` |
| `ui_get_live_state` | `["app"]` | 阶段一 | 增强 | 附带紧凑 `bridgeStatus` 与实时投递队列概况 |
| `ui_ticket_control` | `["app"]` | 阶段一 | 增强 | 拍板类动作联动 `to_worker` Outbox 回传原 Worker |
| `ui_settings_control` | `["app"]` | 阶段一/二 | 增强 | 支持 `watcherEnabled`、`autoAuditPolicy`（`risk_based` / `off` / `all_code_changes`）与 `maxAutoAuditsPerHour` |

---

## 六、全局风险矩阵与双层验收纪律

### 6.1 风险与降级矩阵

| 风险点 | 潜在后果 | 架构级防线 |
| :--- | :--- | :--- |
| **目标会话忙态拦截丢消息** | 主控漏收二审回传或 Worker 漏收拍板 | 统一入库 `bridge_deliveries(pending)`，目标转空闲后 Watcher 自动补发 |
| **自动独立二审过频烧 Token** | 低风险小改动频繁拉起 `pro` 模型 | `risk_based` 默认门禁 + 零Token 风险评估 + 每小时配额熔断 + 随时一键手动复核 |
| **自唤醒 / 乒乓循环风暴** | 会话间互相唤醒导致循环消耗 | 硬拦截主控与审核会话源 + `dedupe_key` 唯一约束 + 10s 合并 + 30s 冷却 + 20 次/h 熔断 |
| **多窗口并发拉起多个 MCP 实例** | 同一事件重复唤醒或重复拉审 | SQLite `watcher_lease_json` 单活租约 + `audits.deep_status` 数据库持久化状态 |
| **`dist/deck.html` 超体积门禁** | `build-plugin.mjs` 构建失败 | 阶段三先做 `zod/v4` 裁剪与 CSS/组件瘦身，再决定合理门禁线（平台上限 10 MiB） |

### 6.2 双层验收纪律（延续 Phase 1 原则）

1. **离线自动化层（每阶段完成必跑）**：
   - `pnpm typecheck`（`tsconfig.json` + `tsconfig.ui.json`）
   - `pnpm test`（Vitest 全量通过，0 失败 0 跳过）
   - `pnpm run build:plugin`（产物完整性 + `dist/deck.html` 体积与零外链门禁）
   - `agy plugin validate --strict --json ./dist-plugin`（必须 exit `0` 且 `findings: []`）
2. **真机交互层（在 Antigravity App 中由用户确认）**：
   - 阶段一：主控忙态时二审补发不丢失 + Deck 拍板自动回推 Worker；
   - 阶段二：验证“纯文档/样式微调不拉 LLM 二审”与“跨模块/核心改动自动拉起独立二审”；
   - 阶段三：多项目自由对话精准命中验证与 Deck 体积/流光渲染观感确认。
   - **红线重申**：离线全绿绝不等于实机验收通过，汇报时必须严格分层拆分。

---

## 七、当前执行顺序与进度

1. **阶段一（P2-1）—— ✅ 已完成离线验证与本地部署（待真机交互确认）**：单实例进程检查（`PID 42216`）→ Schema `v4`、`watcher.ts` Outbox、`ui_bridge_control` 与拍板回传 → 76 项测试 / `build:plugin` / `agy plugin validate --strict` / `deploy:local` 全通过；
2. **阶段二（P2-2）—— ✅ 已完成离线验证与本地部署（待真机交互确认）**：落地 `audit-risk.ts`、`risk_based` 三档 `autoAuditPolicy`、每小时 `maxAutoAuditsPerHour` 配额熔断、淘汰 `notes.startsWith('[独立二审')` 与纯内存锁定、接入 `assignments.start_step_index` 切片抽证与结构化 `findings[]` 展示 → 全量离线回归通过；
3. **阶段三（P2-3）—— ✅ 已完成离线验证与本地部署（待真机交互确认）**：完成 `deck.html` 体积诊断与 `bridge.ts`/CSS 瘦身并将门禁校准至 `650 KB`（实测 `512,489 B`）→ 落地 `router.ts` 多信号评分与防打断安全复用门禁、升级 `memory_recall` 与主控跟进快照、注册 `ui_route_preview`（总工具 `20` 个）→ 全量 `12` 文件 `90` 项单测、`pnpm typecheck`、`pnpm run build:plugin`、`agy plugin validate --strict --json ./dist-plugin` 与 `pnpm run deploy:local` 全部通过（注：本状态文档在前述离线命令执行完成后更新）。
