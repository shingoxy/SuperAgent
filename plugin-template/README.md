# SuperAgent Deck 1.0.0 (`superagent-deck`)

面向单人同时推进 20+ Antigravity 项目的流光实时态势指挥台与跨项目调度插件。

## 核心组件

- **MCP Server (`core`)**：提供 `open_deck`、`deck_overview`、`project_inspect`、`ticket_dispatch`、`ticket_audit_evidence`、`attention_resolve`、`worker_report`、`worker_ask_attention`、`memory_recall`、`memory_save`、`memory_sync` 与零 Token `app` 轮询工具。
- **流光指挥台 UI (`ui://superagent-deck/deck.html`)**：支持左侧栏全屏 (`global`)、对话侧边栏 (`aux_pane`) 与对话内嵌 (`inline`) 三态自适应，使用纯 CSS GPU 合成状态流光（待拍板琥珀呼吸 / 受阻或静默超时珊瑚脉冲 / 待验收翠绿微光 / 执行中旋转流光 / 空闲静态折叠）。
- **定制 Agent 与技能**：
  - `superagent`（主 Agent）：总控路由、跨项目派单、汇总与拍板协调。
  - `auditor`（子 Agent）：基于 `transcript.jsonl` 证据进行独立只读二审，严格区分「离线已验证」与「真机/硬件/GPU/人工目视待验」。
  - `/superagent` 技能：标准巡检、派单与二审 SOP。
- **轻量 Hook (`hooks.json`)**：仅挂载 `SessionStart` 与 `Stop`，严格 fail-open，不拖慢业务对话。
