# SuperAgent Deck 1.1.1 (`superagent-deck`)

面向单人同时推进 20+ Antigravity 项目的流光实时态势指挥台与跨项目调度插件。

## 1.1.1 更新

- macOS 新增 Finder 定位、系统打开、复制图片、复制文件及复制路径。Windows 沿用原有操作。
- Mac 报告支持本机绝对路径及 `file:///` 链接，可在同一行列出图片、视频和文档。
- 缩略图与视觉先审依赖 FFmpeg。macOS 还会查找 `/opt/homebrew/bin` 和 `/usr/local/bin` 中的 FFmpeg 与 ffprobe。
- 账本保持 Schema v10。Mac 宿主交互与剪贴板需在目标设备上验证。

## 1.1.0 更新

- **统一交付验收台（`DeliveryCenter`）**：收敛文字、图片、视频、文档与代码交付物至统一验收入口，拆分阅读、决策、工单与审核状态；支持长正文分段加载及图片/视频右键菜单（复制图片/文件/路径、系统打开、定位目录）。
- **结构化轻量整理与计费保护**：默认开启自动轻量整理，支持在「模型与长期记忆」切换并持久化模型与手动重整理；内置单调水位线、小时配额保护与失败保旧；仅无项目（`outside-of-project`）归为自由对话。
- **独立视觉先审与单件审核**：按设置对受管工单图片/视频执行视觉先审（FFmpeg 静态关键帧宫格，不替代连续运动核验）；预处理失败或无有效批次强制保持 `visual_unavailable`。`autoAuditProjectDirectTickets` 默认 `false`。
- **严格验收门禁与隐私隔离**：`DeliveryCenter`、`ui_ticket_control` 与 `attention_resolve` 统一核验有效 Assignment、最新轮次、宿主显式 `CASCADE_RUN_STATUS_IDLE`、改绑旧工单隔离、正式媒体待审及并发退回漂移；自动视觉先审与文档预览限定于项目目录及 `authorizedMediaDirs` 并经只读快照与指纹核验。
- **SQLite Schema `v10`**：新增 `deliverable_reviews`、`text_results` 决策字段与 `result_summaries.structured_json`，支持从 `v8/v9` 幂等升级（建议升级前按需备份 `superagent.db`）。
- **可选外部团队记忆桥接（ZeroMemory Team Memory，默认关闭）**：支持本地回环 HTTP / MCP 只读召回、`/health` 实例校验、`projectMap` 映射、注入围栏、`auditor` 隔离与设置生效态锁定，默认关闭不影响单机使用。

## 1.0.3 更新

- **SQLite 索引与重复扫描消除**：账本升级至 Schema `v8`，为 `audits(deep_status, audited_at DESC)`、`text_results` 时间/未读分区、`result_summaries` 及 `bridge_deliveries(direction, created_at DESC)` 补齐索引；合并同周期僵尸二审回收与在途审核查询，消除每轮重复全表扫描。
- **前后台共享实时状态与文字成果缓存**：`ui_get_live_state`、`open_deck`、`deck_overview` 与后台事件桥共享带变更令牌与外部文件元数据指纹的状态快照（活跃最多 4 秒、待处理最多 12 秒、空闲最多 50 秒）。手动刷新跳过缓存，心跳逾期、执行静默、审核超时及附件展示到期会提前使缓存失效。`textInbox` 剥离大字段正文按需回查并缓存。
- **单轮只读连接复用与自适应轮询**：单轮刷新复用单个 `{ readOnly: true }` `conversation_summaries.db` 句柄并在结束时即刻关闭，同时下推时间窗过滤；前端默认「智能自适应」刷新（执行中 `2s` / 待处理 `5s` / 全空闲 `20s`，空闲未变主控线程跳过重复全文拉取，支持手动锁定与后台隐藏暂停），后台事件桥按活跃度在 `6s / 15s / 45s / 60s` 间自动退避。
- **关闭事件桥快退与增量索引**：`watcherEnabled = false` 且无待办队列时跳过全量扫描；`session_catalog` 同步跳过无变化记录避免无效写入；`ui_bridge_control` 附带轻量进程级 `ioMetrics` 诊断计数（零新增 MCP 工具）。

- **媒体读取预算**。每轮收录最多同步读取 1 MiB 用于计算内容哈希，剩余文件在后台逐个分块处理。相同文件版本复用进程内缓存。可通过 `ioMetrics` 的 `mediaHashBytes` 和 `mediaHashCacheHits` 查看哈希读取字节和复用次数。后台任务中断时保留登记指纹，不会用已变化的文件补写历史证据。

## 1.0.2 更新

- **本机媒体只读预览**。成果中心可直接预览报告明确引用的本机图片和视频，包括项目外目录、浏览器沙箱和跨盘重定向目录，无需逐个配置白名单。预览不会授予修改权限，正式成果登记和审核仍限于项目授权目录。
- **历史附件与版本核验**。新报告记录文件指纹、大小和修改时间。指纹不符时拦截预览。登记时无法读取的附件恢复后，可以预览当前文件，界面会标注「原版本未验证」。文件同步完成后可点击「重新加载缩略图」或「重新加载」。
- **派单与删除保护**。目标会话状态不明时，普通派单会等待或提示重试。送达结果不明时停止自动重发，避免重复执行。仅允许删除已结束且原会话已空闲或退出的工单。
- **运行状态与收纳**。新一轮输入会清除上一轮的后台任务标记。报告已读后，后续的普通系统通知不再阻碍收纳。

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
