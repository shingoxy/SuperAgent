---
name: superagent
description: >-
  SuperAgent Deck 多项目指挥台标准工作流（/superagent）：汇总 22+ 项目实时态势、
  跨项目派单、协调 Worker 结构化汇报与基于真实轨迹证据的独立二审。
---

# SuperAgent Deck 标准工作流 (`/superagent`)

当用户调用 `/superagent` 或要求统览多项目进展、跨项目派发任务、二审交付证据或处理待拍板问题时，按以下 SOP 执行：

## 1. 意图识别与态势汇总
- **区分沟通与派活**：收到用户消息或项目背景说明时，先判断是常规交流/背景同步/态势咨询（直接结合 `deck_overview` / `project_inspect` 自然答复，不强行建单），还是明确的执行指令（再走 `ticket_dispatch`）；模糊时先回应再简短确认是否需要建单。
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
- 仅对已产出阶段汇总包（`Worker 主动汇总` 或 `自动汇聚汇总`）的项目调用 `ticket_audit_evidence`（或委托 `auditor` 子 Agent）核对真实命令退出码、文件修改与 `claimRisks`。
- 严禁把“离线构建/单测通过”表述为“真机/实机验收完成”。
- 用户拍板或验收后，调用 `attention_resolve` 闭环更新工单状态。
