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
│  └── MCP App UI: ui://superagent-deck/deck.html (单文件 HTML < 500KB)      │
│       ├── 左侧栏全屏 (global): 22+ 项目流光全景矩阵 + 待拍板/待验收中心       │
│       ├── 侧边栏分屏 (aux_pane): 紧贴 SuperAgent 右侧，点击卡片联动发指令  │
│       └── 对话内嵌卡 (inline): 调用 deck_overview 时在聊天流内嵌紧凑摘要卡  │
└───────────────────────────────▲───────────────────────▲───────────────────┘
                                │ postMessage JSON-RPC  │ stdio MCP Tools
                                │ (app-only 零Token)    │ (model 可见工具)
┌───────────────────────────────┴───────────────────────┴───────────────────┐
│  Layer 2: 控制面与数据层 (dist/mcp-server.mjs)                             │
│  ├── 持久化账本 (SQLite WAL): ${PLUGIN_DATA}/superagent.db                 │
│  ├── 只读感知适配器: projects/*.json + conversation_summaries.db +         │
│  │                  transcript.jsonl 增量字节偏移量解析                     │
│  ├── 证据抽取引擎: 提取命令、退出码、修改文件、未验声明与截断标记            │
│  └── 派单执行器: ConversationService HTTP 客户端（含 shell 降级回退方案）   │
└───────────────────────────────▲───────────────────────────────────────────┘
                                │ SQLite WAL 写入事件
┌───────────────────────────────┴───────────────────────────────────────────┐
│  Layer 3: 生命周期采集层 (hooks.json) & 二期后台唤醒层                      │
│  ├── 第一期: SessionStart + Stop Hook (dist/hook-lifecycle.mjs, <50ms)     │
│  └── 第二期 [Deferred]: 无头 Sidecar (sidecars/watcher/) + agentapi        │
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
│   └── auditor.md             # subagent: true，tools 仅限只读检查与证据核对工具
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

## 5. SQLite WAL 数据模型（`superagent.db`）

数据库路径优先级：`--data-dir` 参数 > `process.env.PLUGIN_DATA` > `path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'superagent-deck')` 下的 `superagent.db`。
连接时启用 `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;`。

### 5.1 核心表设计

1. **`tickets`（工单主表）**
   - `id` TEXT PK（如 `tkt_01J...`）
   - `project_id` TEXT NOT NULL
   - `project_name` TEXT NOT NULL
   - `title` TEXT NOT NULL
   - `goal` TEXT NOT NULL（用户原始要求与验收标准）
   - `stage` TEXT NOT NULL（封闭枚举：`person/attention` | `person/review` | `person/blocked` | `working/queued` | `working/active` | `idle` | `completed` | `dropped` | `stopped`）
   - `priority` INTEGER DEFAULT 0
   - `pinned` INTEGER DEFAULT 0
   - `active_assignment_id` TEXT
   - `created_at` TEXT NOT NULL, `updated_at` TEXT NOT NULL

2. **`assignments`（派工与对话绑定表）**
   - `id` TEXT PK
   - `ticket_id` TEXT NOT NULL REFERENCES `tickets(id)`
   - `conversation_id` TEXT NOT NULL UNIQUE（关联 Antigravity 对话 ID）
   - `project_id` TEXT NOT NULL
   - `status` TEXT NOT NULL（`pending` | `running` | `idle` | `ended` | `failed`）
   - `started_at` TEXT NOT NULL, `ended_at` TEXT, `last_heartbeat_at` TEXT

3. **`reports`（结构化进展与完成汇报）**
   - `id` TEXT PK
   - `ticket_id` TEXT NOT NULL
   - `assignment_id` TEXT
   - `conversation_id` TEXT NOT NULL
   - `kind` TEXT NOT NULL（`progress` | `waiting` | `ready` | `blocked` | `failed` | `dropped`）
   - `summary` TEXT NOT NULL
   - `verified_offline` TEXT（JSON 数组：已离线验证项及命令结果）
   - `pending_external` TEXT（JSON 数组：仍待真机/硬件/GPU/人工目视验证项）
   - `source` TEXT NOT NULL（`worker_tool` | `stop_hook` | `audit`）
   - `created_at` TEXT NOT NULL

4. **`attentions`（待人工拍板队列）**
   - `id` TEXT PK
   - `ticket_id` TEXT NOT NULL
   - `conversation_id` TEXT NOT NULL
   - `question` TEXT NOT NULL（一次只问一个具体问题）
   - `options_json` TEXT（可选建议选项列表）
   - `status` TEXT NOT NULL（`pending` | `resolved` | `dismissed`）
   - `resolution` TEXT
   - `created_at` TEXT NOT NULL, `resolved_at` TEXT

5. **`audits`（独立证据二审记录）**
   - `id` TEXT PK
   - `ticket_id` TEXT
   - `conversation_id` TEXT NOT NULL
   - `verdict` TEXT NOT NULL（`pass_offline` | `pass_with_pending` | `incomplete` | `contradiction` | `failed`）
   - `evidence_json` TEXT NOT NULL（抽取出的命令列表、退出码、修改文件、截断/未执行提示）
   - `notes` TEXT NOT NULL
   - `audited_at` TEXT NOT NULL

6. **`activity_events`（轻量生命周期事件流）**
   - `id` INTEGER PK AUTOINCREMENT
   - `conversation_id` TEXT NOT NULL
   - `project_id` TEXT
   - `event_type` TEXT NOT NULL（`session_start` | `stop` | `dispatch` | `report` | `attention` | `audit`）
   - `payload_json` TEXT NOT NULL
   - `created_at` TEXT NOT NULL

7. **`transcript_cursors`（增量读取字节游标缓存）**
   - `conversation_id` TEXT PK
   - `byte_offset` INTEGER NOT NULL DEFAULT 0
   - `file_size` INTEGER NOT NULL DEFAULT 0
   - `mtime_ms` INTEGER NOT NULL DEFAULT 0
   - `last_step_index` INTEGER NOT NULL DEFAULT -1
   - `last_tool_name` TEXT
   - `last_tool_summary` TEXT
   - `last_step_at` TEXT
   - `snapshot_json` TEXT（缓存的最新实时动作摘要）

---

## 6. MCP 工具面契约设计

所有模型可见工具返回值控制精简（严格远低于 1 MiB 轨迹限制），大段原始轨迹和列表分页由 `["app"]` 工具按需取用。

### 6.1 SuperAgent 主控工具（`visibility: ["model", "app"]`）
| 工具名 | 职责 | 关键输入 / 输出 |
| :--- | :--- | :--- |
| `open_deck` | 打开 `global` 全屏或 `aux_pane` 侧边栏流光指挥台 | 全参数可选（支持 `{}`），返回轻量态势计数文本 + `structuredContent` |
| `deck_overview` | 在 SuperAgent 对话内渲染内联态势摘要卡 | 可选 `filter`/`limit`，返回待拍板/待验收/运行中摘要及内联 UI 数据 |
| `project_inspect` | 查询 22+ 项目概况、近期对话与 FTS5 历史检索 | 可选 `projectId`、`query`（走 `conversations_fts`）、`limit` |
| `ticket_dispatch` | 创建工单并在目标项目派发新 Worker 对话 | `projectId`, `title`, `prompt`, `model?`, `tags?`；写入 `tickets` 并调用 `ConversationService/CreateConversation`（若 MCP 子进程无 LS env，则按降级策略返回可直接执行的派单载荷） |
| `ticket_audit_evidence` | 提取指定对话或工单的客观轨迹证据用于独立二审 | `conversationId` 或 `ticketId`；返回实际跑过的命令、报错步骤、文件改动、最后回复及潜在“口头宣称完成但无验证记录”告警 |
| `attention_resolve` | 记录用户拍板决定或验收状态变更 | `attentionId` 或 `ticketId`, `decision`, `note?` |

### 6.2 Worker 协同上报工具（`visibility: ["model", "app"]`）
| 工具名 | 职责 | 说明 |
| :--- | :--- | :--- |
| `worker_report` | Worker 显式结构化上报进度/结果/阻塞 | `conversationId`, `kind`, `summary`, `verifiedOffline[]`, `pendingExternal[]` |
| `worker_ask_attention` | Worker 提交唯一一个需人拍板的问题 | `conversationId`, `question`, `options?` |

### 6.3 纯前端 UI 工具（`visibility: ["app"]`，对模型完全不可见）
| 工具名 | 职责 |
| :--- | :--- |
| `ui_get_live_state` | 前端 1.5s–2s 增量轮询：融合 `projects/*.json` + `conversation_summaries.db` 活跃对话 + 增量 `transcript.jsonl` 当前动作 + `superagent.db` 工单状态 |
| `ui_get_ticket_detail` | 点击任意项目/对话/工单卡片时，按需拉取完整时间线、证据列表、命令记录与审核记录 |
| `ui_ticket_control` | 看板直接交互：切换状态（验收通过/关闭/停止）、置顶关注、删除或归档测试工单、触发证据重抽 |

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

### 7.2 状态驱动的纯 CSS 流光视觉系统
遵循“平时低噪、有事一眼看清”原则，流光动效直接映射工单/对话状态：

| 状态 | 卡片边框与光效（CSS GPU 合成） | 内部辅助动效 | 排列优先级 |
| :--- | :--- | :--- | :--- |
| **`person/attention`**（待拍板） | **琥珀金双环呼吸微光**（`box-shadow` / `opacity` 缓变） | 问题摘要高亮 + 快捷操作按钮 | 第 1 优先级（顶栏置顶） |
| **`person/blocked` / `stalled`**（受阻/卡弹窗） | **珊瑚红脉冲警示描边** | 错误摘要或静默计时器 | 第 2 优先级（顶栏置顶） |
| **`person/review`**（待验收） | **翠绿静态微光描边** | 显示二审结论徽章（如 `离线验证 ✓` / `真机待验 ⚠`） | 第 3 优先级 |
| **`working/active`**（执行中） | **旋转光学流光边框**：`CSS @property --beam-angle` 驱动 `conic-gradient` 沿圆角边框匀速扫过 + 柔和边缘光晕 | 当前步骤条线性 shimmer 微扫光 + 实时耗时 | 第 4 优先级（主矩阵高亮） |
| **`idle` / 空闲项目** | **无动效**低对比度 1px 磨砂描边 | 默认折叠为紧凑芯片，仅展示项目名与上次活跃时间 | 底部收纳区 |

---

## 8. 第二期演进接口预留（第一期不实现具体守护进程）

第一期在架构上已为第二期留好接缝，但不引入不必要的复杂度：
1. `activity_events` 表和 `attentions` 表采用标准状态机，二期新增的 `sidecars/watcher/` 只需轮询或订阅该表，即可通过 `agentapi send-message --as-user` 唤醒置顶 `superagent` 对话或回推决策给原 Worker（需在二期前先跑通 5 分钟跨项目 `agentapi --as-user` 实测 PoC）。
2. `project_inspect` 抽象为统一数据源适配器接口，二期可无缝挂载只读外部适配器（如 `~/.codex/memories_v2/`、`On-Going Projects` 状态表或 `orca status`）。
