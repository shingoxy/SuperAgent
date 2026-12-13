# 第一期可执行实施计划（Phase 1: M0–M5）

本文档为在 SuperAgent Deck 仓库根目录推进第一期落地的分步实施指南。每完成一个里程碑，必须运行对应的验证命令并记录真实输出后再进入下一步。

---

## M0：工程初始化与运行时假设验证

### 目标
搭建干净的 TypeScript + pnpm 工程骨架，并第一时间验证两个影响派单实现的运行时假设。

### 任务清单
1. 初始化 Git 仓库与基础配置文件：
   - `.gitignore`（忽略 `node_modules/`、`dist/`、`dist-plugin/`、`*.tsbuildinfo`、本地临时测试 db）
   - `package.json`（`"type": "module"`，脚本：`typecheck`、`test`、`build`、`build:ui`、`build:plugin`、`deploy:local`）
   - `tsconfig.json`（NodeNext / strict）
   - `vitest.config.ts`
2. 安装核心依赖：
   - 运行时/协议：`@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps`、`zod`
   - UI：`react`、`react-dom`、`vite`、`vite-plugin-singlefile`（或轻量 Preact/React + TypeScript）
   - 工具链：`typescript`、`esbuild`、`vitest`、`@types/node`（注：**不安装** `better-sqlite3`，直接使用 Node 24 内置 `node:sqlite`）
3. **关键运行时假设验证（决定 `ticket_dispatch` 实现路径）**：
   - 验证 Antigravity 启动插件 stdio MCP Server 时，子进程环境是否自动继承 `ANTIGRAVITY_LS_ADDRESS` 和 `ANTIGRAVITY_CSRF_TOKEN`：
     - **情况 1（继承）**：`ticket_dispatch` 可直接在 MCP Server 内部调 `http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation` 完成跨项目派单；
     - **情况 2（被安全策略剥离或未注入）**：`ticket_dispatch` 负责把工单与 assignment 预写入 `superagent.db` 并返回标准化的派单请求载荷与 `CreateConversation` 命令模板，由 `superagent` Agent 在其自带上述环境变量的 shell 会话中执行 `CreateConversation` 后回填 `conversation_id`（两条路径都不阻塞闭环）。

### 验证方式
- `pnpm install`、`pnpm typecheck`、`node -e "import('node:sqlite').then(console.log)"` 全部正常退出 0。
- 记录上述 env 探测实验的实际输出。

---

## M1：核心存储与 Antigravity 只读适配器（`src/core/`）

### 目标
打通插件自有 SQLite WAL 账本，以及对本机 22+ 项目、对话索引和实时轨迹的零侵入读取与证据抽取。

### 模块划分
1. `src/core/paths.ts`：统一解析 `PLUGIN_DATA`（默认 `~/.gemini/antigravity/plugin_data/superagent-deck`）、`~/.gemini/config/projects`、`~/.gemini/antigravity/conversation_summaries.db`、`~/.gemini/antigravity/brain`。
2. `src/core/db.ts`：基于 `node:sqlite` `DatabaseSync` 实现建表迁移（`tickets`、`assignments`、`reports`、`attentions`、`audits`、`activity_events`、`transcript_cursors`）、WAL + `busy_timeout = 3000` 以及工单状态机纯函数校验。
3. `src/core/projects.ts`：读取并解析 `projects/*.json`，正确解码 Windows `file:///d%3A/...` URI，识别无本地目录的系统项目（如 `example-plugin/daemon`、`swarm/swarm_board`）与 `outside-of-project` 虚拟分组。
4. `src/core/antigravity-read.ts`：以 `{ readOnly: true }` 打开 `conversation_summaries.db`，提供：
   - 活跃/近期对话查询（含 `not_fully_idle`、按项目聚合）；
   - 基于 `conversations_fts` 的安全检索（清理 FTS5 特殊字符防语法报错）。
5. `src/core/transcript.ts`：
   - **增量字节游标尾读**：处理大文件与并发写入下的末尾不完整行；
   - **实时动作提取器**：提取当前执行中的工具名、参数摘要、耗时、Token 消耗，以及 `stall` 静默超时启发式判定；
   - **独立审核证据提取器**：扫描一轮或整段对话的 `GENERIC`（工具）与 `PLANNER_RESPONSE`，汇总实际跑过的命令、报错/非零退出信息、文件变更与截断字段提示（`truncated_fields`）。

### 验证方式
- `pnpm test` 运行单元测试（全部用临时目录与 mock SQLite/JSONL fixture，**绝不写入真实 Antigravity 目录**）：
  - 测试 Windows `file:///d%3A/...` 中文与空格路径解码；
  - 测试增量 tail 对半行/截断行/文件重写（缩小）时的游标恢复；
  - 测试 `tickets` 状态流转与外键约束；
  - 测试只读读取本机真实 `projects/*.json` 与 `conversation_summaries.db`（只读烟雾测试）。

---

## M2：本地 stdio MCP Server（`src/mcp/`）

### 目标
实现符合 MCP 与 Antigravity MCP Apps 规范的服务端（`esbuild` 打包为单文件 `dist/mcp-server.mjs`）。

### 任务清单
1. 资源注册：注册 `ui://superagent-deck/deck.html`（MIME `text/html;profile=mcp-app`，优先读取 `process.env.SUPERAGENT_DEV_HTML`，否则读取同级 `deck.html`）。
2. 工具注册与权限切分：
   - 面板入口工具：`open_deck`（`_meta`: `ui.resourceUri` + `com.google.antigravity/ui.entrypoints` 包含 `aux_pane` (`hideFloatingComposer: true`) 与 `global`；所有输入参数可选，兼容 `{}` 启动）。
   - 对话内联卡工具：`deck_overview`（仅 `_meta.ui.resourceUri`，无 `entrypoints`，用于在对话中内联呈现状态卡）。
   - 主控工具：`project_inspect`、`ticket_dispatch`、`ticket_audit_evidence`、`attention_resolve`。
   - Worker 协同工具：`worker_report`、`worker_ask_attention`。
   - App-only 前端工具（`_meta.ui.visibility: ["app"]`）：`ui_get_live_state`、`ui_get_ticket_detail`、`ui_ticket_control`。
3. 体积与安全防线：
   - 所有模型可见工具的 `content` 返回控制在精简阈值内（远低于 1 MiB 上限）；
   - 为前端与外部数据做好异常边界处理，避免坏格式 `transcript.jsonl` 导致 Server 崩溃。

### 验证方式
- 通过 MCP 客户端测试（InMemoryTransport 或子进程 stdio）验证 `list_tools`、`list_resources`、工具 `_meta` 元数据结构及各工具调用结果。
- `esbuild` 打包产出 `dist/mcp-server.mjs` 并验证无缺失依赖启动。

---

## M3：极轻量生命周期 Hook（`src/hooks/`）

### 目标
用极低开销记录全机所有对话的启动/停止摘要，不拖慢任何业务项目对话。

### 任务清单
1. 实现 `src/hooks/lifecycle.ts`（打包为 `dist/hook-lifecycle.mjs`）：
   - 读取 `stdin` JSON（`hookEventName` = `SessionStart` 或 `Stop`）；
   - `SessionStart`：写入 `activity_events`，若该对话属于已有 `assignments`，同步激活对应 `working/active` 状态；
   - `Stop`：写入 `activity_events`，若对话对应受管工单且本轮未显式调用 `worker_report`，按 `terminationReason` / `error` / `transcriptPath` 末尾提取一条兜底摘要记录进 `reports`（不覆盖显式 `worker_report`）；
   - 严格 fail-open：无论数据库锁定还是输入异常，捕获后写 stderr/本地日志文件，**stdout 固定输出 `{}` 并 `process.exit(0)`**。

### 验证方式
- 单元测试覆盖 `SessionStart`、`Stop`（含正常结束、报错、`fullyIdle=false`、JSON 损坏、数据库只读/锁定降级）。
- 实测脚本执行耗时（Windows 下单次冷启动与暖启动 ms 耗时，确认满足低延迟预算）。

---

## M4：流光实时指挥台 UI（`src/ui/`）

### 目标
构建支持 `global` 全屏、`aux_pane` 侧边栏与 `inline` 内联卡片的单文件 HTML（`dist/deck.html`），视觉高级、信息克制、零显存负担。

### 任务清单
1. **SDK 接入与生命周期**：
   - 使用 `@modelcontextprotocol/ext-apps`（`App`），在 `app.connect()` **之前**注册 `ontoolinput`、`ontoolresult`、`onhostcontextchanged`；
   - 连接后立即调用 `applyDocumentTheme` 和 `applyHostStyleVariables`，并在 `onhostcontextchanged` 同步刷新主题；
   - 根据 `app.getHostCapabilities()` 判定是否处于有对话上下文的视图（`aux_pane`/`inline` 开启「发送给 SuperAgent / 附加为上下文胶囊」按钮，`global` 隐藏对话消息按钮）。
2. **三视图自适应排版**：
   - **Global 全屏看板**：顶部 KPI 与「待拍板（Attention）/ 待验收（Review）/ 告警（Blocked/Stalled）」置顶区 + 中部活跃项目流光矩阵 + 底部空闲项目紧凑收纳区 + 右侧证据与历史抽屉（`ui_get_ticket_detail`）。
   - **Aux Pane 侧边监视器**：窄屏纵向流布局，点击某项目「一键二审」「批准继续」「关闭工单」直接联动左侧 SuperAgent 对话（`app.sendMessage` / `app.updateModelContext`）或更新状态（`ui_ticket_control`）。
   - **Inline 对话卡片**：当 `deck_overview` 被调用时渲染精简态态势条与待办数（注意 inline iframe 最大高度 800px 限制）。
3. **流光动效与节能**：
   - 纯 CSS `@property --beam-angle` + `conic-gradient` 旋转流光边框（仅对 `working/active` 生效），琥珀金双环呼吸光（`attention`），翠绿微光（`review`），珊瑚红脉冲（`blocked/stalled`）；
   - 监听 `document.hidden` 暂停轮询与动效；支持 `prefers-reduced-motion`。

### 验证方式
- `pnpm run build:ui` 生成 `dist/deck.html`（确认 `< 500 KB`，且静态扫描无外部 `http(s)://` 脚本/样式引用）。
- Vitest DOM 测试覆盖：能力裁剪（`global` vs `aux_pane`）、不同状态的流光 class 映射、空状态与大数量项目折叠展示。

---

## M5：插件打包、定制 Agent、校验与本机联调

### 目标
把源码构建成标准 Antigravity Plugin，通过官方严格校验并部署到本机联调。

### 任务清单
1. 完善 `plugin-template/`：
   - `plugin.json`（规范元数据 + 3 条常用 `suggestedPrompts`）
   - `assets/logo.svg`（1:1 矢量徽标）
   - `mcp_config.json`（声明 `core` MCP server + `${PLUGIN_ROOT}` / `${PLUGIN_DATA}`）
   - `hooks.json`（仅 `SessionStart` & `Stop`，使用相对路径 `node ./dist/hook-lifecycle.mjs`）
   - `agents/superagent.md`（`mainAgent: true`，禁止大段查码，专注路由/派单/审核/汇报，明确“不夸大离线验证为真机通过”）
   - `agents/auditor.md`（`subagent: true`，只读工具白名单，核对证据与矛盾点）
   - `skills/superagent/SKILL.md`（暴露 `/superagent` 快捷工作流）
2. 编写构建与同步脚本：
   - `scripts/build-plugin.mjs`：组装纯净的 `dist-plugin/`；
   - `scripts/deploy-local.mjs`：校验后安装/同步至 `~/.gemini/config/plugins/superagent-deck/`，并打印热刷新提示。

### 验证方式（严格拆分离线 vs 实机 UI）
1. **离线自动验证（在会话内完成）**：
   - `pnpm typecheck`
   - `pnpm test`
   - `pnpm run build && node scripts/build-plugin.mjs`
   - `agy plugin validate --strict ./dist-plugin`（必须 exit 0 且无 error/warning）
2. **实机交互验证（在 Antigravity App 中由用户确认或交互验证）**：
   - 在 Antigravity **Customizations** 页面确认 `SuperAgent Deck` 已启用（`customization://superagent-deck`）；
   - 点击左侧栏全屏 `SuperAgent Deck`（`global`）与对话右侧 `aux_pane`，确认真实 22 个项目加载、主题随暗/亮切换正常、流光边框在活跃对话上流畅运转且不卡顿；
   - 选择 `superagent` Agent 开启置顶指挥对话，实测 1 次跨项目只读派单 + `Stop` 回收 + `ticket_audit_evidence` 二审闭环。
