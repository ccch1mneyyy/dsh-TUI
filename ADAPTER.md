# Adapter 边界与上游契约

## 边界规则

厂商包按目录隔离,中立层不碰厂商代码:

| 目录 / 包 | 规则 |
| --- | --- |
| `@deepseek-ai/*` | 只在 `src/dsh-adapter/` 内 import |
| `@anthropic-ai/*` | 只在 `src/backends/claude/` 内 import(由该后端 manifest 的 `vendorPackages` 派生,见下) |
| `@agentclientprotocol/*` | 只在 `src/backends/acp/` 内 import(当前 ACP 后端使用本地协议类型,不依赖 SDK) |
| `@dsh-std/*` | 只在 `src/adapter/standard/` 与 `src/dsh-adapter/` 内 import |
| `src/agent/`、`src/channel/` | 不 import 厂商包、`src/dsh-adapter/`、`src/backends/` 与 `src/ink/`;`src/agent/` 也不 import `src/channel/`。唯一例外:`src/channel/sanitize.ts → src/ink/stringWidth.ts` |
| `src/backends/<x>/` | **一座孤岛**:只 import 自己目录、`src/agent/`(它实现的领域)与 `src/backends/shared/`(中立接缝),外加 node 内建与 manifest `vendorPackages` 声明的厂商包。宿主内部——`src/i18n.ts`、`src/utils/`、`src/channel/`、`src/dsh-adapter/`——一律不可读;`import type` 也算(公开面自洽包括类型)。也不 import 其他后端目录。存量违例登记在 `scripts/adapter-boundary.allowlist.json` 的 `backendEntries`(**只减不增**;claude 在 B-3 清零、codex 随 B-5,该段现已为空——规则对每个后端无条件生效) |
| `src/backends/shared/` | 后端无关的共享件(原子写、渠道令牌库、平台文案的单一数据源);任何后端都可 import。它自己是后端栈的**地板**,规则分三条:① 不 import scoped(厂商)包;② 在 `src/` 内只 resolve 到 `src/agent/` 与自己目录,外加一条已论证的例外 `channel-tokens.ts → src/utils/credentials.ts`(纯路径助手,不碰宿主字典与宿主状态);③ 相对 import 不得逃出 `src/`(`scripts/`、`vendor/` 也够不着)。**非 scoped 的运行时依赖不归这条管**(`channel-tokens.ts` 的 `yaml` 即一例),由依赖清单与 `verify:manifest-deps` 一类门禁把关。于是它读不到宿主字典 `src/i18n.ts`、宿主投影 `src/channel/` 或宿主工具 `src/utils/`,也不 import 具体后端目录与 `src/dsh-adapter/`——否则每个后端都会经它间接拿到宿主自己的那份东西(D2 的传递性;边界门禁只查直接 specifier,所以这条必须由规则本身兜住) |
| Codex 后端(`src/backends/codex/`) | 驱动用户安装的 `codex` 二进制,不依赖 Codex npm 包;本地 daemon 的 stdio proxy 用通用 `ws` 处理 WebSocket 帧,协议类型由 `scripts/codex-protocol-sync.mjs` 生成入库;`package.json` 不得出现 `@openai/codex*`(`verify:codex-contract`) |
| UI 层(`screens/`、`components/`、`hooks/`、`ink/`) | 不 import `src/backends/`;从 `src/dsh-adapter/` 只取类型,运行期经 facade(`src/dsh-adapter/types.ts` 的类型 re-export、`channel.ts`/`plugin.ts` 提供的服务)接触上游。存量值 import 登记在 `scripts/adapter-boundary.allowlist.json`,只减不增 |
| `native.dsh` | 只允许 `src/dsh-adapter/` 内访问(唯一的 native 通道;两个内置后端都不声明 `nativeKey`) |
| `'@deepseek-ai/…'` 字符串字面量 | 只在 `src/dsh-adapter/` 内出现(运行期拼出来交给 `createRequire` / `import()` 的说明符也算) |
| 宿主专属模块(`host-contract.ts` 的 `HOST_MODULES`,cordis 除外,含 `@deepseek-ai/dsh` 本身) | 任何地方不得值 import;只由 `src/dsh-adapter/host-dsh.ts` 按宿主 realpath 动态加载,说明符只写在 `host-contract.ts`;`host-dsh.ts` 对 `@deepseek-ai/*` 只能 `import type`;`host-contract.ts` 只给 `host-dsh.ts` 与 `contract.ts` import |

### 后端 manifest

`src/backends/<id>/manifest.ts` 是后端对宿主、UI 与门禁的**静态声明**,纯数据:
除 `import type` 外只允许 import 自己目录内无运行时依赖的版本常量(唯一登记例外:
`backends/claude/manifest.ts → contract.ts`),因为构建期索引会静态 import
每个 manifest(每次启动,含只用 DSH 的启动)。字段与语义见
`src/agent/backend-manifest.ts`;六条容易踩的边界:

同一目录实现多实例协议时,`manifest` 也可导出非空数组。每个实例仍是一份完整
`BackendManifest`,id 必须是 `<目录名>-<实例名>`,独立通过原有注册与公开声明校验。
生成器按目录名排序、按数组原序展开,每项指向同目录实现模块中的 `backendExport`;
边界规则仍归实现目录,不按实例生成新的可导入目录。

ACP 的 TUI 身份是 `acp-agy`、`acp-opencode`、`acp-gemini`、`acp-qwen`、`acp-pi`,
因此记忆文件与 `--backend` 在 Windows 上仍使用合法路径。无界面入口
`createAcpBackend(spec)` 保留 `acp:<key>`;TUI 装配显式传入自己的安全 id,不会迁移
或重写 agent 原有的会话 id。预设使用字面量标签,没有宿主安装配方;未安装时只给提示。

For a protocol with several instances in one directory, `manifest` may export a non-empty
array of complete declarations with `<directory>-<instance>` ids. The index expands them
in array order and keeps each implementation lazy. The import boundary stays the directory.
ACP uses `acp-agy`, `acp-opencode`, `acp-gemini`, `acp-qwen` and `acp-pi` in the TUI,
while the headless factory retains `acp:<key>`. Agent session ids stay unchanged.
Missing commands remain unavailable with their own hints; no SDK installer is declared.

- **`id`**:`^[a-z0-9][a-z0-9-]{0,31}$`(`-` 之外的分隔符一律不留,`:`
  在 Windows 上做不了 `~/.dsh-tui/backends/<id>/` 目录)。**成员判断**由运行时注册表
  回答——语法合法但没装的 id 与未知值同义(回落 dsh + 告警),见
  `src/dsh-adapter/backend-registry.ts`。
- **`vendorPackages` / `nativeKey`**:门禁的后端作用域规则由这两个字段派生;
  `nativeKey` **缺省即"不使用 native 通道"**,凭空给某个后端补一条规则等于放宽门禁,
  派生结果会与 `scripts/verify-adapter-boundary.ts` 里的期望快照逐字比对。
- **`unloadExport`**:只用于**模块级/进程级资源池**(如 codex 的 app-server hub,
  按设置指纹池化、跨会话复用);会话级资源仍归 `fiber` 的 `session.dispose()`。
  注册表只记"真的加载过"的条目——没加载过的后端不会被 import,也不会被关池。
- **`install`**:**声明式配方**,不是排他特权(Stage B / B-1)。字段是
  `{ executor, specifier, version }`:清单说**装什么、哪个版本**,以及**交给宿主的哪个
  执行器**去装;动作在宿主侧的表里(`src/dsh-adapter/install/`,当前唯一取值
  `pnpm-profile-add`)。注册表在准入处**查表**派生 `RegisteredBackend.installable`
  ——"这个条目有没有安装面"因此是声明与宿主能力的合取,不再是谁的 id。声明了宿主不认识的
  执行器**不抛错**:按"没有安装面"处理(那张 dim 行退回落检测自己的 hint,不长出一个按不动
  的按钮)。`install` 缺省也是一等公民:codex 依赖用户自己的 `codex` 二进制,没有包可装 ——
  它要的是"缺什么、怎么补"的呈现,不是一个装不了任何东西的按钮。
  选择器的 `sdk-install` 浮层带**后端 id**,安装面在打开时按 id 现查——装的是用户点的那一行
  (Stage A 的做法相反:浮层不带 id、`backends.ts` 静态 import 那一个安装器,于是任何别的
  后端都只能装成 Claude 的 SDK)。
- **公开子集与 in-tree 私有项**:manifest 是 `tui.dsh/v1alpha1#Backend` 公开声明的
  **超集**。`inTree`、`alwaysAvailable`、`nativeKey`、`vendorPackages`、`backendExport`
  与 `label.kind === 'key'` 是仓内私有项,不进公开面;`backendContributionOf()`
  (`src/dsh-adapter/backend-contribution.ts`) 是唯一的投影方向——剥掉私有项、把 key
  标签展开成字面量、缺省声明投影成空列表,结果必须过 `validateBackendSpec()`
  (`tui-profile/protocols/tui-contributions.js`)。`scripts/verify-backend-contribution.ts`
  断言三个内建后端都投影得干净(私有键零泄漏)、投影是纯函数。
  `capabilities` 与 `grants` 是这条公开面上的两个新字段:前者必须覆盖运行期
  `AgentSession.capabilities` 实际返回的键集,后者只取宿主权限词表
  (`registry/permissions-0.1.json`);两者的未知名字一律**降级不拒绝**,判定是
  `src/dsh-adapter/backend-admission.ts` 的 `backendAdmission()`(已知权限名无授权 →
  注册但不进 picker)。声明文本按不可信输入净化。族语义与**公开面承诺清单**(承诺什么、
  明确不承诺什么、破坏性变更怎么被发现)见
  [说明 0009](tui-profile/notes/0009-backend-contribution.md) 的「Public surface（α）」一节。
- **恢复语义(B-2a fail-closed)**:后端自己的 `lastSession()` 只归自己。启动恢复只
  针对所选后端,恢复目标绑定后端身份,裸 `--resume` 只查**该后端自己的** `lastSession`;
  后端不可用、没有上次会话、指定会话不存在一律明确报错并**非零退出**
  (`src/kernelPrefs.ts` 的 `resolveResumeTarget()`),不回落、不恢复别的后端的上次会话、
  不自动新建会话。唯一例外是安全模式的"重试正常启动"(一次性 env
  `DSH_TUI_RESUME_RETRY`,撤销降级为告警 + 冷启动),它不进协议;`lastSession` 接口与
  恢复目标的传递方式也不在协议内。

新增一个后端 = 新建 `src/backends/<id>/`(`manifest.ts` + 实现),再把
`pnpm compile` 重新生成的 `src/dsh-adapter/backends.generated.ts` 一并提交;
`kernelPrefs.ts` 与 `backends.ts` 不用改,目录与身份回归也都按 ID 取项(新增目录
不必同步它们)。唯一的例外是**边界快照**:声明了非空 `vendorPackages` 或
`nativeKey` 的后端,派生规则会与 `scripts/verify-adapter-boundary.ts` 的
`EXPECTED_*` 逐字比对,必须把快照与本文档一并更新(不声明这两项的后端无需改动)。
声明 `install` 时只需保证 `executor` 拼的就是宿主那个取值:`verify-backend-registry`
会断言"声明了配方 ⟺ 这个条目可装",拼错等于悄悄丢掉自己的向导。
那份索引**入库**是有意的:CI 的测试组与
`gates` 复用构建产物、不跑 `compile`,gitignore 的文件在那边不存在,
而注册表要从 `src/` import 它(`verify-backend-registry` 会断言它与磁盘上的
manifest 一致,过期即红)。

门禁:`pnpm run verify:boundary`(`scripts/verify-adapter-boundary.ts`,扫描全部源码的
真实 import,越界即失败;已挂进 `build`)。多后端的分层见
[docs/agent-backend-design.md](docs/agent-backend-design.md)。

## 独立自动化 CLI

根级 `cli/` 是与 `src/` 物理隔离的应用，不复用 TUI channel、渲染或偏好。
其引擎只能 import 同目录中立模块与 Node 内建；只有 `entry.mjs` 绑定
`adapters/dsh/`。该 adapter 解析官方 DSH 安装、调用其 JS bin，并用单独的
Cordis 插件消费公开服务，不复刻领域逻辑或日志格式。厂商包标识符只出现在
这个 adapter 中；不放宽上表对 `src/` 的规则。`pnpm verify:cli` 包含带负例的
边界门禁、进程及替换契约；用户行为与迁移步骤见 [CLI 手册](docs/cli.md)。

## 上游契约

- 校验版本线:主 `0.4.0-rc.2`,兼容 `0.4.0-rc.1` / `0.3.0-rc.5` / `0.3.0-rc.4` / `0.3.0-rc.3` / `0.3.0-rc.2` / `0.3.0-rc.1` / `0.3.0-alpha.1` / `0.2.2-rc.5` / `0.2.2-rc.4` / `0.2.2-rc.3` / `0.2.2-rc.2` / `0.2.2-rc.1` / `0.2.1-rc.5` / `0.2.1-rc.4` / `0.2.1-rc.3` / `0.2.1-rc.2` / `0.2.0-rc.2` / `0.2.0-rc.1` / `0.1.7-rc.2` / `0.1.7-rc.1` / `0.1.5-rc.1` / `0.1.5-alpha.2` / `0.1.5-alpha.1` / `0.1.3-alpha.2` / `0.1.2-rc.1` / `0.1.2-alpha.5` / `0.1.2-alpha.4` / `0.1.2-alpha.3` / `0.1.1-rc.2` / `0.1.1-rc.1` / `0.1.0-rc.8` / `0.1.0-rc.7` / `0.1.0-rc.6`
  (`src/dsh-adapter/contract.ts` 的 `UPSTREAM_VALIDATED_VERSIONS`;特性门控用
  `installedMeetsVersion(pkg, 'x.y.z-<alpha|beta|rc>.n')` 跨家族、跨预发布通道比较,老安装上优雅降级)
- peer 范围:`^0.1.0-rc.6 || ^0.1.1-rc.1 || 0.1.2-alpha.3 || 0.1.2-alpha.4 || 0.1.2-alpha.5 || 0.1.2-rc.1 || 0.1.3-alpha.2 || 0.1.5-alpha.1 || 0.1.5-alpha.2 || 0.1.5-rc.1 || 0.1.7-rc.1 || 0.1.7-rc.2 || 0.2.0-rc.1 || 0.2.0-rc.2 || 0.2.1-rc.2 || 0.2.1-rc.3 || 0.2.1-rc.4 || 0.2.1-rc.5 || 0.2.2-rc.1 || 0.2.2-rc.2 || 0.2.2-rc.3 || 0.2.2-rc.4 || 0.2.2-rc.5 || 0.3.0-alpha.1 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4 || 0.3.0-rc.5 || 0.4.0-rc.1 || 0.4.0-rc.2`(新命名的 registry/PTC 包仅声明 `0.1.7-rc.1 || 0.1.7-rc.2 || 0.2.0-rc.1 || 0.2.0-rc.2 || 0.2.1-rc.2 || 0.2.1-rc.3 || 0.2.1-rc.4 || 0.2.1-rc.5 || 0.2.2-rc.1 || 0.2.2-rc.2 || 0.2.2-rc.3 || 0.2.2-rc.4 || 0.2.2-rc.5 || 0.3.0-alpha.1 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4 || 0.3.0-rc.5 || 0.4.0-rc.1 || 0.4.0-rc.2`;契约外版本启动时打 drift 警告;新增预发布一律用精确 OR,不用 caret)
- 白名单包:blessed list(harness 包按完整版本号校验,框架包 cordis/schemastery 按 major 校验)
- 启动时:检测到 drift 打 warning;CI 上 `pnpm run verify:contract` 直接失败

## 独立入口的宿主契约

本包入口(`src/dsh-adapter/host-entry.ts`)在进程内加载 PATH 上 `dsh` 的安装
(docs/standalone-host-design.md),契约单一来源是
`src/dsh-adapter/host-contract.ts`:

- **依赖**:`host-dsh.ts` 取类型的 `dsh-app-boot`、`dsh-cmdline`、`dsh-home-paths`、
  `dsh-http-proxy`、`dsh-launch-environment`(`HOST_TYPE_PACKAGES`)是 optional peer + dev、
  进 blessed 清单。宿主 CLI `@deepseek-ai/dsh` **不是**依赖(它的依赖树是整个 CLI):
  `host-dsh.ts` 本地声明入口读取的 `profile-boot` 三个导出。运行期**不**从本包解析
  它们:入口按宿主 realpath 加载宿主自己的副本(profile 由宿主 dsh 安装、cordis 必须单实例),
  所以它们也在运行期可缺的集合里(缺席不算 drift)。宿主类型包范围为 `0.2.0-rc.2 || 0.2.1-rc.2 || 0.2.1-rc.3 || 0.2.1-rc.4 || 0.2.1-rc.5 || 0.2.2-rc.1 || 0.2.2-rc.2 || 0.2.2-rc.3 || 0.2.2-rc.4 || 0.2.2-rc.5 || 0.3.0-alpha.1 || 0.3.0-rc.1 || 0.3.0-rc.2 || 0.3.0-rc.3 || 0.3.0-rc.4 || 0.3.0-rc.5 || 0.4.0-rc.1 || 0.4.0-rc.2`
  (`dsh-home-paths` 沿用家族宽范围)。`cordis-plugin-loader` 只当 `unknown` 用,不声明 peer。
- **能力探测**:`HOST_MODULES` 列出 8 个宿主模块与入口读取的每个导出。`loadHostDsh` 逐项检查,
  缺模块 / 缺导出即抛出点名原因。完整包交互启动可改用本地根（见下），其他 DSH 启动仍走
  `dsh --profile` 或报缺失。`host-dsh.ts` 用 `Pick<typeof 宿主模块, 契约导出名>` 取类型
  (`profile-boot` 除外,本地声明),契约写了 pinned 宿主不存在的导出时编译失败。
- **本地根**：`scripts/bundle-runtime.mjs` 单独打包界面需要的框架模块。只有无宿主的入口
  为本包 bundle 内的导入启用这份解析；不加载 profile 插件，不与健康宿主共用或混装 Cordis。
  DSH 不可用时保留未就绪会话和 `/kernel`，不转发首句，不跨内核恢复。已经开始打开后端或
  挂载界面后，不自动重放启动。`/restart` 和 `/kernel` 向替换进程传递隔离模式，不改变下次独立启动。
  运行 `node scripts/verify-hostless-startup.mjs` 验证打包结果。
- **复刻面**:`HOST_REPLICAS` 列出入口复刻的上游符号,`host-replica.snapshot.json` 记录在
  `HOST_REPLICA_VERSION` 上声明各符号的 lib 文件的整文件 sha256(信号偏粗:该文件任何改动都要求复核);
  刻意的偏差逐条记在 `HOST_DEVIATIONS`(同文件),审查复刻改动时以它为准。
- **门禁**:`verify:contract` 额外跑 `scripts/verify-host-contract.ts`(覆盖面见其头注释):假宿主回退
  在 CI 上总跑;生产探测与复刻指纹只在有已装宿主(PATH 上的 `dsh` 或 `DSH_TUI_CONTRACT_DSH`)时跑。
  移动版本线时在装有该版本 `dsh` 的机器上复核、把变化搬进 `host-dsh.ts`,再用 `--snapshot` 重写快照。

迁移子进程的 `migrate/entry.ts` 在首次导入 CLI 前调用
`prepareHostModuleResolution`，仅安装宿主 `PluginPackages`，并在成功或失败后释放。
它向 `createRuntimeResolution` 传入只含路径的合成 profile，保留外链包解析；
不调用会改写 manifest/root 配置的 `loadProfileDirectory` 或 `prepareProfile`，
不组合 profile 插件。`dsh-session-persistence-jsonl` 是 optional peer + dev，
列入 blessed 清单，避免外链安装把它当作私有依赖。没有可用宿主解析时，仍允许
直接 peers 完整的开发安装导入一次；不会重试已被 Node 缓存为失败的 ESM import。
旧宿主若缺少完整入口契约的能力则使用上述直接解析回退，其冷 profile 未获同等验证。

## Patch Surface

`cordis.patch.yml` 里对官方行的干预已快照到 `patch-surface.snapshot.json`:

- **disabled overrides**:22 行。其中 21 行恒定禁用；`command-goal` 在新 registry
  或旧 shipped standard preset 自带该命令时禁用。0.1.7 的 host PTC/workflow
  服务由 base 提供，模型可见的工具仍由 preset 控制；与 web-app 的差异见快照。
- **config overrides**:6 行。`session-telemetry-otel`、
  `plugin-package-inventory-deepseek` 与 `session-log-deepseek` 继承官方组合，
  上报默认值、导出配置与版本差异由上游拥有；三项均可经用户补丁覆盖。
  遥测环境变量只控制 `session-telemetry-otel`，不控制两项 API 请求元数据。
- **inserts**:21 行(dsh-tui、working-activity、内置 OAuth 入口 dsh-tui-auth、DeepSeek 账号回调的 dsh-tui-webserver、插件互通行 dsh-tui-plugin-host/dsh-tui-extensions,以及
  dsh-tui-storage、dsh-tui-storage-json、dsh-tui-storage-domain、
  dsh-tui-workspace、dsh-tui-code-runtime、dsh-tui-subagent-model-selection-settings、
  dsh-tui-agent-presets、dsh-tui-agent-preset-registry、dsh-tui-cordis-host-runner)。这些 host-plane 行使用 dsh-tui 作用域 id,
  并在检测到官方同 id/name 行已存在时自行 disabled,因此可安全共存。
  `dsh-tui-webserver` 会探测 webserver 包及已启用的宿主账号服务行；缺少账号服务的旧宿主禁用该行，
  新宿主在 TUI-only profile 下监听 loopback 动态端口，并在 Web 混合 profile 中让位官方 `webserver`。
  `dsh-tui-subagent-model-selection-settings` 还直接探测自己的包子路径,
  不依赖可被用户禁用的 inventory 行;预设 roster 在 rc.2 显式恢复 dsh CLI
  roots,0.1.2 线则省略 roots 并使用包内 `includeShippedRoot`
  (`dsh web` 不再 `duplicate loader entry id`)。0.1.7 禁用旧目录 roster/code-runtime
  行，经官方 registry 注册 web-app 导出的 standard/ptc/minimal/cordis bundle；
  已有 profile preset 声明优先，不重复注册。

上游发版后如果 patch 面变化,`pnpm run verify:patch-surface` 会在 CI 先爆;
确认差异后执行 `node --import tsx/esm scripts/verify-patch-surface.ts --snapshot`
重新生成快照。`pnpm run verify:web-coexistence` 会把 dsh-tui patch 与官方
web-app patch 按 include 语义合成一遍,直接拦截 loader entry id 复用;
设置 `DSH_HARNESS_SOURCE_ROOT` 指向官方源码 checkout 时还会额外校验其 base + web patch（CI 的 `alpha-compat` lane 总是设置）。

## 升级流程

- dev 树由 `pnpm-workspace.yaml` 的 overrides 钉在 `0.4.0-rc.2`,
  CI `alpha-compat` lane 还对同版上游 tag 的固定 SHA 做源码类型与 patch 合成校验。
  三个源码校验脚本的期望版本从 `contract.ts` 读;上游 tag 晚于 npm 发布时,可在该 job 临时设
  `DSH_HARNESS_EXPECTED_VERSION` 指向上一个已推送的 tag,新 tag 推送后改钉其 SHA 并删掉覆盖。
  旧 SQLite 迁移工具的依赖闭包单独锁在 `vendor/sqlite-island`。
- 主验证线移动时 `verify:contract` 会要求复核独立入口的复刻面(见「独立入口的宿主契约」),
  `HOST_REPLICA_VERSION` 与主验证线一起改。
- `contract.ts` 是唯一真源:主验证线原地替换、不累积;`package.json` 的
  peer/dev 范围、CI 钉住的上游 SHA、校验脚本里的版本常量都只是它的镜像,
  必须同一次改齐(位置见 [docs/contributing.md](docs/contributing.md) 跨文件清单)。
- 上游删掉的包跟着删,不留半悬空的依赖;patch-surface 快照按 web-app 版本
  追加、保留历史。
- 业务 UI 代码原则上零修改;若最新预发布源码 tsc 报错,修复落在 `src/dsh-adapter/`
  内,优先形状探测而非版本门,老安装上优雅降级。

## 0.2.1 适配接缝

- `session-persistence-jsonl` 从默认类导出改成具名 `apply` 插件；迁移入口按导出形状选择，旧宿主仍用默认类。
- 新 JSONL 服务由子 fiber 发布、父 fiber 持有事件路由；空会话守卫按实际路由 owner 延迟写入，首个真实活动只移交一次完整日志，旧版仍匹配服务自身的 fiber。
- 插件管理的不兼容结果从 `peers` 改成 `requirements`（含 `engines.dsh`）；安装流程在适配层归一化，确认界面保留完整要求与精确版本豁免。
- 上游移除了 `dsh-invariants`，本包不再依赖它；保留 `./invariant` 兼容入口，仅在旧宿主提供服务时注册。
- 复核 rc.2 的入口复刻面：退出、ready、环境加载、profile 组合与启动报告的整文件指纹与 alpha.5 相同；运行时解析重组仍由宿主 `PluginPackages` 与插件管理服务拥有。
- rc.2 的 `web` 提供者选择改为 volatile Config；DSH channel 按服务 fiber 与已加载的插件 runtime 找到 `web` / `web-deepseek-api` / `web-search-deepseek` 的 Config owner，使用其实际 Loader 行 ID 映射到 TUI 表单，经现有 `settings.mutate` 保存。单个 API key 控件跟随当前搜索 API，通过宿主创建的不透明授权写入 DSH 凭据库；不暴露凭据变量名输入，不把密钥写入配置或回显，第三方字段仍不能覆盖宿主保留凭据。不重实现搜索、抓取或鉴权，旧宿主没有 API 分区时不暴露新增表单。
- 模型展示名按宿主 `LlmModelInfo.badge` 的本地化文本追加后缀（当前官方 Flash 为 `1214`，取代此前写死的 `1017`），宿主未报告 badge 时不加后缀，不修改目录对象、模型 ID 或请求路由。旧验证线（如 `0.2.1-rc.5` 及更早）的 `LlmModelInfo` 没有该字段，适配层按形状读取以兼容旧宿主。Web Slot、DOM 布局和终端查询缓存仍属于 Web 客户端。
- 复核 rc.3：与本包相关的上游包 `lib/` 与 rc.2 逐字节相同（入口复刻面指纹不变），差异只在 web 客户端——`dsh-web-app` 的 patch 新增 `entry-customization` 行（TUI 不插入、不覆盖该行，patch 合成仍由 include 语义负责），`dsh-tool-cordis` 的 API 目录新增 `AnalyticsPreset` 与发信事件的 `is_new_session` / `agent_preset` 字段，TUI 不消费这两项。
- 复核 rc.4 / rc.5：`@deepseek-ai/dsh` 依赖闭包的全部 296 个包（含 dev 树锁定的 213 个），按发布 tarball 与 rc.3 逐文件比对，除下列几项外只改了版本号；在装好的 rc.5 宿主上能力探测通过，入口复刻面指纹不变，`dsh-web-app` patch 的对比结果也不变。rc.4 把 ACP 模式下的诊断移出 stdout（`dsh-mcp-client` 对未声明 resources 能力的服务器直接返回空列表，`dsh-llm-deepseek-account` 的日志改走 `console.error`），并修了 `dsh-client-ui-conversation` 的 tab tooltip；rc.5 只改 web 客户端的思考内容显示（`dsh-client-ui-chat` 显示前剥掉开头的 `<signature>…</signature>`，body Slot 新增 `rawText`，`dsh-experimental-client-ui-cot-translation` 随之调整）。这些都是宿主或 web 客户端的包，TUI 不加载。

## 0.2.2 适配接缝

- **模型选择换成上游的 durable 接缝**：`ModelSelectionRef` 已从 `@deepseek-ai/dsh-agent`
  删除，改为会话级 `model/selection` 投影 + `Agent.model`（`current()` / `select()`）。
  `channel/model-selection.ts` 按形状探测该接缝：有该接缝时实时读取 `agent.model.current()`
  作为唯一真源，切换走 `agent.model.select()`（相等选择由上游去重）；前台跟随同一 live Agent
  的 durable 选择事件刷新模型、effort 与 metadata，停放后重新绑定也重新读取。显式 rewind/tree
  分支在工厂 setup 中记录调用者路由，使其胜过继承历史；普通恢复只采纳会话选择，不覆盖 pending
  选择（包括未指定 effort）。组装使用上游固定的 step 选择，诊断读取当前选择。没有该接缝的旧宿主
  保留原来的 selection ref 与 `agent/request` 瀑布；0.2.2 的 agent loop 自己固定请求路由，
  因此新宿主不注册请求覆盖监听器。切换提示同样使用固定 step 选择；宿主组装已添加提示时不重复添加。
  live `request/context` 与当前选择均有已知路由时，只向实时视图发布匹配路由的容量，
  防止旧固定步骤覆盖新模型 metadata；原始事件、持久化历史、usage 与回放不变。
- **工具声明移出 prompt 组装**：`system-prompt/assemble` 的对象从 `PromptAssembly` 收窄为
  `PromptPresentation`（无 `tools`），工具改由 `tools.restrict()` 在 agent 作用域注册。
  preset 的 carve-out 因此拆成两半：`presets.filterMinimalPresetSections` 仍过滤段落，
  `presets.presetToolDeny` + `team-mode.teamReplacedToolDeny` 由 `tool-scope.ts` 在所有 live Agent
  （含后台和子代理）发布前、preset 重组合及 `tools/change` 时落到各自的 `agent.ctx`。
  通过公开作用域接口区分继承工具与 Agent 自有的团队工具，自身限制变更合并刷新，释放时撤销精确句柄。
  旧宿主仍由最终 assembly 过滤完整的工具与段落，不因缺少新注册表接口而失去既有保护。
- **cordis 4.1**：`internal/update` 的签名从 `(config, noSave, next)` 变成
  `(resolvedConfig, next)`，上游 `boot` 已删除该钩子；入口只在内核 < 0.2.2 时注册旧钩子。
  `waterfall` 的末尾回调不再接收参数；fiber 卸下后结算状态的事件打不到 root 监听器，
  `releaseAfterUnload` 改为在进入 UNLOADING 时跟随该 fiber 的 `inertia` 承诺释放。
  Loader 1.1 保存 awaitable fiber 包装，Web 设置按 `entry.fiber.ctx.fiber` 归一化 Config owner，
  不用 UID 或行名替代身份比较。
- **会话发布**：store entry 会缓存事件 carrier 的过滤器，`createFreshAgent` 在该公开边界前
  装好初始政策事件的延迟写入保护；工厂结束或失败后恢复临时入口，旧宿主保留 setup 回退。
- **提问协议**：`AskUserQuestionIntent` 新增 `kind: 'approval'`，`questions` 改为可变数组；
  中立层 `QuestionItem.intent` 扩成 `QuestionIntentView`（plan-review | approval），
  plan-review 卡片在调用点按 `kind` 收窄，approval 沿用问卷布局但只允许固定动作，不提供自由文本。
- **llm-pi-ai**：`ResolvedPiAiProviderProfile` 新增必填 `maxRequestImages` 与
  `imageOffloadCountQuantum`（0.2.2 的图片前缀预算），取上游默认值 50 / 10 写成本地常量。
- **投影注册表**：`sessionProjections.register()` 释放后保留注册行并把 `refs` 归零，
  不再删键；`verify-plugin-lifecycle` 以 `refs > 0` 判定「仍注册」。根级注册的兼容包装保留
  旧式可调用 disposer，同时透传异步就绪／拒绝及 `await` 后的读取句柄；显式释放与插件卸载
  共用精确释放路径，不提前结束调用方的异步清理。
- 宿主 CLI 新增 `engines.node >= 24.9.0`；本包自身仍声明 `^22.19 || >=24`，独立入口在旧
  Node 上加载 0.2.2 宿主属于上游未支持组合（启动告警留待后续）。
- 复核复刻面：`boot` 删掉 `internal/update` 钩子并新增未导出的 `captureStartupComposition`
  （记入 `HOST_DEVIATIONS.no-startup-composition`），其余 7 个符号函数体与 0.2.1 相同，
  指纹随整文件变化，已在装好的 0.2.2-rc.1 宿主上重写 `host-replica.snapshot.json`。

## 0.2.2-rc.2 适配接缝

- **AgentTeam 改由 dsh-base 内置**：三个 `dsh-experimental-*agent-team*` 包在 rc.2 退役（npm
  未发布 rc.2，rc.1 包的精确 peer 也装不进 rc.2 宿主）；`agent-team` / `tool-agent-team` 成为
  base 的默认行，按会话开关，投影 wire 收窄为 `{ enabled, tasks, failure? }`。TUI 按形状探测两种
  宿主：新宿主读 `enabled/tasks`，成员由既有子代理目录合成，`/team on|off` 调
  `ctx.agentTeams.setEnabled(rootAgent, enabled)`；旧宿主保留实验 bundle 的安装/开关路径。
  `spawn_teammate` 与 Team 版控制工具在 rc.2 移除，统一用具名 `subagent` / `subagent_fork` /
  `send_message({agent})` / `interrupt_agent({agent})` / `list_agents`；旧日志里的旧工具调用
  仍可读。历史团队会话在 rc.2 投影里没有成员快照（`team/member` 不再 fold），TUI 退回任务板/
  子代理视图，不误报「无团队」。恢复出来的子会话没有常驻 live runtime owner（`rootOf` 抛
  `UNAUTHORIZED`），TUI 不再回退到 durable header 猜父队：这类会话不显示 team，与上游的
  exact live owner 语义一致。
- **账号奖励通知 API 替换**：`getUnnotifiedBonuses` / `ackBonusNotified` 与 `AccountBonus*`
  类型删除，改为 `getNotifications` / `getNotificationContent` / `reportNotificationEvent`
  （`displayed` / `cta_clicked` / `dismissed`，不重试），`watch()` 迭代 `AccountUpdate{type,state}`。
  `oauth/bonus.ts` 对两种账号 API 做运行期形状探测（新宿主用通知 API 读登录奖励与上报展示/
  关闭，旧宿主继续 bonus API）；`oauth/deepseek.ts` 的登录轮询同时接受 `AccountUpdate` 与旧
  `AccountView`。公开协议只保证 `data` 为可选 JSON，并未保证券业务字段。现有账号卡片通道
  在明确完整的 `campaign/amount/currency/expiresAt` 数据有效时保留券样式；缺少这些字段时
  直接显示服务器的 `title/body`，不从文案猜金额。通知按 `nextPollAfterSeconds` 轮询；无变化
  保留 snapshot 身份。语言变化通过 `getNotificationContent` 更新原卡片，不重复上报展示。
  `credentials-changed`、服务替换与插件释放终止旧读取/定时器；精确 owner 与卡片身份阻止
  旧回调影响同 ID 的新卡片。只有该帧终端 write 成功完成才上报 `displayed`，显式关闭只报
  `dismissed`；过期与账号清理不伪造关闭。关闭会栅栏掉关闭前发起的在途 poll，迟到的响应
  不会让卡片复活或重复上报 `displayed`；在 dismissed 上报完成前，服务器重复 offer 同一 id
  也会被抑制。`app_route/account` 仅提示去官方 DSH 账号页，
  此 TUI 不执行该导航，也不报告未发生的 `cta_clicked`。
- **账号服务行改名**：dsh-base 的账号行 `name` 从 `@deepseek-ai/dsh-deepseek-account-platform`
  改为 `@deepseek-ai/dsh-deepseek-account`；`cordis.patch.yml` 的 `dsh-tui-webserver` 探测同时
  接受两代包名（新名优先），否则 TUI-only profile 的 `/oauth/callback` loopback listener 会被误禁。
- **DeepSeek Search/Fetch 设置拆分**：`web-deepseek-api` 的 Config 改为
  `searchBaseURL` / `searchApiKeyEnv` / `fetchBaseURL` / `fetchApiKeyEnv` +
  `searchBilling` / `fetchBilling`（auto|account|api-key），旧 `baseURL` / `apiKeyEnv` 删除。
  `/settings` 的搜索页按 namespace 形状显示新控件，旧宿主保留旧表单；Messages 搜索段不受影响。
- **中断工具默认关闭**：`tool-subagent-control` 新增 `Config { interrupt: boolean = true }`，
  rc.2 的 base 与官方 preset 都显式 `interrupt: false`；自定义 preset 重挂该行时
  补齐同一配置，避免与上游默认分叉。
- **宿主复刻面**：`runProfile` 首行新增 `process.env.DSH_USER_AGENT_SUFFIX =
  'dsh-profile/' + userAgentProfile(profile)`。入口的 `prepareHostRoot` 只在所选 DSH 内核
  导出 `userAgentProfile` 时按官方编码写入同一行；旧宿主与外部内核保持既有归属（不写），
  不再本地复刻编码函数。其余复刻符号函数体未变，整文件指纹随包重排全变。
  已在装好的 rc.2 宿主上重写 `host-replica.snapshot.json`，`verify:contract` 通过。
- **子代理命名 / catalog v3**：`subagent`/`subagent_fork` 支持可选 `name`（回执与结果带名字），
  `send_message`/`interrupt_agent` 参数改为 `agent`，`list_agents` 行改为
  `{name,status,description?}`，任务 owner 用名字；`subagent/catalog` payload 升到 version 3
  （每个 child 带路径名，root 为 `lead`）。TUI 按 catalog 形状同时解析新旧 payload 并显示名字/
  描述/状态；含 v3 catalog 的会话旧版 DSH 打不开，发布说明提示共享会话库的进程一起升级。

## 0.4.0-rc.1

0.4.0 的首个候选版本（`dsh-v0.4.0-rc.1`，npm `next` 标签；npm `latest` 仍为上一已验证线
`0.3.0-rc.5`）。主验证线前移到该线并保留全部既有验证线。相对 0.3.0-rc.5 的适配面：

- **带历史种子的 Agent 创建**：`AgentRegistry.create()` 只接受空会话，传入
  `seed` / `inheritedEventCount` / `meta.isSeeded` 会以 `AGENT_INVALID_OPTIONS` 拒绝；
  种子历史改走 `sessionData.create` + `agents.createFromData`。`compat/liveSession.ts`
  的 `createSeededAgent` 按形状探测：有 `createFromData` 与 `sessionData.create` 的
  0.3.0+/0.4.0+ 宿主先建 writable Session data，再移交 `createFromData`（携带 0.3.0
  仍要求的 `mode: 'create'`，0.4.0 忽略非 `restore` 值）；无该能力的 ≤0.2.2 宿主保留
  `agents.create(liveSessionCreateOptions(...))`。整段 `seed` 与精确 `inheritedEventCount`
  直接传入、不传 `parentSource`：内存与跨会话树分叉都不依赖已落盘的父前缀，且进入
  `createFromData` 前不会提交子会话产物。进入后工厂仍先 `await data.flush()` 再执行
  `setup`；若 `setup` 抛错，`createFromData` 会拒绝，但种子与 `session/end-seed` 此时
  已经落盘——这是 0.3.0 起既有的创建语义，不是本 PR 引入的回归（失败时 `data.close()`
  仍负责释放写句柄）。
  所有字段在 `sessionData.create` 前构造完毕；若同步移交流程抛错（进入
  `createFromData` 前的同步失败），由适配层 `data.close()` 释放写句柄，调用进入后由
  registry/factory 接管关闭。`/fork`、`/rewind`、会话树分叉的 seeded 分支改用
  `createSeededAgent`，无 seed 的分支仍走 `createFreshAgent`（其内部仍调用
  `agents.create`）；`verify-live-session.ts` 覆盖双代形状探测、回退与同步失败关闭，
  `--real-upstream` 在真实 `AgentLoop + SessionStore + SessionData + JSONL` 组合上演练
  三种动作及 setup/sync/create 失败后的写锁释放。
- **Workspace 存储 v3**：`Workspace.path` 与 `Workspace.status()` 移除，主目录与可用性
  改由 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` /
  `unavailable(resources)` 提供。`workspaces.ts` 的 `workspaceMainPath` /
  `workspacePathPresent` 形状探测两代形状；缺 `unavailable` 时回退 `statSync`
  （`ENOENT`/`ENOTDIR` 判不存在，其余读失败沿用「不可读不等于不存在」），环境记录损坏
  的条目安全跳过。会话的 `header.cwd` 可以与所属工作区的默认目录不同。恢复时先用
  `workspaceRegistry.resolveBySession` 确认归属，尚未登记的会话才按目录查找或创建工作区。
  `verify-workspace-attachment.mjs` 覆盖真实 0.4.0 registry 的跨目录恢复、
  `listRegistry`/`rename`/`list`/`describe`/`remove` 与 v2 假 registry、stat 回退。
  **单向升级**：0.4.0 启动后会把 `<DSH_HOME>/storages/workspace.json` 与
  `schedule.json` 升到 v3，退回 0.3.0 将报 version-mismatch；升级前备份或同机进程一起升级。
- **会话工作目录**随宿主的 `dsh-working-directory` 投影变化。事件目录包含
  `workspace-root/change` 时，实时更新和历史回放都只采纳这类宿主操作，忽略旧日志中
  模型触发的 `working-directory/change`。旧宿主继续读取旧事件。
  `verify-working-directory.ts` 覆盖目录切换后的 `@` 补全、技能刷新、分叉和冷恢复。
- **模型切换提示**与上游 `installModelSelection` 保持相同顺序。宿主未插入提示时，
  TUI 把它放在本步输入之后、首条上下文快照之前。`verify-durable-model-selection.ts`
  对照两种组合，检查顺序并确保每次切换只记录一条提示。
- **类型与契约**：`MessageSourceMap` 扩充迁至 `@deepseek-ai/dsh-llm/types`，
  `renderer-shims.d.ts` 的 `SessionEventMap` 同步改挂 `@deepseek-ai/dsh-session/types`；
  `ResolvedPiAiProviderProfile` 同时写入 `maxImageBytes`（0.3.0-alpha.1 起的可选 cap，
  覆盖整个 0.3.0 线与 0.4.0）与 `requestImageMaxBytes`（≤0.2.2 的必填字段）；
  `JobRegistry` 生命周期事件
  联合加入 `'detached'`；`scripts/run.ts` 的 timer 服务按 `std:timer` 优先、旧 `timer` 回落。
  `verify:alpha-source` 保持两棵源码树全绿：0.4.0 用上游 tsc 从源码树构建 `dsh-llm` 声明
  （源码 barrel 的 `export *` 与 `/types` 扩充同程序会报 TS2308，发布声明的
  `export type *` 无此问题）；0.1.5-alpha.2 仍向根入口扩充 `MessageSourceMap`，校验脚本
  把该线的 `/types` 子路径映射到同一根模块，避免混编时丢掉一组合并（生产构建仍用真实
  `/types`）。两处都只是源码校验的分辨率映射，没有放宽类型诊断。
- **独立入口宿主复刻面**：`runProfile` 的 `profileContext` 新增
  `runtimeVersion: getDshRuntimeVersion()` 与 `telemetryModeEnv: process.env.DSH_TELEMETRY_MODE`，
  `readProfilePatches(NAME, profileContext, profile, console.warn)` 新增 `warn` 参数；
  `host-dsh.ts` 的 `profileContextFor` 补齐两字段、组合时把入口的 warn 透传给
  `readProfilePatches`（旧宿主忽略多余字段/参数，类型用交叉与局部签名兼容）。
  0.4.0 的 `readProfilePatches` 依据 `DSH_TELEMETRY_MODE` 生成
  `session-telemetry-otel` / 产品遥测行补丁并报告非法取值。`boot` 函数体与 0.3.0 相同，
  `app-boot` 的 `requiredStartupEntryIds` 新增 `'credentials'`，由宿主
  `auditStartupEntries` 自动执行。8 个复刻符号的整文件指纹随打包重排全部变化，已在真实
  0.4.0-rc.1 宿主上复核并重写 `host-replica.snapshot.json`。
- **Patch Surface**：`dsh-base` 移除 `tool-ralph`、`tool-workflow` 与 `workflow-ptc` 行；
  `cordis.patch.yml` 保留 `tool-ralph` / `tool-workflow` 的 disabled 行（保护仍在
  `latest` 的 ≤0.3.0-rc.5 宿主），在 0.4.0-rc.1 上只产生
  `patch: entry "..." not found` 常规告警，不阻塞组合、启动与 `auditStartupEntries`；
  `verify-web-coexistence` 通过；`patch-surface.snapshot.json` 追加 `0.4.0-rc.1` 键
  （`disablesBeyondWebApp` 为 `tool-ralph`/`tool-subagent-list-agents`/`tool-workflow`，
  `webAppDisablesBeyondTui` 为 `tool-plugin-manager`，`insertsSharedWithWebApp` 为空）。
- **契约、依赖与 CI**：`UPSTREAM_VALIDATED_VERSION` / `UPSTREAM_VALIDATED_LABEL` 前移，
  peer/dev 范围以精确 OR 追加 `0.4.0-rc.1`，移除三个已退役 devDep；overrides 与 lockfile
  升级 cordis 4.3.0 / schemastery 3.21.0 / loader/include/group 1.3.0 / timer 1.4.0 /
  cosmokit 1.11.0 / 全部 `@deepseek-ai/dsh-*` 0.4.0-rc.1，pi-ai 解析到 1.11.0；
  `minimumReleaseAgeExclude` 由 `verify-release-age-cohort.mjs --write` 重生成。
  `alpha-compat` job 的源码 checkout SHA 改为 `a27af8b2...`，并在上游安装后构建宿主
  native flock addon（源码检出无预编译二进制，真实 JSONL 写锁路径需要它）。
- **`dsh-working-activity@0.7.1`**：暂不升级；其可选 peer 范围仍停在 `^0.3.0-alpha.1`，
  dev 树 `pnpm peers check` 会报 `@deepseek-ai/dsh-session-projection` 未满足（另有
  8 条既有的 `vendor/sqlite-island` 0.1.1-rc.2 与根 override 不匹配，与本线升级无关）；
  真实 0.4.0-rc.1 profile 安装本身不产生 peer 警告，profile 内 `pnpm peers check` 无异常，
  启动组合中 `working-activity` 行正常激活。待其上游放宽 peer 范围发版后单独补升。
- **迁移检查点前言**：`migrate/sessionize.ts` 的 `CHECKPOINT_PREAMBLE` 跟随 0.4.0
  `dsh-compaction-basic` 的 `frameSummary` 更新（标签与三段结构不变；`verify-migrate`
  继续与已装引擎源码逐字比对，兼容 0.3.0 的内联模板形态）。
- **工作区内会话全文搜索（#2311）**：`dsh-base` 的 `session-search-sqlite` 提供可选的
  `ctx.sessionSearch`（0.4.0+）。`channel/session-search.ts` 按形状探测
  `ctx.get('sessionSearch')` 并校验 `capabilities().enabled === true`，不新增
  `@deepseek-ai/*` 依赖；仅 DSH 会话在能力启用时于 `ChannelUi` 暴露
  `sessionContentSearchAvailable` / `searchSessions`，旧 DSH 宿主与 Claude/Codex/ACP
  保持 `undefined`。可选方法在 `createChannelUi` 中是动态可枚举 getter：占位会话挂载
  `mountChannelUi` 时返回 `undefined`，采纳真实 DSH 会话后同一已挂载 UI/facade 视图立即
  可见，不缓存方法存在性。请求 scope 恒为 `{ kind: 'workspace', paths }`（空路径直接返回
  空结果，绝不回退 global），固定检索六个语义字段，显式传 `limit: min(20, maxLimit)`
  与 `preferContentExcerpt: true`（与官方 Web 初窗一致，标题+正文命中优先展示正文摘录）；
  `matches` 批次流式回调、`done` 结束并暴露 `progress.state`：`failed` 转为受控本地化
  错误，`indexing` 由界面按 Web 的 2s 起步、翻倍至 30s 上限的退避自动续查，带
  `continuation: true`；**最多 5 次重试是 TUI 自加的有界预算**（官方 Web 只按
  `indexing` 状态持续续查、无 5 次上限），`settled`/无 `progress`/`complete`/错误均不
  重试。预算耗尽后停止轮询、保留已合并命中，并把阶段切为 `incomplete`，筛选栏提示
  「索引未完成，改词刷新」/`Indexing incomplete — refine to refresh`（不再显示会持续
  存在的「索引中…」）；改词、切工作区或 Esc 重新查询并清除该状态。结果按 `sessionId`
  去重合并，`hasMore` 在筛选栏旁提示缩小查询。DSH 的
  `origin: 'subagent'` 在 provider 侧用 `origins: [null, 'rewind', 'side']` 排除，本地
  隐藏的归档/空/子代理/当前分叉祖先 id 与 `workspaceRegistry.archivedSessionIds` 合并为
  `excludeSessionIds` 下推，避免占用可见配额（列表尚未加载或刷新失败时未知的隐藏 id
  无法提前排除，仍可能占用配额，本地可见性过滤不变）。`SESSION_SEARCH_ABORTED` 与
  `owner.signal`/调用方 signal 联动取消，`SESSION_SEARCH_DISABLED` /
  `SESSION_SEARCH_INDEX_FAILED` 等转为受控 `error` 文本。
  `snippet`/`highlights` 经 `channel/sanitize.ts` 的 `sanitizeHighlightedSnippet` 净化并
  重映射偏移（共享非贪婪 ANSI/OSC 与扩展 bidi/不可见字符集，控制字符高亮折叠后丢弃）；
  会话管理界面只对已登记工作区做 150ms 防抖搜索，保留本地元数据筛选的即时响应，仅正文
  命中的补充行只从 `visibleWorkspaceSessions` 过滤后的当前工作区列表取，保持子代理/
  分叉祖先隐藏与跨进程占用限制；行副行渲染本地化字段标签与按 `stringWidth` 围绕首个
  高亮居中裁剪的片段。
  **路径归一化（Q1）**：上游 workspace 路径经 `realpathNormalize`（`fs.realpath`）规范化
  存储，而 session header 的 `cwd` 只校验绝对路径并原样保存，provider 的 workspace scope
  按 `s.cwd IN (...)` 精确匹配；因此界面在传入规范主目录 `entry.path` 的同时，会把本地
  等价于该工作区的会话原始 `cwd` 拼写加入 `workspacePaths`，不扩大工作区范围。搜索
  路径桥使用独立的平台感知判定 `sameContentSearchWorkspacePath`（不沿用 ledger 历史
  `samePath` 在 POSIX 也把 `\` 当分隔符的行为）：**POSIX 只归一尾斜杠**，反斜杠是普通
  文件名字符，不会把 `/repo\proj` 当作 `/repo/proj`；**win32 归一 `/` 与 `\` 分隔符、
  大小写不敏感并归一尾斜杠**（含 UNC 与混合分隔符）；根路径/空串有显式边界，platform
  可注入以便测试而不篡改 `process.platform`。`hiddenContentSearchSessionIds` 使用同一
  判定保持隐藏 id 下推与 scope 口径一致。冷启动时若 registry 先返回而 listing 后到，
  界面用 `contentSearchWorkspacePaths` 派生的稳定路径集合键（canonical 首项 + 排序后的
  变体拼写）驱动搜索 effect：集合扩大/变化时补发一次搜索，集合未变不重启（registry
  刷新导致 entry 对象重建也不算变化）。provider 在 abort 后不抛错、不产 `done` 直接
  结束时按取消返回，不报通用失败。
- **辅助模型配置与会话回顾独立模型（#2312）**：`/settings` 新增「辅助模型」页
  （`channel/auxiliary-models.ts`）。`ctx.auxiliaryModel` 与 `auxiliary-model` 命名空间
  同时存在（DSH 0.4+）时展示共享辅助模型与 `list()` 中设置命名空间已注册的活跃任务槽；
  仅 `ctx.llm` 可用的 ≤0.3.0 宿主只展示 Recap，非 DSH 后端不挂载该页。目录按 owner
  惰性缓存 `listProviders`/`listModels`/`resolveModelInfo`，`llm/models-updated`、
  `llm/adapters-updated`、`auxiliary-model/changed` 失效重拉并通知
  `subscribeSettingsSections`；共享节与 Recap 共用 `auxiliary-route.ts` 的目录/预览解析：
  `automatic` 用 `listProviders`/`listModels` 构造与设置页同源的 provider/model 目录
  （listing 失败记 `null`），调用公开 `ctx.auxiliaryModel.previewAutomatic(catalog)`，
  候选命中使用该路由、`'primary'` 与 blocked `null` 均回退主模型，页面分别标注
  `Automatic (provider/model)` / `Automatic (primary)` /
  `Automatic (unavailable; primary fallback)`；模型切换经 `extraOps` 在同一次
  `settings.mutate` 中原子 `unset reasoningEffort`。目录/有效路由元数据失败不永久缓存，
  页面显示目录或推理档位降级提示并按读取/事件重试。
  `TuiSettingsSection.id` 与 `TuiSettingsFieldWrite.extraOps` 是最小基础设施增强；
  `Settings.tsx` 以 `id ?? ns` 索引表单/焦点/暂存，使通用页 `dsh-tui` 卡片与「辅助模型」
  页 Recap 卡片共享同一命名空间而不互覆。Recap 偏好写入 TUI 自有
  `dsh-tui.recap.{model,reasoningEffort}`（`Config` 与 plugin 内联 settings scope 同步
  声明，`EDITABLE_CONFIG_KEYS` 追加 `recap`；共享辅助模型与任务槽仍经宿主
  `settings.mutate` 写入 profile 配置，不向 `cordis.patch.yml` 新增 Recap/slot 行）；
  显式 `Config.recap`（`cordis.yml` / `--config`）作为部署后备经
  `createTuiSettingsService` 逐字段并入手写文件层之下（已保存字段优先，清空字段重新继承
  部署后备，`recap-model.ts` 读到的仍是同一份有效 `describe().value`）；
  `recapRecent()` 每次调用前经 `channel/recap-model.ts` 解析：0.4+ 未配置默认跟随共享
  辅助模型（固定路由；`automatic` 经同一 `previewAutomatic` 目录解析，候选命中或
  `'primary'`/blocked `null` 回退主模型），≤0.3.0 默认主模型保持既有请求路径；未设置
  推理强度时，0.4+ 或固定/显式路由取目标模型最低档，≤0.3.0 默认主模型沿用主会话设置
  （设置页默认项标「默认（沿用主会话）」），不继承共享
  `auxiliary-model.reasoningEffort`。除旧宿主默认主模型路径外，回顾经
  `ctx.llm.prepareCall`（旧宿主无该接口时按最小字段构造）走独立请求，不继承主会话的
  `reasoningEffort`/`temperature`/`maxTokens`/`stop`，只借用 `system`/`sessionId`/`signal`；
  显式无效档位在派发前以 `UNSUPPORTED_REASONING_EFFORT` 拒绝；非 DSH 后端忽略
  `recap.*` 中的 DSH 路由。`verify-auxiliary-model-settings.tsx` 覆盖两代宿主渲染/写入/
  动态槽/同命名空间多卡片/无效档位与 60 列 inline/fullscreen；
  `verify-recap-model.ts` 在真实 `LlmRuntime` + TUI 设置服务上覆盖路由解析、采样隔离、
  `prepareCall`/旧宿主回退与 `autoRecapOnOpen` + 手动 `/recap` 双入口。
- **工作区多目录环境（#2313）**：启动器扫描 `dsh-tui path1 path2 ... [prompt]`（紧随
  `path1`、`--` 之前且确实为目录的位置参数；遇到首个普通词停止并留给提示词）；
  `DSH_TUI_WORKSPACE_TARGET` 仍存 `path1`，新增 `DSH_TUI_EXTRA_WORKSPACES`（JSON 数组，
  同步加入救援剥离清单）。绝对、`~`、`./`、`../` 或无空白含分隔符的显式路径不存在/非
  目录时在启动器与插件侧响亮报错，含空白且非已存在目录的参数（如 `"fix src/index.ts"`）
  按提示词处理；无 `path1` 时首个普通词停止后续路径扫描，未知应用 flag 同时停止主目录与
  附加目录收集（DSH/backend/resume 参数保持各自语义）。
  插件读取后从环境删除，避免 `/restart` 重放覆盖后续编辑；安全模式崩溃重试命中本次启动
  写入的 `last-run.json` 时也不再透传已消费的 `DSH_TUI_EXTRA_WORKSPACES`（首启前无新记录
  分支保持原样）。DSH 0.4.0+ 且
  `workspaceRegistry.environments` 可用且显式传入附加目录时：
  `attachLaunchWorkspaceSession` 以解析后的启动目录（`host-entry.ts` 延迟解析的 URI 或
  `rowConfig.workspace/cwd`，而非初始 shell `meta.cwd`）调用
  `syncWorkspaceEnvironmentForLaunch` 定位/创建该目录工作区，经
  `environments.setResources` 将其资源同步为 `[path1, ...附加目录]`（`path1` 居首、绝对化
  并按物理目录去重、命令未列出的旧附加目录被移除；单目录/无参启动不调用）；同步与归属
  分步捕获异常，写失败产生可见 notice 告警但不跳过随后的 `resolveBySession` 归属保护与
  `attachSession`（`/new` 不重放首启一次性附加目录），使
  `dsh-session-environment` 在首轮授予附加目录写权限并注入上下文。旧宿主（无
  `environments`）或非 DSH 后端保持 `path1` 为主工作目录，对忽略的附加目录给出一次告警
  提示而不阻塞启动。`listRegistryWorkspaces` 在 0.4+ 读取
  `environments.get(defaultEnvironmentId).resources`，用 `environments.unavailable` 标注
  失效目录，填 `TuiWorkspaceEntry.directories`/`unavailableDirectories`；
  `setRegistryWorkspaceDirectories`（仅经 host-only facade 暴露，不进入公开
  `./workspaces` shim，也不作为插件服务方法）按 id 或首个匹配主目录定位工作区，路径转
  `{ kind: 'dir', path: resolve(dir) }` 交 `setResources` 并原样透传上游校验错误，返回最终
  目录列表。`ChannelUi.setWorkspaceDirectories` 为可选动态方法（沿用
  `ui-policy`/`ui.ts` 机制，`host.workspaces.setDirectories` 在 shadow 模式受策略保护），
  旧宿主与非 DSH 保持 `undefined`。
  `/resume` 左侧按 `normalizeWorkspaceCwd(mainDirectory)` 合并同 `cwd` 工作区，保留注册表
  顺序中首个条目作为代表行（管理目录/重命名/删除均只作用该首个匹配工作区）；会话严格按
  自身 `cwd` 分桶并按 `session.id` 防御去重：工作区声明的附加目录本身不额外生成 rail
  行，主目录会话只在主工作区行出现一次；若某历史会话自身 `cwd` 恰为附加目录（且不是
  任何注册工作区主目录），它只按自身 cwd 在 `History only · <cwd>` 行唯一呈现，不重复
  也不并入主工作区行；保留子代理/分叉祖先/归档/空会话与跨进程占用过滤。
  `HomeWorkspaceRow` 显示 `+N` 与 `⚠`；
  `WorkspaceDirsEditor`（`/home` 工作区菜单「管理目录」）支持 `a`/`d`/`Delete`/`m`/
  `Enter`/`Esc`、缺失与主目录标记、保存失败保留编辑；审批激活时用 `isActive` 让出键盘
  且不卸载保留暂存，按 entry id 设 `key` 并在弹层打开时阻断底层工作区/菜单/标签点击，
  批量按键用同步 ref 读最新状态；`/workspace dirs|add-dir|remove-dir` 与补全/菜单同步，
  目录匹配同时比较词法路径与 `realpathSync` 物理路径，首次 await 前快照 `cwd` 与
  `agentBindingGeneration` 并在绑定变更时中止写入/输出，同 host 写操作串行化；`/context`
  经首步 pre-step 后的 loaded-context 刷新展示
  `session-environment:other-directories`（仅当前绑定 agent 的每 turn `step === 1` 触发一次
  loaded-context 快照刷新——包含一次 system prompt 组装与基线指令扫描，其他 agent 或后续
  step 不触发；刷新带序号/绑定代次保护，只允许最新刷新发布，`/clear` 或会话 rebind 使在途
  刷新失效；未做专门性能基准测试）。`verify-workspace-environments.tsx` 在真实
  0.4.0 `WorkspaceRegistry` + `TuiWorkspaceRuntime` 上覆盖 CLI 解析、同步/覆盖/去重/失效
  标注、旧宿主与非 DSH 降级、代表写归属、会话唯一性与 `History only` 分桶口径、弹层
  交互与审批互斥/跨工作区 key/批量输入、symlink 与并发竞态、启动目录解析与同步失败仍归属、
  60×20/60×24 布局，以及真实 channel/extensions 的 pre-step loaded-context 多代理过滤。
- **团队默认开关持久化（#2314）**：0.4.0 的 `dsh-agent-team` 把 `defaultEnabled` 改为
  volatile Config（`dsh-base` 行 id `agent-team`），新根会话在 `agent/created`（`source:
  'startup'`）时继承。`team-mode.ts` 在 `agentTeams.setEnabled` 成功后按形状探测
  `ctx.get('settings')`（有 `describe`/`mutate` 且 descriptor 列出 `agent-team`），读取
  当前 revision 并调用 `mutate('agent-team', [{ op: 'set', path: ['defaultEnabled'], value:
  enabled }], revision)`；真实 `SettingsConflictError`（`code: SETTINGS_CONFLICT` /
  `name: SettingsConflictError`）重读 revision 重试一次，第二次冲突或其他失败只
  `logger.warn` 并在报告追加本地化失败提示（含原因），不撤销当前会话切换；成功报告追加
  「新会话将沿用此状态。」。旧宿主无 `agent-team` 命名空间或 `settings` 为 register-only
  时保持原文案、不写入。官方 `ui-agent-team` 用
  `configForms.get('agent-team').set('defaultEnabled', enabled)`（失败只警告并给
  `mode.defaultFailed` 提示），TUI 的一次冲突重试是计划明确要求。
  `verify-team-mode.ts` 用真实 `SettingsConflictError` 覆盖写入、冲突重试、失败降级与旧
  宿主兼容，并挂载真实 0.4.0 `SettingsForms` + Loader entry（按上游 `TeamService.Config`
  的 volatile 形状）验证 `/team on|off` 经真实 `describe()`/`mutate()`/revision/Loader
  更新落盘 `agent-team.defaultEnabled` 以及 stale revision 抛出真实冲突错误；真实 0.4.0
  `TeamService.Config` 探针确认 `defaultEnabled` 为 `volatile: true`、默认 `false`。
- **后台任务 `description` / `attached`（#2314）**：0.4.0 的 `JobSpec`/`JobView` 新增
  `description?: string`（registry 对 trim 后空串归一为 `undefined`）与 `attached?: true`；
  `tool-bash`/`tool-pwsh` 把模型提供的 `description` 传入 `jobs.start`，前台命令以
  `attached: true` 注册；`JobRegistry.list()` 在 `detach()` 前仍包含它（Web job-controller
  与 `job_list` 自行过滤），`detach()` 清掉 `attached` 并广播 `detached`。TUI 结构镜像
  `BackgroundJobSnapshot` 增加两字段（直接消费真实 `ctx.jobs` 的 `JobView`，不新增依赖），
  `BackgroundJobStore.replace()` 保留并在变更对比中比较两者；消失的 `attached` 任务从
  store 移除而非冻结为 killed，`runningCount()` 不计 `attached`。`job-projection.ts` 把
  `attached === true` 的任务挡在 `backgroundJobs` 与转录卡之外，等 `detached` 后的名册
  重读再出现（store 仍跟踪以便观察转换）；`activity.ts` 与 `JobRow`/`MessageList` 签名
  同步透传 `description`/`command`。`JobCard`/`JobsPanel` 的 `jobDisplayTitle`/
  `jobHasDescription`/`jobCommandText`：标题优先 `description.trim()`，原始命令
  （`command ?? label`）只在有 description 时退居展开详情/次行；空白或缺失 description
  完全回退既有 label 行为（不显示 command）。`jobDisplayTitle` 位于后端中立的
  `src/channel/job-format.ts`，`JobCard`/`JobsPanel`、状态栏 jobs 悬停摘要以及
  `jobs-toast-*` 完成/终止通知（`job-projection.ts` 与 `activity.ts`）统一使用它；
  `BackgroundJobStore.replace()` 对仍为 `attached === true` 的前台任务直接收敛
  （completed/killed）不再触发 `onSettled`/toast，刚 detach 后收敛则照常通知。
  `verify-jobs-panel.tsx` 覆盖 store 字段/变更对比/消失处理/runningCount、attached 直接
  收敛不 toast 与 detach 后通知、channel 投影与 attached→detached 刷新、kernel `settled`
  事件、JobCard/JobsPanel 渲染优先与空白回退；真实 0.4.0 `dsh-jobs-local` 探针确认 trim、
  list 含 attached、detach 清除与事件载荷。
- **永久删除与 `workspace/session-stop`（#2314）**：0.4.0 的
  `workspaceRegistry.deleteSession(sessionId)` 返回 root-first 级联 `SessionId[]`（含
  subagent/side 后代，保留 rewind 子会话），错误类为 `WorkspaceUnknownSessionError` /
  `WorkspaceSessionDeleteOriginError` / `WorkspaceSessionDeleteUnsupportedError` /
  `WorkspaceSessionReleaseTimeoutError` / `WorkspaceSessionDeleteFailedError` /
  `SessionAlreadyOwnedError`。删除前 `ctx.parallel('workspace/session-stop', { sessionIds })`
  等待监听方最多 `deleteReleaseTimeoutMs`（默认 3000ms）；archive 的 `stopActivity` 也派发
  同一事件（不等待）。`channel/session-stop.ts` 兼容 `{ sessionIds }` 与旧
  `{ sessionId }`：仅匹配本进程当前前台绑定与 `backgroundHandles` 账本中的目标，先以
  `cancel({ kind: 'user' })`（不带 keepInbox，丢弃队列）停止运行中 Agent，再按 handle
  幂等 dispose，只有 dispose 成功才从跨进程 `sessionMounts` 账本释放该会话 claim；未持有
  handle 的 roster 目标只取消转回；无关会话与其他进程 claim 不被误伤，dispose 失败保留
  claim、warning 并把未关闭的后台句柄放回 `backgroundHandles` 以便重试或退出清理（成功关闭
  后保持删除）；全部错误被包含以免 `parallel` 拒绝。前台句柄被 dispose 后 Channel 走
  既有 `agent/disposed` 生命周期进入 disposed。`session-metadata.ts` 的 `deleteSession`
  先按跨进程占用账本以 pid 拒绝其他 TUI 占用（保留本地状态），0.4+ 调
  `workspaceRegistry.deleteSession`，成功后清理全部级联 id 的本地列表缓存/列表快照、MRU、
  agent-view 账本与 resume 目标；新增 `workspace/session-deleted` 监听以清理外部入口或部分
  失败已移除子集的本地痕迹（与自身成功清理按 id 去重）；已知错误名映射为本地化提示，
  失败不动本地状态；异步删除完成后按 `deps.owner.current()` 门控 Channel 回调与失败通知
  （owner 已卸载时不向已销毁 Channel `notify`/调 `forgetAgentView`，但磁盘账本
  `forgetAgentViewSession`、MRU 与 listing snapshot 等本地清理继续执行），
  `workspace/session-deleted` 回调入口同样先检查 owner；≤0.3.0 或无
  `deleteSession` 回退 `deleteSessionLog`。
  `verify-workspace-session-delete.ts` 在真实 0.4.0 `WorkspaceRegistry` + JSONL 上覆盖级联
  清理、事件清理、同进程停放句柄删除、来源/占用/超时/未知/不支持拒绝提示、
  `{sessionIds}`/`{sessionId}` 前后台句柄释放、真实 Channel 前景绑定、旧宿主回退与跨进程
  账本边界。
- **`Agent.wake()` 与 `dsh-session-stats` 核对（#2314）**：0.4.0 的 `Agent.wake()` 消费已在
  inbox 中的输入（不插入新消息）；`cancel({ kind: 'user' }, { keepInbox: true })` 只中止当前
  回合并把队列留在 inbox，回合收敛转 idle 后不会自动续跑（`wakeRequested` 默认 false），
  官方 Web 用队列“继续”动作显式调用 `wake()`。TUI 的 `channel.cancel()`（Ctrl+C/普通中断）
  保留队列：`backend/session.ts` 不在 `agent/status: 'idle'` 上唤醒（否则 `preStep` 失败会
  死循环、准备阶段取消会重跑提示词、LLM 报错会续发排队项，并因同步重入打乱下游状态事件
  顺序），只在 `dsh.cancel('user')` 且未 disposed、`agent.status === 'running'`（上游
  `idle` 与 `maintenance` 压缩态均返回 `idle`）且本会话确有排队消息（`pending` 非空）时，
  形状探测 `typeof agent.wake === 'function'` 后同步调用 `wake()`，利用上游
  `wakeRequested` 锁存在当前回合收敛后有序续跑（`running → idle → running → idle`）；
  idle/maintenance 停放态（含 LLM 错误、外部 keepInbox 暂停）调用 cancel 不唤醒；
  无排队消息时保持 idle 停放（准备阶段取消不重跑被取消提示词；Esc 停机 dock 先经
  `pendingRetraction.interrupt` 撤回自身 id 再 keepInbox 取消，inbox 为空所以不唤醒，停靠
  消息只在空输入 ⏎/点击时发送一次）。外部 `keepInbox` 取消（插件钩子、混合 profile 的 Web
  停止、`wakeup: false` 的 `inject()`）按上游设计保持 idle 停放直到显式唤醒，TUI 不越权
  自动重放。旧宿主无 `wake()` 保持惰性。`verify-agent-wake.ts` 在真实 0.4.0 AgentLoop 上
  覆盖：真实 `wake()` 存在、外部 keepInbox 取消停放与显式 `wake()` 恢复、普通用户取消保留
  队列恰好续跑一次且下游 `agent/status` 顺序为 `running, idle, running, idle`、`preStep`
  抛错只执行一次不死循环、`preStep` 挂起时无排队消息取消不重跑被取消提示词、LLM 报错后
  排队 Q2 不自动续发且空闲 `dsh.cancel('user')`/`channel.cancel()` 不唤醒停放队列、
  channel 级 dock 撤回、真实 PromptInput+Channel 的 Esc 停靠/不自动重放/空输入 ⏎ 恰好交付
  一次、假旧宿主无 `wake()` 不抛错与 disposed 不唤醒。
  `dsh-session-stats` 属 web-app bundle，不在 `dsh-base`（TUI-only profile 不挂载），其
  `sessionStats` 投影是整会话口径（`turns`/`steps` 由 `step/end` 计数、`decodeTokens`/
  `decodeMs` 与 `ttftMs`/`llmMs`/`toolMs` 汇总整段日志供 Web 对话框）；TUI 当前
  `StatusMetrics.ts`/`channel/projection.ts` 按轮统计 TPS（首 token→assistant/message，
  未报 usage 时用估算并在真实 usage 到达时替换），无轮数/步数/TTFT/工具耗时展示，首步前不
  显示速度。真实 0.4.0 `sessionStats` 探针同一事件集得到整会话 2 turns / 3 steps / 450 tps，
  TUI 按轮折叠为 turn1 500 tps、turn2 375 tps。本轮不做 UI 口径改造（且 TUI profile 无该
  投影，展示轮数/步数需另挂插件与产品设计），记为独立跟进项：如需与 Web 对齐，需决定在
  TUI profile/宿主可选挂载 `sessionStats`，或在 TUI 折叠整会话统计并设计状态栏展示。
- **其余**：pi-ai 1.11.0 模型目录增删由宿主 catalog 透传；`dsh-progress-updates`、
  压缩阈值、PTC `scoped-repl` 等宿主能力由后续 PR 接入（`dsh-auxiliary-model` 已由
  PR 3 接入，见上）；
  `dsh-session-persistence-sqlite` 仅进入宿主依赖闭包，与
  `vendor/sqlite-island` 的 `0.1.1-rc.2` 选择器互不冲突。

## 0.4.0-rc.2

0.4.0 的第二个候选版本（`dsh-v0.4.0-rc.2`，npm `next` 标签；npm `latest` 当前为
同线已验证的 `0.4.0-rc.1`）。主验证线前移到该线并保留 `0.4.0-rc.1` 与全部旧线。
rc.2 是一次版本线重发：没有新增或删除包，框架版本（cordis 4.3.0 / schemastery 3.21.0 /
loader·include·group 1.3.0 / timer 1.4.0 / cosmokit 1.11.0）、宿主 `engines.node`
（`^24.22.3 || >=26.13.1`）与 pi-ai（`^1.11.0`，解析到 1.11.0）均与 rc.1 相同。
相对 rc.1 的适配面：

- **新建文本文件默认权限（上游 `v0.4.0-rc.2/new-text-file-permissions`）**：
  POSIX 上 `write`、`apply_patch`（`Add File`）与 `ctx.fs.writeText` 新建文本文件请求
  `0644`（受宿主 umask 限制），`writeBytes` 仍为 `0600`；替换文件保留目标原有 rwx 位。
  TUI 不调用上游 `ctx.fs.writeText`，自身凭据、历史与插件存储文件继续显式使用
  `0600`/`0700`，无需行为改动；经 DSH 工具新建的工作区文件遵循宿主新默认值。
- **Web 客户端与上游工具链**：其余源码改动为 `ui-chat` 的回合尾部 fork 门控、消息图标
  动作、`ui-layout`/`ui-sidebar`/`ui-conversation` 布局样式，以及上游 CI/测试脚本；
  TUI 不加载这些客户端包。`native/system` 的改动只在 `package.json` 脚本。
- **宿主复刻面与 patch surface**：`dsh`、`dsh-app-boot` 与 `HOST_TYPE_PACKAGES`
  的发布 lib 与 rc.1 逐字节相同，8 个复刻符号的整文件指纹全部不变，只把
  `host-replica.snapshot.json` 的 `hostVersion` 更新为 `0.4.0-rc.2`；已在真实
  rc.2 宿主上复核。`dsh-base` 与 `dsh-web-app` 的 `cordis.patch.yml` 未变，
  `patch-surface.snapshot.json` 追加 `0.4.0-rc.2` 键（`disablesBeyondWebApp` 仍为
  `tool-ralph` / `tool-subagent-list-agents` / `tool-workflow`，`webAppDisablesBeyondTui`
  为 `tool-plugin-manager`，`insertsSharedWithWebApp` 为空），`verify:web-coexistence`
  在 rc.2 源码基线上通过。
- **契约、依赖与 CI**：`UPSTREAM_VALIDATED_VERSION` / `HOST_REPLICA_VERSION` 前移，
  `package.json` 的 peer/dev 枚举范围追加 `0.4.0-rc.2`（保留 `0.4.0-rc.1`），仅 dev
  的精确 pin 与 `pnpm-workspace.yaml` overrides 同步到 `0.4.0-rc.2`，lockfile 与 release-age
  豁免重生成；`alpha-compat` 上游 checkout 改为 tag `dsh-v0.4.0-rc.2` 的 SHA
  `29eacede0b60be1d4943f53ab40854d55a207ffd`。
- **迁移边界与 `/update`**：存储 v3 迁移的 cutover 仍是 `0.4.0-rc.1`（从 ≤0.3.0
  跨入 0.4.0 时才提示，`0.4.0-rc.1 → 0.4.0-rc.2` 不提示）；`/update` 按目标 TUI 的
  peer 枚举选最高已发布版本，因此发布包含 rc.2 的新 TUI 后会自动选到 rc.2。
  `dsh-working-activity@0.7.1` 仍是 npm 最新，其可选 peer 范围仍停在
  `^0.3.0-alpha.1`，保持不升级与既有 dev 树 peer 告警，真实 0.4.0-rc.2 profile 安装
  与启动组合不受影响。

## 0.3.0-rc.5

0.3.0 的第五个候选版本（`dsh-v0.3.0-rc.5`，npm `next` 标签；npm `latest` 当前为
同线已验证的 `0.3.0-rc.4`）。主验证线前移时把 rc.3、rc.4、rc.5 一并纳入
`UPSTREAM_VALIDATED_VERSIONS` 与 peer 范围，旧线（`0.3.0-rc.2` 及更早）保留。
rc.5 的 npm 宿主闭包与 rc.2 同为 389 个包，无增删；框架包自 rc.3 起同步到
cordis `4.2.1`、schemastery `3.20.1`、loader/include/group `1.2.1`、timer `1.3.1`、
cosmokit `1.10.1`，宿主 CLI 的 `engines.node` 仍是 `^24.22.3 || >=26.13.1`，
pi-ai 仍是 `^1.9.0`。相对 rc.2 的适配面：

- **阻塞问答超时（rc.3）**：`AskUserQuestionRequest` 增加 `timeoutMs` 分支，
  `AskUserQuestionRequestEvent` 改为 `wait` / `timeout.id` 二选一；
  `UserQuestionService` 新增 `watchTimeout`（stream）与 `holdTimeout`，`ask()` 在
  无人应答且超时后以 `ASK_TIMED_OUT` 拒绝，回合保持活动。TUI-only profile 不挂载
  `ui-cua`，CUA 的 `resolveApprovalTimeoutMs` 在缺少 `cuaInputPreference` 时返回
  `undefined`，因此 TUI 的问卷桥接不会收到带超时的阻塞请求；若混合 profile 收到
  `timeout` 字段，TUI 的 `questions-answerer` 监听按结构兼容该事件，忽略倒计时，
  宿主到期时 `request.signal` 中止会按既有路径关闭面板，`ASK_TIMED_OUT` 由宿主
  原样交回调用方。`src/dsh-adapter/questions-answerer.ts` 无需改动。
- **CUA 首次使用与审批超时（rc.3）**：`dsh-cua` 默认 `enabled: true`、`offerSkill: true`，
  新增首次使用提示与 `approvalTimeoutMs`（默认 30s，仅 Web/Desktop 的 `ui-cua`
  客户端显示倒计时并可 `holdTimeout`），以及 app-cast/cua-animations 的指针叠加层。
  这些都属于 Web/Desktop bundle，TUI 不挂载、不加载其客户端包，也不在 blessed 清单中。
- **Bash/Pwsh 的 `description` 可选（rc.4 / rc.5）**：模型 schema 仍把
  `description` 列为必填，但工具执行与回放接受省略（rc.4 改 bash、rc.5 改 pwsh），
  `presentCall` 在缺失时不带 `description`/`content`。TUI 通过上游 `presentCall`
  视图渲染终端卡，卡片协议本身 `description?` 可选，无需新增分支；Web 终端卡模型
  同步调整，不受 TUI 加载。
- **工作目录上下文与原生工具根过滤（rc.3）**：`dsh-working-directory-context` 新增
  `Config.required`（默认 true），`dsh-tool-registry-native` 新增 `Config.allow`
  名单；只有官方 `chat` preset 补了 `optional-working-directory-context` 与
  `tool-registry-native { allow: [web_search, web_fetch] }` 两行。TUI 注册的
  `standard`/`ptc`/`minimal`/`cordis` 均未引用 `chat` preset，也不重挂这两行，
  因此 preset 组合不变。
- **其余**：`dsh-user-questions` 的协议与 Remote 目录、`dsh-tool-bash`/`dsh-tool-pwsh`、
  `dsh-tool-registry-native`、`dsh-working-directory-context` 有实现改动
  （`dsh-working-directory` 仅更新 JSDoc 注释）；`dsh-cordis-host-runner` 的 API
  目录同步新服务/新方法；
  `dsh-client-ui-approval`、`dsh-client-ui-user-questions`、`dsh-client-ui-tool`、
  `dsh-cua*`、`dsh-app-cast`、`dsh-timeline`、`dsh-api-remotes` 等属于 Web/Desktop
  客户端或未被 TUI 加载。
- **快照与宿主复刻面**：`dsh` 只改了文档，`dsh-app-boot`、`dsh-home-paths`、
  `dsh-cmdline`、`dsh-http-proxy`、`dsh-launch-environment` 的发布 lib 与 rc.2
  逐字节相同；宿主复刻指纹不变，只重写 `host-replica.snapshot.json` 的
  `hostVersion`。`dsh-web-app` 与 `dsh-base` 的 `cordis.patch.yml` 未变，
  patch surface 对比结果相同，仅按主验证线追加 `0.3.0-rc.5` 键。

## 0.3.0-rc.2

0.3.0 的第二个候选版本（`dsh-v0.3.0-rc.2`），此时 npm `latest` 与 `next` 都指向它。
宿主 CLI 的 `engines.node` 仍是 `^24.22.3 || >=26.13.1`，框架包（cordis `4.2.0`、
schemastery `3.20.0` 等）与 pi-ai（`^1.9.0`）不变。相对 rc.1 的适配面：

- **Computer use 内置化**：`@deepseek-ai/dsh-cua-bundle` 及它的 bundle 行被移除，
  CUA 改为 Web/Desktop 内置插件配置 `ui-cua.enabled`（`dsh-web-app` 新增 `cua.patch.yml`）。
  `dsh-app-boot` 的 `loadProfileDirectory` 在读取 profile 时调用 `migrateCuaBundle`：把已选旧
  bundle 的 profile 转成 `cordis.patch.yml` 里的 `ui-cua` 行/启用配置并移除旧依赖。TUI 不引用
  CUA 行，patch 合成面与 web-app 的对比结果不变；独立入口调用宿主自己的
  `profileBoot.prepareProfile`，迁移由宿主执行。`dsh-official-bundles` 的可见/可选 bundle
  清单随之调整（`cua-mcp` 成为独立 profile bundle，`experimental-auto-review` 归入扩展组），
  TUI 只按包名透传，不硬编码这些列表。
- **`agent-loop.agents` 兼容**：`dsh-agent-loop` 把已废弃的 `agents` 配置从拒绝改为忽略
  （falsy / 空数组静默，非空打一次警告），不再让旧 `cordis.patch.yml` 的 `agents: []` 拦截
  启动。TUI 的 agent-loop 行在 0.2.3-alpha.4 及之后本就输出 `{}`，行为不变，只更新了注释。
- **宿主复刻面**：`dsh-app-boot` 的 `src/index.ts`（含 `boot`）与 rc.1 完全相同；`lib/index.js`
  指纹变化来自 `yaml` 从内联打包改为外部 import，以及新增的 profile 迁移模块。复核后仅重写
  `host-replica.snapshot.json`，`host-dsh.ts` 无需改动。
- **其余依赖变化**：TUI 依赖的 `dsh-agent-instructions`、`dsh-cordis-host-runner`、
  `dsh-llm-pi-ai`、`dsh-session-projection`、`dsh-session-projection-cache`、`dsh-tools`、
  `dsh-web-deepseek-api`、`dsh-base` 只有归档注释/文档更新；`dsh-llm-deepseek` 的模型列表日志
  只在上报内容变化时输出（TUI 不消费该日志）；`dsh-timeline` 只改了 Web 客户端 bundle，
  宿主 `timeline` 投影与 `ctx.timeline` 服务不变。
- **在线整合包前提**：rc.2 成为 npm `latest` 后，ZIP 在线安装脚本与安装文档的 Node 检查改为
  `^24.22.3 || >=26.13.1`（此前按 `latest=0.2.2` 只查 `>=24.9.0`）。Windows 离线安装器仍按
  契约选最新兼容 RC（现在是 rc.2），随附 Node `24.24.0` 满足要求。

## 0.3.0-rc.1

0.3.0 的首个候选版本（`dsh-v0.3.0-rc.1`，npm `next` 标签；`latest` 仍是 `0.2.2-rc.5`）。
相对 alpha.1 只有 21 个提交，适配层读取的接缝都没动：宿主复刻指纹逐字节相同，timeline 投影、
pi-ai（`^1.9.0`）与 patch 合成面也不变。框架包从 alpha 转正：cordis `4.2.0`、schemastery `3.20.0`、
loader/include/group `1.2.0`、timer `1.3.0`、cosmokit `1.10.0`。实验性 `dsh-client-ui-rewind` 与它的
`rewind` Remote 被移除（TUI 的回溯走自己的分叉路径，不依赖它）。宿主 CLI 的 `engines.node` 仍是
`^24.22.3 || >=26.13.1`。

rc.1 是 0.3.0 线第一个 RC，Windows 离线安装器只捆绑 RC，于是开始选它：安装器构建改用 Node
`24.24.0`，并且只捆绑 `engines.node` 接受所捆绑 Node 的引擎（与 `/update` 同一规则）。

## 0.3.0-alpha.1 适配接缝

上游把 0.2.3 列车改号为 0.3.0（`dsh-v0.3.0-alpha.1`）。npm `latest` / `next` 仍是
`0.2.2-rc.5`，`alpha` 标签指向 0.3.0-alpha.1；宿主 CLI 的 `engines.node` 收紧为
`^24.22.3 || >=26.13.1`。框架同步到 cordis `4.2.0-alpha.4`、schemastery `3.20.0-alpha.4`、
loader/include/group `1.2.0-alpha.4`。

- **会话拆分**：`dsh-session` 只剩类型与库函数（无默认导出、无 `Session` 值）；`Session`
  类与 `ctx.sessions` 移到 `dsh-session-store`，用 `Session.fromData(data, { mode })` 构造，
  `Session.create` / `Session.fromRestore` 删除；`ctx.sessionData` 由
  `dsh-session-data-persisted` 提供，`dsh-session-projection` 改为注入 `sessionData`，状态
  经数据服务的注册表折叠。`migrate/sessionize.ts` 按形状探测：旧宿主用 `Session.create`，
  新宿主在 `ArraySessionData` 上绑定一个只建不存的分离 `sessionData` 服务。进程内组合的
  校验脚本统一经 `scripts/lib/dsh-runtime.mjs` 取会话层、原生工具根与 AgentLoop 配置。
- **投影读取**：注册表不再有 `checkpoint` / `restore`，`snapshot` 降为 `getProjections`
  的弃用别名。`activity-store.ts` 的 `readProjections` 先用 `getProjections`、旧宿主回落
  `snapshot`，三个投影 store 共用。变更流改为每个驱动事件（批次只在末尾）发一帧；TUI 的
  订阅者只保留最新值，无需改动。
- **工具根**：`dsh-tool-executor-native` 改名 `dsh-tool-registry-native`；`definitions()` /
  `schemas()` / `resolve()` 删除，`getAll(scope)` / `get(name, scope)` 只返回所选根的条目，
  PTC 根只列 `run_code`，宿主工具成为其程序绑定。PTC 注册表与其 `bindings(scope)` 无法从
  `ctx.tools` 取到（根存在私有映射里），而 `setRoot()` 交给每个根的正是作用域所见的注册集
  （dsh-tools 的 TS 私有 `registrations`）；`tool-scope.ts` 按形状读它：`toolOffered` 在程序根下
  只认注册集解析得到的名字，能力探测 `toolPresent` 与技能目录（`skill` 已绑定时由它拥有
  `/name` 手势，否则本地注入技能正文）都经它判断；`/mcp` 经 `registeredTools()` 列出注册集，
  读不到时回落 `getAll()`、程序根下技能手势走本地注入。
- **AgentLoop 配置**：0.2.3-alpha.4 起 AgentLoop 拒绝 `agents` 键；`cordis.patch.yml` 的
  agent-loop 行按版本门表达式只在 0.2.3-alpha.3 及更早给出 `{ agents: [] }`。
- **cordis 4.2 根上下文**：`ctx.root` 属性删除，根改存在 `Symbol.for('cordis.root')`。
  `cordis-root.ts` 的 `rootContext()` 先读符号、再回落 `.root`，供 root 释放、插件宿主与
  DeepSeek OAuth 使用。
- **JSONL 持久化**：服务实例不再带 `name`，由子插件 `session-persistence-jsonl-service`
  发布、父插件 `session-persistence-jsonl` 持有事件路由。`fresh-agent.ts` 改按 provider fiber
  的父插件名识别；否则仅授权的新会话会被落盘并出现在续聊列表里。
- **profile 组合**：`readProfilePatches` 读 `context.overlayPaths`，`host-dsh.ts` 同时给出
  `overlays` 与 `overlayPaths`；宿主导出 `reportBundlePluginWarnings` 时调用它、
  `dsh-home-paths` 导出 `dshPath` 时提供该服务。复刻指纹因 chunk 内容变化全部重写，复核后
  入口逻辑只多了这两处。
- **DeepSeek 认证**：新增 `dsh-deepseek-auth`（`ctx.deepseekAuth`），web 搜索/抓取提供者注入
  它，账号服务提供 `resolveRequestCredential(endpoint)`。TUI 的密钥与账号写入仍经 settings 与
  凭据库，没有新接缝；设置校验脚本按 `inject` 挂载它。
- **子代理模型选择**：设置服务改为 volatile 配置，每次委派读 `allowedRoutes()`，不再写
  `subagent/model-selection-policy` 事件，也不再注入 `sessions` / `sessionProjections`。
  TUI 只经组行挂载官方服务，没有代码改动；校验脚本两种形态都认。
- **重试与错误码**：工具参数不是 JSON 对象时上游报 `INVALID_TOOL_ARGUMENTS`（原
  `MALFORMED_RESPONSE`），并把它列进默认可重试集。TUI 写入路由的重试策略
  （`UPSTREAM_RETRYABLE_CODES`）同步加入该码；schema 接受任意码字符串，旧宿主不受影响。
- **pi-ai 1.9.0**：OpenAI 直连登录要求应用提供设备 ID，TUI 一直传入持久化的
  `getDeviceId`；llm-pi-ai profile 需要 `requestImageBudgetCount`（取上游默认 20）。新 catalog
  里的 GitHub Copilot、Kimi、OpenRouter 等 OAuth 路由暂未进 `/provider` 列表。
- **timeline 插件**（实验 bundle `@deepseek-ai/dsh-timeline`，进 `TUI_EXPERIMENTAL_BUNDLES`）：
  投影 `timeline` 的 wire 是 `state.view`（`trees / annotations / activeTreeId / reports / error`，每次
  变更换新身份）。`src/dsh-adapter/timeline.ts` 用会话投影 store 读它，`asTimelineView` 按形状收窄
  （丢 task `history`，`timeShare` 读作 `weight`，坏任务整棵树丢、坏报告/留言单条丢），绑定、
  `plugin-manager/changed` 与 `timeline` 服务出现时重读。写入经 `ctx.get('timeline', false)` 形状探测
  `edit`：`ChannelUi.editTimeline` 照 web 客户端流程调用 `priority`、`control`（之后把请求作为消息
  steer 进运行中的回合或排队，再写 `delivery`）、`annotate`（同样发消息）与 `remove`（会话忙时直接回
  `busy`）；服务缺席回 `unavailable`，服务拒绝回 `failed`，从不抛。消息走 `input-delivery.ts` 的
  `deliverGeneratedText`：与键入的消息同一条 FIFO、会话围栏与 `tui/input` 判定，但不读也不消费输入框暂存
  的图片、IDE 选区与「Send to Chat」上下文，也不解析 `@` 引用；它返回会话是否真的接收，只有接收才记
  `delivery: accepted` / `posted`，插件取消、handled、后端拒收或换会话都记 `unknown`（请求本身仍已保存）。
  删除计划的忙碌提示与 Chat 拒绝回合中 `/timeline @文件` 导入共用 `WORKING_GATE_NOTICES.timeline`。
  `timeline_tasks` 结果的 `meta.timeline` 回执渲染成进度卡（一个文本块、每项一行；null 回执与坏回执回落
  通用卡）。不导入生产者包，类型都是 `channel-view.ts` 的本地窄类型；
  `scripts/fixtures/dsh/timeline-0.3.0-alpha.1.wire.json` 是用上游投影定义折出的真实 wire。`/timeline`
  仍由上游注册表命令处理，TUI 只在成功后打开 `task-timeline` 面板。面板只在投影有内容时注册，它不是分栏
  的活动面板时由输入框上方的一行进度代替。退役或缺失父任务下的存活任务与上游 `measureAll` 一致：不显示、
  不计数、不计进度。
- **执行主机**：`dsh-working-directory` 的 `workingDirectoryHost` 投影（`{ id, cwd } | null`）由
  `src/dsh-adapter/execution-host.ts` 读，非空时信息栏「会话」组多一行「执行主机」；与时间线一样在
  `plugin-manager/changed` 时重读，关掉 bundle 后这一行随之消失。
- **其余**：loaded-context 的 `systemUpdates` 给空列表；`/update` 只在注册表里当前 Node 满足
  `engines.node` 的版本中选引擎目标，Node 24.22.3 以下的用户停在 0.2.2-rc.5。exec-host 改名、
  会话面板 activities、Office→Document 改名、`working-directory-context` 拆分与
  `apply_patch` 默认开启都不涉及 TUI 代码。
- **Windows 上的宿主契约**：`verify-host-contract.ts` 第 4 节依赖 POSIX 的 `dsh` 链接，Windows
  上只能跳过该节运行；完整检查在 Linux CI 上跑。

## 0.2.2-rc.5 适配接缝

- **rc.4 的拒答错误码**：`dsh-llm` 为 DeepSeek 的 `refusal` 停止原因新增 `CONTENT_REFUSED`
  finish code（原先报 `MALFORMED_RESPONSE`）。TUI 只按 `turn/end` 的 `reason.kind` 判定
  失败并原样呈现宿主错误，不按 finish code 分类，因此没有代码改动。
- **搜索默认改为按路由选择**：`dsh-base` 不再固定 `web.searchProvider`，`dsh-web` 在未配置
  时按模型请求的路由挑选——`deepseek-official` / `deepseek-account` 路由走 Messages 搜索
  （`web-search-deepseek`，不按次计费），其他路由与模型请求之外走 Search API。TUI 不实现
  选择逻辑，只在 `/settings` 的 Web search 分区把「未设置」呈现为 `Automatic` 并写回清空；
  两条路由的密钥控件按实际引用去重展开，固定 `searchApiKeyEnv` 的用户仍有写入 Search API
  密钥的入口。是否提供 `Automatic` 由 `settings.describe()` 透传的 `base` 层决定：下层组合
  仍固定 provider 时（旧验证线的 `dsh-base` 或部署自带的 base 层补丁）不提供，与官方 Web
  菜单一致；用户 profile 补丁只写用户层，选中 `Automatic` 即可清掉该覆盖。
- **`dsh-web` 的 `WebSearchRequest.llmProvider`**：宿主内部的路由提示。TUI 经工具与 channel
  使用搜索，不直接调用 `ctx.web.search`，不读取该字段。
- **快照**：`dsh` / `dsh-app-boot` / `dsh-web-app` 的 lib 与 patch 与 rc.3 逐字节相同，宿主
  复刻指纹不变；`dsh-base` 的 `cordis.patch.yml` 删掉一行 `searchProvider` 并重写注释，
  patch surface 快照随 rc.5 重新生成。`dsh-tool-cordis` 的 API 目录同步了两处 `web` 描述。

## 0.2.2-rc.3 适配接缝

- **版本列车重发，无新接缝**：发布代码与 rc.2 逐字节相同（74 个共有包的类型面 0 变化；
  仅 `dsh-tool-cordis` 的 API 目录多一条 `deepseekChatImport` 文档数据，`dsh-official-bundles`
  的安装清单多一个包）。`dsh` / `dsh-app-boot` / `dsh-base` / `dsh-web-app` 的 lib 与
  `cordis.patch.yml` 均未变化，因此宿主复刻指纹与 patch surface 内容不变，快照只随版本线
  重写版本字段。
- **新增 `@deepseek-ai/dsh-deepseek-chat-import`**：把 DeepSeek 官网对话导出导入为会话，由 web
  客户端与上传路由组成，只通过 official bundle 清单按需安装。它没有 TUI 入口，
  `TUI_EXPERIMENTAL_BUNDLES` 不收录；宿主没装它时 TUI 侧没有任何差异。

## 同会话模型路由

`channel/model-selection.ts` 为每个 live Agent 保留独立 selection；组装、请求与
模型变化提示监听器跨前台停放存活，在 Agent dispose 或 channel owner 释放时清理。
DSH 低于 `0.1.2-alpha.3` 的子代理从创建时的 AgentOptions 继承路由，不能兑现
同会话切换后的继承语义，因此 `/model` 明确拒绝并提示升级，不创建隐式分支。

## 0.1.7 适配接缝

`compat/shell.ts` 优先使用 `execute(resolve(spec)).result()`，旧 host 回落 `run`，
失败不重试执行。`compat/messages.ts` 读取 V4 嵌套消息及旧事件载荷，不改变持久化
序列与 call-ID。Agent 创建/恢复始终等待异步生命周期完成。

Loader 行只调度 TUI runtime：Host 加载完成后由 Cordis 子插件启动，避免 preset
诊断等待 Loader 时反过来等待自身。启动失败经终端清理路径非零退出；volatile
Config 仍由原 Loader 行拥有，runtime 的设置监听显式使用该 owner。

`compat/settings.ts` 在新 host 消费 Config 的 volatile 字段与 Loader 更新事件，
旧 host 保留 scope 注册/watch。新 host 的设置 namespace 使用 Config owner 的
Loader 行 ID；若实际 Config 缺少 volatile 字段，启动报错并提示更新 DSH、重装
profile 依赖（需 schemastery >= 3.18.3），不回落到不可编辑的设置页。
设置由 DSH 写入当前 profile 配置；TUI 不维护第二份
设置文件。历史 Session 转换及子会话 catalog 仍交给官方 format catalog。
