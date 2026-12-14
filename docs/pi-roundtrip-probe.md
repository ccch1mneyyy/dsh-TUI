# Pi ACP 往返测量

[English](pi-roundtrip-probe.en.md)

`scripts/verify-pi-roundtrip.mjs` 是 Linux、Node 24+ 的独立测量脚本，只使用
Node 内置模块。它不安装软件。真实模式要求操作者明确提供已安装程序的绝对路径。

## 三种范围

| 模式 | 实际启动 | 能证明的范围 |
| --- | --- | --- |
| `--self-check` | 生成的 ACP bridge 和生成的假 Pi | 脚本、管道、假会话文件、循环取消及 HTTP SSE fixture 的自检 |
| `--mode fake-pi` | 已安装的 pi-acp 和生成的假 Pi | 该版本 pi-acp 与脚本所描述的 Pi RPC 生命周期是否兼容 |
| `--mode loopback` | 已安装的 pi-acp、已安装的 Pi、本地 HTTP provider | 这些具体版本在当前 Linux 环境中的文字、持久化和取消往返 |

脚本使用自己的 ACP 客户端，不经过 DSH 的 `AcpConnection`、`AcpTranslator`
或 App。任何模式的 PASS 都不能证明 DSH 的 `AgentEvent` 配对结算、工具展示或
完整界面验收通过。自检 PASS 也不能代替两种真实模式，更不能代表 proot 或 arm64
实测。外部模型、真实登录、工具调用、审批和 MCP 不在本脚本范围内。

## 命令

在仓库根目录执行。路径仅为占位示例，请替换成当前机器上已安装程序的真实路径。
不要把 shell 命令串、`npx` 或包安装器作为入口。

```sh
node scripts/verify-pi-roundtrip.mjs --self-check

node scripts/verify-pi-roundtrip.mjs --mode fake-pi \
  --adapter-entry /absolute/pi-acp/dist/index.js \
  --report /absolute/new-fake-pi-report.json

node scripts/verify-pi-roundtrip.mjs --mode loopback \
  --adapter-entry /absolute/pi-acp/dist/index.js \
  --pi-command /absolute/bin/pi \
  --report /absolute/new-loopback-report.json
```

`--adapter-entry` 必须是 Node 可执行的 JS 入口，`--pi-command` 必须是可执行文件。
脚本记录其 realpath、文件 SHA256、最近的 `package.json` 名称与版本；这些元数据
不等于对整个安装目录的完整性证明。`--report` 要求不存在的绝对路径，按 `0600`
独占创建；JSON 同时写到 stdout。失败退出码为 1。可用 `--timeout-ms 30000`
设置每个协议等待上限，接受 1000–60000 毫秒。

## 测量顺序

1. `initialize` 后确认声明了加载和列举能力，`session/new` 建立新会话。
2. 依次发送两轮含中文、emoji 的文字；逐轮确认完整回复与 `end_turn`。
3. `session/list` 有界翻页，确认新会话及其 cwd。若声明了 `session/close`，调用它。
4. 结束第一个进程组；重新启动 adapter 后 `session/load`，核对两轮用户文字与
   助手文字各回放一次，再提交一轮。
5. 提交一个保持未完成的请求；确认收到输出。loopback 模式还必须实际观察到尚未
   关闭的 provider HTTP 请求，才发送 `session/cancel`。随后确认 `cancelled`
   及该 HTTP 请求关闭，再发一轮普通请求。
6. 结束进程组，核对精确的五个 prompt，额外请求或隐式重发均失败。

假 Pi 对每轮发送 `agent_start`、消息事件、`agent_end`、`agent_settled`。
`prompt` 的 `started` 确认和 `agent_end` 都不代表最终完成；自检 bridge 只在
`agent_settled` 后结束 ACP prompt，trace 同时核对五轮完整生命周期。
回放检查采用下面锁定版本每个文字消息一个 chunk 的实际输出形状；它不是对任意
ACP agent 分块方式的通用等价性判定。

## 隔离及清理

脚本在临时目录建立全新的 HOME、Pi profile、cwd 和 TMPDIR，只传递明确列出的
环境变量，不复制真实凭据、profile、代理或 `NODE_OPTIONS`。loopback 模式写入
合成模型及仅用于本地请求的测试 key；HTTP server 只监听 `127.0.0.1` 的随机端口。
`PI_OFFLINE=1` 和 `PI_SKIP_VERSION_CHECK=1` 抑制对应的上游辅助网络检查；这不是
OS 网络沙箱。所提供的程序仍在当前用户权限下运行，应使用可信安装。

每次启动使用独立进程组。正常 stdin EOF 后最多等待 5 秒，再向本次进程组发送
SIGTERM、最多等待 2 秒，必要时 SIGKILL 后再等 2 秒。强制清理不会被记作正常
关闭通过。报告包含有界 stderr 尾迹和合成协议流，供区分启动、协议、回放及
取消失败；不枚举整份环境变量。正常路径最后删除本次临时目录。

## 源码依据与已知边界

fixture 根据以下锁定源码建立，并不自动跟随已安装版本变化：

- [pi-acp `0f7cafcf` 的 Pi RPC 进程封装](https://github.com/svkozak/pi-acp/blob/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1/src/pi-rpc/process.ts)
- [pi-acp 会话生命周期](https://github.com/svkozak/pi-acp/blob/0f7cafcf761949d6b9a5d2d8e9a4d90a279066f1/src/acp/session.ts)
- [Pi `3a1c523d` RPC 文档](https://github.com/earendil-works/pi/blob/3a1c523d46ffe8c2b1fa9287c6f845ca067c2eaf/packages/coding-agent/docs/rpc.md)

执行者应分别保存每种模式的报告。未执行的模式写 `NOT_RUN`，不从其他模式推导
通过。session close 未声明时该项写 `NOT_RUN`，其余必需能力缺失则整次失败。
本脚本不自动重新发送失败请求，也不尝试登录、切换协议或修复安装环境。
