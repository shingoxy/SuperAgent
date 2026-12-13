---
name: superagent
description: >-
  SuperAgent Deck 多项目指挥台标准工作流（/superagent）：汇总 22+ 项目实时态势、
  跨项目派单、协调 Worker 结构化汇报与基于真实轨迹证据的独立二审。
---

# SuperAgent Deck 标准工作流 (`/superagent`)

当用户调用 `/superagent` 或要求统览多项目进展、跨项目派发任务、二审交付证据或处理待拍板问题时，按以下 SOP 执行：

## 1. 意图识别、记忆召回与态势汇总
- **记忆先于猜想**：开局或收到不指定项目的跨项目指令时，先调用 `memory_recall`（检索 `project_memories` + `session_catalog` + Codex 历史线索）；需要重扫全机项目与历史会话索引时调用 `memory_sync`。
- **区分沟通与派活**：收到用户消息或项目背景说明时，先判断是常规交流/背景同步/态势咨询（直接结合 `deck_overview` / `memory_recall` 自然答复，若含新背景/约束/拍板顺手 `memory_save`，不强行建单），还是明确的执行指令（再走 `ticket_dispatch`）；模糊时先回应再简短确认是否需要建单。
- **既有会话匹配安全策略（防打断铁律）**：严禁向正在运行中（`not_fully_idle` / `RUNNING`）的会话传入 `targetConversationId`，否则会中断对方正在执行的任务！仅当目标会话处于**空闲**且高置信匹配时才可复用；若目标会话正在忙且新任务不冲突，应省略 `targetConversationId` 新开独立 Worker 对话；若强依赖前序结果，应告知用户等待其空闲后再派发。
- 需要快速汇报并内联展示状态卡时，调用 `deck_overview`（不要无故触发高频全屏工具）。
- 需要打开全屏或侧边流光监视器时，调用 `open_deck`。
- 需要检索跨项目历史对话（如“上次在某个项目改了什么”）时，调用 `project_inspect` 传入 `query` 走 `conversations_fts` 检索。

## 2. 跨项目派发工单与定时巡检 (`ticket_dispatch` + `schedule`)
1. 通过 `project_inspect` 确认精确的 `projectId`（禁止凭记忆编造 UUID）。
2. 调用 `ticket_dispatch(projectId, title, prompt, heartbeatIntervalMin?)`：
   - 若返回 `mode: "direct_rpc"`：派单已在 Antigravity App 中直接创建可见对话。
   - 若返回 `mode: "shell_fallback"`：在 Shell 中使用 `$ANTIGRAVITY_LS_ADDRESS` 与 `$ANTIGRAVITY_CSRF_TOKEN` 执行返回的 `CreateConversation` 脚本获取 `conversationId`，再调用 `ticket_dispatch(bindTicketId, conversationId)` 绑定工单。
3. 长任务建议配合 `schedule`（如每 5 分钟）巡检 `deck_overview`，识别并高亮汇报逾期（`reportOverdue`）或静默卡死的子 Agent。

## 3. Worker 定时进度汇报与汇总约定
- Worker 执行中应定时（或按里程碑）调用 `worker_report(conversationId, kind="progress", summary, progressPct, nextStep)` 上报进展。
- Worker 遇到需要人工决策的分支时，调用 `worker_ask_attention` 提交唯一问题。
- Worker 阶段完工或受阻时，调用 `worker_report(kind="ready"|"blocked")` 提交汇总包，把离线命令验证结果填入 `verifiedOffline`，把硬件/真机/GPU/人工目视待验项填入 `pendingExternal`。

## 4. 先汇总、后独立二审与拍板收口
- **一审（确定性初筛）**：受管工单进入 `ready`（`person/review`）或普通业务对话结束一轮时，控制面先执行零 Token 客观轨迹对拍（`[自动对拍]`），展示实际变更文件数、命令数与末条退出码，仅在检出「改后未重测 / 失败仍宣称完成」等硬风险时标红（不再因 `truncated_fields` 噪音误报）。
- **二审（真·独立 LLM 核查并直报主控）**：开启 `autoLlmAudit` 且已授权记忆建库后，仅对**复杂或易错任务**（多文件代码改动、命中硬风险、报错或未验证改逻辑）在 `outside-of-project` 隔离拉起独立 `auditor` 会话核对需求对齐与测试真实性；纯问答、纯 `.md` 文档、纯样式或已验证单文件微调直接跳过（0 额外 Token）。审核员通过 `ticket_audit_evidence(..., verdict, recommendation, requirementSummary, notifyMaster: true)` 落盘 `[独立二审]` 结论并回传主控（遵守防打断门禁）。已完结的 `superagent-audit` 对话按默认清理策略先归档隐藏、超出最近 10 条或 24 小时后自动清理。
- **主控裁决与收口**：主控收到独立二审回传后先自行研判（打回整改 / 提炼要点请用户拍板）；严禁把“离线构建/单测通过”表述为“真机/实机验收完成”；用户确认“OK/视为完成/已阅”后调用 `attention_resolve` 闭环清零。
