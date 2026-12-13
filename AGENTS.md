# AGENTS.md — SuperAgent Deck 项目开发规范与技术约束

本文件面向在 SuperAgent Deck 仓库中工作的所有 Agent，提供已验证的技术栈、插件平台契约和工程红线。

---

## 1. 已锁定的第一期技术栈（2026-12-13 本机实测基线）

本机已确认具备以下运行时与工具（开发期不要擅自更换大框架）：

- **Node.js**: `v24.15.0`（原生内置 `node:sqlite` 的 `DatabaseSync` —— **直接使用内置 SQLite，不要引入 `better-sqlite3` 等需要 C++ 编译的原生依赖**）。
- **包管理器**: `pnpm`（`12.16.1`）。
- **语言与构建**:
  - **TypeScript**（严格类型检查）。
  - **MCP Server & Hook 脚本**: 使用 `esbuild` 打包成单文件 ESM `.mjs`（零运行时 `node_modules` 依赖，参考本机 `agy-fast` 的打包方式），分别输出 `dist/mcp-server.mjs` 和 `dist/hook-lifecycle.mjs`。
  - **MCP App UI（流光界面）**: 使用 `Vite` + `vite-plugin-singlefile` + `@modelcontextprotocol/ext-apps`（`App` / `applyDocumentTheme` / `applyHostStyleVariables`），打包为单个自包含 HTML `dist/deck.html`（无外部 CDN 脚本/样式）。
  - **测试**: `vitest`（覆盖状态机、SQLite 账本、transcript 增量解析、MCP 协议与 UI 逻辑）。

---

## 2. 编码风格与个人偏好

- **代码注释使用中文**，简要说明“为什么这样设计/边界约束”，而非逐行翻译代码。
- **Git commit 消息使用英文**，保持简洁明确。
- **优先使用函数式编程**：纯函数转换、不可变数据结构、显式返回值；仅在数据库句柄、文件游标和 MCP 连接生命周期处收敛副作用。
- 最小改动、结构清晰：不为第二期设想提前写抽象空壳。

---

## 3. Antigravity 插件与数据边界红线

1. **三目录隔离**
   - 源码与测试只保留在当前仓库根目录。
   - 生成的纯净插件包先输出到 `./dist-plugin/`，经 `agy plugin validate --strict ./dist-plugin` 通过后再同步到 `~/.gemini/config/plugins/superagent-deck/`。
   - 持久化 SQLite 数据库统一落在 `~/.gemini/antigravity/plugin_data/superagent-deck/superagent.db`（MCP Server 优先读取环境变量 `PLUGIN_DATA`，Hook 与脚本回退到该固定路径）。
2. **禁止手工修改 Antigravity 全局配置或内部数据库**
   - **禁止**手改 `~/.gemini/config/config.json`（应通过 UI 链接 `[SuperAgent Deck](customization://superagent-deck)` 启停，或通过 `agy plugin` CLI 安装/校验）。
   - **禁止**写入 `~/.gemini/antigravity/conversation_summaries.db` 或任何 `brain/<id>/` 下的 `transcript.jsonl`；打开 `conversation_summaries.db` 时**必须传 `{ readOnly: true }`**。
   - 读取 `transcript.jsonl` 必须容错处理并发写入下的末尾半行（未遇到 `\n` 的残行不推进字节游标）。
3. **跨进程环境与热更新**
   - 安装新插件无需重启 Antigravity App；更新已运行的 MCP Server 后，可通过 `RefreshMcpServers` RPC（`serverName: "superagent-deck_core"`）热重启后端。
   - UI 热迭代通过环境变量 `SUPERAGENT_DEV_HTML` 指向 `<repo-root>/dist/deck.html`，重开视图即可生效。
4. **Hook 性能与 Fail-Open 红线**
   - `hooks.json` **只允许挂低频的 `SessionStart` 和 `Stop`**；**严禁**对所有项目的 `PreToolUse` / `PostToolUse` 挂全局脚本（防止每次工具调用拖慢全机业务对话）。
   - Hook 脚本目标耗时 **< 50ms**（单次启动到退出）；遇到 SQLite 锁等待超时或任何非预期异常时，**必须静默记录到插件日志并 `exit 0` 输出 `{}`**，绝对不能阻塞或中断用户的正常业务对话。
   - `hooks.json` 中命令使用相对路径（如 `node ./dist/hook-lifecycle.mjs`），不要使用 `${PLUGIN_ROOT}`。

---

## 4. UI 视觉（流光效果）与 GPU / 显存纪律

- 宿主设备可能同时承担本地 AI 生图 / 视频生成等高显存任务，**UI 严禁引入 WebGL、Three.js 或持续重绘的高耗能 Canvas 粒子特效**。
- 流光效果统一采用 **纯 CSS GPU 合成动画**（如 `@property --beam-angle` + `conic-gradient` + `opacity` / `transform`）与轻量 SVG，并且必须：
  - 仅对**执行中 / 待拍板 / 告警**卡片启用动态光效，空闲（Idle）项目保持低对比度静态折叠；
  - 监听 `document.hidden`（切到后台时自动暂停动画与轮询）；
  - 尊重 `@media (prefers-reduced-motion: reduce)`；
  - 调用 `applyDocumentTheme` 与 `applyHostStyleVariables`（及 `onhostcontextchanged`）同步 Antigravity 亮/暗主题，并设置 CSS 变量 fallback。

---

## 5. MCP Apps 平台强制约束

- HTML 资源 URI 必须为 `ui://superagent-deck/deck.html`，MIME 必须为 `text/html;profile=mcp-app`，体积上限 10 MiB（目标控制在 `< 500 KB`）。
- **入口工具与内联卡片分离**：带有 `com.google.antigravity/ui` `entrypoints`（`aux_pane` / `global`）的工具在对话中**不会内联渲染**，且从侧栏/菜单启动时会以空对象 `{}` 调用；因此 `open_deck`（无必填参数）专门负责全屏与侧边栏面板，`deck_overview` 专门负责对话内联卡片。
- **App-only 轮询零 Token**：前端实时刷新（如 `ui_get_live_state`）与状态持久化工具必须声明 `_meta.ui.visibility = ["app"]`，对模型完全不可见。
- **尊重 1 MiB 轨迹上限与无 Teardown 通知**：模型可见工具的 `CallToolResult` 禁止塞入大段日志；Antigravity 不发送 `ui/resource-teardown`，UI 中的操作必须即时调用服务端工具持久化。
- **能力探测**：`global` 全屏视图没有 `message` / `updateModelContext` 能力，UI 必须检查 `app.getHostCapabilities()` 后再展示「发给 SuperAgent 对话」按钮。

---

## 6. 验证与汇报原则

- **严格区分验证层级**：
  - 离线层：`pnpm test`、`pnpm typecheck`、`pnpm build`、`agy plugin validate --strict ./dist-plugin`；
  - 真机交互层：在 Antigravity App 中打开 `global` 左侧栏全屏页与 `aux_pane` 侧栏、真实 22 个项目渲染、CSS 流光观感、跨项目 `CreateConversation` 实测、真实对话证据二审。
- 离线检查通过**不代表** Antigravity App UI 与真机交互已验收；汇报时必须如实拆分“已离线验证”和“待在 Antigravity App 中实机交互验收”的项目。
