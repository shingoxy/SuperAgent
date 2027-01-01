# SuperAgent Deck 1.1.1 (`superagent-deck`)

一个运行在 **Antigravity** 内部的多项目统一指挥官与嵌入式流光实时态势工作台（**MCP Server + MCP App UI + 定制 Agent + 轻量 Hook**）。

本项目借鉴 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 的设计哲学——**注意力最小化、Router/Worker 职责解耦、独立工单状态机、结构化上报与人工决策门**，专为单人同时统筹 **20+ 本地项目** 与并行高频会话而构建，集成了跨项目派单、独立证据二审、防忙丢 Outbox 事件桥与跨项目长期记忆。

---

## 1.1.1 更新

- **macOS 媒体操作**。聊天、项目卡和交付验收台中的媒体可用系统应用打开，在 Finder 中定位，或复制图片、文件和路径。Windows 保留原有资源管理器和剪贴板操作。
- **Mac 路径识别**。支持 POSIX 绝对路径、`file:///` 链接和含中文、空格的文件名。报告可在同一行列出图片、视频和文档。匹配项目时会统一 Unicode 组合形式。
- **验证范围**。Windows 离线回归与模拟 macOS 分支用于核对代码行为。Mac 上的宿主交互、文件访问权限及剪贴板仍需按[实机检查步骤](#macos-安装与实机检查)验证。账本仍为 Schema v10。

## 1.1.0 更新

- **统一交付验收台（`DeliveryCenter`）**：收敛文字、图片、视频、文档与代码交付物至统一验收入口，拆分阅读状态、交付决定、工单状态与审核状态；支持长正文按需分段加载及图片/视频右键菜单（复制图片/文件/路径、系统打开、定位目录）。
- **结构化轻量整理与计费保护**：默认开启自动轻量整理，支持在「模型与长期记忆」中切换并持久化整理模型与手动重整理；内置单调水位线防历史倒扫、小时配额保护及重整理失败时保留上一可用版本；明确「归属具体项目的会话均视为工单，仅无项目（`outside-of-project`）归为自由对话」。
- **独立视觉先审与单件交付物审核**：受管工单含图片/视频时支持按设置触发视觉先审（图片压缩与 FFmpeg 关键帧宫格抽帧，仅覆盖静态关键帧静态核验，无法替代连续运动质量检查）；预处理失败或无有效审核批次时强制保持 `visual_unavailable`，严禁无看图伪造 `pass`。普通项目会话默认仅轻量整理与规则对拍（`autoAuditProjectDirectTickets` 默认 `false`，可在设置中按需开启）。
- **严格验收门禁与隐私隔离**：交付验收台、`ui_ticket_control` 与 `attention_resolve` 统一核验有效活动 Assignment、同会话最新轮次、宿主显式 `CASCADE_RUN_STATUS_IDLE`、已改绑旧工单隔离、正式媒体待审拦截、退回理由必填与发送前后并发漂移保护；自动视觉先审与文档预览严格限定在项目目录及用户显式配置的 `authorizedMediaDirs`，经由受控只读快照与文件指纹核验执行。
- **SQLite 账本升级至 Schema `v10`**：新增 `deliverable_reviews` 表、`text_results` 验收决策字段及 `result_summaries.structured_json`，支持从 `v8/v9` 幂等平滑升级并保留原有数据（建议升级前按需备份 `superagent.db`）。
- **可选外部团队记忆桥接（ZeroMemory Team Memory，默认关闭）**：支持通过本地回环 HTTP / MCP 只读召回团队记忆，启用 `/health` 实例校验、`projectMap` 显式项目映射、`<untrusted_team_memory_data>` 注入围栏、独立审核员（`auditor`）隔离与设置面板受控生效态锁定；默认关闭，不影响离线单机使用。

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

## 同项目并发派单

在「直接建工单派活」中，默认按写入任务处理。只需要阅读代码、分析日志时，在「高级选项」勾选「只读并行」。通过 MCP 派单时传 `accessMode: "read"`，省略或传 `"write"` 按写入处理。只读要求写入 Worker 指令，不能替代操作系统权限控制。

- 同一项目一次派发一个写入工单，后续写入显示「写入排队中」。队列按建单顺序接续，等待期间不创建会话。只读任务和其他项目的写入可以独立派发。
- 待拍板、受阻和待验收的写入仍可能返工，会继续占位。验收通过、停止或放弃后自动尝试下一单。宿主仍显示原会话在运行时，等待其空闲。停止工单不会强制终止宿主进程。
- 重启后后台巡检继续处理队列。目标会话忙或宿主离线时延后派发。目标改绑、附件变化或派发中断且送达结果不明时，工单转为受阻，请核对原会话后处理，不会自动重复发送。
- 保护范围是同一 Deck 账本内按项目 ID 派发的 Worker 工单。直接聊天、手工启动的任务及不同项目指向同一目录的情况不在保护范围内。未使用 Git Worktree。

## 统一交付验收台（1.1.0）

项目普通会话和已派单会话完成后，左侧主控与右侧项目卡会显示最新未读摘录。打开「交付验收台」（原「成果中心」）可统一查看文字结论、图片/视频/文档交付物、视觉审验状态与客观证据，并直接执行验收通过、退回修改（必填理由）、追问原会话、复制全文或保存记忆。标记已阅不改变工单验收状态。

![SuperAgent Deck 1.1.0 统一交付验收台，展示结构化轻量整理、交付物视觉审验与拍板决策栏](./docs/assets/delivery-center.png)

本地摘录不调用模型。**自动轻量整理默认开启，可能产生模型费用**。可在「模型与记忆」里关闭或更换默认模型，也可在交付验收台为单份报告选择模型，点击「重新整理」。详见[文字成果与费用说明](./docs/TEXT_RESULTS.md)。

报告中明确引用的本机图片和视频可以直接在交付验收台只读预览，包括浏览器沙箱、临时目录及其他本地盘符。无需为每个项目配置预览目录。预览不授予源文件修改权限，正式成果登记和审核仍限于项目授权目录。

## 图片与视频审核

Worker 提交待审成果后，左侧主控对话会提醒你哪个项目有多少图片和视频待审。点击右侧项目卡上的缩略图，就能直接选中对应版本，无需切回原会话。

- **按项目汇总**。同一项目下的不同会话共用一排缩略图，按登记时间从新到旧显示最多 4 项。视频带播放角标，超过 4 项时点击 `+N` 查看完整待审列表。
- **控制预览**。主控对话只显示文字。项目卡和审核列表展示静态缩略图，视频不自动播放。点击「隐藏缩略图」可同时隐藏两处缩略图。使用「在 Deck 中预览」加载原件，或选择「用系统打开」。
- **逐版反馈**。可以并排比较两个版本，在视频上标记时间点，把修改意见发回原 Worker。「通过此版本」只批准当前选中的成果。

![独立成果审核窗口，左侧列出三版合成片头待审图，右侧展示全幅预览、预审建议与通过/退回操作栏](./docs/assets/media-review.png)

Windows 和 macOS 上普通消息里的本地媒体链接也能用系统应用打开。项目目录外的文件不会自动加入审核列表。详见[成果上报、历史查找与文件限制](./docs/MEDIA_REVIEW.md)。

## 界面预览（三套主题 · 脱敏示例）

> 截图使用 `1.1.0` 构建的 `dist/deck.html`、100% 虚构模拟会话与合成素材（旅拍短片、开源图表组件库、极地航拍剪辑），零真实路径或私人图片。

### Space · 深空夜间（暗色宿主默认）

深海炭蓝基底配合低噪细边光与高对比状态描边，适合夜间长时间多项目并行监控。

![SuperAgent Deck - Space 深空夜间主题](./docs/assets/deck-space.png)

### Ice · 冰晶日间（亮色宿主默认）

通透冰蓝环境光与白色磨砂玻璃面板，主次信息层次分明，适合日间高亮度环境。

![SuperAgent Deck - Ice 冰晶日间主题](./docs/assets/deck-ice.png)

### Aurora · 极光自选（手动锁定主题）

紫青极光渐变背景透过半透明浮层映射，支持手动锁定配色而不被宿主亮/暗切换覆盖。

![SuperAgent Deck - Aurora 极光自选主题](./docs/assets/deck-aurora.png)

---

## 核心特性

- **单一主控入口与三态自适应 Deck**
  - 左侧置顶 `superagent` 多篇章工作台支持自由对话、显式建单、图片/文件附件、临时直聊具体 Worker 会话并在返回主控时按消息范围幂等回传摘要。
  - 提供全屏分栏（`global`）、对话侧边栏（`aux_pane`）与内联卡片（`inline` / `deck_overview`）三种形态，内置 **Space / Ice / Aurora** 三套主题（支持 `system` 跟随宿主切换）。
  - 流光动效完全基于 **纯 CSS GPU 合成与轻量 SVG**（待拍板琥珀脉冲 / 受阻或执行待查珊瑚警示 / 待验收翠绿微光 / 执行中旋转光学边框 / 空闲静态折叠），禁用 WebGL/持续重绘 Canvas，并自动响应 `document.hidden` 与 `prefers-reduced-motion`。
- **零侵入态势感知与多信号路由**
  - 以 `{ readOnly: true }` 只读读取 `conversation_summaries.db`，通过字节游标增量尾读 `transcript.jsonl`，结合父子会话状态和后台工具启动、结束记录显示运行进度。单纯长时间没有输出不会触发告警。明确等待审批、工具持续待启动或步骤报错后未恢复时提示「执行待查」。工单汇报逾期单独显示。
  - 内置确定性多信号路由器 `router.ts` 与零 Token 预览接口 `ui_route_preview`，融合项目名称、路径边界、FTS5 长期记忆与会话活跃度识别跨项目意图并抑制误高置信路由。
- **会话与工单归属**
  - 二审回传按目标会话查找绑定工单。项目卡中的其他活跃工单不会代替该绑定。主控聊天根据回传标题显示项目，正文引用的路由分数不会额外生成项目标签。
  - 已派单的 Worker 上报进度或请求拍板时应携带原始 `ticketId`。工单与会话不匹配时停止上报并检查绑定。
- **风险分级独立二审与有界自动整改**
  - `audit-risk.ts` 对改动文件做确定性风险分级（纯文档变更走 L1 自动放行）；中高风险改动按小时熔断配额拉起独立 `auditor` 只读子 Agent 核对真实命令、退出码与文件改动，严格区分「离线验证通过」与「真机/硬件/人工目视待验」。
  - 独立二审给出 `revise` 结论时，支持按 `maxAutoReviseRounds`（`1..5`，默认 `2`）自动将结构化 `findings` 退回原 Worker 整改；达到轮次上限或目标会话失效时自动升级为 `person/attention` 交由人工拍板。
- **防忙丢 Outbox 事件桥与轻量生命周期 Hook**
  - 后台事件桥 `watcher.ts` 直接内嵌于 `dist/mcp-server.mjs`，通过 SQLite `schema_meta.watcher_lease_json`（PID + TTL）实现单活抢占，并经 `bridge_deliveries` Outbox 队列处理目标忙态延迟补发、人工拍板回推原 Worker 与高优唤醒；配套按 `512 KB` 自动轮转的脱敏 `bridge.log`。
  - 事件桥按入队先后分批处理已到期消息，同一条消息由一个投递者抢占。目标持续忙碌 24 小时后进入失败列表，可在事件桥手动重试。已发送消息不能重复重试。
  - `hooks.json` 仅挂载低频 `SessionStart` 与 `Stop`（`< 50ms` 预算，严格 fail-open），绝不拦截高频工具调用。
- **跨项目长期记忆与会话目录**
  - 基于 `project_memories` 与 `project_memories_fts`（FTS5 `unicode61` + 中文 2-gram 自动回退）持久化项目决策、背景约束与踩坑经验（同 `factKey` 自动版本取代），支持只读索引全机项目与历史归档。

### 可选的 ZeroMemory 团队记忆

单机使用无需安装 ZeroMemory。团队记忆、写入和本机自动启动服务默认均关闭。需要接入时，先核对回环服务的实例 ID，在「模型与记忆」中设置项目映射。默认要求显式映射，缺少映射时停止该项目的团队召回。

只读凭据通过插件进程的 `SUPERAGENT_TEAM_MEMORY_READ_TOKEN` 或 `SUPERAGENT_TEAM_MEMORY_READ_TOKEN_FILE`（绝对路径）提供。不要把令牌写进仓库或插件模板。团队记忆仅供参考，独立审核员不接收这些内容。宿主无法提供可信调用方身份时，模型主动读取团队记忆会受限。

---

## 架构与三目录约定

### 系统层次与接口规模

| 层级 / 模块 | 实现形态与规模说明 |
| :--- | :--- |
| **交互与表现层** | `agents/superagent.md`（`mainAgent`）、`agents/auditor.md`（只读 `subagent`）、`skills/superagent/SKILL.md`（`/superagent`）与单文件 MCP App UI `ui://superagent-deck/deck.html` |
| **MCP 工具面** | 总计 **22 个注册工具 + 1 个 UI 资源**：<br>· **11 个模型可见工具**（`visibility: ["model", "app"]`）：`open_deck`、`deck_overview`、`project_inspect`、`ticket_dispatch`、`ticket_audit_evidence`、`attention_resolve`、`worker_report`、`worker_ask_attention`、`memory_recall`、`memory_save`、`memory_sync`<br>· **11 个仅前端可用工具**（`visibility: ["app"]`）：`ui_get_live_state`、`ui_get_ticket_detail`、`ui_ticket_control`、`ui_send_message`、`ui_memory_control`、`ui_settings_control`、`ui_bridge_control`、`ui_get_conversation_thread`、`ui_route_preview`、`ui_media_review`、`ui_text_results` |
| **持久化账本** | Node.js 原生内置 `node:sqlite`（WAL 模式，Schema **`v10`**，零 C++ 原生依赖）：<br>**16 张基础表**（`schema_meta`、`tickets`、`ticket_dispatches`、`assignments`、`reports`、`attentions`、`audits`、`activity_events`、`transcript_cursors`、`project_memories`、`session_catalog`、`bridge_deliveries`、`media_reviews`、`text_results`、`result_summaries`、`deliverable_reviews`）+ **1 张 FTS5 虚表**（`project_memories_fts`） |
| **生命周期 Hook** | `dist/hook-lifecycle.mjs`（仅挂载 `SessionStart` 与 `Stop`，异步写状态并 fail-open 退出） |

### 三目录严格分离约定

| 目录角色 | 路径约定 | 说明 |
| :--- | :--- | :--- |
| **源码开发工作区** | `<repo-root>` | 仅在此目录维护源码、单测、文档与构建脚本。 |
| **Antigravity 插件安装目录** | `~/.gemini/config/plugins/superagent-deck` | 由 `./dist-plugin` 构建并同步，禁止直接放入源码、`node_modules` 或手工修改构建产物。 |
| **持久化数据目录**（`${PLUGIN_DATA}`） | `~/.gemini/antigravity/plugin_data/superagent-deck/superagent.db` | SQLite WAL 状态账本与脱敏 `bridge.log`（支持在 Deck 设置面板中迁移存储目录），插件重装升级不丢失数据。 |

---

## 快速开始

### 环境要求

- **Node.js** `>= 24`（需内置 `node:sqlite` `DatabaseSync`）
- **pnpm**
- **Antigravity**（含 `agy` CLI，用于插件校验与本地运行）
- **可选的 FFmpeg 和 ffprobe**。将它们加入插件进程的 PATH，可生成静态缩略图并读取视频帧时间戳。缺少 FFmpeg 时仍可通过文字入口审核。

### 构建、测试与本地部署

请在目标机器上安装依赖并构建，确保终端能运行 `agy`，Antigravity 启动的插件进程也能找到 `node`。部署会同步插件目录并清除其中多余的文件，请勿在该目录保存个人配置。

```bash
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 类型检查与全量离线测试
pnpm typecheck
pnpm test

# 3. 打包单文件服务端、UI 与纯净插件包 (./dist-plugin)
pnpm run build:plugin

# 4. 严格校验插件包结构与约束
pnpm run validate:plugin

# 5. 校验并同步至本机 ~/.gemini/config/plugins/superagent-deck
pnpm run deploy:local
```

### macOS 安装与实机检查

首次使用请从 `main` 获取源码。已有本地 `main` 分支时，在该分支执行 `git pull --ff-only origin main` 即可更新。若之前只克隆了 `v1.1.0` 标签，建议在新目录克隆 `main`。不要从 Windows 复制依赖、账本或带盘符的目录设置。

```bash
git clone --branch main https://github.com/shingoxy/SuperAgent.git SuperAgent-mac
cd SuperAgent-mac
node -v
pnpm install --frozen-lockfile
pnpm typecheck
pnpm exec vitest run tests/core/mac-media.test.ts tests/core/media-links.test.ts tests/ui/media-privacy.test.tsx
pnpm run build:plugin && pnpm run validate:plugin && pnpm run deploy:local
```

1. 在 Antigravity 中启用或重新加载 SuperAgent Deck，再打开全屏页和侧栏。核对本机项目列表，选测试项目验证一次派单和回传。若插件无法启动，检查宿主进程的 PATH 能否找到 Node.js 24 或更高版本。
2. 用非私密样例在同一条报告中给出图片、视频及 Markdown 的本机路径，例如 `/Users/demo/Project A/result.png` 和 `file:///Users/demo/Project%20A/notes.md`。核对缩略图、视频预览、文档内容和原会话链接。
3. 右键选择「在 Finder 中显示」与「用系统打开」。分别把复制的文件粘贴到 Finder 的临时目录、图片粘贴到备忘录、路径粘贴到纯文本编辑器。确认三者内容正确。
4. 若缩略图缺失，请检查 FFmpeg 和 ffprobe。Mac 先查找插件进程的 PATH，再查找 `/opt/homebrew/bin` 和 `/usr/local/bin`。若提示无法访问文件，请核对宿主对相应目录的读取权限。

上述定向测试使用模拟系统命令，不会打开 Finder 或改写剪贴板。完整套件还包含 Windows 专用夹具，外部 ZeroMemory 集成测试缺少对应环境时会跳过。

> **开发与验证边界说明**：当前 Phase 1–3 核心功能、Vitest 离线测试套件、单文件构建（`dist/mcp-server.mjs`、`dist/hook-lifecycle.mjs`、`dist/deck.html`）及 `agy plugin validate --strict` 均已离线验证通过，UI 静态布局已确认；Antigravity App 宿主内的长程动态交互功能链点检与待办清单详见 [第三阶段主实施计划](./docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md)。

---

## 文档导航

| 文档 | 内容说明 |
| :--- | :--- |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 完整架构设计、本机只读数据源格式、SQLite Schema `v10`、22 个 MCP 工具契约与流光视觉规范 |
| [docs/TEXT_RESULTS.md](./docs/TEXT_RESULTS.md) | 文字成果、自动轻量整理、手动重整和模型费用 |
| [docs/MEDIA_REVIEW.md](./docs/MEDIA_REVIEW.md) | 图片与视频上报示例、版本对照、审核回传、历史候选及隐私边界 |
| [docs/PHASE1_PLAN.md](./docs/PHASE1_PLAN.md) / [PHASE1_SUMMARY.md](./docs/PHASE1_SUMMARY.md) | 第一阶段（M0–M5）实施拆解、成果清单与交接摘要 |
| [docs/PHASE2_PLAN.md](./docs/PHASE2_PLAN.md) / [PHASE2_SUMMARY.md](./docs/PHASE2_SUMMARY.md) | 第二阶段（内嵌 Outbox 事件桥、风险分级二审、`v4` Schema、多信号路由）计划与总结 |
| [docs/PHASE3_PLAN.md](./docs/PHASE3_PLAN.md) / [MAIN_PHASE3_IMPLEMENTATION_PLAN.md](./docs/MAIN_PHASE3_IMPLEMENTATION_PLAN.md) | 第三阶段主实施计划（P3-1 ～ P3-5：降噪、多 Scope 联动、有界退回整改、运维队列与验收清单） |
| [docs/UI_IMPLEMENTATION_HANDOFF.md](./docs/UI_IMPLEMENTATION_HANDOFF.md) | 第三阶段 UI 视觉设计意图与双栏交互原型交接说明（附 [dispatch-preview.html](./docs/dispatch-preview.html)） |
