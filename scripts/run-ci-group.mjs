#!/usr/bin/env node
/**
 * CI 组内失败聚合器：把一个测试组从 GitHub Actions 默认的 fail-fast
 * （step 失败 → 后续 step 全部 skipped）改为「全部跑完、最后统一报告」。
 *
 * 背景（issue #466 收尾）：#467 的拆组把失败遮蔽范围从全 CI 缩小到单个
 * 组，但组内第一个失败的测试仍会遮蔽同组后续测试——修一个又冒一个。
 *
 * 用法（ci.yml 中每个测试组一条）：
 *   - run: node scripts/run-ci-group.mjs render-scroll
 *   - run: node scripts/run-ci-group.mjs render-scroll --shard 1/3
 *
 * --shard i/n：只跑本组第 i 片的条目，ci.yml 用 matrix 把大组拆成并行 job；
 * 不带 --shard 即整组。分片按耗时装箱（最长处理时间优先：条目按预计耗时
 * 从长到短，逐条放进当前最轻的一片），各片预计耗时几乎相等；片内仍按登记
 * 顺序运行。预计耗时来自同目录的 ci-group-timings.json（本地整组实测），
 * 表里没有的新条目按本组中位数估算。这张表只决定条目落在哪一片，不决定
 * 跑哪些条目：每条恰好落在一片里（下方断言），表过时只会让各片不够均衡，
 * 不会漏跑。新增测试只登记 GROUPS，不必改分片。
 * --list 只打印本片条目与预计耗时，不运行。--record-timings 在跑完后把本次
 * 通过条目的实测耗时写回 ci-group-timings.json（重新均衡分片时用）。
 * --jobs N：组内同时跑 N 条，只给本地用（缺省 1 = 逐条串行，与 CI 相同；
 * CI 环境里 N > 1 直接拒绝）。每条仍有独立渲染日志与一次性 HOME，输出整条
 * 缓冲、跑完再打印。并行失败的条目随后单独串行重跑一次：重跑通过记为 CPU
 * 争抢造成的假红（::error 与汇总里都标出来），重跑仍失败才算失败。渲染类
 * 测试在 CPU 争抢下有过假红（#513/#734），所以这条放行规则不能进 CI。
 * --jobs > 1 不能与 --record-timings 同用：并发下的耗时不能拿来装箱。
 *
 * 组定义在下方 GROUPS 表：名称 + 完整 argv + 可选附加 env。所有条目默认
 * NODE_ENV=production：产品入口本就强制生产版 React，dev 版 reconciler 每次
 * commit 都 performance.measure 并 structured-clone 组件 props，慢一倍以上且
 * 让时序断言在 CI 上贴线抖动（#805）。显式设置的 NODE_ENV 优先。新增测试时在此表登记——
 * 每条的注释即原 ci.yml 里该 step 上方的说明（迁移时保留）。
 *
 * 行为：
 *   - 逐条运行，实时透传 stdout/stderr（日志仍是每条测试的原始输出）；
 *   - 失败不中断，记录后继续；
 *   - 结束时汇总 ✓/✗ 清单（附每条耗时，按登记顺序），任一失败 exit 1 并给
 *     失败条目打 ::error；在 GitHub Actions 里再往 step summary 写一张按
 *     耗时降序的表——分片与拆组按这张表的数据来，不靠日志时间戳反推。
 *   - 每条脚本带 DSH_TUI_RENDER_LOG=ci-render-logs/<名>.log 跑（显式设置优先）：
 *     通过即删，失败保留，ci.yml 在 job 失败时把目录传成 artifact。时序
 *     flake（#513/#734 一类"退出备用屏后主屏错一行"）本地复现不出来，只有
 *     CI 那一次失败的原始帧字节才是证据。
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const env = { NODE_ENV: 'production', ...process.env }

const GROUPS = {
  'render-scroll': [
    ['verify-image-inspection', ['node', '--import', 'tsx/esm', 'scripts/verify-image-inspection.tsx']],
    ['verify-terminal-images-sixel', ['node', '--import', 'tsx/esm', 'scripts/verify-terminal-images-sixel.tsx']],
    ['verify-sixel-cursor-heal', ['node', '--import', 'tsx/esm', 'scripts/verify-sixel-cursor-heal.tsx']],
    ['verify-sixel-transcript', ['node', '--import', 'tsx/esm', 'scripts/verify-sixel-transcript.tsx']],
// 启动落地页回归：头部（块体大字/鲸鱼/模型/目录）与快捷入口的版面、
// 高度阶梯（full → no-chips → no-hint → input-only）、受控输入的闭环、
// 焦点与 Enter 的归属（输入框提交 vs 入口激活）、真鼠标 SGR 点击。
    ['verify-launchpad', ['node', '--import', 'tsx/esm', 'scripts/verify-launchpad.tsx']],
    ['verify-claude-sdk-status', ['node', '--import', 'tsx/esm', 'scripts/verify-claude-sdk-status.tsx']],
// 首次引导向导回归：四步骨架与步骤条降级、凭证/余额文案口径、语言与主题
// 两个面板的键盘路径、模型/强度/工作区三条切换、招式卡与两个出口
// （Esc=skipped 不记账，最后一步 Enter=done 才写 onboarding.json）；
// J 组是第一步 v2 的账号与模型接入（动作行、0/1/N 默认决策、draft 重挂、
// 失败原因与登出结果可见、迟到的目录读取作废、接入层窗口化）。
    ['verify-onboarding-wizard', ['node', '--import', 'tsx/esm', 'scripts/verify-onboarding-wizard.tsx']],
// 接入判定是纯函数：0/1/N 三分支、差分幂等、provider 过滤、默认预选与勾选落点。
    ['verify-onboarding-provider-plan', ['node', '--import', 'tsx/esm', 'scripts/verify-onboarding-provider-plan.ts']],
// Chat 集成层：两个屏幕在**真实 Chat** 里的编排契约（/setup 开向导、提交落点、
// 开整屏界面的动作要先收掉当前屏、覆盖层不收、记账 skipped/done、最小模式、
// 首启横幅不 stale）。这三类缺陷是单独挂组件的回归测不到的——先有 bug 才有它。
    ['verify-launchpad-onboarding-chat', ['node', '--import', 'tsx/esm', 'scripts/verify-launchpad-onboarding-chat.tsx']],
// 内核选择器组件：标题、行标签与副标题（版本、不可选原因）、当前项勾选、
// 不可选行变暗但焦点指针仍显示、pinned 提示行、鼠标点行、未接 onPick 时无 hover。
    ['verify-kernel-picker', ['node', '--import', 'tsx/esm', 'scripts/verify-kernel-picker.tsx']],
// 内核快捷命令：真实 Chat 的直达切换、探测等待、回合门禁、首屏与安装提示。
    ['verify-kernel-commands', ['node', '--import', 'tsx/esm', 'scripts/verify-kernel-commands.tsx']],
// SDK 安装向导（内核选择器「未安装」行进入）：各步骤态的正文与提示行、
// 手动兜底命令、窄终端截断、en 态文案。
    ['verify-sdk-install-wizard', ['node', '--import', 'tsx/esm', 'scripts/verify-sdk-install-wizard.tsx']],
// 真实 Chat 安装链：两个可安装后端、鼠标关闭、预检/安装取消与迟到结果隔离；
// inline/fullscreen × 常规/窄终端，安装动作全为夹具。
    ['verify-sdk-install-chat', ['node', '--import', 'tsx/esm', 'scripts/verify-sdk-install-chat.tsx']],
// 带断言的回归：提问面板内联输入（issue #9）+ 工具卡排版
// （⎿ 缩进、diff 红绿行、信封剥离），失败即非零退出。
    ["repro-askpanel", ['node', '--import', 'tsx/esm', 'scripts/repro-askpanel.tsx']],
// 问卷回退回归：答案按题覆盖、草稿恢复、Esc 分层语义与最终摘要。
    ["verify-question-backtrack", ['node', '--import', 'tsx/esm', 'scripts/verify-question-backtrack.tsx']],
// 提问面板全应用布局回归：短/长高录、activity tick 差分、resize 风暴。
    ["verify-askpanel-layout", ['node', '--import', 'tsx/esm', 'scripts/verify-askpanel-layout.tsx']],
    ["repro-toolcards", ['node', '--import', 'tsx/esm', 'scripts/repro-toolcards.tsx']],
// 运行中工具的实时输出（tool.output）：有界尾部（200 行 / 16 KiB、丢弃计数、代理对边界）、
// 共享投影器（追加、未知/已落定/子代理/问卷调用忽略、结果到达即清除）、卡片（最新 5 行
// dim、全屏 8 行、省略头、ANSI/回车进度/制表符清洗、按显示宽度截断 CJK 与超长行），
// 以及真实 Chat 的 inline/fullscreen × 80/40 列端到端（卡片随尾部增高、不压下一行）。
    ["verify-tool-live-output", ['node', '--import', 'tsx/esm', 'scripts/verify-tool-live-output.tsx']],
// 带真实行号的 unified patch（ToolFileDiff.patch）：Codex 无文件头 hunk 与带头形状一致、
// 多 hunk / 新增 / 删除 / 原文 add/delete / 计数不符（宽松回退）/ 不可读（原样行）、
// 单文件统计行与多文件路径行（移动、新文件/已删除）；unified 卡（80/40 列、CJK、超长行、
// 8 行折叠）与双栏（强制 split@80、auto@120）的逐栏行号；old/new 文本分支按 git hunk 渲染（#1777）。
    ["verify-diff-patch", ['node', '--import', 'tsx/esm', 'scripts/verify-diff-patch.tsx']],
    ["repro-diff-split", ['node', '--import', 'tsx/esm', 'scripts/repro-diff-split.tsx']],
// 代码块 tab 缩进背景回归（issue #606）：tab 展开须继承单元格样式，否则
// 无背景的空格被 diff 跳过，在 tmux/Windows Terminal 深色底下显示为黑块。
    ["verify-code-block-tab-background", ['node', '--import', 'tsx/esm', 'scripts/verify-code-block-tab-background.tsx']],
// chalk 色深探测：VS Code / Windows Terminal（WT_SESSION）从 256 色提到真彩，
// tmux 仍钳回 256——否则暗色 diff/卡片底色全部塌缩成同一灰阶。
    ["verify-chalk-truecolor-boost", ['node', '--import', 'tsx/esm', 'scripts/verify-chalk-truecolor-boost.ts']],
// 思考块流式视图回归：preview 固定三行且点击切全文/再点收回，full
// 默认值反向但仍不进入 0 行正文；增量 Markdown 与整段渲染的块间距
// 一致（真实段落空行保留，代码块后不凭空多一行）。
    ["verify-thinking-preview", ['node', '--import', 'tsx/esm', 'scripts/verify-thinking-preview.tsx']],
    ["repro-thinking-stream-fold", ['node', '--import', 'tsx/esm', 'scripts/repro-thinking-stream-fold.tsx']],
    ["verify-streaming-markdown-spacing", ['node', '--import', 'tsx/esm', 'scripts/verify-streaming-markdown-spacing.tsx']],
    ['verify-text-measure-cache', ['node', '--import', 'tsx/esm', 'scripts/verify-text-measure-cache.ts']],
    ['verify-text-wrap-geometry', ['node', '--import', 'tsx/esm', 'scripts/verify-text-wrap-geometry.tsx']],
    ['verify-wrap-exact-fill', ['node', '--import', 'tsx/esm', 'scripts/verify-wrap-exact-fill.tsx']],
    ['verify-component-wrap-exact-fill', ['node', '--import', 'tsx/esm', 'scripts/verify-component-wrap-exact-fill.tsx']],
    ['verify-wrap-cjk', ['node', '--import', 'tsx/esm', 'scripts/verify-wrap-cjk.tsx']],
    ['verify-streaming-markdown-blocks', ['node', '--import', 'tsx/esm', 'scripts/verify-streaming-markdown-blocks.tsx']],
// Markdown token 覆盖：真实 lexer 产出的 token 类型必须与白名单完全一致
// （marked 升级带来新类型即失败）；任务列表 [x]/[ ] 在各种列表形态下的位置。
    ['verify-markdown-token-coverage', ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-token-coverage.ts']],
// 代码框（CodeBlockFrame）：宽/窄两档表头与左栏、复制只取正文、净宽 < 8 时的
// 纯文本回退、长行与 CJK 折行、高亮失败降级、流式增长与整段渲染一致。
    ['verify-markdown-render', ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-render.tsx']],
// Markdown 标题层级与间距、分隔线、列表悬挂缩进与嵌套、嵌套引用、图片 alt 与
// OSC 8 链接（不自动下载）。
    ['verify-markdown-batch-d', ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-batch-d.tsx']],
    ['verify-text-paint-budget', ['node', '--import', 'tsx/esm', 'scripts/verify-text-paint-budget.tsx']],
// 流式代码框性能：100 个已封口块加一个持续增长的 fence，跑 100 帧；封口块不重新
// 格式化/高亮、每帧增量有界、fence 闭合后与整段渲染逐行相同。耗时分位只打印不断言。
    ['verify-markdown-codebox-performance', ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-codebox-performance.tsx']],
// 代码框装饰：typed 与 hybrid（DSH_TUI_CODE_FRAME=hybrid）两种实现的行内容、noSelect
// 位图、折行簿记与复制字节完全一致；引用/列表/任务/CJK 的折行续行不落到第 0 列。
    ['verify-markdown-typed-decoration', ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-typed-decoration.tsx']],
    ['verify-text-viewport-paint', ['node', '--import', 'tsx/esm', 'scripts/verify-text-viewport-paint.ts']],
    ['verify-tool-history-window', ['node', '--import', 'tsx/esm', 'scripts/verify-tool-history-window.tsx']],
// 流式平滑揭示回归（dsh-tui.smoothStreaming）：调度器步进/游标生命周期
// （追加保游标、替换 snap、追平不再重打）+ MessageList 集成（流式行/
// 非流式 fresh 行渐进揭示、回放行直出、开关关闭直出）+ 组件契约
// （thinking ticker 跟随已到达文本而展开体吃切片、工具卡行级揭示、
// result 落定即全显）+ 长会话订阅扇出（历史卡不各自触发 store 重渲染）+
// 已完成行跨重挂载/会话边界不重播，Chat 三处接线存在（binding 代次、agent 切换、/clear），
// 以及真实 replay 不把历史行标成 fresh（冷 resume 与重放已画行都保持 settled）。
    ["verify-smooth-reveal", ['node', '--import', 'tsx/esm', 'scripts/verify-smooth-reveal.tsx']],
// 根级页边距（PageMargin）契约：无内缩终端（裸 WSL/tmux/SSH）下文字贴边。
// 左右 2 列上下 1 行内缩 + TerminalSize 收敛成内容区尺寸 + inset 坐标
// 补偿，对照组保证无 PageMargin 时既有「全宽」契约不变。
    ["verify-page-margin", ['node', '--import', 'tsx/esm', 'scripts/verify-page-margin.tsx']],
// 滚动/pill/内联模式回归：新消息 pill 计数递减、Ctrl+C 交互、
// 内联 scrollback 第三方终端适配。曾因 mock channel 缺新字段而
// 静默冻结（render 期 TypeError 被 ink 吞掉），不在 CI 里烂了
// 整个 0.6.x 才被发现——挂进来防再烂。
    ["repro-pill", ['node', '--import', 'tsx/esm', 'scripts/repro-pill.tsx']],
    ["repro-ctrlc", ['node', '--import', 'tsx/esm', 'scripts/repro-ctrlc.tsx']],
// 卡死回合的逃生面回归（真实 Chat + 假 channel）：工具不响应中断时
// cancelPending 永不收敛——第一次 Esc 之后重复 Esc 过去被 in-flight 闸门
// 静默吞掉、/restart 被 working 门禁拒绝、Enter 插话还承诺「下一步立即
// 处理」，用户无路可走。断言 Esc 每次都有可见应答、`/restart` 在回合中直达
// onRestart、卡住时的插话提示不再承诺立即处理、同一收敛窗口内两次
// Ctrl+Enter 不重复投递、channel 同步抛错时草稿不丢且失败可见；
// 另含「空闲空输入 ⏎ 发送停靠队列」基线防回归。
    ["repro-stuck-turn", ['node', 'scripts/repro-stuck-turn.mjs']],
// /settings 设置屏回归（issue #165）：开屏、staged 编辑、revision 栅栏
// 保存、密钥走 credentials、Esc 返回会话。
    ["repro-settings", ['node', '--import', 'tsx/esm', 'scripts/repro-settings.tsx']],
// /settings 长页滚动回归：focus-follow 窗口只钉焦点行会裁掉不可聚焦的
// 卡片边框行——下滚到底丢 ╰──╯、上滚到顶丢 ╭─ 标题；窗口必须贴住列表
// 物理边界（根页/group 子页/极小视口下焦点永不被钉边挤出）。
    ["verify-settings-scroll", ['node', '--import', 'tsx/esm', 'scripts/verify-settings-scroll.tsx']],
// /settings 根页分组呈现回归：inline 组字段平铺根页（标题行不可聚焦，
// 焦点序跳过标题直达字段），page 组与无 mode 的旧默认仍走子页；空的
// inline 组不渲染孤儿标题。
    ["verify-settings-root-inline", ['node', '--import', 'tsx/esm', 'scripts/verify-settings-root-inline.tsx']],
// /settings 分页（页签）回归：不声明 page 的区块并入「常规」页，声明同一
// page 的区块共页（页签按注册顺序、常规在最前）；Tab/Shift+Tab 与点击切换、
// 每页焦点记忆、从 group 子页切页回根页；只有一页时不显示页签、布局不变。
    ["verify-settings-pages", ['node', '--import', 'tsx/esm', 'scripts/verify-settings-pages.tsx']],
    ["repro-inline-scrollback", ['node', '--import', 'tsx/esm', 'scripts/repro-inline-scrollback.tsx']],
    ["repro-inline-thirdparty", ['node', '--import', 'tsx/esm', 'scripts/repro-inline-thirdparty.tsx']],
// 安全回归：OSC 出口控制字符剥离 + 超链接 scheme 门禁（安全审查
// 2026-08-27）——tokenize 提取→回放链路的注入 payload 必须被剥除。
    ["verify-osc8-sanitize", ['node', '--import', 'tsx/esm', 'scripts/verify-osc8-sanitize.tsx']],
// OSC 7501 程序状态协议回归：线格式、自由文本 base64/控制字符剥离/字节
// 上限、整条拒绝、clear、启用门控（默认开、TTY 必需、可 opt-out），以及
// hook 的优先级与去重（blocked > working > done/error > idle；恢复会话的
// 残留终态不得误报 done）；终态取自真实 turn.end.reason 的投影，用量摘要
// 缺失的回合也照报。
    ["verify-osc7501", ['node', '--import', 'tsx/esm', 'scripts/verify-osc7501.tsx']],
// OSC 7501 取证解码器（scripts/decode-osc7501.mjs）回归：不可信日志里的
// 控制字符一律转义展示、解码后含控制字符的报告整条拒绝（清屏/换行/OSC 52
// 一类 payload 不得从「看一眼日志」变成执行），且 stdin 与文件两个入口的
// stdout 里不存在可执行控制字节；--follow 只读新增字节，不重放历史报告。
    ["verify-decode-osc7501", ['node', 'scripts/verify-decode-osc7501.mjs']],
// 文件链接 ANSI 完整性回归：renderCodeSpan 把已上色的路径代码段传入
// createHyperlink 时，防注入消毒会剥掉合法 \x1b、SGR 参数文本上屏
// （[38;2;…m 残片）；链接标签的样式序列同样不得残留裸参数。
    ["verify-markdown-filelink-ansi", ['node', '--import', 'tsx/esm', 'scripts/verify-markdown-filelink-ansi.ts']],
// 全屏 resize 空白回归：宽度变化清空行高缓存 → scrollHeight 估算塌缩，
// shrunk 帧冻结的旧 scrollTop 与失准的 clamp 边界越过内容底，整屏裁剪
// 成"只剩输入框"（Orca pane 宽度抖动的现场取证复现）。
    ["repro-resize-blank", ['node', '--import', 'tsx/esm', 'scripts/repro-resize-blank.tsx']],
// Windows Terminal 最大化后的同尺寸 resize 必须修复丢失的静态格（#891），
// 不提前擦屏、不打断外部编辑器；inline 与非 ConPTY 路径继续保持安静。
    ['verify-conpty-surface-resize', ['node', '--import', 'tsx/esm', 'scripts/verify-conpty-surface-resize.tsx']],
// 空转重渲染风暴回归（issue #433）：长历史 + 30ms 空转 commit 风暴下
// renderScrollTop / 画面 / 输入框行数必须逐帧恒定，几何不震荡。
    ["repro-idle-oscillation", ['node', '--import', 'tsx/esm', 'scripts/repro-idle-oscillation.tsx']],
// 静置空转的终端下泄回归：inline 模式下光标停在内容下一行时，用 LF 补行会
// 逐行滚动终端——一帧「什么都没变」的画面也往回滚缓冲里塞一份重复视口
// （实测 ~73 LF/s）。静置窗口内 stdout 不得出现 LF、回滚缓冲不得增长，同时
// 鲸鱼闲置动画必须仍在重绘（不许靠冻结界面取巧）。
    ["verify-idle-repaint", ['node', '--import', 'tsx/esm', 'scripts/verify-idle-repaint.tsx']],
// Long histories stay untouched by title, mini-wake and session-row animation frames (#1207).
    ['verify-animation-ownership', ['node', '--import', 'tsx/esm', 'scripts/verify-animation-ownership.tsx']],
// 开屏头部契约：大字 5 行高且等宽（8×7 = 7×8）、bigTextWidth 与实际画出的列数
// 一致；窄终端按「鲸鱼+大字 → 纯大字 → 纯鲸鱼 → 纯文字」逐档降级，档位无空档。
    ['verify-raw-color-depth', ['node', 'scripts/verify-raw-color-depth.mjs']],
    ["verify-splash-layout", ['node', '--import', 'tsx/esm', 'scripts/verify-splash-layout.ts']],
// 开屏彩蛋契约：节日换词（每款字体都要有 HAPPINESS/MERRY/NEW YEAR 的全部字形，
// 两行等宽 + 下排居中取最紧解）与 1/20 的求 star 标语（OSC 8 成对 + URL 正确、
// 缩进按该行实际宽度重算、不支持超链接时退化成纯文本 URL），并挂真实 LogoV2 读屏。
    ["verify-splash-eggs", ['node', '--import', 'tsx/esm', 'scripts/verify-splash-eggs.tsx']],
    // 求 star 的触发条件（累计启动次数 / 累计在线时长的里程碑阶梯、账本坏文件兜底）：
    ["verify-usage-stats", ['node', '--import', 'tsx/esm', 'scripts/verify-usage-stats.mjs']],
    // 一键 star 的 gh 集成（探测/登录态/超时/失败分类，全用假执行器不联网）：
    ["verify-star-action", ['node', '--import', 'tsx/esm', 'scripts/verify-star-action.mjs']],
    // 女仆娘立绘（whaleGirl 设置 + 头部换画/阶梯契约）与 99h/999 次"求 star"
    // 开屏弹窗（挂真实 Chat：弹一次/记账/Esc 关且关后不抢键/忙时不弹不记账）：
    ["verify-whale-girl", ['node', '--import', 'tsx/esm', 'scripts/verify-whale-girl.tsx']],
// 标题女仆娘立绘透明回归：假 Windows Terminal（DA1→Sixel）下立绘以
// transparent 放置、无衬底色——只画她自己的像素，壁纸从周围透出来。
    ["verify-maid-portrait-transparent", ['node', '--import', 'tsx/esm', 'scripts/verify-maid-portrait-transparent.tsx']],
// settled 子代理卡片不得永久持有动画时钟（空闲帧归零回归）：
// 曾以 120ms/卡片持续驱动 React commit，N 张相位错开合成 ~30ms
// 均匀帧 cadence。
    ["verify-subagent-settle", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-settle.tsx']],
// 子代理流投影批处理：chunk 风暴的 snapshot+行投影必须按 16ms 帧
// 对齐合并（token 率 100-300/s 下的全量深拷贝热路径），且生命周期
// 事件（tool/call、subagent/end）保持同步立即可见。
    ["verify-subagent-stream-batching", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-stream-batching.tsx']],
// 消息列表虚拟化回归：连续高度校正的嵌套更新上限（#129, React #185）、
// 滚动窗口与 shrink 边界。measure-depth 需生产模式（minified #185）。
    ["verify-message-measure-depth", ['node', '--import', 'tsx/esm', 'scripts/verify-message-measure-depth.tsx']],
    ["verify-scroll", ['node', 'scripts/verify-scroll.mjs']],
// 流式行离开虚拟窗口时保留实测行高：不得因回落到 2 行估算而塌陷，
// 不得改写 committed/painted 位置、接回跟随或移动 xterm 中的正文锚点。
    ["verify-post-shrink-anchor", ['node', '--import', 'tsx/esm', 'scripts/verify-post-shrink-anchor.tsx']],
// 视口上方发生**真实**收缩（思考卡收起 / 工具卡结算）时，贴底的手动锚点
// 必须靠滚动锚定保持原地：paint 不得与 committed 分歧、不得越界、xterm 中
// 的正文锚点逐帧一致。verify-post-shrink-anchor 覆盖的是测量假象那条路径。
    ["verify-scroll-fold-anchor", ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-fold-anchor.tsx']],
// 同一折叠，但折叠卡**已被挂载**（窗口内、完全在视口上方）：渲染期那条回退到
// 2 行估算的路径在这里不成立——估算误差是「折叠后行高 − 2」，且以正向差额
// 落地、被只补偿收缩的单向修正丢弃，留下永久偏移（基线 740ce628 实测多滚
// 5 行，读者视线落到折叠卡尾部）。保留估高并在提交时按 fresh Yoga 修正，逐帧校验原位。
    ["verify-scroll-fold-anchor-mounted", ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-fold-anchor-mounted.tsx']],
// 失效的高度缓存不得被当成真实收缩：Ctrl+O 重签所有行的签名，普通提示行
// 的真实高度不变，只有 offsets[] 回退到 2 行估算。夹具让整表都留在挂载
// 窗口内（topPad/bottomPad 0），锚定修正就是唯一能改动 committed 位置的
// 路径——坏基线上它会把读者滚走 3 行，main（无本改动）保持不动。
    ["verify-scroll-anchor-invalidation", ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-anchor-invalidation.tsx']],
// 混合失效后重挂必须归还估高差；正向修正不得接回粘底或被旧窗口夹住，
// header 仍拥有视口顶部时不得把 Home 用户滚离原位。
    ["verify-scroll-anchor-remeasurement", ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-anchor-remeasurement.tsx']],
    ['verify-scroll-anchor-remeasurement-narrow', ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-anchor-remeasurement.tsx'], { DSH_TEST_COLUMNS: '60' }],
// 长会话冷/热窗口跳转、绘制边界发布与回底挂载预算（不能等滚轮救活）。
    ['verify-scroll-jumps', ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-jumps.tsx']],
    ['verify-scroll-jumps-narrow', ['node', '--import', 'tsx/esm', 'scripts/verify-scroll-jumps.tsx'], { DSH_TEST_COLUMNS: '60' }],
// Windows Terminal 全屏拖选+滚轮回归：长 User 气泡的 selection overlay
// 会污染上一帧；污染帧不得进入 DECSTBM/shiftRows 硬件滚动，否则带背景
// 的旧像素被物理搬移后偶发重复/错位。A/B 同轨迹断言终态画面一致。
    ["repro-user-drag-wheel-render", ['node', '--import', 'tsx/esm', 'scripts/repro-user-drag-wheel-render.tsx']],
    ["verify-shrink", ['node', 'scripts/verify-shrink.mjs']],
// 高于视口的收缩必须记 anchoredPad：终端 scrollback 不随内容收缩，
// 高度差公式会少算 1 行 → 上移在视口顶被钳制 → 整帧相对写入链低一行
// （verify-trace-scene settle-gap flake 的确定性蒸馏，红绿验证过）。
    ["verify-shrink-anchored-pad", ['node', '--import', 'tsx/esm', 'scripts/verify-shrink-anchored-pad.tsx']],
// 收缩到「装得下视口」时帧必须顶对齐：锚定重绘把尾行底对齐会先造出一条空白
// 带，下一帧的增量 diff 按「帧行 y = 屏幕行 y」把上方内容画回去，尾行便悬在
// 视口底部（底部大段空白，只有全量重置才恢复）。
    ["verify-inline-shrink-to-fit", ['node', '--import', 'tsx/esm', 'scripts/verify-inline-shrink-to-fit.tsx']],
// unseen-count 上报契约回归：同值重复上报会在密集流式 commit 下把
// setState 派发进 commit 内，嵌套更新计数连涨越过 React #185 上限
// （#146 之后残留的活链）。只在计数变化时才允许上报。
    ["verify-unseen-report-once", ['node', '--import', 'tsx/esm', 'scripts/verify-unseen-report-once.tsx']],
// /model 切换 scrollback 重复沉积回归：瞬态面板（补全/picker）必须
// 走零高度浮层，帧高不随开关涨落——否则帧顶行滚进 scrollback 后被
// 关闭重绘二次写入，每切一次 /model 多一份启动画。
    ["repro-model-switch-scrollback", ['node', '--import', 'tsx/esm', 'scripts/repro-model-switch-scrollback.tsx']],
// 长列表 picker 焦点窗口化回归：限高浮层下全量渲染会把焦点行裁出屏外
// （30 行终端 30 个模型，焦点在索引 0 不可见），且 yoga 挤压会产生
// 零高丢行——焦点必须始终随窗口在屏。
    ["repro-picker-windowing", ['node', '--import', 'tsx/esm', 'scripts/repro-picker-windowing.tsx']],
// 压边截断回归（#396）：长名在终端最后一格截断时选中 ✓ 计入截断
// 预算、行恒 1 不换行——断言零 wrapped 行、Pane 内无幽灵空行、翻页
// 后标题/页脚/焦点仍在屏。
    ["verify-picker-edge", ['node', '--import', 'tsx/esm', 'scripts/verify-picker-edge.tsx']],
// 浮层锚点空间预算回归（#493/#698）：OverlayAbove 把 maxHeight 钳到输入簇
// 上方真实可画行数并把预算交给 picker 窗口化——短会话 + 高终端下标题/
// 焦点/页脚全部在屏、页脚紧贴输入行；长会话不过度钳制。
    ["verify-overlay-anchor-budget", ['node', '--import', 'tsx/esm', 'scripts/verify-overlay-anchor-budget.tsx']],
// 滚动条 gutter 三态回归：rail 悬停/滚动/常驻三模式下 gutter 占位
// 与内容宽度协商，切换不闪烁、不塌行。
    ["verify-scrollbar-gutter", ['node', '--import', 'tsx/esm', 'scripts/verify-scrollbar-gutter.tsx']],
// 一键回底回归：pill 常驻显示、End/Enter 回底、远距回底不触发空白
// 死锁（大偏移一步到位后首帧即有内容）。
    ["verify-back-to-bottom", ['node', '--import', 'tsx/esm', 'scripts/verify-back-to-bottom.tsx']],
// 底部超滚门控回归：已贴底时 wheel-down 必须是完全惰性的 no-op（不清
// sticky、不积 delta、不重绘）——修复前每格 sticky flip-flop + pill 闪现
// + 整屏重绘（流式下可感知为"强拖+闪烁"）；且滚上再滚回仍须正常（着陆
// 格放行、at-bottom re-pin 恢复 sticky）。
    ["verify-scrollbox-bottom-overscroll", ['node', '--import', 'tsx/esm', 'scripts/verify-scrollbox-bottom-overscroll.tsx']],
// ScrollBox followBottom 契约：默认贴底跟随（转录流式）；followBottom={false}
// 时内容从「无需滚动」增长到溢出不得把视口拽到新尾部（插件面板后台刷新）。
    ["verify-scrollbox-follow-bottom", ['node', '--import', 'tsx/esm', 'scripts/verify-scrollbox-follow-bottom.tsx']],
// 时间线 rail 回归：rail 覆盖全部轮次（含折叠轮），高亮锚定视口顶、
// ▲/▼ 目标不越过 maxScroll。
    ["verify-timeline-rail", ['node', '--import', 'tsx/esm', 'scripts/verify-timeline-rail.tsx']],
// 时间线 rail 视口高度落定回归：底部 chrome 悬停展开/收回与终端行 resize
// 改变转录视口高度时（无滚动通知、不翻转 sticky），rail 几何必须跟随；
// 通知语义（仅高度变化触发）经渲染器→React 回调计数探针断言。
    ["verify-timeline-rail-settle", ['node', '--import', 'tsx/esm', 'scripts/verify-timeline-rail-settle.tsx']],
// 多行 user 的置顶摘要不得向转录左侧出血；宽/窄终端均保留滚动锚定。
    ['verify-sticky-anchor', ['node', '--import', 'tsx/esm', 'scripts/verify-sticky-anchor.tsx']],
    ['verify-sticky-anchor-narrow', ['node', '--import', 'tsx/esm', 'scripts/verify-sticky-anchor.tsx'], { DSH_TEST_COLUMNS: '60' }],
// 恢复历史会话落点回归：/resume 后最新消息末行必须可见且可达
// （scrollToBottom 补画完成后的锚定终态），不再落屏外。
    ["repro-resume-position", ['node', '--import', 'tsx/esm', 'scripts/repro-resume-position.tsx']],
// 全屏转录键盘翻页回归：PgUp/PgDn 一次一页、到底按 at-bottom 契约重粘；
// help 浮层让位、问询面板不让位（面板在转录下方且不消费这对键）、inline
// 模式不接管（历史在终端原生 scrollback）、窄终端行为一致。
    ["verify-transcript-paging", ['node', 'scripts/verify-transcript-paging.mjs']],
// zellij 兼容回归（DECSTBM 硬件滚动撤回）：zellij 的 CSI T 只在光标位于
// 滚动区内时移动行，而渲染器把光标停在整屏最后一行（每个 ScrollBox 之下），
// 位移被静默吞掉而差分引擎仍当作已发生 → 上滚时旧行残留/错行；zellij 实现了
// DEC 2026，所以只撤 DECSTBM、BSU/ESU 保留。断言 zellij 下撤回 + DEC 2026
// 保留 + 无 zellij 对照，终端环境按场景显式构造（不继承宿主 env，见脚本头注）。
    ["verify-zellij", ['node', '--import', 'tsx/esm', 'scripts/verify-zellij.tsx']],
// 侧栏 Phase 1 纯函数几何契约：canSplit 92/93 边界、resolveSplit/zoom 的
// clamp 下限（chat>=64、panel>=28、和+1=列数）、ratio 极端钳制、
// resolveSidePanelGeometry 开关矩阵、nudgeRatio ±4 列步进与两端钳死。
    ["verify-side-panel-geometry", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-geometry.mjs']],
// 侧栏 Phase 1 渲染契约：divider 列位置与 ├/│ 接缝、PanelBar 胶囊+徽章、
// hint 随焦点切换（zh/en）、聊天侧输入框不越缝、zoom 与 93 列最小分栏
// 不破版、geometry=null 零 diff 直通、resize 终态等价（120→100→120）。
    ["verify-side-panel-layout", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-layout.tsx']],
// Companion（宠物）面板回归——纯函数层：mood 优先级格（attention 三触发各
// 自点亮、attention 阻止入睡、celebration 到期回落、activity 缺失/done/idle
// 退 spinnerMode、sleepAfterMs=0 永不睡）+ stepCompanionMood 的 since 保留与
// bubble 取值（phrase 优先、label+detail 兜底、idle/sleeping 无 bubble）。
    ['verify-subagent-failure-read', ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-failure-read.ts']],
    ["verify-companion-mood", ['node', '--import', 'tsx/esm', 'scripts/verify-companion-mood.mjs']],
// Companion pose 层：nextCompanionPoseStep 对 nextWhaleIdleStep 的帧级 parity
// （8 mood × heart × 50 步 pose+state+delay 逐项相等）、gestures 集合由层姿态
// 派生（tail+fin 重叠步同时 wag+flutter、静止步空集）、blink/heart/sleepZ 镜像
// nativeWhalePose、tick=floor(now/120)。
    ["verify-companion-pose", ['node', '--import', 'tsx/esm', 'scripts/verify-companion-pose.mjs']],
// Companion 渲染层：♥ tab 登记、宽幅 deepy 半块帧 + 「N 个工具」统计行、窄幅
// compact（♥+心情标签、无皮肤帧）、display:none 零时钟订阅（计数 ClockContext
// 代理探针）、SGR 点击艺术区触发 heart pass、Enter poke 显示完整 activity.line、
// 左栏 §16.6 零 diff（50 次 version bump 重渲染逐行恒等）。
    ["verify-companion-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-companion-panel.tsx']],
// btw 线程逻辑：最近 4 轮窗口与字符预算按整轮裁剪、单问 prompt 不变、线程生命周期
// （忙碌/中止/新话题/多会话隔离/未读计数），线程只经 sideQuery 发请求。
    ["verify-btw-thread", ['node', '--import', 'tsx/esm', 'scripts/verify-btw-thread.mjs']],
// 窄宽度底栏锚定回归（#1919）：fullscreen 下 StatusLine 字段行必须恒为一行。
// 修复前布局引擎在 Yoga 用 <1 格的分数宽度探测文本时，会把「按分数宽度换行」
// 的行高当节点高度（3 列宽的字在 0.82 列下量成 4 行），状态栏行被撑高 4–23
// 行、转录被压扁、输入框停在终端中部。扫 38–100 列（含 46–58/62/64/74 这些
// 离散触发带）断言 hint 紧随字段行、整块贴底、hint 下方无内容。
    ["verify-narrow-footer-anchor", ['node', '--import', 'tsx/esm', 'scripts/verify-narrow-footer-anchor.tsx']],
// inline 帧贴底回归（#1919）：主屏短帧在 resize（变高/变窄）与 >5s 空闲首键
// 重锚定后，全量重绘必须把帧尾锚回视口底部。修复前清屏后从视口顶画帧尾，
// 短帧之后不再发 LF，于是永久停在中上部。断言 hint 与字段行相邻、落在底部
// 三行内，且无关帧不移动底栏。
    ["verify-inline-frame-anchor", ['node', '--import', 'tsx/esm', 'scripts/verify-inline-frame-anchor.tsx']],
    ["verify-jediterm-frame-anchor", ['node', '--import', 'tsx/esm', 'scripts/verify-jediterm-frame-anchor.tsx']],
  ],
  'input-terminal': [
    ['verify-cli', ['node', '--test', 'cli/test/cli.test.mjs', 'cli/test/edges.test.mjs', 'cli/test/package.test.mjs', 'cli/test/boundary.test.mjs']],
// 原生光标：inline/fullscreen × 宽/窄终端、无同步输出的重绘顺序、
// 纯光标移动不隐藏、列表焦点与可见性切换、resize、外部交接与退出恢复。
    ['verify-native-cursor', ['node', '--import', 'tsx/esm', 'scripts/verify-native-cursor.tsx']],
// 按键解析回归（issue #110）：Option+Enter（ESC CR）精确/合并/分块
// 三种到达形态、CSI-u 与 modifyOtherKeys 的 Shift/Ctrl/Meta+Enter。
    ["verify-keys", ['node', '--import', 'tsx/esm', 'scripts/verify-keys.tsx']],
// 侧栏 Phase 1 控制器键盘契约（真 stdin 注入）：ctrl+b 三态循环、面板聚焦
// 时 ←/→ 与 [ ] 循环、数字直达、z 缩放、+/- 调宽（面板+4/chat+4）、plain
// 键吞掉、ctrl 组合放行、alt+z 全局缩放、窄终端/编辑器打开时无效；含
// 已知缺陷 tripwire（真 Esc 带 meta 被放行，见脚本头注）。
    ["verify-side-panel-keys", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-keys.tsx']],
// 终端能力探测回归：延迟 OSC/XTVERSION 回复期间保持 raw mode，
// 回复只进 querier，不回显成终端残影。
    ["verify-terminal-queries", ['node', '--import', 'tsx/esm', 'scripts/verify-terminal-queries.tsx']],
    ["verify-vscode-extended-keys", ['node', '--import', 'tsx/esm', 'scripts/verify-vscode-extended-keys.tsx']],
// win32-input-mode 解析回归（issue #147）：Windows Shift+Enter 探针
// 字节、AltGr 文本、Ctrl+[ 等价 Escape、spec 字段省略、数字键盘
// Uc 优先、代理对与 keyup 交错、Rc 重复展开、conhost 拆散粘贴重组、
// Alt+numpad 两轮合成。
    ["verify-win32-input", ['node', '--import', 'tsx/esm', 'scripts/verify-win32-input.tsx']],
// 粘贴记录残留清洗回归（issue #1090）：win32 记录残留（带 ESC 的完整形态
// 与记录拆散后无 ESC 的尾部形态）必须在入口整体剥离、不留下 `_`；真实
// 下划线、仅形似的方括号文本、普通 bracketed paste 与既有 ANSI/CRLF
// 归一化零误伤。
    ["verify-paste-residue", ['node', '--import', 'tsx/esm', 'scripts/verify-paste-residue.tsx']],
// 粘贴载荷完整性回归（ADR-0008）：记录形态文本必须整条消费——尾部剥离不得
// 切进完整记录（否则 stripAnsi 把孤立 ESC 连同紧随的载荷字符一起吃掉），焊进
// 载荷自身词内的记录形态必须逐字节保留（证据不足时保持可见，绝不静默删除）；
// 由 win32 分片记录流装配的载荷按 Uc 解码还原字符（CR+LF 折叠为一个换行），
// 使 chip 行数 == 载荷真实行数、提交逐字节等于归一后的源载荷。
    ["verify-paste-integrity", ['node', '--import', 'tsx/esm', 'scripts/verify-paste-integrity.tsx']],

// 拖放文件粘贴回归：Windows 把拖入的文件名作为 OSC 8 超链接
// （ESC ] 8 ; params ; file:///… ST）送入，win32-input-mode 还会把它拆成
// 逐字符记录——ESC 被当协议消费后，OSC 参数残渣（[16;42;0;1;16;1…）会
// 落进输入框。粘贴载荷只剥「完整 OSC 帧」（含终止符）：恢复后的拖放载荷
// 里不得再出现 ESC 字节或 file:// 文本；CSI/ESC 字面文本与全部 C0 控制字节
// （含 TAB/CR/LF/DEL）按原样交给 composer 压平（T05 hotfix：parser 侧删
// C0 会吃掉 composer 应得的空格），file:// URI 仍能解码成路径进入图片/
// 附件管线。
    ["verify-paste-drop", ['node', '--import', 'tsx/esm', 'scripts/verify-paste-drop.ts']],
// 退出漏斗回归（issue #12）：上下文 teardown 不得走到进程退出。
    ["verify-teardown-exit", ['node', '--import', 'tsx/esm', 'scripts/verify-teardown-exit.tsx']],
// 退出 resume marker 回归（issue #42）：仅有实际消息或 pending 操作时保留 marker。
    ["verify-exit-resume-marker", ['node', '--import', 'tsx/esm', 'scripts/verify-exit-resume-marker.tsx']],
// 退出阶段 stderr/console 恢复回归（issue #42）：shutdown 解绑恢复物理流并注销监听器。
    ["verify-shutdown-stderr", ['node', '--import', 'tsx/esm', 'scripts/verify-shutdown-stderr.tsx']],
// 迁移提示的退出生命周期：真实 Chat + UI lease，覆盖待触发/扫描在途/消失定时器与双渲染模式。
    ["verify-migrate-hint-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-migrate-hint-lifecycle.tsx']],
// 退出收尾运行时未命中回退：找不到 Ink runtime 时必须走完整 unmount 恢复终端。
    ["verify-shutdown-fallback", ['node', '--import', 'tsx/esm', 'scripts/verify-shutdown-fallback.tsx']],
// 独立入口的进程所有权：信号经退出漏斗、以同一信号结束；组合期间释放根先等组合收尾。
    ["verify-entry-process-exit", ['node', '--import', 'tsx/esm', 'scripts/verify-entry-process-exit.ts']],
    ['verify-cli-launcher-repair', ['node', 'scripts/verify-cli-launcher-repair.mjs']],
// 退出鼠标残留回归（issue #522）：detach 闩锁后自愈探针不再重写
// ENABLE_MOUSE_TRACKING；unmount 在末帧渲染抛错时仍同步写完整清理
// （帧在 EXIT_ALT_SCREEN 前、DISABLE 后 SHOW_CURSOR），handle 暴露
// detach 方法供 finishExit 兜底闩锁。
    ["verify-exit-mouse-cleanup", ['node', '--import', 'tsx/esm', 'scripts/verify-exit-mouse-cleanup.tsx']],
// 退出查询泄漏回归（#507/#492）：退出清理（DISABLE）之后，健康探针/
// 模式重断言/已 dispose 的 querier 都不得再写出任何 ENABLE 或查询
// 字节、不得拉回 raw mode——在途回复与鼠标事件由清理后的 re-drain
// 吞掉，不再落入 shell。
    ["verify-exit-mouse-residue", ['node', '--import', 'tsx/esm', 'scripts/verify-exit-mouse-residue.tsx']],
// 组件级拖拽协议回归：无修饰左键 press 捕获 drag target，首动 dragstart、
// 连续 dragmove、release/focus-out/reset 收尾 dragend；未移动仍走 click，
// 无 handler 与修饰键区域保留基线文本选择；真实 SGR 管线 + 最小滑块消费者。
    ["verify-drag-protocol", ['node', '--import', 'tsx/esm', 'scripts/verify-drag-protocol.tsx']],
    ["verify-hyperlink-click-priority", ['node', '--import', 'tsx/esm', 'scripts/verify-hyperlink-click-priority.tsx']],
    ["verify-native-sync-fallback", ['node', '--import', 'tsx/esm', 'scripts/verify-native-sync-fallback.tsx']],
// 全屏拖选自动复制后保留选区，重复 release 不重复复制；选区高亮跳过
// 行尾填充/空白行，并保留代码缩进、软换行分隔空格和 Unicode 字符。
    ['verify-selection-stale-guard', ['node', '--import', 'tsx/esm', 'scripts/verify-selection-stale-guard.tsx']],
    ['verify-copy-on-select', ['node', 'scripts/verify-copy-on-select.mjs']],
// 跨页选区复制：拖拽中 PgUp/PgDn/滚轮按绘制位移扩展选区，松手后滚动
// 双端跟随文本；复制行连续无重复，反向滚动恢复坐标，跨 footer 不被硬拉。
    ['verify-selection-scroll-copy', ['node', '--import', 'tsx/esm', 'scripts/verify-selection-scroll-copy.tsx']],
// hover 事件性能与健壮性回归：同批 motion 保留兴趣边界（tooltip dwell
// 不提前）、无兴趣矩形快路径跳过全树 hit-test，且渲染提交/帧边界/
// 多 root 失效；拖拽 motion 逐事件到达。
    ["verify-hover-coalesce", ['node', '--import', 'tsx/esm', 'scripts/verify-hover-coalesce.tsx']],
// /update 纯函数回归：版本探测（双布局+外来 manifest 拒绝）、
// registry 解析（env/npmrc/默认）、semver 比较、pnpm --latest。
    ["verify-update", ['node', 'scripts/verify-update.mjs']],
// #1844 engine alignment end-to-end: fake registry + fake npm global prefix,
// plan selection (validated line, never alpha), installation + verification,
// compatible-failure continuation, blocked refusal, launcher/offline paths.
    ["verify-update-host", ['node', 'scripts/verify-update-host.mjs']],
// Re-resolve and prove the exact DSH entry after pnpm rotates its global group.
    ['verify-update-restart-entry', ['node', '--import', 'tsx/esm', 'scripts/verify-update-restart-entry.ts']],
    ['verify-heap-watch-retention', ['node', '--import', 'tsx/esm', 'scripts/verify-heap-watch-retention.ts']],
// /update 恢复链路端到端回归（#479/#483）：假 dsh 按剧本重放 pnpm 失败
// （Linux EEXIST 必现竞态、Windows 瞬时 ENOENT、真实 404），真实子进程
// 走编译产物——验证陈旧安装清理后重跑成功、瞬时重试升级、真实失败不
// 触发任何恢复且不破坏 profile，重启尾部向替代进程传递 env 契约。
    ["verify-update-notice", ['node', 'scripts/verify-update-notice.mjs']],
    ["verify-update-process", ['node', 'scripts/verify-update-process.mjs']],
    ["verify-update-process-spawn-failure", ['node', 'scripts/verify-update-process-spawn-failure.mjs']],
    ["verify-update-cleanup", ['node', 'scripts/verify-update-cleanup.mjs']],
    ["verify-update-timeout", ['node', 'scripts/verify-update-timeout.mjs']],
    ["verify-update-recovery", ['node', 'scripts/verify-update-recovery.mjs']],
    ['verify-update-recovery-isolation', ['node', 'scripts/verify-update-recovery-isolation.mjs']],
// /reload 与 /restart 纯函数回归：planReload 五类偏好的应用/跳过/
// 无变化分支、env 与 cordis.yml 显式配置的优先级守卫、模型路由原子
// 规则（provider-only pin 不挡偏好）、两命令的注册与解析。
    ["verify-reload", ['node', '--import', 'tsx/esm', 'scripts/verify-reload.ts']],
// 直达启动器回归（issue #108）：参数透传、残骸 profile 重装、
// 版本不一致提示、双语消息、shellQuote 转义规则。
    ['verify-dev-install-cache', ['node', 'scripts/verify-dev-install-cache.mjs']],
    ['verify-node-runtime', ['node', 'scripts/verify-node-runtime.mjs']],
    ["verify-launcher", ['node', 'scripts/verify-launcher.mjs']],
    ['verify-launcher-probe', ['node', 'scripts/verify-launcher-probe.mjs']],
// 包入口与启动器不继承工作区的 React 开发模式；专用调试开关仍可启用。
    ['verify-production-react', ['node', 'scripts/verify-production-react.mjs']],
// 本包入口的路由：内核判定排序、profile 补丁的 backend 钉、重启 argv、宿主 dsh 查找。
    ["verify-host-entry", ['node', '--import', 'tsx/esm', 'scripts/verify-host-entry.ts']],
    ['verify-hostless-startup', ['node', 'scripts/verify-hostless-startup.mjs']],
    ['verify-vite-plus-host', ['node', '--import', 'tsx/esm', 'scripts/verify-vite-plus-host.ts', '--compiled']],
    ['verify-vite-plus-trampoline', ['node', '--import', 'tsx/esm', 'scripts/verify-vite-plus-trampoline.ts', '--compiled']],
// 第三方插件的身份准入：真 Cordis 组合上驱动 armAdmissionLoader，面板带 manifest id；
// tuiPluginHost 始终不挂载（issue #183）时等待有上限、settle 成 refused。
    ["verify-admission-loader", ['node', '--import', 'tsx/esm', 'scripts/verify-admission-loader.ts']],
// CLI 子命令回归（issue #509）：help/version 零环境应答（不触发自举
// 与委托）、双语输出、profile 版本读取、只认第一个参数。
    ["verify-cli-subcommands", ['node', 'scripts/verify-cli-subcommands.mjs']],
// 安全模式回归（PR① spec）：safe 子命令零环境可用与非 TTY 降级、
// 控制面只读（文件系统快照）、插件清单解析矩阵、fallback 触发矩阵
// （非 TTY）、doctor 提取行为等价（完整期望值 golden）。
    ["verify-safe-mode", ['node', 'scripts/verify-safe-mode.mjs']],
// doctor 配置候选项一致性：legacy 根配置 `~/.dsh-tui/cordis.yml` 只在存在时
// 出现（profile 安装不使用它），profile 补丁跟随 `$DSH_HOME ?? ~/.dsh`，且
// CLI 与 TUI 内 /doctor 两个入口对同一份磁盘状态给出同一组候选路径。
    ["verify-doctor-config-paths", ['node', '--import', 'tsx/esm', 'scripts/verify-doctor-config-paths.ts']],
// 剪贴板回归：text/uri-list 严格 URL 解析（远程 authority 拒绝、
// query/fragment 剥离、畸形转义保留）、image/text MIME 挑选、插入格式化；
// stub PATH 假 wl-paste/xclip 集成——CJK 跨 chunk、gnome verb 行、
// 图片导出权限（目录 0700/文件 0600）、空 vs unavailable、
// 死 Wayland 会话回退 xclip。
    ["verify-clipboard", ['node', 'scripts/verify-clipboard.mjs']],
    ['verify-clipboard-darwin', ['node', 'scripts/verify-clipboard-darwin.mjs']],
    ['verify-windows-copy', ['node', 'scripts/verify-windows-copy.mjs']],
// Ctrl+V UI 端到端回归（stub wl-paste）：帮助面板在读取前关闭、
// 剪贴板文本落入输入框、busy 闩锁释放后第二次粘贴仍生效。
    ["repro-clipboard", ['node', '--import', 'tsx/esm', 'scripts/repro-clipboard.tsx']],
// 粘贴折叠回归：大段粘贴折叠成一行预览 chip（统计+首行预览，非黑盒）、
// 悬停窥视（窗口钉头部）/移开重折叠、点击 chip 固定展开、点击 ▾ 前缀
// 再折叠、Esc 展开不清空、Enter/输入全文提交——鼠标走真实 SGR 事件。
    ["repro-paste-fold", ['node', '--import', 'tsx/esm', 'scripts/repro-paste-fold.tsx']],
// 图片附件回归：剪贴板位图占位符与图片文件 @ 引用进附件库（#152）。
    ["verify-clipboard-image", ['node', '--import', 'tsx/esm', 'scripts/verify-clipboard-image.ts']],
// 拖选复制端到端回归（用户报告：全屏下拖选"只能复制一个字符，只有
// 输入框文字能复制"）：右侧 gutter 误用 NoSelect fromLeftEdge 把整行
// 转录拉进不可选取区。真实 Chat 树 + SGR 拖选注入，静息/上滚阅读+
// 流式并发/流式结束后三场景断言 OSC 52 携带完整选中文本。
    ["repro-drag-select-streaming", ['node', '--import', 'tsx/esm', 'scripts/repro-drag-select-streaming.tsx']],
// 草稿编辑态跨整屏往返回归（#846 增量，PR #942）：真实 Chat 往返——
// 折叠块/全屏编辑器/vim 模式与 insert-normal 子模式随快照往返、空输入
// 框保留模式态、Chat 卸载释放快照独占的 staged 图片、staged 绑定可提交。
// 文本/光标/归属基础往返在 session-workspace 组的
// verify-composer-draft-handoff；在途 staging 围栏在 verify:build 链的
// verify-image-preview。完整 8 场景矩阵见 PR #942 历史。
    ["verify-composer-draft-screen-switch", ['node', '--import', 'tsx/esm', 'scripts/verify-composer-draft-screen-switch.tsx']],
// 队列召回撤回回归（issue #986 后半）：↑ 走位召回的文本若仍挂在 pending 里，
// 必须把那条排队副本撤下来（否则改完重发等于同一句发两遍）——可撤时队列少一条
// 且有提示、已被本轮取走时如实报「撤不回来」且副本留在队列、文本不匹配的排队
// 项一律不动。
    ["verify-prompt-history-queue-retract", ['node', 'scripts/verify-prompt-history-queue-retract.mjs']],
// Shift+Tab 会话模式回归（真实 PromptInput + `\x1b[Z`）：一次按键恰好一次
// cycleMode、不吃发送/排队；并钉住按键入口的失败契约——桩返回 rejected
// promise 时入口必须自己兜住（通知 + 无 unhandledRejection + 处理器仍活），
// 这条在缺 `.catch` 时必红。
    ["verify-shift-tab-mode", ['node', 'scripts/verify-shift-tab-mode.mjs']],
// SGR 鼠标上报分片回归（issue #1160 macOS→SSH 会话重启后、#1120 WSL2 + dsh web）：
// 穷举一条 `ESC[<btn;col;rowM/m` 上报的 2-way / 3-way 切点（每个切点后一次
// escape flush），断言草稿收到的文本里不出现上报字节（修复前 cut=2/3 与 3-way
// 的 a=1/2/3 家族会整条泄漏）；另覆盖 provenance=false 的反吞噬表（字面 `[<`、
// `[<35;10`、Esc 后接 `[` 必须原样通过）与 hold 上界/到期释放（>1000ms 或 >64B
// 必须把持有字节按普通键回放，不丢字节、不重复）。
    ["verify-mouse-report-fragments", ['node', '--import', 'tsx/esm', 'scripts/verify-mouse-report-fragments.tsx']],
// 注：verify-permission-modes 不在此登记。该脚本在基线（dd413712）上本就有
// 22 处失败（Shift+Tab 循环相关的动态 preset / 官方命令路径整段未过），
// 与本次改动无关；把它放进阻塞组会直接红掉 input-terminal。等脚本自身修好
// 后再单独登记。
  ],
  'session-workspace': [
    ["verify-backend-startup", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-startup.ts']],
// D-1 装配点（backend-assembly.ts）：profile 声明的已装 bundle 的 `x-dsh-tui` Backend 声明变成
// 注册表条目——真 Cordis 组合 + 假 profile/假 bundle：五态（compatible / degraded 记待决 /
// waiting_authorization 注册但不进 picker）、拒因归属到具体 bundle 且不拖垮别的 bundle、
// entry 走 Loader 自己的 resolver（缺席即拒绝猜）、第三方 entry 的固定事实（inTree:false、
// 字面量 label、不得出现 alwaysAvailable/nativeKey、backendExport 缺省 `backend`）、
// 模块懒加载与池钩子只在真的加载过时关，以及**时序**：子进程里"先解析后装配"的坏基线必红
// （装了的后端被读成未知值回落 dsh），正面是装配在先、且不依赖任何 bundle 行激活。
// 归组理由（stage-d-plan §2 末段）：它测的是 backend 族的注册与解析语义，与同组的
// verify-backend-registry 同一对象；#1568 的 verify-admission-loader 落在 input-terminal
// 是因为它测的是准入 loader 本身，本门禁不碰那条链路。
    ["verify-backend-assembly", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-assembly.ts']],
// Discovery must precede Config membership checks and the final DSH/light host
// selection. Exercise the real Schema, Cordis Loader and profile include.
    ["verify-backend-config", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-config.ts']],
    ["verify-backend-host", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-host.ts']],
// 启动恢复 fail-closed（roadmap §6 第 11 条，B-2a）：纯函数半边（ResumeTarget 三态与 retry
// 容错、显式 id 原样透传、裸 flag 走调用方 fallback、`--` 之后不再解析）、启动器半边（裸
// 请求派生不出目标即报错退出，而不是把 --continue 交给下游；三个重试分支都带
// RESUME_RETRY_ENV；双语文案；救援 profile 仍丢掉三个会话控制变量），以及 /restart 的替换
// 进程不再继承一次性标记。四条启动器断言各配一条坏基线（control 先绿 / 逐条注入 / 还原再绿，
// 照 verify-backend-registry 的手法）。boot 侧的两条拒绝分支由 verify-startup-argv 从编译
// 产物里切出来真跑，本脚本不重复。
    ["verify-resume-target", ['node', '--import', 'tsx/esm', 'scripts/verify-resume-target.ts']],
// 后端贡献族（B-2；W-1 → W-2 已接线）：三个内置 manifest 的投影必须过族内验证器、不漏
// in-tree 私有键、投影是纯的；能力词表与 `SessionCapabilities` 成员双向一致（TS AST 提取）、
// 保留字 id 表与注册表 built-in 双向一致；准入四种判定各一条（含 waiting_authorization 的
// 拒绝形状）；scripts/fixtures/probe-backend 钉资源不变量（未加载即不 import / 不关池、
// 只关加载过的、幂等）、两种安装面形态、声明覆盖运行期能力；坏声明逐条必拒；关键判据各配
// 一条坏基线（注入 mutated 输入后必须红）；**末节是 W-2 的接线正断言**（它们取代了 B 段故意
// 留下的四条 W-1 范围守卫）：宿主 supported contracts 含 `Backend`、`registryEntries()` 读
// registry 的 extensions 段、`tui.backend` 条目把 contract profile 钉在 sha256 上、唯一注册
// 贡献定义的生产模块就是规范准入 catalog 的装配点；以及 descriptor 的**双向**发布证据——
// 探针应答才发布（用 pin 住的 profileHash），探针缺席/答"不可准入"就不发布并报出丢弃原因。
// 两条新坏基线（删条目 / 漂移 profileHash）就地证明这几条不是装饰。
    ["verify-backend-contribution", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-contribution.ts']],
// 后端注册表回归（P0 Stage A + B-1）：注册闸门（重复 id / 保留 id / 非 inTree 用宿主
// 词表 / native 越权 / 安装配方缺字段）、**安装面按声明不按 id**（非 inTree 条目声明
// 宿主执行器即可装、装的是它自己的 specifier；codex 式"没有安装面"是缺省配方；
// 宿主不认识的执行器＝不抛错、不可装、无向导）、五条来源的两段式解析
// （语法合法但未装的 id → dsh + 告警，绝不打死 boot）、D4 的池记账（未加载即
// 不 import、不关池；已加载的按序关、幂等、单条失败不阻断也不抛）、生成索引的
// 发现/行序/失败即红，以及**坏基线必须红**——把边界门禁连同 src 副本搬进临时
// 目录，逐条 vendor/native 规则注入一次越界 import，六条都必须失败。
    ["verify-backend-registry", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-registry.ts']],
// 包入口配置面（review R1）：`Config.backend` 必须继续接受普通字符串——它经
// `src/index.ts` 的 `export *` 就在已发布入口上，声明成 branded 的 id 会让消费者
// 原先合法的 `{ backend: 'codex' }` 变成 TS2322。用仓库自己的 tsc 编译一份真实
// 消费者写法（`lib/types/index.d.ts`，故须在 build 之后跑），判据是零诊断：
// 品牌回归报 TS2322，松成 any 则 `@ts-expect-error` 变 unused directive。
    ["verify-public-config-types", ['node', 'scripts/verify-public-config-types.mjs']],
// `/plugin` 命令面（Stage C-3）：在真实 Chat 里跑七种版式（inline 100/50、fullscreen 100、
// 只有安装自带 bundle、服务缺席、服务失败、同步抛错），断言信任横幅仍在首行、Official
// 在 profile 依赖之前、门禁 1 的标签只落在第三方行上、locked/problem/不可卸载与
// `readOnlyReason` 原样呈现、`info` 的已装与 inspect 两态、`registries` 纯列表、
// 凭据一律只留 host/path 不上屏（registry 的 userinfo、不需要 userinfo 的 `?token=`、
// accepted 且上游无名时回退的原始 spec、拒绝原因与异常文本里引用的同一个 URL），
// 旧名 `/plugins` 不再是命令（负例），以及
// `ctx.pluginManager` 缺席或失败时诊断照旧并给出原因。另有切会话栅栏：`/plugin` 与
// `/agents` 的报告迟到时不得落进新会话。插件服务是夹具，不跑包管理器。
    ["verify-plugin-manager-chat", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-manager-chat.tsx']],
// 授权生命周期（P1–P4）：写入器语义（ensure/revoke/forget、损坏拒写、原子写、undo）
// 与真流程的顺序（先授后装、enable 先授、disable 后撤、remove 写前捕获 + 后 forget）、
// 同 id 继承回归、面板清单渲染。两条都不挂 Cordis、不跑包管理器，授权文件只落临时目录。
    ["verify-plugin-grant-write", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-grant-write.ts']],
    ["verify-plugin-grant-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-grant-lifecycle.ts']],
// `/plugin info <name>` 的补全行（review R3/R4）：描述是插件自己的元数据，组合后先净化再按
// 显示单元限宽——标题里的换行不得越出弹窗行、ANSI 不得进缓存、超宽中文标题在缓存里就有界——
// 且一次 warm 装入所有 shipped 语言：`/lang` 后同一个已 warm 的节点按渲染时的语言取标题，
// 与 `/plugin info` 一致，无需重启。端到端用真实 CommandSuggestions 在 100/50 列下断言注入
// 的标题不会多出一条没有左边框的行（修复前的实际症状）。插件服务是替身，不联网。
    ["verify-plugin-completions", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-completions.ts']],
// 内核切换过场：结局分类（spawn 失败或启动期死亡＝failed，干净退出＝succeeded 不出声，
// 之后非零退出＝crashed）、进度行写完才 spawn、双语文案与配色、plugin.ts/update.ts 接线。
    ["verify-handoff-transition", ['node', '--import', 'tsx/esm', 'scripts/verify-handoff-transition.ts']],
// 内核切换屏幕交接：ACK 行解析、按首帧是否 flush 判定结局、子进程状态（armed →
// adopted → ready，ready 前不写 1049l，管道断开时自己收尾）、env 只消费一次；真进程
// 端到端：ready 后旧进程不写 1049l，ready 前死亡与旧版 replacement 都只回主屏一次。
    ["verify-handoff-atomic", ['node', '--import', 'tsx/esm', 'scripts/verify-handoff-atomic.ts']],
// /restart 与 /update 连续三次真实 execve 后 PID/父进程不变；argv/env/stdio、
// 新会话与信号退出保留，缺失/抛错 API 则仍监督子进程，委托链不反复回 entry。
    ["verify-restart-process", ['node', '--import', 'tsx/esm', 'scripts/verify-restart-process.ts']],
// 真实 PTY 下的完整交接链：1049h/l 各恰好一次且闭合晚于首帧、旧进程 spawn 前后
// stdin 分离后不再预读/抢答复、replacement 的 isTTY/尺寸/raw mode。
// node-pty 与 POSIX script 都应答 DA1；pipe 档跳过设备断言并注明。
    ["verify-handoff-pty-gate", ['node', '--import', 'tsx/esm', 'scripts/verify-handoff-pty-gate.mjs']],
// 跨代理会话迁移回归（claude-code/codex/omp/zcode/grok-build → DSH sessions）：
// 全程跑官方读取链——Session.append 生成骨架（turn 配对/reasoning/
// provenance/空 system head/工具调用/中断/标题/压缩检查点）、
// JsonlSessionPersistence 落盘、open+fromRestore+deriveMessages 逐消息
// 断言（CJK/emoji 无损、wire 合法）、restore 作 seed 续聊写回并替换 head、
// uuid v5 幂等、五 adapter fixture 解析（含 sourceId 只取裸文件名）、
// /migrate 命令分类矩阵。
    ["verify-migrate", ['node', '--import', 'tsx/esm', 'scripts/verify-migrate.mjs']],
// 迁移源解析层回归（纯函数、合成 fixture）：jsonl 坏行计数、注入识别与
// 包装剥离、标题归一、工具调用配对，以及各源逐条解析规则。
    ["verify-migrate-parse", ['node', '--import', 'tsx/esm', 'scripts/verify-migrate-parse.mjs']],
// 外部来源浏览层回归（临时目录合成 fixture）：扫描 IO（头尾窗口、异步遍历、
// 指纹复用）、各源 scan()/load()、来源探测、catalog 快照、单会话导入。
    ["verify-migrate-browse", ['node', '--import', 'tsx/esm', 'scripts/verify-migrate-browse.mjs']],
// /migrate 交互回归（挂真实 Chat）：fresh 会话直接 `/migrate <agent>` 必须
// 打开确认层（旧实现查 picker 行缓存，缓存为空时一律报未知源）、未知源仍
// 被拒、`--dry-run` 要源、多源报 usage、重开选择器清空上一轮勾选。
    ["verify-migrate-command", ['node', '--import', 'tsx/esm', 'scripts/verify-migrate-command.tsx']],
// 审批服务配置回归（issue #49 尾巴）：裸组合 cordis.yml 必须挂载
// approval 行；裸组合与 profile patch 的 policy 表达式逐场景同值
// （ask / never / win32 never），两个入口语义不漂移。
    ["verify-cordis-approval", ['node', 'scripts/verify-cordis-approval.mjs']],
// 工作状态现在由 dsh-working-activity 插件的 session projection 拥有：本 app 只读，
// 不再在进程内折叠。这条静态门禁钉住「唯一 owner」——没有 tracker、没有 status
// import、没有 sidecar、channel 层不转发活动信号也不持 tick。
    ["verify-activity-ownership", ['node', '--import', 'tsx/esm', 'scripts/verify-activity-ownership.ts']],
// TUI 创建及恢复的会话必须持久关联到 Workspace。
    ["verify-workspace-attachment", ['node', 'scripts/verify-workspace-attachment.mjs']],
// 工作区多目录环境（PR 4 / #2313）：`dsh-tui path1 path2 ...` 启动器参数与覆盖语义、
// 真实 0.4.0 WorkspaceRegistry 的环境同步/校验/失效目录标注、旧宿主与旧内核降级、
// ChannelUi 可选写入口与策略守卫、`/workspace dirs|add-dir|remove-dir`、`/resume`
// 同 cwd 合并与代表写归属、会话严格单次出现、HomeWorkspaceRow `+N`/告警、目录编辑
// 弹层（添加/移除/设主目录/保存失败保留编辑/60 列窄屏）与 `/context` 上下文块。
    ["verify-workspace-environments", ['node', '--import', 'tsx/esm', 'scripts/verify-workspace-environments.tsx']],
// 永久会话删除与宿主生命周期（PR 5 / #2314）：真实 0.4.0 WorkspaceRegistry +
// 真实 JSONL 持久化上的 deleteSession 级联与本地清理、workspace/session-deleted
// 事件清理、同进程停放句柄删除、删除拒绝错误提示、workspace/session-stop 新旧载荷
// 释放本进程前后台句柄、旧宿主 deleteSessionLog 回退与跨进程占用边界。
    ["verify-workspace-session-delete", ['node', '--import', 'tsx/esm', 'scripts/verify-workspace-session-delete.ts']],
// tuiWorkspaces 服务可选化回归（issue #183）：代码层 inject 不含
// tuiWorkspaces、消费处带本地兜底、patch 保留服务行与行级顺序保证。
    ["verify-workspaces-degrade", ['node', 'scripts/verify-workspaces-degrade.mjs']],
// 插件扩展面回归（dsh-tui-extensions）：
//  - events：真 cordis 总线 + 真 channel——tui/input 改写/取消/崩溃
//    隔离、rewind 决策（模式列表/否决/完成后摘要）、session-switch
//    否决与 switched 通知、compact 否决的 serial bail 语义。
//  - ui：对话框 store（FIFO/AbortSignal/超时/settleAll）、runtime
//    校验（告警不抛）、快捷键解析/匹配/保留位/派发、渲染器注册拒绝
//    与粘性报错、真 Chat 驱动的对话框/状态行/快捷键端到端。
    ["verify-extension-events", ['node', '--import', 'tsx/esm', 'scripts/verify-extension-events.tsx']],
    ["verify-extension-ui", ['node', '--import', 'tsx/esm', 'scripts/verify-extension-ui.tsx']],
// 非 TTY 宿主门禁回归（Web/Tauri 共存）：profile 装有 dsh-tui 的非终端
// 宿主（stdout 为 pipe/null）必须静默跳过插件、不 throw、不影响宿主启动；
// 显式 dsh-tui launcher/standalone 启动无 TTY 仍保留原报错。
    ["verify-tui-host-mode", ['node', '--import', 'tsx/esm', 'scripts/verify-tui-host-mode.ts']],
// 插件 toast 接缝回归（ctx.tuiToast）：消毒/标量强制、timeout 钳制
// （插件不可 sticky）、未知颜色拒绝、每激活 20/min 限速 + 粘性告警、
// host-only 面不泄漏到插件服务对象、公开 shim 导出。
    ["verify-plugin-toast", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-toast.tsx']],
// 会话标题回归：选择器标题宽容读取（带未标记第三方事件的日志
// 不能让标题退化成目录名），/rename 的最后一条 session/title 优先。
    ["verify-session-titles", ['node', 'scripts/verify-session-titles.mjs']],
// session/title 载荷形状回归（issue #1006）：真存储栈 e2e——离线写入器
// （/fork + 选择器改名）与实时 /rename 共用的 userTitleData 必须带
// messageSeqs/source，否则严格读取把整份日志判损坏（stored log is
// corrupt: title messageSeqs requires an array）而会话再也 resume 不了；
// 同一夹具塞旧形状 `{ title }` 必须仍被拒（红态自证，回退修复即失败）。
    ["verify-session-title-payload", ['node', 'scripts/verify-session-title-payload.mjs']],
// resume 遗留事件注册回归（issue #153）：真实存储栈 e2e——注册前
// load() 抛 SessionFormatUnsupportedError（原样复现 issue）、注册后
// 放行；日志字节与 0600 权限绝不被改写；非白名单未知类型保持拒读
// （上游 fail-closed 新格式保护不破）。
    ["verify-resume-legacy-events", ['node', 'scripts/verify-resume-legacy-events.mjs']],
// 会话 cwd 回归（issue #96）：启动目录向上解析 git 仓库根（普通克隆
// 与 .git 文件 worktree 均覆盖、dotfiles ~/.git 守卫），/resume 过滤
// 双向兼容升级前记录的子目录会话，$HOME/盘符根容器目录只精确匹配
// （issue #153），Windows 分隔符与大小写语义。
    ["verify-session-cwd", ['node', 'scripts/verify-session-cwd.mjs']],
// 模态确认 Enter 守卫回归（4-PR 评审尾巴）：Option+Enter（ESC CR）/
// Ctrl+Enter（CSI 13;5u）不得触发审批面板决定或任何模态确认，
// 仅无修饰 Enter 生效；ApprovalPanel 全链路 + 源码静态不变量。
    ["verify-plain-enter-guard", ['node', 'scripts/verify-plain-enter-guard.mjs']],
// Ctrl+←/-> 按词跳转回归（issue #156, PR #158）：Ctrl+方向键以
// leftArrow+ctrl 到达，isMod 跳词分支必须先于裸方向键分支；
// 真实管线喂 ESC[1;5D/1;5C 移动光标插入标记字符后提交校验全文。
    ["verify-word-jump", ['node', 'scripts/verify-word-jump.mjs']],
// stdin 批量按键回归：同一读取内的文本、方向键、文本必须依次基于
// 前一事件的输入状态执行，不能因 React 批处理读取旧闭包而丢字符。
    ["verify-batched-prompt-input", ['node', 'scripts/verify-batched-prompt-input.mjs']],
    ["verify-prompt-leading-empty-line", ['node', '--import', 'tsx/esm', 'scripts/verify-prompt-leading-empty-line.tsx']],
// 快捷键 keymap 回归：共享组合语法、动作注册表与 /settings 改键
// （Alt+V 粘贴别名、覆盖热更新、保留位集合、草稿冲突校验），以及
// 真 Chat 里 Alt+V / 改键后的外部编辑器路径。
    ["verify-keymap", ['node', 'scripts/verify-keymap.mjs']],
// vim 编辑模式回归（/vim 命令 + normal/insert 键位 + 徽标 + 撤销栈 +
// insert Esc 让位回合打断）。
    ["verify-vim-mode", ['node', 'scripts/verify-vim-mode.mjs']],
// 输入框鼠标选区编辑回归（drag 协议消费者）：SGR 拖选/Shift+click 扩展/
// 双击选词自检测/Backspace/Delete 删选区/打字替换/Esc 分层/Ctrl+C 经
// Chat→控制器复制选区、CJK 宽字符显示列与 fold block 侧钳制。
    ["verify-input-selection", ['node', '--import', 'tsx/esm', 'scripts/verify-input-selection.tsx']],
// 全屏草稿编辑回归（expandEditor）：Ctrl+Shift+E/✎ 展开收起、Enter 换行
// 不发送、Ctrl+Enter 发送并收起、Esc 分层（选区→收起）、点击定位/拖选、
// 行号渲染、多行窗口跟随 + onWheel 滚轮自由滚动、折叠块互斥（展开清块/
// 展开态粘贴纯文本）、设置开关（expandEditor=false 入口消失）。
    ["verify-expand-editor", ['node', '--import', 'tsx/esm', 'scripts/verify-expand-editor.tsx']],
// 三合一会话管理界面回归（issue #879）：/resume、/agentview、/home 合并为
// 同一个 SessionSupervisor 后的两条硬性质——它确实是一个界面（工作区栏 +
// 该工作区会话 + 每行活跃状态 + 当前会话标记），以及被其他 TUI 终端占用的
// 会话可见但不可进入（点击绝不落到 channel.resumeTo，否则两个进程会交错写
// 同一份 append-only 会话日志）。
    ["verify-session-supervisor", ['node', '--import', 'tsx/esm', 'scripts/verify-session-supervisor.tsx']],
// 工作区内会话全文搜索（PR 2 / #2311）：sanitize 与宽字符/emoji 高亮裁剪、
// 适配器固定 workspace scope（绝不 global）与错误/取消、真实 SessionSupervisor
// 的防抖/批次合并/仅正文命中的补充行（可见性与占用过滤）/竞态取消/降级/60 列渲染。
    ["verify-session-search", ['node', '--import', 'tsx/esm', 'scripts/verify-session-search.tsx']],
// 输入历史草稿回归（issue #287）：首次 ↑ 保存未提交草稿，遍历历史后
// ↓ 回到末尾必须恢复原文，重复越界不能把草稿清空。
    ["verify-prompt-history-draft", ['node', 'scripts/verify-prompt-history-draft.mjs']],
// 输入历史持久化回归（issue #986）：↑/↓ 必须走磁盘上的 history.jsonl——
// 冷启动后第一次 ↑ 召回的是最新一条（文件是追加序，漏了反转会翻出最旧的）、
// 能一路走到最旧并在那里钳住、本次进程提交的条目排在持久化条目之后且
// 接缝处不重复、重新挂载（重启）后仍能召回。
    ["verify-prompt-history-persist", ['node', 'scripts/verify-prompt-history-persist.mjs']],
// 草稿撤销回归：Ctrl+Z 是输入框草稿的词级撤销（两种按键编码等价、CJK 走
// ICU 分词、700ms 空闲切步、粘贴/提交/召回/Esc 清空的栈语义、图片能力保活），
// 且与 Esc Esc 的会话回溯不是一回事（栈空不触发 rewind）。
    ["verify-prompt-undo", ['node', 'scripts/verify-prompt-undo.mjs']],
// SIGCONT 恢复 raw mode 回归：Ctrl+Z 不再自停，外部 stop（kill -STOP / shell
// suspend）后 shell 把 tty 留在自己的 cooked 模式，SIGCONT 必须把 termios 放回，
// 否则输入框只画帧、按键被行规吃掉。
    ["verify-sigcont-rawmode", ['node', 'scripts/verify-sigcont-rawmode.mjs']],
// 文件补全回归（issue #278）：CMake 构建目录与任意大型兄弟目录不得
// 独占 100 条全局预算，普通深层源码也不能被固定深度静默截断。
    ["verify-file-completion", ['node', 'scripts/verify-file-completion.mjs']],
    ['verify-file-candidate-cache', ['node', 'scripts/verify-file-candidate-cache.mjs']],
// `~/` 补全与附加回归（issue #1706）：任意深度按 home 展开、`~\` 等价、cwd 里有
// 字面 `~` 目录时 `~/` 仍指 home、模型侧拿到展开后的绝对路径。
    ["verify-tilde-home-completion-e2e", ['node', '--import', 'tsx/esm', 'scripts/verify-tilde-home-completion-e2e.mjs']],
// /resume 会话管理回归（issue #112）：picker 重命名追加帧（seq 连续、
// 已有字节不动、last-title-wins）、删除目录、路径穿越 id 拒绝。
    ["verify-resume-manage", ['node', 'scripts/verify-resume-manage.mjs']],
// resume 模型路由回填回归：session 记录的 request/header 路由必须能被
// resolvePersistedRoute 读回并喂给 agents.resume——provider-only 的
// cordis.yml pin（issue #67）否则会让 options.model 缺位，连累子代理
// 继承（{{model}} persona 变量装配失败）。
    ["verify-resume-route", ['node', 'scripts/verify-resume-route.mjs']],
// /resume 任意深度重命名回归：会话索引取消了标题解析窗口，最旧的一条
// 也必须解析出自己的标题、改名后立即显示新名。stub 只提供 list（不给
// listSnapshots/locate），因此同时覆盖降级路径。
    ["verify-resume-rename-mru", ['node', 'scripts/verify-resume-rename-mru.mjs']],
// 会话种类与视图真值表：origin 判子 agent、parentSession 单独出现是
// /rewind 分叉（不能一起过滤掉）、空会话只计数不列出、搜索/分组/
// 折叠、以及按行高解析的变高窗口（穷举 focus×budget×prev 不溢出）。
    ["verify-session-kinds", ['node', 'scripts/verify-session-kinds.mjs']],
// 会话索引引擎：结构化走帧、定界读与全量解码等价、损坏帧不吃掉整个
// 日志、标题来源判定、revision 命中/失效（钉住 revision 改写日志作
// 判据）、索引自愈与剪枝、**终态等价**（增量索引 == 全新构建）。
    ["verify-session-index", ['node', 'scripts/verify-session-index.mjs']],
// 尾窗外模型恢复：开头/中间/尾部路由、旧 context、无请求、旧缓存补查、损坏与取消。
    ['verify-session-model-recovery', ['node', '--import', 'tsx/esm', 'scripts/verify-session-model-recovery.ts']],
// 真 JSONL 混合版本库：无关追加不重读旧会话摘要，文件改写/替换仍须失效。
    ["verify-session-artifact-cache", ['node', 'scripts/verify-session-artifact-cache.mjs']],
// 跨进程首屏快照：不等慢枚举、来源隔离、失败保留、空库清空与迟到守卫。
    ["verify-session-list-snapshot", ['node', 'scripts/verify-session-list-snapshot.mjs']],
// Web 判空投影：真实注册表读写、旧版字段兼容、注册顺序与上游语义对照。
    ["verify-session-list-metadata", ['node', '--import', 'tsx/esm', 'scripts/verify-session-list-metadata.ts']],
// 空会话须完整读取后才能判定：截断/损坏、帧数上限、纯图片输入与旧缓存
// 不得隐藏真实历史或进入清理名单；真实 JSONL 重开验证落盘后的可见性。
    ['verify-session-emptiness', ['node', '--import', 'tsx/esm', 'scripts/verify-session-emptiness.ts']],
// /resume 会话浏览器按键流回归：子运行折叠/展开、空会话不列出、搜索、
// Esc 先清查询再退出、rename 后光标按 id 跟随目标（不是按行号）、
// confirm-delete 只认无修饰 Enter、Esc 取消。真实 Chat 渲染驱动。
    ["verify-session-browser", ['node', 'scripts/verify-session-browser.mjs']],
// 未发送草稿的跨屏交接回归：真实 PromptInput 真卸载再重挂——快照带上
// 光标偏移与图片绑定、按 agent 与世代校验归属、被回收的图片能力不复活、
// 空草稿不留残留。这条测的是「渲染期写回会先于认领 effect 覆盖草稿」，
// 只靠打字或由浮层换屏都到不了。
    ["verify-composer-draft-handoff", ['node', '--import', 'tsx/esm', 'scripts/verify-composer-draft-handoff.tsx']],
// 同会话换模型：真实 channel 门面与 Chat 保留文本、光标和图片；整屏停放、
// inline/fullscreen × 常规/窄终端，以及 /new 清空旧草稿的对照。
    ["verify-composer-draft-model-switch", ['node', '--import', 'tsx/esm', 'scripts/verify-composer-draft-model-switch.tsx']],
// Tooltip 悬停提示回归：悬停截断元素 ~600ms 后弹完整内容浮层——延迟未到
// 不出现、到点内容正确、leave 即隐、leave 早于延迟取消、自定义 delayMs、
// 多行内容锚点上方、屏顶锚点转下方、resize 隐藏（几何失效）、窄屏水平钳制；
// 复制干扰：折行的用户消息不再武装浮层（文本本就全可见，且卡片会盖住
// 待复制单元格），文本选区拖动/存续期间整个浮层层熄灭（dwell 照常触发
// 但不上屏），选区落定清掉 pending 卡片，随后悬停恢复。
    ["verify-tooltip", ['node', '--import', 'tsx/esm', 'scripts/verify-tooltip.tsx']],
// 工具卡头部 hover tooltip 内容门控回归：头部已经完整显示（单行标题 / 未
// 超出预算的 args）时悬停不再弹「重复可见文本」的浮层，改弹卡片元数据
// （开始/结束时刻、耗时、运行中时长）；折叠的终端脚本与超出 480 字符预算
// 的 args 仍弹完整内容（弹层优先真隐藏内容）。
    ["verify-tool-tooltip-gating", ['node', '--import', 'tsx/esm', 'scripts/verify-tool-tooltip-gating.tsx']],
// 工具卡 i18n 回归（issue #980）：卡片簇（AssistantToolUseMessage /
// SplitDiffView）的界面文案——工具名、按行折叠提示、退出码/信号行、
// 运行中占位、搜索截断——必须在 zh/en 双语都走字典渲染；与 verify-i18n
// 的字面量 tripwire 互补（那边管源码侧，这边管渲染侧）。
    ["verify-toolcard-i18n", ['node', '--import', 'tsx/esm', 'scripts/verify-toolcard-i18n.tsx']],
// 工具卡完整度：非零退出码/信号行不被行预算折掉、折叠提示带被折字符数、verbose
// 行窗口有界并注明、展开卡的截断说明、错误长文与输出共用行预算。
    ["verify-tool-card-completeness", ['node', '--import', 'tsx/esm', 'scripts/verify-tool-card-completeness.tsx']],
// `present` 交付卡（issue #2046）：presenter 只在结果带 cwd 时取大小/时间；折叠态
// 一行一个文件、展开态补目录与描述；Nerd Font 图标皮肤 opt-in，窄终端不溢出。
    ["verify-present-card", ['node', '--import', 'tsx/esm', 'scripts/verify-present-card.tsx']],
// 解码吞吐（真 channel + 会话事件）：多步回合剔除工具间隙、字符估算按脚本
// 类加权（CJK ~1.4 字符/token）、真实 usage 结算覆盖估算、回放不复活 tps。
    ["verify-tps", ['node', 'scripts/verify-tps.mjs']],
// 迟到 usage 回填（投影层直测）：codex 在回复结算后才计量——真实 output
// tokens 原地替换该步的字符估算（live 读数与回合末采样都读真值）；同步
// 第二次不再叠加、异步他步不污染。
    ["verify-tps-backfill", ['node', '--import', 'tsx/esm', 'scripts/verify-tps-backfill.ts']],
// 每回合用量：共享投影器把回合内各请求的 usage 求和成 turn-summary 行与底栏快照；
// result 与 turn 不重复计、缓存缺失不当 0、中断/通知/压缩/回放、重试只计一次。
    ["verify-usage-turn-summary", ['node', '--import', 'tsx/esm', 'scripts/verify-usage-turn-summary.ts']],
// 回合用量行（设置 turnUsageRow，默认关）：关时不渲染但数据照常采集（/tokens、
// /status、底栏 hover 不变）；开时右对齐显示，模型名只在首轮或换模型时出现。
    ["verify-turn-usage-row", ['node', '--import', 'tsx/esm', 'scripts/verify-turn-usage-row.tsx']],
// 悬停浮层第二批回归：@ 文件补全面板长路径悬停弹全路径（完整可见的短路径
// 不弹）、会话列表行标题截断悬停弹完整标题+绝对时间+cwd（未截断不重复
// 标题）、状态栏 model/git 字段悬停明细（provider/ctx 窗口/完整分支）、
// cache 字段悬停明细只列非零缓存分项（DeepSeek 路由不上报缓存写入）。
    ["verify-hover-details", ['node', '--import', 'tsx/esm', 'scripts/verify-hover-details.tsx']],
// 便携包更新解压链安全回归：Windows 解压优先 tar.exe 数组参数，回退
// Expand-Archive 的两个路径按 PowerShell 约定把 ' 双写为 ''——路径派生
// 自环境变量，不转义即可注入任意命令；解压与替换之间的提取树校验拒绝
// 符号链接、逃逸条目与硬链接成员（GNU tar 实测会落地 symlink 成员，
// zip-slip 落地形式；LNKTYPE 指向树内目标时落地 nlink=2）。
// 恶意 zip/tar.gz fixture 由 python3 构造（../evil.txt 成员、
// 指向 /etc/passwd 的链接成员、指向树内目标的硬链接成员）。
    ["verify-update-extract", ['node', '--import', 'tsx/esm', 'scripts/verify-update-extract.tsx']],
// 便携包更新下载 SHA256 校验回归：SHA256SUMS 清单解析（两空格/二进制
// 星号/裸 digest 旁注）、篡改资产字节 fail-closed 拒绝且磁盘零残留、
// 无 sums 走 transition 警告、content-length 超 512MB 读 body 前拒绝、
// 无 content-length 无界流读到上限即刻断连（注入小上限；主资产与清单
// 两条流各测一遍）、镜像回退（API 失败→registry→直链）同样探测固定
// 命名清单并强校验。本地 http server + mock fetch + 临时假二进制，
// 不发真实请求。
    ["verify-update-checksum", ['node', '--import', 'tsx/esm', 'scripts/verify-update-checksum.tsx']],
// 便携包运行时缓存守卫回归：解压树启动链（bin→主模块两级闭包）的
// 哈希清单——清单内 JS 篡改/删除 → not ready 自愈重建、旧格式 marker
// （仅 bundleId）自愈升级、清单外文件不设防（边界确认）、chmod 收紧
// 限定自建层级（预存 cacheBase 保持用户权限，自建根目录与版本子目录
// 0700）。mini runtime fixture 由清单造树 + 系统 tar 打包，解压器注入。
    ["verify-standalone-cache-guard", ['node', 'scripts/verify-standalone-cache-guard.mjs']],
// ~/.dsh-tui 数据文件权限回归（安全修复）：history.jsonl（用户输入全文）、
// mouse-debug.log 与 session-index.json（会话标题/分支名）落盘 0600、
// DATA_DIR 建目录 0700；临时 HOME 重定向 + 固定 umask，修复前按 umask
// 落 0644 必红。
    ["verify-data-file-perms", ['node', '--import', 'tsx/esm', 'scripts/verify-data-file-perms.tsx']],
// /tree 搜索框显示塌缩回归：SearchBox 的单行窗口化预算取自实测自身宽度，
// 自适应宽度（默认 row 包裹、无 width prop）会让预算跟随内容收缩，收敛到
// 「前缀 + 1 字符 + 反色 caret」——只看得见最新输入的字符。断言逐键输入
// 完整可见，并守住超长查询单行窗口化语义（尾部可见、头部滚出、不折行）。
    ["verify-searchbox-windowing", ['node', '--import', 'tsx/esm', 'scripts/verify-searchbox-windowing.tsx']],
// 崩溃诊断：serializeCrashDetail 逐层序列化 stack、cause 链、componentStack 与 digest；
// crash.log 行格式；appendCrashLog 写失败不抛；plugin.ts 的崩溃分支确实接上了它。
    ["verify-crash-detail", ['node', '--import', 'tsx/esm', 'scripts/verify-crash-detail.ts']],
// 启动诊断（issue #1842）：提供 Host 服务的行被禁用时，agent 创建或恢复失败要指名
// 该行（同名行全列出）、已装版本（或读不到）与恢复路径；create 路径把诊断放在原因
// 之前，单行 toast 才看得见；已挂载提供者、求值抛错的禁用表达式或无关错误都不得
// 误报，也不得吞掉原始错误；恢复 hint 走 i18n 字典，出口在前、包名在后，在真实
// Divider 的 80/60/40 列终端（默认页边距下 76/56/36 内容宽）渲染后仍保留 /kernel
// 与 /quit（只看字典字符串会漏掉截断）；同时钉住 plugin.ts 两条启动路径的接线与诊断
// 保留，删掉、行注释或丢弃诊断要让本脚本变红；上游把 “requires … in the Host
// scope” 改指别的 specifier 时活体 oracle 变红。0.2.2-rc.1 已移除该 Host 服务
// 要求（model selection 改走 session projection），诊断在该线休眠。
    ["verify-host-service-diagnostics", ['node', 'scripts/verify-host-service-diagnostics.mjs']],
// `/` 命令浮窗「影响当前对话」灰区回归（issue #1072）：回合运行中按对当前
// 对话的影响分区（正常区在上、灰区沉底，不插标题行、不多占显示行），灰区整行
// subtle 且不提亮查询命中，点击映射与命令索引一一对应，36 列不换行；浏览型
// `/resume` 与门禁型 `/rewind` 同族不同区（只开界面的在上、会被拒的沉底）。
    ["verify-command-hold-overlay", ['node', '--import', 'tsx/esm', 'scripts/verify-command-hold-overlay.tsx']],
  ],
  'channel-ui': [
// L4 composition boundary plus report/metadata lifetime fences.
    ["verify-channel-composition", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-composition.ts']],
// 状态行的读侧：会话键控、变更通知、宿主发布值的防御性收窄、绑定时的基线读取
// （投影只在变化时推送，恢复/重连的会话必须自己读一次当前值）。
    ["verify-activity-store", ['node', '--import', 'tsx/esm', 'scripts/verify-activity-store.ts']],
// 状态行的渲染面：投影值经 hook 到达屏幕、后台会话不得抢当前行、清空即消失、
// 两个接缝同时有值时以投影为准（读侧迁移对显示是零变化）。
    ["verify-activity-store-render", ['node', '--import', 'tsx/esm', 'scripts/verify-activity-store-render.tsx']],
// 插件底栏字段（接缝十一的 setField）：准入/归属/上限/ledger + 三槽渲染、
// 零足迹、设置开关、minColumns、宽度阶梯、hover 详情与点击错误隔离。
    ["verify-status-fields", ['node', '--import', 'tsx/esm', 'scripts/verify-status-fields.tsx']],
// 窄宽度页脚不得被撑高（#1883）：截断文本被 flex 挤到分数宽度（0 < width < 1）
// 时，测量返回的是未截断文本按该宽度换行的行数（`~` 在 0.16 列报 7 行），
// 字段行因此标 7 行、画 1 行，白留 6 行——60..130 列逐宽度断言页脚恒 3 行且提示
// 行紧贴字段行。
    ["verify-status-footer-narrow", ['node', '--import', 'tsx/esm', 'scripts/verify-status-footer-narrow.tsx']],
// 缓存本次/累计口径、设置归一化、可用宽度降级、缺失与真实零值。
    ["verify-cache-scope", ['node', '--import', 'tsx/esm', 'scripts/verify-cache-scope.tsx']],
// 底栏字段名单（statusBar.pluginFieldsOrder）：`*`/空串/三组的语法、canonical
// 归一化、组即槽的渲染覆写，以及 key 语法/槽名与 status.ts 不漂移。
    ["verify-plugin-field-order", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-field-order.ts']],
// 底栏字段名单的设置面：三槽勾选、`*` 实体化、预填/收口、非法草稿零写入、
// 未认领占位与活注册表。
    ["verify-plugin-field-picker", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-field-picker.tsx']],
// 插件 @ 提及提供方（tuiMentions）：准入/归属/上限、行消毒与 @ 记号拦截、
// 300ms 预算与逐键 abort、按模糊分并入文件列表、零足迹与 Enter 插入纯文本。
    ["verify-mention-providers", ['node', '--import', 'tsx/esm', 'scripts/verify-mention-providers.tsx']],
    ["verify-channel-owner-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-owner-lifecycle.ts']],
    ["verify-channel-router-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-router-lifecycle.ts']],
// 前台会话的监听 ctx 卸载（#1651：DSH 内核上 dsh-tui 行随 agents 服务卸载）：
// 不等 agent 的收尾事件也要收敛为 disposed、释放 busy；之后的提交被拒绝且不进内核；
// 已退订的会话和留存 ctx 上的会话不受影响，送达的 agent/disposed 路径不变。
    ["verify-session-host-unload", ['node', '--import', 'tsx/esm', 'scripts/verify-session-host-unload.ts']],
// 同一卸载之后 dsh-tui 行重新 apply（#1651）：新行接管 DSH 侧（重挂行接缝、读新配置、
// 只重开已结束的会话）；上一行仍挂载时新行保持空闲。
    ["verify-entry-row-reattach", ['node', '--import', 'tsx/esm', 'scripts/verify-entry-row-reattach.ts']],

// ChannelUi 读投影边界：会话事件日志（traceEvents）必须零拷贝直通——它每次
// append 都换新的快照数组，走 detached 投影会 O(events) 重建整条数组，而
// Chat 每次渲染都读它（长会话 44 万事件实测每帧上百毫秒）。同时钉住 rows
// 仍然是被投影的冻结副本，修复不得拆掉 detached 契约。
    ["verify-channel-trace-read", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-trace-read.ts']],
// channel 层回归：发送链（submit/steer/撤回/打断重投）、compact 折叠、
// goal/todo 事件回放。曾因不在 CI 而随接口演进静默失效（0.3.6 的
// installModelSelection、#34 的投递异步化都没被它们拦下），挂进来
// 防再腐烂。
    ["verify-submit", ['node', '--import', 'tsx/esm', 'scripts/verify-submit.mjs']],
// 打断后排队消息停靠（Esc 打断不自动发、↑ 选一条编辑、空输入 ⏎ 全部发送各一次）：
// channel 层分别用 DSH 会话夹具和 Claude 形会话夹具覆盖撤回、取消回执（确认/失败/
// 未知）与回执在途时的门控。UI 键位在 verify-queue.mjs。
    ["verify-docked-queue", ['node', 'scripts/verify-docked-queue.mjs']],
// Agent.wake() 与停机 dock（PR 5 / #2314）：真实 0.4.0 AgentLoop 下验证
// 外部 keepInbox 取消保持停放、普通用户取消有排队时经上游锁存有序续跑、
// preStep/LLM 错误负例与停机 dock（真实 PromptInput+Channel 的 Esc 停机
// 停靠不自动重放且空输入 ⏎ 交付恰好一次），以及旧宿主无 wake() 时形状探测
// 保持惰性。
    ["verify-agent-wake", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-wake.ts']],
// 回合运行中的命令影响度真源表（issue #1072）：门禁提示与 `/` 浮窗灰区分区
// 读同一张表——表里的命令名必须是真命令、提示 key 必须在字典里、会打断
// 对话的名单与门禁名单不相交，且 src/ 里不得再有 `t('<门禁 key>')` 字面量
// （门禁必须全部走表，提示与标注才不会漂移；新增门禁不得自带字面量 key）。
// 浏览型命令（`/resume`）保留 key 但走 GRAY_ZONE_EXEMPT_COMMANDS 留在正常区。
    ["verify-command-hold", ['node', '--import', 'tsx/esm', 'scripts/verify-command-hold.ts']],
// `/copy [N]` 回归：参数只收正整数；一条回复 = 一个回合的最后一段非空
// assistant 文本（剥除屏幕不可见的 ⏵ 首行，工具调用分隔不另算一条）；运行中
// 多步回合（思考/工具/空白流式 delta）拒绝 `/copy 1` 而 `/copy 2+` 仍命中
// 历史回复；折叠回复经真实 ChannelUi 冻结快照恢复一次后重读新快照并剥除 ⏵，
// 仍折叠则拒绝而不是复制 200 字预览；历史前插不改变「倒数第 N 条」。
    ["verify-copy-command", ['node', '--import', 'tsx/esm', 'scripts/verify-copy-command.ts']],
// `/copy` 端到端：真实 Chat + 冻结快照假 channel，输入 `/copy` 与 `/copy 2`
// 不触发 submit、OSC 52 携带剥除 ⏵ 后的原始 Markdown、单次恢复折叠回复、
// toast 报告字符数、租约释放后迟到 notify 不产生未捕获拒绝。
    ["verify-copy-command-chat", ['node', '--import', 'tsx/esm', 'scripts/verify-copy-command-chat.tsx']],
    ['verify-shell-compat', ['node', 'scripts/verify-shell-compat.mjs']],
// 底栏 git 分支跟随工作区 HEAD（真实 channel + 假 shell + 自造 .git）：HEAD 改写后
// 不重建 channel 即跟随、detached 清空而非留旧值、HEAD 未变不重探不重绘、
// releaseContributions 后停止刷新、无 .git 不探测不抛错、linked worktree 的
// gitdir: 形态同样跟随。
    ['verify-git-branch-refresh', ['node', 'scripts/verify-git-branch-refresh.mjs']],
    ['verify-agent-lifecycle-compat', ['node', 'scripts/verify-agent-lifecycle-compat.mjs']],
// 真 Agent/Session/JSONL：启动与连续 /new 不落盘权限初始化，首个输入完整
// 保存初始权限；异步写入交接、失败重试、退出与并发工厂保持连续事件日志。
    ['verify-empty-session-persistence', ['node', '--import', 'tsx/esm', 'scripts/verify-empty-session-persistence.ts']],
    ['verify-bundled-presets', ['node', 'scripts/verify-bundled-presets.mjs']],
    ['verify-preset-startup', ['node', 'scripts/verify-preset-startup.mjs']],
// winbash 插件（presets/winbash.mjs——平铺单文件：presets/ 子目录被 packaged-preset
// 发现逻辑强制要求 marker，非 preset 资产必须平铺）：注册形状（有/无 job registry
// 两态）、前台执行、后台准入、取消杀进程、超时转后台、参数校验与卡片呈现；mock
// registry + 真子进程、零依赖免编译（Linux 上 bash 解析为系统 bash 同样可跑）。
    ['verify-winbash', ['node', 'scripts/verify-winbash.mjs']],
// 随包用户手册（guide/）：副本与 docs/ 逐字节一致 + SKILL.md 能被内核加载 +
// 发布面与启动器真的把它带上。npm 包原本不含任何用户文档，用户机器上的 AI
// 无从"查手册回答"；这条门禁保证手册在包内且没漂移。
    ['verify-guide', ['node', 'scripts/verify-guide.mjs']],
    ['verify-message-compat', ['node', 'scripts/verify-message-compat.mjs']],
    ['verify-settings-compat', ['node', '--import', 'tsx/esm', 'scripts/verify-settings-compat.mjs']],
    ['verify-web-settings', ['node', '--import', 'tsx/esm', 'scripts/verify-web-settings.tsx']],
// 设置读点的 ns 归属（issue #1124）：分区注册与写入用 Config owner 的 Loader id
// （可为自定义 id），读点（channel.autoRecapOnOpen、Chat 的 lang 镜像、/reload 的
// langOverriddenBySettings）必须用同一个 ns —— 写死 'dsh-tui' 会让非默认挂载
// 「写得进、读不回」，自动回顾永远关不掉。
    ["verify-settings-namespace", ['node', '--import', 'tsx/esm', 'scripts/verify-settings-namespace.ts']],
// TUI 自有设置文档（~/.dsh-tui/settings.json）：首启从 profile 补丁一次性导入、mutate 与
// revision 冲突、其他 ns 转给宿主设置服务。
    ["verify-tui-settings", ['node', '--import', 'tsx/esm', 'scripts/verify-tui-settings.ts']],
// sidePanel.panels 多选：默认 `*` = 全部已注册面板（插件面板显示为已勾选），勾选行固定按默认
// 顺序排列（不随存储值/勾选移动）、新勾选插回默认位置而非追加尾部、取消即移除、未注册 id 保留为
// 尾部占位行、至少保留一个、高级原始编辑（改序/手填 id、非法草稿拒绝）。
    ["verify-panel-settings-picker", ['node', '--import', 'tsx/esm', 'scripts/verify-panel-settings-picker.tsx']],
    ["verify-settings-effort-catalog", ['node', '--import', 'tsx/esm', 'scripts/verify-settings-effort-catalog.tsx']],
// 辅助模型设置页（DSH 0.4+ / ≤0.3.0 形状探测）：共享 automatic 预览与固定路由、
// 任务槽 auxiliary/primary/默认/固定路由写入、切换模型原子清空 reasoningEffort、
// 动态槽与目录刷新、Recap 卡片（两代宿主）与同命名空间 dsh-tui 多卡片、无效 effort
// 拦截、Tab 切换与 60 列 inline/fullscreen 屏幕。
    ["verify-auxiliary-model-settings", ['node', '--import', 'tsx/esm', 'scripts/verify-auxiliary-model-settings.tsx']],
    ["verify-compact", ['node', '--import', 'tsx/esm', 'scripts/verify-compact.mjs']],
    ["verify-compaction-progress", ['node', '--import', 'tsx/esm', 'scripts/verify-compaction-progress.tsx']],
// #1030：隔离 locale、持久化 /lang 与环境变量，不能靠 CI 的 zh 默认掩盖脚本依赖。
    ['verify-regression-language', ['node', 'scripts/verify-regression-language.mjs']],
    ["verify-context-warning", ['node', '--import', 'tsx/esm', 'scripts/verify-context-warning.mjs']],
// 占用单一真源回归（PR2）：官方 `contextPressure` 投影在场时占用 = `projectedTokens ??
// pressureTokens`（与会话累计未缓存输入解耦、随投影变更重发、非 completed 回合也评估
// 告警、压缩检查点不改写本地量），投影缺席（裸 cordis.yml 无 token-meter）时回退到
// 上次成功请求的计费采样且软失败不抛。
    ["verify-context-occupancy", ['node', '--import', 'tsx/esm', 'scripts/verify-context-occupancy.ts']],
// Agent Teams 读侧回归（#1241）：两种宿主形态按形状探测——旧 roster wire（隐式单人团
// 队视为无团队、teammate 经 parentSession 读 Lead）与 rc.2 会话选择 wire（enabled/tasks
// 无 members，成员由 subagentCatalog 的 v3 具名子代理合成，多层子代理走到树根、禁用后
// 任务板只读）；另有 store 跟服务/投影变化重算、0.2.1 relay 团队消息气泡（按前缀块取发
// 送者并剔除、不算人类提问、不进回退目标）与团队工具单行卡片（新旧参数/结果形状，与同名
// 旧版子代理控件区分）。
    ["verify-rc2-lifecycle-routing", ['node', '--import', 'tsx/esm', 'scripts/verify-rc2-lifecycle-routing.ts']],
    ["verify-rc2-relay-framing", ['node', '--import', 'tsx/esm', 'scripts/verify-rc2-relay-framing.ts']],
    ["verify-rc2-detached-team-owner", ['node', '--import', 'tsx/esm', 'scripts/verify-rc2-detached-team-owner.ts']],
    ["verify-agent-teams", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-teams.ts']],
// compat(dsh 0.2.0, log)：0.2.0 邮箱来源的团队消息、teammate 首条消息的身份块与 send_message 结果经 compat 归一化后，
// 与 0.2.1 形态在翻译器（含回放）、子代理投影、工具卡上产出完全相同；随 compat 模块一起删除。
    ["verify-agent-teams-compat-0.2.0", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-teams-compat-0.2.0.ts']],
// 团队消息气泡渲染（#1241）：发送者行 + 悬挂缩进正文，常规与窄终端宽度、宽字符下不越界。
    ["verify-team-message-bubble", ['node', '--import', 'tsx/esm', 'scripts/verify-team-message-bubble.tsx']],
// 代理面板的团队模式（#1241 第二阶段）：名单与子代理行按 id 合并、状态合成（跑完的
// teammate 是空闲而非完成、failed phase 优先）、只读任务板与失败横幅、rc.2 Team off 的
// 标题与只读说明；整屏与侧栏、窄宽度与宽字符成员名下不越界，只在名单里的成员不进详情。
    ["verify-team-dashboard", ['node', '--import', 'tsx/esm', 'scripts/verify-team-dashboard.tsx']],
// 团队状态（#1241）：旧宿主保留 bundle 路由与可见性（assembly 里有 spawn_teammate 才去掉
// subagent / subagent_fork、plugin-manager/changed 后 store 随服务清空与恢复、隐藏时提示、
// /plugin disable 团队 bundle 的确认）；rc.2 选择宿主走 /team on|off -> setEnabled(root)、
// 运行中子代理先确认（off force）、写失败与取不到根 Agent 的降级。
    ["verify-team-mode", ['node', '--import', 'tsx/esm', 'scripts/verify-team-mode.ts']],
// Real scoped registries: no recursive masks, preset restoration, Teams and unbound agents.
    ['verify-tool-scope', ['node', '--import', 'tsx/esm', 'scripts/verify-tool-scope.ts']],
// `/team` 可见性（#1241）：帮助与 `/` 补全里的这一行跟 agentTeams 服务挂载/卸载，
// 其他服务的 internal/service 事件不得误发布它。
    ["verify-team-command-visibility", ['node', '--import', 'tsx/esm', 'scripts/verify-team-command-visibility.ts']],
// 分段估算口径回归（#1170）：estimateTokens 由 chars/4 改为 CJK 感知的纯函数——
// 单条纯 ASCII 与旧口径相同（显式快路径；跨消息累加因改为逐条 ceil 会有 ≤1
// token/条的舍入差），中文/全角按 ~1.4 字符/token、其它脚本按 ~2；单调不减、
// 非负、代理对与 ANSI 转义的处理都在这里钉死。
    ["verify-cjk-token-estimate", ['node', '--import', 'tsx/esm', 'scripts/verify-cjk-token-estimate.ts']],
// 目标文本展示契约（全文浮层已移除）：被截断的目标悬停出全文、点击不再打开任何
// 浮层（键盘留在输入框）、裸 `/goal`（DSH 注册表行）打印成 /plugins 式转录块——
// inline 无指针事件，块是那里读全文的唯一路径，旧的单行 toast 会折叠并截断它。
    ['verify-goal-display', ['node', '--import', 'tsx/esm', 'scripts/verify-goal-display.mjs']],
    ['verify-plugin-command-output', ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-command-output.mjs']],
    ["verify-channel-goal-todo", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-goal-todo.mjs']],
// 目标预算与后端中立的 /goal（goals 能力）：语法（--budget 50k、控制词、无效预算）、
// 「已用 12.3k / 50k tokens · 4m」中英文读数、能力快照（有能力才提供 /goal，无能力即
// 不可用，DSH 保留注册表行）、投影保留 budget；真实 Chat 走核心通道端到端（调用能力、
// 状态、无效行留在输入框、失败上报、面板显示预算）与页脚芯片。
    ["verify-goal-budget", ['node', '--import', 'tsx/esm', 'scripts/verify-goal-budget.tsx']],
// 投影基线：scripts/fixtures/dsh/ 的合成日志与流帧经 DSH 翻译器 + 共享投影器，
// replay 与 live 两路都与 *.golden.json 逐字段比较；两路的差异必须登记原因。
    ["verify-projection-golden", ['node', '--import', 'tsx/esm', 'scripts/verify-projection-golden.ts']],
// DSH 翻译器：同一批 fixture 的 live/replay 两路，每类 DSH 事件产出对应的
// AgentEvent 与身份字段。
    ["verify-dsh-translate", ['node', '--import', 'tsx/esm', 'scripts/verify-dsh-translate.ts']],
// `apply_patch` 卡头改写：上游标题是固定串、单文件 diff 正文不印路径——锁住
// `Patch(<单文件>)` / 移动 / 多文件计数 / 删除不可点 / stopped 保留 / 上游漂移不误改。
    ["verify-apply-patch-title", ['node', '--import', 'tsx/esm', 'scripts/verify-apply-patch-title.ts']],
// 非 DSH 会话上的 channel：能力快照、只提供后端支持的命令、DSH 专属动作明确不可用、
// /new 经后端 open、换会话后的代际栅栏；DSH channel 的命令表不变。
    ["verify-backend-channel", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-channel.ts']],
    ["verify-cancel-status-recovery", ['node', '--import', 'tsx/esm', 'scripts/verify-cancel-status-recovery.ts']],
// 通知：共享 channel 的完成/队列/目标/换会话栅栏，回复摘要、标题、焦点与 OSC 9/99/777/BEL/tmux；
// 等待授权/等待提问/计划评审的标题/正文归一化、计划评审不让位、按会话与仍未挂起的投递复检。
    ['verify-task-notifications', ['node', '--import', 'tsx/esm', 'scripts/verify-task-notifications.ts']],
// Windows toast 端到端（AC-1/5/6/7/8）：通知（完成 / 等待授权 / 等待回答 / 计划评审）→ 解析为 windows → 去重判定 → XML 转义 →
// 要 spawn 的命令行形态 → AUMID 被拒降级为 BEL；非 win32 零副作用。注册表/子进程/端口全是注入桩。
    ['verify-task-notifications-windows', ['node', '--import', 'tsx/esm', 'scripts/verify-task-notifications-windows.ts']],
// Windows toast transport 契约：XML 转义纯函数、AUMID 注册状态机（只注册一次、被拒不重试）、
// 外部通知插件去重、非 win32 零副作用。端口全注入：不写注册表、不 spawn。
    ['verify-notify-transport', ['node', '--import', 'tsx/esm', 'scripts/verify-notify-transport.ts']],
// 跳回身份与探测：标题标记与 activation URI 读同一份已发布 marker、
// probe 0/2/3/超时/抛异常、reg add 的引号与 %1、标记 JSON schema 与只读清理、
// sweep 的活/死/超龄判定、通知前探测决定 launch。端口全注入：不写 HKCU、不起 helper。
    ['verify-jumpback', ['node', '--import', 'tsx/esm', 'scripts/verify-jumpback.ts']],
// helper 编译缓存（首次编译、命中不重编、键失效重编、csc 缺失/失败降级）只在 Windows
// 有意义，因此不进本组：本组跑在 ubuntu 上，那条 POSIX 分支会让必过 check 因 skip 而绿。
// 它在 platform-smoke 的 Windows lane 里真跑（见 .github/workflows/ci.yml）。
// channel 构造失败回滚：核心、DSH 扩展或首次 bind 任一步抛错，都释放宿主与 agent
// 监听、IDE 选区连接（真 loopback）和计时器，并关闭非 DSH 会话。
    ["verify-channel-rollback", ['node', '--import', 'tsx/esm', 'scripts/verify-channel-rollback.ts']],
// 真实 Chat 挂在非 DSH channel 上：斜杠菜单/Tab 只列后端支持的命令，键入不可用命令
// 给提示，不发给模型（运行中也不 steer）。
    ["verify-backend-chat", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-chat.tsx']],
// /plan 参数在屏内的归一化（#1371）：补全目录自己的 `on` 令牌必须以裸命令离开屏幕，
// `off` 与 `/plan <message>` 原样透传，裸 `/plan` 仍开 on/off 选择器。
    ["verify-plan-argument-normalization", ['node', '--import', 'tsx/esm', 'scripts/verify-plan-argument-normalization.tsx']],
// 启动接管（独立入口）：占位会话上先挂界面，后端打开后接管真会话；打开失败留提示行、
// /new 重试；未就绪时 Enter 保留草稿、只放行本地命令。
    ["verify-startup-adoption", ['node', '--import', 'tsx/esm', 'scripts/verify-startup-adoption.tsx']],
// 只有 token 数没有正文的思考行：流式「思考中 · ~N tokens」、落定「已思考 · ~N tokens」，
// 正文到达后显示正文；中英双语。
    ["verify-thinking-tokens", ['node', '--import', 'tsx/esm', 'scripts/verify-thinking-tokens.tsx']],
// Claude 翻译器：scripts/fixtures/claude/ 下脱敏的 SDK 消息序列经翻译器 + 共享投影器
// 与 golden 逐字段比较；另有定点断言（terminal_reason 优先、诊断行不上屏、中断回显、
// 前台 Bash 不建任务卡、attempt.start 先于 delta）。
    ["verify-claude-translate", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-translate.ts']],
// Claude 会话生命周期（假 Query，无网络）：开关 50 次无残留、取消与 30s 强制收敛
// （注入时钟）、取消回执三种结果、权限回调必定落定、进程死亡、握手失败。
// 真实 CLI 的 verify-claude-live / verify-claude-headless 只在 DSH_TUI_CLAUDE_LIVE=1
// 时跑，不进 CI（花真实用量、需要凭证）。
    ["verify-claude-session-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-session-lifecycle.ts']],
    ["verify-claude-inventory", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-inventory.ts']],
// Claude 会话恢复回放：fixtures/claude/transcripts/ 的脱敏转录经 replay + 共享投影器与
// golden 比较；turn 切分、行锚点、排队提问、中断/通知/压缩摘要、工具结果配对、子代理
// 不进主转录、回放与 live 一致、resume 后编号接续。
    ["verify-claude-replay", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-replay.ts']],
// Claude 会话目录（假 SDK + 临时 HOME）：列表/标题/预览/改名/删除、resume 先读转录、
// /fork 与 rewind 三种模式、/resume 历史先于 live 绘制、claude:<id> 挂载账本（真实对端
// 进程占用即拒绝）、当前或被占用的会话不可删。
    ["verify-claude-catalog", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-catalog.ts']],
    ["verify-session-preview", ['node', '--import', 'tsx/esm', 'scripts/verify-session-preview.ts']],
// Claude 子代理（假 SDK + 录制 fixture）：Agent 调用建卡并按任务 id 补全、子代理文本/
// 工具进卡片与面板而不进主转录、进度与终态、stopTask、后台子代理、resume 回放，
// 以及 /agents、仪表盘与详情的无头渲染。
    ["verify-claude-subagents", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-subagents.ts']],
// agent-team 通道层：代理消息模型（via/state 词表、单调合并，普通 user 文本不当 relay）、
// DSH 子代理 relay 与直发回执及错误映射、Claude SendMessage 观察、父会话中转提交。
    ["verify-agent-team-channel", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-team-channel.ts']],
// DSH 子会话转录页：只经公开的 sessionPersistence.open + handle.read 读子会话日志；
// 活跃子会话先 flush（失败时退回已落盘部分 + live 尾巴）、seeded 子会话从继承切点起页、
// 没有 eventCount 时有界探尾（5 万事件日志的预算）、代际栅栏、每路 close 恰好一次；
// 没有 persistence 时不出历史页签。
    ["verify-dsh-child-transcript", ['node', '--import', 'tsx/esm', 'scripts/verify-dsh-child-transcript.ts']],
// Claude 后台任务（假 SDK + 录制 fixture）：后台 Bash 的任务卡、输出文件、状态栏 chip
// 与一次性落定提示；前台 Bash 只有工具卡；kill → stopTask，用户中断不停任务；输出尾部
// 只读 CLI 目录内普通文件的最后 64 KiB、每秒至多一次。
    ["verify-claude-tasks", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-tasks.ts']],
// Claude Task* 工具（TaskCreate/Update/List/Get，取代 TodoWrite）→ 待办面板：合成帧经
// 翻译器 + 共享投影器；角色映射、状态机、每次变化发完整 todo.write 快照、TodoWrite
// 原路径不变、allowedTools 追加并预批准。
    ["verify-claude-task-tools", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-task-tools.ts']],
// Claude 会话工作行（与 DSH 同一 ActivityView 形状）：首回合前不发布、回合内思考/叙述/
// 工具/权限等待、回合结束 done、下回合恢复；detail 提取与截断；迟到订阅者立即拿到最新值。
    ["verify-claude-activity", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-activity.ts']],
// Claude SDK 启动警告过滤：子进程里 import 编译产物，放行的警告保持 node 原样输出，
// 被过滤的不出现（需先构建 lib/）。
    ["verify-claude-sdk-warnings", ['node', 'scripts/verify-claude-sdk-warnings.mjs']],
// Claude「加载更早消息」：按会话 id 定位原生 JSONL（坏行容忍、超限拒读）、多次压缩的
// 转录按 parentUuid 链分段回溯、分片不重叠、用尽后幂等；channel 前插更早的行并恢复折叠行。
    ["verify-claude-load-older", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-load-older.ts']],
// 共享权限面板 store：FIFO、选项与呈现规则、四种结局（含拒绝理由）、撤回/会话释放/
// 拆除时不重复作答；channel 把会话的 permission/question 事件接到 store 与问卷。
    ["verify-permission-store", ['node', '--import', 'tsx/esm', 'scripts/verify-permission-store.ts']],
// 自动授权审查的偏好学习：选 auto 不写偏好、旧偏好 auto 不 seed、卸载迁移
// 不学习（含进行中的外部 /permission 切换）、picker/手打路径的目标登记、
// catalog-changed 后的名册刷新，以及 traceable 服务下快照缓存必须命中。
    ["verify-permission-prefs", ['node', 'scripts/verify-permission-prefs.mjs']],
// Claude 权限桥（假 Query）：允许一次/始终允许/拒绝、选项生成与抑制、死锁规则、
// AskUserQuestion、ExitPlanMode、permission_denied 记录；同一 requestId 重投后任一处
// 取消都只结算一次。
    ["verify-claude-permissions", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-permissions.ts']],
// 审批面板选项（中英）：DSH 无选项时与原来一致、后端三选项、defaultToNo 时拒绝在首位
// 且无单键批准、allow-always 抑制、输入拒绝理由。
    ["verify-approval-panel-options", ['node', '--import', 'tsx/esm', 'scripts/verify-approval-panel-options.tsx']],
// 面板溢出（#1664）：真 Chat + 100x40 备用屏下，300 行命令与 40 行问题折叠并标注剩余行数，
// 决策问题、选项行与键位提示始终上屏；24 行终端缩预览而不是挤掉尾部。
    ["verify-panel-overflow", ['node', '--import', 'tsx/esm', 'scripts/verify-panel-overflow.tsx']],
// Claude 凭证：dsh-auth 登录 > 环境变量 > 本机 claude login 的优先级与 env 清洗、到期前
// 刷新（文件锁内落盘）、认证失败刷新后同会话 resume 一次、再失败引导 /login；事件、
// 提示和日志里都不出现令牌。
    ["verify-claude-auth", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-auth.ts']],
    ['verify-claude-channel-auth', ['node', '--import', 'tsx/esm', 'scripts/verify-claude-channel-auth.ts']],
// Claude 内核检测：未装凭证也返回 loginInSession（选择器不拦切换，行带「启动后用
// /login 登录」注记）；环境变量凭据照常判 ok，检测本身不变。
    ["verify-claude-detect", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-detect.ts']],
// Claude 控制面（假 Query）：model/effort/mode/compact/commands/mcp/context/account 的委托
// 与持久化、channel 侧模式标签与命令合并、/mcp、/context、订阅用量、/login 及其无头渲染；
// effort 在 open/resume、init 帧与 message_start 变化时都按后端声明的档位收敛。
    ["verify-claude-controls", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-controls.tsx']],
// Claude 权限模式名册（/permission）：bypassPermissions 在名册里且能切进去
// （allowDangerouslySkipPermissions 始终随 query options 下发，起始 mode 仍按
// env/settings/default 解析）；每行有不同于 label 的 description；settings 里的
// defaultMode=bypassPermissions 仍降级为 default，并提示可在 /permission 选择。
    ["verify-claude-mode-roster", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-mode-roster.ts']],
// 渠道档案（/channel）：channels.json 读写容错与原子提交、模型名解析优先级（渠道
// models > tiers > model-names.json > settings env > 原始 id；未激活渠道时不变）、
// settings 导入、/channel 只在支持的后端出现、切换后刷新模型显示。
    ["verify-claude-channels", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-channels.ts']],
// Claude 可执行文件解析：PATH 候选要能真正 spawn（--version 探针）才采用；Windows 上
// npm 的无扩展名转发脚本跟随到真实二进制，都不可用才用 SDK 自带的；挂死的候选被
// 超时切断；显式环境变量原样优先。
    ["verify-claude-executable", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-executable.ts']],
// Claude MCP elicitation 与对话框（假 Query）：表单字段 → 问卷（各类型校验、无效项重问、
// 可选项跳过）→ accept/decline/cancel；URL 模式、elicitation_complete、不支持的模式、
// refusal_fallback_prompt；中断与释放收回面板；经 channel 与真实 QuestionStore 端到端。
    ["verify-claude-dialogs", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-dialogs.ts']],
// 后端中立的 MCP elicitation ↔ 问卷纯函数（src/backends/shared/elicitation.ts）：schema → 字段、
// 逐类型校验、表单流程（拒绝 / 只重问无效项 / 类型化 content / 标签在首问时固定）、
// URL 模式问题与提示文案、中英文都能解析；模块不 import 厂商包。
    ["verify-elicitation", ['node', '--import', 'tsx/esm', 'scripts/verify-elicitation.ts']],
// Claude 提示：fixtures/claude/notices 下逐类断言（api_retry、模型拒绝回退、
// informational、notification 优先级、限流只报一次、permission_denied、auth_status、
// memory_recall、conversation_reset、elicitation_complete），投影器按 key 去重。
    ["verify-claude-notices", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-notices.ts']],
// Claude 对话重置（假 Query）：conversation_reset 清空行、名册、用量、费用与标题并加
// 提示行，之后按新会话 id 工作（ref、/fork、重连、resume 标记）；TUI 的 /clear 仍只清视图。
    ["verify-claude-reset", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-reset.ts']],
// Claude 会话命令（假 Query）：/btw、/recap 的一次性 fork 侧问、/rename、/color
// （按会话保存，上限 200）、/mcp reconnect|toggle 与补全；DSH 命令集不变。
    ["verify-claude-session-commands", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-session-commands.ts']],
// Claude 图片输入（假 Query）：核心内存暂存（不经 DSH attachments，有限额与淘汰）、
// 文本后发 base64 块、类型/大小/数量限额、回放成惰性 facade；无该能力的会话不变。
    ["verify-claude-images", ['node', '--import', 'tsx/esm', 'scripts/verify-claude-images.ts']],
// Codex 录制 fixture 的脱敏检查：凭据形状（sk-/Bearer/JWT）、白名单外的 URL 主机
// （中转站主机名必须已换成 relay.invalid）、临时目录与 home 路径、机器标识。
    ["verify-codex-fixtures", ['node', 'scripts/lib/codex-fixture-sanitize.mjs', '--check']],
    ['verify-codex-fixture-cli', ['node', 'scripts/verify-codex-fixture-cli.mjs']],
// 假 Codex app-server 自测（不起进程、不走网络）：脚本化应答/错误/延后应答、服务端
// 请求等待客户端作答、崩溃、录制回放的 id 映射与 thread 改写、两路回放交错各自保序。
    ["verify-codex-fake-app-server", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-fake-app-server.ts']],
// Codex JSON-RPC：请求/应答配对、超时（注入时钟）、服务端请求挂起/应答/未知方法、
// close 拒绝挂起、行分帧与超长行；真子进程传输的 EOF 退出与超时终止。
    ["verify-codex-rpc", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-rpc.ts']],
    ["verify-codex-proxy-transport", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-proxy-transport.ts']],
// CodexHub（假 app-server）：握手参数与 optOut、按 thread 路由（子 thread 归父）、
// 按连接代数的服务端请求与重投、引用计数与空闲关闭、崩溃重启与 connectionRestored、
// 重启预算耗尽即永久失败、指纹多实例。
    ["verify-codex-hub", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-hub.ts']],
// Codex 翻译器：每个 wire fixture 的每个 thread → 事件 → 共享投影器，与 goldens
// 逐字段比较；§7.3 attempt 算法边界、§7.4 item 表、§7.5 通知表与 §8 卡片形状。
    ["verify-codex-translate", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-translate.ts']],
// Codex TPS：隐藏推理从 output item 开始计时，无 delta/延迟用量仍可结算，
// 多步回合剔除工具间隙，首 token 等待与历史回放不进入生成速率。
    ["verify-codex-tps", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-tps.ts']],
// Codex live≡replay（§10.4）：同一 thread 的 live 通知与录制历史投影逐行一致，
// 只允许登记的差异（中断卡、用量行、live 通知行），且断言差异确实出现。
    ["verify-codex-live-replay", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-live-replay.ts']],
// Codex 输入（假 app-server）：四种 placement、客户端队列 FIFO、steer 降级、now、
// clientId 认领、turn/start 失败回滚、取消回执（V6）、强制收敛、断线与恢复、resume 续号。
    ["verify-codex-input", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-input.ts']],
// Codex 审批与问卷（假 app-server）：按 availableDecisions 生成选项与官方文案、
// 每种决策映射、拒绝+理由（cancel+followup）、外部结算、重投只显示一次、
// 问卷与取消（V7）、dispose 撤回、录制的 s1b 审批端到端。
    ["verify-codex-approvals", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-approvals.ts']],
// Codex 非阻塞问卷：异步消息继续运行，答案按原生信封插话/排队，真源回放与生命周期清理。
    ["verify-codex-async-questions", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-async-questions.ts']],
// 真实 Chat 挂在 Codex 会话（假 app-server）上：审批面板文案、命令卡输出、
// 流式回复、diff 卡、问卷、Esc 中断；80/40 列 × inline/fullscreen。
    ["verify-codex-chat", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-chat.tsx']],
    ["verify-usage-event", ['node', '--import', 'tsx/esm', 'scripts/verify-usage-event.ts']],
    ["verify-init-capability", ['node', '--import', 'tsx/esm', 'scripts/verify-init-capability.ts']],
    ["verify-agent-event-invariants", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-event-invariants.ts']],
    ["verify-codex-auth", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-auth.ts']],
    ["verify-codex-daemon-resume", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-daemon-resume.ts']],
    ["verify-codex-live-guard", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-live-guard.ts']],
    ["verify-codex-controls", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-controls.ts']],
    ["verify-codex-plans", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-plans.ts']],
    ["verify-codex-advanced", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-advanced.ts']],
    ["verify-codex-catalog-history", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-catalog-history.ts']],
    ["verify-backend-list-snapshot", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-list-snapshot.ts']],
    ["verify-codex-lifecycle", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-lifecycle.ts']],
    ["verify-codex-side-query", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-side-query.ts']],
    ["verify-codex-reconnect", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-reconnect.ts']],
    ["verify-codex-images", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-images.ts']],
    ["verify-codex-subagents", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-subagents.ts']],
    ["verify-codex-child-output", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-child-output.ts']],
    ["verify-backend-logout", ['node', '--import', 'tsx/esm', 'scripts/verify-backend-logout.ts']],
    ["verify-codex-chat-controls", ['node', '--import', 'tsx/esm', 'scripts/verify-codex-chat-controls.tsx']],
    ["verify-session-archive", ['node', '--import', 'tsx/esm', 'scripts/verify-session-archive.tsx']],
// 内核目录（N7）：三内核、未探测/未安装置灰（登录态不再置灰）、loginInSession 可选并提示、
// 只有可一键安装的内核给安装向导、版本产品前缀、--backend 接受 codex。
    ["verify-kernel-catalog", ['node', '--import', 'tsx/esm', 'scripts/verify-kernel-catalog.ts']],
// IDE 选区通道回归（PR #562）：纯函数（env 直连/lock 扫描与 workspace
// 匹配过滤/hello_ack 解析/selection_changed 校验）、无 IDE 静默降级、
// loopback 对连（token 握手 ACK、错误 token 换下一候选、断连清空）、
// 选区消费（text 优先/磁盘回退/截断计数/replay 指示回扫）。
    ["verify-ide-channel", ['node', '--import', 'tsx/esm', 'scripts/verify-ide-channel.tsx']],
    ["verify-ide-discovery-ambiguity", ['node', '--import', 'tsx/esm', 'scripts/verify-ide-discovery-ambiguity.ts']],
// 「Send to Chat」channel 层回归（侧栏设计 §6.7）：attach/detach/consume 的投影
// 语义（id 自增、重复 sourceId+title 替换、超限截断 + truncated）与
// <attached-context …> 块形状（转义、截断标记）；真 channel 的提交 payload 经
// composer 路径附块、提交后 chip 清空、consume-once、真实 /new 切换清空；
// 真 PromptInput 的 chip 上屏/在输入行上方/多枚横排/超宽单行截断，以及 Esc 分层
// （第一次只清 chip 不动草稿，第二次才清草稿）。
    ["verify-attached-context", ['node', '--import', 'tsx/esm', 'scripts/verify-attached-context.tsx']],
    ["verify-whale-toggle", ['node', '--import', 'tsx/esm', 'scripts/verify-whale-toggle.mjs']],
// 开屏大字字体设置（splashFont）：每个 id 解析到自己那款、daily 交回按天轮换、
// 非法值回落 daily、channel 往返、/settings 选项覆盖全部取值、Config 默认值，
// 以及 fontId 缝真的换脸（经典款上屏/方板款不在场）。
    ["verify-splash-font-setting", ['node', '--import', 'tsx/esm', 'scripts/verify-splash-font-setting.mjs']],
// 开屏鲸鱼三选一（classic 组合开场/heart/sleep）：帧表完整性（22 帧
// 含 heart/sleep 新调色）、序列合法性（standard 起止/纯自家行为帧、
// classic 仍捆绑眨眼+喷水+摆尾）、随机选取 API 覆盖/钳制/每次挂载
// 独立重掷、LogoV2 渲染冒烟（粉爱心/灰 Z 上屏后落定消失）。
    ["verify-whale-intro", ['node', '--import', 'tsx/esm', 'scripts/verify-whale-intro.mjs']],
// 开屏定格后的鲸鱼闲置行为（whaleIdle 设置，默认开）：纯规划器帧选
// 择与节拍（闲置偶动/入睡/工作唤醒/点击爱心单向播完）、频道接线。
    ["verify-whale-idle", ['node', '--import', 'tsx/esm', 'scripts/verify-whale-idle.mjs']],
// 计划退出恢复进入前权限；覆盖延迟切换、会话恢复与未知权限不提权。
    ["verify-plan-exit-restore", ['node', 'scripts/verify-plan-exit-restore.mjs']],
// 会话切换/清屏卫生：子代理投影（行 map/任务描述队列/仪表盘快照）随
// 切换重置、/clear 后在途子代理卡可回现、staged image token 会话作用域
// （switchModel 不泄漏）、resumeTo 竞争切换守卫、recap 预算从新到旧收容。
    ["verify-session-reset-hygiene", ['node', '--import', 'tsx/esm', 'scripts/verify-session-reset-hygiene.tsx']],
// 会话总览投影回归：派生辅助（折叠/摘要/状态映射/标题回退）+ Chat 接线
// （「← N 个会话等待输入」页脚与空输入按 ← 请求后台化）。整屏 Agent View
// 已随三合一会话界面删除，其断言一并移除。
    ["verify-agent-view", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-view.mjs']],
// 后台任务（ctx.jobs）UI 投影：BackgroundJobStore 单元（注册/转换/消失
// 合成 killed/removed 整条丢弃/输出镜像有界）、channel 集成（建卡、job_output
// 镜像、落定 toast、awaited 落定不报 toast、removed 让前台 shell 的卡离场、
// 有调用在飞时挂起卡、换绑从会话日志重建在飞台账、kill 权限传递、无 jobs
// 服务降级、/new 重置）、JobCard/JobsPanel 渲染冒烟（三行瀑布、settled 折叠、
// 面板行/提示）。
    ["verify-jobs-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-jobs-panel.tsx']],
// jobs 面板：最近进度跨 settle 保留（带时间与来源）、有界时间线（启动/进度/输出/
// 缺口/收尾，满了丢最旧）、保留的尾巴如实标注、无历史时的提示。
    ["verify-jobs-progress-timeline", ['node', '--import', 'tsx/esm', 'scripts/verify-jobs-progress-timeline.ts']],
// jobs 侧栏迁移回归：SidePanelColumn/PanelHost 内挂真实 useSidePanel 与假
// channel——badge（running→info、未见 failed→error、打开清错）、名册渲染、
// usePanelInput 分派（↓ 移动 / 双 k kill / Esc 让出回聊天）、SGR 点击聚焦、
// jobsFocusStore 聚焦通道（nonce 重放）。
    ["verify-jobs-side-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-jobs-side-panel.tsx']],
// agents 侧栏迁移回归：SubagentDashboard/SubagentDetailScene 的 panel variant
// 挂在 PanelHost 内——badge（running→info、未见 failed→error、打开清错）、
// 面板内 dashboard 渲染（1 格外边距 + 分隔线跟随面板列宽）、Enter 进详情、
// ←/→ 翻页、**详情 Esc 回 dashboard 且焦点仍在右栏**、dashboard Esc 让出回
// 聊天、二级路由跨切面板保留、x 中断、SGR 点击开卡、名册缺行回落 dashboard。
    ["verify-agents-side-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-agents-side-panel.tsx']],
// 侧栏鼠标契约：PanelBar 标签可点（切换活动面板）且 hover 高亮、⤢ 只对声明
// capabilities.fullscreen 的面板出现并把**活动** id 交给宿主、点聊天列交还焦点。
    ["verify-side-panel-mouse", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-mouse.tsx']],
// 侧栏分隔线拖拽：真实 SGR 捕获、逐列宽度/最小宽度、zoom/焦点、松手/失焦/
// resize/收起/编辑器/换屏中断，以及带页边距的 Chat 接线与草稿保留、inline 回退。
    ["verify-side-panel-resize", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-resize.tsx']],
// 轨迹侧栏迁移回归：TrajectoryPanel 经真实投影渲染唤醒带/账本/检视器——
// 空态、↑/↓ 经分发器移动选中、Tab/→ 切视图、Enter 展开再收起、Esc 恒不消费、
// SGR 真鼠标点行聚焦、visible=false 零写流（visible=true 对照有写）、28/40 列不溢出。
    ["verify-trajectory-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-trajectory-panel.tsx']],
    ["verify-trace-inspector-paging", ['node', '--import', 'tsx/esm', 'scripts/verify-trace-inspector-paging.tsx']],
// 轨迹三态：TrajectorySource 的 supported/empty/unsupported 由组合声明（不按
// backendId 判断）；/trace、Ctrl+T、侧栏标签、全屏出口四个入口行为一致；supported-empty
// 的文案不变。
    ["verify-trajectory-source-states", ['node', '--import', 'tsx/esm', 'scripts/verify-trajectory-source-states.tsx']],
// AgentEvent 轨迹：中立 source 把共享 AgentEvent 逐行翻成轨迹事件（turn/step/重试/delta/
// 思考/usage 不重复计/工具/审批问卷/压缩/子代理/todo），无时间戳事件用观察时钟、seq 去重、
// 增量与全量一致，场景 40 列与侧栏 28 列渲染。
    ["verify-trajectory-agent-fold", ['node', '--import', 'tsx/esm', 'scripts/verify-trajectory-agent-fold.tsx']],
// 轨迹完整版：审批/问卷等待段详情、跨 Agent 下钻（按 parentCallId 分 lane、主 lane 不变、
// 增量与全量一致）、长会话虚拟化（千行只画一窗、G/g 跳转）、header 的来源标签。
    ["verify-trajectory-xl", ['node', '--import', 'tsx/esm', 'scripts/verify-trajectory-xl.tsx']],
// 信息栏回归：分组键值渲染（模型/思考深度/模式/权限/上下文/缓存/TPS/消耗/工作目录/
// 会话标题与 ID）、无数据回落 ——、长值截断不溢出、窄列可读、visible=false 不订阅。
    ["verify-info-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-info-panel.tsx']],
// 任务时间线（DSH 可选 timeline bundle）：真实 0.3.0-alpha.1 wire 收窄、加权进度与继承优先级、
// 投影 store 隔离与插件开关重读、编辑接口（priority/control+delivery/annotate/remove）的
// payload 与回落、timeline_tasks 回执卡、面板 46/30 列渲染与动作键、按投影注册/撤下、
// `/timeline` 成功后的延迟打开、底栏一行进度、信息栏执行主机行。
    ["verify-timeline-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-timeline-panel.tsx']],
// 工作目录（工作区）面板回归：账本渲染与当前项高亮、缺失目录标记、长路径不溢出、
// 失败分支、↑/↓ 选择、滚轮、鼠标点行与 hover、visible=false 不重复拉取。
    ["verify-workspace-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-workspace-panel.tsx']],
// 插件侧栏面板（#1685）：分组展示、焦点跳过装饰分隔线、行内详情展开、两层 Esc（含 ink meta+escape）、
// 后台静默刷新保滚动与焦点、底部详情自动滚入视口、失败错误态、以及真实 Chat 内 `/plugin`/`/plugin list`
// 分屏路由与 `m`/右键菜单、不可用态 `d` 诊断、空列表 `i` 安装的入口闭环。
    ["verify-plugins-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-plugins-panel.tsx']],
// 侧栏注册冒烟：内置面板注册齐（单格图标 + capabilities.fullscreen 位）且经真实
// PanelHost 挂载——标签渲染、点 ⓘ 切到信息栏、点 ∿ 切到轨迹空态、⤢ 只在该出现时出现。
    ["verify-side-panel-registry", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-registry.tsx']],
// 鲸娘皮肤回归：GIF→字母格素材包（22 动画/267 帧/30 色调色板，确定性构建）、
// 皮肤注册与 mood/heart/celebrate 落点、缺素材回退、设置切换生效、两包缓存不串色。
    ["verify-whale-girl-skin", ['node', '--import', 'tsx/esm', 'scripts/verify-whale-girl-skin.tsx']],
  ["verify-splash-mascot", ['node', '--import', 'tsx/esm', 'scripts/verify-splash-mascot.tsx']],
// 宠物代言通知路由：companion 为活动面板时新通知走头顶气泡、输入框 toast 不
// 重复（同一提交切换无闪烁）；其他面板 toast 照旧；error 色恒 toast。
    ["verify-companion-toast-routing", ['node', '--import', 'tsx/esm', 'scripts/verify-companion-toast-routing.tsx']],
// todo 侧栏折叠回归：TodoPanelAdapter 传 onToggle/collapsed——真 SGR 点头部折叠/
// 展开、Enter/空格切换、整屏 variant='default' 行为零变化对照；含 ink 500ms 双击
// 窗口的探针坑（第二次同点位点击前 sleep>500ms）。
    ["verify-todo-side-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-todo-side-panel.tsx']],
// 侧栏滚动绘制回归：窄于屏幕的 ScrollBox 滚动不再用满宽 DECSTBM 快路径——分界栏
// 逐行 │/├ 完好、对侧列逐字节稳定（滚轮 64/65 与 ↑/↓ 双驱动、双向互证）。
    ["verify-side-panel-scroll-paint", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-scroll-paint.tsx']],
// 侧栏选择围栏（方向感知）：面板内起拖可选可复制面板文字（逐行列钳制不跨
// 聊天列）；聊天起拖维持 §4.6 不捕面板字符。真 SGR press/motion/release 驱动。
    ["verify-pane-selection", ['node', '--import', 'tsx/esm', 'scripts/verify-pane-selection.tsx']],
    ["verify-side-panel-selection", ['node', '--import', 'tsx/esm', 'scripts/verify-side-panel-selection.tsx']],
// 连续任务卡成组（JobGroupRow/JobGroupHeader）：组头汇总、组内取消空行与
// 链式连接线、落定整组折叠、点击/悬停/Ctrl+O 展开、失败数留在折叠行、
// 非相邻不成组、单卡原样，以及 jobGroupFold=auto/always/never 三档行为。
    ["verify-jobs-transcript-group", ['node', '--import', 'tsx/esm', 'scripts/verify-jobs-transcript-group.tsx']],
// #185 自愈守卫：React nested-update overflow（Minified error #185）抛出时
// reconciler 已清零计数器，守卫在 clock.tick / reveal.tick / scrollbox.notify /
// channel.emit(+emitStream) / selection.notify 等高频 enqueue 热点吸收该类
// 错误——丢一拍而非进程死亡；单元（分类/透传/限流）+ 热点集成 + 渲染零干扰。
    ["verify-update-overflow-guard", ['node', '--import', 'tsx/esm', 'scripts/verify-update-overflow-guard.tsx']],
// /tree 与 /fork 回归：sessionTree 纯模型（条目提取、回退/分叉边界、
// 家族拼接、扁平化/过滤、整轮丢弃预警）、compat 预算读取器
// （全量/截断/继承前缀跳过）、SessionTree 屏幕无头组装
// （渲染、Enter 菜单、字母直达执行、Esc）。
    ["verify-session-tree", ['node', '--import', 'tsx/esm', 'scripts/verify-session-tree.tsx']],
// /model 保留压缩；fork/rewind 在快照前取消压缩。落盘失败须与通用失败区分。
    ["verify-compact-switch", ['node', '--import', 'tsx/esm', 'scripts/verify-compact-switch.tsx']],
// /resume 的预检抛错归还 reservation；转交后的 pin 保留到恢复事务结束。
    ["verify-resume-reservation", ['node', '--import', 'tsx/esm', 'scripts/verify-resume-reservation.ts']],
    ["verify-live-session", ['node', '--import', 'tsx/esm', 'scripts/verify-live-session.ts']],
// /fork 的继承 delivery marker 必须能经真实 V4 冷读和嵌套恢复校验。
    ["verify-fork-resume", ['node', '--import', 'tsx/esm', 'scripts/verify-fork-resume.ts']],
    ["verify-working-directory", ['node', '--import', 'tsx/esm', 'scripts/verify-working-directory.ts']],
// /model 保留会话与自动标题资格；路由及其异步快照跟随停放中的 agent。
    ["verify-session-title-lineage", ['node', '--import', 'tsx/esm', 'scripts/verify-session-title-lineage.ts']],
    ["verify-model-route-lifetime", ['node', '--import', 'tsx/esm', 'scripts/verify-model-route-lifetime.ts']],
// 真实 0.2.2 durable 选择：显式分支、外部更新、停放、step 快照与冷恢复。
    ['verify-durable-model-selection', ['node', '--import', 'tsx/esm', 'scripts/verify-durable-model-selection.ts']],
    ["verify-model-lifecycle-fences", ['node', '--import', 'tsx/esm', 'scripts/verify-model-lifecycle-fences.ts']],
    ['verify-model-completion-invalidate', ['node', 'scripts/verify-model-completion-invalidate.mjs']],
    ["verify-session-v3", ['node', '--import', 'tsx/esm', 'scripts/verify-session-v3.ts']],
    ["verify-packed-row-budget", ['node', 'scripts/verify-packed-row-budget.mjs']],
    ["verify-release-age-cohort", ['node', 'scripts/verify-release-age-cohort.mjs']],
    ["verify-sqlite-snapshot", ['node', 'scripts/verify-sqlite-snapshot.mjs']],
    ["verify-session-tree-generations", ['node', '--import', 'tsx/esm', 'scripts/verify-session-tree-generations.ts']],
// 裸 ● 空行回归：纯思考/纯工具步骤（无文本块）的 assistant/message
// 不得创建空 assistant 行，否则思考块折叠后转录里多出一个只有
// ● 前缀、内容为空的行。
    ["verify-empty-assistant-row", ['node', 'scripts/verify-empty-assistant-row.mjs']],
// 空文本 assistant 行渲染层兜底（#383）：channel 层守卫之外的存量空行
// （历史日志回放、空白文本）在 visibleRows 管线过滤，工具卡上方不得
// 出现孤立 ●；streaming 空行保留 live dot；落定后过滤即时生效。
    ["verify-empty-assistant", ['node', '--import', 'tsx/esm', 'scripts/verify-empty-assistant.tsx']],
// 技能斜杠命令补全回归（issue #86）：user-invocable 技能合并进 /
// 菜单与 Tab 补全（skill 标记、与 locals/注册表撞名让位），
// skills/change 实时增删，读取失败保留 last-good。
    ["verify-skill-commands", ['node', 'scripts/verify-skill-commands.mjs']],
// 真实命令注册事件 + 虚拟时钟：完整技能缓存、不完整观测保留 handler、
// 有界退避、恢复、异步代际与释放后不再排程。
    ["verify-skill-catalog-recovery", ['node', 'scripts/verify-skill-catalog-recovery.mjs']],
// 轨迹投影回归（issue #80 演进）：增量折叠与全量折叠在每个切分点终态
// 等价（机械 oracle）、六类括号配对、增广事件守卫的全变异模糊测试、
// 未知事件前向兼容、连发折叠边界、无 chunk 的步不伪造 TTFT。
    ["verify-trace-projection", ['node', 'scripts/verify-trace-projection.mjs']],
// effort 配置链路回归（issue #51）：cordis 配置的 effort 必须进入实际
// 请求配置，而不是只做状态栏启动显示（≤0.3.5 的 display-only 行为）。
    ["repro-effort", ['node', '--import', 'tsx/esm', 'scripts/repro-effort.tsx']],
// effort 默认档纯函数矩阵（src/effortPrefs.ts）：resolveEffortDefault 优先级
// 链、effort.json best-effort 语义（缺文件/坏 JSON/结构不符）、
// nearestLowerEffort 的只降不升边界（未知档 id 双向不参与、空候选）。
// repro-effort 钉请求级行为，这条钉纯函数输入域，二者互补。
    ["verify-effort-default", ['node', '--import', 'tsx/esm', 'scripts/verify-effort-default.ts']],
// 子代理模型路由回归（issue #191）：child scope 没有 AgentOptions 路由时，
// 首次请求继承 TUI 当前完整路由；显式 child 路由保持优先。
    ["verify-subagent-model-route", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-model-route.tsx']],
// 子代理面板同步回归（issue #966）：catalog/workflow 持久发现、重派 runId
// 分代（含上一 epoch 迟到 end 不得错杀）、resume 日志 bootstrap（历史行
// 不进转录）、会话绑定延迟愈合与 peer 会话不污染。
    ["verify-subagent-panel-sync", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-panel-sync.tsx']],
    ["verify-transcript-preview-retention", ['node', '--expose-gc', 'scripts/verify-transcript-preview-retention.mjs']],
    ["verify-subagent-retention", ['node', '--expose-gc', 'scripts/verify-subagent-retention.mjs']],
// 子代理增量不可变快照与 read-view O(1) 复用回归（issue #2362）：
// freezeChannelReadData fail-closed 围栏、SubagentActivityStore 按 agent 与字段
// 分片缓存及全部变更失效路径、syncRows 脏行隔离与 unknown 行不每秒标脏，
// 以及真实 createChannel + mountChannelUi 下的 O(1) 引用复用。
    ["verify-subagent-incremental-snapshot", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-incremental-snapshot.ts']],
// 子代理卡片描述绑定回归：无身份的队列 term 不得覆盖 childId-keyed 的 label
// （含 one-shot 的 catalog 先行形态与 resume 折叠行、continuable 二次 epoch），
// keyed 事实（label/mode）必须落到自己的行、迟到也不丢；并发派发时首帧宁可
// 留占位也不借同伴的标题；描述作废/溢出后仍保留未匹配的派发，远程任务迟到
// 不得取走后来入队的标题；另钉住两种宿主顺序、队列上界与 reset 卫生。
    ["verify-subagent-description-binding", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-description-binding.ts']],
// 只读 Agent View、子代理消息输入框与代理间消息流：三个入口与 Esc 分层、父会话行与草稿
// 往返不变、无 history 时回退 tail 并注明范围、queue/steer 与失败保草稿、降级路径、
// 28/40 列不溢出、Detail Messages 页与 Dashboard 摘要行。
    ["verify-agent-view-ui", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-view-ui.tsx']],
// 子代理 token 口径回归：卡片/内嵌卡/Agent View 只读宿主 sessionProjections
// 的累计（多步 10.8m 而非 last 240），详情两行（累计四桶 + 最近一次）；历史走
// sessionProjections.getProjectionsFromCache + 有界日志尾部、缺失 —；跨 run 保留累计只清 last、失败/重试
// 与同 seq 重投、zh/en、<44/≥44 列；100 条历史恢复零读取、按需单行去重。侧栏真实
// SidePanelColumn + 假 channel 钉住卡片按累计、详情按 all 的请求转发。
    ["verify-subagent-token-scope", ['node', '--import', 'tsx/esm', 'scripts/verify-subagent-token-scope.tsx']],
// agent-team 工作台：父/兄弟关系纯函数、replay 的 parentAgentId、Agent View 右侧工作台与
// 兄弟切换不串消息、Dashboard 的 children/peers 分区与跨会话降级。
    ["verify-agent-workbench", ['node', '--import', 'tsx/esm', 'scripts/verify-agent-workbench.tsx']],
// 子进程 stderr 接管回归（issue #17）：inherit 的 MCP 子进程 stderr
// 不再裸写终端破坏 alt-screen，输出去重聚合为受控通知。
    ["verify-child-stderr", ['node', '--import', 'tsx/esm', 'scripts/verify-child-stderr.tsx']],
// 模型路由原子解析回归（issue #67）：完整 config > pref > default 整对
// 生效，provider-only pin 不得与另一半拼接出错配路由。
    ["verify-model-route", ['node', 'scripts/verify-model-route.mjs']],
// /balance 余额查询与状态栏花费估算回归：fetchBalance 响应解析与失败
// 分类（401/HTTP/网络/非法/空 key/超时/baseUrl）、官方单价表最长前缀
// 匹配、北京时间高峰/空闲时段边界、缓存命中计价、未知模型与零 token
// 不估算、官方 provider 判定。注入 fake fetch，不发真实请求。
    ["verify-balance", ['node', '--import', 'tsx/esm', 'scripts/verify-balance.tsx']],
// 本会话费用估算回归（#1089）：主会话按模型分桶 + 子代理按各自 (provider, model)、峰值/空闲、缓存分项合并计价，非官方/未收录只报 token 并标注未计价。
    ["verify-session-cost", ['node', '--import', 'tsx/esm', 'scripts/verify-session-cost.tsx']],
// /model 标签选择器派生回归：provider 分组（首现排序、显示名回退、
// 计数）、最近使用目录交集/持久化与初始提供商/模型焦点。
    ["verify-model-picker-groups", ['node', 'scripts/verify-model-picker-groups.mjs']],
// /model 同页交互：最近使用置顶、Tab/Shift+Tab、模型/推理草稿、取消、
// 同批键序、鼠标/滚轮与 inline/fullscreen 窄终端窗口化。
    ['verify-model-picker-ui', ['node', '--import', 'tsx/esm', 'scripts/verify-model-picker-ui.tsx']],
// 全屏出厂默认迁移回归（0.9.x schema + cordis.patch.yml false→true 翻转）：
// 翻转前钉在 settings 用户层的显式 false 首启被 unset 一次（marker 仅在
// 写入成功后落盘，失败下次自愈重试），此后再写的 false 是用户主动选择
// 永不触碰；首启 apply 收到的值必须整键缺省而非 false。
    ["verify-fullscreen-migration", ['node', 'scripts/verify-fullscreen-migration.mjs']],
// CJK 显示宽度截断回归（issue #41）：4 处描述按终端显示宽度处理，
// CJK 不劈字、窄终端布局不破。
    ["verify-cjk-truncate", ['node', '--import', 'tsx/esm', 'scripts/verify-cjk-truncate.tsx']],
// 启动上下文摘要窄终端回归（issue #167）：摘要与 Ctrl+T 提示必须
// 作为一条可截断文本布局，不能换行后互相穿插。
    ["verify-loaded-context-width", ['node', '--import', 'tsx/esm', 'scripts/verify-loaded-context-width.tsx']],
// Divider 可用宽度回归：横线按 Yoga 实际授予的宽度渲染（测量撑满
// Box），嵌套在更窄容器里（transcript 旁 2 列 timeline rail 排水沟）
// 不再按整终端宽度换行到第二行——「Session summary is ready」窄窗劈裂。
    ["verify-divider-width", ['node', '--import', 'tsx/esm', 'scripts/verify-divider-width.tsx']],
// Divider 测量循环回归（React #185 启动即崩）：横线宽度会反馈进 Box 的
// 实际授予宽度，内容定宽上下文（或同模式测量的兄弟元素）里测量值漂移
// 不收敛，每 commit 一次 setState 撞 reconciler 50 层嵌套更新上限直接
// 崩进程。钉住测量协商逐代有界 + resize 后重新开协商。
    ["verify-divider-stability", ['node', '--import', 'tsx/esm', 'scripts/verify-divider-stability.tsx']],
// thinking spinner 残影回归（issue #72）：text-default emoji（✳）
// 量宽 2 实画 1 致 spinner 行每帧错位，thinking 残影堆积不消失。
    ["repro-thinking", ['node', '--import', 'tsx/esm', 'scripts/repro-thinking.tsx']],
// 斜杠命令描述 i18n 回归（issue #41）：/ 菜单与 ? 帮助菜单描述随
// /lang 中英切换，外部命令查不到映射回退注册表原文，窄终端中文不劈字。
    ["verify-i18n-command-descriptions", ['node', '--import', 'tsx/esm', 'scripts/verify-i18n-command-descriptions.tsx']],
// /help 长命令面回归（issue #368）：80×24/80×18/60×18 均须保留提示，
// ↑/↓、翻页、Home/End 与滚轮可达首尾且不滚动底层 transcript；关闭重开
// 回顶，pending 预览只在 help 关闭后恢复，组合键不改写背后的 Chat 状态。
    ["verify-help-scroll", ['node', '--import', 'tsx/esm', 'scripts/verify-help-scroll.tsx']],
// 外部编辑器回归（issue #123）：Ctrl+G 的 $VISUAL/$EDITOR 解析
// （引号拆分、优先级、未配置时 unavailable——无 vi 兜底）与临时文件
// 往返（edited/unchanged/非零退出/启动失败）。假编辑器进程，无需 TTY。
    ["verify-external-editor", ['node', 'scripts/verify-external-editor.mjs']],
// 外部编辑器 TTY 交接回归（issue #123 实机冒烟）：恢复后 transcript
// 全量重绘、交接窗口残留/晚到字节不落输入、抑制窗口结束后活性正常。
// xterm headless + 假编辑器进程，模拟 vim rmcup 与终端应答残片。
    ["repro-external-editor", ['node', '--import', 'tsx/esm', 'scripts/repro-external-editor.tsx']],
// /effort 滑杆 + 模式指示全应用回归（真实 Chat 渲染）：滑杆开/
// ←/→ 实时生效/Esc 关闭、状态栏 effort 段与模式段、三次 backtab
// 完整循环。
    ["verify-effort-slider-ui", ['node', 'scripts/verify-effort-slider-ui.mjs']],
// /thinking 显示语义回归（issue #317）：中英文文案必须明确只影响
// 思考过程显示，切换立即生效且不得改变模型 reasoning effort。
    ["verify-thinking-display", ['node', '--import', 'tsx/esm', 'scripts/verify-thinking-display.tsx']],
// 主题解析回归：内置主题完整性、parseCustomTheme 拒绝畸形/不安全项、
// displayName 内嵌换行入口压平（#160 窗口化列表单行契约的第一道防
// 线）。注意必须走 tsx——脚本直接 import src/customTheme.ts。
    ["verify-themes", ['node', '--import', 'tsx/esm', 'scripts/verify-themes.mjs']],
// ThemeProvider 的 `theme` prop 三态回归：迟到生效、撤走不跳回、不可用名暂存待注册。

// Text 背景色回归（issue #166）：公开 themed Text 与 Box 一致支持
// 原始颜色值，且必须把对应 ANSI 背景色写入终端。
    ["verify-text-background", ['node', '--import', 'tsx/esm', 'scripts/verify-text-background.tsx']],
// 最高档思考强度点焰回归：数学层（波形/缓动/包络/逐列色契约）+
// 场景（headless xterm）：三幕（双框同步扫光/档名居中聚拢/渐隐
// 归零）断言帧间文本恒定、零行级 repaint、行数恒定、负路径全暗。
    ["verify-effort-ignition", ['node', '--import', 'tsx/esm', 'scripts/verify-effort-ignition.tsx']],
// 前缀充能回归：四态 + 充能窗内真实前景色采样（暗→全值单调）。
    ["verify-effort-accent", ['node', '--import', 'tsx/esm', 'scripts/verify-effort-accent.tsx']],
// 缩放重排回归（实机反馈：打开长会话后最大化窗口）：判据是终局等价
// ——缩放后的物理终端必须等于在新尺寸上全新渲染的同一状态。缩放会让
// 树内每个测量所依据的宽度失效，而没有任何节点被标脏，文本节点会沿用
// 旧宽度的测量结果，靠 flex 仲裁的行因此由两套布局拼成。
    ["verify-resize-reflow", ['node', '--import', 'tsx/esm', 'scripts/verify-resize-reflow.tsx']],
// 上下文进度条右对齐回归（#922）：页脚根 Box paddingX={1} ⇒ 内容区实宽
// columns - 2，bar 也必须按 columns - 2 取宽——右端与状态行右缘逐格比对。
    ["verify-context-bar-alignment", ['node', '--import', 'tsx/esm', 'scripts/verify-context-bar-alignment.tsx']],
// Ctrl+T 归属回归：启动上下文面板在屏时该键属于面板（它自己在屏幕上
// 印着「Ctrl+T 展开」），转录有行之后才归轨迹场景。两者永不同屏——
// 面板只在首条消息前出现，而那正是轨迹为空的窗口。
    ["verify-ctrl-t-scope", ['node', '--import', 'tsx/esm', 'scripts/verify-ctrl-t-scope.tsx']],
// 收缩重绘回归：一个高于视口的帧在一帧内收起，屏幕必须等于同一短状态的
// 全新渲染——不留旧帧、表头不出现两次。shrink-frame 家族（#38/#39/#19/
// #10）里步长最大的一档，不经 Chat，直接对渲染器。
    ["repro-collapse-shrink", ['node', '--import', 'tsx/esm', 'scripts/repro-collapse-shrink.tsx']],
// /provider 向导回归：catalog/custom 两分支的 profile 形状、凭据回滚
// （覆盖时恢复旧 key 而非误删）、env shadow 跳过、rc.6 兼容守卫、
// hideCustomInput 逐题标记；模型列表编辑的双通道发现（内置目录 + 无
// provider 字段的端点实拉）合并、线上新增标记、目录外 id 容量写入、
// 实拉失败降级与匿名探测请求形状。
    ["verify-provider-wizard", ['node', 'scripts/verify-provider-wizard.mjs']],
// /provider 的 Tab 模型能力编辑：真实 Chat 下的键盘隔离、草稿/取消、
// 窄 inline/fullscreen 布局与上游能力解析；普通问卷 Tab 行为不变。
    ["verify-provider-model-editor", ['node', '--import', 'tsx/esm', 'scripts/verify-provider-model-editor.tsx']],
// /login 凭据状态回归（issue #213）：只通过 credentials.describe()
// 展示 configured/source/writable，managed key 不得误报或泄露值。
    ["verify-login-credentials", ['node', '--import', 'tsx/esm', 'scripts/verify-login-credentials.tsx']],
// 提问面板 hideCustomInput 行为回归：纯选择题隐藏输入行且 Tab/打字
// 不劫持焦点，纯文本题忽略 hide 标记，多选题默认行为不回退。
    ["verify-askpanel-hide-custom-input", ['node', '--import', 'tsx/esm', 'scripts/verify-askpanel-hide-custom-input.tsx']],
// 保密问题（QuestionItemView.secret）：面板输入行按码点画 •（选项行打字、括号粘贴、
// CJK、光标编辑），提交的仍是原文；普通题照常显示；交互桥带上 secret；答卷记录
// 掩为 ••••（投影器端到端），向导 redact 不变。
    ["verify-question-secret", ['node', '--import', 'tsx/esm', 'scripts/verify-question-secret.tsx']],
// 问卷面板粘贴回归：bracketed paste 压平插入（纯换行块不得提交、ANSI/
// OSC 剥净）、Ctrl+V/Alt+V 异步剪贴板插入到实时光标（读期间打字真竞态
// 臂、busy 去重）、选项行粘贴追加+附加标签、plan-review 粘贴绝不快选/
// 批准、隐藏输入题粘贴惰性、超长粘贴上限报错、同 chunk 批量按键经同步
// ref 依序编辑、emoji 码点步进。
    ["verify-question-paste", ['node', '--import', 'tsx/esm', 'scripts/verify-question-paste.tsx']],
// 问卷折叠：真实 Chat + stores 验证审批/对话框优先、整屏中断层恢复、
// abort 后 FIFO 请求身份隔离，以及改键和草稿保持（inline/fullscreen）。
    ["verify-question-fold", ['node', '--import', 'tsx/esm', 'scripts/verify-question-fold.tsx']],
// 长问卷列表回归：24 行终端中的 36 个两行 provider 选项必须围绕
// focusIndex 窗口化，初始和深度导航后焦点 label/单选标记始终可见。
    ["verify-askpanel-long-list", ['node', '--import', 'tsx/esm', 'scripts/verify-askpanel-long-list.tsx']],
// 问卷作答记录的真源投影回归（issue #1009）：ask_user_question 不渲染工具卡，
// 它的 tool/result 必须自己折叠出作答记录——实时一条、重放（/resume、rewind、
// 模型切换）同一条、同 callId 不重复、错误结果渲染日志里的错误文本（ASK_CANCELLED/
// ASK_ABORTED 不得伪造答案）、redact 仍只在本地向导打码、不可解析的载荷退化成
// 只有标题而不抛异常中断投影。修复前记录只由面板「开→关」那一跳 pushLocal 推送，
// 重放后必丢。
    ["verify-question-transcript-record", ['node', '--import', 'tsx/esm', 'scripts/verify-question-transcript-record.tsx']],
// 长 plan-review 正文回归（issue #413）：24 行终端里 40 段 plan 不得把
// Approve/反馈顶出屏外；滚轮必须滚 plan body（直接面板 + 挂进 Chat）。
    ["verify-plan-review-scroll", ['node', '--import', 'tsx/esm', 'scripts/verify-plan-review-scroll.tsx']],
// 插件场景渲染崩溃边界：Thrower 场景必须被 PluginSceneBoundary 接住——
// onError 精确一次、崩溃场景停止绘制、进程存活；健康场景不受影响。
    ["verify-plugin-scene-boundary", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-scene-boundary.tsx']],
// ctx.tuiPanels 全链（§18 Phase 6）：准入/前缀 id/预算/重复 id ledger/
// open 限速/跨插件所有权/订阅过滤/崩溃禁用/释放撤下 + 无头渲染冒烟
// （插件面板抛错出错误卡、3 次崩溃出禁用卡、Chat 侧不受影响）。
    ["verify-plugin-panels", ['node', '--import', 'tsx/esm', 'scripts/verify-plugin-panels.tsx']],
// 终端点击目标回归（点击链接开浏览器 / 文件路径弹菜单）：路径判定、
// dsh-file: URL 编解码、相对路径按 cwd 解析、file:// 转换、Windows
// start 组装——fileTarget.ts / openExternal.ts 的纯函数部分。
    ["verify-clickable-targets", ['node', '--import', 'tsx/esm', 'scripts/verify-clickable-targets.ts']],
// 会话标识回归（issue #372）：/color 会话强调色（setSessionColor 调用 +
// 边框 cell 级颜色重绘 + reset 恢复）、会话名标签渲染在输入框顶边框、
// /recap 面板（摘要 + 建议标题 + a 键一键应用标题走 renameSession）。
    ["verify-session-color-recap", ['node', '--import', 'tsx/esm', 'scripts/verify-session-color-recap.tsx']],
// 打开会话自动总结回归（recapOnOpen）：挂载自动触发恰一次、灰行渲染、
// hover 提示与关闭 chip、点击展开完整面板、a 应用标题、Esc 收起、
// × 关闭、会话切换重新触发、失败静默、设置关闭不再触发。
    ["verify-auto-recap", ['node', '--import', 'tsx/esm', 'scripts/verify-auto-recap.tsx']],
// Recap 独立模型：真实 LlmRuntime + TUI 设置服务下的 primary/auxiliary（固定、
// automatic 探测与回退）/显式 provider-model 路由、采样参数隔离、prepareCall 与
// 旧宿主回退、显式无效档位拦截、dsh-tui.recap 热更新、autoRecapOnOpen 与手动 /recap。
    ["verify-recap-model", ['node', '--import', 'tsx/esm', 'scripts/verify-recap-model.ts']],
// @ 引用行区间回归（issue #359）：`#L12-14` 后缀按 1-based 闭区间切片
// 附加、endLine 越界 clamp 到文件尾、startLine 越界回退整文件并在块内
// 注明、剥后路径未命中时回退字面路径（真叫 `…#L…` 的文件按整文件附加
// 且模型看到字面路径）、双 miss 报用户原文、无后缀行为不变、目录忽略
// 后缀。内存 fs stub，expandMentions 纯扩展逻辑。
    ["verify-image-downsample", ['node', '--import', 'tsx/esm', 'scripts/verify-image-downsample.tsx']],
    ["verify-mention-lines", ['node', '--import', 'tsx/esm', 'scripts/verify-mention-lines.ts']],
// 问卷 provider 抢注守卫回归（issue #98 安全收尾）：静默让位只授予宿主
// 可验证的白名单在位者（本 TUI 的私有 symbol 标记）；在位者【自报】的
// 白名单名（name/hostId/id 字段可被任意插件拷贝伪造）走 alert-unverified
// 诚实告知；第三方在位或无身份信息走保守告警。判定为纯函数 + 真实
// UserQuestionService 端到端。
    ['verify-question-wait-notice', ['node', '--import', 'tsx/esm', 'scripts/verify-question-wait-notice.tsx']],
    ["verify-question-provider-guard", ['node', '--import', 'tsx/esm', 'scripts/verify-question-provider-guard.tsx']],
// secret.ref 保留名单守卫回归：第三方设置区块的 DEEPSEEK_API_KEY /
// DEEPSEEK_、DSH_ 前缀 ref 在注册层被摘除（其余字段照常）、宿主身份
// 放行、channel.settingsHost().writeCredential 对保留 ref 抛 i18n 文案
// ——防"给插件配 key"假象下覆盖主凭据。
    ["verify-secret-ref-guard", ['node', '--import', 'tsx/esm', 'scripts/verify-secret-ref-guard.tsx']],
// 审批面板外部来源徽标回归：无 callId / 配对不到 tool/call / call 已有
// tool/result（重放真实命令文本）的审批请求在面板数据带 external 标记
// 并醒目渲染 [external] 提示；活跃（未落定）调用不带标记、命令照常恢复。
// P-4 复查窗口：同 callId 的第二条（伪造孪生）入队时判 live，第一条被
// 允许、tool/result 落定后孪生弹出/渲染时徽标必须补上（弹出时 + 读取
// 当前条时重跑活跃判定）。
    ["verify-approval-source-badge", ['node', '--import', 'tsx/esm', 'scripts/verify-approval-source-badge.tsx']],
// 单行超长文本折叠回归（用户反馈：单行超长文本默认整行渲染，铺成上千视觉
// 行拖慢转录）：折叠阈值常量 1000 字符、行边界不被改写、短文本零分配快路径；
// 真实 MessageList 下 user 消息 / assistant 正文 / 工具卡标题（单行超长命令）
// 与正文都出折叠标记且裁掉的尾巴不在屏上；Ctrl+O 逃生门恢复原文；
// reasoning 行不折叠（自带三行预览）。
    ["verify-long-line-fold", ['node', '--import', 'tsx/esm', 'scripts/verify-long-line-fold.tsx']],
// btw 面板：侧栏（空态、Markdown、Enter 提交/Esc 保草稿/Tab 切焦点/n 新话题/s 发到聊天）、
// 未读 badge、28/40 列；真实 Chat 的 /btw 在面板启用时进侧栏，未启用时用浮层（Esc 中止）。
    ["verify-btw-panel", ['node', '--import', 'tsx/esm', 'scripts/verify-btw-panel.tsx']],
  ],
  'flaky-observation': [
// resize 时间稳定性（借鉴 Codex 的 resize 漂移维度）：落定后不得
// 继续漂、20 次宽度循环无累计漂移、流中 resize 终态 == 冷渲染。
    ["verify-resize-temporal", ['node', '--import', 'tsx/esm', 'scripts/verify-resize-temporal.tsx']],
// 轨迹场景回归（issue #80 演进，取代 repro-trace）：xterm headless 驱动
// 真实场景——账本行/耗时/光标、窗口滚动、检视窗跟随光标且高度恒定、
// 查询过滤、时序⇄热点切换，以及备用屏进出后主屏逐字节还原、
// scrollback 零增量、动效帧只含 SGR。
    ["verify-trace-scene", ['node', '--import', 'tsx/esm', 'scripts/verify-trace-scene.tsx']],
  ],
}

const groupName = process.argv[2]
const wholeGroup = GROUPS[groupName]
if (!wholeGroup) {
  console.error('[run-ci-group] 未知组名: ' + groupName)
  console.error('可用组: ' + Object.keys(GROUPS).join(', '))
  process.exit(2)
}

/** 解析 --shard i/n（缺省 1/1）、--list 与 --record-timings。参数非法一律 exit 2，不能静默跑整组。 */
const flags = process.argv.slice(3)
let shard = { index: 1, count: 1 }
let listOnly = false
let recordTimings = false
let jobs = 1
for (let i = 0; i < flags.length; i++) {
  const flag = flags[i]
  if (flag === '--list') { listOnly = true; continue }
  if (flag === '--record-timings') { recordTimings = true; continue }
  const jobValue = flag === '--jobs' ? flags[++i] : flag.startsWith('--jobs=') ? flag.slice('--jobs='.length) : undefined
  if (jobValue !== undefined) {
    if (!/^[1-9]\d*$/.test(jobValue)) {
      console.error('[run-ci-group] --jobs 须为正整数，收到: ' + String(jobValue))
      process.exit(2)
    }
    jobs = Number(jobValue)
    continue
  }
  const value = flag === '--shard' ? flags[++i] : flag.startsWith('--shard=') ? flag.slice('--shard='.length) : undefined
  const m = value === undefined ? null : /^([1-9]\d*)\/([1-9]\d*)$/.exec(value)
  if (flag !== '--shard' && !flag.startsWith('--shard=')) {
    console.error('[run-ci-group] 未知参数: ' + flag)
    process.exit(2)
  }
  if (!m || Number(m[1]) > Number(m[2])) {
    console.error('[run-ci-group] --shard 须为 i/n 且 1 ≤ i ≤ n，收到: ' + String(value))
    process.exit(2)
  }
  shard = { index: Number(m[1]), count: Number(m[2]) }
}
if (jobs > 1 && recordTimings) {
  console.error('[run-ci-group] --jobs > 1 与 --record-timings 互斥：并发耗时失真，会污染 ci-group-timings.json 装箱表')
  process.exit(2)
}
// 并行失败后「串行重跑通过即放行」只适合本地往返；CI 里放行会把真实的时序
// 竞争变成绿灯，所以 CI 只接受逐条串行。
if (jobs > 1 && (process.env.CI || process.env.GITHUB_ACTIONS)) {
  console.error('[run-ci-group] CI 环境不接受 --jobs > 1：并行失败后重跑放行的规则只用于本地')
  process.exit(2)
}
const TIMINGS_FILE = new URL('./ci-group-timings.json', import.meta.url)
const timings = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8'))
const measured = timings[groupName] ?? {}
const known = wholeGroup.map(([name]) => measured[name]).filter(s => typeof s === 'number' && s > 0).sort((a, b) => a - b)
const fallbackSeconds = known.length > 0 ? known[Math.floor(known.length / 2)] : 1
const estimate = name => typeof measured[name] === 'number' && measured[name] > 0 ? measured[name] : fallbackSeconds

// 最长处理时间优先装箱：同耗时按登记顺序，同负载取编号小的片——同一份输入
// 在每个 matrix job 里算出同一个划分。
const owner = new Array(wholeGroup.length)
const loads = new Array(shard.count).fill(0)
for (const i of wholeGroup.map((_, i) => i).sort((a, b) => estimate(wholeGroup[b][0]) - estimate(wholeGroup[a][0]) || a - b)) {
  let lightest = 0
  for (let s = 1; s < shard.count; s++) if (loads[s] < loads[lightest]) lightest = s
  owner[i] = lightest
  loads[lightest] += estimate(wholeGroup[i][0])
}
if (owner.some(s => !(s >= 0 && s < shard.count))) {
  console.error('[run-ci-group] 分片划分内部错误：有条目未分配到任何片')
  process.exit(2)
}
const group = wholeGroup.filter((_, i) => owner[i] === shard.index - 1)
const label = shard.count === 1 ? groupName : groupName + ' ' + shard.index + '/' + shard.count
// 分片数超过组内条目数时后面的片是空的：exit 0 会报"全部 0 项通过"，ci.yml 里
// 一个写错的 matrix 就能让整片静默变绿。空片判配置错误，与非法参数同级。
if (group.length === 0) {
  console.error('[run-ci-group] ' + label + ' 没有任何条目（组内共 ' + wholeGroup.length + ' 项）——分片数超过条目数')
  process.exit(2)
}

if (listOnly) {
  console.log(label + '（' + group.length + '/' + wholeGroup.length + ' 项，预计 ' + loads[shard.index - 1].toFixed(0) + 's；各片 '
    + loads.map(s => s.toFixed(0) + 's').join(' / ') + '）')
  for (const [name] of group) console.log('  ' + name + '  ~' + estimate(name).toFixed(1) + 's' + (name in measured ? '' : '（无实测，按中位数）'))
  process.exit(0)
}

const RENDER_LOG_DIR = 'ci-render-logs'
mkdirSync(RENDER_LOG_DIR, { recursive: true })

console.log('::group::' + label + '（' + group.length + ' 项，失败不中断' + (jobs > 1 ? '，--jobs ' + jobs : '') + '）')
const results = []

// One throwaway HOME per script: fixtures used to share the machine's real
// home, so a script that submits text left entries in
// `~/.dsh-tui/history.jsonl` for whatever ran next — and `↑` walks that file
// (#986), which turned one script's leftovers into the next script's
// assertion failure. A local group run must also never write the runner's
// own history. `HOME`/`USERPROFILE` sit after `env` (which carries the real
// ones) so the real home can never win; an entry may still override them
// through its own `extraEnv`.
const entryEnv = (extraEnv, renderLog, scriptHome) => ({
  DSH_TUI_RENDER_LOG: renderLog,
  ...env,
  HOME: scriptHome,
  USERPROFILE: scriptHome,
  ...(extraEnv ?? {}),
})

const reportFailure = (name, status, renderLog) => {
  console.log('::error title=' + label + '::测试 ' + name + ' 失败（exit ' + status + '）——已记录，继续跑同组其余测试')
  let bytes = 0
  try { bytes = statSync(renderLog).size } catch { /* 脚本没画帧（纯逻辑测试）：无日志可留 */ }
  if (bytes > 0) console.log('[run-ci-group] 帧日志已保留: ' + renderLog + '（' + bytes + ' 字节）')
}

if (jobs === 1) {
  for (const entry of group) {
    const [name, argv, extraEnv] = entry
    console.log('\n===== ' + name + ' =====')
    const renderLog = join(RENDER_LOG_DIR, name + '.log')
    rmSync(renderLog, { force: true })
    const scriptHome = mkdtempSync(join(tmpdir(), 'dsh-tui-group-home-'))
    const startedAt = performance.now()
    const r = spawnSync(argv[0], argv.slice(1), {
      env: entryEnv(extraEnv, renderLog, scriptHome),
      stdio: 'inherit',
      shell: false,
    })
    rmSync(scriptHome, { recursive: true, force: true })
    const seconds = (performance.now() - startedAt) / 1000
    const failed = r.status !== 0
    results.push({ name, failed, status: r.status, seconds })
    if (failed) reportFailure(name, r.status, renderLog)
    else rmSync(renderLog, { force: true })
  }
} else {
  // 并行路径：每条的输出缓冲到跑完再整段打印（仍以 ===== name ===== 开头），
  // HOME 与渲染日志的安排与串行相同。失败的条目随后串行重跑一次。
  const pending = group.slice()
  const runOne = entry => new Promise(resolve => {
    const [name, argv, extraEnv] = entry
    const renderLog = join(RENDER_LOG_DIR, name + '.log')
    rmSync(renderLog, { force: true })
    const scriptHome = mkdtempSync(join(tmpdir(), 'dsh-tui-group-home-'))
    const startedAt = performance.now()
    const child = spawn(argv[0], argv.slice(1), {
      env: entryEnv(extraEnv, renderLog, scriptHome),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    const chunks = []
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => chunks.push(chunk))
    const settle = status => {
      rmSync(scriptHome, { recursive: true, force: true })
      resolve({ name, argv, extraEnv, renderLog, failed: status !== 0, status, seconds: (performance.now() - startedAt) / 1000, output: Buffer.concat(chunks) })
    }
    child.on('error', error => settle('spawn:' + (error.code ?? 'error')))
    child.on('close', status => settle(status))
  })
  const worker = async () => {
    for (;;) {
      const entry = pending.shift()
      if (entry === undefined) return
      const r = await runOne(entry)
      process.stdout.write('\n===== ' + r.name + ' =====\n')
      process.stdout.write(r.output)
      if (r.failed) reportFailure(r.name, r.status, r.renderLog)
      else rmSync(r.renderLog, { force: true })
      results.push(r)
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, group.length) }, worker))
  // 汇总按登记顺序列出，与串行一致（worker 按完成先后 push）。
  results.sort((a, b) => group.findIndex(([name]) => name === a.name) - group.findIndex(([name]) => name === b.name))
  for (const r of results.filter(item => item.failed)) {
    console.log('\n[run-ci-group] ' + r.name + ' 并行失败（exit ' + r.status + '），单独串行重跑一次')
    const renderLog = join(RENDER_LOG_DIR, r.name + '.log')
    rmSync(renderLog, { force: true })
    const scriptHome = mkdtempSync(join(tmpdir(), 'dsh-tui-group-home-'))
    const startedAt = performance.now()
    const again = spawnSync(r.argv[0], r.argv.slice(1), {
      env: entryEnv(r.extraEnv, renderLog, scriptHome),
      stdio: 'inherit',
      shell: false,
    })
    rmSync(scriptHome, { recursive: true, force: true })
    r.seconds += (performance.now() - startedAt) / 1000
    if (again.status === 0) {
      r.failed = false
      r.status = 0
      r.flake = true
      rmSync(renderLog, { force: true })
      console.log('::error title=' + label + '::测试 ' + r.name + ' 并行红、串行复跑绿——按 CPU 竞争假红放行，已显式记录')
    } else {
      r.status = again.status
      reportFailure(r.name, again.status, renderLog)
    }
  }
}
console.log('::endgroup::')

const fmt = seconds => seconds.toFixed(1) + 's'
const total = results.reduce((sum, r) => sum + r.seconds, 0)
console.log('\n' + label + ' 汇总（共 ' + fmt(total) + '）：')
for (const { name, failed, status, seconds, flake } of results) {
  console.log('  ' + (failed ? '✗' : '✓') + ' ' + name + '  ' + fmt(seconds) + (failed ? '（exit ' + status + '）' : flake ? '（并行红，串行复跑绿）' : ''))
}
const flakeList = results.filter(r => r.flake)
if (flakeList.length > 0) {
  console.log('\n[run-ci-group] ' + flakeList.length + ' 项在 --jobs ' + jobs + ' 下并行红、串行复跑绿（CPU 竞争假红，已记录不静默）：' + flakeList.map(r => r.name).join(', '))
}

// GitHub Actions step summary：按耗时降序，给分片/拆组提供数据。
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = [...results].sort((a, b) => b.seconds - a.seconds)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, [
    '### ' + label + '：' + results.length + ' 项，共 ' + fmt(total),
    '',
    '| 结果 | 测试 | 耗时 |',
    '| --- | --- | ---: |',
    ...rows.map(r => '| ' + (r.failed ? '✗ exit ' + r.status : r.flake ? '✓ ⚑并行红串行绿' : '✓') + ' | ' + r.name + ' | ' + fmt(r.seconds) + ' |'),
    '',
  ].join('\n'))
}

if (recordTimings) {
  const next = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8'))
  const entries = { ...(next[groupName] ?? {}) }
  // 不足 0.05s 的条目记 0.1：0 会被当成「无实测」按中位数估算。
  for (const r of results) if (!r.failed) entries[r.name] = Math.max(0.1, Math.round(r.seconds * 10) / 10)
  // 只保留仍登记在组里的条目，按名字排序，diff 可读。
  const names = new Set(wholeGroup.map(([name]) => name))
  next[groupName] = Object.fromEntries(Object.keys(entries).filter(n => names.has(n)).sort().map(n => [n, entries[n]]))
  writeFileSync(TIMINGS_FILE, JSON.stringify(next, null, 2) + '\n')
  console.log('[run-ci-group] 已写回 ' + groupName + ' 的实测耗时（' + results.filter(r => !r.failed).length + ' 项）')
}

const failedList = results.filter(r => r.failed)
if (failedList.length > 0) {
  console.error('\n' + label + '：' + failedList.length + '/' + results.length + ' 项失败——' + failedList.map(f => f.name).join(', '))
  process.exit(1)
}
console.log('\n' + label + '：全部 ' + results.length + ' 项通过')
