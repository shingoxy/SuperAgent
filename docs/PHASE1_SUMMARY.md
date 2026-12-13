# 第一阶段完成总结与第二阶段交接指南（Phase 1 Summary & Phase 2 Handoff）

**基线代码提交**：`08e6cd8`（`main` 分支）  
**状态结论**：**第一阶段（M0–M5）已全部完成代码实现、离线自动化测试、单文件构建、严格插件校验与本机热重启部署**；同时在用户交互反馈驱动下，已提前落地了自由对话意图解耦、SQLite FTS5 + 中文 2-gram 长期记忆库、只读 Codex 历史索引与「方案 A」零 Token 自动对拍审核。剩余少数仅可在桌面图形界面确认的实机点击项已收敛在文末清单，**已具备另开新会话启动第二阶段（Phase 2）的全部前置条件**。

---

## 一、里程碑 M0–M5 与演进交付总览

### 1.1 M0–M5 计划达成对照

| 里程碑 | 目标范围 | 关键交付与落地提交 | 完成状态 |
| :--- | :--- | :--- | :--- |
| **M0** 工程骨架与运行时验证 | pnpm + TypeScript 严格模式、Node 24 内置 `node:sqlite`、验证 `ConversationService` 派单通路与 LS 发现 | `1e56b9e`、`00758b4`（自动探测 `daemon/hub_*.json` + `SendUserCascadeMessage` 定向投递） | ✅ 已完成 |
| **M1** 核心账本与只读适配 | `superagent.db` WAL 账本、Windows `file:///...` 解码、`conversation_summaries.db` 只读查询与 `conversations_fts`、增量 `transcript.jsonl` 游标与证据抽取 | `1e56b9e`、`d939a8a`（Schema 升级至 `v3`）、`08e6cd8`（改后未重测校验） | ✅ 已完成 |
| **M2** 本地 stdio MCP Server | 注册 `ui://superagent-deck/deck.html`、入口工具（`open_deck` / `deck_overview`）、主控与 Worker 协同工具、App-only 零 Token 工具 | `1e56b9e`、`8090d6c`、`d939a8a`、`08e6cd8` 及本轮扩展（共注册 **18** 个工具） | ✅ 已完成 |
| **M3** 轻量生命周期 Hook | 仅挂载低频 `SessionStart` 与 `Stop`，严格 `< 50ms` 预算与 Fail-Open（`exit 0` 输出 `{}`），兜底生成摘要汇报而不阻塞业务对话 | `1e56b9e`、`a333385`（修复 symlink/junction 入口判定） | ✅ 已完成 |
| **M4** 流光实时指挥台 UI | 自包含单文件 `dist/deck.html`、CSS `@property` 流光动效、亮/暗主题同步、`global` / `aux_pane` / `inline` 三态适配、双栏对照抽屉 | `1e56b9e`、`47c386b`、`b6986c9`（4 层组织汇报树 + SVG 连线）、`9872204`（本机时区与反馈去重） | ✅ 已完成 |
| **M5** 插件打包、校验与部署 | `plugin-template/`（Agent/Skill/Hook/MCP/SVG 徽标）、`build-plugin.mjs`、`deploy-local.mjs`、`agy plugin validate --strict` | `1e56b9e` ~ `08e6cd8`（每次改动均经严格校验并热重启同步至 `~/.gemini/config/plugins/superagent-deck`） | ✅ 已完成 |

### 1.2 第一阶段内同步落地的 3 项增强能力

| 演进提交 | 增强内容 | 核心价值 |
| :--- | :--- | :--- |
| `40ac364` / `8090d6c` | **双模式沟通窗口 + 自由对话意图自判**（`ui_send_message`） | 区分「日常沟通 / 项目背景说明 / 进度询问」与「显式建工单派活」，不强行建单打扰执行层 |
| `d939a8a` | **长期工程记忆库 + 全机项目/会话冷启动落库**（`project_memories`、`project_memories_fts`、`session_catalog` + 只读导入 `~/.codex/memories_v2/rollout_summaries/`） | 解决新对话“失忆”，支持受控字符预算注入与安全路由（项目级高置信定位，会话级仅唯一命中才复用） |
| `08e6cd8` | **方案 A：零 Token 确定性自动对拍**（`auto-audit.ts`） | 受管工单到达 `ready`（`worker_report` 或 `Stop Hook` 兜底）后自动抽证并出具裁决，检出改后未重跑矛盾时高亮告警 |
| 本轮热修（Phase 1 收口补丁） | **普通会话自动对拍/产出提炼 + 记忆首开授权/迁盘 + 三角色模型 + 纯化左右分栏 SuperAgent 主对话工作台**（`settings.ts`、`ui_settings_control`、`ui_get_conversation_thread`、`SuperAgentChatPane.tsx`） | 无需建单即可对普通对话自动对拍与过滤过程已修复报错；首次打开授权并可自选存储路径；`global` 主视图左侧纯化为「你 ↔ SuperAgent 总控」统一对话流（折叠中间工具步、轻量 Markdown、满 30 轮新篇章记忆接力、全机项目目录自动路由与默认折叠手动控件），右侧保留项目/审计全景并横跨铺满空闲项目 |

---

## 二、当前系统实装清单（第二阶段开局索引）

> 第二阶段新会话无需全仓重扫，可直接按以下结构定位相关模块。

### 2.1 代码模块地图

* **核心层 `src/core/`**：
  * [types.ts](../src/core/types.ts)：工单、汇报、拍板、审计、记忆、会话目录与 UI 视图共享契约。
  * [paths.ts](../src/core/paths.ts)：解析 `PLUGIN_DATA`（默认 `~/.gemini/antigravity/plugin_data/superagent-deck/superagent.db`）、`~/.gemini/config/projects`、`~/.gemini/antigravity/conversation_summaries.db`、`~/.gemini/antigravity/brain`、`daemon` 与只读 `~/.codex/memories_v2/rollout_summaries`。
  * [db.ts](../src/core/db.ts)：`node:sqlite` WAL 账本、Schema `v3` 自动迁移、`project_memories_fts`（`unicode61` + 中文 2-gram 自动回退）、`fact_key` 版本取代、工单/汇报/审计/事件 CRUD。
  * [projects.ts](../src/core/projects.ts)：读取项目 JSON 与解码 Windows URI，兼容无目录系统项目及 `outside-of-project`。
  * [antigravity-read.ts](../src/core/antigravity-read.ts)：`{ readOnly: true }` 读取对话摘要与 `conversations_fts`。
  * [transcript.ts](../src/core/transcript.ts)：增量字节游标尾读（容忍并发半行/重写）、实时动作快照与 `stall` 检测、`extractAuditEvidence` 证据与“改后未重测”矛盾抽取。
  * [state-machine.ts](../src/core/state-machine.ts)：工单阶段流转、双轨汇总门禁（`worker_report` vs `auto_summary`）、4 段管线进度与 `SuperAgentBrief` 研判高亮。
  * [ls-discovery.ts](../src/core/ls-discovery.ts)：环境变量与 `daemon/hub_*.json` 探测，以及 `GetCascadeModelConfigData` 可用模型目录获取。
  * [settings.ts](../src/core/settings.ts)：`settings.json` 持久化、`memoryConsent` 首次授权状态、自定义存储目录（含 WAL checkpoint 与跨盘迁库）及三角色模型默认策略。
  * [memory-sync.ts](../src/core/memory-sync.ts) & [memory-context.ts](../src/core/memory-context.ts)：冷启动全机项目/会话/Codex 历史只读归档（最长路径前缀匹配）、预算裁剪与防指令注入声明头。
  * [auto-audit.ts](../src/core/auto-audit.ts)：`shouldAutoAuditReadyTicket` / `shouldAutoAuditFinishedConversation`（门禁+幂等）与 `runAutoEvidenceAudit`（零 Token 自动对拍，含只读方案 `info_only`）。
* **Hook 层 `src/hooks/`**：
  * [lifecycle.ts](../src/hooks/lifecycle.ts)：读取当前激活 `activeDbPath`，低开销处理 `SessionStart` / `Stop`（含普通对话尾读摘要）并严格 `exit 0` 输出 `{}`。
* **MCP 服务层 `src/mcp/`**：
  * [server.ts](../src/mcp/server.ts)：按授权状态冷启动记忆同步、`ui://superagent-deck/deck.html` 资源、**18 个 MCP 工具**注册与热切库管理。
  * [dispatch.ts](../src/mcp/dispatch.ts)：`ticket_dispatch`（`direct_rpc` / `shell_fallback` / `bound`）与 `sendSuperAgentMessage`（支持 `superagent` / `auditor` 模型与长期记忆注入）。
  * [live-state.ts](../src/mcp/live-state.ts)：聚合全机实时态势、`superAgentThreads` 会话关联列表与按需多轮上下文 `buildConversationThread`、补跑方案 A 自动对拍与 `turnDigest` 产出/确认提炼。
* **UI 层 `src/ui/`**：
  * [App.tsx](../src/ui/App.tsx)、[bridge.ts](../src/ui/bridge.ts)、[time.ts](../src/ui/time.ts)（本地 24h 时钟）、[styles.css](../src/ui/styles.css) 与组件（[SuperAgentChatPane.tsx](../src/ui/components/SuperAgentChatPane.tsx)、[AuditorColumn.tsx](../src/ui/components/AuditorColumn.tsx)、[DetailDrawer.tsx](../src/ui/components/DetailDrawer.tsx)、[ProjectCard.tsx](../src/ui/components/ProjectCard.tsx)、[SettingsPanel.tsx](../src/ui/components/SettingsPanel.tsx)、[TaskComposer.tsx](../src/ui/components/TaskComposer.tsx)、[TreeConnectors.tsx](../src/ui/components/TreeConnectors.tsx)）。
* **插件模板与脚本**：`plugin-template/`（含 `agents/superagent.md`、`agents/auditor.md`、`skills/superagent/SKILL.md`）及 `scripts/build-bundles.mjs`、`scripts/build-plugin.mjs`、`scripts/deploy-local.mjs`。

### 2.2 SQLite Schema v3 数据表（11 张表/虚表）

`schema_meta` · `tickets` · `assignments` · `reports` · `attentions` · `audits` · `activity_events` · `transcript_cursors` · `project_memories` · `project_memories_fts`（FTS5） · `session_catalog`

### 2.3 已注册的 18 个 MCP 工具

* **模型可见（11 个，`visibility: ["model", "app"]`）**：
  `open_deck` · `deck_overview` · `project_inspect` · `ticket_dispatch` · `ticket_audit_evidence` · `attention_resolve` · `worker_report` · `worker_ask_attention` · `memory_recall` · `memory_save` · `memory_sync`
* **纯前端零 Token（7 个，`visibility: ["app"]`）**：
  `ui_get_live_state` · `ui_get_ticket_detail` · `ui_ticket_control` · `ui_send_message` · `ui_memory_control` · `ui_settings_control` · `ui_get_conversation_thread`

---

## 三、基线验证与部署状态（基于本轮收口更新）

### ✅ 已完成离线测试、构建与本机运行态校验
* **TypeScript 类型检查**：`pnpm typecheck`（`tsconfig.json` + `tsconfig.ui.json`）退出 `0`。
* **自动化测试套件**：`pnpm test` → **9 个测试文件 / 53 项测试全部通过**（`0` 失败、`0` 跳过），覆盖状态机、Schema v3、FTS5/2-gram 记忆与首开授权/跨盘迁库、Hook 降级与 `Stop` 尾读摘要、增量轨迹与多轮上下文/中间工具步折叠/新篇章摘要提取、普通已完成对话自动出卡与 `ack` 收口、运行中续派清旧摘要与末轮防误判确认、过程已修复报错过滤与 SuperAgent 研判/Auditor 审核状态直显、并发/已完成子会话区分与摘要归属、图片/附件原生投递、三角色模型路由，以及纯化左侧 SuperAgent 主对话工作台（过滤项目 Worker 日志、轻量 Markdown、满 30 轮新篇章接力、默认折叠手动控件、关联项目筛选）与本地时区逻辑。
* **单文件构建与资源体检**：`pnpm run build:plugin` 生成 `dist/mcp-server.mjs`（`1295.4 KB`）、`dist/hook-lifecycle.mjs`（`62.5 KB`）、`dist/deck.html`（`497.4 KB` / `509,373` bytes `< 500 KB`，静态扫描外链资源标签及 CSS `url()` 引用 **`0`**）。
* **官方严格校验与部署**：`agy plugin validate --strict --json ./dist-plugin` 退出 `0`（`findings: []`，`skills: 1 · agents: 2 · hooks: 1 · mcpServers: 1`）；`pnpm run deploy:local` 已同步至本机插件目录。
* **本机 MCP Server 运行态 RPC**：`RefreshMcpServers` + `GetMcpServerStates` 实测 `superagent-deck_core` 状态为 **`MCP_SERVER_STATUS_READY`**、`error: ""`、注册工具数 **`18`**（含 `ui_get_conversation_thread`）。

### ⏳ 待在 Antigravity App 中人工实机点检项（非阻塞，可在用前或二期顺带确认）
1. 重开 **`SuperAgent Deck`**，核验顶部时钟与底部 `最新上报 ↑` 已显示本机时区时间、相同 `reportId` 已去重，且 Hub 展示 `🧠 记忆 / 会话` 计数与「同步记忆」按钮。
2. 点开任意项目「查看对照」，核验抽屉内「🧠 项目长期记忆」的新增/作废与目录关联会话列表。
3. 在「📋 直接建工单派活」实跑 1 单短工单，核验结束后右侧「独立审核 Agent」与底部 `最新上报 ↑` 自动出现 **`◇ 审核裁决 [...] · [自动对拍...]`**。
4. 抽检 `aux_pane` 对话侧栏交互及亮/暗主题切换观感。

---

## 四、第二阶段（Phase 2）规划方向建议

第一阶段保留了完整的扩展接口（参见 [ARCHITECTURE.md](./ARCHITECTURE.md) 第 8 节），建议第二阶段围绕以下 4 个专题按优先级推进：

1. **P2-1 · 无头事件桥与自动唤醒（`sidecars/watcher/`）**
   * 目标：实现「Worker 完成 / 长时间静默卡审批弹窗 / 审核检出 `contradiction`」时**自动唤醒**置顶 SuperAgent 会话，以及「用户批复 `attention` 后自动回推指令给原 Worker」。
   * 前置动作：先做 5 分钟跨会话注入实测 PoC（验证基于 `SendUserCascadeMessage` 或 CLI 对运行中/空闲活跃会话唤醒的可靠性与防循环风暴退避策略）。
2. **P2-2 · 深度二审增强（方案 B 触发式 AI 复核）**
   * 目标：在现有方案 A（零 Token 规则自动对拍）基础上，当检测到 `contradiction`、`failed`、大范围修改或高危风险时，自动（或一键）委派独立 `auditor` 子 Agent 读取原始 diff 与命令日志做语义级二审。
3. **P2-3 · 全局自由对话自动路由精度提升**
   * 目标：为无项目限定下的 `ui_send_message` 增加基于 `session_catalog` + `project_memories_fts` 的轻量候选打分提示，降低多并发会话项目的路由歧义与确认摩擦。
4. **P2-4 · 外部只读数据源按需联邦**
   * 目标：按需挂载只读外部适配器（如本地长期个人记忆服务只读批准记忆、跨平台项目总览状态或外部工作区调度器状态），继续遵守零污染只读契约。

---

## 五、第二阶段新会话开场推荐提示词

在另开的新会话中，可直接发送以下开场词：

> 请先阅读 `README.md`、`AGENTS.md`、`docs/ARCHITECTURE.md` 和 `docs/PHASE1_SUMMARY.md`，了解第一阶段已落地的能力边界、模块布局与待确认项。确认就绪后，我们先评审并细化 **第二阶段（Phase 2）** 的实施计划（重点先看 `sidecars/watcher` 自动唤醒通路 PoC 与方案 B 深度二审），对齐方案后再动手改代码。
