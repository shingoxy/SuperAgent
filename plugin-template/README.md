# SuperAgent Deck 1.0.1 (`superagent-deck`)

面向单人同时推进 20+ Antigravity 项目的流光实时态势指挥台与跨项目调度插件。

## 1.0.1 更新

- **默认显示「概览」**。全屏工作台和会话侧栏先列出需要你处理的项目，再显示正常执行的项目。同一项目只显示一次。可单独筛选「需处理」或「执行中」，也可点击「全部」展开空闲项目。普通未读答复仍可在「成果中心」查看。
- **每张工单一次只问一个问题**。同一会话重复提交相同问题和选项时，系统沿用原请求。当前问题处理后才能提交下一个问题。标记已阅不会代替拍板，重复提交的决定也不会覆盖第一次答复。
- **保护工单状态**。等待拍板时，Worker 的迟到上报不会覆盖当前状态。进度心跳不能让待验收或受阻的工单自动恢复。已完成、已停止或已放弃的工单需要明确恢复或重新排队后才能继续执行。

## 核心组件

- **MCP Server (`core`)**：提供 `open_deck`、`deck_overview`、`project_inspect`、`ticket_dispatch`、`ticket_audit_evidence`、`attention_resolve`、`worker_report`、`worker_ask_attention`、`memory_recall`、`memory_save`、`memory_sync` 与零 Token `app` 轮询工具。
- **流光指挥台 UI (`ui://superagent-deck/deck.html`)**：支持左侧栏全屏 (`global`)、对话侧边栏 (`aux_pane`) 与对话内嵌 (`inline`) 三态自适应，使用纯 CSS GPU 合成状态流光（待拍板琥珀呼吸 / 受阻或静默超时珊瑚脉冲 / 待验收翠绿微光 / 执行中旋转流光 / 空闲静态折叠）。
- **定制 Agent 与技能**：
  - `superagent`（主 Agent）：总控路由、跨项目派单、汇总与拍板协调。
  - `auditor`（子 Agent）：基于 `transcript.jsonl` 证据进行独立只读二审，严格区分「离线已验证」与「真机/硬件/GPU/人工目视待验」。
  - `/superagent` 技能：标准巡检、派单与二审 SOP。
- **轻量 Hook (`hooks.json`)**：仅挂载 `SessionStart` 与 `Stop`，严格 fail-open，不拖慢业务对话。
