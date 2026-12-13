# SuperAgent Deck (`superagent-deck`)

一个运行在 **Antigravity** 内部的多项目统一指挥官与流光实时态势插件（MCP Server + MCP App 可视化界面 + 定制 Agent + 轻量生命周期 Hook）。

本项目借鉴 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 的核心设计哲学——**注意力最小化、Router/Worker 职责解耦、独立工单状态机、结构化上报与人工决策门**，并将其改造适配为**单人同时推进 20+ 本地/混合项目与 200+ 对话**的个人指挥中枢。

---

## 核心解决什么问题

1. **单一指挥入口（`superagent` 主 Agent）**：你只需向一个置顶的 SuperAgent 对话发指令——汇总进度、跨项目派发任务、审核各项目结论、统一拍板阻塞问题。
2. **原生流光指挥台（MCP App UI）**：
   - 在 Antigravity 左侧栏全屏页（`global`）与对话侧边栏（`aux_pane`）原生展示所有项目的实时状态。
   - 借助低开销 CSS/SVG **状态驱动流光效果**，一眼分辨哪些项目正在执行（旋转流光边框 + 步骤微光）、哪些等你拍板（琥珀脉冲光环）、哪些待验收（翠绿微光）、哪些报错/疑似卡在权限弹窗（珊瑚红呼吸光）。
3. **基于真实证据的独立二审（`auditor` + 证据提取）**：不只听 Worker 总结文本，而是直接从 `transcript.jsonl` 抽查实际执行过的命令、退出码、修改文件与截断风险，明确区分「离线构建/单测通过」与「真机/硬件/GPU/人工目视待验」。

---

## 三目录严格分离约定

为避免源码、插件运行包与持久化状态混杂，本项目采用三目录分离：

| 目录角色 | 绝对路径 | 说明 |
| :--- | :--- | :--- |
| **源码开发工作区**（本项目 Git 仓库） | `<repo-root>`（本仓库根目录） | 仅在此目录编写源码、单测、文档与构建脚本；在 Antigravity 中将其作为独立 Project 打开。 |
| **Antigravity 插件安装目录**（构建产物） | `~/.gemini/config/plugins/superagent-deck` | 由构建/部署脚本或 `agy plugin install ./dist-plugin` 自动生成与同步，**禁止把源码/node_modules/测试直接放进去或手工改安装产物**。 |
| **持久化数据目录**（`${PLUGIN_DATA}`） | `~/.gemini/antigravity/plugin_data/superagent-deck/superagent.db` | SQLite WAL 状态账本，重装或升级插件不丢失工单、审批与审计记录。 |

---

## 文档导航

打开新会话开始开发时，建议按以下顺序阅读：

1. [AGENTS.md](./AGENTS.md) — 本仓库的工程规范、已锁定技术栈、平台边界与红线（Antigravity 会自动加载）。
2. [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 完整架构设计、本机实测环境数据格式、SQLite Schema、MCP 工具契约、UI 流光视觉与性能规范。
3. [docs/PHASE1_PLAN.md](./docs/PHASE1_PLAN.md) — 第一期可执行里程碑拆解（M0–M5）、验证方法与风险降级路径。
4. [docs/PHASE1_SUMMARY.md](./docs/PHASE1_SUMMARY.md) — 第一阶段完成总结、实装模块清单与第二阶段（Phase 2）交接指南。

---

## 分期边界

### 第一阶段（✅ M0–M5 与核心增强已完成离线验证与本机部署，详见 [PHASE1_SUMMARY.md](./docs/PHASE1_SUMMARY.md)）
- **M0**：工程脚手架初始化 + 验证 MCP 子进程环境与 `ConversationService` / `daemon/hub_*.json` 派单通路。
- **M1**：只读适配本机 Projects、`conversation_summaries.db`（含 FTS5）与 `transcript.jsonl` 增量读取，建立 SQLite WAL 工单账本（Schema `v3`）与长期记忆/会话索引同步。
- **M2**：本地 stdio MCP Server（16 个工具：主控工具、Worker 协同、记忆召回/沉淀、以及 `visibility: ["app"]` 前端接口）。
- **M3**：极轻量的 `SessionStart` / `Stop` 全局 Hook（仅记录状态与兜底摘要，严格 fail-open 与低延迟）。
- **M4**：单文件自包含流光指挥台（`dist/deck.html`，`global` / `aux_pane` / `inline` 三态、4 层组织汇报树、本机时区、双模式沟通与抽屉记忆管理）。
- **M5**：打包 `superagent-deck` 插件（`agents/superagent.md`、`agents/auditor.md`、`skills/superagent/SKILL.md` 等），通过 `agy plugin validate --strict` 并部署到本机联调；同时落地「方案 A」零 Token 自动对拍审核。

### 第二阶段（后续演进方向，另开会话推进）
- **无头事件桥（`sidecars/watcher/`）与自动唤醒**：基于 PoC 验证后的会话唤醒通路实现 Worker 完工自动唤醒 SuperAgent、用户批复自动回传 Worker、长时间无新步骤与审核矛盾自动推送告警。
- **方案 B 触发式深度二审**：在方案 A 规则对拍检出矛盾或高风险时，自动或一键拉起独立 `auditor` 子 Agent 深度交叉复核。
- **外部数据源与路由增强（按需）**：可选只读联邦外部记忆/看板数据源，以及提升全局自由对话下的项目与历史会话自动路由精确度。

---

## 新会话推荐开场提示词

在 Antigravity 中将本仓库设为当前工作区另开 **第二阶段** 会话后，可直接发送：

> 请先阅读 `README.md`、`AGENTS.md`、`docs/ARCHITECTURE.md` 和 `docs/PHASE1_SUMMARY.md`，确认第一阶段已完成模块与第二阶段规划方向后，我们先探讨并制定 Phase 2 的详细实施计划。
