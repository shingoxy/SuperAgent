# 第三阶段可执行实施计划（Phase 3：草案，待用户确认后开工）

> **状态**：**草案（2026-12-14）**，尚未开始编码。基于 Phase 2 基线 `724910d` 的只读盘点、真实库 `superagent.db`（Schema `v4`）核查与路由基线评测编制。
> **已锁定的用户决策（2026-12-14）**：
> 1. **暂不接入外部只读数据源**（`ExternalSourceAdapter` / On-Going Projects / ZeroMemory / Orca 全部延后，不在本期范围）；
> 2. **独立二审给出 `revise`（退回整改）时，允许自动发回原 Worker**，由原 Worker 评估审核发现并修复整改；
> 3. **暂不测试冷启动 `DISABLED_BY_ADMIN` 的 `RefreshMcpServers` 自愈可行性**；
> 4. **路由评测集落成回归测试**（已落地：[tests/core/router-real-baseline.test.ts](../tests/core/router-real-baseline.test.ts)）。

---

## 一、开工基线（已离线核实）

| 项 | 基线值 |
| :--- | :--- |
| 代码 | `main` @ `724910d`（+ 本计划与路由基线测试，尚未提交） |
| 离线校验 | `pnpm typecheck` 退出 `0`；`pnpm test` **12 文件 / 90 项通过**（真实库基线测试默认跳过） |
| 工具面 | `20` 个 MCP 工具（`11` 模型可见 + `9` App-only） |
| UI 体积 | `dist/deck.html` `512,489 B`，门禁 `650 KB`（`665,600 B`），余量约 **149.5 KB** |
| 路由基线（真实库，24 条） | 首选命中 **18/22**、前三 **21/22**、误报高置信 **1**；平均约 5 ms/条 |

### 1.1 路由基线已知缺口（`knownGap`，P3-1 目标）

| 查询 | 现状 | 根因判断 |
| :--- | :--- | :--- |
| `CM824 自动校准 …` | 首选 `OIS_Calibration_Tool_WinUI` | 会话标题含 `CM824` 抢分，记忆强信号被 48 分封顶拉平 |
| `PGA02 霍尔灵敏度 …` | 首选 `OISCal_2025`，正确项第 3 | 长篇 Codex 记忆 2-gram 回退过匹配 |
| `道歉老板小游戏 …` | 首选 `SuperAgent` | 项目档案（`project_brief`）通用词抢分，`wx-minigame` 缺语义锚点 |
| `项目总览看板 dashboard …` | 前三均未命中 | `On-Going Projects` 缺记忆锚点（本期不接外部源，仅考虑项目档案/会话锚点） |
| `所有 OIS 相关项目 …` | 误报 `high` | 缺少「所有/全部/汇总/各项目」跨项目意图识别 |

**通用噪声**：`OISCal_2025` / `AW86100_SoC_SDK_V1.0.1` 频繁以 48 分进入无关查询前三（记忆分封顶 + Codex 长文回退匹配）。

---

## 二、分阶段实施

### 阶段一（P3-1）：稳态闭环修复与降噪

**目标**：修复真实运行现场已暴露的误报、陈旧状态与路由噪声，让后续自动化（P3-2）建立在可信信号之上。

| # | 交付 | 涉及文件 | 验证方式 |
| :--- | :--- | :--- | :--- |
| 1 | **L1 文档误报**：`modifiedAfterLastCmd` 只统计非 `doc_or_asset` 文件（末步只写 `RESULT.md` / `README.md` 不再判 `contradiction`） | `src/core/transcript.ts`（复用 `audit-risk.ts` 的 `classifyModifiedFile`） | 新增单测：末步改 `.md` → 非 contradiction；末步改 `.ts` → 仍 contradiction |
| 2 | **路由跨项目意图**：识别「所有/全部/各项目/汇总/横向对比」等 → 置信度不得为 `high` | `src/core/router.ts` | 单测 + 真实库基线 `所有 OIS…` 转为通过 |
| 3 | **路由/记忆去噪**：`codex_rollout` 与 `project_brief` 降权或仅在标题命中时计分；记忆分不再统一封顶为同值，按命中质量拉开差距 | `src/core/router.ts`、`src/core/db.ts`（`searchMemories` 回退打分） | 单测 + 基线不回退，争取 `CM824` / `PGA02` / `道歉老板` 转为通过 |
| 4 | **`project_brief` 原地更新**：系统档案 `system:project_brief` 改为覆盖更新而非累积 `superseded`；一次性清理历史 40 条冗余（需单独确认执行时机与备份） | `src/core/db.ts` / `src/core/memory-sync.ts` | 单测：重复同步不新增 superseded 行 |
| 5 | **二审僵尸状态回收（中优先级）**：`deep_status='running'` 且审核会话已 `IDLE` / 已归档 / 超时（如 30 min）未回写 → 转 `failed` 并记事件 | `src/core/watcher.ts` 或 `src/mcp/live-state.ts` | watcher 单测：模拟审核会话结束未回写 |
| 6 | **手动「深度复核」统一入口**：UI 改走后端同一调度（写 `deep_status='running'`、`auditor_conversation_id`，使用 `buildAuditorReviewPrompt`） | `src/mcp/server.ts`（新增 App-only 动作或扩展 `ui_ticket_control`）、`src/ui/App.tsx` | server / deck 单测 |
| 7 | **`ensureTicketForConversation` 校验**：会话 ID 在 `summaries.db` 与 `brain/` 均不存在时拒绝建 assignment 并返回明确错误 | `src/mcp/server.ts` | 单测：错误 ID 上报不产生新 assignment |
| 8 | **提示词与模板同步**：`SKILL.md` 去掉旧 `autoLlmAudit` 描述，改为 `risk_based` / 配额 / Outbox；`auditor.md` 与 `buildAuditorReviewPrompt` 引导提交 `findings[]`；`superagent.md` 补齐记忆工具 | `plugin-template/**`、`src/mcp/dispatch.ts` | `agy plugin validate --strict` |
| 9 | 小修：授权建库时一并保存未提交的主控会话 ID 输入 | `src/ui/components/SettingsPanel.tsx` | deck 单测 |

**完成标准**：离线四件套全绿；真实库基线 `top1 ≥ 20/22`、`falseHigh = 0`，修复的缺口把 `knownGap` 改为 `false` 并上调 `BASELINE`。

---

### 阶段二（P3-2）：二审「退回整改」自动发回原 Worker

**目标**：独立二审得出 `recommendation = 'revise'` 后，无需人工转述，自动把整改意见送回原 Worker 评估与修复，修复完成后重新走 L1 + 风险门禁 + 二审闭环。

**设计要点**：
1. **触发**：`ticket_audit_evidence` 落盘 `audit_tier='deep_ai'` 且 `recommendation='revise'` 时，入队 `bridge_deliveries`：`direction='to_worker'`、新增 `trigger_type='audit_revise'`、`dedupe_key='audit_revise:<auditId>'`、目标为被审核会话。
2. **报文**：包含 `verdict`、`requirementSummary`、结构化 `findings[]`（严重度 / 文件 / 证据 / 建议），并明确要求 Worker：**逐条评估是否认同 → 认同则修复并重新验证 → 不认同须说明理由**，完成后调用 `worker_report(kind="ready")`。
3. **复用 Outbox 护栏**：忙态排队转空闲补发、失败指数退避；`to_worker` 不受主控唤醒熔断约束（沿用 Phase 2 语义）。
4. **防循环（建议默认值，待确认）**：同一工单/会话自动退回上限 **2 轮**；超过后不再自动发回，改为生成 `attention`（`needs_human`）交你拍板。轮次记录在 `schema_meta`（如 `revise_rounds:<convId>`）或 audits 关联字段。
5. **重新审核**：Worker 修复后照常经 L1 对拍 + `risk_based` 门禁；已退回过的会话下一轮高风险时允许再次自动二审（受小时配额约束）。
6. **主控知情**：每次自动退回向主控 Outbox 发送一条低打扰汇总（受合并窗口与熔断约束），不需要主控操作。
7. **`approve` 路径**：保持现状（人工确认收口），仅在 Deck 显示「二审建议放行」快捷按钮。

**涉及文件**：`src/core/types.ts`（`BridgeTriggerType` 增 `audit_revise`）、`src/mcp/server.ts`（`ticket_audit_evidence` 分支）、`src/core/watcher.ts`（轮次上限与升级）、`src/ui/components/AuditorColumn.tsx` / `DetailDrawer.tsx`（显示退回轮次与状态）、`plugin-template/agents/auditor.md`。

**验证方式**：
- 离线：`revise` 入队与去重、忙态补发、2 轮上限后转 `attention`、非 `revise` 不触发、主控汇总合并；
- 真机：一次真实「二审退回 → Worker 修复 → 再审放行」全流程。

---

### 阶段三（P3-3）：事件桥可观测性、文档同步与 Deck 实用性

| # | 交付 | 说明 |
| :--- | :--- | :--- |
| 1 | 事件桥完整控制 UI | 设置抽屉展示 `bridge_deliveries` 流水、`failedCount` / `lastError`、单条重试、`WatcherPolicy` 开关与阈值；顶栏胶囊在 `failedCount > 0` 时也显示 |
| 2 | 持久化运行日志 | 新增滚动 `bridge.log`（按大小轮转），后台关键异常同时写 `activity_events`，不再只依赖内存 `lastError` 与 `stderr` |
| 3 | 文档同步 | 新增 `docs/PHASE2_SUMMARY.md`；更新 `ARCHITECTURE.md`（Schema `v4`、20 工具、650 KB 门禁、Outbox/租约）与 `README.md`（工具数、Schema、开场提示词） |
| 4 | 体积纪律 | 新增 UI 复用现有抽屉折叠，不引入新依赖；每次构建记录 `deck.html` 体积，目标保持 `< 560 KB` |
| 5 | 字符串兼容清理 | 评估移除 `notes.startsWith('[独立二审')` 兼容判断（需确认历史数据已无依赖） |

---

## 三、明确不在本期范围

- 外部只读数据源联邦（`ExternalSourceAdapter`、On-Going Projects、ZeroMemory、Orca）——用户决定暂不接入；
- 冷启动 `DISABLED_BY_ADMIN` 自愈脚本与 `RefreshMcpServers` 可行性测试——用户决定暂不测试；
- 本地 Embedding 向量检索、全自动无人值守改码、WebGL/Canvas 视觉。

---

## 四、双层验收纪律（延续 Phase 1/2）

1. **离线层（每阶段必跑）**：`pnpm typecheck`、`pnpm test`、`pnpm run build:plugin`（含体积与零外链门禁）、`agy plugin validate --strict --json ./dist-plugin`；涉及路由/记忆改动时额外运行真实库基线：
   ```powershell
   $env:SA_ROUTE_EVAL_DB='E:\SuperAgent-Memory-Antigravity\superagent.db'; pnpm vitest run tests/core/router-real-baseline.test.ts
   ```
2. **真机层（Antigravity App 中由用户确认）**：Phase 2 遗留真机项（忙态补发、拍板回推、风险分级二审对照、`route-preview-bar`、夜间模式、审核会话清理）与本期新增的「二审退回 → 修复 → 再审」闭环。
3. **红线**：离线全绿不等于真机验收通过，汇报必须分层。

---

## 五、待确认事项

1. P3-2 自动退回轮次上限默认 **2 轮**，超限转人工拍板——是否同意？
2. P3-1 第 4 项历史 `project_brief` 冗余行的一次性清理：是否允许在备份后对真实库执行？
3. 阶段顺序 P3-1 → P3-2 → P3-3 是否同意？
