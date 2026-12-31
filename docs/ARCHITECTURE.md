# SuperAgent Deck (`superagent-deck`) 架构设计文档

本文档记录 `superagent-deck` 的核心设计思想、Antigravity 本机实测数据接口、插件契约、SQLite 状态模型、MCP 工具面以及流光 UI 规范，作为后续实现的唯一技术基准。

---

## 1. 借鉴 `dsh-superagent-prototype` 与个人化改造

通过阅读 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（`000-philosophy.md`、`001-domain.md`、`003-execution.md`、`005-panel.md`、`007-architecture.md`、`prompts/orchestrator.md`、`prompts/dispatch.md`、`prompts/worker.md`），提取必须保留的核心机制并做如下适配：

| 维度 | `dsh-superagent-prototype` 原型 | 本项目 `superagent-deck` 个人版设计 |
| :--- | :--- | :--- |
| **核心原则** | 注意力最小化：仅在需要人工决策或可验收成果时打扰人 | 看板默认高亮 `attention` / `review` / `blocked` / `working`；空闲项目安静折叠 |
| **角色分离** | Router（`orchestrator`）只看摘要和元信息，不直接钻代码；Worker 独占执行 | `superagent` 主 Agent 负责路由、汇总、派单与二审；各项目对话或 `auditor` 子 Agent 负责查代码和证据 |
| **状态建模** | Ticket（工单）独立于单次 Executor Session（Assignment） | `tickets` + `assignments` 独立建模，对话重启、`/compact` 续跑后工单与审核历史不断档 |
| **结构化状态** | 明确禁止从自由文本猜是否等待人工，必须用结构化工具申报 | 提供 `worker_report` 与 `worker_ask_attention`，并用 `Stop` Hook + `transcript.jsonl` 证据抽取兜底未调用工具的对话 |
| **面板三问** | 1) 现在需要我做什么？2) 系统健康吗？3) 某件事完整历史是什么？ | 看板顶部直出「待拍板 / 待验收 / 告警」，中部展示「各项目流光实时态势」，右侧抽屉看证据链 |
| **管理范围** | 单 GitHub 仓库 + GitHub/飞书多人准入 | 单人统筹本机 **22+ Antigravity Projects** 与 **200+ 对话**（覆盖嵌入式、硬件、视频、桌面工具等非 GitHub 场景） |

---

## 2. 本机 Antigravity 实测接口与数据源（2026-12-13）

> 以下路径与字段均在本机实测确认，第一期仅以 **Antigravity App（`hub-2.40.0`）** 的本地数据目录为准。

### 2.1 数据存储隔离注意
- Antigravity App 数据目录：`~/.gemini/antigravity`
- Antigravity CLI (`agy`) 数据目录：`~/.gemini/antigravity-cli`（**两套独立存储**）
- 若希望 Worker 对话在 Antigravity App 界面中可见、可点击介入，**必须通过 Antigravity App 的 `ConversationService` 建对话并读取 App 数据目录**，不要把派单落到 `agy -p` 独立存储中。

### 2.2 本机只读数据源清单

1. **项目列表 (`~/.gemini/config/projects/*.json`)**
   - 实测共 22+ 个配置文件（含 `default-cli-project.json`、`example-plugin/daemon`、`swarm/swarm_board` 等无本地目录的辅助项目）。
   - JSON 字段结构（以实际样本为准）：
     - `id`: string（项目 UUID，如 `"00000000-0000-4000-8000-000000000001"`）
     - `name`: string（显示名称，如 `"DemoProject"`）
     - `projectResources.resources[]`: 每个元素可能含 `folderUri` 或 `gitFolder.folderUri`（如 `"file:///d%3A/Projects/DemoProject"`，Windows 需 `decodeURIComponent` 并规范化盘符斜杠）；部分内部项目 `resources` 为空数组，另有未归属项目的对话 `project_id = "outside-of-project"`。

2. **对话汇总索引库 (`~/.gemini/antigravity/conversation_summaries.db`)**
   - 打开方式：**必须使用 `{ readOnly: true }`**（`node:sqlite` `DatabaseSync`）。
   - 已验证表结构：
     - `conversation_summaries`（实测 222 行）：
       `conversation_id` (PK), `title`, `preview`, `step_count`, `last_modified_time`, `workspace_uris`, `status`, `source`, `project_id`, `agent_name`, `parent_conversation_id`, `nesting_depth`, `battle_id`, `winning_conversation_id`, `not_fully_idle`, `killed`, `last_user_input_time`, `last_user_input_step_index`, `app_data_dir`, `raw_summary`, `group_id`。
     - `conversations_fts`（FTS5 虚表）：
       `conversation_id`, `chunk_index`, `chunk_first_step`, `chunk_last_step`, `last_modified_time`, `step_count`, `last_step_created_at`, `archived`, `user_step_byte_offsets`, `agent_step_byte_offsets`, `title`, `workspace`, `project`, `user_body`, `agent_body`（`tokenize = 'unicode61 remove_diacritics 2'`）。

3. **对话实时轨迹 (`~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/transcript.jsonl`)**
   - 每行一个 JSON 对象，已验证字段：
     - `USER_INPUT`: `step_index`, `source`, `type`, `status`, `created_at`, `content`
     - `PLANNER_RESPONSE`: `step_index`, `source`, `type`, `status`, `created_at`, `model`, `input_tokens`, `cache_read_tokens`, `output_tokens`, `thinking`, `tool_calls`
     - `GENERIC`（工具调用步骤）: `step_index`, `source`, `type`, `status`, `created_at`, `content`, 可选 `truncated_fields`

4. **本地 Language Server RPC**
   - **ConversationService（Connect HTTP+JSON）**：
     - 地址：`http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>`
     - 请求头：`Content-Type: application/json`、`Connect-Protocol-Version: 1`、`x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`
     - 核心方法：`CreateConversation`（`projectId`, `environmentId`, `title`, `tags`, `model`, `prompt`）、`ListConversations`、`GetConversation`、`UpdateConversation`、`DeleteConversation`。
   - **MCP 热重启 RPC（开发期便利）**：
     - `POST http://${ANTIGRAVITY_LS_ADDRESS}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`
     - 请求头：`Content-Type: application/json`、`x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}`
     - 请求体：`{"serverName": "superagent-deck_core"}`

---

## 3. 整体三层架构

```text
┌───────────────────────────────────────────────────────────────────────────┐
│  Layer 1: 交互与表现层（Antigravity App 原生渲染）                          │
│  ├── agents/superagent.md   (mainAgent: true — 唯一总控指挥官对话入口)     │
│  ├── agents/auditor.md      (subagent: true  — 只读独立证据审核员)         │
│  ├── skills/superagent/SKILL.md (工作流规范、/superagent 快捷指令)         │
│  └── MCP App UI: ui://superagent-deck/deck.html (构建限制 < 650 KiB)      │
│       ├── 左侧栏全屏 (global): 22+ 项目三主题流光矩阵 + 多Scope协同/排障队列│
│       ├── 侧边栏分屏 (aux_pane): 紧贴 SuperAgent 右侧，联动直连或主控对话  │
│       └── 对话内嵌卡 (inline): 调用 deck_overview 时在聊天流内嵌紧凑摘要卡  │
└───────────────────────────────▲───────────────────────▲───────────────────┘
                                │ postMessage JSON-RPC  │ stdio MCP Tools
                                │ (app-only 轮询)       │ (model 可见工具)
┌───────────────────────────────┴───────────────────────┴───────────────────┐
│  Layer 2: 控制面、事件桥与数据层 (dist/mcp-server.mjs)                     │
│  ├── 持久化账本 (SQLite WAL v10): ${PLUGIN_DATA}/superagent.db            │
│  ├── 长期记忆与路由器: project_memories_fts + session_catalog + router.ts │
│  ├── 内嵌事件桥与 Outbox: watcher.ts (PID+TTL租约) + bridge_deliveries    │
│  ├── 证据抽取与分级门禁: transcript.ts + audit-risk.ts + bounded revise   │
│  ├── 运维脱敏日志: ${PLUGIN_DATA}/bridge.log (512KB 自动轮转，fail-open)  │
│  └── 派单执行器: ConversationService HTTP 客户端（含 shell 降级回退方案）   │
└───────────────────────────────▲───────────────────────────────────────────┘
                                │ SQLite WAL 写入事件 & 尾读摘要
┌───────────────────────────────┴───────────────────────────────────────────┐
│  Layer 3: 轻量生命周期采集层 (hooks.json)                                  │
│  └── SessionStart + Stop Hook (dist/hook-lifecycle.mjs, <50ms, fail-open) │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Antigravity 插件包结构与平台契约

插件包构建输出在 `dist-plugin/` 并同步至 `~/.gemini/config/plugins/superagent-deck/`：

```text
superagent-deck/
├── plugin.json                # 严格遵守 schema（name: "superagent-deck", displayName: "SuperAgent Deck"）
├── README.md                  # 插件说明
├── assets/
│   └── logo.svg               # 1:1 方形图标，含 ~10% 透明留白，亮/暗主题均清晰
├── mcp_config.json            # MCP server key: "core" -> 运行时名称 "superagent-deck_core"
├── hooks.json                 # 仅挂 SessionStart 和 Stop，命令使用相对路径 node ./dist/hook-lifecycle.mjs
├── agents/
│   ├── superagent.md          # mainAgent: true，配备控制面与只读工具，负责汇总、派单、二审、拍板
│   └── auditor.md             # subagent: true，提示词要求只读核验，未配置工具白名单
├── skills/
│   └── superagent/SKILL.md    # /superagent 技能与标准汇报/派单 SOP
└── dist/
    ├── mcp-server.mjs         # esbuild 单文件 ESM
    ├── hook-lifecycle.mjs     # esbuild 单文件 ESM
    └── deck.html              # Vite + vite-plugin-singlefile 单文件 MCP App
```

### 4.1 关键平台契约明细
1. **`plugin.json` 合法字段限制**：Schema 设置了 `"additionalProperties": false`，仅允许 `$schema`, `name`, `displayName`, `description`, `version`, `disabled`, `logo`, `suggestedPrompts`（最多 3 条）, `skills`, `author`, `homepage`, `repository`, `license`, `keywords`, `extensions`；`name` 与 `displayName` 不得以 `"Antigravity"`、`"Gemini"`、`"Claude"`、`"Cursor"` 开头。
2. **`mcp_config.json` 变量规范**：
   - 使用 `${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}`（**不可在 `"env"` 里重复定义 `PLUGIN_ROOT` / `PLUGIN_DATA`**）。
   - 支持可选环境变量 `SUPERAGENT_DEV_HTML`（开发期指向 `<repo-root>/dist/deck.html` 以实现改 UI 零重启刷新）。
3. **MCP App 视图规则**：
   - 资源 URI：`ui://superagent-deck/deck.html`，MIME：`text/html;profile=mcp-app`，限额 10 MiB。
   - **入口分离**：带 `com.google.antigravity/ui` `entrypoints` 的工具在对话中不会内联渲染，且点击侧栏/左侧菜单启动时会传 `{}` 空参数。因此拆为：
     - `open_deck`：挂载 `entrypoints: [{"type": "aux_pane", "title": "SuperAgent Deck", "hideFloatingComposer": true}, {"type": "global", "title": "SuperAgent Deck"}]`，所有参数可选；
     - `deck_overview`：仅挂载 `_meta.ui.resourceUri`（无 `entrypoints`），用于在 SuperAgent 对话流中渲染紧凑内联态卡片。
   - **CSP 限制**：默认 `default-src 'none'`，禁止外部脚本/CDN/fetch/WebSocket；所有前后端通信统一走 `@modelcontextprotocol/ext-apps` 的 `app.callServerTool()`（并发上限 24）。
   - **无 Teardown 通知**：视图关闭时不发 `ui/resource-teardown`，任何勾选/归档/状态变更必须立即通过 app-only 工具写回 SQLite。
   - **Surface 能力差异**：`global` 全屏页不提供 `message` 与 `updateModelContext`，UI 必须根据 `app.getHostCapabilities()` 动态显隐「发送到对话」按钮；`aux_pane` 则支持 `app.sendMessage()`、`app.updateModelContext()` 以及 `com.google.antigravity/toggle-aux-pane`。

---

## 5. SQLite WAL 数据模型（`superagent.db`，Schema `v10`）

插件依次查找 `--data-dir`、`PLUGIN_DATA`，两者均未提供时使用 `~/.gemini/antigravity/plugin_data/superagent-deck`。MCP 服务从该目录读取 `settings.json`。若配置了有效的 `memoryStorageDir`，服务使用该目录中的 `superagent.db`，否则使用插件数据目录中的同名文件。

账本启用 WAL 和外键约束，默认锁等待时间为 3,000 ms。Schema v10 包含 **16 张基础表和 1 张 FTS5 虚表**，以 [db.ts](../src/core/db.ts) 的建表与迁移逻辑为准。

### 5.1 核心表与扩展表设计

1. **`schema_meta`（元数据与单活租约）**
   - `schema_version = '10'` 记录账本版本，`watcher_lease_json` 与 `watcher_policy_json` 保存单活租约和守护策略，`summary_auto_since` 保存自动轻量整理的时间下限。

2. **`tickets`（工单主表）**
   - `id` TEXT PK（如 `tkt_...`）、`project_id`、`project_name`、`title`、`goal`
   - `stage` TEXT NOT NULL（封闭枚举：`person/attention` | `person/review` | `person/blocked` | `working/queued` | `working/active` | `idle` | `completed` | `dropped` | `stopped`）
   - `priority` INTEGER DEFAULT 0、`pinned` INTEGER DEFAULT 0、`heartbeat_interval_sec` INTEGER DEFAULT 300、`active_assignment_id` TEXT、`created_at`、`updated_at`

3. **`assignments`（派工与对话绑定表）**
   - `id` TEXT PK、`ticket_id` REFERENCES `tickets(id)`、`conversation_id` TEXT NOT NULL UNIQUE、`project_id`
   - `status` TEXT NOT NULL（`pending` | `running` | `idle` | `ended` | `failed`）、`start_step_index` INTEGER（Schema v4 隔离派单起止步数）、`started_at`、`ended_at`、`last_heartbeat_at`

4. **`reports`（结构化进展与完成汇报）**
   - `id`、`ticket_id`、`assignment_id`、`conversation_id`、`kind`（`progress` | `waiting` | `ready` | `blocked` | `failed` | `dropped`）、`summary`、`progress_pct`、`next_step`、`verified_offline`、`pending_external`、`source`（`worker_tool` | `stop_hook` | `audit`）、`created_at`

5. **`attentions`（待人工拍板队列）**
   - `id`、`ticket_id`、`conversation_id`、`question`、`options_json`、`status`（`pending` | `resolved` | `dismissed`）、`resolution`、`created_at`、`resolved_at`

6. **`audits`（独立证据二审记录，Schema v4 结构化扩展）**
   - `id`、`ticket_id`、`conversation_id`、`verdict`（`pass_offline` | `pass_with_pending` | `incomplete` | `contradiction` | `failed`）、`evidence_json`、`notes`、`audited_at`
   - 结构化列（替代字符串硬匹配）：`audit_tier`（`rule_auto` | `manual_rule` | `deep_ai`）、`deep_status`（`none` | `queued` | `running` | `completed` | `failed`）、`recommendation`（`approve` | `revise` | `needs_human`）、`requirement_summary`、`auditor_conversation_id`、`risk_level`（`none` | `low` | `medium` | `high`）、`risk_score`、`risk_reasons_json`、`findings_json`

7. **`activity_events`（轻量生命周期与异常事件流）**
   - `id` AUTOINCREMENT、`conversation_id`、`project_id`、`event_type`（含 `session_start` | `stop` | `dispatch` | `report` | `attention` | `audit` | `revise` | `bridge` 等）、`payload_json`、`created_at`

8. **`transcript_cursors`（增量读取字节游标缓存）**
   - `conversation_id` PK、`byte_offset`、`file_size`、`mtime_ms`、`last_step_index`、`last_tool_name`、`last_tool_summary`、`last_step_at`、`snapshot_json`

9. **`project_memories` & `project_memories_fts`（长期工程记忆与 FTS5 全文检索）**
   - 储存项目 `kind` / `fact_key`（支持按 `factKey` 自动取代旧版本）、`verification_tier`（`user_stated` | `verified_offline` | `verified_real_device` | `inferred`）、`status`、`source_type`、`supersedes_id`；`project_memories_fts` 使用 `unicode61 remove_diacritics 2` 并在代码层支持中文 2-gram 自动回退匹配。

10. **`session_catalog`（全机项目历史会话目录缓存）**
    - 记录 `conversation_id`、`project_id`、`project_name`、`title`、`preview`、`status`、`step_count`、`last_modified_time`、`last_modified_ms`、`not_fully_idle`、`topics_json`、`indexed_at`。

11. **`bridge_deliveries`（后台事件桥防丢 Outbox 队列）**
    - `id`、`dedupe_key` UNIQUE、`direction`（`to_commander` | `to_worker` | `to_auditor`）、`target_conversation_id`、`source_ticket_id`、`source_conversation_id`、`trigger_type`（含 `worker_attention`、`attention_resolved`、`worker_stalled`、`audit_high_risk`、`audit_revise`、`direct_chat_sync` 等）、`payload_text`、`payload_preview`、`status`（`pending` | `sent` | `skipped` | `suppressed` | `failed`）、`attempt_count`、`next_retry_at`、`last_error`、`created_at`、`sent_at`

12. **`media_reviews`（图片与视频审核，Schema v5）**
    - 按工单、会话、规范文件路径和文件指纹去重，记录版本、预审意见、人工决定及时间点。以 `media_review` 类型的事件桥记录回传原 Worker。

13. **`text_results`（文字成果）**
    - 按会话和步号去重，保存答复、摘录与已阅时间 `read_at`。验收决定、意见和决定时间分别存入 `decision`、`decision_note`、`decided_at`，标记已阅不会批准工单。

14. **`result_summaries`（轻量整理）**
    - 以 `(result_id, model)` 为主键，记录整理会话、状态、正文和结构化结论 `structured_json`。

15. **`ticket_dispatches`（派单队列）**
    - 每个工单最多一条记录，保存读写模式、派发内容和状态（`waiting`、`sending`、`issued`），按 `seq` 排序。

16. **`deliverable_reviews`（单件交付物审核）**
    - 按 `target_key` 标识审核对象，记录场景、状态、结论、问题、模型和审核会话。可按报告、工单或会话查询审核历史。视觉先审结果与 `media_reviews` 中的人工决定分开保存。

## 6. MCP 工具面契约设计（1 UI 资源 + 22 注册工具）

所有模型可见工具返回值控制精简（严格远低于 1 MiB 轨迹限制），大段原始轨迹、多轮会话和列表筛选由 `["app"]` 工具按需取用。

### 6.1 模型可见工具（`11` 个，`visibility: ["model", "app"]`）
| 工具名 | 职责 | 关键输入 / 输出 |
| :--- | :--- | :--- |
| `open_deck` | 打开 `global` 全屏或 `aux_pane` 侧边栏流光指挥台 | 全参数可选（支持 `{}`），返回轻量态势计数文本 + `structuredContent` |
| `deck_overview` | 在 SuperAgent 对话内渲染内联态势摘要卡 | 可选 `filter`/`limit`，返回待拍板/待验收/运行中摘要及内联 UI 数据 |
| `project_inspect` | 查询 22+ 项目概况、近期对话与 `conversations_fts` 历史检索 | 可选 `projectId`、`query`、`limit` |
| `ticket_dispatch` | 创建工单并派发或绑定 Worker 对话 | `projectId`、`title`、`prompt`、`model?`、`targetConversationId?`、`bindTicketId?`（支持 `direct_rpc` 与 `shell_fallback`） |
| `ticket_audit_evidence` | 提取对话/工单证据或提交独立二审裁决与发现 | 支持 `ticketId`/`conversationId` 抽证与 `recommendation`（`approve`/`revise`/`needs_human`）、`findings` 写入；`revise` 按 `maxAutoReviseRounds` 有界自动回推原 Worker |
| `attention_resolve` | 记录用户拍板或验收决定（支持无工单普通会话） | `attentionId`/`ticketId`/`conversationId`/`projectId`、`decision`；可按策略自动向原 Worker 下发 `attention_resolved` |
| `worker_report` | Worker 显式结构化上报进度/结果/阻塞 | `conversationId`、`kind`、`summary`、`verifiedOffline[]`、`pendingExternal[]`、`artifacts[]`、`mediaAnalysis` |
| `worker_ask_attention` | Worker 提交唯一一个需人拍板的问题 | `conversationId`、`question`、`options?` |
| `memory_recall` | 按查询与项目召回活跃记忆及关联会话预算包 | `query?`、`projectId?`、`kind?`、`limit?`、`budgetChars?` |
| `memory_save` | 沉淀决策、约束、踩坑与里程碑（同 `factKey` 自动取代） | `projectId`、`kind`、`title`、`content`、`verificationTier` |
| `memory_sync` | 全机扫描项目列表、`session_catalog` 与只读 Codex 归档 | `includeCodex?` |

### 6.2 仅前端可见的工具（`11` 个，`visibility: ["app"]`）

看板轮询不消耗模型 Token。派单、发消息、轻量整理和严格审核等操作可能另行触发模型调用。

| 工具名 | 职责 |
| :--- | :--- |
| `ui_get_live_state` | 增量聚合 `projects/*.json` + `conversation_summaries.db` + `transcript.jsonl` 实时动作 + `superagent.db` 工单/二审/事件桥态势 |
| `ui_get_ticket_detail` | 按需拉取任意项目/工单的完整报告、拍板、命令与修改文件证据、`findings` 与 `reviseStatus` |
| `ui_ticket_control` | 看板即时持久控制（验收通过、停用/删除、置顶、手动拉起独立二审、`revise` 手动补发与证据重抽） |
| `ui_send_message` | 对话窗直发消息给置顶主控、独立审核会话或项目 Worker（支持模型选择、去重 `dedupeKey` 与忙态 `enqueueOnBusy` 入队） |
| `ui_memory_control` | 在项目详情抽屉查看、添加或作废历史记忆条目 |
| `ui_settings_control` | 读取/更新授权状态、跨盘迁库、主控、执行、审核与整理模型、`autoTextSummary`、`autoAuditPolicy`、`maxAutoAuditsPerHour`、`maxAutoReviseRounds`、`themeMode` 与清理策略 |
| `ui_bridge_control` | 事件桥状态查询、启停切换、`WatcherPolicy` 阈值与 6 个唤醒开关更新、Outbox `list_deliveries` / `retry` / `flush` |
| `ui_get_conversation_thread` | 读取任意主控/审核/项目会话的多轮消息正文、中间步骤折叠与 `ConversationDispatchLink` 派单回执 |
| `ui_text_results` | [交付验收台](./TEXT_RESULTS.md) · 分轮阅读、交付物详情、文档预览、已阅、原会话追问、按模型整理和验收决定 |
| `ui_media_review` | [成果审核](./MEDIA_REVIEW.md) · 候选、版本、原消息媒体链接、外部打开、视频时间索引、384 KiB 文件分块、预审与人工裁决 |
| `ui_route_preview` | 输入防抖调用确定性路由器 `router.ts` 返回多候选分数、依据与高置信安全会话建议（零 Token） |

---

## 7. 实时动作感知与流光视觉规范

### 7.1 零侵入实时感知与“疑似卡弹窗”启发式
1. **增量尾读策略**：
   - `ui_get_live_state` 先查 `conversation_summaries.db` 中 `not_fully_idle = 1` 或最近 N 分钟内更新的对话（通常同时活跃仅 1–5 个），再加上所有处于 `working/*` 阶段的绑定对话。
   - 仅当目标 `transcript.jsonl` 的 `size !== cursor.file_size` 或 `mtime_ms !== cursor.mtime_ms` 时，从 `cursor.byte_offset` 起用 `fs.openSync` + `read` 增量读取新增字节；若末尾未以 `\n` 结尾，截断保留至最后一个 `\n`，确保半行不报错。
2. **当前动作提取**：
   - 解析最新 `GENERIC` / `PLANNER_RESPONSE` 行中的工具名（如 `run_command`、`edit_file`、`read_file`、`mcp_*`）与 `toolSummary` / 简短参数，生成单行实时胶囊（例：`运行命令: pnpm test · 12s`）。
3. **疑似卡在审批弹窗 / 静默超时提示**：
   - 当 `not_fully_idle = 1`（或 `RUN_STATE_RUNNING`）且 `transcript.jsonl` 最新步骤长时间无新增字节（默认阈值 `180s` 可配），在 UI 卡片高亮提示 **「静默超时 — 疑似等待人工工具审批或卡死」**，避免后台对话悄悄停摆。

### 7.2 状态驱动的纯 CSS 流光视觉系统与三主题支持
遵循“平时低噪、有事一眼看清”与单层玻璃约束（节点卡片本身禁用 `backdrop-filter`，禁止 WebGL/Three.js/持续重绘 Canvas），流光动效与三套主题（`ice` 冰晶蓝、`space` 深空暗黑、`aurora` 极光青紫，支持 `system` 随宿主主题切换）直接映射工单/对话状态：

| 状态 | 卡片边框与光效（CSS GPU 合成） | 内部辅助动效与性能纪律 | 排列优先级 |
| :--- | :--- | :--- | :--- |
| **`person/attention`**（待拍板） | **琥珀金双环呼吸微光**（`box-shadow` / `opacity` 缓变） | 问题摘要高亮 + 快捷操作按钮 | 第 1 优先级（顶栏与待办汇总区） |
| **`person/blocked` / `stalled`**（受阻/卡弹窗） | **珊瑚红脉冲警示描边** | 错误摘要或静默计时器 | 第 2 优先级（告警高亮） |
| **`person/review`**（待验收 / `revise` 整改中） | **翠绿静态微光描边**（整改投递中以温和脉冲区分，不虚报结果） | 显示二审结论、风险分级徽章与退回整改状态 | 第 3 优先级 |
| **`working/active`**（执行中） | **旋转光学流光边框**：`CSS @property --beam-angle` 驱动 `conic-gradient` 沿圆角边框匀速扫过 | 当前步骤条 + 实时耗时；TreeConnectors 按事件 ID 去重一次性沿连线脉冲，不随轮询重播 | 第 4 优先级（主矩阵高亮） |
| **`idle` / 空闲项目** | **无动效**低对比度 1px 描边 | 默认折叠为紧凑节点，仅展示项目名与最近活跃时间 | 底部收纳区 |

> **辅助可访问性与显存保护**：监听 `document.hidden` 自动暂停动画与轮询；支持 `prefers-reduced-motion: reduce`（静态线条与文字）、`prefers-reduced-transparency: reduce`（退回实色表面）与 `prefers-contrast: more`（加强边框对比度）。

---

## 8. 运行边界、门禁与后续保留事项

1. **事件桥取代独立 Sidecar**：`watcher.ts` 直接内嵌在单 MCP Server 进程内，通过 `schema_meta.watcher_lease_json` 抢占单活并经 `SendUserCascadeMessage` 投递；遇目标忙态时进入 `bridge_deliveries`（`BUSY_RETRY_DELAY_MS = 5_000`），持续忙碌 24 小时转为可手动重试的失败项。发送失败达到 `MAX_DELIVERY_ATTEMPTS = 12` 标记 `failed` 并写入 `activity_events` 与脱敏 `bridge.log`。`to_worker` 通道（人工拍板回推与 `audit_revise`）绕过对主控的小时唤醒熔断，但仍受 `maxAutoReviseRounds` 上限约束。
2. **明确延后的能力边界**：
   - `ExternalSourceAdapter` 外部只读数据源联邦（如 `On-Going Projects` `PROJECTS.md`、`ZeroMemory`、`Orca` 工作区状态）；
   - 冷启动 `DISABLED_BY_ADMIN` 自动调用 `RefreshMcpServers` 自愈实测；
   - 语义向量/Embedding 记忆检索。
