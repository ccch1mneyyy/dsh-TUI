/**
 * The single definition of every dsh-tui setting: label, help text (en/zh),
 * kind, options and /settings group. The /settings page, the editable-key
 * list, and the settings.json shipped in the npm package (the website's
 * settings reference) are all built from this module, so a setting is
 * described once. Side-effect free: no runtime state, safe to import from
 * build scripts. Runtime behaviour (format/parse, dynamic labels) stays with
 * the field in dsh-adapter/plugin.ts.
 *
 * Keys are sorted; add a setting at its sorted position.
 */
import type { TuiSettingsField } from '../adapter/ports/channel-settings.js'
import { SPLASH_FONT_OPTIONS } from '../components/splashFonts.js'
import { BRAND_SETTING_OPTIONS } from '../branding.js'
import type { ShortcutActionId } from '../utils/keymap.js'

export type SettingDefinition = Pick<TuiSettingsField, 'label' | 'descriptions' | 'hint' | 'hintDescriptions' | 'kind' | 'group' | 'options'>

export const SETTING_DEFINITIONS = {
  'brand': {
    label: 'Brand look',
    descriptions: { zh: '品牌外观' },
    group: 'splash',
    hint: 'Brand look of the splash and theme. Follow backend (default) switches with the active kernel — Claude boots orange (CLAUDE CODE title, Claude girl), Codex boots lavender (CODEX title, "Build anything with Codex"); the other values pin one look. Applies immediately.',
    hintDescriptions: { zh: '开屏与主题的品牌外观。跟随后端（默认）随当前内核自动切——Claude 后端整套换橙（CLAUDE CODE 大标题、Claude 娘立绘），Codex 后端整套换薰衣草紫（CODEX 大标题、"Build anything with Codex" 标语）；选固定档则锁定一种外观。立即生效。' },
    kind: 'select',
    options: BRAND_SETTING_OPTIONS,
  },
  'btw.contextBudget': {
    label: 'btw context budget',
    descriptions: { zh: 'btw 上下文预算' },
    group: 'side-panel',
    hint: 'Total characters of recent Q/A pairs a /btw follow-up carries, 1000-200000 (default 24000). Whole older pairs drop first; the per-answer cap derives as min(8k, budget/2). The btw panel is enabled by default and can be changed in sidePanel.panels. Applies immediately.',
    hintDescriptions: { zh: '追问携带的最近问答总字符预算，1000-200000（默认 24000）。超出时从最旧的整组开始裁剪；单条答案上限内部派生为 min(8k, 预算/2)。btw 面板默认启用，可在 sidePanel.panels 中调整。立即生效。' },
    kind: 'number',
  },
  'btw.contextTurns': {
    label: 'btw context turns',
    descriptions: { zh: 'btw 上下文轮数' },
    group: 'side-panel',
    hint: 'Completed Q/A pairs a /btw follow-up explicitly carries, 1-8 (default 4). Pairs beyond the window are omitted from the ask (the thread and the panel still keep them). The btw panel is enabled by default and can be changed in sidePanel.panels. Applies immediately.',
    hintDescriptions: { zh: '追问显式携带的最近完成问答组数，1-8（默认 4）。窗口外的旧组不进请求（线程与面板仍保留全文）。btw 面板默认启用，可在 sidePanel.panels 中调整。立即生效。' },
    kind: 'number',
  },
  'codeFrameStyle': {
    label: 'Code frame',
    descriptions: { zh: '代码框样式' },
    group: 'rendering',
    hint: 'How fenced code blocks in replies frame themselves. Light (default): an open rail — corner + language label on top, a left rail with one padding column per row, no right wall or bottom edge (costs no extra height). Full: closes the box with a right wall that stays continuous across wrapped rows and a bottom edge under the block. Very narrow terminals always keep the plain fence, whatever this says. Applies immediately.',
    hintDescriptions: { zh: '回复里代码块的边框形式。轻框（默认）：开放式栏杆——顶部角标加语言标签，每行左侧竖杆加一格内边距，无右墙无底边（不多占高度）。全框：封闭盒子——右墙在折行处保持连续，底部封边。终端太窄时恒为纯 fence（不受此设置影响）。立即生效。' },
    kind: 'select',
    options: [
      { value: 'light', label: 'Light rail', descriptions: { zh: '轻框（栏杆）' } },
      { value: 'full', label: 'Full box', descriptions: { zh: '全框（封闭）' } },
    ],
  },
  'companion.skin': {
    label: 'Companion skin',
    descriptions: { zh: '宠物皮肤' },
    group: 'splash',
    hint: 'DeepSeek brand: whale allows the maid portrait; deepy/whaleGirl replace it. Claude uses its own art; Codex uses its own raster portrait or maid character-art fallback. Look of the companion panel pet (the panel is enabled by default and can be changed in sidePanel.panels): deepy (default, the deepy whale kit), whale (the same layered pixel whale as the splash) or whaleGirl (the user-provided whale-girl sticker pack, 22 animations). Applies immediately.',
    hintDescriptions: { zh: 'DeepSeek 品牌：whale 才能用女仆娘立绘；deepy/whaleGirl 会替换它。Claude 使用自己的图案；Codex 优先显示自己的真图，不可用时回落女仆娘字符画。伙伴面板里宠物的外形（面板默认启用，可在 sidePanel.panels 中调整）：deepy（默认，deepy 小鲸鱼素材包）、whale（与开屏同款的分层像素鲸鱼）或 whaleGirl（用户提供的鲸娘表情包，22 个动画）。立即生效。' },
    kind: 'select',
    options: [
      { value: 'deepy', label: 'Deepy', descriptions: { zh: 'Deepy 小鲸鱼' } },
      { value: 'whaleGirl', label: 'Whale girl', descriptions: { zh: '鲸娘' } },
      { value: 'whale', label: 'Whale', descriptions: { zh: '像素鲸鱼' } },
    ],
  },
  'diffLayout': {
    label: 'Diff layout',
    descriptions: { zh: 'diff 布局' },
    group: 'conversation',
    hint: 'Edit/Write tool cards: auto picks by terminal width, or force one layout.',
    hintDescriptions: { zh: 'Edit/Write 工具卡的 diff 呈现：auto 按终端宽度选择，或强制一种布局。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Auto (by width)', descriptions: { zh: '自动（按宽度）' } },
      { value: 'split', label: 'Side-by-side', descriptions: { zh: '双栏对照' } },
      { value: 'unified', label: 'Unified', descriptions: { zh: '统一式' } },
    ],
  },
  'effortDefault': {
    label: 'Default reasoning effort',
    descriptions: { zh: '默认推理强度' },
    group: 'conversation',
    hint: 'Choices come from the current backend and model. A saved value absent from that catalog remains visible and stored until you change it. On DSH, Auto follows the persisted /effort choice, then cordis.yml effort, then the model default; a launch-scoped DSH_TUI_EFFORT overrides this setting and those preferences for that launch. On Claude/Codex, Auto at startup and resumed sessions preserve backend preferences; explicitly choosing Auto resets the model default. Explicit changes apply to the next request; unsupported preferences fall back only to a lower offered tier, or the model default, with a notice. While the catalog is loading or unavailable, only Auto is selectable.',
    hintDescriptions: { zh: '选项来自当前后端和模型目录。目录没有的已存值仍显示并保留，直到你主动修改。DSH 自动依次采用持久化的 /effort 选择、cordis.yml effort 配置、模型默认；启动级的 DSH_TUI_EFFORT 在本次启动中优先于本设置与这些偏好。Claude/Codex 启动采用自动模式或恢复会话时保留后端偏好；在设置中主动选择自动会重置为模型默认。明确修改会作用于下一请求；不支持的偏好仅向下回落到可用档位，否则回到模型默认，并给出提示。目录加载中或不可用时仅可选自动。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Auto', descriptions: { zh: '自动' } },
    ],
  },
  'expandEditor': {
    label: 'Fullscreen draft editor',
    descriptions: { zh: '全屏草稿编辑' },
    group: 'conversation',
    hint: 'On: the ⛶ affordance in the input row and the expand-editor shortcut (default Ctrl+Shift+E) expand the draft into a whole-screen editor (Enter = newline, Ctrl+Enter = send). Off: both entry points disappear. On by default.',
    hintDescriptions: { zh: '开启：输入行尾 ⛶ 按钮与全屏编辑快捷键（默认 Ctrl+Shift+E）把草稿展开成整屏编辑器（Enter 换行、Ctrl+Enter 发送）。关闭：两个入口都不显示。默认开启。' },
    kind: 'boolean',
  },
  'foldTerminalCommand': {
    label: 'Fold terminal command',
    descriptions: { zh: '折叠终端命令' },
    group: 'conversation',
    hint: 'Terminal cards (Bash/PowerShell): collapse a multi-line command header to its first line + count; Ctrl+O or a click expands it.',
    hintDescriptions: { zh: '终端卡（Bash/PowerShell）：多行命令头部折叠为首行 + 计数；Ctrl+O 或点击卡片展开。' },
    kind: 'boolean',
  },
  'fullscreen': {
    label: 'Fullscreen mode',
    descriptions: { zh: '全屏模式' },
    group: 'appearance',
    hint: 'On: app takes the whole screen (vim/less style), in-app mouse. Off: native scrollback; full-page screens keep the mouse. Restart to apply.',
    hintDescriptions: { zh: '开启：接管整个终端（同 vim/less），应用内鼠标；关闭：终端原生滚动选择；整屏页两种模式都有鼠标。重启生效。' },
    kind: 'boolean',
  },
  'imageBacking': {
    label: 'Photo image background',
    descriptions: { zh: '图片底色' },
    group: 'rendering',
    hint: "What sits behind photos and illustrations in the chat. Transparent paints only the pixels of the image itself — the terminal background or wallpaper shows through at anti-aliased edges and transparent corners; Terminal colour composites onto the terminal background first, which keeps soft edges smooth (Sixel has no partial alpha). Applies immediately.",
    hintDescriptions: { zh: '聊天里的照片/插图背后垫什么。透明：只画图片自己的像素，抗锯齿边缘和透明圆角处透出终端底色或壁纸；终端底色：先合成到终端背景色上，柔和边缘更平滑（Sixel 没有部分透明）。立即生效。' },
    kind: 'select',
    options: [
      { value: 'transparent', label: 'Transparent', descriptions: { zh: '透明（透出终端背景）' } },
      { value: 'terminal', label: 'Terminal colour', descriptions: { zh: '合成到终端底色' } },
    ],
  },
  'imageTextFallback': {
    label: 'Character-cell image thumbnails',
    descriptions: { zh: '无图形协议缩略图' },
    group: 'rendering',
    hint: 'Render transcript image thumbnails as colored half-block characters when terminal graphics are unavailable (tmux, inline mode, or terminals without Kitty/Sixel). Off shows only [Image · name] without decoding pixels. Applies immediately.',
    hintDescriptions: { zh: '终端不支持图形协议时（tmux、内联模式或无 Kitty/Sixel），用彩色半块字符绘制对话流图片缩略图。关闭后只显示 [Image · name] 占位符且不解码像素。立即生效。' },
    kind: 'boolean',
  },
  'jobGroupFold': {
    label: 'Job card groups',
    descriptions: { zh: '后台任务分组' },
    group: 'conversation',
    hint: 'Consecutive background-job cards render as one group with a summary header. Auto folds a run of 3+ once every job settled; Always folds any run of 2+ right away; Never keeps every card (click the header to fold one run by hand, Ctrl+O to expand all).',
    hintDescriptions: { zh: '连续的后台任务卡渲染成一组并带汇总头。自动：整组落定且 3 个以上时折叠成一行；总是：2 个以上立即折叠；从不：每张卡都留着（点组头可手工折叠单组，Ctrl+O 展开全部）。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Auto (3+ settled)', descriptions: { zh: '自动（落定 3 个以上）' } },
      { value: 'always', label: 'Always (2+)', descriptions: { zh: '总是（2 个以上）' } },
      { value: 'never', label: 'Never fold', descriptions: { zh: '从不折叠' } },
    ],
  },
  'jumpBack': {
    label: 'Jump back from notifications',
    descriptions: { zh: '从通知跳回' },
    group: 'conversation',
    hint: 'On: the pane title gains a ` [dsh-tui:<16 hex>]` suffix, so clicking a completion, waiting-approval, waiting-question or plan-review notification for this session jumps per host — Windows Terminal returns to that pane with the keyboard focus, ready to type; the VS Code integrated terminal only brings its window to the front (restored first if minimized), without selecting a terminal — the terminal inside the window is left as it was; other hosts get a plain toast whose click does nothing. The first toast that can promise a jump also registers a per-user HKCU protocol key, and targets it cannot verify fall back to a plain toast. Off (default): the title stays unchanged and nothing is registered. Windows only; applies immediately.',
    hintDescriptions: { zh: '开启后会改标题：窗格标题末尾追加 ` [dsh-tui:<16 位十六进制>]` 标记，点击本会话的完成、等待授权、等待回答或计划评审通知按宿主跳回——Windows Terminal 回到对应窗格并可直接键入；VS Code 集成终端只把窗口带到前台（先还原最小化），不选中终端——窗口里当前显示的终端保持不变；其它宿主发的是普通 toast、点击不动作。第一条能承诺跳回的 toast 还会注册当前用户的 HKCU 协议键，无法核验的目标降级为普通通知。关闭（默认）：标题保持原样，也不注册任何东西。仅 Windows；立即生效。' },
    kind: 'boolean',
  },
  'lang': {
    label: 'Language',
    descriptions: { zh: '界面语言' },
    group: 'appearance',
    hint: 'UI language for the whole interface — applies immediately and is saved.',
    hintDescriptions: { zh: '整个界面的显示语言——立即生效并保存。' },
    kind: 'select',
    options: [
      { value: 'zh', label: '中文', descriptions: { zh: '中文' } },
      { value: 'en', label: 'English', descriptions: { zh: '英文' } },
    ],
  },
  'launchpad': {
    label: 'Launchpad on boot',
    descriptions: { zh: '启动页（落地页）' },
    group: 'splash',
    hint: 'On: an ordinary launch (no --resume, no first prompt) starts on the launchpad — the landing page where the first sentence gets typed, with the Continue / Sessions / Settings / Kernel row. Off: boots straight into the chat page. A resume target always skips the launchpad either way. On by default. Restart to apply.',
    hintDescriptions: { zh: '开启：普通启动（不带 --resume、不带首句）先落启动页——输入第一句话的落地页，带「继续上次 / 会话与工作区 / 设置 / 内核」一行；关闭：直接进入聊天页。无论开关，指定恢复的会话总是直接打开。默认开启。重启生效。' },
    kind: 'boolean',
  },
  'mathImageBacking': {
    label: 'Formula image background',
    descriptions: { zh: '公式图片底色' },
    group: 'math',
    hint: 'What sits behind a formula rendered as an image. Transparent paints only the formula and lets the terminal background (a wallpaper included) show through; Terminal colour composites it onto the terminal background first, which is calmer on busy backgrounds and keeps anti-aliased edges smooth (Sixel has no partial alpha). Applies immediately.',
    hintDescriptions: { zh: '公式渲染成图片时背后垫什么。透明：只画公式本身，终端底色或壁纸直接透出来；终端底色：先合成到终端背景色上，在花哨的背景上更稳，抗锯齿边缘也更平滑（Sixel 没有部分透明）。立即生效。' },
    kind: 'select',
    options: [
      { value: 'transparent', label: 'Transparent', descriptions: { zh: '透明（透出终端背景）' } },
      { value: 'terminal', label: 'Terminal colour', descriptions: { zh: '合成到终端底色' } },
    ],
  },
  'mathImageScale': {
    label: 'Formula image size',
    descriptions: { zh: '公式图片大小' },
    group: 'math',
    hint: 'How large a display formula is set when it renders as an image (LaTeX math → Image, both on this page). Text size matches the body text; Large and Extra large set display math bigger, which also hands the terminal more device pixels for its strokes — the only sharpness lever a terminal image has. Inline formulas are unaffected: their single row of cells caps the resolution. Applies immediately.',
    hintDescriptions: { zh: '块级公式渲染成图片时的大小（配合 LaTeX 公式的「图片」）。与正文同尺寸：和正文一样大；放大 / 更大：显示公式排得更大，终端也因此有更多像素画笔画，观感更锐利——这是终端图片唯一的清晰度杠杆。行内公式不受影响（只能占一行，像素上限被卡死）。立即生效。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Text size', descriptions: { zh: '与正文同尺寸' } },
      { value: 'large', label: 'Large', descriptions: { zh: '放大' } },
      { value: 'xlarge', label: 'Extra large', descriptions: { zh: '更大' } },
    ],
  },
  'mathRendering': {
    label: 'LaTeX math',
    descriptions: { zh: 'LaTeX 公式' },
    group: 'math',
    hint: 'How LaTeX math in replies ($…$, \\(…\\), $$…$$, \\[…\\]) renders. Auto: the best available renderer — today Unicode text with symbols, sub/superscripts, stacked fractions and limits, matrices, cases. Image: typeset block formulas and eligible one-row inline formulas as images when the terminal has graphics — Kitty (Kitty, Ghostty, WezTerm, iTerm2…) or Sixel (Windows Terminal 1.22+, xterm, foot, WezTerm); Unicode elsewhere and for formulas that do not fit. Unicode: always Unicode text. Source: keep the TeX as written. Unsupported, still-streaming, or too-wide formulas keep their source. Applies immediately.',
    hintDescriptions: { zh: '回复中的 LaTeX 公式（$…$、\\(…\\)、$$…$$、\\[…\\]）怎么显示。自动：用当前最好的渲染方式——目前是 Unicode 文本（符号、上下标、竖排的分数与上下限、矩阵、分段函数）。图片：终端支持图形时把块级公式与能压入一行的行内公式排版成图片——Kitty（Kitty、Ghostty、WezTerm、iTerm2 等）或 Sixel（Windows Terminal 1.22+、xterm、foot、WezTerm）；其他终端与放不下的公式用 Unicode。Unicode：固定用 Unicode 文本。源码：保留原始 TeX。不支持、仍在流式输出或比终端宽的公式保留源码。立即生效。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Auto', descriptions: { zh: '自动' } },
      { value: 'image', label: 'Image', descriptions: { zh: '图片' } },
      { value: 'unicode', label: 'Unicode', descriptions: { zh: 'Unicode' } },
      { value: 'source', label: 'Source', descriptions: { zh: '源码' } },
    ],
  },
  'mermaidDiagrams': {
    label: 'Mermaid diagrams',
    descriptions: { zh: 'Mermaid 图表' },
    group: 'rendering',
    hint: 'Render ```mermaid fences in replies as box-drawing diagrams (flowchart, sequence, state, class, ER, pie, mindmap, timeline, gitGraph). Diagrams wider than the terminal, or of an unsupported type, keep the fenced source. Applies immediately. On by default.',
    hintDescriptions: { zh: '把回复中的 ```mermaid 代码块画成字符图（flowchart、sequence、state、class、ER、pie、mindmap、timeline、gitGraph）。比终端宽或类型不支持的图保留源码。立即生效。默认开启。' },
    kind: 'boolean',
  },
  'minimal': {
    label: 'Minimal UI',
    descriptions: { zh: '极简界面' },
    group: 'appearance',
    hint: 'Interface only: hide the header splash, emoji glyphs and decorative colors, and trim the status bar to model + cwd; code highlight and tool colors stay. NOT the agent preset — the kernel\'s own `minimal` preset is a separate, model-facing choice that decides which tools the model can use (see /preset).',
    hintDescriptions: { zh: '只精简界面：隐藏开屏头部、emoji 状态符与装饰性配色，底栏只留模型与目录；代码高亮与工具配色保留。这是界面开关，不是 Agent 预设——模型能用哪些工具由内核预设决定（见 /preset）。' },
    kind: 'boolean',
  },
  'nerdFontIcons': {
    label: 'Nerd Font file icons',
    descriptions: { zh: 'Nerd Font 文件图标' },
    group: 'appearance',
    hint: 'Show file-type icons in the `present` delivery card instead of four-cell type badges (PDF, XLS, PPT…). Requires a Nerd Font Mono in the terminal: without one the glyphs render as boxes. Off by default; the card keeps the font-safe badges. Applies immediately.',
    hintDescriptions: { zh: '在 `present` 交付卡里用文件类型图标代替四格徽章（PDF、XLS、PPT…）。需要终端使用 Nerd Font Mono；没装时图标会变成方框。默认关闭，卡片继续用与字体无关的徽章。立即生效。' },
    kind: 'boolean',
  },
  'notificationMethod': {
    label: 'Notification method',
    descriptions: { zh: '通知方式' },
    group: 'conversation',
    hint: 'Auto uses a native toast in local Windows sessions and the client terminal protocol over SSH. Ghostty/WezTerm use OSC 777, Kitty OSC 99, and iTerm2/Warp OSC 9 with a title prefix; other terminals ring the bell. Explicit Windows uses a toast on the Windows host, including over SSH. The first toast registers a per-user HKCU ID and can take about 3 seconds. It yields for DSH sessions with an enabled, active cc-dsh-notifier for completions, approvals and questions; a plan review never yields. A failed toast falls back to the bell. Terminal settings still apply; tmux OSC notifications need allow-passthrough. Applies immediately.',
    hintDescriptions: { zh: '自动：Windows 本地会话用系统 toast，SSH 会话改走客户端终端协议。Ghostty/WezTerm 用 OSC 777，Kitty 用 OSC 99，iTerm2/Warp 用带标题前缀的 OSC 9，其他终端响铃。显式 Windows 仍在 Windows 主机弹窗，包括 SSH。首次 toast 会注册当前用户的 HKCU 标识，约延迟 3 秒；DSH 会话遇到已启用、正在运行的 cc-dsh-notifier 时，完成、审批与提问让位，计划评审不让位；弹窗失败回落响铃。实际效果依终端设置；tmux 的 OSC 通知需 allow-passthrough。立即生效。' },
    kind: 'select',
    options: [
      { value: 'auto', label: 'Auto', descriptions: { zh: '自动' } },
      { value: 'osc9', label: 'OSC 9', descriptions: { zh: 'OSC 9' } },
      { value: 'bel', label: 'Terminal bell', descriptions: { zh: '终端响铃' } },
      { value: 'windows', label: 'Windows notification', descriptions: { zh: 'Windows 原生通知' } },
    ],
  },
  'pageMargin': {
    label: 'Page margin',
    descriptions: { zh: '页边距' },
    group: 'appearance',
    hint: 'Inset the whole UI from the terminal edges. ←/→ cycles presets (none / slim / normal / roomy); Enter types a custom spec `NxM`: N columns per side, M rows top/bottom (e.g. 3x1, max 8x4; a bare `N` keeps rows at 1). Empty resets to the default `normal`. Applies immediately.',
    hintDescriptions: { zh: '让整个界面相对终端四边内缩。←/→ 循环预设（none / slim / normal / roomy）；Enter 输入自定义 `NxM`：左右各 N 列、上下各 M 行（如 3x1，上限 8x4；只填 N 则上下保持 1 行）。清空恢复默认 normal。立即生效。' },
    kind: 'text',
    options: [
      { value: 'none', label: 'None', descriptions: { zh: '无' } },
      { value: 'slim', label: 'Slim', descriptions: { zh: '窄' } },
      { value: 'normal', label: 'Normal', descriptions: { zh: '常规' } },
      { value: 'roomy', label: 'Roomy', descriptions: { zh: '宽' } },
    ],
  },
  'promptSessionLabel': {
    label: 'Session name chip',
    descriptions: { zh: '会话名标签' },
    group: 'conversation',
    hint: 'Show the session name on the prompt top border, right corner. Off by default.',
    hintDescriptions: { zh: '在输入框顶边框右上角显示会话名。默认关闭。' },
    kind: 'boolean',
  },
  'recapOnOpen': {
    label: 'Auto recap on open',
    descriptions: { zh: '打开会话时自动总结' },
    group: 'conversation',
    hint: 'On: opening/resuming a session automatically summarizes its recent activity into a dim line at the bottom of the transcript (hover/click to view or apply the suggested title). Off: use /recap manually.',
    hintDescriptions: { zh: '开启：打开/恢复会话时自动把最近活动总结成一行灰字显示在会话底部（可悬停/点击查看或应用建议标题）；关闭：手动使用 /recap。' },
    kind: 'boolean',
  },
  'scrollGutter': {
    label: 'Transcript gutter',
    descriptions: { zh: '转录边栏' },
    group: 'appearance',
    hint: 'Right gutter of the fullscreen transcript: per-turn timeline ticks, a proportional scrollbar, or nothing.',
    hintDescriptions: { zh: '全屏转录区右侧边栏：按轮次的时间线节点、比例滚动条，或留空。' },
    kind: 'select',
    options: [
      { value: 'timeline', label: 'Turn timeline', descriptions: { zh: '轮次时间线' } },
      { value: 'scrollbar', label: 'Scrollbar', descriptions: { zh: '滚动条' } },
      { value: 'hidden', label: 'Hidden', descriptions: { zh: '隐藏' } },
    ],
  },
  'sidePanel.open': {
    label: 'Side panel starts open',
    descriptions: { zh: '启动时展开侧栏' },
    group: 'side-panel',
    hint: 'Whether a session opens with the sidebar already expanded (Ctrl+B or /panel toggles it any time). Off by default, so the upgrade leaves the layout exactly as it was until asked; the in-session toggle is not persisted. Applies immediately.',
    hintDescriptions: { zh: '打开会话时侧栏是否已展开（随时可用 Ctrl+B 或 /panel 切换）。默认关闭，升级后界面与原来完全一致，除非主动开启；会话内的切换不会写回设置。立即生效。' },
    kind: 'boolean',
  },
  'sidePanel.panels': {
    label: 'Enabled panels',
    descriptions: { zh: '启用的面板' },
    group: 'side-panel',
    hint: 'Default `*` shows every panel — the built-ins plus plugin panels registered later. Unticking a checkbox writes an explicit list: from then on a panel registered after the fact stays off until ticked (an unlisted registered panel shows unchecked, an unlisted well-formed id stays as a checked placeholder). Temporary panels show their title and a run-local number; their checkboxes affect this run only and are never saved, and an old actN placeholder must be removed and the current panel selected again. The Advanced row edits the raw list (`*` = all, persistent ids only). Applies immediately.',
    hintDescriptions: { zh: '默认 `*` 显示全部面板——内置面板加上之后注册的插件面板。取消勾选会写成显式列表：此后新注册的面板保持关闭，直到勾选（已注册但未列出的面板显示为未勾选；未列出但格式合法的 id 仍保留为已勾选占位行）。临时面板显示标题和本次运行编号，其勾选只影响当前运行、不保存；旧 actN 占位项应移除后重新选择当前面板。「高级」行编辑原始列表（`*` = 全部，仅持久 id）。立即生效。' },
    kind: 'text',
  },
  'sidePanel.ratio': {
    label: 'Chat column width',
    descriptions: { zh: '聊天列占比' },
    group: 'side-panel',
    hint: 'Chat column as a fraction of the content width: 0.1-0.95, default 0.68. Type a decimal such as `0.6`; drag the divider or use +/- while the panel has focus to resize for the current session. Applies immediately.',
    hintDescriptions: { zh: '聊天列占内容宽度的比例：0.1-0.95，默认 0.68。输入小数如 `0.6`；拖拽分隔线，或在面板获得焦点时用 +/-，可在当前会话内实时调宽。立即生效。' },
    kind: 'number',
  },
  'sidePanel.splitEnabled': {
    label: 'Split layout',
    descriptions: { zh: '分栏布局' },
    group: 'side-panel',
    hint: 'Master switch of the split layout: on (default) Ctrl+B and /panel open the side column next to the chat; off makes both fall back to the fullscreen panels. Applies immediately.',
    hintDescriptions: { zh: '分栏总开关：开启（默认）时 Ctrl+B 与 /panel 在聊天右侧展开侧栏；关闭时两者都退回整屏面板。立即生效。' },
    kind: 'boolean',
  },
  'smoothStreaming': {
    label: 'Smooth streaming',
    descriptions: { zh: '流式平滑输出' },
    group: 'conversation',
    hint: 'Reveal live replies, expanded thinking, and tool-call bodies through an even ~30fps flow instead of per-burst jumps; one-shot non-streaming replies paint as a flow too. Replay/history always paints complete. On by default.',
    hintDescriptions: { zh: '把实时回复、展开的思考与工具卡正文按 ~30fps 匀速揭示，不再随供应商突发一跳一跳；一次性到达的非流式回复也会平滑打出。回放/历史内容始终完整直出。默认开启。' },
    kind: 'boolean',
  },
  'splashFont': {
    label: 'Splash font',
    descriptions: { zh: '开屏大字字体' },
    group: 'splash',
    hint: 'Big-text face on the header splash. Daily rotates by local date (default); pick a face to pin that one. Applies immediately.',
    hintDescriptions: { zh: '开屏头部的大字字面。按天轮换（默认）随本地日期换款；选某一款即固定那一款。立即生效。' },
    kind: 'select',
    options: SPLASH_FONT_OPTIONS,
  },
  'statusBar.activity': {
    label: 'Show activity summary',
    descriptions: { zh: '显示活动摘要' },
    hint: 'Show the idle working-activity summary.',
    hintDescriptions: { zh: '显示空闲时的工作活动摘要。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.cache': {
    label: 'Show cache',
    descriptions: { zh: '显示缓存' },
    hint: 'Show prompt-cache hit information.',
    hintDescriptions: { zh: '显示提示词缓存命中信息。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.cacheScope': {
    label: 'Cache scope',
    descriptions: { zh: '缓存口径' },
    hint: 'Show this request, the session total, or both as request/session (default). Both shows only the session rate below 80 available footer columns, after page margins and the side panel. The info panel keeps the selected scope at any width. Applies immediately.',
    hintDescriptions: { zh: '显示本次请求、会话累计，或本次/累计（默认）。选择都显示时，扣除页边距和侧栏后的底栏可用宽度不足 80 列会只显示累计；信息面板始终保留所选口径。立即生效。' },
    kind: 'select',
    options: [
      { value: 'request', label: 'This request', descriptions: { zh: '本次' } },
      { value: 'session', label: 'Session', descriptions: { zh: '累计' } },
      { value: 'both', label: 'Both', descriptions: { zh: '都显示' } },
    ],
    group: 'status-bar',
  },
  'statusBar.compact': {
    label: 'Compact status bar',
    descriptions: { zh: '紧凑状态栏' },
    hint: 'Prefer the compact status presentation when terminal space allows.',
    hintDescriptions: { zh: '终端空间允许时优先使用紧凑状态栏布局。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.contextBar': {
    label: 'Show context progress bar',
    descriptions: { zh: '显示上下文进度条' },
    hint: 'Show the segmented context progress bar on its own footer row.',
    hintDescriptions: { zh: '在底部单独一行显示分段上下文进度条。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.contextUsage': {
    label: 'Show context usage',
    descriptions: { zh: '显示上下文用量' },
    hint: 'Show current context-window consumption.',
    hintDescriptions: { zh: '显示当前上下文窗口占用情况。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.cost': {
    label: 'Show session cost estimate',
    descriptions: { zh: '显示本会话花费估算' },
    hint: 'Show the estimated session spend (≈¥) next to the token totals. Only appears for official DeepSeek providers whose model has a known price; the estimate follows the official per-million-token rates (peak/idle hours) and is not a bill.',
    hintDescriptions: { zh: '在 Token 总量旁显示本会话花费估算（≈¥）。仅在使用 DeepSeek 官方 API key 且模型有已知单价时显示；按官方每百万 token 单价（高峰/空闲时段）估算，非账单。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.cwd': {
    label: 'Show working directory',
    descriptions: { zh: '显示工作目录' },
    hint: 'Show the session working directory.',
    hintDescriptions: { zh: '显示当前会话的工作目录。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.gitBranch': {
    label: 'Show git branch',
    descriptions: { zh: '显示 Git 分支' },
    hint: 'Show the current git branch when available.',
    hintDescriptions: { zh: '可用时显示当前 Git 分支。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.goal': {
    label: 'Show goal status',
    descriptions: { zh: '显示 Goal 状态' },
    hint: 'Show a compact goal chip (phase glyph + rounds) in the status footer while a goal exists.',
    hintDescriptions: { zh: '存在 Goal 时，在底部状态栏显示紧凑的 Goal 状态（阶段符号与轮次）。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.mode': {
    label: 'Show session mode',
    descriptions: { zh: '显示会话模式' },
    hint: 'Show the active non-default session mode.',
    hintDescriptions: { zh: '显示当前启用的非默认会话模式。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.model': {
    label: 'Show model',
    descriptions: { zh: '显示模型' },
    hint: 'Show the live model id in the status bar.',
    hintDescriptions: { zh: '在状态栏显示当前模型标识。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.pluginFields': {
    label: 'Show plugin fields',
    descriptions: { zh: '显示插件底栏字段' },
    hint: 'Show footer fields contributed by plugins. Turning this off does not uninstall anything.',
    hintDescriptions: { zh: '显示插件贡献的底栏字段；关闭不会卸载任何插件。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.pluginFieldsOrder': {
    label: 'Plugin field list',
    descriptions: { zh: '插件底栏字段名单' },
    hint: 'Three ";"-separated groups — left group tail; right group head; right group tail — with comma-separated keys inside: `a,b;c;d`. Empty shows nothing; "*" shows every field (default, fields registered later included). A listed key follows the group it sits in, overriding its plugin-declared slot.',
    hintDescriptions: { zh: '用 ";" 分成三组——左组末尾；右组开头；右组末尾——组内逗号分隔：`a,b;c;d`。留空则一个都不显示；"*" 表示全部（默认，含以后注册的字段）。被列出的字段以名单里的组为准，覆盖插件声明的槽位。' },
    kind: 'text',
    group: 'status-bar',
  },
  'statusBar.sessionId': {
    label: 'Show session id',
    descriptions: { zh: '显示会话 ID' },
    hint: 'Show the short session id (# + first 8 chars) — it matches the session log filename for --resume.',
    hintDescriptions: { zh: '显示短会话 ID（# + 前 8 位）——与日志文件名对应，方便 --resume 定位。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.sessionTitle': {
    label: 'Show session title',
    descriptions: { zh: '显示会话标题' },
    hint: 'Show the current session title.',
    hintDescriptions: { zh: '显示当前会话标题。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.shortcutHint': {
    label: 'Show shortcut reminder',
    descriptions: { zh: '显示快捷键提示' },
    hint: 'Control only the idle `? for shortcuts` reminder; pressing ? and the Esc shortcut hints are unaffected.',
    hintDescriptions: { zh: '仅控制空闲时的 `? for shortcuts` 提示；按 ? 打开快捷键以及 Esc 快捷提示均不受影响。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.thinking': {
    label: 'Show thinking',
    descriptions: { zh: '显示思考' },
    hint: 'Show the live reasoning effort or thinking mode.',
    hintDescriptions: { zh: '显示当前推理强度或思考模式。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.tokens': {
    label: 'Show token totals',
    descriptions: { zh: '显示 Token 总量' },
    hint: 'Show running input and output token totals.',
    hintDescriptions: { zh: '显示累计输入与输出 Token。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.tps': {
    label: 'Show output speed',
    descriptions: { zh: '显示输出速度' },
    hint: 'Show live and recent tokens-per-second metrics.',
    hintDescriptions: { zh: '显示实时及近期每秒 Token 指标。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'statusBar.trajectory': {
    label: 'Show trajectory strip',
    descriptions: { zh: '显示轨迹条' },
    hint: 'Show the animated mini trajectory strip at the footer edge.',
    hintDescriptions: { zh: '在状态栏边缘显示动态迷你轨迹条。' },
    kind: 'boolean',
    group: 'status-bar',
  },
  'taskNotifications': {
    label: 'Notifications',
    descriptions: { zh: '通知' },
    group: 'conversation',
    hint: 'Control the system notifications for task completion, a tool approval waiting on you, a question waiting for your answer, and a plan review waiting for your decision. Task completion: the title is dsh-TUI · Task complete; the body previews the latest reply as one plain-text line (Markdown formatting removed, up to 200 characters); no reply shows only the title. Tool approval: the title is dsh-TUI · Approval needed; the body carries the session name, the tool name and the host-provided reason (normalized to one line and length-capped; the model\'s justification can appear verbatim, and the tool call\'s arguments are never read). Waiting question: the title is dsh-TUI · Waiting for your answer; the body carries the first question\'s header and question, never the options or detail (every questionnaire - including local wizard and sign-in prompts - uses the same notice; the 0.2.2 approval-intent asks do too; a subagent\'s question stays in the panel in this release). Plan review: the title is dsh-TUI · Plan review; the body carries the question header and question, never the plan or its options, and it is the one notice that does not yield to an external notifier. A queued native toast is dropped when the switch turns off, the session changes, or the wait is resolved. Delivery follows the notification method setting; when a native toast cannot be delivered, the bell rings instead. Levels: When unfocused (default) notifies only while the terminal is unfocused; Always also notifies while focused or when focus reporting is unavailable; Off disables all four. Replay, cancellation and errors stay quiet. Applies immediately.',
    hintDescriptions: { zh: '控制任务完成、等待工具授权、等待回答的提问与等待决策的计划评审时的系统通知。任务完成：标题为「dsh-TUI · 任务已完成」，正文显示本轮回复的单行纯文本摘要（去掉 Markdown 样式，最多 200 字符），没有回复时只显示标题。等待授权：标题为「dsh-TUI · 等待授权」，正文只含会话名、工具名与宿主给出的理由（已归一化并限长，模型写的理由会原样出现；不读取工具调用的参数）。等待提问：标题为「dsh-TUI · 等待回答」，正文为首个问题的标题与问题本身，不含选项与详情（模型提问与本地向导/登录等经问卷面板的提问都算；上游 0.2.2 的 approval intent 提问按这条提醒；子代理的提问本版只进面板）。计划评审：标题为「dsh-TUI · 计划评审」，正文只含问题标题与问题本身、不含整份计划与选项，且是唯一不让位给外部通知插件的一类。排队中的原生 toast 在开关关闭、会话切换或对应等待已处理时取消。投递方式由通知方式（notificationMethod）设置决定；原生 toast 投不出去时回落到响铃。档位：「仅失焦时」（默认）只在终端失去焦点时通知；「总是」在终端聚焦或不支持焦点报告时也通知；「关闭」四类都不通知。回放、取消和失败不通知。立即生效。' },
    kind: 'select',
    options: [
      { value: 'unfocused', label: 'When unfocused', descriptions: { zh: '仅失焦时' } },
      { value: 'always', label: 'Always', descriptions: { zh: '总是' } },
      { value: 'off', label: 'Off', descriptions: { zh: '关闭' } },
    ],
  },
  'terminalImages': {
    label: 'Terminal image previews',
    descriptions: { zh: '终端图片预览' },
    group: 'rendering',
    hint: 'Preview images in supported terminals. Use /restart to apply. Sending images is unaffected.',
    hintDescriptions: { zh: '在支持的终端中预览图片。修改后用 /restart 生效；不影响向模型发送图片。' },
    kind: 'boolean',
  },
  'thinkingFold': {
    label: 'Thinking display',
    descriptions: { zh: '思考块展示' },
    group: 'conversation',
    hint: 'Preview shows 2-3 live lines; Full stays expanded until turn end. Click a streaming block to switch between preview and full.',
    hintDescriptions: { zh: '预览模式显示 2-3 行动态思考；展开模式保持至轮末。点击流式思考块可在预览与全文间切换。' },
    kind: 'select',
    options: [
      { value: 'preview', label: 'Preview (2-3 lines)', descriptions: { zh: '预览（2-3 行）' } },
      { value: 'full', label: 'Full until turn end', descriptions: { zh: '展开至轮末' } },
    ],
  },
  'toolBackground': {
    label: 'Tool background',
    descriptions: { zh: '工具卡背景' },
    group: 'appearance',
    hint: 'Choose whether tool-call cards add no, subtle, or strong background emphasis; also applies when expanded. A `present` delivery card always keeps its own face — warm when None, violet when Subtle/Strong — except in the Minimal UI.',
    hintDescriptions: { zh: '选择工具调用卡片不添加、轻微或明显的背景强调；展开后也生效。`present` 交付卡始终保留自己的底色——无背景时暖橙，轻微/明显时紫罗兰——极简界面除外。' },
    kind: 'select',
    options: [
      { value: 'none', label: 'None', descriptions: { zh: '无' } },
      { value: 'subtle', label: 'Subtle', descriptions: { zh: '轻微' } },
      { value: 'strong', label: 'Strong', descriptions: { zh: '明显' } },
    ],
  },
  'turnUsageRow': {
    label: 'Turn usage row',
    descriptions: { zh: '回合用量行' },
    group: 'rendering',
    hint: 'Show the quiet right-aligned ledger that closes each turn (tokens in/out, cache split, span, retries). Off by default — the /tokens and /status commands and the footer token hover keep reporting the same numbers either way.',
    hintDescriptions: { zh: '在每回合末尾显示安静的右对齐用量小记（输入/输出、缓存分段、耗时、重试）。默认关闭——无论开关，/tokens、/status 与底栏 token 悬停都照常报告同样数字。' },
    kind: 'boolean',
  },
  'whale': {
    label: 'Header art',
    descriptions: { zh: '标题图形 logo' },
    group: 'splash',
    hint: 'Off keeps the text intro. Minimal UI hides the whole header. DeepSeek follows Companion skin and the maid toggle. Claude uses its own art. Codex uses its own raster portrait or maid character-art fallback.',
    hintDescriptions: { zh: '关闭后保留文字动画。开启极简界面可隐藏整个标题区。DeepSeek 品牌随宠物皮肤与女仆娘开关，Claude 使用自己的图案，Codex 优先显示自己的真图，不可用时回落女仆娘字符画。' },
    kind: 'boolean',
  },
  'whaleGirl': {
    label: 'Maid portrait',
    descriptions: { zh: '女仆娘立绘' },
    group: 'splash',
    hint: 'DeepSeek brand: choose whale in Companion skin, then enable this toggle. Claude uses its own art; Codex uses its own raster portrait or maid character-art fallback. Swaps the pixel whale for the author-designed maid portrait, preferring the real raster (Kitty/Sixel) with character-art fallback.',
    hintDescriptions: { zh: 'DeepSeek 品牌：选 whale 皮肤并开启本项。Claude 使用自己的图案；Codex 优先显示自己的真图，不可用时回落女仆娘字符画。把像素鲸鱼换成项目作者绘制的女仆娘立绘，优先用终端图像协议（Kitty/Sixel）渲染真图，不支持时回落字符画。' },
    kind: 'boolean',
  },
  'whaleIdle': {
    label: 'Welcome whale idle',
    descriptions: { zh: '鲸鱼娘闲置动画（欢迎期）' },
    group: 'splash',
    hint: 'Welcome-phase idle behaviors: after the intro the whale flutters its fins, thumps its tail, and dozes off when idle; clicking wakes a dozing whale and pops a heart. The first agent turn freezes it to the static standard frame.',
    hintDescriptions: { zh: '欢迎期闲置行为：开屏后鲸鱼娘摆鱼鳍、偶尔拍尾巴，空闲会睡着冒 Z；点击唤醒睡着的鲸鱼娘并冒爱心。开始第一个任务后定格为静态标准帧。' },
    kind: 'boolean',
  },
} satisfies Record<string, SettingDefinition>

export type SettingKey = keyof typeof SETTING_DEFINITIONS

/**
 * Topic groups for /settings, in root-page order. Two presentations share
 * this list: 'inline' groups render their fields directly on the root page
 * under a small header (shallow topics — hiding a handful of fields behind
 * a navigation row costs more clicks than the ordering buys), 'page' groups
 * render one navigation row and keep their fields a level down (deep,
 * cohesive domains: the formula trio, the status-bar block, the shortcut
 * remaps). Every built-in setting names one of these (verified by
 * scripts/verify-settings-definitions.ts); a field without a group would
 * render on the root under "general". */
export const SETTING_GROUPS = [
  { id: 'appearance', mode: 'inline', title: 'Appearance', descriptions: { zh: '外观与布局' } },
  { id: 'splash', mode: 'inline', title: 'Splash', descriptions: { zh: '开屏与吉祥物' } },
  { id: 'conversation', mode: 'inline', title: 'Conversation', descriptions: { zh: '对话与输入' } },
  { id: 'rendering', mode: 'inline', title: 'Rendering', descriptions: { zh: '图表与图片' } },
  { id: 'math', mode: 'page', title: 'Formula', descriptions: { zh: '公式设置' } },
  { id: 'status-bar', mode: 'page', title: 'Status bar', descriptions: { zh: '底栏设置' } },
  { id: 'side-panel', mode: 'page', title: 'Side panel', descriptions: { zh: '侧栏' } },
  { id: 'shortcuts', mode: 'page', title: 'Shortcuts', descriptions: { zh: '快捷键' } },
] as const

/**
 * Top-level Config keys the settings service may edit at runtime: every
 * defined setting's root, plus the shortcut remaps. Keys without a Config
 * schema field (state read straight from the settings namespace) are
 * ignored by editableConfig.
 */
export const EDITABLE_CONFIG_KEYS: readonly string[] = [
  ...new Set([...Object.keys(SETTING_DEFINITIONS).map(key => key.split('.')[0]!), 'shortcuts', 'recap']),
]

/** The static part of a /settings field for `key` (path included). */
export function settingField(key: SettingKey): SettingDefinition & { path: readonly string[] } {
  return { path: key.split('.'), ...SETTING_DEFINITIONS[key] }
}

/**
 * The `dsh-tui.recap.*` fields live on the "Auxiliary models" tab instead of
 * the generic settings page: they configure the same auxiliary-model domain
 * and share the page with host-registered slots. The metadata is shared with
 * `scripts/gen-settings-json.mjs` so the published settings reference covers
 * them without registering duplicate fields in `SETTING_DEFINITIONS`.
 */
export const RECAP_MODEL_FIELD_META = {
  model: {
    label: 'Recap model',
    zh: '回顾模型',
    hintEn: 'Used by /recap and auto recap on open (recapOnOpen). Default follows the shared auxiliary model on DSH 0.4+ and the primary model on older DSH hosts. Choosing another provider sends a recent-conversation excerpt to that model.',
    hintZh: '同时作用于手动 /recap 与打开会话时的自动回顾（recapOnOpen）。DSH 0.4+ 默认跟随共享辅助模型，旧宿主默认跟随当前主模型；选择其它 provider 会把最近对话摘录发往所选模型。',
  },
  reasoningEffort: {
    label: 'Recap reasoning effort',
    zh: '回顾推理强度',
    hintEn: 'Reasoning effort for recap calls. On DSH ≤0.3.0 with the default/primary route the default follows the main session; otherwise it uses the lowest tier the target model supports. An explicit unsupported tier is rejected.',
    hintZh: '回顾调用的推理强度。DSH ≤0.3.0 且使用默认/主模型路由时默认沿用主会话；其余情况默认使用目标模型支持的最低档位；不支持的显式档位会被拒绝。',
  },
} as const

/** Group descriptor for the generated settings reference. */
export const RECAP_MODEL_SETTING_GROUP = {
  id: 'auxiliary-models',
  label: 'Auxiliary models',
  zh: '辅助模型',
} as const

/**
 * Shortcut remap fields (`shortcuts.<action>`): one per SHORTCUT_ACTIONS
 * entry; the help text names the platform's default combos.
 */
export const SHORTCUT_FIELD_META: Record<ShortcutActionId, { label: string; zh: string; hintEn: (defaults: string) => string; hintZh: (defaults: string) => string }> = {
  paste: {
    label: 'Paste shortcut',
    zh: '粘贴快捷键',
    hintEn: d => `Clipboard paste (text, file paths, images). Default: ${d}. Alt+V works where the terminal eats Ctrl+V.`,
    hintZh: d => `剪贴板粘贴（文本、文件路径、图片）。默认 ${d}。终端吞掉 Ctrl+V 时可用 Alt+V。`,
  },
  history: {
    label: 'History search shortcut',
    zh: '历史搜索快捷键',
    hintEn: d => `Open the prompt-history search. Default: ${d}.`,
    hintZh: d => `打开输入历史搜索。默认 ${d}。`,
  },
  editor: {
    label: 'External editor shortcut',
    zh: '外部编辑器快捷键',
    hintEn: d => `Edit the draft in $VISUAL/$EDITOR. Default: ${d}.`,
    hintZh: d => `在 $VISUAL/$EDITOR 外部编辑器中编辑草稿。默认 ${d}。`,
  },
  transcript: {
    label: 'Transcript mode shortcut',
    zh: '转录模式快捷键',
    hintEn: d => `Toggle expanded transcript mode. Default: ${d}.`,
    hintZh: d => `切换展开转录模式。默认 ${d}。`,
  },
  trajectory: {
    label: 'Trajectory scene shortcut',
    zh: '轨迹场景快捷键',
    hintEn: d => `Open the trajectory scene. Default: ${d}.`,
    hintZh: d => `打开轨迹场景。默认 ${d}。`,
  },
  dashboard: {
    label: 'Subagent dashboard shortcut',
    zh: '子代理面板快捷键',
    hintEn: d => `Open the subagent dashboard. Default: ${d}.`,
    hintZh: d => `打开子代理面板。默认 ${d}。`,
  },
  contextPanel: {
    label: 'Loaded-context panel shortcut',
    zh: '加载上下文面板快捷键',
    hintEn: d => `Toggle the startup loaded-context panel. Default: ${d}.`,
    hintZh: d => `切换启动时的已加载上下文面板。默认 ${d}。`,
  },
  continue: {
    label: 'Continue last session shortcut',
    zh: '继续上次会话快捷键',
    hintEn: d => `On the launchpad, resume the most recent session. Default: ${d}. Only bound while the launchpad is up.`,
    hintZh: d => `在启动页上继续最近一条会话。默认 ${d}。仅在启动页生效。`,
  },
  showAll: {
    label: 'Show-all shortcut',
    zh: '显示全部消息快捷键',
    hintEn: d => `Toggle show-all-messages. Default: ${d}.`,
    hintZh: d => `切换显示全部消息。默认 ${d}。`,
  },
  redraw: {
    label: 'Redraw shortcut',
    zh: '终端重绘快捷键',
    hintEn: d => `Clear and repaint the terminal. Default: ${d}.`,
    hintZh: d => `清空并重绘终端。默认 ${d}。`,
  },
  todoFold: {
    label: 'Todo fold shortcut',
    zh: '待办折叠快捷键',
    hintEn: d => `Fold running todos; hide/restore the idle goal/todo footer. Default: ${d}.`,
    hintZh: d => `运行时折叠待办，空闲时隐藏/恢复目标与待办底部面板。默认 ${d}。`,
  },
  questionFold: {
    label: 'Question panel fold shortcut',
    zh: '提问面板折叠快捷键',
    hintEn: d => `Fold/unfold the pending question panel. Default: ${d}.`,
    hintZh: d => `折叠/展开等待回答的提问面板。默认 ${d}。`,
  },
  questionDetailUp: {
    label: 'Panel preview previous page shortcut',
    zh: '面板正文向上翻页快捷键',
    hintEn: d => `Page up through question text or a compact approval preview without moving the choice focus. Default: ${d}.`,
    hintZh: d => `向上翻阅问卷正文或紧凑审批预览，不移动选项焦点。默认 ${d}。`,
  },
  questionDetailDown: {
    label: 'Panel preview next page shortcut',
    zh: '面板正文向下翻页快捷键',
    hintEn: d => `Page down through question text or a compact approval preview without moving the choice focus. Default: ${d}.`,
    hintZh: d => `向下翻阅问卷正文或紧凑审批预览，不移动选项焦点。默认 ${d}。`,
  },
  expandEditor: {
    label: 'Fullscreen editor shortcut',
    zh: '全屏草稿编辑快捷键',
    hintEn: d => `Toggle the fullscreen draft editor (Enter inserts a newline, Ctrl+Enter sends). Default: ${d}.`,
    hintZh: d => `切换全屏草稿编辑器（Enter 换行、Ctrl+Enter 发送）。默认 ${d}。`,
  },
  star: {
    label: 'One-key star shortcut',
    zh: '一键 star 快捷键',
    hintEn: d => `Star the project via the gh CLI (same action as /star and the splash line's click). Default: ${d}.`,
    hintZh: d => `用 gh 给项目点 star（与 /star、开屏标语点击同一个动作）。默认 ${d}。`,
  },
  undo: {
    label: 'Draft undo shortcut',
    zh: '草稿撤销快捷键',
    hintEn: d => `Undo the prompt draft one word-level step at a time (text, caret and images together). Draft-only: submitted or history-recalled text is out of scope (Esc Esc rewinds turns, Ctrl+R recalls history). Default: ${d}.`,
    hintZh: d => `按词撤销输入框草稿（文本、光标、图片一起回退）。只作用于草稿：提交或用历史召回后不可撤销；与 Esc Esc 回溯、Ctrl+R 历史召回不是一回事。默认 ${d}。`,
  },
  sidePanel: {
    label: 'Side panel shortcut',
    zh: '侧栏快捷键',
    hintEn: d => `Smart three-state sidebar toggle: closed → open+focus → focus chat → closed. Default: ${d}. tmux users should remap it (the prefix eats Ctrl+B).`,
    hintZh: d => `侧栏智能三态：关闭 → 打开并聚焦 → 焦点回聊天 → 关闭。默认 ${d}。tmux 用户请改键（前缀会吞掉它）。`,
  },
  sidePanelZoom: {
    label: 'Side panel zoom shortcut',
    zh: '侧栏缩放快捷键',
    hintEn: d => `Zoom the active side panel (chat keeps its minimum width). Default: ${d}.`,
    hintZh: d => `缩放当前侧栏面板（聊天列保留最小宽度）。默认 ${d}。`,
  },
}
