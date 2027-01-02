# 多后端架构

[文档索引](README.md) · [架构与限制](architecture.md) · [Claude 后端用户说明](claude-backend.md) · [Codex 后端用户说明](codex-backend.md)

dsh-TUI 的会话可以跑在 DeepSeek Harness（默认，下称 DSH）、实验性的
Claude Agent 后端（经 Agent SDK 驱动本机 `claude` CLI）、Codex 原生后端
（驱动用户安装的 `codex app-server`）以及通用 ACP 后端上。它们共用同一套 Channel、投影器与界面；
后端差异只体现在翻译器和会话能力上。本文说明分层、身份映射、后端实现与回归边界。
Codex 的具体实施/实测状态以[施工日志](codex-backend-progress.md)为准。

## 宿主清单与指令文件

窄入口 `src/agent-backends.ts` 导出 `inventory(session)`、`instructionFile(session, path)`
和 `instructionFileSave(session, path, text)`。清单字段为 `mcpServers`、`skills`、
`subagents`、`instructionFiles`；没有会话能力时报 `unsupported`。读写每次重新取该会话的清单，
只接受其中逐字相等的指令路径；保存可以创建已列出但尚不存在的文件。
Claude 清单保留当前 query 的 init 技能/子代理名单与顺序，由同一 query 的 `supportedCommands()` /
`supportedAgents()` 按完全相同名称补入描述；没有匹配描述时为空字符串。
重连不沿用旧 query 的名称或描述；子代理描述遵循 SDK 的初始化快照，不保证插件热重载后即时更新。
技能 scope 保持 null，MCP 状态与工具数实时读取，未知工具数省略。普通 slash 命令不当作技能。
指令路径为项目 `CLAUDE.md`、存在时的 `.claude/CLAUDE.md`、当前 Claude 配置目录的 `CLAUDE.md`
（默认 `~/.claude/CLAUDE.md`）；存在性读真实文件系统。修改文件不保证已运行的 agent 立即重新加载。

## 分层

```text
src/screens · src/components · src/ink          界面：只读 ChannelUi，不碰任何后端
        │ ChannelUi（src/adapter/ports/channel-ui.ts）
src/runtime/channel.ts                         Channel 组装与生命周期
  ├ src/dsh-adapter/channel/core/   后端中立核心：每个会话都走它
  ├ src/channel/         共享投影器（AgentEvent → ChannelState）与中立 store
  └ src/dsh-adapter/channel/entry.ts   注入宿主；仅 native.dsh 会话挂载 DSH 扩展
        │ AgentSession · AgentEvent · SessionCapabilities
src/agent/                                      Agent Domain：纯类型 + 小工具函数，无 I/O
        │
  ┌─────┴─────────────────────┬─────────────────────────────┐
src/dsh-adapter/backend/      src/backends/claude/            src/backends/codex/
DSH 翻译器与会话               Claude 翻译器、会话、目录、凭据   Codex hub、协议、翻译器、能力
  │                             │                              │
@deepseek-ai/*（Cordis 服务）  @anthropic-ai/claude-agent-sdk    codex app-server（stdio JSON-RPC）
```

依赖方向：界面 → ports；channel → agent + ports + 宿主服务；后端 → agent + 各自厂商
SDK/原生进程；agent 读取 ports 类型并使用中立 helper。目录与 import 规则由 `verify:boundary` 强制，规则表见
[ADAPTER.md](../ADAPTER.md)。

一个进程只跑一个后端，在启动时决定（`dsh-tui --backend`、配置行 `backend`、
`/kernel` 记住的选择）。`/kernel` 切换后端的方式是记住选择并重启进程。

## Agent Domain（`src/agent/`）

- `events.ts`：`AgentEvent` 联合类型，live 流与历史回放共用同一套词汇。覆盖会话
  （ready/title/color/reset/status）、回合与步、用户消息、待发队列、助手流
  （attempt/delta/message）、工具（call/result/progress，以及运行中的实时输出 output：
  投影器在运行中的卡片上保留有界尾部，结果到达即清除）、审批与提问、子代理与后台
  任务、压缩、上下文、只记账的 `usage`、模型/effort/模式变化、命令列表、目标与 DSH 专有事实（preset、
  system prompt、request header）、提示与限流，以及给插件渲染器的 `custom`。后端
  不支持的东西就不发事件，不发假事件。
- `session.ts`：`AgentSession` 句柄：`history()`（回放种子）、`subscribe()`、
  `submit(input, placement)`、`cancel(cause)`、`dispose()`。`placement` 有四种：
  `turn`（空闲时开回合）、`steer`（并入运行中的回合）、`followup`（回合结束后再跑）、
  `now`（打断并立即投递）。取消回执带 `outcome`：只有 `confirmed` 的 `stillQueued`
  才代表后端的真实队列；`unknown`/`failed` 给的是请求时的快照，Channel 不能据此认定
  队列已空。
- `capabilities.ts`：`SessionCapabilities`，每项都是可选的类型化对象（permissions、
  questions、models、effort、modes、compact、rewind、fork、subagents、tasks、
  transcript、mcp、sideQuery、rename、color、images、commands、context、account、
  auth、channels、goals、init…）。缺席即不支持：Channel 对应的动作明确报 "当前后端不支持"，
  不做静默 no-op。
- `native.dsh`：只供 DSH specialist 使用的逃生舱，暴露 DSH 的 `agent`/`ctx`；
  只能在 `src/dsh-adapter/` 内读（`verify:boundary` 检查）。
- `backend.ts`、`refs.ts`、`presentation.ts`：后端注册契约、跨后端的会话标识
  `{backendId, sessionId}`、工具卡形态的中立描述（界面按 `presentation` 选卡片，
  不按工具名）。

身份字段在 DSH、Claude、Codex 上的含义如下；ACP 的推断边界见 [ACP](#acp)。

| 字段 | DSH | Claude | Codex |
| --- | --- | --- | --- |
| `seq` | 会话日志的 seq（持久） | 翻译器单调计数；回放与 live 连续 | 翻译器单调计数；分页回放与续接沿用同一编号，非官方持久 seq |
| `anchor` | `String(seq)` | 消息 `uuid`（fork、rewind、文件检查点） | 用户消息 item id；映射到 turn id 用于 fork/对话回退 |
| `turn` / `step` | 原生 | 每次开回合 +1 / 每个 `message_start` +1 | 官方 turn id 映射为本地回合序号 / 回合内助手 attempt 序号 |
| `attemptId` | 流帧的 `attemptId` | `message.id` | `<turnId>#<step>`，思考与回答共享 attempt |
| `callId` | `tool/call.callId` | `tool_use.id` | 工具 item id |
| `parentCallId` | 无（子代理另有事件） | `parent_tool_use_id` | 启动子 thread 的 subAgentActivity/collab item id |
| `agentId` | 子 Agent 的会话 id | `task_id` | 子 thread id（与任务 processId 不同） |

## Channel：核心加 DSH 扩展

`createChannel` 在一个 owner 事务里做三件事：`createCoreChannel` 建核心 →
会话带 `native.dsh` 时 `attachDshExtensions` → `start`。任何一步抛错都整体回滚
（`verify-channel-rollback`）。

- 核心（`src/dsh-adapter/channel/core/`）对所有会话一样：绑定、输入管线（FIFO、
  `@` 提及、图片、IDE 选区、`tui/input` 决策）、共享投影器与唯一的 transcript 写入
  路径、宿主接缝、git 分支、`/clear`、`!cmd`、`/new`、`/export`、`/doctor`，以及
  按会话能力委托的动作。非 DSH 会话的 `/resume`、`/fork`、双击 Esc 回退由
  `core/sessions.ts` 基于后端的离线会话目录与 `fork`/`rewind` 能力提供。
- 动作按层解析（`core/actions.ts`）：明确不可用 → 会话能力（每次调用时在当前绑定的
  会话上重新解析）→ 核心动作 → 扩展动作。
- DSH 扩展（`channel/extensions.ts`）只做接线，DSH specialist 内部不变：同步种子
  回放、子代理与任务投影、resume/agent view/rewind/fork、模型/preset/模式、recap、
  DSH 报告。

新增后端不需要写 channel 代码。

## 数据来源

| 事实 | 来源 | TUI 自己存什么 |
| --- | --- | --- |
| DSH 会话 | DSH 会话事件日志 | `~/.dsh-tui` 下既有的偏好与元数据 |
| Claude 会话 | CLI 写的 `~/.claude/projects/<cwd>/<id>.jsonl`，经 SDK 的读写 API 访问 | `~/.dsh-tui/backends/claude/`：`prefs.json`（`/model`、`/effort`、`/permission` 选择、上次会话、最近使用、`/color`）、置顶、`channels.json`；不写转录，不写 Claude 的设置文件 |
| Codex 会话 | 官方 `$CODEX_HOME` 的 thread/rollout 存储，经 app-server 的 thread/turn API 访问 | `~/.dsh-tui/backends/codex/` 下偏好、渠道元数据；不写官方 config，不另存转录；渠道 key 由 DSH 凭据库管理 |
| ACP 会话 | agent 自己的存储，经声明支持的 `session/list`、`session/load`、`session/resume` 访问 | `host.dataDir` 下的上次会话与有界最近使用记录；不另存转录、不猜 agent 的磁盘布局 |
| 回放 | DSH：全量日志；Claude：`getSessionMessages` 与原生 JSONL；Codex：`itemsView: full` 的分页回合 | 无 |
| 权限状态 | 后端（DSH：permission presets；Claude：CLI 的会话与设置规则） | 无 |
| 用量/费用 | 后端上报优先（Claude 的 `total_cost_usd`），DSH 为本地估算 | 无 |
| 后端选择 | `--backend` / 配置行 / `/kernel` 记忆 | `~/.dsh-tui/kernel.json` |

DSH、Claude、Codex 的用户消息不在提交时乐观插入，等后端确认（DSH：日志事件；Claude：
`command_lifecycle` 的 `started`；Codex：`userMessage` item）后才落行。

### 会话目录的离线预览

窄入口 `src/agent-backends.ts` 导出的 `SessionCatalog` 提供可选的同名方法
`preview(sessionId, { cwd?, limit? })`，返回 `Promise<SessionPreview | undefined>`。
`SessionPreview` 为 `{ events: readonly AgentEvent[], hasEarlier: boolean }`，事件使用
`session.history()` 的词汇与身份字段。Claude 只读原生 JSONL，Codex 只读本地 rollout；
预览不加载 SDK、不启动 CLI 或 app-server。ACP 不提供此方法，不从目录标题拼造历史。

`limit` 是正整数事件目标，默认 200；窗口会向前扩展到已有回合起点，并补回跨窗口工具
结果的调用。因此返回数可以超过目标。事件 id、anchor、callId 和已有编号不重写；
`hasEarlier` 表示确有更早的主线内容被省略，单独舍去元数据不算更早对话。
为保证身份与正式回放相同，先恢复可靠的完整源段再取窗口，读取代价不保证为 `O(limit)`。

无法唯一定位、主链不完整或格式不受支持时返回 `undefined`；确认空历史才返回
`{ events: [], hasEarlier: false }`。Claude 超过 64 MiB 也返回 `undefined`；
Codex 的 JSONL 或 zstd 解压后正文上限同为 64 MiB，定位用首条元数据上限为 1 MiB。
Codex 会读取候选文件的首条元数据以核对真实会话 id，不能仅依文件名选源；
因此还有随候选数量增长的定位成本。它按当前渠道的明确 `CODEX_HOME` 选择存储根，
相对或无法确定的根不猜测回退。
Codex 不预览尚无终止依据的隐式 EOF 尾段。完整归并迟到结果和回滚后，非末位回合
若仍在运行，或已结束回合仍有未结算工具，也返回 `undefined`；真正运行中的尾部保留未结算状态，回合终止
记录不能替代工具结果。
已选定文件的其它读取错误通过 rejected Promise 返回，不冒作成功空历史。
既有 TUI 文本预览从事件窗口中提取最多六条末尾用户/助手文字，图片提问保留占位；
未知快照在该旧文字接口中仍显示为空，不会自动打开会话。

预览只含主线程：子 agent 的事件不在其中，只有正式恢复的历史才带出它们。
宿主可在没有本地缓存时展示预览，并标为“上次的记录”。它不进入计费、回合状态或
实时事件去重链。真正的恢复结果一到（用户发消息而恢复会话后），使用方以正式历史按
id/anchor **整体替换**预览，不逐条合并，也不把两份内容追加到一起。文件仍可能在预览后被写入或回退；正式恢复是当前权威。
Codex 冷目录仍使用原生 app-server，离线预览不代表离线目录已实现。

## Claude 后端（`src/backends/claude/`）

### 依赖与版本

- 传输：Agent SDK 的 streaming-input `query()`，一个会话一个长寿命 query。会话目录
  （list/fork/rename/delete/读消息）用 SDK 根入口的会话 API。
- `@anthropic-ai/claude-agent-sdk` 是可选 peer 依赖（平台二进制很大，不让每个 DSH
  用户都装），代码里动态 `import()`。装进 profile 也只取当前平台的原生包：更新与安装
  都维护 `ignoredOptionalDependencies`，异平台的 `@anthropic-ai/claude-agent-sdk-*`
  在解析阶段就被跳过。版本精确钉在 `contract.ts` 的
  `VALIDATED_SDK_VERSION`，CLI 的验证版本见 `VALIDATED_CLI_VERSIONS`；`package.json`、
  lockfile 与 `contract.ts` 是否一致由 `verify:claude-contract` 检查（在 `build` 里）。
  行为差异优先按 `system/init.capabilities` 判断，版本号只用来解释。
- 可执行文件（`process.ts`）：`CLAUDE_CODE_EXECUTABLE`（设置后原样采用）→ `PATH` 上能启动的
  `claude`（npm 包装器会跟到它实际执行的入口）→ 用户主目录下的 `.local/bin`
  （Windows `%USERPROFILE%\.local\bin\claude.exe`、POSIX `~/.local/bin/claude`）→ SDK
  自带二进制；每个候选都要能启动并报出版本才被采用，`PATH` 命中优先于该回退目录。
  子进程环境由 `process.env` 构造，并清掉父级 Claude Code 终端导出
  的会话变量（dsh-tui 可能就跑在那样的终端里）。子进程 stderr 只进调试日志和去重后的
  提示，不继承到终端。

### 启动选项

`options.ts` 的 `OPTION_POLICY` 对 SDK 的每个选项都写明处理方式（`satisfies
Record<keyof Options, …>`，SDK 增删选项时 `tsc` 会报错）。要点：

- 系统提示与工具用 `claude_code` preset，`settingSources` 为 user/project/local：
  项目的 `CLAUDE.md`、设置、hooks、MCP、插件都按 CLI 自己的方式加载。
- 起始权限模式总是显式传入（省略时 CLI 的默认值不稳定）。
- 打开流式分片、子代理正文转发、逐任务停止（中断回合不杀后台任务）、文件检查点
  （回退文件需要）。
- 审批回调 `canUseTool`、MCP 表单 `onElicitation`、模型拒答时的回退对话框
  `onUserDialog` 都由 TUI 接管。

### 回合与输入

- 回合以 `result` 结束。判定先看 `terminal_reason`（`aborted_*` 即中断），再看
  `subtype`：`priority:'now'` 打断的回合是 `subtype:'success'` 加
  `terminal_reason:'aborted_*'`。取消后 30 秒仍没有 `result` 时强制收尾并提示。
- 放置映射：`steer` → `priority:'next'`（下一个工具轮次后并入当前回合；没有后续工具
  轮次时等同 followup），`followup` → 运行中用 `priority:'later'`、空闲时普通发送，
  `now` → `priority:'now'`。
- 待发队列以 `command_lifecycle` 为准；中断回执 `still_queued` 用来校正暂存的队列。
- thinking 可能只有 token 计数没有正文，界面支持"只有计数"的思考行。

### 审批、提问与对话框

- `canUseTool` → `permission.request` → 共享的 `PermissionStore`（FIFO，一次一个）→
  审批面板。选项由后端生成：允许一次、始终允许（只在 CLI 给出建议时出现，标签写明
  CLI 会记住什么；持久化完全交给 CLI）、拒绝（可附理由）。
- `AskUserQuestion` 走问卷面板；`ExitPlanMode` 走计划评审面板。
- SDK 的 abort signal、会话 dispose 与切换都会撤回挂起的请求，不会让面板卡住。
- MCP elicitation：表单每个字段一题并按字段约束校验；URL 模式给出链接提示。表单与 URL
  问题的规则在后端中立的 `src/backends/shared/elicitation.ts`，后端只负责挂起与应答（文案由各后端自带）。
- 拒答回退：只声明 `refusal_fallback_prompt` 一种对话框（重试回退模型或取消）。

### 子代理与后台任务

- 子代理消息带 `parent_tool_use_id`，翻译后进子代理卡片与面板，不进主转录。`Agent`
  调用先建卡，`task_started` 到达后补全。
- 后台 Bash 成为任务卡；输出只读取 CLI 报告的那个文件的末尾（最后 64 KiB，屏上时
  每秒至多一次，路径做了校验）。
- `background_tasks_changed` 是全量快照：从快照里消失却没有结束事件的任务或子代理
  标为"状态未知"。

### 会话生命周期

- 目录（`catalog.ts`）：`listSessions` 带 `includeProgrammatic: true`。SDK 创建的会话
  在 CLI 自己的 `/resume` 选择器里是隐藏的，所以 dsh-tui 建的会话要用
  `claude --resume <id>` 打开。
  后端通过 `SessionCatalog.snapshotKey()` 声明存储作用域，共享 channel 在完整读取
  后记录首屏快照，每次打开仍刷新官方目录。`list()` 的可选回调可提前展示分页，
  部分或失败的读取不写完整快照；DSH 使用同一快照实现，保留 JSONL provider 的作用域键。
- 恢复：先读历史（`getSessionMessages` 加子代理转录）并在订阅前同步画出，再接 live；
  续接后的翻译器沿用回放的编号。上下文窗口无法从转录恢复，等首个 `result` 补上。
- 加载更早消息（`older-history.ts`、`transcript-file.ts`）：从原生 JSONL 沿压缩边界
  逐段回溯，只读；文件超过 64 MiB 拒读。
- `/fork` 写一份可恢复的副本，不切换。双击 Esc 回退：文件用 `rewindFiles`（先 dry-run
  预览），对话用 `forkSession(upToMessageId)` 后切到副本。
- `/clear` 只清视图。CLI 自己重置对话（退出计划模式时清空上下文）会换新的会话 id，
  核心清空行、子代理与任务并提示。
- 挂载账本以 `claude:<id>` 登记，两个 dsh-tui 不会同时驱动同一会话；同时用普通
  `claude --resume` 打开同一会话无法察觉。

### 凭据

顺序见 `auth.ts` 头部注释：dsh-auth 的 `anthropic` 订阅登录（以
OAuth token 注入子进程，并移除 `ANTHROPIC_API_KEY`/`ANTHROPIC_AUTH_TOKEN`）→ 用户环境里的
API key 或云厂商路由 → 本机 `claude login`。订阅令牌只在第一方路由上注入：任何来源
（进程环境、CLI 的全局配置文件、设置 `env`）把请求指向别的主机、走 Unix 套接字、
云厂商或网关、`apiKeyHelper`，或设置读不出来，都不读令牌、环境原样透传。注入时还经
SDK `settings` 选项把路由钉回 `https://api.anthropic.com`。CLI 拒绝令牌时刷新一次并以
同一会话重连。`/channel` 激活的渠道连接优先于订阅登录。

在第三方客户端里使用 claude.ai 订阅登录受 Anthropic 的条款约束，见 Agent SDK 文档
的说明。

### 已知限制

- 一个进程一个后端；切换后端要重启（`/kernel`）。
- 没有会话树（`/tree`）：SDK fork 不记录血缘。
- 侧栏的 workspace 与 trajectory 面板还没按后端过滤：Claude 会话下前者提示不支持，
  后者为空。
- 未实现：`/add-dir`、拒答对话框的"修改提问"选项、拒答后撤回已流出的行、
  elicitation 的 URL 自动打开浏览器、SDK 预热（`prewarm()`）。
- 托管（policy）设置在会话运行中改了路由时，要到下一次启动 CLI 才重新判定。
- 绕过 dsh-auth 文件锁写凭据的进程仍可能与令牌刷新交错。

### 文案与公开面（B-3 起）

用户可见的每一条字符串都在 `text.ts`（`claude-*` 与它自带的 `elicit-*`，双语，
`claudeText()` 按 `host.locale()` 实时取语言）：后端不再 import 宿主字典，也就不再有
"这个键还属于 claude 家族"的假从属关系。它只从 `src/agent/`、`src/backends/shared/`、
自己的目录、node 内建与 manifest 声明的厂商包取值——`verify-adapter-boundary.ts` 把这条
钉成"后端是孤岛"，`claude` 侧已清零。**与宿主界面共用的那几条平台文案不再各抄一份**：
它们住在 `src/backends/shared/platform-text.ts`（单一数据源），宿主字典与两个后端都从它取
（`shared/` 自身也被边界门禁钉成叶子：不许读宿主字典、投影层或宿主工具）；
`verify-i18n` 的跨字典段盯着"有没有人又写回一份副本"。自己的 prefs / channels / 模型名缓存
落在 `host.dataDir`（`~/.dsh-tui/backends/claude`），跑着的 TUI 版本由 `host.appVersion`
提供，`launch.sessionPrefs(host)` 也从同一个 host 取目录。

## Codex 后端（`src/backends/codex/`）

- **传输与契约**：调用用户安装的 `codex app-server`，stdio JSON-RPC；不依赖 Codex SDK
  npm 包。协议类型从 codex-cli 0.160.1 生成并入库，最低 0.144.0；`contract.ts` 与
  `verify:codex-contract` 守住摘要/方法名/版本策略，生成类型不扩大运行时信任边界。
- **进程与环境**：`rpc/hub.ts` 按运行设置/路由指纹复用子进程和连接，多 thread 路由；
  退出漏斗关闭全部 hub——manifest 用 `unloadExport: 'closeAllCodexHubs'` 把这个**模块级/
  进程级**资源池登记给注册表（宿主只对**真的加载过的条目**记账并调用，会话级资源归
  `session.dispose()`）。保留用户 `CODEX_HOME`、证书与原生 provider 环境，只清除父级
  Codex 会话专用变量；Windows 解析真 `codex.exe`。不写官方 `config.toml`。
- **凭据与渠道**：激活连接 > 第一方路由允许的 dsh-auth `openai-codex` 外部托管令牌 >
  Codex 自己的登录/API key。配置不可读时禁止托管注入；令牌不进 argv/事件/日志，失败
  不调用 `account/logout`；核心 `/logout` 仅委托宿主 OAuth 服务清对应存储，已载入的
  托管令牌需正常重启后停止使用，不重连或注销原生登录。渠道是 Responses API，
  URL 保存/启动都校验；非敏感 provider 走 `-c`，主机名在本机进程列表可见。
- **显示与控制**：live/回放共用 item 翻译，`tool.output` 有界输出；`usage` 只记账，
  `context.usage` 按官方 12k 基线给占用，`/context` 保留原始读数。模型、effort、Plan
  与权限经类型化能力接线；Shift+Tab 只开关 Plan，Full Access 不在循环中。
- **生命周期**：thread/turn API 是真源；恢复请求要 full items，历史分页用同一映射。
  fork/对话回退保留原 thread；文件回退不支持，删除语义是归档。图片与子代理详情
  通过能力 facade 接入，不把子 thread 正文混进父转录。
- **进阶与边界**：子代理正文进独立 lane，消息经父模型 `send_input` 转达（回执不是
  已读）；后台终端通过约 2 秒 inventory 轮询和本会话 64 KiB 输出尾部呈现，消失但
  无退出码时注明 exit unknown。goals 预算来自服务端；sideQuery 用只读临时 fork；
  hooks 生命周期通知与 hookPrompt 注入消息复用既有视图。缺实验方法时按实际能力
  降级，不因协议有名字假称可用。用户操作见[Codex 用户说明](codex-backend.md)。
- **文案与公开面（B-5 起）**：用户可见的每一条字符串都在 `text.ts`（`codex-*` 169 条、
  自带的 `elicit-*` 42 条、从共用数据源取的 7 条平台文案，双语，`codexText()` 按 `host.locale`
  实时取语言），宿主字典里的这两段随之删除。那 7 条平台文案不再是本后端自己的副本，而是
  `src/backends/shared/platform-text.ts` 的单一数据源（宿主字典同源）。prefs / channels 的
  目录改由 `host.dataDir` 提供，没有 host 就降级为内存（不落盘、也不猜路径）；`clientVersion`
  取 `host.appVersion`。`session/commands.ts` 的保留名从**自己的能力面**派生（自有四条 +
  manifest 声明的 `goals`/`channels`/`permissions` 三个名字）：宿主命令表不是公开面，
  与本地命令重名的 skill 交给宿主合并时丢弃（"local names win"），claude 与 codex 在这一步
  同构。manifest 也不再声明 `nativeKey`（没有生产者的预留通道，声明它等于让 manifest
  说谎），两个内置后端自此同形。`verify-adapter-boundary.ts` 的 `backendEntries` 存量清单
  清零：孤岛规则对**每个**后端无条件生效。细节见
  [codex 设计文档](codex-backend-design.md) §5.20。
- **验证范围**：真实 0.160.1 app-server 的九项无凭据离线检查通过，没有模型回合/
  费用；真实订阅登录、带凭据模型调用、真实 TTY 本轮未运行。假进程/fixture 与
  无头界面回归不能替代它们。门禁与偏离见[施工日志](codex-backend-progress.md)。

## ACP

[English ACP chapter](agent-backend-design.en.md)

`src/backends/acp/` 实现 ACP v1 的 stdio JSON-RPC 客户端，使用手写协议子集，不增加
ACP SDK 依赖。Claude / Codex 继续走各自原生适配；ACP 给 Antigravity 和其他提供
ACP 入口的 agent 使用。一条路径失败或结果不明时，不切换协议、不自动重发 prompt。

### 入口、身份与静态注册

| TUI 后端 id | 启动命令 | 安装与登录归属 |
| --- | --- | --- |
| `acp-agy` | `agy acp` | 已安装的 Antigravity CLI；登录由该 CLI 管理 |
| `acp-opencode` | `opencode acp` | 已安装的 OpenCode |
| `acp-gemini` | `gemini --experimental-acp` | 已安装的 Gemini CLI |
| `acp-qwen` | `qwen --experimental-acp` | 已安装的 Qwen Code |
| `acp-pi` | `pi-acp` | Pi 加社区 `pi-acp` 适配器；先在 `pi` 中登录 |

例如 `dsh-tui --backend acp-agy`。`/kernel` 检测已装的命令，缺失时给安装提示；
没有对应的宿主安装配方，不提供一键安装按钮。命令在 PATH 上不证明已经登录，
也不证明它支持所有可选方法；功能取决于 `initialize` 和会话返回的能力。

一份纯静态 manifest 声明这些实例，由生成索引按导出名延迟加载实现。TUI id 使用
`acp-<key>`，可以作为 Windows 数据目录名；无界面入口 `createAcpBackend(spec)`
默认保留 `acp:<key>`，显式传入宿主 id 才改变它。ACP 自己的 session id 原样保留。
manifest 覆盖实现可能提供的能力，打开后仍按 agent 的实际声明决定可用性。

Pi 的这条路线是社区适配，不是 Pi 自带的 ACP 模式。核对的
[Pi CLI 源码](https://github.com/earendil-works/pi/blob/3a1c523d46ffe8c2b1fa9287c6f845ca067c2eaf/packages/coding-agent/src/cli/args.ts)
只有 text/json/rpc；[pi-acp 源码](https://github.com/svkozak/pi-acp/tree/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1)
通过 Pi RPC 桥接 ACP。预设只启动 `pi-acp`，不会在故障后另开一轮 Pi RPC。

### 目录与恢复

检测只查找可执行文件并按配置读取版本，不启动 ACP 服务；已安装就提供 `catalog`。
目录对象保持同一引用，检测或成功打开会话后更新当前上下文，启动前保存的目录引用也能
使用新打开的连接。每次查询只捕获一次宿主、启动参数与能力缓存，之后的检测/打开不会
改变进行中的分页来源；较早操作的慢完成也不覆盖较新的上下文选择。
上下文尚未解析或已不可用时报告错误，不将其当作完整空目录。
有同一 `BackendHost` 对象、同路径、同版本，且启动时合并 `process.env` 与 `launch.env` 的
环境快照与本次查询展开的值一致的活会话时，目录借用最近建立且支持列表的连接，保留其认证状态；
不同宿主或环境之间不借用。
每次查询只展开一次环境 getter，临时进程也使用该快照。认证替换、关闭或退出后不再借用旧连接。
该宿主没有环境匹配的活连接时在短命进程里初始化，按可执行
路径和版本缓存能力与认证方法；真实会话取得的初始化结果也填入该缓存。未声明
`sessionCapabilities.list` 时返回空列表，之后
同版本不再为探测起进程；握手失败仍报告错误。缓存仅在这个后端实例内存中保留。
目录查询只读 `session/list`，跟随不透明的分页游标，整个查询有时限。超时只撤销本次
查询的等待项，迟到答复不再发布目录；借用的连接不会被关闭，也不发送会话取消。
查询结束只关闭它自己创建的短命进程。
目录没有正文、血缘或 token 数时就保留未知，不拿标题推造历史，不新建会话来探测。

| agent 声明 | 恢复路径 | `history()` 的来源 |
| --- | --- | --- |
| resume 与 load | 单独的短命进程 load；确认该进程关闭，再在 live 进程 resume | load 的通知，经同一翻译器形成种子 |
| 仅 resume | live 进程 resume | 只有已知会话状态；resume 本身不提供历史 |
| 仅 load | live 进程 load | load 回放形成种子，之后续接同一连接 |
| 两者均无 | 明确拒绝恢复 | 不伪造空历史后偷偷新建 |

`session/list` 只是目录，不代替转录。恢复失败不改走另一方法；短命 loader 未能确认关闭
也不继续 resume。恢复期间收到的审批取消，不把旧审批挂在一个尚不存在的交互界面上。
需要回放时，调用方先读 `history()`，随后立即订阅；回放与 live 共用翻译器和编号。
`subscribe()` 不要求先调用 `history()`，新建会话可以直接订阅。首次读取历史或订阅
都会结束种子缓冲；订阅只接收之后的实时事件，不自动重放已有种子。

ACP 会话与独立认证句柄都先把当前事件批次交给所有订阅者，再交付同步回调中产生的
后续批次。因此一个订阅者立即答题时，其他订阅者仍先看到问题、再看到结算。
每批保留发出时的订阅者快照，使同步关闭会话产生的结算不会因随后清理订阅而丢失。
分发在当前调用中同步完成，不改变事件的 wake/replay 标记，也不排队或重发输入。

### 事件翻译与工具结算

ACP 没有模型调用步骤边界。一个 prompt 打开一轮；工具调用后首次助手输出推断下一步。
`turn`、`step`、`seq`、`attemptId` 和消息 anchor 是本地翻译器身份，只有 `callId`
直接采用 ACP 的会话级 `toolCallId`。实时用户消息表示客户端已接受的输入，不声称是
agent 已持久化的事实；回放用户消息取自 `user_message_chunk`。

`tool_call_update.content` 是替换快照，不是追加片段；只有相对已发文本的前缀增长才发
追加型 `tool.output`，非前缀改写在最终结果体现。开始 live prompt 后，工具已到终态且有
非空 content（包括图片或 terminal 引用）时立即结算，prompt 答复后的自主输出也沿用该规则。
回放，或只有 rawOutput 的终态，则等待后续格式化内容；agent
转向其他输出或到 prompt/load 边界时结算。结算过的 id 留作会话级去重，负载在收口时释放，
迟到的重复通知不会产生第二条 `tool.result`。去重 id 的内存随会话调用数增长。

这保证已识别调用的结算配对，不等于证明 ACP 未表达的模型步骤或消息边界。
连续用户回放块合成一条消息；没有边界信号时不能从两段文字判断是否是两个独立输入。
live 立即结算后的迟到修订不会产生第二个结果。例如搜索 rawOutput 在终态文本之后到达时，
live 可能已显示通用卡片，replay 则仍能合并结构化信息。若要两者结果等价，agent 必须在
结算信号前提供完整内容和展示元数据。

| ACP kind | 原生工具名 / 形态 | 内容不足时 |
| --- | --- | --- |
| execute | Bash / terminal | 仅有 terminal id 时显示通用引用，不猜输出或退出码 |
| edit、delete、move | Edit / diff | 没有 diff 则保留通用结果 |
| read | Read / read 结果 | 无单一已知路径或文本时保留通用结果 |
| search | Grep / search 结果 | 没有明确文件、计数等结构时不从自由文本猜匹配项 |
| fetch | WebFetch / 通用 URL 信息 | 只使用 agent 提供的 URL |
| think、other、未知 kind | 保留 kind / 通用结果 | 不伪造原生工具类别 |

保留 rawInput，并按已知字段补 `command`、`file_path` / `path`、`pattern`、`url`。
diff 结果规范为 `{ path, oldText, newText }`，未知旧文本为 `null`，不与空文件混同。
失败 diff 仍在事件里；现有错误卡片只展示错误正文，不能据此声称富 diff 已显示。
客户端不声明 terminal RPC，terminal 引用也不等于本地执行或可交互终端。

agy 预设为初始调用明确命名为 `update_steps` 的工具使用现有待办展示。成功结算时，把
`rawInput.steps` 中的 `{ title, status }` 整体映射为待办快照；支持 `pending`、
`in_progress`、`completed`，空数组清空，缺失或损坏的列表保留原待办。
调用和结果仍按原 callId 配对；成功不重复显示普通工具行，失败仍显示错误。
待办在下一条工具调用、助手输出或回合结束时结算，实时与回放使用同一边界和调用顺序，
避免交错完成的快照互相覆盖后留下不同结果。
此规则只对 agent key 为 `agy` 的后端启用，不按标题猜测，也不改其他 agent 的同名调用。

用户回放、助手和工具内容中的内联图片映射为 `ImageRef`，`read()` 延迟解码且支持取消。
可识别文件头提供媒体类型与尺寸，尺寸未知为 0；预览布局使用有限回退尺寸，不改写元数据。
不按图片 URI 自动取网络内容，也不把资源链接当成本地文件读取。

### 能力、费用与边界

- `authMethods` 为空且未声明 logout 时不声明 auth。agent/default 方法调用 `authenticate`；多方法经问卷
  选择实际 id。terminal、旧 terminal-auth 和未知类型只提示去外部登录，不用一次空响应
  冒充已登录。`-32000` 结束本轮并提示需登录；不会自动重发原输入。agy 的显式登录
  使用下面的专属认证入口，不把其他 ACP agent 的方法 ID 当成 agy 协议。
- select 配置按明确 category 映射 model、mode、thought_level（effort）。配置数组是
  全量快照，包括空数组；一旦进入配置接口，不再恢复旧式 models/modes。回复在 RPC
  接收点同步应用，后到的通知不能被 await continuation 覆盖。无法映射的类型不声明。
  没有 ACP 默认重置语义时拒绝 effort Auto；能力移除没有通用 UI 刷新事件，已有显示可能
  保留到后续状态刷新。
- `usage_update.used/size` 是上下文占用，不能当作输入/输出 token 数。`cost` 是累计
  报告，以最新有效值替换，币种原样保留，不做累加或默认美元。缺失不等于零。
  prompt reply 的 usage 是兼容的可选扩展，ACP v1 不要求提供；仅映射明确有效的字段。
- 忙时提交拒收，不在客户端排队重放。取消通知不等于 agent 已确认停止；ACP 后端
  不保存待发队列，CancelReceipt 只确认队列为空，不是运行中执行已停止或撤销的回执。
  prompt 还在准备（读取图片）时取消，就地撤回，不会发出。
- prompt 的回复在读取 agent 下一行之前就结束该轮；之后 agent 主动发来的输出另开一轮。
  进程退出时先把会话置为 disposed，再发出最后的事件。
- `initialize` 必须回复协议版本 1，否则在建会话前就失败。宿主的 MCP 服务器以 stdio
  形式传给 `session/new`、`session/load` 与 `session/resume`。
  `capabilities.inventory()` 只列本会话启动实际传入的 MCP 名单；`status: 'pending'`
  表示连接状态未确认，`scope: null`，未知 `toolCount` 省略。不暴露启动命令、参数或环境。
  没有真实来源的 skills、subagents、instructionFiles 返回空数组；available commands
  不当作 skills。结果不随宿主之后的配置变更而变化。
- 只展示本连接所开会话的审批请求；预览列出 agent 提供的位置、文字与每个 diff 的两侧内容。
- 保持 `fs.readTextFile`、`fs.writeTextFile` 与 `terminal` 为 false。当前没有编辑器
  未保存 buffer/save 服务，磁盘包装不提供这些语义；false 也不是 agent 自身文件访问的沙箱。

### Antigravity 登录与主机入口

`src/agent-backends.ts` 导出 `openAgyAuthentication(spec, host, signal?)`，只接受
`spec.key === 'agy'`。它在 `initialize` 后返回认证句柄，不创建聊天会话。主机先订阅
`subscribe(events => …)`，再调用 `login(methodId)`；用
`capabilities.questions.respond/cancel` 回答或取消问卷，关闭页面时 `dispose()`。
可选 signal 取消初始化阶段；返回句柄后的取消由问卷或 dispose 负责。这样首次
`session/new` 要求认证时，登录不会等待一个尚未返回的聊天会话，也不需要假 session id。

`methods` 每项为 `{ id, name, label, description, requiresKey, providesLink }`，label 保留 agent
声明的 name，供主机登录页显示；name 字段继续兼容已有调用方。列表来自 agent 实际
声明；只有 `gemini-api-key` 标记 `requiresKey: true`。`providesLink` 当前均为 false：
它表示本客户端能否交付链接，不是断言 agent 不会在主机打开浏览器。
`login()` 返回 true 只说明本次认证请求完成，false 表示取消，失败抛错；不证明账户身份、
模型权限或后续推理可用。`capabilities.auth.login()` 也可供复用现有方法选择问卷。

Gemini Key 由主机管理。`login('gemini-api-key')` 直接读取本次启动环境的
`GEMINI_API_KEY`：`spec.env` 优先，否则继承父进程环境；显式空值不会回退。
本入口不再收集 Key 问卷，也不访问 `host.tokenStore` 或另存一份 Key。缺少变量时
提示在主机选择 API Key，且不发送认证。Key 在等待问题发出前固定到本次候选进程，
随后执行真实 `authenticate({ methodId: 'gemini-api-key' })`；不向 argv、事件或普通
配置写 Key，不猜 `_meta` 字段。

普通 `agy-auth.json` 仍只保存所选 methodId；有 `host.dataDir` 时持久化，没有时仅在
同一 host 对象内记忆。新开会话以主机当前提供的非空 Key 为准，优先于此前的 Google
或退出偏好，并在创建或恢复会话前认证；没有 Key 时沿用方法偏好。不会自动重复启动
Google 浏览器登录。显式选择非 Key 方法仅在这次认证候选进程中屏蔽 Key，不改主机
环境或凭据库；主机下次选择 Key 后仍可直接新开会话。

已打开 agy 会话的 `/login` 复用这条环境与认证路线。候选进程先初始化、认证，再按声明
恢复同一个真实 session id；恢复回复处才接替旧连接。加载回放不再次加入现有历史，
回复后的实时通知继续进入原翻译器。接替时先取消旧连接的待处理审批、收口其缓冲用户
内容和未结束回合，再发出结算事件；新连接紧接着提出的审批仍归新连接。失败时保留
旧连接及其有效审批，取消只关闭候选进程；没有自动
新建会话、重发 prompt 或切到别的协议。环境中存在 Key 不等于候选认证或恢复成功。

Google 的 `oauth-personal` 只发送已声明的方法，由 agent 拥有浏览器流程；当前官方
资料没有给出 agy 1.5.30 的 ACP 登录 URL 传递合同。本客户端显示可取消的等待说明，
不伪造链接、不从 stderr 抓 URL、不回退 CLI 登录。远程手机的 Google 链接接力仍未
实现。`agent-platform` 按声明列出和调用，不增加 ADC 或项目配置界面。

等待问题已预留 `link` 的交付路径：认证流程提供链接时，以新问题 ID 替换原等待
问题，保留同一次登录的取消与完成关系。旧问题的迟到回答不能取消替换后的问题，
登录结束后也不会因迟到链接重新提问。链接来源要等实际 agent 帧确定后再接线；
这不表示已能取得 Google URL，`providesLink` 仍为 false。

仅声明 `agentCapabilities.auth.logout: {}` 时提供后端 `auth.logout()`，发送
`logout`、参数 `{}`。宿主优先调用显式的后端 logout；其他后端保留原有宿主 OAuth
路线。成功后记住退出偏好；不读取或擦除主机凭据，也不改父进程环境。主机若仍为
新会话提供 Key，该会话会按 Key 认证；要停用 Key，由主机取消选择或移除其环境注入。
agent 是否使现有会话立即失效仍未知。检测、取消和 dispose 不会隐式退出。

主机的独立登录页可直接使用上述入口。TUI 首次启动的 placeholder 尚未接此入口，
若未登录导致 `session/new` 失败，不能宣称此时聊天页 `/login` 已可打开；已有会话内
的 `/login` 已接入。真实 Windows agy 登录/退出、浏览器回调、凭据缓存跨进程行为均需
实机验证，假 agent 通过不等于真实服务认证通过。

合同来源：[Google ACP Authentication](https://antigravity.google/docs/ide/extensions/acp/#authentication)、
[ACP v1 Authentication / Logging out](https://agentclientprotocol.com/protocol/v1/authentication)。

规范依据：[ACP schema](https://github.com/agentclientprotocol/agent-client-protocol/blob/6cfd016aa671d049c7ae35a0354f09b68168050c/schema/v1/schema.json)、
[工具调用](https://agentclientprotocol.com/protocol/v1/tool-calls)、
[会话配置](https://agentclientprotocol.com/protocol/v1/session-config-options)。
`scripts/verify-acp-backend.ts` 用假进程测 RPC、回放、能力与翻译行为；边界与注册表分别用
`verify:boundary`、`verify:backend-registry`。Windows `.cmd`、真实 agent 登录/模型调用与
inline/fullscreen 图像和卡片仍需对应环境验证，假进程通过不能替代它们。

## DSH 后端

`src/dsh-adapter/backend/translate.ts` 把 DSH 会话事件与流帧翻成 `AgentEvent`，
`backend/session.ts` 把 `Agent` 包成 `AgentSession`。拆分是纯重构：
`verify:projection-golden` 用录制的 DSH 日志（`scripts/fixtures/dsh/`）对比拆分前后的
投影结果，`verify-dsh-translate` 覆盖每类事件。唯一登记的有意差异：运行中已被窗口
上限折叠的工具卡收到结果时，只更新状态和预览，不再挂回完整结果。

## 接入新后端

`Backend` 是 `tui.dsh/v1alpha1` 的第三个贡献族（继设置区块、全屏场景之后），当前状态是
**`alpha`、不承诺**：类型面、definition、contract profile、conformance、**准入链路**
（清单 → registry → descriptor，W-2）与**装配链路**（装 → 重启 → 进 kernel picker，D-1）
都已接线。接入一个后端 = 按公开面写一份声明 + 实现 `AgentBackend` 与 `AgentSession`；
**协议不依赖任何单个后端的特殊性**：
claude（SDK peer + 安装向导）与 codex（系统 CLI + 进程池）必须都能用同一份声明面表达，
两者的差异只落在 `install?`、`unloadExport?` 这类字段上——conformance 的两个正例
（`valid-backend-contribution.json` 与 `valid-backend-contribution-cli.json`）与常驻假后端
夹具钉的就是这条。仓内的 `manifest.ts` 是这份声明的
**超集**，私有项不投影出去。完整口径见
[tui-profile 说明 0009](../tui-profile/notes/0009-backend-contribution.md)，其中
「Public surface（α）」一节是**承诺 / 不承诺清单**（导出面只增不删、破坏性变更怎么被发现），
「Assembled (D-1)」一节是第三方 bundle 被装配进 picker 的逐条规则。

1. 写 `src/backends/<id>/manifest.ts`——它投影出的**公开声明**（`tui.dsh/v1alpha1#Backend`）
   字段是 `id`、`label`（**只收字面量**，宿主 i18n 键进不来）、`shortLabel`、`product?`、`capabilities`、`grants`、`install?`、
   `unloadExport?`、`confirmation?`。形状由 `validateBackendSpec()`
   （`tui-profile/protocols/tui-contributions.js`，经 `src/adapter/spec/tui-contributions.ts`
   再导出）判定，"这个宿主能不能兑现"由 `backendAdmission()` 判定：未知的能力名或权限名
   **降级不拒绝**（记为待决项），已知权限名而没有授权则注册但不进 picker，声明宿主保留的
   `id`（`dsh`/`claude`/`codex`）在准入处被拒。仓内 manifest 是公开声明的超集：
   `inTree`、`alwaysAvailable`、`nativeKey`、`vendorPackages`、`backendExport` 与
   `label.kind === 'key'` 是私有项，`backendContributionOf()` 是唯一投影方向，门禁断言
   投影不泄漏私有键且结果过 validator。
2. **后端是孤岛**：只从自己目录、`src/agent/`（你实现的领域，含它为公开面再导出的视图类型）与
   `src/backends/shared/`（中立接缝：原子写、JSONL、图片探测、elicit 表单机、`LocalizedText`）
   取值，外加 node 内建与自己在 manifest 里声明的厂商包。宿主内部一律不可读——宿主字典
   （`src/i18n.ts`）、`src/utils/`、`src/channel/`、`src/dsh-adapter/`——`import type` 也算；
   `verify-adapter-boundary.ts` 钉住这条（存量违例在 allowlist 的 `backendEntries`）。
   厂商包只在这里 import。构建期索引（`scripts/gen-backend-index.mjs`，挂在 `compile` 上）
   会把它纳入注册表，门禁的厂商包与 `native.<id>` 规则也由它派生：**不要手改**
   `kernelPrefs.ts` 与 `backends.ts`（目录与身份回归都按 ID 取项，新增目录不必同步它们）；
   声明了非空 `vendorPackages` 或 `nativeKey` 时，`verify-adapter-boundary.ts` 的
   `EXPECTED_*` 快照要与 `ADAPTER.md` 一并更新（派生结果逐字比对，门禁报错会写明——不声明
   这两项的后端无需改动）；`install` 是**声明式配方**（`{ executor, specifier, version }`，
   宿主侧执行器表在 `src/dsh-adapter/install/`，首版只有 `pnpm-profile-add`）：注册表查表
   派生"这个条目可不可装"，选择器那行"按 Enter 安装"的提示由此而来，装的是**你声明的**
   specifier；没有包可装的后端（驱动系统 CLI 的那类）就不声明，那是一条一等公民的
   降级路径（落检测自己的 hint，不长假按钮）；把 `pnpm compile` 重新生成的
   `src/dsh-adapter/backends.generated.ts` 一起提交（它是入库的生成产物，过期会被
   `verify-backend-registry` 判红）。字段语义与六条边界（id 语法、`nativeKey` 缺省的含义、
   公开子集与私有项、`unloadExport` 只管进程级资源池、`install` 的执行器查表、恢复语义）见
   [ADAPTER.md](../ADAPTER.md) 的「后端 manifest」一节。
3. 实现 `AgentBackend`（检测、`open`、可选的离线会话目录）与 `AgentSession`。注册时交出的
   handler 对象由 `assertBackendHandler()` 断言形状（`src/adapter/spec/tui-contributions.ts`
   再导出）。
4. 写翻译器：把后端消息翻成 `AgentEvent`，live 与回放用同一套映射；不认识的消息
   忽略，不崩。
5. 按后端真实支持的东西声明 `SessionCapabilities`；没有的就不声明，界面会显示不可用。
   同一份清单也是声明里的 `capabilities` 字段：它必须覆盖运行期
   `AgentSession.capabilities` 实际返回的键集，而宿主不认识的名字降级不拒绝（见第 1 条）。
6. 工具卡经 `presentation` 描述，不在界面里按工具名分支。
7. 子代理转录页按 [dsh-child-transcript.md](dsh-child-transcript.md) 的清单实现
   `history`。
8. 宿主服务按 **feature-detect** 取，不是 grants：后端真正需要的东西（起子进程、读自己的
   prefs、联网）不在宿主权限词表里。`BackendHost` 上与存储和文案有关的三项是：
   `dataDir`（**可选**，`~/.dsh-tui/backends/<id>`，你自己的 prefs 与缓存写这里；缺席即
   这次进程不落盘，**不要**自己拼一条宿主数据目录下的路径）、`locale()`（当前界面语言，
   实时读：`/lang` 切换对下一条字符串生效）、`appVersion?`（跑着的 TUI 版本）；`tokenStore`、
   `oauthCredential`、`stderr` 同样是可选成员——缺席即自己降级，不要假设它一定在。
   `sandboxAvailable?: boolean` 是宿主已知的命令沙箱可用性，未给表示未知；只有显式
   `false` 改变后端权限策略。Codex 在 prefs 与原生配置都未指定的字段上仍使用 full-access；
   权限选择器只列 `auto`「审批（无沙箱）」与 `full-access`，Plan 仍是正交开关。
   此时显式 `auto` 使用 `untrusted` + `danger-full-access` 请求命令和文件改动审批，
   已允许规则、会话授权及原生审批 hook 仍可复用，不承诺每个步骤都弹窗或提供系统隔离。
   相同映射用于打开、切换、重连、清上下文及 rewind。原有只读偏好不静默升级；
   显式原生配置和 `default_permissions` 命名方案也不覆盖，未知 config 不猜缺省。
   普通 fork 仍由原生继承权限，side-query 保留自己的只读限制。Claude 将 `failIfUnavailable:false`
   合入原有私密 flag-settings 文件，保留凭据、permissionMode 和沙箱 enabled 配置；
   不额外传 SDK `sandbox` option（它不能与 settings 文件路径并用）。
   `launch.sessionPrefs(host)` 拿到的也是这个 host（启动器在会话打开之前就要问上次会话）。
   收口分两层：会话级资源归 `session.dispose()`，`unloadExport` 只用于模块级/进程级资源池，
   且宿主只对真的加载过的条目记账并调用。
9. **文案是后端自己的**（插件读不到宿主字典，也不该借宿主 i18n 键冒充首方文案）：把字符串
   放在自己目录里，按 `host.locale()` 选 `zh`/`en`。两条规则（`{{name}}` 占位、`count`
   复数）在 `src/backends/shared/localized-text.ts`，字典在你这边；`scripts/verify-i18n.ts`
   会把你登记的字典按宿主字典同样的规则查（双语齐全、占位符一致、单花括号打回）。
   `elicit` 表单机（`src/backends/shared/elicitation.ts`）是后端中立的，它不含任何文案：
   调用时交一份 `ElicitationText` 快照（**一个流程一份**——选项标签按面板当时显示的字符串
   匹配答案）。
10. 恢复只走自己的 `lastSession()`：启动恢复只针对所选后端，恢复目标绑定后端身份，裸
    `--resume` 只查该后端自己的 `lastSession`；后端不可用、没有上次会话、指定会话不存在
    一律明确报错并**非零退出**，不回落、不恢复别的后端的上次会话、不自动新建。
11. 回归用假 SDK/假进程驱动（参考 `scripts/lib/claude-fake-sdk.ts`），翻译器用脱敏
    fixture 测；登记进 `scripts/run-ci-group.mjs`。
12. **驱动系统 CLI 的后端**（codex 那种形态）走另一条一等公民路径：**不声明** `install`
    ——声明了等于长出一个装不出任何东西的按钮——改为在 `detect()` 里报告 `installed` /
    `version` 与"缺什么、怎么补"的 hint；进程池照旧用 `unloadExport` 登记给注册表。
    这条形态与 SDK peer 形态（claude）由 conformance 的两个正例对照钉住（见上），宿主侧
    由 `scripts/fixtures/probe-backend/` 的两种安装面夹具与
    `scripts/verify-backend-contribution.ts` 的执行体覆盖。

### 第三方后端 bundle（不在本仓的作者）

上面 1–12 条讲的是**仓内**后端（目录进 `src/backends/`、由构建期索引收进注册表）。本仓之外的
作者走的是**装链路**，形态不同、要求更少：

1. 包根一份 `dsh-plugin.json`，`contributes['x-dsh-tui']` 里放一个 `kind: 'Backend'` 条目
   （形状同上第 1 条），`name` 是这个贡献的本地名。
2. `package.json` 声明 `dsh.bundle`（哪怕没有要 patch 的行）——否则它只会作为普通依赖装进
   profile，不会成为一层，也就不会被装配。
3. 包入口导出 handler：**默认导出名就是 `backend`**（`backendExport` 是 in-tree 私有项，声明里
   命名不了别的导出），`spec.unloadExport` 从同一个模块命名空间取。每个 bundle 只声明一个
   后端；多个声明会被拒绝，handler 的 `id` 也必须与 `spec.id` 一致，不能借用其他后端的数据目录。
4. 启动时宿主扫 profile 的 `dsh.profile.bundles`，按 Loader 自己的 resolver 解析入口、从**最近的
   包根**读清单，校验 + 准入后注册；**模块只在真的选中该后端时才 import**。所以声明要过
   `validateBackendSpec()`（未知字段一律拒），保留 id（`dsh`/`claude`/`codex`）在准入处被拒。
5. 承诺是**装 → 重启 → 出现在 picker 里**；装了不重启不算。判不了的清单/入口不会静默消失——
   宿主给一行归属到该 bundle 的告警，其余 bundle 照常装配。
   清单须过规范投影（含贡献身份唯一性）；等待授权的条目只注册身份，不参与探测，也不能显式启动。

可照抄的实例：[`scripts/fixtures/third-party-backend/`](../scripts/fixtures/third-party-backend/README.md)
（按公开面写的 bundle：声明 + 实现 + 池钩子，不发布），执行体是
`scripts/verify-backend-assembly.ts`（把它装进一次性 profile 跑完整装配链）。上面 1–12 条里与
装配无关的事项——`AgentBackend`/`AgentSession` 的实现、翻译器、能力声明、文案、恢复语义——
对包外作者同样成立，只是执法者是**你自己**的仓库（孤岛规则那类宿主侧门禁只覆盖仓内后端）。

## 验证

| 范围 | 脚本 |
| --- | --- |
| 边界与领域 | `verify:boundary`、`verify:agent-domain`（共享投影器与各翻译器对事件联合类型穷举） |
| DSH 等价性 | `verify:projection-golden`、`verify-dsh-translate` |
| Channel | `verify-backend-channel`、`verify-backend-chat`、`verify-channel-composition`、`verify-channel-rollback`、`verify-permission-store`、`verify-approval-panel-options` |
| Claude 后端 | `verify:claude-contract`（在 `build` 里）与 `scripts/verify-claude-*`（假 SDK，在 CI 组里） |
| Codex 后端 | `verify:codex-contract` 与对应 `scripts/verify-codex-*`（假 app-server）；脱敏 fixture、live/replay 与事件流不变量检查覆盖协议/映射，不代替真实账号或 TTY |
| ACP 后端 | `scripts/verify-acp-backend.ts`（假 agent）与 `scripts/lib/acp-*.ts`；目录、恢复、登录、配置、用量、图片和工具快照；不代替真实 Windows/agent 或渲染门禁 |
| 中立增量 | `verify-usage-event`、`verify-init-capability`、`verify-agent-event-invariants`；`verify-backend-logout` 验证显式后端退出与宿主 OAuth 存储路线，`verify-session-archive` 对照归档/普通删除文案；保留 DSH 黄金投影与 Claude 回归 |
| 真实 CLI | `verify:claude-live`/`verify:claude-headless` 与 `verify-codex-live`、`scripts/probes/*`：消耗真实用量，不进 CI；只走对应 `claude-haiku-only.mjs` / `codex-cheap-only.mjs` 守卫，并单独记录真实凭据、平台、TTY 未验证项 |
