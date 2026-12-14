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
5. [docs/PHASE2_PLAN.md](./docs/PHASE2_PLAN.md) — 第二阶段可执行实施计划（P2-1 ～ P2-3）。
6. [docs/PHASE2_SUMMARY.md](./docs/PHASE2_SUMMARY.md) — 第二阶段完成总结（Schema `v4` / `20` 个 MCP 工具）与 Phase 3 交接边界。
7. [docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md](./docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md) — 第三阶段主实施计划（P3-1 ～ P3-5：降噪与状态统一、多Scope通信与回传闭环、有界自动退回整改、队列可观测与 `bridge.log` 运维、复杂回归与视觉验收）。

---

## 分期边界

### 第一阶段（✅ M0–M5 与核心增强已完成离线验证与本机部署，详见 [PHASE1_SUMMARY.md](./docs/PHASE1_SUMMARY.md)）
- **M0**：工程脚手架初始化 + 验证 MCP 子进程环境与 `ConversationService` / `daemon/hub_*.json` 派单通路。
- **M1**：只读适配本机 Projects、`conversation_summaries.db`（含 FTS5）与 `transcript.jsonl` 增量读取，建立 SQLite WAL 工单账本（Schema `v3`）与长期记忆/会话索引同步。
- **M2**：本地 stdio MCP Server（初版注册 `18` 个工具：主控工具、Worker 协同、记忆召回/沉淀，以及 `visibility: ["app"]` 前端接口）。
- **M3**：极轻量的 `SessionStart` / `Stop` 全局 Hook（仅记录状态与兜底摘要，严格 fail-open 与低延迟）。
- **M4**：单文件自包含流光指挥台（`dist/deck.html`，`global` / `aux_pane` / `inline` 三态、4 层组织汇报树、本机时区、双模式沟通与抽屉记忆管理）。
- **M5**：打包 `superagent-deck` 插件（`agents/superagent.md`、`agents/auditor.md`、`skills/superagent/SKILL.md` 等），通过 `agy plugin validate --strict` 并部署到本机联调；同时落地「方案 A」零 Token 自动对拍审核。

### 第二阶段（✅ P2-1 ～ P2-3 已完成离线实现，详见 [PHASE2_SUMMARY.md](./docs/PHASE2_SUMMARY.md)）
- **阶段一（后台事件桥与防忙丢消息 Outbox）**：将事件桥内嵌于 `dist/mcp-server.mjs`（配合 SQLite `schema_meta.watcher_lease` 单活租约锁与 `bridge_deliveries` Outbox），解决主控/Worker 忙态拦截丢消息与关页停转问题，并打通「拍板决定自动回推原 Worker」与「高优异常主动唤醒主控」双端闭环（当前总计 **`20` 个 MCP 工具** = `11` 模型可见 + `9` App-only）。
- **阶段二（风险分级按需独立二审与 Token 护栏）**：用确定性零 Token 风险评估器 `audit-risk.ts` 替代“凡改代码即自动拉 LLM”，仅中高风险改动自动拉起独立二审并受每小时配额熔断保护；SQLite 升级至 **Schema `v4`**，使用结构化 `audits` 列替代字符串硬匹配。
- **阶段三（UI 体积治理与精准路由）**：先清理冗余依赖控制 `dist/deck.html` 体积，再落地确定性多信号路由器 `router.ts` 与 `ui_route_preview`（外部只读数据源联邦继续延后）。

### 第三阶段（✅ P3-1 ～ P3-5 已完成离线实现与本机安装，新版 UI 显示效果已由用户实机确认；动态交互功能链仍待逐项实机点检，详见 [MAIN_PHASE3_IMPLEMENTATION_PLAN.md](./docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md)）
- **P3-1 目标可信度、状态语义与三主题**：消除末步纯文档改动 L1 误报与跨项目总览高置信误路由，校验真实对话存在性、统一手动/自动深度审核超时回收，并新增 `ice` / `space` / `aurora` 三套极简流光主题（含深色宿主防覆盖锁定）。
- **P3-2 多 Scope 通信、派单回执与主控回传闭环**：保留派单上下文并区分复用/新建/绑定结果；支持多目标直连对话隔离草稿、工作台按选定会话联动控制与去重一键回传主控。
- **P3-3 有界自动退回整改与真实连线动画**：支持独立二审 `revise` 按 `maxAutoReviseRounds`（`1..5`，默认 `2`）有界回推原 Worker 并绕过主控小时熔断，连线 SVG 改用稳定节点 ID 与按事件 ID 去重触发。
- **P3-4 投递异常可观测与文档对齐**：顶栏异常告警、Bridge Ops 运维控制面板与 6 开关策略调整、按 512 KB 自动轮转且脱敏的 `bridge.log`（严格 fail-open）。
- **P3-5 复杂场景回归与宿主验收**：24 项目 / 216 会话模拟压测、无头 `msedge` 三主题多宽度视觉检查、新版 UI 视觉已获用户本机实机确认（动态功能链待实机逐项联调）。

---

## 新会话推荐开场提示词

在 Antigravity 中将本仓库设为当前工作区另开 **Phase 3 实机功能点检 / 下阶段规划** 会话后，可直接发送：

> 请先阅读 `README.md`、`AGENTS.md`、`docs/ARCHITECTURE.md`、`docs/PHASE2_SUMMARY.md` 和 `docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md`，核对第三阶段已离线实现并确认新版 UI 显示的状态与待 Antigravity App 实机点检的动态功能链/历史待拍板边界后，协同推进实机联调或下一阶段规划。
