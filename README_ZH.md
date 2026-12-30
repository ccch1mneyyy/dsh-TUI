<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="docs/README.md">文档索引</a> · <a href="https://github.com/ccch1mneyyy/dsh-TUI/releases">下载安装</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/hero-zh-dark.webp">
    <img src="docs/assets/readme/hero-zh-light.webp" alt="dsh-TUI：让 DeepSeek Harness 在终端里更好用" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui"><img alt="npm" src="https://img.shields.io/npm/v/@deepseek-harness-tui/dsh-tui?style=flat-square&color=4b6fff&labelColor=263146"></a>
  <a href="https://github.com/ccch1mneyyy/dsh-TUI/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/ccch1mneyyy/dsh-TUI/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-4b6fff?style=flat-square&labelColor=263146"></a>
  <a href="https://github.com/ccch1mneyyy/dsh-TUI/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/ccch1mneyyy/dsh-TUI?style=flat-square&color=4b6fff&labelColor=263146"></a>
  <a href="https://www.npmjs.com/package/@deepseek-harness-tui/dsh-tui"><img alt="npm downloads" src="https://img.shields.io/npm/dm/@deepseek-harness-tui/dsh-tui?style=flat-square&color=4b6fff&labelColor=263146"></a>
  <img alt="官方收录" src="https://img.shields.io/badge/DeepSeek%20Harness%20官方公众号-收录-4b6fff?style=flat-square&labelColor=263146">
</p>

## 快速开始

- **Windows 一键安装（x64）**：从 [Releases](https://github.com/ccch1mneyyy/dsh-TUI/releases) 下载 `dsh-tui-setup-win-x64.exe` 双击运行——免管理员、全离线，内置 Node 与 DSH。
- **命令行安装**（当前 DSH 需 Node `^24.22.3 || >=26.13.1`，pnpm ≥10）：

```sh
npm install -g @deepseek-ai/dsh @deepseek-harness-tui/dsh-tui
dsh-tui   # 或短别名 dst
```

**DSH 未安装或启动不了时**，完整 npm 包仍可打开交互界面。用 `/kernel` 选择可用内核，或直接运行 `dsh-tui --backend codex`、`dsh-tui --backend claude`。各内核仍需自己的 CLI 或 SDK 和凭据。本地恢复模式不加载 profile 插件，不会把原提示词或 DSH 会话交给其他内核。DSH 不可用时，恢复 DSH 会话的请求和非交互 DSH 命令仍会报错退出。

**DSH 卡住或怀疑插件冲突**：运行 `dsh-tui --no-dsh --backend codex`。把 `--no-dsh` 放在第一个参数，本次交互启动就会跳过宿主探测、profile 安装、插件及其后端配置。省略 `--backend` 时可在界面用 `/kernel` 选择。不能与 `--backend dsh` 或 DSH 宿主参数混用。执行 `/restart` 或 `/kernel` 后仍保持隔离。从终端重新普通启动时，才会按原配置加载插件。

> **升级 DSH `0.4.0-rc.1` 前**，请备份 `<DSH_HOME>/storages/` 下的 `workspace.json` 和 `schedule.json`，共享该目录的进程请一起升级。首次启动会把这两个文件单向升级到 v3，DSH 0.3 无法读取升级后的文件。从 TUI 0.22 起，`/update` 跨过这一版本时会先询问。旧版更新器没有这一步。

DSH 0.4 下，`/preset chat` 支持日常对话、搜索和读取网页，`/preset minimal` 提供持久 Shell 和 `read_image`。两者都支持 `/compact`。恢复或分支 Chat 会话要求当前宿主提供可用的 Chat 预设。

启动后通过 `/auth`、`/provider` 登录账号（或配置 `DEEPSEEK_API_KEY`），有更新时输入 `/update` 一键对齐整套版本。详见 [安装与快速开始](docs/getting-started.md)。

> **Windows 安全提示**：Windows 默认 profile 策略为 `danger-full-access` 且免审批，操作敏感凭证或不可信仓库前请先收紧权限。详见 [权限与安全边界](docs/architecture.md#权限与安全边界)。

<br>

<h3 align="center">分屏工作台、分栏 Diff 与 Agent Teams</h3>

<p align="center">流式思考、双栏代码对比、<code>Ctrl+B</code> 可调宽侧栏（9 个内置面板，开启 DSH timeline 插件后另有任务时间线）、时间轴跳转、分段上下文条与实时 TPS 仪表，全部原生渲染在终端里。</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-workspace-zh-dark.webp">
    <img src="docs/assets/readme/f-workspace-zh-light.webp" alt="dsh-TUI 实机渲染分屏工作台：像素鲸鱼、流式思考、分栏 Diff、Agent Team 侧栏与状态栏" width="100%">
  </picture>
</p>

<br>

<h3 align="center">一套终端界面，连接多种编程内核</h3>

<p align="center"><code>/kernel</code> 随时切换 <strong>DSH</strong>、<strong>Claude</strong> 与 <strong>Codex</strong>，自带专属品牌主题与像素陪伴；<code>dsh-tui migrate</code> 只读无损导入多代理历史会话。</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-kernels-zh-dark.webp">
    <img src="docs/assets/readme/f-kernels-zh-light.webp" alt="dsh-TUI 三大内核实机渲染：DeepSeek 雾蓝、Claude 陶土橙、Codex 薰衣草紫与启动落地页" width="100%">
  </picture>
</p>

ACP agent 也共用这套界面：`acp-agy`、`acp-opencode`、`acp-gemini`、`acp-qwen`、`acp-pi`。先安装对应 CLI，再通过 `/kernel` 或 `dsh-tui --backend <id>` 选择；具体功能取决于 agent 声明的能力，Pi 使用社区 `pi-acp` 桥接。见 [ACP 架构与限制](docs/agent-backend-design.md#acp)。

agy 已打开会话中的 `/login` 可列出声明的登录方法，并通过主机凭据库保存 Gemini Key。无界面主机可用 `openAgyAuthentication` 在打开聊天会话前认证。首次 TUI 启动登录、Google 登录链接传往远程设备仍有边界，见 [Antigravity 登录](docs/agent-backend-design.md#antigravity-登录与主机入口)。

<br>

<h3 align="center">两族六套主题：雾蓝与樱</h3>

<p align="center"><code>/theme</code> 打开带实时预览的选择器。两族各有浅色、深色和 16 色 ANSI 回退，<code>auto</code> 跟随终端背景；在 <code>~/.dsh-tui/themes/</code> 放 JSON 文件即可自定义。</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/f-themes-zh-dark.webp">
    <img src="docs/assets/readme/f-themes-zh-light.webp" alt="dsh-TUI 樱族主题示意：后面是 pink-day，前面是 pink-night" width="100%">
  </picture>
</p>

<p align="center">
  <sub>详见：<a href="docs/claude-backend.md">Claude 后端</a> · <a href="docs/codex-backend.md">Codex 原生后端</a> · <a href="docs/migrate.md">会话迁移</a> · <a href="docs/agent-teams-design.md">Agent Teams</a> · <a href="docs/themes.md">主题系统</a></sub>
</p>

<br>

## 常用入口

| 入口 | 作用 |
| --- | --- |
| `dsh-tui` / `dst` · `dst -p "任务"` | 启动 TUI · 无界面自动化 CLI（[自动化 CLI](docs/cli.md)） |
| `dsh-tui 路径1 路径2 ...` | 以多个目录打开工作区（DSH 0.4+；同步该工作区的目录列表） |
| `dsh-tui update` · `doctor` · `safe` | 一键对齐版本 · 环境体检 · 只读诊断与救援 profile |
| `dsh-tui migrate [agent]` | 只读导入 Claude Code / Codex / OMP / zcode / Grok Build 对话 |
| `/model` `/kernel` `/resume` `/team` `/settings` | 模型与推理强度 · 切内核 · 统一会话管理（DSH 0.4+ 工作区内全文搜索）· Agent Teams · 设置 |
| `Ctrl+B` · `Ctrl+O` · `Ctrl+R` · `Esc×2` · `?` | 侧栏面板 · 展开详情 · 项目历史搜索 · 时间回溯 · 全部快捷键 |

在 DSH 0.4+ 宿主上，会话管理界面的输入框还会搜索当前已选工作区里的历史会话正文（标题、提问、回复、思考、工具调用与结果），并在行内高亮命中片段，首次建索引时会自动退避续查刷新；搜索严格限定在该工作区内，旧宿主与其他后端保持本地元数据筛选。

在 DSH 0.4+ 上，`/settings` 还提供独立的**辅助模型**页：统一管理宿主共享辅助模型、活跃任务槽（会话标题、时间线报告、翻译、自动审查及插件槽）与 TUI 会话回顾（Recap）的独立模型和推理强度。切换模型会在同一次保存中原子清空不兼容的推理强度，Recap 独立路由不会继承主会话的采样参数。DSH ≤0.3.0 仍可为 Recap 指定模型（隐藏 `auxiliary` 与宿主槽）；Claude / Codex 等非 DSH 后端不挂载该页、忽略其中的 DSH 路由。详见[配置参考](docs/configuration.md#辅助模型与会话回顾dsh-04)。

在 DSH 0.4+ 上，工作区持有一组有序目录（首项是主目录）。`dsh-tui 路径1 路径2 ...` 会把 `路径1` 作为主目录，并将工作区目录同步为恰好该列表（只传一个目录或不传目录则保留已有附加目录）；附加目录从会话首轮起即可用。目录参数必须是已存在目录：绝对路径、以 `~/`、`./`、`../` 开头或包含 `/` 或 `\` 且不含空白的参数按显式路径校验，不存在或不是目录会在启动前报错；其他不是已存在目录的参数（包括含空白的提示词句，如 `"fix src/index.ts"`）开始作为提示词，`--` 之后的全部内容作为字面提示词。可在会话管理界面的「管理目录」弹层或 `/workspace dirs` / `add-dir` / `remove-dir` 中管理；`/resume` 会把主目录相同的登记合并为一行，同时仍按会话自身的 `cwd` 保证每个会话只出现一次（若历史会话自身 `cwd` 恰为附加目录，它只在对应「仅历史」行出现一次，不会并入或重复到主工作区行）。旧宿主与非 DSH 后端仍让 `路径1` 作为工作目录生效，仅对忽略的附加目录给出提示，不阻塞启动。

在 DSH 0.4+ 上，`/team on` / `/team off` 还会在宿主提供 `agent-team` 设置命名空间时同步保存 `agent-team.defaultEnabled`，新根会话会沿用该选择；报告会注明「新会话将沿用此状态」，保存失败只记警告且不影响当前会话已生效的切换，旧宿主保持原有会话级文案。后台任务卡、`/jobs` 面板、状态栏悬停摘要与 `jobs-toast-*` 通知优先显示任务的人类可读 `description`，原始命令退到展开详情或次行（描述缺失或空白时回退 `label`）；前台 `attached` 任务在转入后台前不出现在名册与转录卡中。永久会话删除在 0.4+ 接入 `workspaceRegistry.deleteSession`（级联删除子代理/side 会话，经 `workspace/session-stop` 停止并释放运行中的句柄，同时清理每个被删会话的本地缓存、MRU 与 resume 目标），0.3 及更旧宿主继续回退本地日志删除。0.4+ 上普通取消仅在正在中断运行中回合且确有排队消息时经形状探测的 `Agent.wake()` 保持排队消息继续进入下一回合，`Esc` 仍会把队列停靠到停机 dock，外部 `keepInbox` 取消保持停放直到显式唤醒。

完整命令、Mermaid / LaTeX / Kitty 与 Sixel 图像渲染（无图形协议时对话缩略图自动回退为彩色半块字符）、通知与鼠标交互见 [交互与命令](docs/interaction.md) · [使用说明](docs/user-guide.md)。

## 插件生态

在 TUI 内直接安装与管理扩展（社区目录 [dsh-tui-ecosystem](https://github.com/dsh-tui-ecosystem)，开发见 [插件速览](docs/plugins.md) 与 [准入与开发指南](tui-profile/docs/plugin-admission-and-development.md)）：

```sh
/plugin install /path/to/repo
/plugin install https://github.com/exam/ple.git
/plugin install @scope/package@1.2.3
```

## 文档导航

| 主题 | 文档 |
| --- | --- |
| 上手与环境 | [安装与快速开始](docs/getting-started.md) · [VS Code](docs/vscode.md) · [会话迁移](docs/migrate.md) |
| 使用与定制 | [使用说明](docs/user-guide.md) · [交互与命令](docs/interaction.md) · [配置参考](docs/configuration.md) · [主题系统](docs/themes.md) |
| 多内核与 CLI | [Claude 后端](docs/claude-backend.md) · [Codex 后端](docs/codex-backend.md) · [自动化 CLI](docs/cli.md) |
| 架构与参与 | [架构与限制](docs/architecture.md) · [贡献指南](docs/contributing.md) · [路线图](docs/roadmap.md) · [全量文档索引](docs/README.md) |

## 官方收录

**DeepSeek Harness 官方负责人**推荐的首个社区插件，获官方公众号推文收录、入选 [dshfind](https://dshfind.com/ccch1mneyyy/dsh-TUI) 插件目录，并登上 [GitHub Trending](https://trendshift.io/repositories/146168) 日榜 #7（TypeScript）。

<div align="center">
  <table>
    <tr>
      <td align="center" valign="middle" width="50%">
        <img src="screenshots/wechat-official.png" alt="DeepSeek Harness 官方公众号推文收录 dsh-TUI" width="440">
      </td>
      <td align="center" valign="middle" width="50%">
        <a href="https://dshfind.com/ccch1mneyyy/dsh-TUI"><img src="https://dshfind.com/api/card/ccch1mneyyy/dsh-TUI?lang=zh" alt="dsh-TUI on dshfind" width="380"></a>
        <br><br>
        <a href="https://trendshift.io/repositories/146168" title="GitHub Trending 日榜 #7 · TypeScript"><img alt="Trendshift" src="https://trendshift.io/api/badge/trendshift/repositories/146168/daily?language=TypeScript"></a>
      </td>
    </tr>
  </table>
</div>

## 社区与致谢

- 欢迎加入生态组织 [dsh-tui-ecosystem](https://github.com/dsh-tui-ecosystem) 与交流群（参与前请阅 [行为准则](CODE_OF_CONDUCT.md)）；周边项目见 [友情链接](docs/links.md)。
- 像素鲸鱼 22 帧手绘原图与闲置动画移植自 [@lhh010](https://github.com/lhh010) 的 **[dsh-ui-whale](https://github.com/lhh010/dsh-ui-whale)**（BSD-3-Clause），感谢作者与灵感 🐋💜

| 微信交流 4 群（7 天更新，失效请走 QQ 群） | QQ 交流群（572549239） |
| :---: | :---: |
| <img src="screenshots/wechat-group.jpg" alt="dsh-TUI 社区交流 4 群微信群二维码" width="170"> | <img src="screenshots/qq-group.png" alt="dsh-TUI 社区交流群 QQ 群二维码" width="170"> |

## 维护团队与贡献者

<table>
  <tbody>
    <tr>
      <td align="center" width="150"><a href="https://github.com/ccch1mneyyy"><img src="https://github.com/ccch1mneyyy.png?size=160" width="84" height="84" alt="ccch1mneyyy"></a><br><a href="https://github.com/ccch1mneyyy"><b>ccch1mneyyy</b></a><br><sub>核心开发与维护</sub></td>
      <td align="center" width="150"><a href="https://github.com/CikeSeven"><img src="https://github.com/CikeSeven.png?size=160" width="84" height="84" alt="CikeSeven"></a><br><a href="https://github.com/CikeSeven"><b>CikeSeven / 柒月</b></a><br><sub>性能与稳定性</sub></td>
      <td align="center" width="150"><a href="https://github.com/T-Auto"><img src="https://github.com/T-Auto.png?size=160" width="84" height="84" alt="T-Auto"></a><br><a href="https://github.com/T-Auto"><b>T-Auto / 风雪</b></a><br><sub>架构与生态适配</sub></td>
      <td align="center" width="150"><a href="https://github.com/AdamPlatin123"><img src="https://github.com/AdamPlatin123.png?size=160" width="84" height="84" alt="AdamPlatin123"></a><br><a href="https://github.com/AdamPlatin123"><b>AdamPlatin123</b></a><br><sub>安全与交互体验</sub></td>
      <td align="center" width="150"><a href="https://github.com/Nagi-ovo"><img src="https://github.com/Nagi-ovo.png?size=160" width="84" height="84" alt="Nagi-ovo"></a><br><a href="https://github.com/Nagi-ovo"><b>Nagi-ovo</b></a><br><sub>测试基建与终端渲染</sub></td>
    </tr>
  </tbody>
</table>

<sub>※ 排名不分先后</sub>

[![Contributors](https://contrib.rocks/image?repo=ccch1mneyyy/dsh-TUI)](https://github.com/ccch1mneyyy/dsh-TUI)

<!-- star-history:start -->
[![Star History](https://raw.githubusercontent.com/ccch1mneyyy/dsh-TUI/bot-star-history/assets/star-history/star-history.png)](https://star-history.com/#ccch1mneyyy/dsh-TUI&Date)
<!-- star-history:end -->

## License

[MIT](LICENSE)
