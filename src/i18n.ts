/**
 * dsh-tui localization — UI strings for Chinese (`zh`, the default) and
 * English (`en`).
 *
 * Resolution order mirrors the `/theme` mechanism (see themePrefs.ts):
 *
 *   1. `DSH_TUI_LANG` env var (`en` / `zh`) — pinned at process start
 *   2. `lang` cordis.yml config key (see Config in index.ts)
 *   3. the persisted `/lang` choice in `~/.dsh-tui/lang.json`
 *   4. the OS locale guess (`LC_ALL` / `LC_MESSAGES` / `LANG`)
 *   5. `zh` (the original hard-coded language)
 *
 * `/lang` switches at runtime and hot-swaps the whole UI. The dictionary is
 * a flat key → per-language text map; `t(key, params)` substitutes
 * `{{name}}` placeholders with the given params. A per-language value is
 * either a plain template or `{ one, other }` plural forms selected via
 * `Intl.PluralRules` on the `count` param (zh has no grammatical number and
 * always resolves to `other`). Missing keys render the key itself so a typo
 * is visible in the UI instead of silently blank.
 *
 * The dictionary shape is enforced at compile time (`satisfies` below):
 * every entry carries zh, and en is optional only for the `cmd-desc-*`
 * family whose en truth lives in the command registry (see {@link tOr}).
 * scripts/verify-i18n.ts adds the checks types cannot express: placeholder
 * parity between languages, single-brace typos, dead keys, and English
 * UI-copy literals outside the dictionary (issue #980's leak shape).
 *
 * ## Adding a language (e.g. `ja`) — the full checklist
 *
 * The architecture is the standard flat-dict shape; a new language is
 * translation work plus this mechanical touchpoint list (the compiler and
 * verify-i18n fail until every step is done — partial translations cannot
 * ship silently):
 *
 *   1. `Lang` union + `LANGS` display order (this file).
 *   2. `isLang()` — add the literal.
 *   3. `pluralRules` — add `new Intl.PluralRules('<tag>')`; if the language
 *      uses CLDR categories beyond one/other (ru/pl/ar…), widen `I18nText`
 *      to carry them and extend `pickText` accordingly.
 *   4. Dictionary type below: add `ja?: I18nText` to the `satisfies` shape.
 *      Decide optionality deliberately: required = compile error per missing
 *      key (recommended — a half-translated UI is worse than none); optional
 *      = `t()` renders the raw key for gaps, so also give `t()`/`tOr()` an
 *      explicit fallback order (e.g. ja → en → key) if you go optional.
 *   5. scripts/verify-i18n.ts: the completeness loop (§1) hardcodes the
 *      ['zh','en'] pair — extend it, and re-review FORBIDDEN_LITERALS
 *      (English sentences stay banned outside the dict; add the new
 *      language's equivalents only if the leak shape repeats).
 *   6. Translate the dictionary (~1k keys today); zh comments above each
 *      key family describe tone/register — keep them.
 *   7. `detectLocaleLang()` — map the new tag in the OS-locale guess.
 *   8. Rendered-output regression: extend scripts/verify-toolcard-i18n.tsx
 *      style fixtures' language passes so the localized strings are proven
 *      on screen, not just present in the dict.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR } from './utils/paths.js'
import { PLATFORM_TEXT } from './backends/shared/platform-text.js'

export type Lang = 'zh' | 'en'

const PREFS_DIR = DATA_DIR

/** The languages shipped with the plugin, in display order. */
export const LANGS = ['zh', 'en'] as const

/**
 * One dictionary value in one language: a plain `{{name}}` template, or
 * plural forms picked by the `count` param through `Intl.PluralRules`.
 * Only `one`/`other` exist because those are the only CLDR categories zh
 * and en use; a third shipped language may need more.
 */
export type I18nText = string | { one: string; other: string }

const dict = {
  // ── 平台文案：真源在 src/backends/shared/platform-text.ts ────────────
  // 这 10 条是宿主界面与内置后端渲染的同一批字符串（状态行的速率窗口、
  // /doctor、/rename、回退、工具卡名）。真源放在后端中立缝里：后端读不到宿主
  // 字典（D2），第三方贡献也不得借宿主的词说话，于是两边共读一份值，各自保留
  // 自己字典里的条目、照旧渲染。宿主侧仍用 t() 取；scripts/verify-i18n.ts 的
  // 「跨字典一致性」段逐字比对宿主字典与两个后端，此处若有人再写一份内联副本
  // （同名键在展开之后会覆盖它）即红。
  ...PLATFORM_TEXT,
  // ── channel.ts ───────────────────────────────────────────────────────
  // Working spinner labels. WorkingSpinner resolves these through the
  // `spinner-verb-*` dynamic family so the status stays localized after a
  // runtime language switch.
  'spinner-verb-analyzing': { zh: '分析中', en: 'Analyzing' },
  'spinner-verb-thinking': { zh: '思考中', en: 'Thinking' },
  'spinner-verb-working': { zh: '工作中', en: 'Working' },
  'spinner-verb-considering': { zh: '斟酌中', en: 'Considering' },
  'spinner-verb-reviewing': { zh: '审阅中', en: 'Reviewing' },
  'spinner-verb-planning': { zh: '规划中', en: 'Planning' },
  'spinner-verb-checking': { zh: '检查中', en: 'Checking' },
  'spinner-verb-reading': { zh: '读取中', en: 'Reading' },
  'spinner-verb-searching': { zh: '检索中', en: 'Searching' },
  'spinner-verb-building': { zh: '构建中', en: 'Building' },
  'spinner-verb-testing': { zh: '测试中', en: 'Testing' },
  'spinner-verb-connecting': { zh: '连接中', en: 'Connecting' },
  'spinner-verb-preparing': { zh: '准备中', en: 'Preparing' },
  'spinner-verb-exploring': { zh: '探索中', en: 'Exploring' },
  'spinner-verb-reasoning': { zh: '推理中', en: 'Reasoning' },
  'spinner-verb-summarizing': { zh: '总结中', en: 'Summarizing' },
  'spinner-verb-resolving': { zh: '解析中', en: 'Resolving' },
  'spinner-verb-responding': { zh: '回应中', en: 'Responding' },
  'activity-indicator-already': { zh: '指示器已是：{{name}}', en: 'Indicator already set: {{name}}' },
  'activity-indicator-switched': { zh: '指示器已切换：{{name}}（已保存）', en: 'Indicator switched: {{name}} (saved)' },
  'activity-pref-write-failed': { zh: '无法写入 ~/.dsh-tui/working-activity.json，切换未保存', en: 'Cannot write ~/.dsh-tui/working-activity.json, switch not saved' },
  'model-pref-write-failed': { zh: '无法写入 ~/.dsh-tui/model.json，模型选择不会保存到重启后', en: 'Cannot write ~/.dsh-tui/model.json, the model choice will not survive a restart' },
  'model-route-invalid': { zh: '持久化的模型路由 {{provider}}/{{model}} 不在该 provider 的模型列表中，已整体回退到 {{fallback}}', en: 'Persisted model route {{provider}}/{{model}} is not advertised by that provider; fell back to {{fallback}}' },
  'unknown-activity-preset': { zh: '未知预设「{{name}}」· /activity frames 查看全部', en: 'Unknown preset "{{name}}" · /activity frames to view all' },
  'preset-unavailable': { zh: 'Preset 不可用——当前组合未挂载 agent-presets 名册', en: 'Preset unavailable — the agent-presets roster is not mounted' },
  'preset-agent-running': { zh: 'Agent 运行中，无法切换 preset', en: 'Agent is running, cannot switch preset' },
  'preset-not-found': { zh: 'Preset「{{id}}」不存在 · {{err}}', en: 'Preset "{{id}}" not found · {{err}}' },
  'preset-load-failed': { zh: 'Preset「{{id}}」无法加载 · {{broken}}', en: 'Preset "{{id}}" failed to load · {{broken}}' },
  'preset-already-current': { zh: '当前 preset 已是：{{id}}', en: 'Current preset already: {{id}}' },
  'preset-pref-write-failed': { zh: '无法写入 ~/.dsh-tui/agent-preset.json，选择未保存', en: 'Cannot write ~/.dsh-tui/agent-preset.json, selection not saved' },
  'preset-locked-saved-default': { zh: '会话已开始，preset 已锁定（当前：{{current}}）· 已保存为默认：{{id}}（/new 或下次启动生效）', en: 'Session already started, preset locked (current: {{current}}) · Saved as default: {{id}} (applies on /new or next start)' },
  'preset-switch-failed': { zh: 'Preset 切换失败 · {{err}}', en: 'Preset switch failed · {{err}}' },
  'preset-switched-pref-failed': { zh: 'Preset 已切换：{{id}}，但默认偏好写入失败（重启后不保留）', en: 'Preset switched: {{id}}, but writing the default preference failed (won\'t persist after restart)' },
  'preset-switched-saved': { zh: 'Preset 已切换：{{id}}（已保存为默认）', en: 'Preset switched: {{id}} (saved as default)' },
  // Built-in preset display text (issue: the /preset picker showed the raw
  // preset.yml copy, which is Chinese, even under `en`). zh mirrors the
  // stock preset.yml `name`/`description` verbatim (zh display keeps the
  // roster text — see listPresets in channel.ts); en is the localized
  // surface. Keys resolve per roster id via tOr(`preset-name-${id}`), so
  // unknown (user-authored) ids fall through untouched.
  'preset-name-standard': { zh: '标准模式', en: 'Standard' },
  'preset-desc-standard': { zh: '功能完整的编码 Agent，支持文件编辑、Shell、文件与网页检索、Skills、计划、目标和子代理。', en: 'Full-featured coding agent: file editing, shell, file & web search, skills, plans, goals and subagents.' },
  'preset-chat-required': {
    zh: 'Chat 预设不可用。请换用支持 Chat 的宿主或另开会话。',
    en: 'Chat unavailable. Use a host with Chat or /new.',
  },
  'preset-name-chat': { zh: '对话模式', en: 'Chat' },
  'preset-desc-chat': { zh: '日常对话，可搜索和读取网页。', en: 'General conversation with web search and page fetching.' },
  'preset-name-minimal': { zh: '极简模式', en: 'Minimal' },
  'preset-desc-minimal': { zh: '内核 Agent 预设（极简模式），以持久 Shell 为主。DSH 0.4 还支持读取图片和压缩上下文。', en: 'Kernel agent preset (Minimal) centered on a persistent shell. DSH 0.4 also supports image reading and context compaction.' },
  'preset-name-code': { zh: 'PTC 模式', en: 'PTC' },
  'preset-desc-code': { zh: '具备标准模式的全部能力，并通过 Code Mode SDK 呈现工具，让模型用一个 TypeScript 程序组合多步操作。', en: 'Everything standard mode offers, with tools exposed through the Code Mode SDK so the model composes multi-step operations in one TypeScript program.' },
  'preset-name-cordis': { zh: '创造模式', en: 'Creation' },
  'preset-desc-cordis': { zh: '用于创建自定义 Agent preset：具备标准模式的全部能力，并提供运行时检查、插件实验和 preset 创作指导。', en: 'For authoring custom agent presets: everything standard mode offers plus runtime inspection, plugin experiments and preset-authoring guidance.' },
  // Removed-preset migration notices. The generic copy covers paths that only
  // save the replacement as the future default (a locked session did not
  // switch); the fallback copy names the concrete preset this run resolved.
  'preset-removed-notice': { zh: '「{{id}}」预设已移除；完整能力请用 {{replacement}}，省上下文请用 minimal', en: 'Preset "{{id}}" was removed; use {{replacement}} for the full catalog or minimal for less context' },
  'preset-removed-fallback-notice': { zh: '「{{id}}」预设已移除，本次已回退为 {{resolved}}；省上下文可用 minimal', en: 'Preset "{{id}}" was removed; this run fell back to {{resolved}} (or use minimal for less context)' },
  // The preset picker's header names the AGENT PRESET explicitly, so it can
  // never be read as the /settings 「极简界面」 (Minimal UI) display switch.
  'preset-picker-title': { zh: '内核 Agent 预设', en: 'Kernel agent preset' },
  'mcp-none-configured': { zh: '未配置 MCP 服务器。', en: 'No MCP servers configured.' },
  'mcp-insert-hint': { zh: '在 profile 补丁层（~/.dsh/profiles/dsh-tui/cordis.patch.yml）insert 一行即可，例：', en: 'Insert one line in the profile patch layer (~/.dsh/profiles/dsh-tui/cordis.patch.yml), e.g.:' },
  'mcp-readme-hint': { zh: '详见仓库 README 的 MCP 章节。', en: 'See the MCP section of the repo README.' },
  'mcp-server-tools': { zh: '{{server}}（{{count}} 个工具）: {{tools}}', en: '{{server}} ({{count}} tools): {{tools}}' },
  'child-stderr-line': { zh: '子进程 stderr: {{line}}', en: 'Subprocess stderr: {{line}}' },
  'child-stderr-line-repeat': { zh: '子进程 stderr: {{line}}（重复 {{count}} 次）', en: 'Subprocess stderr: {{line}} (repeated {{count}}×)' },
  'export-title': { zh: '# dsh-tui 会话导出', en: '# dsh-tui session export' },
  'export-time': { zh: '- 导出时间: {{time}}', en: '- Exported: {{time}}' },
  'export-model': { zh: '- 模型: {{model}}', en: '- Model: {{model}}' },
  'export-session': { zh: '- 会话: {{id}}', en: '- Session: {{id}}' },
  'export-dir': { zh: '- 目录: {{cwd}}', en: '- Directory: {{cwd}}' },
  'mentions-image-adjusted': { zh: '@{{path}} 已适配：{{detail}}', en: '@{{path}} adapted: {{detail}}' },
  'mentions-image-failed': { zh: '@{{path}} 无法附加：{{reason}}', en: '@{{path}} could not be attached: {{reason}}' },
  'mentions-attached': { zh: '已附加 {{count}} 个文件引用', en: { one: 'Attached {{count}} file reference', other: 'Attached {{count}} file references' } },
  'mentions-missing': { zh: '未找到引用: {{paths}}', en: 'References not found: {{paths}}' },
  // Agent Teams: the tag after the sender of a peer message bubble.
  'team-message-label': { zh: '团队消息', en: 'team message' },
  // T06 (PR-B · AC-5): transcript indicator above a user bubble whose send
  // consumed the live IDE selection. The ⧉ glyph lives in MessageList, not here.
  'ide-discovery-ambiguous': { zh: 'IDE 连接来源不唯一', en: 'IDE window is ambiguous' },
  'ide-discovery-ambiguous-reason': {
    zh: '多个 IDE 窗口同样匹配当前目录，已停用自动连接，避免读取其他窗口的选区。',
    en: 'Multiple IDE windows match this directory equally. Automatic connection stopped to avoid reading another window’s selection.',
  },
  'ide-discovery-ambiguous-recovery': {
    zh: '请从目标 VS Code 窗口的 dsh-tui 扩展启动新会话，以使用该窗口的明确连接信息。',
    en: 'Start a new session from the dsh-tui extension in the intended VS Code window to use its explicit connection information.',
  },
  'selection-attached': {
    zh: '已选中 {{lines}} 行 · {{path}}',
    en: { one: 'Selected {{lines}} line from {{path}}', other: 'Selected {{lines}} lines from {{path}}' },
  },
  // "Send to Chat" (side-panel §6.7): the composer chip for one context a
  // panel staged. zh and en deliberately carry the same shape — it is a label
  // (mark + title), not a sentence, and the ⧉ mark matches the selection
  // indicator's above.
  'prompt-attached-context-chip': { zh: '⧉ {{title}}', en: '⧉ {{title}}' },
  'transcript-image': { zh: '图片', en: 'Image' },
  'image-preview-previous': { zh: '上一张', en: 'Previous image' },
  'image-preview-next': { zh: '下一张', en: 'Next image' },
  'image-preview-open-original': { zh: '打开原图', en: 'Open original' },
  'image-preview-opening': { zh: '正在打开原图…', en: 'Opening original...' },
  'image-preview-open-failed': { zh: '原图打开失败，点击重试', en: 'Could not open original; retry' },
  'image-preview-unsupported': { zh: '当前终端不支持图形预览 — 按 o 用系统看图器打开', en: 'Graphics preview unavailable here — press o to open in system viewer' },
  'image-preview-unsupported-peek': { zh: '当前终端不支持图形预览 — 点击下方路径用系统看图器打开', en: 'Graphics preview unavailable here — click below to open in system viewer' },
  'image-preview-fit': { zh: '适应', en: 'Fit' },
  'image-preview-actual': { zh: '100% 原像素', en: 'Actual pixels (100%)' },
  'image-preview-no-metrics': { zh: '终端未报告字符格像素尺寸', en: 'Terminal cell pixel size unavailable' },
  'image-preview-zoom-in': { zh: '放大', en: 'Zoom in' },
  'image-preview-zoom-out': { zh: '缩小', en: 'Zoom out' },
  'image-preview-left': { zh: '向左平移', en: 'Pan left' },
  'image-preview-right': { zh: '向右平移', en: 'Pan right' },
  'image-preview-up': { zh: '向上平移', en: 'Pan up' },
  'image-preview-down': { zh: '向下平移', en: 'Pan down' },
  'transcript-image-loading': { zh: '正在加载 {{name}}', en: 'Loading {{name}}' },
  'transcript-image-ready': { zh: '图片 · {{name}}', en: 'Image · {{name}}' },
  'transcript-image-unavailable': { zh: '无法预览 {{name}}', en: 'Cannot preview {{name}}' },
  'transcript-image-message': { zh: '{{count}} 张图片', en: { one: '{{count}} image', other: '{{count}} images' } },
  'input-image-token-stale': { zh: '{{token}} 已失效，发送时不会附带图片', en: '{{token}} is no longer staged; no image will attach' },
  'input-images-staged': { zh: '已附加 {{count}} 张图片', en: { one: 'Attached {{count}} image', other: 'Attached {{count}} images' } },
  'input-images-staged-adapted': { zh: '已附加 {{count}} 张图片 · {{adapted}} 张已适配', en: { one: 'Attached {{count}} image · {{adapted}} adapted', other: 'Attached {{count}} images · {{adapted}} adapted' } },
  'send-failed': { zh: '发送失败 · {{err}}', en: 'Send failed · {{err}}' },
  'input-not-accepted': { zh: '后端没有接受这条消息，请重试或检查会话状态', en: 'The backend did not accept this message; retry or check the session state' },
  'input-refused-held': { zh: '{{reason}}。消息已暂存：按 ↑ 编辑', en: '{{reason}}. The message is held: ↑ to edit' },
  'session-reattached': { zh: '会话服务已恢复，已重新打开这个会话', en: 'The session services are back; this session was reopened' },
  'input-session-disposed': { zh: '这个会话已经结束，/new 开新会话或 /restart 恢复该会话', en: 'This session has ended; /new starts a new one, /restart resumes it' },
  // ── agent team: 用户发给子代理的消息，由父代理转发（模型可见） ──────
  'agent-message-native-envelope': { zh: '请通过 {{tool}} 将下面的消息发送给子代理 {{name}}（id: {{id}}）。不要代替子代理回复。\n\n{{text}}', en: 'Use {{tool}} to send the following message to subagent {{name}} (id: {{id}}). Do not answer on behalf of the subagent.\n\n{{text}}' },
  'agent-message-envelope': {
    zh: '请把下面这条用户消息原样转发给子代理「{{name}}」（目标标识 {{id}}）：使用 SendMessage 工具投递，不要改写内容，也不要代替它作答。转发后简短告知结果即可。\n\n{{text}}',
    en: 'Please relay the following user message verbatim to subagent "{{name}}" (target id {{id}}): deliver it with the SendMessage tool, do not rewrite its content and do not answer on its behalf. Briefly report the outcome afterwards.\n\n{{text}}',
  },
  // ── backends: capability-gated actions and commands ─────────────────
  'session-cleared': { zh: '会话已清屏', en: 'Session cleared' },
  'conversation-reset': { zh: '对话已重置，之前的上下文已清空', en: 'The conversation was reset; the earlier context is gone' },
  'conversation-reset-clear': { zh: '对话已清空，接下来从新的上下文开始', en: 'Conversation cleared; continuing with a fresh context' },
  'conversation-reset-plan': { zh: '退出计划模式时清空了上下文，接下来带着计划从新的上下文开始', en: 'Context cleared on leaving plan mode; continuing from a fresh context with the plan' },
  'conversation-reset-fresh': { zh: '已开新会话来执行计划', en: 'Started a fresh session to carry out the plan' },
  'cost-source-backend': { zh: '内核上报的会话费用', en: 'session cost reported by the kernel' },
  'capability-unavailable-backend': { zh: '当前内核不支持：{{name}}', en: 'Not supported by this kernel: {{name}}' },
  'effort-tier-low': { zh: '低', en: 'Low' },
  'effort-tier-medium': { zh: '中', en: 'Medium' },
  'effort-tier-high': { zh: '高', en: 'High' },
  'effort-tier-xhigh': { zh: '超高', en: 'Extra high' },
  'effort-tier-max': { zh: '最高', en: 'Max' },
  'login-backend-heading': { zh: '{{backend}} 登录状态', en: '{{backend}} sign-in' },
  'login-backend-no-oauth': { zh: '未挂载 dsh-auth 登录服务：只能用内核自己的凭证（环境变量或它自己的登录）', en: 'No dsh-auth sign-in service is mounted: only the kernel\'s own credentials apply (environment or its own login)' },
  'login-backend-oauth-removed': { zh: '已移除 {{provider}} 的 dsh-auth 登录；内核原生登录未修改，已载入令牌需正常重启后停止使用', en: 'Removed the {{provider}} dsh-auth credential; native login is unchanged. Restart normally to stop using already-loaded tokens' },
  'login-backend-oauth-missing': { zh: 'dsh-auth 没有 {{provider}} 的登录可移除；内核原生登录未修改', en: 'No {{provider}} dsh-auth credential to remove; native login is unchanged' },
  'login-backend-reconnected': { zh: '已用新凭证重新连接 {{backend}} 会话', en: 'The {{backend}} session reconnected with the new credential' },
  'login-backend-reconnect-failed': { zh: '用新凭证重新连接失败 · {{err}}', en: 'Reconnecting with the new credential failed · {{err}}' },
  'provider-oauth-unmounted': { zh: 'dsh-auth 未挂载 {{provider}} 登录（在 dsh-auth 配置的 providers 中加入它）', en: 'dsh-auth does not mount the {{provider}} sign-in (add it to the dsh-auth providers config)' },
  'backend-mcp-heading': { zh: 'MCP 服务器（{{n}}）', en: 'MCP servers ({{n}})' },
  'backend-mcp-row': { zh: '  {{name}} · {{status}}{{tools}}', en: '  {{name}} · {{status}}{{tools}}' },
  'backend-mcp-tools': { zh: ' · {{n}} 个工具', en: ' · {{n}} tools' },
  'backend-mcp-none': { zh: '没有配置 MCP 服务器', en: 'No MCP servers configured' },
  'backend-mcp-loading': { zh: '正在读取 MCP 状态，稍后再运行 /mcp', en: 'Reading MCP status; run /mcp again in a moment' },
  'mcp-control-usage': { zh: '用法：/mcp reconnect <服务器> 或 /mcp toggle <服务器> on|off', en: 'Usage: /mcp reconnect <server> or /mcp toggle <server> on|off' },
  'mcp-reconnected': { zh: '已重新连接 MCP 服务器 {{name}}', en: 'Reconnected the MCP server {{name}}' },
  'mcp-enabled': { zh: '已开启 MCP 服务器 {{name}}', en: 'Enabled the MCP server {{name}}' },
  'mcp-disabled': { zh: '已关闭 MCP 服务器 {{name}}', en: 'Disabled the MCP server {{name}}' },
  'backend-mcp-needs-auth': { zh: '需要授权的服务器请在终端运行 claude 后用 /mcp 完成', en: 'For servers that need auth, finish it with /mcp in an interactive `claude`' },
  'context-tokens': { zh: '{{n}} tokens', en: '{{n}} tokens' },
  'status-rate-limit': { zh: '订阅用量 {{usage}}', en: 'Subscription usage {{usage}}' },
  'interrupt-failed': { zh: '打断请求失败：排队消息没有撤回，仍会在下一回合发送；已取消暂存，避免重复发送', en: 'The interrupt request failed: the queued messages were not withdrawn and will still run next turn; they are no longer held, so nothing is sent twice' },
  'interrupt-unconfirmed': { zh: '无法确认排队消息已撤回：它们仍会在下一回合发送，不再暂存', en: 'Could not confirm the queued messages were withdrawn: they will still run next turn and are no longer held' },
  'interrupt-pending': { zh: '中断请求已发出，正在等待回合停止……', en: 'Interrupt requested; waiting for the turn to stop…' },
  'interrupt-stuck': { zh: '中断迟迟没有生效（工具可能没有响应中断）。可用 /restart：它会中断当前回合并尝试重启；若进程无法正常收尾，退出后会打印恢复本会话的命令，并注明排队输入保存在哪里。', en: 'The interrupt is not taking effect (a tool may be ignoring it). Use /restart: it interrupts this turn and tries to restart; if the process cannot shut down cleanly it exits and prints the command that resumes this session and where the queued input is kept.' },
  'cmd-unavailable-backend': { zh: '/{{cmd}} 在 {{backend}} 内核下不可用', en: '/{{cmd}} is not available on the {{backend}} kernel' },
  'export-user-section': { zh: '## 用户', en: '## User' },
  'export-thinking-section': { zh: '## 思考', en: '## Thinking' },
  'export-assistant-section': { zh: '## 助手', en: '## Assistant' },
  'export-tool-section': { zh: '## 工具 · {{name}}', en: '## Tool · {{name}}' },
  'export-result-section': { zh: '### 结果', en: '### Result' },
  'agentsmd-project': { zh: '## 项目', en: '## Project' },
  'agentsmd-project-body': { zh: '（在此描述项目的目标、结构与约定——这份文件会注入给每个 agent 作为工作区上下文。）', en: '(Describe the project\'s goals, structure and conventions here — this file is injected to every agent as workspace context.)' },
  'agentsmd-conventions': { zh: '## 约定', en: '## Conventions' },
  'agentsmd-convention-read': { zh: '- 改动前先阅读相关模块', en: '- Read the relevant modules before making changes' },
  'agentsmd-convention-style': { zh: '- 保持与现有代码风格一致', en: '- Keep consistent with the existing code style' },
  'doctor-api-key': { zh: 'API key: {{state}}', en: 'API key: {{state}}' },
  'doctor-key-configured-env': { zh: '已配置（环境变量）', en: 'configured (environment)' },
  'doctor-key-configured-store': { zh: '已配置（DSH 凭据库）', en: 'configured (DSH credential store)' },
  'doctor-key-missing': { zh: '未配置（环境变量与 DSH 凭据库中都没有 DEEPSEEK_API_KEY）', en: 'not configured (neither DEEPSEEK_API_KEY nor a DSH credential-store ref)' },
  'doctor-model': { zh: '模型: {{model}} · 提供方: {{provider}}', en: 'Model: {{model}} · Provider: {{provider}}' },
  'doctor-cwd': { zh: '工作目录: {{cwd}}', en: 'Working directory: {{cwd}}' },
  'doctor-context-window': { zh: '上下文窗口: {{window}} tokens', en: 'Context window: {{window}} tokens' },
  'doctor-session': { zh: '会话: {{id}}', en: 'Session: {{id}}' },
  'doctor-backend': { zh: '内核: {{label}} ({{id}})', en: 'Kernel: {{label}} ({{id}})' },
  'doctor-config': { zh: '配置: {{candidate}} {{state}}', en: 'Config: {{candidate}} {{state}}' },
  'doctor-config-missing': { zh: '（不存在）', en: '(missing)' },
  'doctor-storage': { zh: '会话存储: {{dir}} {{state}}', en: 'Session storage: {{dir}} {{state}}' },
  'doctor-storage-uninit': { zh: '（未初始化）', en: '(not initialized)' },
  'subagent-not-mounted': { zh: '子代理服务未挂载（leaf 未启用 subagent）', en: 'Subagent service not mounted (leaf has no subagent)' },
  'subagent-none': { zh: '当前会话暂无子代理', en: 'No subagents in the current session' },
  'subagent-resumable': { zh: '可续', en: 'resumable' },
  'subagent-oneshot': { zh: '一次性', en: 'one-shot' },
  'subagent-row': { zh: '{{mode}} {{label}}{{activity}} · {{id}}', en: '{{mode}} {{label}}{{activity}} · {{id}}' },
  'subagent-running': { zh: ' 运行中', en: ' running' },
  'subagent-unknown': { zh: ' 状态未知', en: ' status unknown' },
  'subagent-query-failed': { zh: '查询失败 · {{err}}', en: 'Query failed · {{err}}' },
  'subagent-tools': { zh: '工具', en: 'Tools' },
  'subagent-status-running': { zh: '运行中', en: 'running' },
  'subagent-status-completed': { zh: '已完成', en: 'completed' },
  'subagent-status-failed': { zh: '失败', en: 'failed' },
  'subagent-status-unknown': { zh: '状态未知', en: 'status unknown' },
  'subagent-task-fallback': { zh: '{{kind}} 任务', en: '{{kind}} task' },
  'task-complete-notification': { zh: 'dsh-TUI · 任务已完成', en: 'dsh-TUI · Task complete' },
  'approval-notification': { zh: 'dsh-TUI · 等待授权', en: 'dsh-TUI · Approval needed' },
  'question-notification': { zh: 'dsh-TUI · 等待回答', en: 'dsh-TUI · Waiting for your answer' },
  'plan-review-notification': { zh: 'dsh-TUI · 计划评审', en: 'dsh-TUI · Plan review' },
  'untitled-session': { zh: '未命名会话', en: 'Untitled session' },
  'subagent-background': { zh: '后台', en: 'background' },
  'subagent-interrupt-failed': { zh: '无法停止子代理 {{id}}（已结束或被拒绝）', en: 'Could not stop subagent {{id}} (already finished or refused)' },
  'agent-preset-switched': { zh: 'Agent preset 已切换：{{preset}}', en: 'Agent preset switched: {{preset}}' },
  'context-low-warning': { zh: '上下文即将耗尽（剩余 {{percent}}%）· 运行 /clear 或新建会话', en: 'Context low ({{percent}}% remaining) · Run /clear or start a new session' },
  'rewind-unavailable': { zh: '回退不可用——会话服务未加载', en: 'Rewind unavailable — session services not loaded' },
  'rewind-settling': { zh: '无法回退——回合仍在收尾，请稍候再试', en: 'Cannot rewind — the turn is still settling, try again in a moment' },
  'rewind-fork-failed': { zh: '无法回退到该处 · {{err}}', en: 'Cannot rewind to this point · {{err}}' },
  'rewind-create-failed': { zh: '回退失败——无法创建替代会话', en: 'Rewind failed — could not create the replacement session' },
  'rewind-attach-failed': { zh: '已回退，但工作区挂载失败 · {{err}}', en: 'Session rewound, but workspace attachment failed · {{err}}' },
  'rewind-no-persistence': { zh: '回退不可用——持久化服务未加载', en: 'Rewind unavailable — session persistence not loaded' },
  'rewind-load-failed': { zh: '无法读取该会话日志 · {{err}}', en: 'Could not read that session log · {{err}}' },
  'rewind-noop': { zh: '该点之后没有可回退的内容', en: 'Nothing to rewind past this point' },
  'rewind-while-working': { zh: '回合运行中，无法回退', en: 'Cannot rewind while a turn is running' },
  'rewind-unanchored': { zh: '这条消息没有可回退的锚点', en: 'This message has no rewind anchor' },
  'rewind-files-count': { zh: '{{n}} 个文件', en: '{{n}} file(s)' },
  'rewind-files-restored': { zh: '已恢复文件 · {{summary}}', en: 'Files restored · {{summary}}' },
  'session-switch-input-parked': { zh: '还有输入未送达当前会话（{{input}}），送达后再切换', en: 'An input is still on its way to this session ({{input}}); switch once it has been delivered' },
  'rewind-conversation-failed': { zh: '文件已恢复，但会话回退失败 · {{err}}', en: 'Files restored, but the conversation rewind failed · {{err}}' },
  'rewind-fork-kept': { zh: '回退副本已保存但未能切换过去；可用此命令进入：{{command}}', en: 'The rewound copy is saved but could not be opened here; enter it with: {{command}}' },
  'rewind-mode-both': { zh: '回退会话并恢复文件', en: 'Rewind conversation and restore files' },
  'rewind-mode-files': { zh: '仅恢复文件（会话不变）', en: 'Restore files only (conversation unchanged)' },
  'session-archive-failed': { zh: '归档会话失败 · {{err}}', en: 'Archiving the session failed · {{err}}' },
  'session-delete-failed': { zh: '删除会话失败 · {{err}}', en: 'Deleting the session failed · {{err}}' },
  'session-delete-occupied': { zh: '该会话正被其他 TUI 终端占用（进程 {{pid}}），无法删除', en: 'Another TUI terminal holds this session (pid {{pid}}); cannot delete' },
  'session-delete-owned': { zh: '会话仍被其他进程或活动写入持有，无法删除', en: 'The session is still held by another process or an active writer and cannot be deleted' },
  'session-delete-origin': { zh: '子代理会话只能随其创建者一起删除', en: 'A subagent session can only be deleted together with the session that created it' },
  'session-delete-release-timeout': { zh: '会话未能及时释放（仍有运行中的工作），删除已取消，请稍后重试', en: 'The session did not release in time (work is still running); deletion was cancelled, retry later' },
  'session-delete-unsupported': { zh: '当前会话存储后端不支持永久删除', en: 'The current session storage backend does not support permanent deletion' },
  'session-delete-unknown': { zh: '会话不存在或已被删除', en: 'The session does not exist or was already deleted' },
  'rewind-session-changed': { zh: '会话已切换，回退已放弃', en: 'The session changed; the rewind was dropped' },
  'tree-unavailable': { zh: '会话树不可用——持久化服务未加载', en: 'Session tree unavailable — session persistence not loaded' },
  'fork-unavailable': { zh: '分叉不可用——会话服务未加载', en: 'Fork unavailable — session services not loaded' },
  'fork-while-working': { zh: '回合运行中，无法分叉会话', en: 'Cannot fork while a turn is running' },
  'fork-failed': { zh: '分叉失败 · {{err}}', en: 'Fork failed · {{err}}' },
  'fork-create-failed': { zh: '分叉失败——无法创建分叉会话', en: 'Fork failed — could not create the forked session' },
  'fork-attach-failed': { zh: '已分叉，但工作区挂载失败 · {{err}}', en: 'Session forked, but workspace attachment failed · {{err}}' },
  'fork-done': {
    zh: '已分叉（{{id}}）——仍在原会话中\n新进程进入分叉：{{command}}',
    en: 'Forked ({{id}}) — still in the original session\nEnter the fork in a new process: {{command}}',
  },
  // A fork of a session that holds no conversation keeps NO log until its own
  // first real event (the fresh-session deferral), so there is no artifact a
  // resume command could enter. This notice says that instead of printing a
  // command that cannot work yet.
  'fork-done-unstored': {
    zh: '已分叉（{{id}}）——仍在原会话中\n源会话还没有内容，分叉副本没有日志可恢复',
    en: 'Forked ({{id}}) — still in the original session\nThe source session has no content yet, so the fork has no log to resume',
  },
  // ── /tree screen (session family tree) ─────────────────────────────────
  'tree-title': { zh: '会话树', en: 'Session tree' },
  'tree-sessions': { zh: '会话', en: 'sessions' },
  'tree-loading': { zh: '正在加载会话树…', en: 'Loading the session tree…' },
  'tree-rewinding': { zh: '正在分叉并切换…', en: 'Forking and switching…' },
  'tree-empty': { zh: '没有可显示的条目', en: 'No entries to show' },
  'tree-truncated': { zh: '已截断', en: 'truncated' },
  'tree-search': { zh: '输入即搜索…', en: 'Type to search…' },
  'tree-filter-default': { zh: '默认', en: 'default' },
  'tree-filter-no-tools': { zh: '无工具', en: 'no tools' },
  'tree-filter-user-only': { zh: '仅用户', en: 'user only' },
  'tree-filter-all': { zh: '全部', en: 'all' },
  'tree-kind-user': { zh: '用户消息', en: 'user message' },
  'tree-kind-assistant': { zh: '助手回复', en: 'assistant message' },
  'tree-kind-tool': { zh: '工具调用', en: 'tool call' },
  'tree-kind-compact': { zh: '压缩检查点', en: 'compaction' },
  'tree-kind-interrupt': { zh: '中断', en: 'interrupt' },
  'tree-kind-notice': { zh: '通知', en: 'notice' },
  'tree-empty-fork': { zh: '（空分叉）', en: '(empty fork)' },
  'tree-unreadable': { zh: '（日志无法读取）', en: '(unreadable log)' },
  'tree-unloaded': { zh: '（超出预算未加载）', en: '(not loaded — over budget)' },
  'tree-first-message': { zh: '不能回退到第一条消息之前', en: 'Cannot rewind past the very first message' },
  'tree-adopt-live': { zh: '当前会话就在这条分支上', en: 'The live session is already on this branch' },
  'tree-adopt-unavailable': { zh: '该分支无法整体切换（未加载到末端）', en: 'Cannot adopt this branch (its tip was not loaded)' },
  'tree-menu-rewind': { zh: '回退到这里', en: 'Rewind here' },
  'tree-menu-rewind-detail': { zh: '丢弃该轮对话，提示词回到输入框', en: 'Drops that turn; its prompt returns to the input' },
  'tree-menu-fork': { zh: '从这分叉', en: 'Fork here' },
  'tree-menu-fork-detail': { zh: '保留这条消息，从这里开新分支', en: 'Keeps this entry and branches here' },
  'tree-menu-adopt': { zh: '切换到该分支', en: 'Adopt this branch' },
  'tree-menu-adopt-detail': { zh: '保留整条分支并切换过去', en: 'Switches to the whole branch, content kept' },
  'tree-menu-cancel': { zh: '取消', en: 'Cancel' },
  'tree-confirm-rewind': { zh: '回退到「{{text}}」？', en: 'Rewind to "{{text}}"?' },
  'tree-confirm-drop': { zh: '回退到「{{text}}」？该轮 {{n}} 条消息将丢弃', en: 'Rewind to "{{text}}"? Drops that turn ({{n}} entries)' },
  'tree-confirm-adopt': { zh: '切换到「{{text}}」所在分支？', en: 'Switch to the branch of "{{text}}"?' },
  'tree-confirm-drops-branch': { zh: '注意：该分支的全部内容都在这一轮里，回退后将看不到它们', en: 'Heads-up: this branch\u2019s whole content is that one turn — it disappears from the fork' },
  'tree-hint': {
    zh: '**Enter** 菜单 · **{{mod}}F** 从这分叉 · **{{mod}}B** 切到分支 · **{{mod}}O** 过滤 · 点击行出菜单 · 输入搜索 · Esc 退出',
    en: '**Enter** menu · **{{mod}}F** fork here · **{{mod}}B** adopt branch · **{{mod}}O** filter · click a row for the menu · type to search · Esc exits',
  },
  'tree-hint-short': { zh: '**Enter** 菜单 · 点击行出菜单 · Esc 退出', en: '**Enter** menu · click a row · Esc exits' },
  'tree-hint-menu': { zh: '**↑↓** 选择 · **Enter** 执行 · 首字母直达 · Esc 返回', en: '**↑↓** move · **Enter** run · letter keys jump · Esc back' },
  'tree-hint-confirm': { zh: '**Enter** 确认 · Esc 取消', en: '**Enter** to confirm · Esc to cancel' },
  'tree-refused': { zh: '操作未执行（原因已记录到会话通知）', en: 'Not executed — the reason was notified to the conversation' },
  'tree-rewind-failed': { zh: '操作失败 · {{message}}', en: 'Action failed · {{message}}' },
  'tree-rewound': { zh: '已回退——编辑后重新发送', en: 'Earlier turn restored — edit your message to continue' },
  'tree-forked': { zh: '已从此处分叉', en: 'Forked from this point' },
  'tree-adopted': { zh: '已切换到该分支', en: 'Switched to that branch' },
  'tree-preview-title': { zh: '预览', en: 'Preview' },
  'tree-branch-live': { zh: '当前会话', en: 'live session' },
  'resume-while-working': { zh: '回合运行中，无法恢复会话', en: 'Cannot resume while a turn is running' },
  'resume-unavailable': { zh: '恢复不可用——agents 服务未加载', en: 'Resume unavailable — agents service not loaded' },
  'resume-session-occupied': { zh: '该会话正被其他 TUI 终端占用（进程 {{pid}}），无法进入', en: 'Another TUI terminal holds this session (pid {{pid}}); cannot enter' },
  'resume-mount-busy': { zh: '无法确认该会话是否被其他终端占用（占用检查正忙），请稍后重试', en: 'Could not confirm whether another terminal holds this session (the occupancy check is busy); retry in a moment' },
  'resume-mount-unavailable': { zh: '无法验证该会话的占用状态 · {{detail}}', en: 'Could not verify this session\'s occupancy · {{detail}}' },
  // 损坏账本的出口：只在拒绝句自称 `damaged` 时追加，所以它必须读起来像"针对那个文件"的
  // 建议，而不是通用下一步。
  //
  // 长度由屏幕决定，不由作者决定：通知上限三行，而 120 列终端上实际换行宽度只有 80 列，
  // 再长就会被裁。因此动作（删除 / remove）与前提（其他 / no other）必须挺过裁切，只有
  // 末尾"会自动重建"这句安心话可以让位；`.lock` 同理不再在这里点名 —— 屏幕上放不下，
  // 点名它的是 CLI 的 `--resume` 拒绝句。
  'resume-mount-ledger-repair': { zh: '该文件已损坏：无其他 dsh-tui 运行时删除它，会自动重建', en: 'Damaged: remove it with no other TUI running (it rebuilds)' },
  'session-mount-occupied-short': { zh: '占用 pid {{pid}}', en: 'held by pid {{pid}}' },
  'resume-failed': { zh: '恢复失败 · {{err}}', en: 'Resume failed · {{err}}' },
  'resume-owned-elsewhere': { zh: '另一个 DSH 进程正在写入此会话。请先在该进程（如 dsh web）释放会话，再重试恢复；不要删除会话或锁文件。', en: 'Another DSH process is writing this session. Release it in that process (for example, dsh web), then retry resume. Do not delete the session or lock files.' },
  'resume-attach-failed': { zh: '已恢复会话，但工作区挂载失败 · {{err}}', en: 'Session resumed, but workspace attachment failed · {{err}}' },
  'resume-session-changed': { zh: '会话已切换，恢复已放弃', en: 'The session changed; the resume was dropped' },
  'new-session-while-working': { zh: '回合运行中，无法新建会话', en: 'Cannot start a new session while a turn is running' },
  'new-session-unavailable': { zh: '新建会话不可用——agents 服务未加载', en: 'New session unavailable — agents service not loaded' },
  'new-session-failed': { zh: '新建会话失败 · {{err}}', en: 'New session failed · {{err}}' },
  // ── startup phase (`ChannelUi.ready === false`) ──
  'startup-not-ready': { zh: '{{backend}} 还在启动——就绪后按 Enter 发送', en: '{{backend}} is still starting — press Enter to send once it is ready' },
  'startup-open-failed': { zh: '{{backend}} 会话没能打开：{{err}}', en: '{{backend}} session failed to open: {{err}}' },
  'startup-open-failed-hint': { zh: '/new 重试 · /kernel 切换内核 · /quit 退出', en: '/new to retry · /kernel to switch kernel · /quit to exit' },
  'startup-compose-failed-hint': { zh: 'DSH 没能启动 · /kernel 切换内核 · /quit 退出', en: 'DSH did not start · /kernel to switch kernel · /quit to exit' },
  'startup-compose-failed-hint-log': { zh: '启动日志：{{path}} · /kernel 切换内核 · /quit 退出', en: 'Startup log: {{path}} · /kernel to switch kernel · /quit to exit' },
  // Leads with both exits: the notice row truncates from the right, and the
  // package name is the only variable-length part.
  'startup-host-row-disabled-hint': { zh: '/kernel · /quit · 让 {{pkg}} 与 dsh 对齐', en: '/kernel · /quit · align {{pkg}} with dsh' },
  'status-starting': { zh: '正在启动 {{backend}}…', en: 'Starting {{backend}}…' },
  'host-dsh-unavailable': { zh: '没有用上已安装的 dsh：{{reason}}', en: 'Not using the installed dsh: {{reason}}' },
  'resume-raced': { zh: '会话打开期间当前会话开始了新的回合，已取消恢复；该回合在当前会话中继续', en: 'The current session started a turn while the other one was opening — the resume was cancelled; the turn continues here' },
  'new-session-raced': { zh: '新会话打开期间当前会话开始了新的回合，已取消 /new；该回合在当前会话中继续', en: 'The current session started a turn while the new one was opening — /new was cancelled; the turn continues here' },
  'new-session-attach-failed': { zh: '会话已创建，但工作区挂载失败 · {{err}}', en: 'Session created, but workspace attachment failed · {{err}}' },
  'model-switch-while-working': { zh: '回合运行中，无法切换模型', en: 'Cannot switch models while a turn is running' },
  'model-switch-legacy-unavailable': { zh: '同会话切换模型需要 DSH >= 0.1.2-alpha.3，请先升级 DSH', en: 'Switching models within a session requires DSH >= 0.1.2-alpha.3; upgrade DSH first' },
  'model-switch-failed': { zh: '模型切换失败 · {{err}}', en: 'Model switch failed · {{err}}' },
  'model-usage': { zh: '用法：/model <provider/model>（如 deepseek/deepseek-flash）', en: 'Usage: /model <provider/model> (e.g. deepseek/deepseek-flash)' },
  'model-unknown': { zh: '未知模型「{{spec}}」· /model 查看全部', en: 'Unknown model "{{spec}}" · /model to view all' },
  'compact-unavailable': { zh: '压缩不可用——当前 leaf 没有压缩服务', en: 'Compaction unavailable · no compaction service in this leaf' },
  'compact-while-working': { zh: '回合运行中，无法压缩会话', en: 'Cannot compact while a turn is running' },
  'compact-working': { zh: '正在压缩会话…', en: 'Summarizing earlier turns…' },
  'compact-done': { zh: '会话已压缩', en: 'Session summary is ready' },
  'compact-nothing': { zh: '没有可压缩的内容', en: 'Nothing to compact' },
  'compact-failed': { zh: '压缩失败 · {{err}}', en: 'Compaction failed · {{err}}' },
  'compact-flush-failed': {
    zh: '压缩已生效，但落盘检查失败——历史已由摘要替代，请留意会话状态',
    en: 'Compaction took effect, but its durability flush failed — history is now the summary',
  },
  'compact-cancelled-switch': {
    zh: '压缩进行中，已取消并切换会话',
    en: 'In-flight compaction cancelled for the session switch',
  },
  // 压缩状态行（prompt 上方的 spinner 槽位）。压缩只暴露两个可观测阶段：
  // 首块输出前是在重放上下文（无可计数），之后才有生成量。
  'compact-phase-prefill': { zh: '读取上下文…', en: 'reading context…' },
  'compact-esc-cancel': { zh: 'Esc 取消', en: 'Esc cancels' },
  'compact-cancelled': { zh: '压缩已取消', en: 'Compaction cancelled' },
  // 回合进行中的自动压缩：工作 spinner 上的后缀（只此一词，别抢行）。
  'compact-badge': { zh: '压缩中', en: 'compacting' },
  // ── 能力事实（dsh-adapter/channel/capabilities.ts）───────────────────
  // 命令在「当前 agent 组合」下没有任何实现路径时，入口要先说清原因，
  // 而不是看起来可用、按下去才报一句没有服务。
  'capability-unavailable': {
    zh: '/{{name}} 在当前 agent 预设下不可用：{{reason}}',
    en: '/{{name}} is unavailable under the active agent preset: {{reason}}',
  },
  'capability-reason-no-compaction': {
    zh: '该预设没有挂载压缩服务，也没有注册 /compact 命令',
    en: 'the preset provides neither a compaction service nor a /compact command',
  },
  'capability-reason-no-plan-command': {
    zh: '该预设没有注册 /plan 命令（内核「极简模式」预设不含 plan-mode）',
    en: 'the preset registers no /plan command (the kernel Minimal preset omits plan mode)',
  },
  // 进入/恢复一个缺能力的预设时的一次性告知：只讲用户会遇到的后果。
  'capability-gap-compaction': {
    zh: '当前 agent 预设没有压缩：长会话可能撞上下文上限，届时只能新开会话',
    en: 'The active agent preset has no compaction: a long session can hit the context limit and has to be restarted',
  },
  'capability-gap-pruner': {
    zh: '当前 agent 预设不剪枝工具结果：超长工具输出会整段留在上下文里',
    en: 'The active agent preset does not prune tool results: oversized tool output stays in the context in full',
  },
  'capability-gap-compaction-pruner': {
    zh: '当前 agent 预设既没有压缩也不剪枝工具结果：长会话可能撞上下文上限，超长工具输出也会整段留在上下文里',
    en: 'The active agent preset has neither compaction nor tool-result pruning: a long session can hit the context limit, and oversized tool output stays in the context in full',
  },
  'turn-failed': { zh: '回合出错{{detail}}', en: 'Turn error{{detail}}' },

  // ── dsh-adapter/promptDebug.ts（/debug-prompt 成功提示）─────────────
  // 快照 0600 落在会话工作区根，与 export-saved 同一句清理提醒。
  'prompt-debug-saved': {
    zh: '已写入 {{count}} 条最终 LLM 请求快照到 {{file}}。快照含敏感会话与提示词数据；文件位于当前工作区，若工作区在同步/共享目录请注意清理。',
    en: {
      one: 'Wrote 1 final LLM request snapshot to {{file}}. It contains sensitive conversation and prompt data, and lives in the current workspace — clean it up promptly if the workspace is synced or shared.',
      other: 'Wrote {{count}} final LLM request snapshots to {{file}}. It contains sensitive conversation and prompt data, and lives in the current workspace — clean it up promptly if the workspace is synced or shared.',
    },
  },

  // ── questions.ts ─────────────────────────────────────────────────────
  'questionnaire-answered': { zh: '📋 问卷已答 · {{total}} 题', en: '📋 Questionnaire answered · {{total}} questions' },

  // ── utils/loaded-context.ts ─────────────────────────────────────────
  'command-output-truncated': { zh: '…（命令输出已截断：最多 200 行、65536 个 UTF-16 码元、每行 4000 显示单元）', en: '… (command output truncated: 200 lines, 65536 UTF-16 code units, 4000 cells per line)' },
  'command-output-title': { zh: '命令输出', en: 'Command output' },
  'context-truncated': { zh: '…（已截断）', en: '… (truncated)' },
  'context-sections': { zh: '系统提示词 {{n}} 段', en: 'System prompt {{n}} sections' },
  'context-files': { zh: '工作区指令 ×{{n}}', en: 'Workspace instructions ×{{n}}' },
  'context-runtime': { zh: '运行时上下文 {{n}} 项', en: 'Runtime context {{n}} items' },
  'context-skills': { zh: '技能 {{n}}', en: 'Skills {{n}}' },
  'context-tools': { zh: '工具 {{n}}', en: 'Tools {{n}}' },

  // ── screens/Chat.tsx ────────────────────────────────────────────────
  'skill-unavailable': { zh: '技能 {{name}} 已不可用或未开放用户直调', en: 'Skill {{name}} is gone or not user-invocable' },
  'skill-command-attachment-unsupported': { zh: '技能 {{name}} 无法接收此附件', en: 'Skill {{name}} cannot accept this attachment' },
  // Required by the command descriptor shape (a non-empty hint). Skill rows
  // never render it as a tag: their description is the palette text.
  'skill-command-input-hint': { zh: '技能输入', en: 'skill input' },
  'context-loaded': { zh: '已加载上下文', en: 'Context loaded' },
  'context-panel-expand': { zh: ' 展开', en: ' to expand' },
  'context-panel-collapse': { zh: ' 折叠', en: ' to collapse' },
  'copied-chars': { zh: '已复制 {{n}} 个字符', en: 'Copied {{n}} characters' },
  'copy-refused-stale': { zh: '选区内容已变化，已取消复制', en: 'Content under the selection changed; copy cancelled' },
  'copy-usage': { zh: '用法：/copy [N]（N = 倒数第 N 条回复，默认 1；如 /copy 2）', en: 'Usage: /copy [N] (N = Nth-latest reply, default 1; e.g. /copy 2)' },
  'copy-no-reply': { zh: '没有可复制的助手回复', en: 'No assistant reply to copy' },
  'copy-out-of-range': { zh: '只有 {{count}} 条可复制的回复', en: { one: 'Only {{count}} reply available', other: 'Only {{count}} replies available' } },
  'copy-streaming': { zh: '回复仍在生成，完成后再复制', en: 'The reply is still streaming; copy after it finishes' },
  'copy-folded': { zh: '该回复已折叠且无法从会话记录恢复，请用 /export', en: 'That reply is folded and could not be restored; use /export' },
  'copy-restore-failed': { zh: '读取完整回复失败：{{err}}', en: 'Could not read the full reply: {{err}}' },
  'migrate-failed': { zh: '{{n}} 个源导入失败，详见输出', en: '{{n}} source(s) failed — see the output' },
  'migrate-spawn-failed': { zh: '无法启动迁移子进程（找不到本包 bin）', en: 'Could not start the migration child process (package bin not found)' },
  'migrate-child-timeout': { zh: '（子进程超过 {{minutes}} 分钟未结束，已终止）', en: '(the child ran past {{minutes}} minutes and was terminated)' },
  'migrate-usage': { zh: '一次只能迁移一个源：/migrate <agent> [--dry-run]', en: 'One source per run: /migrate <agent> [--dry-run]' },
  'migrate-dry-run-needs-source': { zh: '请指明要预览的源：/migrate <agent> --dry-run', en: 'Name the source to preview: /migrate <agent> --dry-run' },
  'picker-title-migrate': { zh: '迁移哪个代理的对话？', en: 'Import conversations from which agent?' },
  'migrate-picker-empty': { zh: '没有可用的迁移源', en: 'No migration sources available' },
  'migrate-picker-scanning': { zh: '正在扫描各源…', en: 'Scanning sources…' },
  'migrate-picker-recent': { zh: '{{minutes}} 分钟前刚活动过', en: 'active {{minutes}} min ago' },
  'migrate-picker-cold': { zh: '最近未活动', en: 'not active recently' },
  'migrate-picker-count': { zh: '{{n}} 个会话文件', en: '{{n}} session files' },
  'migrate-hint-notify': { zh: '刚刚从 {{agent}} 过来？/migrate 来快速迁移', en: 'Just came from {{agent}}? /migrate imports it quickly' },
  'migrate-picker-hint': { zh: '空格 勾选 · a 全选/全不选 · Enter 确认 · Esc 关闭', en: 'Space toggle · a all/none · Enter confirm · Esc close' },
  'migrate-confirm-title': { zh: '确认导入', en: 'Confirm import' },
  'migrate-confirm-line': { zh: '{{label}}：将导入 {{n}} 个会话文件', en: '{{label}}: {{n}} session files to import' },
  'migrate-confirm-note': { zh: '已存在的自动跳过，可重复执行', en: 'Existing sessions are skipped automatically; safe to re-run' },
  'migrate-confirm-actions': { zh: 'Enter 导入 · d 干跑预览 · Esc 返回选择', en: 'Enter import · d dry-run · Esc back' },
  'migrate-importing-source': { zh: '正在导入 {{label}}（{{i}}/{{n}}）…', en: 'Importing {{label}} ({{i}}/{{n}})…' },
  'migrate-previewing-source': { zh: '正在预览 {{label}}（{{i}}/{{n}}）…', en: 'Previewing {{label}} ({{i}}/{{n}})…' },
  'migrate-source-done': { zh: '{{label}}：导入 {{imported}} · 已存在 {{existing}}', en: '{{label}}: imported {{imported}} · already present {{existing}}' },
  'migrate-all-done': { zh: '迁移完成（{{n}} 个源）', en: 'Migration finished ({{n}} source(s))' },
  'migrate-all-previewed': { zh: '预览完成（{{n}} 个源，未写入）', en: 'Preview finished ({{n}} source(s), nothing written)' },
  'migrate-unknown-agent': { zh: '未知迁移源 {{agent}}，可用源见 /migrate', en: 'Unknown migration source {{agent}}; see /migrate for the list' },
  'activity-current-preset': { zh: '当前预设  {{name}}', en: 'Current preset  {{name}}' },
  'activity-switch-hint': { zh: '切换      /activity（选择器）或 /activity frames <名>', en: 'Switch      /activity (picker) or /activity frames <name>' },
  'activity-persist-hint': { zh: '持久化    ~/.dsh-tui/working-activity.json（重启后仍生效）', en: 'Persisted    ~/.dsh-tui/working-activity.json (survives restart)' },
  'activity-current-direct': { zh: '当前预设：{{name}} · /activity frames <名> 直接切换：', en: 'Current preset: {{name}} · /activity frames <name> to switch directly:' },
  'activity-random-each': { zh: '每次随机', en: 'random each time' },
  'activity-current-marker': { zh: '  ← 当前', en: '  ← current' },
  'activity-usage': { zh: '用法：/activity | /activity frames <名> | /activity status', en: 'Usage: /activity | /activity frames <name> | /activity status' },
  'preset-current': { zh: '当前 preset  {{name}}', en: 'Current preset  {{name}}' },
  'preset-roster-missing': { zh: '（未挂载名册）', en: '(roster not mounted)' },
  'preset-switch-hint': { zh: '切换        /preset（选择器）或 /preset <id>', en: 'Switch        /preset (picker) or /preset <id>' },
  'preset-persist-hint': { zh: '持久化      ~/.dsh-tui/agent-preset.json（重启后仍生效；cordis.yml preset 优先）', en: 'Persisted      ~/.dsh-tui/agent-preset.json (survives restart; cordis.yml preset wins)' },
  'preset-lock-hint': { zh: '锁定规则    已开始的会话不可切换（官方 blank-only 规则）', en: 'Lock rule     started sessions cannot switch (official blank-only rule)' },
  'preset-roster-unmounted': { zh: '当前组合未挂载 agent-presets 名册（preset 不可用）', en: 'The agent-presets roster is not mounted (presets unavailable)' },
  'theme-current': { zh: '当前主题  {{name}}', en: 'Current theme  {{name}}' },
  'theme-switch-hint': { zh: '切换      /theme（选择器）或 /theme <名字>', en: 'Switch      /theme (picker) or /theme <name>' },
  'theme-persist-hint': { zh: '持久化    ~/.dsh-tui/theme.json（重启后仍生效；DSH_TUI_THEME 优先）', en: 'Persisted    ~/.dsh-tui/theme.json (survives restart; DSH_TUI_THEME wins)' },
  'theme-custom-hint': { zh: '自定义    静态 ~/.dsh-tui/themes/<名字>.json（插件也可提供运行时主题；见 README「自定义主题」）', en: 'Custom      static ~/.dsh-tui/themes/<name>.json (plugins may also provide runtime themes; see README "Custom themes")' },
  'theme-auto-resolved': { zh: '自动解析  当前为 {{name}}（跟随终端背景）', en: 'Auto-resolved  currently {{name}} (follows terminal background)' },
  'theme-switched-saved': { zh: '主题已切换：{{name}}（已保存）', en: 'Theme switched: {{name}} (saved)' },
  'theme-unknown': { zh: '未知主题「{{name}}」· /theme 查看全部', en: 'Unknown theme "{{name}}" · /theme to view all' },
  'status-model': { zh: '模型   {{model}}', en: 'Model   {{model}}' },
  'status-working': { zh: '工作中', en: 'working' },
  'status-idle': { zh: '空闲', en: 'idle' },
  'program-status-approval': { zh: '等待授权：{{tool}}', en: 'Approval needed: {{tool}}' },
  'program-status-question': { zh: '等待回答：{{question}}', en: 'Waiting for your answer: {{question}}' },
  'program-status-dialog': { zh: '等待输入：{{title}}', en: 'Waiting for input: {{title}}' },
  'status-state': { zh: '状态   {{state}}', en: 'Status   {{state}}' },
  'status-session': { zh: '会话   {{id}}', en: 'Session   {{id}}' },
  'status-dir': { zh: '目录   {{cwd}}', en: 'Directory   {{cwd}}' },
  'workspace-picker-title': { zh: '工作区', en: 'Workspace' },
  'workspace-picker-hint': { zh: '**Enter** 切换并新建会话 · Esc 退出 · 也可输入 /workspace open <路径或 URI>', en: '**Enter** switch and start a new session · Esc to exit · or type /workspace open <path-or-URI>' },
  'workspace-none': { zh: '没有可用工作区', en: 'No workspaces available' },
  'workspace-list-failed': { zh: '读取工作区失败 · {{err}}', en: 'Failed to list workspaces · {{err}}' },
  'workspace-uri-invalid': { zh: '无法解析工作区目标：{{uri}}', en: 'Cannot resolve workspace target: {{uri}}' },
  'workspace-uri-failed': { zh: '加载工作区失败 · {{err}}', en: 'Failed to load workspace · {{err}}' },
  'workspace-switch-working': { zh: 'Agent 运行中，无法切换工作区', en: 'Cannot switch workspaces while the agent is running' },
  'workspace-open-invalid': { zh: '无法打开工作区：{{target}} 不是存在的目录', en: 'Cannot open workspace: {{target}} is not an existing directory' },
  'workspace-switched': { zh: '已切换工作区：{{target}}', en: 'Workspace switched: {{target}}' },
  'workspace-flow-hint': { zh: '**Enter** 选择 · Esc 退出', en: '**Enter** select · Esc to exit' },
  'workspace-flow-edit-hint': { zh: '**Enter** 选择当前目录 · Tab 手动输入路径 · Esc 退出', en: '**Enter** select current directory · Tab enter a path · Esc to exit' },
  'workspace-flow-input-hint': { zh: '输入绝对路径 · **Enter** 读取目录 · Esc 返回', en: 'Enter an absolute path · **Enter** load directory · Esc back' },
  'workspace-flow-input-empty': { zh: '目录路径不能为空', en: 'Directory path cannot be empty' },
  'workspace-flow-loading': { zh: '正在连接并读取目录… · Esc 关闭', en: 'Connecting and loading directories… · Esc to close' },
  'workspace-menu-title': { zh: 'Workspace 操作', en: 'Workspace actions' },
  'workspace-menu-resume-desc': { zh: '切换到另一个工作区', en: 'Switch to another workspace' },
  'workspace-menu-dirs-desc': { zh: '查看当前工作区的目录与可用状态', en: 'Show this workspace\'s folders and availability' },
  'workspace-menu-add-dir-desc': { zh: '向当前工作区追加目录（需输入路径）', en: 'Add a folder to this workspace (needs a path)' },
  'workspace-menu-remove-dir-desc': { zh: '移除当前工作区的附加目录（需输入路径）', en: 'Remove an additional folder (needs a path)' },
  'workspace-menu-rename-desc': { zh: '重命名当前工作区（需输入名称）', en: 'Rename the current workspace (needs a name)' },
  'workspace-menu-open-desc': { zh: '打开路径或工作区 URI（需输入路径）', en: 'Open a path or workspace URI (needs a path)' },
  'workspace-open-usage': { zh: '用法：/workspace open <路径或 URI>', en: 'Usage: /workspace open <path-or-URI>' },
  'workspace-rename-usage': { zh: '用法：/workspace rename <名称>', en: 'Usage: /workspace rename <name>' },
  'workspace-dirs-unsupported': {
    zh: '当前宿主不支持工作区多目录（需要 DSH 0.4.0+ 的 workspace environments）',
    en: 'Workspace folders are not supported by this host (requires DSH 0.4.0+ workspace environments)',
  },
  'workspace-dirs-not-found': { zh: '当前目录没有登记为工作区：{{target}}', en: 'The current folder is not a registered workspace: {{target}}' },
  'workspace-dirs-report-workspace': { zh: '工作区：{{title}}（{{path}}）', en: 'Workspace: {{title}} ({{path}})' },
  'workspace-dirs-failed': { zh: '更新工作区目录失败 · {{err}}', en: 'Failed to update workspace folders · {{err}}' },
  'workspace-dirs-add-usage': { zh: '用法：/workspace add-dir <路径>', en: 'Usage: /workspace add-dir <path>' },
  'workspace-dirs-add-done': { zh: '已添加目录：{{dir}}（下一轮生效）', en: 'Added folder: {{dir}} (applies from the next turn)' },
  'workspace-dirs-remove-usage': { zh: '用法：/workspace remove-dir <路径>', en: 'Usage: /workspace remove-dir <path>' },
  'workspace-dirs-remove-main': {
    zh: '不能移除主目录；请先在 /home 的「管理目录」中把其他目录设为主目录',
    en: 'Cannot remove the main folder; make another folder main in /home → Manage folders first',
  },
  'workspace-dirs-remove-not-found': { zh: '目录不在当前工作区中：{{dir}}', en: 'Not a folder of this workspace: {{dir}}' },
  'workspace-dirs-remove-done': { zh: '已移除目录：{{dir}}（下一轮生效）', en: 'Removed folder: {{dir}} (applies from the next turn)' },
  'workspace-extras-ignored': {
    zh: '当前宿主不支持工作区附加目录，已忽略：{{dirs}}（主目录仍作为工作目录生效）',
    en: 'Additional workspace folders are not supported by this host; ignored: {{dirs}} (the main folder still applies)',
  },
  'workspace-extras-sync-failed': {
    zh: '同步工作区附加目录失败，已保留会话归属：{{dirs}} · {{err}}',
    en: 'Failed to sync additional workspace folders (session ownership kept): {{dirs}} · {{err}}',
  },
  'workspace-extras-invalid-env': { zh: '工作区附加目录环境变量无效：{{err}}', en: 'Invalid additional workspace folders environment: {{err}}' },
  'workspace-extras-no-main': { zh: '未指定主工作目录，已忽略附加目录：{{dirs}}', en: 'No main workspace target; ignored additional folders: {{dirs}}' },
  'workspace-command-unknown': { zh: '未知的 workspace 子命令：{{command}}', en: 'Unknown workspace subcommand: {{command}}' },
  'workspace-command-empty': { zh: '该 workspace 操作没有可选目标', en: 'This workspace action has no available targets' },
  'workspace-command-failed': { zh: 'workspace 操作失败 · {{err}}', en: 'Workspace action failed · {{err}}' },
  'workspace-renamed': { zh: '工作区已重命名：{{title}}', en: 'Workspace renamed: {{title}}' },
  'workspace-rename-failed': { zh: '工作区重命名失败 · {{err}}', en: 'Failed to rename workspace · {{err}}' },
  'workspace-removed': { zh: '已从工作区列表移除：{{target}}（会话与目录保留）', en: 'Removed from the workspace list: {{target}} (sessions and directory kept)' },
  'workspace-remove-unknown': { zh: '工作区列表中没有：{{target}}', en: 'Not in the workspace list: {{target}}' },
  'workspace-remove-failed': { zh: '移除工作区失败 · {{err}}', en: 'Failed to remove the workspace · {{err}}' },
  // ── 工作区栏与菜单（screens/SessionSupervisor.tsx + HomeWorkspaceRow）──
  'home-section-workspaces': { zh: '工作区（{{n}}）', en: 'Workspaces ({{n}})' },
  'home-add-workspace': { zh: '添加工作区', en: 'Add workspace' },
  'home-add-hint': { zh: '选择目录并加入列表', en: 'Pick a directory and add it to the list' },
  'home-workspace-missing': { zh: '缺失', en: 'gone' },
  'home-no-workspaces': { zh: '还没有工作区 · 在任意目录启动 dsh-tui 即可自动加入', en: 'No workspaces yet · start dsh-tui in a directory to add it' },
  'home-sessions-title': { zh: '{{name}} 的会话', en: 'Sessions in {{name}}' },
  'home-no-sessions': { zh: '这个工作区还没有会话 · Enter 新建一个', en: 'No sessions in this workspace yet · Enter starts one' },
  'home-sessions-loading': { zh: '正在读取会话…', en: 'Loading sessions…' },
  'home-sessions-refreshing': { zh: '后台刷新中', en: 'refreshing' },
  'home-sessions-failed': { zh: '读取会话失败 · {{err}}', en: 'Failed to load sessions · {{err}}' },
  'home-hint-list': { zh: '**←/→** 切换栏位 · **↑/↓** 选择 · **Enter** 编辑 · Ctrl+N 新建 · Esc 进入会话', en: '**←/→** switch pane · **↑/↓** move · **Enter** edit · Ctrl+N new · Esc enter the session' },
  'home-hint-menu': { zh: '**↑/↓** 选择 · **Enter** 确认 · Esc 关闭', en: '**↑/↓** move · **Enter** confirm · Esc close' },
  'home-hint-rename': { zh: '输入新名称 · **Enter** 保存 · Esc 取消', en: 'Type a new name · **Enter** save · Esc cancel' },
  'home-hint-confirm-remove': { zh: '**Enter** 确认移除 · Esc 取消', en: '**Enter** confirm removal · Esc cancel' },
  'home-menu-edit': { zh: '编辑', en: 'Edit' },
  'home-menu-new': { zh: '在此新建会话', en: 'New session here' },
  'home-menu-directories': { zh: '管理目录', en: 'Manage folders' },
  'home-menu-rename': { zh: '重命名工作区', en: 'Rename workspace' },
  'home-menu-remove': { zh: '从列表移除', en: 'Remove from list' },
  'home-dirs-title': { zh: '工作区目录 · {{name}}', en: 'Workspace folders · {{name}}' },
  'home-dirs-main-tag': { zh: '主目录', en: 'Main folder' },
  'home-dirs-unavailable-tag': { zh: '不可用', en: 'Unavailable' },
  'home-dirs-add-placeholder': { zh: '目录路径（相对路径基于当前主目录，支持 ~）', en: 'Folder path (~ or relative to the current main folder)' },
  'home-dirs-hint': {
    zh: '**↑/↓** 选择 · **a** 添加 · **d** 移除 · **m** 设为主目录 · **Enter** 保存 · Esc 返回',
    en: '**↑/↓** move · **a** add · **d** remove · **m** set main · **Enter** save · Esc back',
  },
  'home-dirs-add-hint': {
    zh: '输入目录路径（相对路径基于当前主目录）· **Enter** 添加 · Esc 取消',
    en: 'Type a folder path (relative to the current main folder) · **Enter** add · Esc cancel',
  },
  'home-dirs-saving': { zh: '正在保存…', en: 'Saving…' },
  'home-dirs-main-moved': { zh: '仅影响新建会话，不移动已有会话', en: 'Affects new sessions only; existing sessions stay where they are' },
  'home-dirs-main-immovable': {
    zh: '不能移除主目录；至少保留一个目录，请先在「管理目录」中按 m 把其他目录设为主目录',
    en: 'Cannot remove the main folder; at least one folder must remain — press m on another folder to make it main',
  },
  'home-dirs-empty-path': { zh: '目录路径不能为空', en: 'The folder path cannot be empty' },
  'home-dirs-empty-list': { zh: '至少需要保留一个目录', en: 'At least one folder must remain' },
  'home-dirs-save-failed': { zh: '保存目录失败 · {{err}}', en: 'Failed to save folders · {{err}}' },
  'home-dirs-saved': { zh: '工作区目录已更新，下一轮生效', en: 'Workspace folders updated; applies from the next turn' },
  'home-rename-placeholder': { zh: '新名称', en: 'New name' },
  'home-rename-empty': { zh: '名称不能为空', en: 'The name cannot be empty' },
  'home-rename-failed': { zh: '重命名失败 · {{err}}', en: 'Rename failed · {{err}}' },
  'home-remove-title': { zh: '移除工作区「{{name}}」？', en: 'Remove workspace "{{name}}"?' },
  'home-remove-detail': { zh: '只从列表移除，会话记录与磁盘目录都会保留', en: 'Only the list entry goes away; sessions and the directory stay' },
  // ── screens/SessionSupervisor.tsx（三合一会话管理：/resume /agentview /home）─
  'supervisor-title': { zh: '会话管理', en: 'Sessions' },
  'supervisor-unregistered': { zh: '未登记的工作区', en: 'Unregistered' },
  'supervisor-history-only': { zh: '仅历史', en: 'History only' },
  'supervisor-history-only-short': { zh: '历史', en: 'Hist' },
  'supervisor-workspace-groups': { zh: '工作区 {{registered}} · 历史目录 {{history}}', en: 'Workspaces {{registered}} · History {{history}}' },
  'supervisor-workspace-removed': { zh: '工作区登记已移除；目录与历史会话仍保留', en: 'Workspace registration removed; directory and past sessions remain' },
  'supervisor-no-matches': { zh: '没有匹配的会话 · Esc 清空筛选', en: 'No sessions match · Esc clears the filter' },
  'supervisor-subtitle': { zh: '本终端托管多个会话 · 切换不中断', en: 'This terminal hosts several sessions · switching does not stop them' },
  'supervisor-filter-placeholder': { zh: '输入以搜索会话…', en: 'Type to search sessions…' },
  // 会话管理界面的工作区内全文搜索（DSH 0.4.0+ ctx.sessionSearch）
  'session-search-searching': { zh: '搜索中…', en: 'Searching…' },
  'session-search-indexing': { zh: '索引中…', en: 'Indexing…' },
  'session-search-incomplete': { zh: '索引未完成，改词刷新', en: 'Indexing incomplete — refine to refresh' },
  'session-search-unavailable': { zh: '全文搜索不可用', en: 'Full-text search unavailable' },
  'session-search-index-failed': { zh: '会话搜索索引不可用', en: 'Session search index unavailable' },
  'session-search-failed-generic': { zh: '全文搜索失败', en: 'Full-text search failed' },
  'session-search-failed': { zh: '全文搜索失败 · {{err}}', en: 'Full-text search failed · {{err}}' },
  'session-search-more': { zh: '还有更多命中，请缩小查询', en: 'More matches — narrow the query' },
  'session-search-field-title': { zh: '[标题]', en: '[Title]' },
  'session-search-field-prompt': { zh: '[提问]', en: '[Prompt]' },
  'session-search-field-response': { zh: '[回复]', en: '[Reply]' },
  'session-search-field-thinking': { zh: '[思考]', en: '[Thinking]' },
  'session-search-field-tool-call': { zh: '[工具]', en: '[Tool]' },
  'session-search-field-tool-result': { zh: '[结果]', en: '[Result]' },
  'supervisor-hint-list': { zh: '**←/→** 切换栏位 · **Enter** 进入会话 · Ctrl+N 新建 · Ctrl+X 停止 · Esc 返回', en: '**←/→** switch pane · **Enter** enter · Ctrl+N new · Ctrl+X stop · Esc back' },
  'supervisor-hint-filter': { zh: '输入过滤会话 · **Enter** 进入 · Esc 清空', en: 'Type to filter · **Enter** enter · Esc clears' },
  'supervisor-occupied': { zh: '被其他 TUI 终端占用（pid {{pid}}），无法进入', en: 'Held by another TUI terminal (pid {{pid}}) — cannot enter' },
  'supervisor-occupied-badge': { zh: '占用 pid {{pid}}', en: 'held by pid {{pid}}' },
  'supervisor-current': { zh: '当前', en: 'current' },
  'supervisor-counts': { zh: '{{working}} 运行中 · {{live}} 个活跃 · 共 {{total}}', en: '{{working}} working · {{live}} live · {{total}} total' },
  'supervisor-new-session': { zh: '＋ 新建会话', en: '+ New session' },
  'supervisor-new-session-hint': { zh: '在「{{name}}」新建一个会话', en: 'Start a session in "{{name}}"' },
  'supervisor-stopped': { zh: '已停止会话「{{name}}」', en: 'Stopped session {{name}}' },
  'supervisor-stop-failed': { zh: '无法停止该会话', en: 'Could not stop that session' },
  'supervisor-stop-current': { zh: '不能停止当前正在使用的会话', en: 'The session you are attached to cannot be stopped' },
  'supervisor-open-failed': { zh: '无法进入会话「{{name}}」· {{reason}}', en: 'Could not enter {{name}} · {{reason}}' },
  // 外部来源标签页（其他 coding agent 的会话，选中即导入）
  'supervisor-hint-list-backend': { zh: '**←/→** 切换栏位 · **Enter** 进入会话 · Ctrl+R 重命名 · Ctrl+D 删除 · Esc 返回', en: '**←/→** switch pane · **Enter** enter · Ctrl+R rename · Ctrl+D delete · Esc back' },
  'supervisor-hint-list-archive': { zh: '**←/→** 切换栏位 · **Enter** 进入会话 · Ctrl+R 重命名 · Ctrl+D 归档 · Esc 返回', en: '**←/→** switch pane · **Enter** enter · Ctrl+R rename · Ctrl+D archive · Esc back' },
  'supervisor-archive-confirm': { zh: '归档会话「{{name}}」？原生对话记录保留 · **Enter** 确认 · Esc 取消', en: 'Archive session {{name}}? The native transcript is kept · **Enter** confirm · Esc cancel' },
  'supervisor-archive-current': { zh: '不能归档当前正在使用的会话', en: 'The session you are attached to cannot be archived' },
  'supervisor-archive-failed': { zh: '无法归档会话「{{name}}」', en: 'Could not archive {{name}}' },
  'supervisor-archived': { zh: '已归档会话「{{name}}」', en: 'Archived session {{name}}' },
  'supervisor-hint-session-rename': { zh: '输入新标题 · **Enter** 保存 · Esc 取消', en: 'Type a new title · **Enter** save · Esc cancel' },
  'supervisor-delete-confirm': { zh: '删除会话「{{name}}」？对话记录会从磁盘移除 · **Enter** 确认 · Esc 取消', en: 'Delete session {{name}}? Its transcript is removed from disk · **Enter** confirm · Esc cancel' },
  'supervisor-delete-current': { zh: '不能删除当前正在使用的会话', en: 'The session you are attached to cannot be deleted' },
  'supervisor-delete-failed': { zh: '无法删除会话「{{name}}」', en: 'Could not delete {{name}}' },
  'supervisor-deleted': { zh: '已删除会话「{{name}}」', en: 'Deleted session {{name}}' },
  'supervisor-hint-tabs': { zh: '**Tab** 切换来源', en: '**Tab** switch source' },
  'supervisor-foreign-sessions-title': { zh: '{{source}} · {{name}} 的会话', en: '{{source}} · sessions in {{name}}' },
  'supervisor-foreign-count': { zh: '共 {{total}}', en: '{{total}} total' },
  'supervisor-foreign-filter-placeholder': { zh: '输入以按标题或目录搜索…', en: 'Type to search by title or directory…' },
  'supervisor-foreign-loading': { zh: '正在读取 {{source}} 的会话…', en: 'Reading {{source}} sessions…' },
  'supervisor-foreign-empty': { zh: '{{source}} 里没有可导入的会话', en: 'No importable sessions in {{source}}' },
  'supervisor-foreign-unknown-cwd': { zh: '未知目录', en: 'Unknown directory' },
  'supervisor-foreign-hint-rail': { zh: '**←/→** 切换栏位 · **↑/↓** 选择 · **Tab** 切换来源 · Esc 返回', en: '**←/→** switch pane · **↑/↓** move · **Tab** switch source · Esc back' },
  'supervisor-foreign-hint-list': { zh: '**←/→** 切换栏位 · **Enter** 导入并打开 · **Tab** 切换来源 · Ctrl+L 重新扫描 · Esc 返回', en: '**←/→** switch pane · **Enter** import and open · **Tab** switch source · Ctrl+L rescan · Esc back' },
  'supervisor-foreign-hint-filter': { zh: '输入过滤会话 · **Enter** 导入并打开 · Esc 清空', en: 'Type to filter · **Enter** import and open · Esc clears' },
  'supervisor-foreign-importing': { zh: '正在导入「{{name}}」…', en: 'Importing {{name}}…' },
  'supervisor-foreign-import-failed': { zh: '导入失败 · {{err}}', en: 'Import failed · {{err}}' },
  'supervisor-foreign-scan-failed': { zh: '读取外部会话失败 · {{err}}', en: 'Failed to read foreign sessions · {{err}}' },
  'supervisor-foreign-cwd-missing': { zh: '该会话的工作目录已不存在，未导入：{{cwd}}', en: 'Not imported: its working directory no longer exists: {{cwd}}' },
  'supervisor-foreign-failed-missing': { zh: '源文件已不存在', en: 'the source file is gone' },
  'supervisor-foreign-failed-too-large': { zh: '源文件过大', en: 'the source file is too large' },
  'supervisor-foreign-failed-not-a-session': { zh: '不是可导入的会话', en: 'not an importable session' },
  'supervisor-foreign-failed-write-failed': { zh: '写入会话失败', en: 'writing the session failed' },
  'supervisor-foreign-failed-unknown-source': { zh: '未知来源', en: 'unknown source' },
  'cost-cache-rate': { zh: '本次请求缓存率 {{rate}}% · {{read}} 读 / {{write}} 写', en: 'Cache rate of this request: {{rate}}% · {{read}} read / {{write}} write' },
  // 占用只有一个真源（官方 contextPressure 投影，见 dsh-adapter/context-occupancy.ts）：
  // 与 /tokens、状态栏 ctx 字段、告警共用同一读数。
  'context-occupancy': { zh: '上下文占用 {{percent}}%（{{used}}/{{window}}）', en: 'Context occupancy {{percent}}% ({{used}}/{{window}})' },
  'context-bar-used': { zh: '已用', en: 'used' },
  'status-title': { zh: '标题   {{title}}', en: 'Title   {{title}}' },
  'cost-cache-hit-rate': { zh: '本次请求缓存命中率 {{rate}}% · 缓存 {{read}} 读 / {{write}} 写', en: 'Cache hit rate of this request: {{rate}}% · cache {{read}} read / {{write}} write' },
  // /cost 末尾口径：有金额 → 本地估算（官方单价 × 用量）、非平台账单；
  // 无金额（无用量 / 全部未计价）→ 只解释 token，不套用金额口径。
  // 旧文案"DSH 不提供 API 费用计量"与 T01/T03 的新展示/文档矛盾（#1089）。
  'cost-note': { zh: '注：以上为本地估算（官方单价 × 用量），非平台账单，以 DeepSeek 平台为准', en: 'Note: the above is a local estimate (official unit rates × usage), not a platform bill — the DeepSeek platform is authoritative' },
  'cost-note-no-amount': { zh: '注：以上仅为 token 用量，暂无可估算金额（本会话暂无用量，或模型未收录/非官方）；估算仅供参考，以 DeepSeek 平台为准', en: 'Note: the above is token usage only; no amount can be estimated (no usage yet, or the model is unlisted/non-official). Estimates are for reference — the DeepSeek platform is authoritative' },
  'status-cost-label': { zh: '≈', en: '≈' },
  'status-cost-note': { zh: '估算（官方单价，非账单）', en: 'estimate (official rates, not a bill)' },
  // 多模型/子代理费用拆解（状态栏 hover、/balance hover、/cost 共用）
  'cost-session-estimate': { zh: '本会话估算 ≈¥{{cost}}', en: 'Session estimate ≈¥{{cost}}' },
  'cost-split-main': { zh: '主会话 ¥{{cost}}', en: 'main ¥{{cost}}' },
  'cost-split-subagent': { zh: '子代理 ¥{{cost}}', en: 'subagent ¥{{cost}}' },
  'cost-unpriced': { zh: '未计价 {{tokens}} tok', en: 'unpriced {{tokens}} tok' },
  // 高峰/空闲时段名（用户玩梗命名：高峰=梁文峰，低谷=梁文谷）
  'cost-peak-name': { zh: '梁文峰', en: 'peak' },
  'cost-idle-name': { zh: '梁文谷', en: 'idle' },
  // 状态栏字段上的当前时段短标记（峰/谷）
  'cost-now-peak': { zh: '峰', en: 'peak' },
  'cost-now-idle': { zh: '谷', en: 'idle' },
  // /balance：DeepSeek 官方余额查询（BalanceReportRow 组件）
  'balance-summary-loading': { zh: 'DeepSeek 余额 · 查询中…', en: 'DeepSeek balance · querying…' },
  'balance-summary-ok': { zh: 'DeepSeek 余额 ¥{{total}} · {{state}}', en: 'DeepSeek balance ¥{{total}} · {{state}}' },
  'balance-summary-state-ok': { zh: '可用', en: 'available' },
  'balance-summary-state-off': { zh: '不可用', en: 'unavailable' },
  'balance-summary-fail': { zh: 'DeepSeek 余额 · 查询失败', en: 'DeepSeek balance · query failed' },
  'balance-currency': { zh: '{{currency}} 总额 ¥{{total}} · 赠送 ¥{{granted}} · 充值 ¥{{toppedUp}}', en: '{{currency}} total ¥{{total}} · granted ¥{{granted}} · topped up ¥{{toppedUp}}' },
  'balance-no-key': { zh: '未配置 DeepSeek API key（DEEPSEEK_API_KEY）', en: 'No DeepSeek API key configured (DEEPSEEK_API_KEY)' },
  'balance-unauthorized': { zh: '认证失败——key 无效或已被撤销', en: 'Authentication failed — the key is invalid or revoked' },
  'balance-network-error': { zh: '网络错误或请求超时', en: 'Network error or request timeout' },
  'balance-http-error': { zh: '余额接口返回 HTTP {{status}}', en: 'Balance endpoint returned HTTP {{status}}' },
  'balance-invalid': { zh: '余额接口响应格式异常', en: 'Unexpected balance endpoint response' },
  'balance-fail-hint': { zh: '仅 DeepSeek 官方 API key 可查询；/login 可查看凭据状态', en: 'Only a DeepSeek official API key can be queried; /login shows credential status' },
  'balance-hover-tokens': { zh: '本会话 tokens {{input}} in → {{output}} out · ≈¥{{cost}}（{{peakName}} ¥{{peak}} / {{idleName}} ¥{{idle}}）', en: 'Session tokens {{input}} in → {{output}} out · ≈¥{{cost}} ({{peakName}} ¥{{peak}} / {{idleName}} ¥{{idle}})' },
  'balance-current-rate': { zh: '当前时段：{{name}} · 输入 ¥{{input}}/百万 · 输出 ¥{{output}}/百万', en: 'Current window: {{name}} · input ¥{{input}}/M · output ¥{{output}}/M' },
  'balance-refresh': { zh: '点击刷新', en: 'click to refresh' },
  'balance-retry': { zh: '点击重试', en: 'click to retry' },
  'balance-close': { zh: '关闭', en: 'dismiss' },
  'balance-hint': { zh: '余额查询免费 · 以 DeepSeek 平台为准', en: 'balance queries are free · authoritative on the DeepSeek platform' },
  'doctor-example-config': { zh: '示例配置  {{path}}', en: 'Example config  {{path}}' },
  'doctor-user-config': { zh: '用户配置  {{path}}', en: 'User config  {{path}}' },
  'doctor-launch-hint': { zh: '启动方式  dsh-tui.cmd / dsh --profile dsh-tui', en: 'Launch      dsh-tui.cmd / dsh --profile dsh-tui' },
  'doctor-route-hint': { zh: '模型路由  由 cordis.yml 的 llm-deepseek 段决定（/model 仅提示重启生效）', en: 'Model route  set by the llm-deepseek block in cordis.yml (/model only hints at restart)' },
  'export-failed': { zh: '导出失败（无法写入工作目录）', en: 'Export failed (cannot write to working directory)' },
  // 导出/调试快照都落在会话工作区根：同步盘（Dropbox/网盘）或共享目录
  // 会把含完整对话的文件带出本机，提示语提醒用户及时清理。
  'export-saved': { zh: '已导出: {{target}}（文件位于当前工作区，若工作区在同步/共享目录请注意清理）', en: 'Exported: {{target}} (the file lives in the current workspace — clean it up promptly if the workspace is synced or shared)' },
  'agentsmd-create-failed': { zh: '创建 AGENTS.md 失败', en: 'Failed to create AGENTS.md' },
  'agentsmd-exists': { zh: 'AGENTS.md 已存在，未覆盖', en: 'AGENTS.md already exists, not overwritten' },
  'agentsmd-created': { zh: '已创建 {{result}}', en: 'Created {{result}}' },
  'login-api-key': { zh: 'API key: {{status}}', en: 'API key: {{status}}' },
  'login-key-configured': { zh: '已配置（{{ref}}）', en: 'configured ({{ref}})' },
  'login-key-missing': { zh: '未配置（DEEPSEEK_API_KEY）', en: 'not configured (DEEPSEEK_API_KEY)' },
  'login-credentials-unavailable': { zh: '无法检查（credentials service 不可用）', en: 'unavailable (credentials service unavailable)' },
  'login-credential-source': { zh: '凭据来源: {{source}}', en: 'Credential source: {{source}}' },
  'login-source-none': { zh: '无', en: 'none' },
  'login-credential-storage': { zh: '凭据存储: {{mode}}', en: 'Credential storage: {{mode}}' },
  'login-storage-writable': { zh: '可写', en: 'writable' },
  'login-storage-read-only': { zh: '只读', en: 'read-only' },
  'login-base-url': { zh: 'Base URL: {{url}}', en: 'Base URL: {{url}}' },
  'login-official-endpoint': { zh: '官方端点', en: 'official endpoint' },
  'login-logout-hint': { zh: '使用 /provider 管理 DSH 凭据；若来源为 env，请删除对应环境变量并重启 dsh-tui', en: 'Manage DSH credentials with /provider; for env sources, remove the corresponding environment variable and restart dsh-tui' },
  // /login 的 OAuth 账号状态段（内置 OAuth 模块挂载时追加）
  'login-oauth-heading': { zh: 'OAuth 账号:', en: 'OAuth accounts:' },
  'login-oauth-row': { zh: '  {{provider}} — {{state}}', en: '  {{provider}} — {{state}}' },
  'login-oauth-in': { zh: '已登录 · 令牌到期 {{time}}', en: 'signed in · token expires {{time}}' },
  'login-oauth-in-no-expiry': { zh: '已登录', en: 'signed in' },
  'login-oauth-expired': { zh: '已登录但令牌已过期，重新登录可恢复', en: 'signed in but the token expired — sign in again to restore' },
  'login-oauth-signed-out': { zh: '未登录', en: 'not signed in' },
  'login-oauth-hint': { zh: '  登录/登出：/provider 账号登录，或 /auth login <provider>', en: '  Sign in/out: /provider account sign-in, or /auth login <provider>' },
  'permission-policy-hint': { zh: 'DSH 权限策略由 fs-policy / bash-sandbox 配置决定（当前 leaf：workspace 内读写、写入需已读文件）。', en: 'DSH permission policy is set by fs-policy / bash-sandbox config (current leaf: read/write in workspace, writes need a prior read).' },
  'permission-approval-hint': { zh: '审批通道已挂载：命令申请权限提升（sandbox_permissions）时弹出审批条，Yes 放行一次、No / Esc 拒绝。', en: 'The approval channel is mounted: sandbox escalations (sandbox_permissions) raise an approval bar — Yes allows once, No / Esc rejects.' },
  'permission-root-hint': { zh: '当前文件系统策略以工作目录为根：{{cwd}}', en: 'Current filesystem policy is rooted at the working directory: {{cwd}}' },
  'permission-path-hint': { zh: '模型工具相对路径均解析自该目录；跨目录访问由 fs-policy 拦截。', en: 'Relative paths of model tools resolve from this directory; cross-directory access is blocked by fs-policy.' },
  'permission-current': { zh: '当前预设  {{name}}', en: 'Current preset  {{name}}' },
  'permission-roster-unavailable': { zh: '权限预设名册不可用', en: 'Permission preset roster unavailable' },
  'permission-picker-title': { zh: '权限预设', en: 'Permission preset' },
  'permission-mode-picker-title': { zh: '权限模式', en: 'Permission mode' },
  'permission-mode-current': { zh: '当前权限模式  {{name}}', en: 'Current permission mode  {{name}}' },
  'permission-mode-switch-hint': { zh: '切换：/permission <模式>，或点击底栏模式段', en: 'Switch with /permission <mode>, or click the mode segment in the footer' },
  'permission-mode-unknown': { zh: '没有这个权限模式：{{id}}', en: 'No such permission mode: {{id}}' },
  'permission-preset-readonly': { zh: '只读', en: 'Read-only' },
  'permission-preset-readonly-desc': { zh: '会话只读：不写文件、不执行命令', en: 'Read-only session: no file writes, no commands' },
  'permission-preset-workspace-write': { zh: '工作区读写', en: 'Workspace read/write' },
  'permission-preset-workspace-write-desc': { zh: '工作区内读写；写入需先读该文件', en: 'Read/write inside the workspace; writes need a prior read' },
  'permission-preset-full-access': { zh: '完全访问', en: 'Full access' },
  'permission-preset-full-access-desc': { zh: '不受限读写，无需审批', en: 'Unrestricted access, no approvals' },
  'permission-preset-auto': { zh: '自动授权审查', en: 'Auto review' },
  'permission-preset-auto-desc': { zh: '模型在每次工具调用前审查授权；无文件沙箱，仅当前会话', en: 'The model reviews every tool call before it runs; no file sandbox, this session only' },
  'permission-preset-exp-tag': { zh: 'EXP', en: 'EXP' },
  'permission-auto-confirm-title': { zh: '启用自动授权审查（实验性）？', en: 'Enable Auto review (experimental)?' },
  'permission-auto-confirm-session': { zh: '仅对当前会话生效，不会成为新会话的默认', en: 'Applies to this session only; never becomes the default for new sessions' },
  'permission-auto-confirm-sandbox': { zh: '无文件沙箱：放行的调用拥有完全访问权限', en: 'No file sandbox: allowed calls run with full access' },
  'permission-auto-confirm-cost': { zh: '每次工具调用都会额外发起一次模型审查请求', en: 'Every tool call costs one extra model review request' },
  'permission-auto-confirm-risk': { zh: '审查放行的调用（含你已明确授权的中风险操作）直接执行；被拒的调用（含高风险）转为审批由你决定，子代理中直接拒绝；审查失败即不执行', en: 'Calls the review allows (including medium-risk ones you explicitly authorized) run without asking; denied calls, high-risk included, come to you as an approval, or are denied outright in subagents; a failed review never runs' },
  'permission-auto-confirm-actions': { zh: '**Enter** 启用 · Esc 返回', en: '**Enter** to enable · Esc to go back' },
  'permission-auto-confirm-enable': { zh: '启用', en: 'Enable' },
  'permission-auto-confirm-back': { zh: '返回', en: 'Go back' },
  'permission-auto-unavailable': { zh: '自动授权审查已不可用', en: 'Auto review is no longer available' },
  'tool-error-auto-review-denied': { zh: '自动授权审查拒绝，未执行', en: 'Auto review denied; not executed' },
  'plan-picker-title': { zh: '计划模式', en: 'Plan mode' },
  'plan-mode-on': { zh: '开启', en: 'On' },
  'plan-mode-on-desc': { zh: '进入计划模式：只读，先规划后动手', en: 'Enter plan mode: read-only, plan before acting' },
  'plan-mode-off': { zh: '关闭', en: 'Off' },
  'plan-mode-off-desc': { zh: '退出计划模式，恢复正常执行', en: 'Exit plan mode, back to normal execution' },
  'hooks-not-mounted': { zh: 'DSH hooks（dsh-hooks-claude / dsh-hooks-codex）未在本 leaf 挂载。', en: 'DSH hooks (dsh-hooks-claude / dsh-hooks-codex) are not mounted in this leaf.' },
  'hooks-mount-hint': { zh: '需要时可在 cordis.yml 挂载对应 hooks 插件。', en: 'Mount the matching hooks plugin in cordis.yml when needed.' },
  'update-unavailable': { zh: '当前运行方式不支持自动更新（需经 dsh --profile 启动），请在终端执行 dsh plugin --profile <name> update @deepseek-harness-tui/dsh-tui', en: 'Automatic update is unavailable in this launch mode (needs dsh --profile). Run dsh plugin --profile <name> update @deepseek-harness-tui/dsh-tui in a terminal.' },
  'update-working': { zh: '当前回合仍在运行，请等待完成后再更新 TUI。', en: 'The current turn is still running. Wait for it to finish before updating the TUI.' },
  'update-starting': { zh: '正在更新 @deepseek-harness-tui/dsh-tui，完成后会自动重启并恢复当前会话……', en: 'Updating @deepseek-harness-tui/dsh-tui. The TUI will restart and resume this session when finished…' },
  'update-available': { zh: '发现新版本：v{{latest}}（当前 v{{current}}）· 输入 /update 一次性对齐 TUI、dsh 引擎与启动器', en: 'New version available: v{{latest}} (current v{{current}}) · type /update to align the TUI, dsh engine and launcher together' },
  'update-check-failed': { zh: '无法确认新版本（网络或 registry 不可达），已尝试直接更新……', en: 'Could not confirm a newer version (network or registry unreachable); attempting the update anyway…' },
  'update-refused-deadlock': { zh: '已取消更新：镜像 registry 目前只能装到 v{{latest}}，而该版本在旧全局启动器的 patch 下会启动死锁（#183/#307）；官方最新为 v{{authoritative}}，待镜像同步后再 /update。', en: 'Update cancelled: the mirror registry can only serve v{{latest}}, which deadlocks boot under older global-launcher patches (#183/#307); official latest is v{{authoritative}} — retry /update after the mirror syncs.' },
  'update-mirror-lag': { zh: '镜像 registry 滞后：本次安装 v{{latest}}；官方最新 v{{authoritative}}，镜像同步后可再 /update。', en: 'Mirror registry lag: installing v{{latest}} now; official latest is v{{authoritative}} — run /update again once the mirror syncs.' },
  'update-standalone-available': { zh: '发现便携包新版本：v{{latest}}（当前 v{{current}}）· 输入 /update 自动更新', en: 'New standalone version available: v{{latest}} (current v{{current}}) · type /update to update' },
  'update-standalone-no-checksum': { zh: '该版本未发布 SHA256 校验和，更新包完整性无法验证', en: 'this release publishes no SHA256 checksums; the update payload cannot be integrity-verified' },
  'update-standalone-starting': { zh: '正在下载便携包新版本并自动替换，完成后会自动重启并恢复当前会话……', en: 'Downloading and replacing standalone binary. The TUI will restart and resume this session when finished…' },
  // ── /update 三层对齐：TUI / dsh 引擎 / 全局启动器（#1844）──────────────
  'update-storage-migration': {
    zh: 'DSH {{target}} 启动后会升级存储格式，DSH 0.3 将无法读取新文件。请先备份 <DSH_HOME>/storages/ 下的 workspace.json 和 schedule.json，并同步升级共用该目录的所有 DSH 进程。',
    en: 'DSH {{target}} will migrate storage on startup. DSH 0.3 cannot read the new files. First back up workspace.json and schedule.json in <DSH_HOME>/storages/ and upgrade all DSH processes sharing that directory together.',
  },
  'update-storage-cancel': { zh: '取消更新', en: 'Cancel update' },
  'update-storage-proceed': { zh: '已准备好，继续更新', en: 'Ready to update' },
  'update-plan-starting': { zh: '即将对齐：{{layers}}。完成后会自动重启并恢复当前会话……', en: 'Aligning: {{layers}}. The TUI will restart and resume this session when finished…' },
  'update-cli-starting': { zh: '即将对齐：{{layers}}。', en: 'Aligning: {{layers}}.' },
  'update-plan-empty': { zh: '已成套最新：{{layers}}。', en: 'Everything is already aligned: {{layers}}.' },
  'update-plan-idle': { zh: 'TUI 已是最新（{{current}}）；{{reason}}，本次未做改动。', en: 'The TUI is already current ({{current}}); {{reason}} — nothing was changed this time.' },
  'update-plan-manual-title': { zh: '引擎需要手动对齐', en: 'Engine alignment needs a manual step' },
  'update-plan-manual': { zh: 'TUI 已是最新（{{current}}）；{{reason}}，本次未做改动。请手动执行：\n  {{command}}', en: 'The TUI is already current ({{current}}); {{reason}} — nothing was changed this time. Run this manually:\n  {{command}}' },
  'update-plan-manual-toast': { zh: 'TUI 已最新；引擎无法自动对齐，完整修复指引已写入会话。', en: 'The TUI is current; the engine cannot be aligned automatically — the full repair guidance is in the transcript.' },
  'update-plan-newer-title': { zh: 'dsh 有新版本尚未纳入验证', en: 'A newer dsh release is outside the validated line' },
  'update-plan-newer': { zh: '当前 TUI（{{tui}}）声明的 dsh 范围是 {{range}}；registry 上已有 dsh {{newer}}，但该 TUI 版本尚未声明支持它，因此本次没有改动引擎。等 dsh-tui 适配后重新 /update 即可；这不是安装失败，无需手工安装。', en: 'The current TUI ({{tui}}) declares dsh {{range}}; dsh {{newer}} is already on the registry, but this TUI release does not declare support for it yet, so this run left the engine untouched. Run /update again once a dsh-tui release adds support — this is not an install failure, and no manual install is needed.' },
  'update-plan-newer-toast': { zh: 'dsh {{newer}} 已发布，但尚未纳入本 TUI 的验证范围；原因已写入会话。', en: 'dsh {{newer}} is published but outside this TUI’s validated line; the reason is in the transcript.' },
  'update-plan-blocked': { zh: '已取消更新：新 TUI（{{tui}}）支持的 dsh 范围是 {{range}}，当前 dsh 为 {{current}}，且引擎无法自动升级。原因：{{reason}}。', en: 'Update cancelled: the new TUI ({{tui}}) supports dsh {{range}}, but the current dsh is {{current}} and the engine cannot be upgraded automatically. Why: {{reason}}.' },
  'update-plan-blocked-engine-first': { zh: '已取消更新：官方插件管理器用「当前」引擎校验新 TUI（{{tui}}），它只接受 dsh {{range}}，而当前是 {{current}}；引擎升级排在 TUI 之后，所以这次安装必然被拒绝。先把引擎对齐，再重新 /update，TUI 与启动器会自动跟上。', en: 'Update cancelled: the official plugin manager validates the new TUI ({{tui}}) against the CURRENT engine; it accepts dsh {{range}}, but this engine is {{current}}. The engine step runs after the TUI, so that install would always be rejected. Align the engine first, then rerun /update — the TUI and launcher follow automatically.' },
  'update-plan-blocked-title': { zh: '更新已取消：新 TUI {{tui}} 需要更新的 dsh', en: 'Update cancelled: the new TUI ({{tui}}) needs a newer dsh' },
  'update-plan-blocked-toast': { zh: '更新已取消：新 TUI {{tui}} 需要更新的 dsh；完整说明已写入会话。', en: 'Update cancelled: the new TUI ({{tui}}) needs a newer dsh; the full explanation is in the transcript.' },
  'update-plan-blocked-next-retry': { zh: '这是 registry 查询失败，不代表版本不兼容；网络或镜像恢复后重新 /update 即可。\n  若现在就要安装：{{command}}', en: 'The registry lookup failed; this is not a compatibility verdict. Retry /update once the network or mirror is reachable.\n  To install now anyway: {{command}}' },
  'update-plan-blocked-next-node': { zh: '该范围内的 dsh 版本需要 Node {{node}}，当前是 Node {{current}}，装哪个版本都无法启动。请先把 Node 升级到 {{node}}，再重新 /update。', en: 'The dsh releases in this range need Node {{node}}, but this is Node {{current}}, so no install would start. Upgrade Node to {{node}}, then rerun /update.' },
  'update-plan-blocked-next-wait': { zh: '该范围要求的 dsh 版本尚未发布；等 dsh 发布后重新 /update 即可，无需手工安装。', en: 'The dsh release this range requires is not published yet; run /update again after it ships. No manual install is needed.' },
  'update-plan-blocked-next-switch': { zh: '引擎自动安装被 DSH_TUI_UPDATE_ENGINE=0 关闭；去掉该开关重新 /update，或现在手动执行：\n  {{command}}', en: 'Engine auto-install is switched off by DSH_TUI_UPDATE_ENGINE=0. Drop that switch and rerun /update, or install manually now:\n  {{command}}' },
  'update-plan-blocked-next-repair': { zh: '这是全局 dsh 安装本身的问题（见上）；修复后重新 /update，或现在手动执行：\n  {{command}}', en: 'The global dsh install itself is the problem (see above). Fix it and rerun /update, or install manually now:\n  {{command}}' },
  'update-plan-blocked-next-engine-first': { zh: '先升级引擎，然后重新 /update：\n  {{command}}', en: 'Upgrade the engine first, then rerun /update:\n  {{command}}' },
  'update-plan-blocked-too-new': { zh: '已取消更新：新 TUI（{{tui}}）的 dsh 范围最高到 {{range}}，当前 dsh（{{current}}）比它新；不会降级，也不会安装未验证的组合。等 dsh-tui 适配该引擎后再 /update。', en: 'Update cancelled: the new TUI ({{tui}}) declares dsh up to {{range}}, but the current dsh ({{current}}) is newer. This tool never downgrades and will not install an unvalidated combination. Run /update again after a dsh-tui release supports this engine.' },
  'update-plan-blocked-too-new-title': { zh: '更新已取消：新 TUI {{tui}} 尚未声明支持当前更新的 dsh', en: 'Update cancelled: the new TUI ({{tui}}) does not declare support for your newer dsh' },
  'update-plan-blocked-too-new-toast': { zh: '更新已取消：新 TUI {{tui}} 尚未声明支持当前更新的 dsh；完整说明已写入会话。', en: 'Update cancelled: the new TUI ({{tui}}) does not declare support for your newer dsh; the full explanation is in the transcript.' },
  'update-plan-blocked-next-too-new': { zh: '目标 TUI 尚未声明支持这个更新的 dsh；等 dsh-tui 适配后重新 /update 即可，不要降级。', en: 'This TUI release does not declare support for the newer dsh yet; rerun /update after a dsh-tui release adds it. Do not downgrade.' },
  'update-launcher-unresolved': { zh: '无法确认全局启动器的位置', en: 'the global launcher could not be located' },
  'update-launcher-disabled': { zh: '全局启动器对齐已被 DSH_TUI_UPDATE_LAUNCHER=0 跳过', en: 'global launcher alignment is skipped by DSH_TUI_UPDATE_LAUNCHER=0' },
  'update-launcher-unsafe-restart': { zh: 'dsh 引擎已推进到 {{version}}，但全局启动器对齐失败——旧启动器与新引擎可能无法加载更新后的 profile，本次不重启。请先对齐启动器，再手动启动：\n  {{command}}', en: 'The dsh engine advanced to {{version}}, but global launcher alignment failed — the old launcher and new engine may not load the updated profile; not restarting. Align the launcher before starting again:\n  {{command}}' },
  'update-tui-already-current': { zh: 'dsh-tui 已是最新（{{version}}），继续对齐引擎与启动器……', en: 'dsh-tui is already current ({{version}}); aligning the engine and launcher…' },
  'update-engine-starting': { zh: '正在对齐 dsh 引擎：{{from}} → {{to}}……', en: 'Aligning the dsh engine: {{from}} → {{to}}…' },
  'update-engine-failed': { zh: 'dsh 引擎未对齐（退出码 {{code}}），正在检查现有引擎是否仍可启动……若为网络或镜像原因，可稍后重新 /update；否则手动修复：\n  {{command}}', en: 'The dsh engine was not aligned (exit {{code}}); checking whether the existing engine still starts… For a network or mirror failure, retry /update later; otherwise repair manually:\n  {{command}}' },
  'update-engine-unverified': { zh: 'dsh 引擎安装后版本校验未通过（期望 {{expected}}，读到 {{installed}}）。手动修复：\n  {{command}}', en: 'The dsh engine install failed its version check (expected {{expected}}, read {{installed}}). Repair manually:\n  {{command}}' },
  'update-engine-skip-title': { zh: 'dsh {{version}} 未对齐', en: 'dsh {{version}} was not aligned' },
  'update-engine-skip': { zh: '{{reason}}。更新会继续；稍后重试 /update 即可。', en: '{{reason}}. The update continues; retry /update later.' },
  'update-engine-skip-manual': { zh: '{{reason}}。更新会继续；请手动对齐引擎：\n  {{command}}', en: '{{reason}}. The update continues; align the engine manually:\n  {{command}}' },
  'update-engine-skip-toast': { zh: 'dsh 引擎未对齐，完整指引已写入会话。', en: 'The dsh engine was not aligned; the full guidance is in the transcript.' },
  'update-engine-failure-tolerated': { zh: '现有 dsh {{current}} 仍可启动，且在目标 TUI 支持的 {{range}} 内；继续。', en: 'The existing dsh {{current}} still starts and is within the target TUI’s supported {{range}}; continuing.' },
  'update-engine-unsafe-restart': { zh: '引擎步骤失败，且无法证明现有 dsh 仍可启动（入口进程启动失败，`dsh --version` 也跑不通）——为避免重启到半损坏的引擎，本次不重启。当前 dsh：{{current}}；目标范围：{{range}}。请先修复引擎（Windows 上可先执行 `dsh-tui update`）：\n  {{command}}', en: 'The engine step failed and the existing dsh cannot be proven bootable (its entry point failed to start and `dsh --version` did not run) — not restarting into a half-written engine. Current dsh: {{current}}; target range: {{range}}. Repair the engine first (on Windows, `dsh-tui update` is the clean path):\n  {{command}}' },
  'update-engine-entry-unresolved': { zh: '引擎安装已结束，但无法确认可启动的 dsh JS 入口——为避免执行已删除的旧安装路径，本次不重启。当前 dsh：{{current}}；目标范围：{{range}}。请先修复引擎：\n  {{command}}', en: 'The engine install finished, but a bootable dsh JS entry could not be confirmed — not restarting through a stale install path. Current dsh: {{current}}; target range: {{range}}. Repair the engine first:\n  {{command}}' },
  'update-engine-path-mismatch': { zh: 'dsh 引擎已装到目标前缀，但 PATH 上的 `dsh --version` 仍报告 {{cli}}（期望 {{expected}}）——下一次启动可能仍用旧引擎。请检查 PATH，或手动执行：\n  {{command}}', en: 'The dsh engine landed in the target prefix, but `dsh --version` on PATH still reports {{cli}} (expected {{expected}}) — the next launch may still use the old engine. Check PATH, or run:\n  {{command}}' },
  'update-tui-not-advanced': {
    zh: '更新后版本未变化（仍为 {{now}}，原为 {{from}}）；可能是镜像 registry 未同步，请稍后重试或检查 registry 配置。',
    en: 'The TUI version did not advance after the update (still {{now}}, was {{from}}). The registry mirror may be behind. Try again later or check your registry settings.',
  },
  'update-engine-not-advanced': { zh: 'dsh 引擎更新后版本没有前进（仍为 {{now}}，原为 {{from}}）；请执行 {{command}} 后重试。', en: 'The dsh engine did not advance after the update (still {{now}}, was {{from}}); run {{command}} and retry.' },
  'update-suite-incompatible': { zh: 'TUI 已更新，但 dsh {{current}} 不在新 TUI 支持的 {{range}} 内，引擎升级失败——为避免启动失败，本次不重启。请任选其一：\n  {{commands}}', en: 'The TUI was updated, but dsh {{current}} is outside the supported {{range}} of the new TUI and the engine upgrade failed — not restarting to avoid a broken boot. Choose one:\n  {{commands}}' },
  'update-host-pending': { zh: '引擎升级待执行', en: 'engine upgrade pending' },
  'update-host-disabled': { zh: '引擎升级已被 DSH_TUI_UPDATE_ENGINE=0 禁用', en: 'engine upgrades are disabled by DSH_TUI_UPDATE_ENGINE=0' },
  'update-host-unknown-current': { zh: '无法读取当前 dsh 版本', en: 'the current dsh version could not be read' },
  'update-host-unknown-range': { zh: '无法确定目标 TUI 支持的 dsh 范围', en: 'the target TUI dsh range could not be determined' },
  'update-host-newer': { zh: '当前 dsh 比目标 TUI 验证过的版本更新（不降级；等 dsh-tui 适配后会重新纳入验证）', en: 'the current dsh is newer than the target TUI validates (never downgraded; it is re-validated once a dsh-tui release supports it)' },
  'update-host-newer-published': { zh: 'registry 上已有 dsh {{newer}}，但该 TUI 版本尚未声明支持它（停在验证线内，等 dsh-tui 适配后再 /update）', en: 'dsh {{newer}} is already on the registry, but this TUI release does not declare support for it yet (staying on the validated line; run /update after a dsh-tui update adds support)' },
  'update-host-offline': { zh: '无法查询 registry 上的 dsh 版本（离线或 registry 不可达）', en: 'could not check dsh versions on the registry (offline or registry unreachable)' },
  'update-host-node-unsupported': { zh: '目标 TUI 支持的 dsh 版本已发布，但需要 Node {{node}}（当前 Node {{current}}），需先升级 Node', en: 'the dsh releases the target TUI supports are published but need Node {{node}} (this is Node {{current}}); upgrade Node first' },
  'update-host-no-version': { zh: 'registry 上没有该 TUI 版本支持的 dsh 发行版', en: 'the registry has no dsh release supported by the target TUI' },
  'update-host-no-installer': { zh: '无法识别 dsh 的全局安装方式', en: 'the dsh global install layout is not recognised' },
  'update-host-group-unproven': { zh: '无法证明 dsh 所属的 pnpm 安装组只含它自己（单包安装会替换整组并移除同组其他工具）', en: 'the pnpm group that owns dsh cannot be proven to contain only it (a one-package install replaces the whole group and removes its other tools)' },
  'update-host-not-writable': { zh: 'dsh 的全局安装目录不可写', en: 'the dsh global prefix is not writable' },
  // ── /reload (pi-style soft reload) ────────────────────────────────────
  'reload-header': { zh: '已重读偏好文件：', en: 'Preferences reloaded:' },
  'reload-applied': { zh: '{{kind}}  {{from}} → {{to}}（已应用）', en: '{{kind}}  {{from}} → {{to}} (applied)' },
  'reload-unchanged': { zh: '{{kind}}  无变化', en: '{{kind}}  unchanged' },
  'reload-skipped-env': { zh: '{{kind}}  跳过：环境变量优先', en: '{{kind}}  skipped: env override wins' },
  'reload-skipped-config': { zh: '{{kind}}  跳过：显式配置优先', en: '{{kind}}  skipped: explicit config wins' },
  'reload-skipped-invalid': { zh: '{{kind}}  跳过：文件缺失或无效', en: '{{kind}}  skipped: missing or invalid file' },
  'reload-footer': { zh: '提示：settings.yaml / cordis.patch.yml 由 watcher 自动热重载；cordis.yml 根配置改动需 /restart', en: 'Note: settings.yaml / cordis.patch.yml hot-reload via watchers; cordis.yml root config changes need /restart' },
  'reload-kind-theme': { zh: '主题', en: 'theme' },
  'reload-kind-lang': { zh: '语言', en: 'language' },
  'reload-kind-preset': { zh: '预设', en: 'preset' },
  'reload-kind-model': { zh: '模型', en: 'model' },
  'reload-kind-activity': { zh: '活动指示', en: 'activity' },
  // ── /restart (process restart with session resume) ────────────────────
  'restart-starting': { zh: '正在重启 dsh-tui，完成后自动恢复当前会话……', en: 'Restarting dsh-tui. The session resumes when it comes back…' },
  'restart-during-turn': { zh: '当前回合仍在运行，正在中断重启；排队输入（连同图片）会在重启后暂存，不会自动发送。若进程无法正常收尾，退出后会打印恢复本会话的命令，并注明排队输入保存在哪里。', en: 'The current turn is still running; interrupting and restarting. Queued input is held after the restart, images included, not sent automatically. If the process cannot shut down cleanly it exits and prints the command that resumes this session and where the queued input is kept.' },
  'restart-unavailable': { zh: '当前运行方式不支持进程内重启（未挂载重启通道）。', en: 'Restart is unavailable in this launch mode (no restart channel mounted).' },
  'streaming-folded': { zh: '…（前 {{count}} 字符流式期间已折叠，落定后完整显示）', en: '…(first {{count}} chars folded while streaming; full text renders once the turn settles)' },
  'mermaid-too-wide': { zh: '（图需要 {{width}} 列，当前宽度不足，显示源码）', en: '(diagram needs {{width}} columns; showing the source)' },
  'vim-on': { zh: 'vim 模式已开启（Esc 切 normal，i/a/o 回 insert）', en: 'vim mode on (Esc = normal, i/a/o = insert)' },
  'vim-off': { zh: 'vim 模式已关闭', en: 'vim mode off' },
  'terminal-setup-hint': { zh: '推荐 Windows Terminal（≥110 列、等宽字体、TrueColor）。', en: 'Recommended: Windows Terminal (≥110 columns, monospace, TrueColor).' },
  'terminal-paste-hint': { zh: '{{keys}} 粘贴文本、文件路径或图片；Ctrl+Shift+V 终端原生粘贴；右键粘贴同样可用；快捷键可在 /settings 修改。', en: '{{keys}} pastes text, file paths, or images; Ctrl+Shift+V is native terminal paste; right-click paste also works; remappable via /settings.' },
  'connect-none': { zh: '当前环境未提供远程连接服务。', en: 'No remote connection service is available in this environment.' },
  'theme-switch-failed': { zh: '主题「{{name}}」切换失败（无法写入 ~/.dsh-tui/theme.json）', en: 'Theme "{{name}}" switch failed (cannot write ~/.dsh-tui/theme.json)' },
  'btw-usage': { zh: '用法：/btw <问题> —— 不打断当前对话的快速侧问', en: 'Usage: /btw <question> — quick side question without interrupting the conversation' },
  'panel-title-btw': { zh: '侧问', en: 'btw' },
  'btw-thread-empty': { zh: '还没有侧问。输入 /btw <问题>，或点击下方输入框开始提问。', en: 'No side questions yet. Type /btw <question>, or click the input below to ask.' },
  'btw-thread-new': { zh: '新话题', en: 'New topic' },
  'btw-thread-clear': { zh: '已开始新话题：上下文与未读已清空', en: 'New topic started: context and unread cleared' },
  'btw-thread-context-recent': { zh: '后续答案参考最近 {{n}} 组问答', en: 'Answers use the last {{n}} Q/A pairs as context' },
  'btw-thread-context-omitted': { zh: '已省略更早 {{n}} 组问答', en: '{{n}} earlier Q/A pair(s) omitted' },
  'btw-thread-followup': { zh: '输入追问…（Enter 发送 · Esc 回到对话 · Tab 切列表）', en: 'Type a follow-up… (Enter send · Esc back to chat · Tab list)' },
  'btw-input-placeholder': { zh: 'Enter 提问', en: 'Enter to ask' },
  'btw-input-hint-edit': { zh: 'Enter 发送 · Esc', en: 'Enter send · Esc' },
  // 底栏（宿主拼的那行）里 btw 的面板段：列表层说选择与 s/c（已附加时同一个键是
  // 撤回），编辑层只说「↑ 选择」——框内不再放键位提示，那里只剩一句占位。
  'btw-list-hint': { zh: '↑/↓ 选择 · s 送聊天 · c 复制', en: '↑/↓ select · s to chat · c copy' },
  'btw-list-hint-attached': { zh: '↑/↓ 选择 · s 撤回 · c 复制', en: '↑/↓ select · s unsend · c copy' },
  // 编辑层：↑ 离开输入框、把光标放到列表上开始选择。用全局最主流的「选择」而不是
  // 自造词（「回标题」没人看得懂）；列表层那条紧接着告诉你在列表里能做什么。
  'btw-hint-edit-back': { zh: '↑ 选择', en: '↑ select' },
  'btw-empty-lines': { zh: '旁路问答不打断主线：答案只留在这里，不进主聊天与会话记录。', en: 'Side questions never derail the main line: answers stay here, out of the main chat and session log.' },
  'btw-thread-busy': { zh: '上一个侧问还在回答，等它结束再追问', en: 'Still answering the last side question; ask again once it finishes' },
  'btw-thread-error': { zh: '本轮失败', en: 'This turn failed' },
  'btw-thread-cancelled': { zh: '已取消本轮侧问', en: 'Side question cancelled' },
  'btw-thread-unread': { zh: '有新回答', en: 'New answer' },
  'btw-thread-answer-attached': { zh: '答案已附加到下一次主聊天提交', en: 'Answer attached to your next main chat submission' },
  'btw-thread-answer-truncated': { zh: '答案过长，附加时已截断', en: 'Answer exceeded the attach limit and was truncated' },
  'btw-fullscreen-title': { zh: '侧问线程', en: 'Side thread' },
  'btw-scene-hints': { zh: 'Enter 追问 · ↑/↓ 选择 · n 新话题 · s 送聊天 · c 复制 · Esc 返回', en: 'Enter ask · ↑/↓ select · n new · s to chat · c copy · Esc back' },
  'btw-panel-unavailable': { zh: 'btw 面板未启用（/settings → dsh-tui.sidePanel.panels）', en: 'btw panel not enabled (/settings → dsh-tui.sidePanel.panels)' },
  'btw-surface-busy': { zh: '侧问已发出，但当前界面挡住了它（关掉浮层后再 /btw）', en: 'Side question is hidden by the current screen — close it, then rerun /btw' },
  'btw-output-unavailable': { zh: '没有收到回答', en: 'No answer received' },
  'btw-answering': { zh: '思考中…', en: 'Answering…' },
  'btw-hint-loading': { zh: 'Esc 取消', en: 'Esc cancel' },
  'btw-hint-done': { zh: '↑/↓ 滚动 · Space/Enter/Esc 关闭 · c 复制', en: '↑/↓ scroll · Space/Enter/Esc dismiss · c copy' },
  'btw-llm-unavailable': { zh: '侧问不可用（llm 服务未挂载）', en: 'Side question unavailable (llm service not mounted)' },
  'recap-llm-unavailable': { zh: 'recap 不可用（llm 服务未挂载）', en: 'Recap unavailable (llm service not mounted)' },
  'recap-no-activity': { zh: '会话还没有可总结的活动', en: 'No session activity to recap yet' },
  'recap-answering': { zh: '正在总结最近活动…', en: 'Summarizing recent activity…' },
  'recap-title-label': { zh: '建议标题', en: 'Suggested title' },
  'recap-apply-title': { zh: '应用', en: 'Apply' },
  'recap-title-applied': { zh: '已应用', en: 'Applied' },
  'recap-title-applied-notify': { zh: '已将会话标题设为「{{title}}」', en: 'Session title set to "{{title}}"' },
  'recap-hint': { zh: '↑/↓ 滚动 · Space/Enter/Esc 关闭 · c 复制{{apply}}', en: '↑/↓ scroll · Space/Enter/Esc dismiss · c copy{{apply}}' },
  'recap-auto-hint': { zh: '点击展开查看/应用', en: 'Click to expand & apply' },
  'recap-auto-close': { zh: '关闭', en: 'Dismiss' },
  'recap-auto-line': { zh: '回顾：{{summary}}', en: 'Recap: {{summary}}' },
  'recap-panel-title': { zh: '会话回顾', en: 'Session recap' },
  'recap-panel-subtitle': { zh: '最近活动的快速复盘', en: 'A quick recap of recent activity' },
  'recap-model-effort-unsupported': { zh: '回顾模型 {{route}} 不支持推理强度「{{effort}}」', en: 'Recap model {{route}} does not support reasoning effort "{{effort}}"' },

  // ── /settings 辅助模型页（dsh-adapter/channel/auxiliary-models.ts）──────────
  'auxiliary-shared-title': { zh: '共享辅助模型', en: 'Shared auxiliary model' },
  'auxiliary-field-model': { zh: '模型', en: 'Model' },
  'auxiliary-field-effort': { zh: '推理强度', en: 'Reasoning effort' },
  'auxiliary-option-automatic': { zh: '自动', en: 'Automatic' },
  'auxiliary-option-automatic-route': { zh: '自动（{{route}}）', en: 'Automatic ({{route}})' },
  'auxiliary-option-automatic-primary': { zh: '自动（主模型）', en: 'Automatic (primary)' },
  'auxiliary-option-automatic-unavailable': { zh: '自动（不可用，回退主模型）', en: 'Automatic (unavailable; primary fallback)' },
  'auxiliary-catalog-failed': {
    zh: '模型目录加载失败，路由选项暂不可用；稍后会自动重试。',
    en: 'Model directory failed to load; route options are unavailable and will retry later.',
  },
  'auxiliary-catalog-partial': {
    zh: '部分 provider 模型目录加载失败：{{providers}}。',
    en: 'Some provider model listings failed: {{providers}}.',
  },
  'auxiliary-effort-metadata-failed': {
    zh: '无法读取有效模型的推理档位，稍后重试。',
    en: 'Could not read reasoning tiers for the effective model; retrying later.',
  },
  'auxiliary-shared-model-hint': {
    zh: '自动会按候选顺序选择首个可用模型，都不可用时回退当前主模型；也可固定路由或输入 provider/model。切换模型会清空共享推理强度。',
    en: 'Automatic picks the first available candidate, falling back to the current primary model. Pick a fixed route or type provider/model; changing the model clears the shared reasoning effort.',
  },
  'auxiliary-shared-effort-hint': {
    zh: '共享推理强度供「继承共享」的任务使用；默认不指定，由模型或任务自身策略决定。',
    en: 'Shared reasoning effort for tasks that inherit it; default leaves it unset for the model or task policy to decide.',
  },
  'auxiliary-option-default-auxiliary': { zh: '默认（跟随共享辅助模型）', en: 'Default (follows shared auxiliary)' },
  'auxiliary-option-default-primary': { zh: '默认（跟随当前主模型）', en: 'Default (follows primary)' },
  'auxiliary-option-auxiliary': { zh: '跟随共享辅助模型', en: 'Follow shared auxiliary' },
  'auxiliary-option-primary': { zh: '跟随当前主模型', en: 'Follow primary' },
  'auxiliary-slot-model-hint': {
    zh: '默认项跟随声明的来源；可固定路由或输入 provider/model。切换模型会清空本任务的推理强度。',
    en: 'Default follows the declared source; pick a fixed route or type provider/model. Changing the model clears this task’s reasoning effort.',
  },
  'auxiliary-slot-effort-hint': {
    zh: '仅覆盖本任务；默认按声明的策略取有效目标模型的最低档或继承共享辅助模型的推理强度。',
    en: 'Overrides this task only; default follows the declared policy — the effective target model’s lowest tier or the inherited shared effort.',
  },
  'auxiliary-notice-history': { zh: '所选模型会收到本会话的历史/时间线摘录。', en: 'The selected model receives history/timeline excerpts from this session.' },
  'auxiliary-notice-fullAccess': { zh: '所选模型会以完整访问上下文审查工具调用。', en: 'The selected model reviews tool calls with full-access context.' },
  'auxiliary-notice-sessionLog': { zh: '所选模型会收到会话日志摘录（含对话内容）。', en: 'The selected model receives session log excerpts, including conversation content.' },
  'auxiliary-effort-default-unset': { zh: '默认（不设置）', en: 'Default (unset)' },
  'auxiliary-effort-default-lowest': { zh: '默认（最低档）', en: 'Default (lowest)' },
  'auxiliary-effort-default-lowest-named': { zh: '默认（最低档：{{name}}）', en: 'Default (lowest: {{name}})' },
  'auxiliary-effort-default-main-session': { zh: '默认（沿用主会话）', en: 'Default (follows main session)' },
  'auxiliary-effort-default-inherit': { zh: '默认（继承共享）', en: 'Default (inherit shared)' },
  'auxiliary-effort-default-inherit-named': { zh: '默认（继承共享：{{effort}}）', en: 'Default (inherit shared: {{effort}})' },
  'auxiliary-effort-default-model': { zh: '默认（模型默认）', en: 'Default (model default)' },
  'auxiliary-option-recap-auxiliary-default': { zh: '跟随共享辅助模型（默认）', en: 'Follow shared auxiliary model (default)' },
  'auxiliary-option-recap-auxiliary-default-preview': { zh: '跟随共享辅助模型（默认）· {{route}}', en: 'Follow shared auxiliary model (default) · {{route}}' },
  'auxiliary-option-recap-primary-default': { zh: '跟随当前主模型（默认）', en: 'Follow primary model (default)' },
  'auxiliary-option-recap-primary': { zh: '跟随当前主模型', en: 'Follow primary model' },
  'color-current': { zh: '当前会话颜色  {{name}}', en: 'Current session color  {{name}}' },
  'color-current-none': { zh: '当前会话未设置颜色（用主题默认）', en: 'No session color set (theme default)' },
  'color-usage': { zh: '用法：/color <{{list}}|reset> —— 颜色按会话保存，resume 后仍在', en: 'Usage: /color <{{list}}|reset> — per-session, survives resume' },
  'color-reset': { zh: '已清除会话颜色，恢复主题默认', en: 'Session color cleared — back to the theme default' },
  'color-unknown': { zh: '未知颜色「{{name}}」· 可选：{{list}}', en: 'Unknown color "{{name}}" · available: {{list}}' },
  'color-set': { zh: '会话颜色已设为 {{name}}', en: 'Session color set to {{name}}' },
  'exit-press-again': { zh: '再次按 Ctrl+C 退出', en: 'Press Ctrl+C again to exit' },
  'esc-again-rewind': { zh: '再次按 Esc 时间回溯', en: 'Press Esc again to rewind' },
  'esc-again-clear': { zh: '再次按 Esc 清空', en: 'Press Esc again to clear' },
  'new-session-started': { zh: '已新建会话', en: 'New session started' },
  'command-not-found': { zh: '/{{name}}：没有这个命令', en: '/{{name}}: no such command' },
  'command-images-unsupported': {
    zh: '/{{name}} 不接受图片；草稿已保留',
    en: '/{{name}} does not accept images; the draft was preserved',
  },
  'command-images-runtime-unsupported': {
    zh: '/{{name}}：当前命令运行时不支持图片；草稿已保留',
    en: '/{{name}}: this command runtime cannot accept images; the draft was preserved',
  },
  'command-images-limit': {
    zh: '/{{name}}：图片数量或总大小超过当前 profile 限制；草稿已保留',
    en: '/{{name}}: the image batch exceeds this profile\'s limits; the draft was preserved',
  },
  'command-images-missing': {
    zh: '/{{name}}：图片已失效或不可读取（{{paths}}）；草稿已保留',
    en: '/{{name}}: images are stale or unreadable ({{paths}}); the draft was preserved',
  },
  'command-running': {
    zh: '命令仍在执行，请等待本次结果',
    en: 'The command is still running; wait for this attempt to settle',
  },
  'command-changed': {
    zh: '/{{name}} 在图片准备期间发生变化；未执行，草稿已保留',
    en: '/{{name}} changed while its images were prepared; it was not run and the draft was preserved',
  },
  'shell-images-unsupported': {
    zh: 'Shell 命令不接受图片；草稿已保留',
    en: 'Shell commands do not accept images; the draft was preserved',
  },
  'thinking-toggled': { zh: '思考过程：{{state}}', en: 'Thinking display: {{state}}' },
  'thinking-on': { zh: '显示', en: 'shown' },
  'thinking-off': { zh: '隐藏', en: 'hidden' },
  // /tokens、/status、/cost 的 token 口径：provider 的四个桶是互斥计数，
  // 「本次请求上传量」= input+cacheRead+cacheWrite（= prompt 大小），
  // 「会话累计」才是 tokens 计数器。两者不得再并列成一句。
  'tokens-request-upload': {
    zh: '本次请求：上传 {{upload}}（输入 {{input}} · 缓存读 {{read}} · 缓存写 {{write}}）· 命中率 {{rate}}%',
    en: 'This request: {{upload}} uploaded (input {{input}} · cache read {{read}} · cache write {{write}}) · hit rate {{rate}}%',
  },
  'tokens-session-total': {
    zh: '会话累计：未缓存输入 {{input}} · 输出 {{output}}',
    en: 'Session total: {{input}} uncached input · {{output}} output',
  },
  'tokens-session-breakdown': {
    zh: '会话累计：未缓存输入 {{input}} · 输出 {{output}} · 缓存读 {{read}} · 缓存写 {{write}}',
    en: 'Session total: {{input}} uncached input · {{output}} output · {{read}} cache read · {{write}} cache write',
  },

  // ── plugin.ts — /update flow ───────────────────────────────────────
  'update-aborted-no-profile': { zh: 'dsh-tui 更新中止：未解析到 dsh profile。', en: 'dsh-tui update aborted: no dsh profile resolved.' },
  // 0.8.3 launcher alignment bridge: /update only replaces the profile
  // copy; the global `dsh-tui` launcher must be aligned separately.
  'update-launcher-align-unknown': {
    zh: 'Profile 已更新到 v{{version}}。如果你平时使用全局 dsh-tui 命令启动，请同步更新全局启动器：\n  npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@{{version}}\n（--legacy-peer-deps 可绕过 npm 12 的 peer 解析崩溃，全局启动器是瘦壳，跳过全局 peer 解析是安全的）',
    en: 'The profile is now v{{version}}. If you normally launch with the global dsh-tui command, align the global launcher too:\n  npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@{{version}}\n(--legacy-peer-deps works around an npm 12 peer-resolution crash; the global launcher is a thin shim, so skipping global peer resolution is safe.)',
  },
  'update-launcher-outdated': {
    zh: 'Profile 已更新到 v{{profile}}，但全局启动器仍是 v{{launcher}}。请同步更新：\n  npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@{{profile}}\n（--legacy-peer-deps 可绕过 npm 12 的 peer 解析崩溃，见 #459）',
    en: 'The profile is now v{{profile}}, but the global launcher is still v{{launcher}}. Align it with:\n  npm install -g --legacy-peer-deps @deepseek-harness-tui/dsh-tui@{{profile}}\n(--legacy-peer-deps works around an npm 12 peer-resolution crash, see #459.)',
  },

  // ── components/ActivityLine.tsx ──────────────────────────────────────
  'activity-ctx-warn': { zh: '⚠ 上下文', en: '⚠ ctx ' },

  // ── components/ActivityPicker.tsx ─────────────────────────────────────
  'activity-random-each-preset': { zh: '每次随机一个预设', en: 'random preset each time' },

  // ── components/PresetPicker.tsx ──────────────────────────────────────
  'preset-default-tag': { zh: '（默认）', en: ' (default)' },
  'preset-broken-tag': { zh: '（无法加载）', en: ' (failed to load)' },

  // ── channel.ts — reasoning-effort notifications ──────────────────────
  'effort-unavailable': { zh: '推理等级切换不可用（llm 服务未挂载）', en: 'Reasoning effort switching unavailable (llm service not mounted)' },
  'effort-read-failed': { zh: '推理等级读取失败 · {{error}}', en: 'Failed to read reasoning efforts · {{error}}' },
  'effort-single-tier': { zh: '当前模型只有一档推理等级（{{name}}）', en: 'Current model has a single reasoning effort ({{name}})' },
  'effort-unsupported': { zh: '当前模型不支持推理等级切换', en: 'Current model does not support reasoning effort switching' },
  'effort-no-levels-dsh': { zh: '未提供推理档位；/provider 检查自定义模型的 reasoningEfforts 配置', en: 'No effort levels; /provider: check reasoningEfforts for custom providers' },
  'effort-preference-downgraded': { zh: '偏好推理强度 {{preferred}} 不被当前模型支持，已就近降档至 {{applied}}', en: 'Preferred reasoning effort {{preferred}} is unavailable on this model; fell back to the nearest lower tier {{applied}}' },
  'effort-preference-unsupported': { zh: '偏好推理强度 {{preferred}} 不被当前模型支持，且无更低可用档，保持模型默认', en: 'Preferred reasoning effort {{preferred}} is unavailable on this model with no lower tier; keeping the model default' },
  'effort-switched': { zh: '推理强度 → {{name}}', en: 'Reasoning effort → {{name}}' },
  'effort-current': { zh: '当前推理强度 {{name}}', en: 'Current reasoning effort {{name}}' },
  'effort-usage': { zh: '用法：/effort（滑杆）| /effort <id> | /effort status', en: 'Usage: /effort (slider) | /effort <id> | /effort status' },
  'effort-fallback-tier-note': { zh: '该模型没有声明推理档位，这里列出的是通用档位', en: 'This model declares no effort levels; these are the standard ones' },

  // ── channel.ts — Shift+Tab session modes ────────────────────────────
  'mode-switched': { zh: '模式 → {{name}}', en: 'Mode → {{name}}' },
  'mode-default': { zh: '默认', en: 'default' },
  'mode-plan': { zh: '计划模式', en: 'plan mode' },
  'mode-full': { zh: '完全访问', en: 'full access' },
  'mode-plan-unavailable': { zh: '当前 preset 未注册 /plan 命令，无法切换计划模式', en: 'The active preset does not register /plan; cannot toggle plan mode' },
  'mode-switch-failed': { zh: '模式切换失败 · {{err}}', en: 'Mode switch failed · {{err}}' },
  'mode-permission-unregistered': { zh: '当前 preset 未注册 /permission 命令，无法切换权限模式', en: 'The active preset does not register /permission; cannot switch the permission mode' },
  'mode-permission-invoke-failed': { zh: '/permission 切换失败，请重试或查看日志', en: '/permission switch failed; retry or check the logs' },
  'mode-permission-unconfirmed': { zh: '权限切换未被 DSH 确认，模式未改变', en: 'The permission switch was not confirmed by DSH; the mode is unchanged' },
  'mode-permission-no-canonical': { zh: '模式「{{name}}」的 sandbox/approval 组合没有对应权限预设，无法安全切换', en: 'Mode "{{name}}" has no matching permission preset for its sandbox/approval combo; cannot switch safely' },
  'cmd-desc-permission': { zh: '切换权限预设（沙箱模式 + 审批策略）', en: 'Switch the permission preset (sandbox mode + approval policy)' },

  // ── channel/upstream-retry.ts — 上游断链自动重试 ──────────────────────
  'upstream-retry-enabled': { zh: '已为当前渠道 {{routes}} 启用上游断链自动重试（最多重试 5 次；cordis.yml upstreamRetry: false 可关闭）', en: 'Upstream auto-retry enabled for {{routes}} (the route in use) — up to 5 retries per request (opt out with upstreamRetry: false in cordis.yml)' },

  // ── components/LogoV2.tsx ───────────────────────────────────────────
  'logo-tagline': { zh: '探索未至之境！', en: 'Explore the uncharted!' },
  // Star easter egg (bottom welcome line on ~1/20 of mounts, see
  // components/splashEggs.ts): the sentence is split around the repo
  // hyperlink — lead + link + tail — so both halves are translatable and
  // the rendered width can be measured for centering. English stays short
  // on purpose: without OSC 8 support the link degrades to the 38-column
  // URL, and lead+URL+tail has to fit an 80-column terminal without wrapping.
  // 开屏求 star 彩蛋（splashEggs.ts + LogoV2）：平时是 logo-tagline，跨里程碑
  // 时换成"标题 + 数字 + 求星"三行，标题先出、其余两行每秒跟一行。
  'logo-star-title': { zh: '鲸鱼娘好像在等一颗小星星…… ☆', en: 'The whale girl seems to be waiting for a little star… ☆' },
  'logo-star-caught': { zh: '鲸鱼娘捡到一颗小星星啦 ✨', en: 'The whale girl caught a little star ✨' },
  'logo-star-stats': { zh: '已陪你 {{hours}} 小时 · 第 {{launches}} 次打开', en: '{{hours}}h together · launch #{{launches}}' },
  'logo-star-ask': { zh: '喜欢 dshTUI 的话，顺手点亮一颗 {{star}}？（点这一行或 {{key}} 一键支持）', en: 'If you like dsh-TUI, would you light a {{star}}? (click this line or {{key}})' },
  'cmd-desc-star': { zh: '给这个项目点个 star（用 gh 一键）' },
  'star-ok': { zh: '已 star，谢谢！', en: 'Starred — thank you!' },
  'star-no-gh': {
    zh: '没找到 gh（GitHub CLI），已经替你在浏览器里打开仓库页：{{url}}。装一个 gh 就能一键 star：https://cli.github.com',
    en: 'gh (GitHub CLI) is not installed, so I opened the repo page in your browser: {{url}}. Install gh for one-key starring: https://cli.github.com',
  },
  'star-not-authed': {
    zh: 'gh 还没登录，已经替你在浏览器里打开仓库页：{{url}}。想一键 star 就先跑 gh auth login',
    en: 'gh is not logged in, so I opened the repo page in your browser: {{url}}. Run gh auth login for one-key starring',
  },
  'star-failed': {
    zh: '一键 star 没成功：{{detail}}（也可以直接在浏览器里打开 {{url}}）',
    en: 'One-key star failed: {{detail}} (or open {{url}} in a browser)',
  },
  // 99h / 999 次的"求 star"开屏弹窗（StarPrompt.tsx）。正文是维护者定的
  // 原话——诚恳、不催；标题按里程碑取"小时"或"次启动"。**每一行都是
  // 一行**（48 列内不折行），所以排版与作者写的断句完全一致。
  'star-modal-title-hours': { zh: '🐳 已经陪你 {{hours}} 小时了！', en: '🐳 {{hours}} hours together!' },
  'star-modal-title-launches': { zh: '🐳 已经陪你 {{launches}} 次启动了！', en: '🐳 {{launches}} launches together!' },
  'star-modal-body-1': { zh: '不知不觉，dshTUI 已经陪你走了这么久啦。', en: 'Before you noticed, dsh-TUI had already come this far with you.' },
  'star-modal-body-2': { zh: '如果它有让你的 DSH 更好用一点、', en: 'If it made your DSH a little more usable,' },
  'star-modal-body-3': { zh: '更顺手一点，或者只是让你开心了一点——', en: 'a little smoother — or just made you smile —' },
  'star-modal-body-4': { zh: '那就送鲸鱼娘一颗小小的 Star 吧 ⭐', en: 'treat the whale girl to a tiny Star ⭐' },
  'star-modal-body-5': { zh: '每一颗 Star，都会变成我们继续折腾', en: 'Every Star becomes fuel for us to keep tinkering' },
  'star-modal-body-6': { zh: '和把 dshTUI 做得更好的动力！', en: 'and to keep making dsh-TUI better!' },
  'star-modal-star': { zh: '投喂一颗 Star ⭐', en: 'Feed a Star ⭐' },
  'star-modal-open': { zh: '在浏览器中打开 GitHub', en: 'Open GitHub in the browser' },
  'star-modal-working': { zh: '正在点 star…', en: 'Starring…' },
  'star-modal-hint': { zh: '↑↓ 选择 · **Enter** 确认 · **Esc** 下次一定 (´;ω;`)', en: '↑↓ choose · **Enter** confirm · **Esc** next time (´;ω;`)' },
  // star 成功后的庆祝态（星光 + 鲸鱼喷水），几秒后卡片自己收场。
  'star-modal-thanks-title': { zh: '🌟 收到 Star 啦！', en: '🌟 Star received!' },
  'star-modal-thanks-1': { zh: '鲸鱼娘成功接住了一颗小星星 ~', en: 'The whale girl caught a little star ~' },
  'star-modal-thanks-2': { zh: '谢谢你的支持！', en: 'Thank you for your support!' },
  'star-modal-thanks-3': { zh: '这颗 Star 会变成 dshTUI 继续成长的动力。', en: 'This Star becomes fuel for dsh-TUI to keep growing.' },
  'star-modal-thanks-4': { zh: '希望以后，它也能继续陪你走很久。', en: 'May it keep you company for a long time to come.' },
  'star-modal-thanks-hint': { zh: '**Enter** / **Esc** 关闭', en: '**Enter** / **Esc** to close' },
  'coupon-modal-title': { zh: '鲸鱼券', en: 'Whale coupon' },
  'coupon-modal-received': { zh: 'DeepSeek 送你的 {{amount}} {{unit}}鲸鱼券到账啦～', en: 'Your {{amount}} {{unit}} whale coupon from DeepSeek is here ~' },
  'coupon-modal-expiry': { zh: 'Deepy提醒：这张券 {{month}} 月 {{day}} 日 {{time}} 就要过期啦，别忘记用掉哦～', en: 'Deepy says: this coupon expires on {{month}}/{{day}} at {{time}}. Do not forget to use it ~' },
  'account-notice-hint': { zh: 'Enter / Esc {{label}} · ↑↓ 滚动', en: 'Enter / Esc {{label}} · ↑↓ scroll' },
  'account-notice-close': { zh: '关闭', en: 'Dismiss' },
  'account-notice-account-route': { zh: '“{{label}}”需在 DSH 账号页面操作；此处可阅读并关闭消息。', en: '“{{label}}” is available on the DSH account page; this view supports reading and dismissing the message.' },
  'coupon-modal-hint': { zh: '**Enter** / **Esc** 收好鲸鱼券', en: '**Enter** / **Esc** to tuck it away' },
  'logo-tip-prefix': { zh: '提示：', en: 'Tip: ' },
  'logo-tip-more': { zh: '更多技巧', en: 'more tips' },
  // Upstream-drift notice (merged one-liner under the tip; copy explains
  // the problem AND the fix — the command pins the newest validated line this
  // Node can start, or `logo-drift-node` asks for a Node upgrade when none can).
  'logo-drift-newer': {
    zh: 'dsh 引擎为 {{installed}}，比本界面验证过的 {{validated}} 新，可能出现兼容问题；求稳可执行 npm i -g @deepseek-ai/dsh@{{primary}} 降级，或等待 dsh-tui 适配新版。',
    en: 'The dsh engine ({{installed}}) is newer than the {{validated}} this UI is validated against, so issues are possible; downgrade via npm i -g @deepseek-ai/dsh@{{primary}} for stability, or wait for a dsh-tui update.',
  },
  'logo-drift-older': {
    zh: 'dsh 引擎为 {{installed}}，低于本界面验证过的 {{validated}}，部分功能可能不可用；建议执行 npm i -g @deepseek-ai/dsh@{{primary}} 升级。',
    en: 'The dsh engine ({{installed}}) is older than the {{validated}} this UI is validated against; some features may be missing. Upgrade via npm i -g @deepseek-ai/dsh@{{primary}}.',
  },
  'logo-drift-mixed': {
    zh: '检测到 dsh 引擎多版本混装（{{installed}}），容易出现奇怪问题；建议执行 npm i -g @deepseek-ai/dsh@{{primary}} 统一版本。',
    en: 'Mixed dsh engine versions detected ({{installed}}), which can cause odd behavior; unify them via npm i -g @deepseek-ai/dsh@{{primary}}.',
  },
  'logo-drift-broken': {
    zh: 'dsh 引擎版本异常（{{installed}}），本界面验证过 {{validated}}；建议执行 npm i -g @deepseek-ai/dsh@{{primary}} 重装。',
    en: 'Unexpected dsh engine versions ({{installed}}); this UI is validated against {{validated}}. Reinstall via npm i -g @deepseek-ai/dsh@{{primary}}.',
  },
  'logo-drift-node': {
    zh: 'dsh 引擎为 {{installed}}，与本界面验证过的 {{validated}} 不一致；但验证过的 dsh 都无法在当前 Node {{current}} 上启动，请先把 Node 升级到 {{node}}，再安装 dsh。',
    en: 'The dsh engine ({{installed}}) does not match the {{validated}} this UI is validated against, and no validated dsh starts on this Node {{current}}. Upgrade Node to {{node}} before reinstalling dsh.',
  },

  // ── components/PromptInput.tsx ──────────────────────────────────────
  'input-sent-after-turn': { zh: '已发送，当前回合结束后处理', en: 'Sent, processed after the current turn' },
  'input-injected': { zh: '已从编辑器发送', en: 'Sent from editor' },
  'input-interrupted-next': { zh: '已插话 · 下一步立即处理', en: 'Interrupted · processed next' },
  'input-steer-pending': { zh: '已插话；中断尚未生效，等待回合恢复后再处理', en: 'Steered; the interrupt has not taken effect — held until the turn can advance' },
  'input-queued-after-turn': { zh: '已排队 · 回合结束后处理', en: 'Queued · processed after the turn' },
  'input-queue-full': { zh: '追问队列已满（最多 {{max}} 条），消息已暂存到待发区', en: 'Follow-up queue is full (max {{max}}); message held in dock' },
  'input-cannot-retract': { zh: '无法撤回：消息可能已被处理，或当前版本不支持', en: 'Cannot retract: the message may already be processed, or this version doesn\'t support it' },
  'input-retracted': { zh: '已撤回，可编辑后重新发送', en: 'Retracted, editable and resendable' },
  'input-empty': { zh: '输入为空，没有可发送的内容', en: 'Empty input, nothing to send' },
  'input-interrupt-immediate': { zh: '已打断当前回合，正在立即处理', en: 'Interrupted current turn, processing immediately' },
  'input-interrupt-deferred': { zh: '中断尚未生效：消息已排队，回合结束后处理；若持续卡住，可用 /restart', en: 'The interrupt has not taken effect yet: messages are queued until the turn ends. If it stays stuck, use /restart' },
  'input-clipboard-empty': { zh: '剪贴板为空', en: 'Clipboard is empty' },
  'input-editor-unavailable': { zh: '错误：未配置编辑器。请设置 $VISUAL 或 $EDITOR 环境变量。', en: 'Error: No editor configured. Set $VISUAL or $EDITOR environment variable.' },
  'input-editor-failed': { zh: '外部编辑器失败：{{name}}', en: 'External editor failed: {{name}}' },
  'input-clipboard-read-failed': { zh: '读取剪贴板失败', en: 'Failed to read the clipboard' },
  'input-clipboard-unavailable': { zh: '无法读取剪贴板：没有可用的 wl-paste / xclip / xsel（未安装或会话不可连接）', en: 'Cannot read clipboard: no usable wl-paste / xclip / xsel (not installed or session unreachable)' },
  'input-clipboard-unavailable-wsl': { zh: '无法读取剪贴板：WSL 下请安装 wl-clipboard（需要 WSLg），或启用 Windows interop 以调用 powershell.exe', en: 'Cannot read clipboard: in WSL install wl-clipboard (needs WSLg) or enable Windows interop so powershell.exe is reachable' },
  'input-image-pasted': { zh: '已粘贴图片 {{token}}', en: 'Pasted image {{token}}' },
  'input-image-pasted-adjusted': { zh: '已粘贴图片 {{token}}（{{detail}}）', en: 'Pasted image {{token}} ({{detail}})' },
  'input-image-detail-resized': { zh: '已缩放至 {{width}}×{{height}}', en: 'resized to {{width}}×{{height}}' },
  'input-image-detail-converted': { zh: '{{from}} 已转 {{to}}', en: '{{from}} converted to {{to}}' },
  'input-image-detail-converted-flattened': { zh: '{{from}} 已转 {{to}}，透明区域已填白', en: '{{from}} converted to {{to}}, transparency filled white' },
  'input-image-paste-failed': { zh: '粘贴图片失败：{{err}}', en: 'Could not paste image: {{err}}' },
  'input-image-paste-limit': { zh: '图片数量超过当前配置的单条消息上限', en: 'Image count exceeds the per-message limit for this profile' },
  'input-image-format-unsupported': { zh: '剪贴板图片格式不受支持；请使用 PNG、JPEG、WebP 或 GIF', en: 'Clipboard image format is unsupported; use PNG, JPEG, WebP, or GIF' },
  'input-pending-steer-label': { zh: '插话 · 下一步送达', en: 'Steer · delivered next' },
  'input-pending-queue-label': { zh: '排队 · 回合结束后送达', en: 'Queued · delivered after the turn' },
  'input-pending-actions-hint': { zh: '撤回 · Esc 打断并暂存排队消息', en: 'Retract · Esc interrupts and holds the queue' },
  'input-pending-actions-hint-disposed': { zh: '撤回', en: 'Retract' },
  'input-pending-dock-label': { zh: '已暂存 · 打断后保留，不会自动发送', en: 'Held · kept after the interrupt, not sent automatically' },
  'input-pending-orphan-label': { zh: '已暂存 · 未送达，不会自动发送', en: 'Held · not delivered, not sent automatically' },
  'input-pending-dock-hint': { zh: '按 ↑ 编辑排队消息，⏎ 立即发送', en: 'Press ↑ to edit queued messages, ⏎ to send now' },
  'input-pending-dock-hint-disposed': { zh: '会话已结束：/new 或 /restart 后，⏎ 发送暂存消息，↑ 编辑', en: 'Session ended: after /new or /restart, ⏎ sends the held messages and ↑ edits them' },
  'input-pending-dock-hint-working': { zh: '按 ↑ 编辑排队消息，回合结束后 ⏎ 发送', en: 'Press ↑ to edit queued messages, ⏎ sends after the turn' },
  'input-dock-sent': { zh: '已发送 {{n}} 条暂存消息', en: 'Sent {{n}} held message(s)' },
  'input-dock-swapped': { zh: '已交换：草稿暂存，所点消息回到输入框（Ctrl+Z 换回）', en: 'Swapped: the draft is held and the picked message is back in the input (Ctrl+Z swaps back)' },
  // No ⏎ here: whether ⏎ sends now or only after /new depends on the session,
  // and the dock hint below says which (#1651).
  'input-orphans-held': { zh: '{{count}} 条排队消息没有送达，已暂存：按 ↑ 编辑', en: { one: '{{count}} queued message was not delivered and is held: ↑ to edit', other: '{{count}} queued messages were not delivered and are held: ↑ to edit' } },
  'input-dock-session-disposed': { zh: '会话已结束，暂存消息仍保留；/new 开新会话或 /restart 恢复该会话后按 ⏎ 发送', en: 'This session has ended; held messages are kept. After /new or /restart, ⏎ sends them' },
  'input-dock-confirming': { zh: '{{n}} 条暂存消息还在等打断完成，稍后再发送或编辑', en: '{{n}} held message(s) are waiting for the interrupt to finish; send or edit again in a moment' },
  // U+30FB (not U+00B7): the separator participates in the folded-chip
  // width arithmetic; U+00B7 is EA-ambiguous and paints 2 cells on CJK
  // terminal fonts while the model measures 1 (see PromptInput foldBadge).
  'input-fold-stats': { zh: '{{lines}} 行・{{chars}} 字', en: '{{lines}} lines・{{chars}} chars' },
  'input-fold-hover': { zh: '悬停查看', en: 'hover to peek' },
  'input-fold-peek-footer': { zh: '… 共 {{lines}} 行・点击展开编辑', en: '… {{lines}} lines total・click to edit' },

  // ── 全屏草稿编辑（PromptInput 展开态 + PromptEditor Layer）─────────
  'input-expand-editor-title': { zh: '草稿编辑', en: 'Draft editor' },
  'input-expand-editor-position': { zh: '行 {{line}} · 列 {{col}}', en: 'Ln {{line}}, Col {{col}}' },
  'input-expand-editor-scroll': { zh: '滚轮翻动 · 光标行自动跟随', en: 'wheel scrolls · caret row follows' },
  'input-expand-editor-send': { zh: '发送', en: 'Send' },
  'input-expand-editor-collapse': { zh: '收起', en: 'Collapse' },
  'input-expand-editor-hint-send': { zh: 'Ctrl+Enter 发送', en: 'Ctrl+Enter sends' },
  'input-expand-editor-hint-collapse': { zh: 'Esc 收起', en: 'Esc collapses' },

  // ── messages/AssistantToolUseMessage.tsx（工具卡头部悬停元数据浮层）─────
  // 头部已完整显示标题/参数时，悬停不再重复可见文本，改弹卡片元数据：
  // 开始/结束/失败时刻、退出码与信号（这些头部都没有）。时长不入内——
  // settled 卡的头部 chip（`· 5m30s`）与运行中卡的 body 已显示时长。
  'tool-tip-started': { zh: '开始 {{time}}', en: 'started {{time}}' },
  'tool-tip-finished': { zh: '结束 {{time}}', en: 'finished {{time}}' },
  'tool-tip-failed': { zh: '失败 {{time}}', en: 'failed {{time}}' },
  'tool-tip-exit': { zh: '退出码 {{code}}', en: 'exit {{code}}' },
  'tool-tip-signal': { zh: '信号 {{name}}', en: 'signal {{name}}' },

  // ── 工具卡本体（AssistantToolUseMessage.tsx / SplitDiffView.tsx）─────
  // 工具名走 `tool-name-*` 家族：displayName() 用字面键映射表查字典（键在
  // 代码里以字面量出现，无需登记 DYNAMIC_PREFIXES）。bash / powershell 是
  // 产品名，zh 不译；未登记的 id（插件、上游新增）回退首字母大写——那是
  // 名字不是文案，没有可翻译的内容。
  'tool-name-powershell': { zh: 'PowerShell', en: 'PowerShell' },
  'tool-name-read': { zh: '读取', en: 'Read' },
  'tool-name-glob': { zh: '文件搜索', en: 'Glob' },
  'tool-name-grep': { zh: '内容搜索', en: 'Grep' },
  'tool-name-write': { zh: '写入', en: 'Write' },
  // `apply_patch` 的卡头是 `Patch(<目标>)`（dsh-adapter/patch-tool.ts）：
  // 与 Bash 一样按工具名保留英文，未命中标题的回退卡也用它，避免露出
  // 带下划线的 `Apply_patch`。
  'tool-name-apply_patch': { zh: 'Patch', en: 'Patch' },
  'tool-name-todo_write': { zh: '待办清单', en: 'TodoWrite' },
  'tool-name-subagent': { zh: '子代理', en: 'Task' },
  // `present` 的交付卡：工具名 + 文件计数标题（卡头 `交付(2 个文件)`）。
  'tool-name-present': { zh: '交付', en: 'Present' },
  'tool-present-files': { zh: '{{count}} 个文件', en: { one: '{{count}} file', other: '{{count}} files' } },
  // 交付卡的多图缩略图带：超过上限的图片只报数量。
  'present-strip-more': { zh: '另有 {{count}} 张图', en: { one: '{{count}} more image', other: '{{count}} more images' } },
  // Agent Teams tools (dsh-adapter/team-tools.ts supplies these as displayKey).
  'tool-name-team-message': { zh: '团队消息', en: 'Message' },
  'tool-name-team-roster': { zh: '团队成员', en: 'Team' },
  'tool-name-team-wait': { zh: '等待团队', en: 'Wait' },
  'tool-name-team-interrupt': { zh: '中断成员', en: 'Interrupt' },
  'tool-name-team-task': { zh: '任务板', en: 'Tasks' },
  'tool-name-web_search': { zh: '联网搜索', en: 'WebSearch' },
  'tool-name-multiedit': { zh: '多处编辑', en: 'MultiEdit' },
  'tool-name-notebookedit': { zh: '笔记本编辑', en: 'NotebookEdit' },
  'tool-name-webfetch': { zh: '网页抓取', en: 'WebFetch' },
  'tool-name-skill': { zh: '技能', en: 'Skill' },
  // 正文错误行与运行中占位（区别于上面 tooltip 的短促小写风格）：
  'tool-exit-code': { zh: '退出码 {{code}}', en: 'Exit code {{code}}' },
  'tool-killed-signal': { zh: '被信号 {{name}} 终止', en: 'Killed by signal {{name}}' },
  'tool-running-elapsed': { zh: '运行中…（{{duration}}）', en: 'Running… ({{duration}})' },
  'diff-patch-added': { zh: '新文件', en: 'new file' },
  'diff-patch-deleted': { zh: '已删除', en: 'deleted' },
  'tool-live-omitted': { zh: '… 已省略 {{count}} 行', en: { one: '… {{count}} line omitted', other: '… {{count}} lines omitted' } },
  // 搜索结果截断行（search 卡 paths 形态）：
  'search-results-total': { zh: '…（共 {{n}} 条）', en: '… ({{n}} total)' },
  'worktree-result-base': { zh: '基于 {{from}}（{{commit}}）', en: 'from {{from}} ({{commit}})' },
  // 按行折叠的溢出提示：卡片正文行预算（capLines）、终端卡多行命令折叠
  // （foldTerminalCommand）、分屏 diff 隐藏行（SplitDiffView）。按字符折叠
  // 的行内标记见 long-line-folded。
  'lines-folded-expand': { zh: '… +{{n}} 行（{{key}} 展开）', en: '… +{{n}} lines ({{key}} to expand)' },
  // 工具卡折叠量（行/字符）与展开态的「只是预览」说明。
  'tool-card-lines-unit': { zh: '{{n}} 行', en: '{{n}} lines' },
  'tool-card-chars-unit': { zh: '{{n}} 字符', en: '{{n}} chars' },
  'tool-card-lines-hidden': { zh: '… 已折叠 {{parts}}（{{key}} 展开）', en: '… folded {{parts}} ({{key}} to expand)' },
  'tool-card-source-truncated': { zh: '原始数据已折叠：以上是预览，全文保留在会话日志里', en: 'Source folded: the above is a preview; the session log keeps the full text' },
  'tool-card-full-unavailable': { zh: '以上是整理后的视图，没有保留可展开的原始全文', en: 'Formatted view above; no raw full text was kept to expand' },
  'tool-card-window-shown': { zh: '… 只显示前 {{shown}}/{{total}} 行（全文仍保留）', en: '… showing the first {{shown}}/{{total}} lines (the full text is kept)' },
  // 双栏展开态的窗口按「换行后的屏幕行」计（一条源行可能占多行），与上面按源行计
  // 的 unified 卡不是同一个单位，故单独一条文案，避免「N/M 行」被读成源行数。
  'tool-card-window-shown-wrapped': { zh: '… 只显示前 {{shown}}/{{total}} 个换行后的行', en: '… showing the first {{shown}}/{{total}} wrapped rows' },
  // 单回合用量行（/tokens、/cost、底栏 hover）。缓存段只在后端上报了缓存
  // token 时显示，未上报不当作 0。
  'usage-turn-summary': { zh: '本轮', en: 'turn' },
  'usage-cache-read': { zh: '读 {{n}}', en: 'read {{n}}' },
  'usage-cache-write': { zh: '写 {{n}}', en: 'write {{n}}' },
  'usage-cache-segment': { zh: '缓存 {{parts}}', en: 'cache {{parts}}' },
  'usage-retry-segment': { zh: '重试 {{n}} 次', en: '{{n}} retries' },
  'usage-turn-outcome-interrupted': { zh: '已中断', en: 'interrupted' },
  'usage-turn-outcome-error': { zh: '未完成', en: 'unfinished' },
  'usage-sampled-at': { zh: '截至 {{time}}', en: 'as of {{time}}' },
  'usage-last-turn': { zh: '上一轮', en: 'last turn' },

  // ── components/SuggestionCard.tsx（/ 命令菜单 · @ 文件菜单）─────────
  'sugg-commands-title': { zh: '命令', en: 'commands' },
  'sugg-files-title': { zh: '文件', en: 'files' },
  // The `@` popup once a plugin provider (tuiMentions) contributed rows.
  'sugg-mentions-title': { zh: '提及', en: 'mentions' },
  'sugg-count': { zh: '共 {{n}} 项', en: '{{n}} items' },
  'sugg-more-above': { zh: '↑{{n}}', en: '↑{{n}}' },
  'sugg-more-below': { zh: '↓{{n}}', en: '↓{{n}}' },
  // 二级补全子项描述（/lang /theme /effort /preset /activity 的 children）
  'sugg-status-desc': { zh: '显示当前选择', en: 'Show the current choice' },
  'sugg-lang-zh-desc': { zh: '切换界面语言到中文', en: 'Switch the UI language to Chinese' },
  'sugg-lang-en-desc': { zh: '切换界面语言到英文', en: 'Switch the UI language to English' },
  'sugg-theme-auto-desc': { zh: '跟随终端背景自动切换', en: 'Follow the terminal background' },
  'sugg-theme-builtin-desc': { zh: '内置主题', en: 'Built-in theme' },
  'sugg-theme-user-desc': { zh: '用户主题（{{base}} 基底）', en: 'User theme ({{base}} base)' },
  'sugg-theme-plugin-desc': { zh: '插件主题（{{base}} 基底）', en: 'Plugin theme ({{base}} base)' },
  'sugg-effort-level-desc': { zh: '思考强度档位', en: 'Reasoning effort level' },
  'sugg-activity-frames-desc': { zh: '列出或切换动画帧预设', en: 'List or switch frame presets' },
  'sugg-activity-frame-desc': { zh: '动画帧预设', en: 'Animation frame preset' },
  'sugg-color-reset-desc': { zh: '清除会话颜色，恢复主题默认', en: 'Clear the session color' },
  'sugg-mcp-reconnect-desc': { zh: '重新连接一个 MCP 服务器', en: 'Reconnect an MCP server' },
  'sugg-mcp-toggle-desc': { zh: '开启或关闭一个 MCP 服务器', en: 'Turn an MCP server on or off' },
  'sugg-mcp-server-desc': { zh: 'MCP 服务器', en: 'MCP server' },
  'sugg-mcp-on-desc': { zh: '开启该服务器', en: 'Enable the server' },
  'sugg-mcp-off-desc': { zh: '关闭该服务器', en: 'Disable the server' },
  'sugg-color-name-desc': { zh: '会话强调色', en: 'Session accent color' },

  // ── dsh-adapter/plugin.ts（/settings 渲染设置）───────────────────────
  'settings-fullscreen-restart': { zh: '全屏设置已保存，重启 dsh-tui 后生效', en: 'Fullscreen preference saved — restart dsh-tui to apply' },
  'settings-launchpad-restart': { zh: '启动页设置已保存，重启 dsh-tui 后生效', en: 'Launchpad preference saved — restart dsh-tui to apply' },
  'settings-terminal-images-restart': { zh: '图片预览设置已保存，使用 /restart 重启 TUI 后生效', en: 'Image preview preference saved — use /restart to apply' },
  'settings-fullscreen-migrated': { zh: '全屏已是出厂默认（已清除更新前的 inline 选择）；偏好 inline 可在 /settings 改回', en: 'Fullscreen is now the factory default (pre-update inline choice cleared); prefer inline? Switch back in /settings' },

  // ── components/HelpMenu.tsx ─────────────────────────────────────────
  'help-for-commands': { zh: '/ 查看命令', en: '/ for commands' },
  'help-this-help': { zh: '? 查看本帮助', en: '? for this help' },
  'help-verbose-output': { zh: '{{key}} 详细输出', en: '{{key}} for verbose output' },
  'help-open-trajectory': { zh: '{{key}} 打开会话轨迹', en: '{{key}} to open trajectory' },
  'help-search-history': { zh: '{{key}} 搜索历史', en: '{{key}} to search history' },
  'help-interrupt': { zh: 'ctrl+c 打断', en: 'ctrl+c to interrupt' },
  'help-exit': { zh: 'ctrl+d 退出', en: 'ctrl+d to exit' },
  'help-redraw': { zh: '{{key}} 重绘', en: '{{key}} to redraw' },
  'help-clear-input': { zh: 'esc 清空输入', en: 'esc to clear input' },
  'help-history-nav': { zh: '↑/↓ 历史', en: '↑/↓ for history' },
  'help-move-cursor': { zh: '←/→ 移动光标', en: '←/→ to move cursor' },
  'help-word-jumps': { zh: '{{mod}}←/→ 或 Alt/Option+←/→ 按词跳转', en: '{{mod}}←/→ or Alt/Option+←/→ for word jumps' },
  'help-complete-command': { zh: 'tab 补全命令', en: 'tab to complete command' },
  'help-cycle-mode': { zh: 'shift+tab 切换模式', en: 'shift+tab to cycle mode' },
  'help-open-editor': { zh: '{{key}} 打开编辑器', en: '{{key}} to open editor' },
  'help-fold-todos': { zh: '{{key}} 运行时折叠／空闲时隐藏待办', en: '{{key}} to fold running / hide idle todos' },
  'goal-todo-hide-hint': { zh: '{{key}} 隐藏／恢复', en: '{{key}} to hide/restore' },
  'goal-todo-fold-hint': { zh: '{{key}} 折叠', en: '{{key}} to fold' },
  // ── goal budget and the backend-neutral /goal (src/channel/goal-command.ts)
  'goal-budget-used': { zh: '已用 {{used}} / {{budget}} tokens · {{time}}', en: 'Used {{used}} / {{budget}} tokens · {{time}}' },
  'goal-budget-used-open': { zh: '已用 {{used}} tokens · {{time}}', en: 'Used {{used}} tokens · {{time}}' },
  'goal-phase-active': { zh: '进行中', en: 'active' },
  'goal-phase-paused': { zh: '已暂停', en: 'paused' },
  'goal-phase-blocked': { zh: '受阻', en: 'blocked' },
  'goal-phase-complete': { zh: '已完成', en: 'complete' },
  'goal-backend-none': { zh: '当前没有目标', en: 'No goal is set' },
  'goal-backend-usage': { zh: '用法：/goal <目标>（可加 --budget 50k 设 token 预算）· /goal pause · /goal resume · /goal clear', en: 'Usage: /goal <objective> (add --budget 50k for a token budget) · /goal pause · /goal resume · /goal clear' },
  'goal-backend-objective': { zh: '目标：{{objective}}', en: 'Goal: {{objective}}' },
  'goal-backend-phase': { zh: '状态：{{phase}}', en: 'Status: {{phase}}' },
  'goal-backend-rounds': { zh: '轮次：{{started}}/{{max}}', en: 'Rounds: {{started}}/{{max}}' },
  'goal-backend-blocked': { zh: '受阻原因：{{message}}', en: 'Blocked: {{message}}' },
  'goal-backend-bad-budget': { zh: '无效的 token 预算「{{value}}」（例：50000、50k、1.5m）', en: 'Invalid token budget "{{value}}" (e.g. 50000, 50k, 1.5m)' },
  'goal-backend-missing-objective': { zh: '请写出目标内容：/goal <目标>', en: 'Say what the goal is: /goal <objective>' },
  'goal-backend-set': { zh: '已设置目标', en: 'Goal set' },
  'goal-backend-paused': { zh: '目标已暂停', en: 'Goal paused' },
  'goal-backend-resumed': { zh: '目标已恢复', en: 'Goal resumed' },
  'goal-backend-cleared': { zh: '目标已清除', en: 'Goal cleared' },
  'help-commands-title': { zh: '命令：', en: 'commands:' },
  'help-scroll-hint': {
    zh: '↑/↓ 滚动 · PgUp/PgDn 翻页 · Home/End 首尾 · Esc 关闭',
    en: '↑/↓ scroll · PgUp/PgDn page · Home/End jump · Esc close',
  },
  'tips-title': { zh: '使用技巧（快捷键 · 命令 · 工作流 · 个性化 · 避坑）', en: 'Usage tips (shortcuts · commands · workflow · display · gotchas)' },
  'tips-hint': { zh: '↑/↓ 滚动 · Esc 关闭', en: '↑/↓ scroll · Esc to close' },

  // ── components/TurnInterruptedRow.tsx ────────────────────────────────
  'session-stopped': { zh: '会话已停止', en: 'Session stopped' },
  'interrupted-by-user': { zh: '已打断 ', en: 'Interrupted ' },
  'interrupted-ask-next': { zh: '· 接下来想让 DeepSeek 做什么？', en: '· What should DeepSeek do instead?' },
  'interrupted-ask-backend': { zh: '· 接下来想让 {{name}} 做什么？', en: '· What should {{name}} do instead?' },

  // ── components/MessageList.tsx ──────────────────────────────────────
  'load-earlier': { zh: ' ↑ 加载更早消息（会话日志完整，/export 导出全文） ', en: ' ↑ load earlier messages (full session log; /export for full text) ' },
  'show-previous-messages': { zh: ' {{key}} 显示前 {{n}} 条消息 ', en: ' {{key}} to show {{n}} previous messages ' },

  // ── screens/Chat.tsx (/resume) ──────────────────────────────────────
  'resume-resumed': { zh: '已恢复会话', en: 'Session resumed' },

  // ── channel/agent-view-projection.ts + background-action.ts (session overview) ─
  'agentview-empty-prompt': { zh: '派发内容不能为空', en: 'Dispatch prompt cannot be empty' },
  'agentview-dispatch-unavailable': { zh: '无法派发后台会话——agent 服务不可用', en: 'Cannot dispatch a background session — the agent service is unavailable' },
  'agentview-dispatch-failed': { zh: '后台会话创建失败 · {{err}}', en: 'Background session creation failed · {{err}}' },
  'agentview-reply-empty': { zh: '回复内容为空', en: 'Reply is empty' },
  'agentview-reply-stopped': { zh: '该会话未运行——回车切换进去后回复', en: 'This session is not running — press Enter to attach and reply' },
  // Approval panel annotation for a background session's ask.
  'approval-background-agent': { zh: '来自后台会话 {{id}} 的审批请求', en: 'Approval request from background session {{id}}' },
  // Prompt footer session navigation: the ← affordance's hint.
  'input-background-hint-count': { zh: '← {{n}} 个会话等待输入', en: '← {{n}} agents' },
  'input-background-hint-idle': { zh: '← 会话总览', en: '← for agents' },

  // ── screens/Settings.tsx (/settings, issue #165) ───────────────────
  'settings-title': { zh: '插件设置', en: 'Plugin settings' },
  'settings-unavailable': { zh: '设置服务未挂载——只读', en: 'settings service absent — read-only' },
  'settings-empty': { zh: '没有可配置的插件设置（尚无插件注册设置区块）', en: 'No configurable plugin settings (no plugin has registered a section)' },
  'settings-group-empty': { zh: '此分组没有可配置字段', en: 'No configurable fields in this group' },
  'settings-section-unavailable': { zh: '命名空间未注册', en: 'namespace not served' },
  'settings-badge-restart': { zh: '重启生效', en: 'applies on restart' },
  'settings-badge-unreadable': { zh: '设置文件无法读取——已回退默认；保存前会先备份原文件', en: 'settings file unreadable — defaults shown; saving backs up the original first' },
  'settings-badge-recovered': { zh: '损坏的设置文件已备份到 {{backup}}', en: 'the broken settings file was backed up to {{backup}}' },
  'settings-badge-dirty': { zh: '未保存', en: 'unsaved' },
  'settings-badge-saving': { zh: '保存中', en: 'saving' },
  'settings-badge-failed': { zh: '保存失败', en: 'save failed' },
  'settings-field-customized': { zh: '已自定义', en: 'customized' },
  'settings-field-empty': { zh: '（未设置）', en: '(unset)' },
  'settings-field-invalid': { zh: '无效输入', en: 'invalid' },
  'settings-secret-set': { zh: '●●●●●●（已配置）', en: '●●●●●● (configured)' },
  'settings-secret-unset': { zh: '（未配置）', en: '(not configured)' },
  'settings-secret-staged': { zh: '（待保存）', en: '(pending save)' },
  'settings-saved': { zh: '已保存 {{ns}}', en: 'Saved {{ns}}' },
  'settings-save-failed': { zh: '保存 {{ns}} 失败——请重试', en: 'Saving {{ns}} failed — please retry' },
  'settings-secret-ref-reserved': { zh: '凭据 {{ref}} 由宿主保留，写入被拒绝：第三方设置区块不能覆盖宿主共享凭据', en: 'Credential {{ref}} is reserved by the host; write rejected: third-party settings sections cannot overwrite host-shared credentials' },
  'settings-web-key-changed': { zh: '搜索/抓取密钥设置已变化（端点、密钥引用或提供者），请重新打开设置后输入密钥', en: 'Search/Fetch key settings changed (endpoint, key reference, or provider). Reopen settings and enter the key again.' },
  // /settings 里 sidePanel.panels 的勾选列表。
  'settings-panels-unclaimed': { zh: '暂无面板使用此 id：先保留，等插件注册后生效', en: 'No panel uses this id yet; kept until a plugin registers it' },
  'settings-panels-temporary': { zh: '临时面板 #{{n}} · 仅本次运行，不保存', en: 'Temporary panel #{{n}} · this run only, not saved' },
  'settings-panels-legacy-anonymous': { zh: '旧匿名地址无法识别，请移除并重新选择面板', en: 'Old anonymous address: remove it and select the panel again' },
  'settings-panels-plugin': { zh: '插件面板（{{plugin}}）', en: 'Plugin panel ({{plugin}})' },
  'settings-panels-advanced': { zh: '高级：编辑原始面板列表', en: 'Advanced: edit raw panel list' },
  'settings-fields-advanced': { zh: '高级：编辑原始字段列表', en: 'Advanced: edit raw field list' },
  'settings-fields-unclaimed': { zh: '未认领：先保留，等插件注册后生效', en: 'Unclaimed; kept until a plugin registers it' },
  'settings-fields-moved': { zh: '改自 {{slot}}', en: 'moved from {{slot}}' },
  'settings-fields-slot-left-tail': { zh: '左组末尾', en: 'Left group tail' },
  'settings-fields-slot-right-head': { zh: '右组开头', en: 'Right group head' },
  'settings-fields-slot-right-tail': { zh: '右组末尾', en: 'Right group tail' },
  'settings-panels-min-one': { zh: '至少保留一个启用的面板', en: 'Keep at least one panel enabled' },
  'settings-page-general': { zh: '常规', en: 'General' },
  'settings-hint-list': { zh: '**Enter** 进入/编辑/切换（改动即保存） · Esc 退出', en: '**Enter** open/edit/toggle (auto-saves) · Esc exit' },
  'settings-hint-list-pages': { zh: '**Enter** 进入/编辑/切换（改动即保存） · **Tab** 切换页 · Esc 退出', en: '**Enter** open/edit/toggle (auto-saves) · **Tab** switch page · Esc exit' },
  'settings-hint-group': { zh: '**Enter** 编辑/切换（改动即保存） · Esc 返回', en: '**Enter** edit/toggle (auto-saves) · Esc back' },
  'settings-hint-edit': { zh: '**Enter** 确认并保存 · Esc 取消', en: '**Enter** to confirm & save · Esc to cancel' },

  // ── 会话与工作区列表行：行、计数、筛选、预览 ─────────────────────────
  'session-resume-failed': { zh: '恢复会话失败 · {{err}}', en: 'Resuming the session failed · {{err}}' },
  'session-when-now': { zh: '刚刚', en: 'just now' },
  'session-when-minutes': { zh: '{{n}} 分钟前', en: '{{n}}m ago' },
  'session-when-hours': { zh: '{{n}} 小时前', en: '{{n}}h ago' },
  'session-when-days': { zh: '{{n}} 天前', en: '{{n}}d ago' },
  'session-when-date': { zh: '{{month}} 月 {{day}} 日', en: '{{month}}/{{day}}' },
  'session-children': { zh: '{{n}} 个子运行', en: '{{n}} runs' },
  'session-kind-root': { zh: '对话', en: 'Conversation' },
  'session-kind-fork': { zh: '回溯分支', en: 'Rewound branch' },
  'session-kind-subagent': { zh: '子 agent 运行', en: 'Sub-agent run' },
  'session-project-unknown': { zh: '（未记录目录）', en: '(no directory recorded)' },
  'session-workspace-all': { zh: '全部工作目录', en: 'All working directories' },
  'session-workspace-current': { zh: '当前', en: 'current' },
  'session-workspace-project-count': { zh: '{{n}} 个目录', en: '{{n}} directories' },
  'session-workspace-all-detail': { zh: '跨目录浏览 · {{n}} 个会话', en: 'browse across directories · {{n}} sessions' },
  'session-workspace-empty': { zh: '暂无历史会话', en: 'no history yet' },
  // Right-click session menu items (components/sessions/SessionListRow.tsx).
  'resume-menu-pin': { zh: '固定到顶部', en: 'Pin to top' },
  'resume-menu-unpin': { zh: '取消固定', en: 'Unpin' },
  // Session pinning (supervisor toasts + persisted pin state).
  'resume-pin-save-failed': { zh: '固定状态保存失败，未应用更改', en: 'Could not save pin; no change was applied' },
  'session-count-shown': { zh: '{{n}} 个会话', en: '{{n}} sessions' },
  'session-preview-times': { zh: '创建于 {{created}} · 最后活动 {{updated}}', en: 'created {{created}} · last active {{updated}}' },
  'session-preview-loading': { zh: '正在读取会话结尾…', en: 'Reading the end of this session…' },
  'session-preview-empty': { zh: '这个会话没有可预览的往来消息', en: 'No exchanges to preview in this session' },

  // ── picker 通用快捷键提示（整句本地化，zh 不用 "to" 结构；**段** 渲染为粗体主快捷键）─
  'hint-confirm-exit': { zh: '**Enter** 确认 · Esc 退出', en: '**Enter** to confirm · Esc to exit' },
  'hint-select-exit': { zh: '**Enter** 选择 · Esc 退出', en: '**Enter** to select · Esc to exit' },
  'hint-fill-exit': { zh: '**Enter** 填入命令 · Esc 退出', en: '**Enter** to insert · Esc to exit' },
  'hint-rewind-back': { zh: '**Enter** 回退 · Esc 返回', en: '**Enter** to rewind · Esc to back' },
  'statusline-hint-select': { zh: 'esc 返回输入', en: 'esc to return to input' },
  'statusline-hint-working': { zh: 'esc 中断', en: 'esc to interrupt' },
  'statusline-hint-interrupting': { zh: '中断中…', en: 'interrupting…' },
  'statusline-hint-shortcuts': { zh: '? 查看快捷键', en: '? for shortcuts' },
  // ── 底栏字段 hover 明细（补充行读出；技术标签 ctx/free/read 等保持不译）──
  'status-detail-session-id': { zh: '会话日志目录与此 id 同名', en: 'the session log directory is named after this id' },
  'status-detail-mode': { zh: '点击或 /permission 切换权限模式', en: 'click or /permission to switch the permission mode' },
  'status-detail-model': { zh: '点击或 /model 切换模型', en: 'click or /model to switch the model' },
  'status-detail-effort': { zh: '点击或 /effort 调整推理强度', en: 'click or /effort to adjust reasoning effort' },
  'hint-ext-dialog-input': { zh: '**Enter** 确认 · Esc 取消', en: '**Enter** to confirm · Esc to cancel' },
  'hint-adjust-done': { zh: '**←/→** 调整 · Enter/Esc 完成', en: '**←/→** to adjust · Enter/Esc to done' },
  'hint-history-search': { zh: '↑/↓ 选择 · **Enter** 确认 · Esc 取消', en: '↑/↓ to navigate · **Enter** to select · Esc to cancel' },
  'hint-expand-ctrl-o': { zh: '（{{key}} 展开）', en: '({{key}} to expand)' },
  // 转录里的超长单行（utils/fold-long-lines.ts）：行尾内联标记。鼠标点整行
  // （工具卡点卡面）即可展开/收起，键盘走 transcript 键（默认 ctrl+o）—— 两种都写进文案。
  'long-line-folded': { zh: '… 已折叠 {{n}} 字符（点击或 {{key}} 展开）', en: '… {{n}} chars folded (click or {{key}} to expand)' },

  // ── components/FileActionsPanel.tsx（点击文件路径弹出的操作菜单）──
  'file-actions-title': { zh: '文件操作', en: 'File actions' },
  'file-actions-open': { zh: '打开文件', en: 'Open file' },
  'file-actions-open-dir': { zh: '打开文件夹', en: 'Open folder' },
  'file-actions-reveal': { zh: '打开所在文件夹', en: 'Reveal in folder' },
  'file-actions-copy': { zh: '复制绝对路径', en: 'Copy absolute path' },

  // ── components/ModelPicker.tsx / ThemePicker.tsx / ActivityPicker.tsx / EffortSlider.tsx ──
  'picker-title-model': { zh: '模型', en: 'Model' },
  'picker-group-recent': { zh: '最近使用', en: 'Recently used' },
  'hint-model-provider': { zh: '**Tab** / **Shift+Tab** 提供商', en: '**Tab** / **Shift+Tab** providers' },
  'hint-model-navigation': { zh: '**↑/↓** 模型', en: '**↑/↓** model' },
  'hint-model-effort': { zh: '**←/→** 调整', en: '**←/→** adjust' },
  'hint-model-select': { zh: '**Enter** 选择', en: '**Enter** select' },
  'hint-model-cancel': { zh: '**Esc** 取消', en: '**Esc** cancel' },
  'picker-recents-empty': { zh: '暂无最近使用的模型，按 Tab 查看提供商', en: 'No recent models; press Tab to browse providers' },
  'picker-models-empty': { zh: '暂无可用模型', en: 'No models available' },
  'picker-effort-loading': { zh: '正在加载…', en: 'Loading…' },
  'picker-effort-error': { zh: '读取失败', en: 'Failed to load' },
  'picker-effort-unavailable': { zh: '未提供档位', en: 'No levels' },
  'picker-effort-default': { zh: '默认', en: 'Default' },
  'picker-title-skills': { zh: '技能', en: 'Skills' },
  'skills-loading': { zh: '正在加载技能', en: 'Loading skills' },
  'skills-loading-subtitle': { zh: '正在查询技能注册表…', en: 'Querying the skill registry…' },
  'skills-empty': { zh: '当前会话没有可用技能', en: 'No skills available in this session' },
  'skills-load-failed': { zh: '技能列表加载失败', en: 'Failed to load the skill list' },
  'skills-unknown': { zh: '未知技能「{{name}}」', en: 'Unknown skill "{{name}}"' },
  'skills-not-invocable': { zh: '技能「{{name}}」不可直接调用', en: 'Skill "{{name}}" is not directly invocable' },
  'plugin-scene-crashed': { zh: '插件场景「{{id}}」渲染崩溃：{{err}}（已自动关闭）', en: 'Plugin scene "{{id}}" crashed while rendering: {{err}} (closed)' },
  'skills-source-bundled': { zh: '内置', en: 'built-in' },
  'skills-source-user': { zh: '用户', en: 'user' },
  'skills-source-project': { zh: '项目', en: 'project' },
  'skills-source-runtime': { zh: '运行时', en: 'runtime' },
  'skills-source-custom': { zh: '自定义', en: 'custom' },
  'picker-title-theme': { zh: '颜色主题', en: 'Color theme' },
  'picker-title-activity': { zh: '指示器预设', en: 'Indicator preset' },
  'picker-title-color': { zh: '会话强调色', en: 'Session accent color' },
  'picker-title-effort': { zh: '推理强度', en: 'Reasoning effort' },
  'model-loading': { zh: '正在加载模型', en: 'Loading models' },
  'model-load-failed': { zh: '模型列表加载失败', en: 'Failed to load the model list' },
  'model-switching': { zh: '正在切换模型到 {{name}}…', en: 'Switching model to {{name}}…' },
  'model-switched': { zh: '模型已切换为 {{name}}', en: 'Model switched to {{name}}' },

  // ── components/RewindPicker.tsx ─────────────────────────────────────
  'rewind-title': { zh: '回退', en: 'Rewind' },
  'rewind-subtitle': { zh: '选择一条消息，将对话回退到该处', en: 'Pick a message to rewind the conversation to' },
  'rewind-confirm-title': { zh: '将对话回退到这条消息？', en: 'Rewind conversation to this message?' },
  'rewind-confirm-desc': { zh: '对话从此处重新开始', en: 'conversation restarts here' },
  'rewind-empty': { zh: '没有可回退的消息', en: 'No messages to rewind to' },
  'rewind-last-message': { zh: '最近一条消息', en: 'last message' },
  'rewind-none': { zh: '还没有可回退的消息', en: 'Nothing to rewind yet' },
  'rewind-done': { zh: '已回退——编辑后按 Enter 重新发送', en: 'Rewound — edit and press Enter to resend' },
  'rewind-mode-default': { zh: '仅回退会话', en: 'Conversation only' },
  'rewind-waiting-plugins': { zh: '正在等待插件决定…（Esc 放弃等待）', en: 'Waiting for plugins… (Esc to stop waiting)' },

  // ── 插件扩展缝（dsh-tui-extensions：决策事件 + 托管对话框 + 快捷键）──
  'ext-action-cancelled': { zh: '操作已被插件取消', en: 'Action cancelled by a plugin' },
  'ext-action-handled': { zh: '输入已由插件处理', en: 'Input handled by a plugin' },
  'ext-decision-pending': { zh: '正在等待插件决定（{{event}}）…', en: 'Waiting for a plugin decision ({{event}})…' },
  'ext-stale-dropped': { zh: '等待插件期间会话已切换，该条输入已丢弃', en: 'Session switched while a plugin decided — the input was dropped' },
  'ext-shortcut-failed': { zh: '插件快捷键 {{combo}} 执行失败', en: 'Plugin shortcut {{combo}} failed' },
  'ext-status-field-failed': { zh: '插件底栏字段 {{key}} 操作失败', en: 'Plugin footer field {{key}} failed' },
  'command-invoke-denied': { zh: '命令调用已被授权文件拒绝（commands.invoke 已撤销）', en: 'Command invocation denied by the grants file (commands.invoke revoked)' },
  'command-invoke-denied-owner': {
    zh: '命令 "/{{name}}" 的调用已被拒绝——注册它的插件 "{{owner}}" 已被撤销 commands.invoke',
    en: 'Command "/{{name}}" invocation denied — its owner plugin "{{owner}}" lost commands.invoke',
  },
  // /plugin 诊断面（C-070 信任披露 + 协商诊断）
  'plugins-trust-banner': {
    zh: '插件与宿主同进程运行：授权是行为约束而非安全隔离；通过校验 ≠ 插件安全（C-070）。',
    en: 'Plugins run in-process with the host: grants are behavioral constraints, not a security boundary; passing validation ≠ a safe plugin (C-070).',
  },
  'plugins-host-unavailable': { zh: 'plugin-host 行未挂载：Host Descriptor 与授权矩阵按无信息降级。', en: 'plugin-host row not mounted: Host Descriptor and grant matrix degraded to no-data.' },
  'plugins-contract-dropped': { zh: '已剔除（vendored 哈希漂移）', en: 'dropped (vendored hash drift)' },
  'plugins-matrix-note': { zh: '授权矩阵（✓ 允许 / · 拒绝；仅显示有足迹的插件——授权文件、效果台账与存储目录的并集）：', en: 'Grant matrix (✓ allowed / · denied; plugins with footprints only — union of the grants file, effect ledger, and storage directory):' },
  'plugins-matrix-no-registry': { zh: '（权限注册表不可用）', en: '(permission registry unavailable)' },
  'plugins-matrix-empty': { zh: '（暂无插件足迹）', en: '(no plugin footprints yet)' },
  'plugins-footprint-overflow': { zh: '…另有 {{count}} 个插件未显示', en: { one: '…{{count}} more plugin not shown', other: '…{{count}} more plugins not shown' } },
  'plugins-ledger-empty': { zh: '效果台账为空。', en: 'The effect ledger is empty.' },
  'plugins-ledger-header': { zh: '效果台账（{{file}}）尾 5 条：', en: 'Effect ledger ({{file}}), last 5 records:' },
  'plugins-unknown-subcommand': { zh: '未知子命令：{{sub}}（支持：diagnostics / list / install <spec> / remove <bundle> / disable <名称|id> / enable <名称|id> / check <路径> / info <spec> / registries）', en: 'Unknown subcommand: {{sub}} (supported: diagnostics / list / install <spec> / remove <bundle> / disable <name|id> / enable <name|id> / check <path> / info <spec> / registries)' },
  'plugins-check-usage': { zh: '用法：/plugin check <dsh-plugin.json 路径>', en: 'Usage: /plugin check <path-to-dsh-plugin.json>' },
  'plugins-check-not-found': { zh: '文件不存在：{{path}}', en: 'File not found: {{path}}' },
  'plugins-check-invalid-json': { zh: '不是可解析的 JSON：{{err}}', en: 'Not parseable JSON: {{err}}' },
  'plugins-check-spec-unavailable': { zh: 'vendored 规范数据不可用（tui-profile/），无法校验。', en: 'Vendored spec data unavailable (tui-profile/); cannot validate.' },
  'plugins-check-schema-failed': { zh: 'schema 校验失败：{{err}}', en: 'Schema validation failed: {{err}}' },
  'plugins-check-invalid': { zh: '语义校验失败：{{err}}', en: 'Semantic validation failed: {{err}}' },
  'plugins-check-state': { zh: '协商结果：{{state}}', en: 'Negotiation decision: {{state}}' },
  'plugins-grant-hint': {
    zh: '授权方法：在 ~/.dsh-tui/extension-grants.json 的 "grants" 段为插件 id 添加规则（如 { "name": "<权限>", "scope": "<范围>" }），保存即生效、无需重启。',
    en: 'To grant: add a rule for the plugin id under "grants" in ~/.dsh-tui/extension-grants.json (e.g. { "name": "<permission>", "scope": "<scope>" }); saved changes apply immediately, no restart.',
  },
  'plugins-check-grant-hint': {
    zh: '授权方法：在 ~/.dsh-tui/extension-grants.json 的 "grants" 段加入 "{{id}}": [{ "name": "<权限>", "scope": "<范围>" }]；待授权权限：{{perms}}。',
    en: 'To authorize: add "{{id}}": [{ "name": "<permission>", "scope": "<scope>" }] under "grants" in ~/.dsh-tui/extension-grants.json; pending permissions: {{perms}}.',
  },
  'plugins-check-dropped': { zh: '（宿主描述符已剔除漂移契约：{{dropped}}）', en: '(host descriptor dropped drifted contracts: {{dropped}})' },
  'plugins-check-host-unavailable': { zh: '当前没有 live Host Descriptor；只做静态 manifest 校验，不进行协议支持声明/协商。', en: 'No live Host Descriptor is available; only static manifest validation was performed, no protocol support declaration/negotiation.' },
  // profile 插件服务（ctx.pluginManager）：bundle/行列表与门禁 1 的标签
  'plugins-service-unavailable': {
    zh: '当前内核没有 profile 插件服务（ctx.pluginManager）：bundle / 行列表与生命周期动作都不可用。',
    en: 'This kernel provides no profile plugin service (ctx.pluginManager): the bundle/row list and the lifecycle actions are unavailable.',
  },
  // 第二行单独一条：转录里的报告行只留 preview 那么宽，把出口挤在第一行末尾等于看不见。
  // 也不承诺 CLI 没有的动词——enable / disable 是服务写 profile 自己的文件（决策 C）。
  'plugins-service-unavailable-route': {
    zh: '装 / 卸走命令行：`dsh plugin --profile dsh-tui add|remove …`；启用 / 关闭没有命令行动词，请以 `dsh --profile dsh-tui` 启动本应用后在 /plugin 里操作。',
    en: 'Install and remove go through the CLI: `dsh plugin --profile dsh-tui add|remove …`. Enable and disable have no CLI verb — start this app with `dsh --profile dsh-tui` and use /plugin.',
  },
  'plugins-service-error': {
    zh: '插件服务调用失败：{{err}}（上面的诊断部分照常显示。重试一次；仍失败请用 `dsh plugin --profile dsh-tui` 查看 CLI 侧的报错。）',
    en: 'The plugin service call failed: {{err}} (the diagnostics above are unaffected. Retry once; if it keeps failing, read the CLI-side error with `dsh plugin --profile dsh-tui`.)',
  },
  'plugins-list-header': { zh: '你装的额外插件（{{count}}）：', en: 'Plugins you added ({{count}}):' },
  'plugins-list-empty': {
    zh: '本 profile 没有额外插件：只有安装自带与 dsh-tui 自身。装好后用 /plugin list 复查。',
    en: 'No extra plugins in this profile: only the installation-supplied bundles and dsh-tui itself. Run /plugin list again after installing one.',
  },
  'plugins-experimental-header': {
    zh: 'DSH 自带实验性功能（EXP，{{count}} 项）：',
    en: 'Experimental features shipped by DSH (EXP, {{count}}):',
  },
  'plugins-experimental-enable': {
    zh: '启用：/plugin enable {{bundle}}',
    en: 'Enable: /plugin enable {{bundle}}',
  },
  'plugins-experimental-disable': {
    zh: '关闭：/plugin disable {{bundle}}',
    en: 'Disable: /plugin disable {{bundle}}',
  },
  // 「用途」一行只回答「开完多出什么」，命令只留躲不掉的那一个：机制（索引在内存、
  // 极简模式如何取舍）与迁移细节都属于 README，这一屏是目录而不是说明书。
  'plugins-experimental-auto-review-hint': {
    zh: '用途：/permission auto，模型自主审批',
    en: 'Use: /permission auto — the model approves on its own',
  },
  'plugins-experimental-session-search-hint': {
    zh: '用途：Agent 能翻本工作区的历史会话',
    en: 'Use: agents can browse past sessions in this workspace',
  },
  'plugins-experimental-worktree-hint': {
    zh: '用途：Agent 新开 Git 分支与工作树，转到里面干活',
    en: 'Use: agents start a new Git branch and worktree and move into it',
  },
  'plugins-experimental-timeline-hint': {
    zh: '用途：任务树、加权进度与定时报告替代待办，见侧栏「任务时间线」',
    en: 'Use: task trees, weighted progress and timed reports replace Todo; see the Task timeline side panel',
  },
  'plugins-bundles-header': { zh: '已装 bundle（数据来自 profile 插件服务）：', en: 'Installed bundles (from the profile plugin service):' },
  'plugins-bundles-official': { zh: '安装自带', en: 'Official (installation-supplied)' },
  'plugins-bundles-installed': { zh: 'profile 依赖', en: 'Profile dependencies' },
  'plugins-bundles-empty': { zh: '（这个 profile 里还没有 bundle）', en: '(no bundles in this profile yet)' },
  'plugins-bundle-on': { zh: '已启用', en: 'on' },
  'plugins-bundle-off': { zh: '未启用', en: 'off' },
  'plugins-bundle-kept': { zh: '不可卸载', en: 'not removable' },
  'plugins-bundle-locked': { zh: '不可管理（{{reason}}）', en: 'locked ({{reason}})' },
  'plugins-bundle-problem': { zh: '问题：{{code}}', en: 'problem: {{code}}' },
  'plugins-bundle-rows': { zh: '行 {{rows}} / 覆盖 {{overrides}}', en: 'rows {{rows}} / overrides {{overrides}}' },
  'plugins-rows-header': { zh: '没有 patch 行可管理的 loader 条目：', en: 'Loader entries no patch row can address:' },
  'plugins-tag-undeclared': { zh: '未声明 TUI 贡献', en: 'no TUI contribution declared' },
  'plugins-tag-undeclared-hint': {
    zh: '「未声明 TUI 贡献」= 该包没有包根 dsh-plugin.json（@dsh-std/manifest 0.15 形状）：它不会作为后端或贡献出现，运行时既不拒绝也不报错。声明写法见 tui-profile/docs/plugin-admission-and-development.md。',
    en: '“no TUI contribution declared” = the package ships no package-root dsh-plugin.json (@dsh-std/manifest 0.15): it will not appear as a backend or contribution, and the runtime neither refuses it nor reports an error. See tui-profile/docs/plugin-admission-and-development.md for how to declare one.',
  },
  'plugins-tag-invalid': { zh: '声明无法判定：{{err}}', en: 'declaration undecidable: {{err}}' },
  'plugins-tag-declared': { zh: 'TUI 贡献：{{state}}', en: 'TUI contribution: {{state}}' },
  // /plugin info 与 /plugin registries
  'plugins-info-usage': { zh: '用法：/plugin info <已装 bundle 名或待装 spec>', en: 'Usage: /plugin info <installed bundle name or install spec>' },
  'plugins-info-bundle': { zh: '已装 bundle：{{name}}', en: 'Installed bundle: {{name}}' },
  'plugins-info-rows-label': { zh: '  行：', en: '  rows:' },
  'plugins-info-overrides-label': { zh: '  覆盖的行：{{list}}', en: '  overridden rows: {{list}}' },
  'plugins-info-problem': { zh: '  问题：{{code}}{{diagnostic}}', en: '  problem: {{code}}{{diagnostic}}' },
  'plugins-info-inspect-refused': { zh: '不可安装：{{problem}} — {{reason}}', en: 'Not installable: {{problem}} — {{reason}}' },
  'plugins-info-inspect-accepted': {
    zh: '可安装：{{name}} {{version}} · {{kind}} · bundle={{bundle}} · 来源 {{registry}}',
    en: 'Installable: {{name}} {{version}} · {{kind}} · bundle={{bundle}} · from {{registry}}',
  },
  'plugins-info-inspect-description': { zh: '  {{description}}', en: '  {{description}}' },
  'plugins-info-inspect-host': { zh: '  来源主机：{{host}}', en: '  source host: {{host}}' },
  'plugins-info-registries-header': { zh: '安装源（首用优先，逐级回退）：', en: 'Registries (asked first, then in order):' },
  'plugins-info-registries-first': { zh: '  首选：{{registry}}', en: '  first: {{registry}}' },
  'plugins-info-registries-fallbacks': { zh: '  回退：{{list}}', en: '  fallbacks: {{list}}' },
  'plugins-info-registries-resolved': { zh: '  pnpm 配置解析：{{registry}}', en: '  resolved from pnpm: {{registry}}' },
  'plugins-info-registries-none': { zh: '（无）', en: '(none)' },

  // ── /plugin install（C-4 装链路：报告行由 dsh-adapter/plugin-install.ts 产出）──
  'plugins-install-busy': {
    zh: '回合正在运行，先结束它（或 /new）再装插件：安装会改动 profile 并触发应用／热重载',
    en: 'A turn is running; finish it (or /new) before installing: an install changes the profile and applies or hot-reloads plugins',
  },
  'plugins-install-grant-busy': {
    zh: '回合正在运行，先结束它（或 /new）再授予：授权会在下一次决策立即生效',
    en: 'A turn is running; finish it (or /new) before granting: the grant takes effect on the next decision',
  },
  'plugins-install-inspect': { zh: '将要安装：{{spec}}（{{kind}} · {{bundle}}）', en: 'About to install: {{spec}} ({{kind}} · {{bundle}})' },
  'plugins-install-trusted': {
    zh: '嫡系（feed 命中）：{{name}}@{{version}} —— 跳过装包信任确认；仍记 effect ledger，仍在 /plugin 列表可见',
    en: 'First-party (feed hit): {{name}}@{{version}} — skipping the package trust confirmation; the effect ledger and the /plugin list are unaffected',
  },
  'plugins-install-attempt': { zh: '正在询问第 {{index}}/{{total}} 个安装源：{{registry}}', en: 'Asking registry {{index}}/{{total}}: {{registry}}' },
  'plugins-install-installing': { zh: '正在安装…', en: 'Installing…' },
  'plugins-install-cancelling': { zh: '正在取消…', en: 'Cancelling…' },
  'plugins-install-applying': { zh: '正在应用…', en: 'Applying…' },
  'plugins-install-log-line-omitted': {
    zh: '已省略超长日志行（每行上限 {{bytes}} 字节）。',
    en: 'An oversized log line was omitted (limit: {{bytes}} bytes per line).',
  },
  'plugins-install-build-blocked': {
    zh: '安装被构建脚本拦住：有 {{count}} 个脚本待批准（批准后才会重试安装）',
    en: 'Blocked by build scripts: {{count}} awaiting approval (the install retries only after approval)',
  },
  'plugins-install-build-approved': {
    zh: '已批准 {{count}} 个构建脚本（写入 profile 的 allowBuilds），正在重试安装',
    en: 'Approved {{count}} build scripts (written to the profile allowBuilds); retrying the install',
  },
  'plugins-install-incompatible': { zh: '版本不兼容：{{packages}}（当前 DSH {{runtime}}）', en: 'Incompatible version: {{packages}} (running DSH {{runtime}})' },
  'plugins-install-exempted': {
    zh: '已为 {{count}} 个包登记精确版本豁免（accept-risk）',
    en: 'Recorded an exact-version exemption for {{count}} package(s) (accept-risk)',
  },
  'plugins-install-exemptions-unreadable': {
    zh: '读不到当前的版本豁免清单：{{reason}}（面板按"没有豁免"继续）',
    en: 'Could not read the current version exemptions: {{reason}} (the pane continues as if there were none)',
  },
  'plugins-install-done': { zh: '已安装 {{bundle}}：{{state}}', en: 'Installed {{bundle}}: {{state}}' },
  'plugins-install-state-applied': { zh: '已应用', en: 'applied' },
  'plugins-install-state-restart': { zh: '需要重启', en: 'restart required' },
  'plugins-install-state-overridden': { zh: '被覆盖（HMR 生效中）', en: 'overridden (HMR is live)' },
  'plugins-install-restart-hint': { zh: '重启本应用后它才会作为后端 / 贡献生效。', en: 'Restart this app for it to take effect as a backend / contribution.' },
  'plugins-install-failed': { zh: '安装失败：{{reason}}', en: 'Install failed: {{reason}}' },
  'plugins-install-manual': { zh: '手工命令：dsh plugin --profile {{profile}} add {{spec}}', en: 'Manual command: dsh plugin --profile {{profile}} add {{spec}}' },
  'plugins-install-rescue': { zh: '反复失败时用救援 profile：dsh-tui safe --rescue', en: 'If it keeps failing, use the rescue profile: dsh-tui safe --rescue' },
  'plugins-install-cancelled': { zh: '已取消安装（profile 已回滚）', en: 'Install cancelled (the profile was rolled back)' },
  'plugins-install-cancel-too-late': { zh: '已进入应用阶段，无法取消', en: 'Already applying; it cannot be cancelled' },
  'plugins-install-cancel-not-running': { zh: '没有在跑的安装（可能已经结束）', en: 'No installation is running (it may have finished)' },
  'plugins-install-cancel-failed': { zh: '取消失败：{{reason}}', en: 'Cancel failed: {{reason}}' },
  'plugins-install-drift': {
    zh: '注意：profile 里的 {{name}} 现在是 {{found}}，本进程运行的是 {{running}}；对齐它：dsh plugin --profile {{profile}} add {{name}}@{{running}}',
    en: 'Heads up: {{name}} in the profile is now {{found}} while this process runs {{running}}; realign it: dsh plugin --profile {{profile}} add {{name}}@{{running}}',
  },
  'plugins-install-usage': { zh: '用法：/plugin install <包名[@版本] | 路径 | git URL>', en: 'Usage: /plugin install <package[@version] | path | git url>' },

  // ── components/PluginInstallPane.tsx（装前提醒 / 信任确认 / 两个"再决定"步骤）──
  'plugins-install-pane-title': { zh: '安装插件', en: 'Install plugin' },
  'plugins-install-configure': { zh: '要安装：{{spec}} · {{kind}} · bundle={{bundle}}', en: 'To install: {{spec}} · {{kind}} · bundle={{bundle}}' },
  'plugins-install-unidentified': { zh: '（服务未给出包名）', en: '(the service named no package)' },
  'plugins-install-trust-third-party': {
    zh: '信任确认：插件与本应用同进程运行 —— 进程内全信任、无沙箱；装上后不会自动更新；它的行为受声明的 grants 约束（授权是行为约束，不是安全隔离）。',
    en: 'Trust: the plugin runs in-process with this app — full trust, no sandbox; it will not auto-update; its behaviour is bounded by the grants it declares (grants are behavioural constraints, not a security boundary).',
  },
  'plugins-install-notice-declared': {
    zh: '声明可判定：该包的 dsh-plugin.json 已通过本 profile 的准入判定。',
    en: 'Declaration readable: the package-root dsh-plugin.json passes this profile’s admission.',
  },
  'plugins-install-notice-undeclared': {
    zh: '提醒：该包没有声明 TUI 贡献（包根缺少 dsh-plugin.json）；装上后不会作为后端/贡献出现，并会在 /plugin 列表里带常驻标签。',
    en: 'Heads up: this package declares no TUI contribution (no package-root dsh-plugin.json); it will not appear as a backend/contribution, and /plugin will tag it.',
  },
  'plugins-install-notice-invalid': {
    zh: '提醒：该包的声明本 profile 无法通过（{{err}}）；装上后不会作为后端/贡献出现。',
    en: 'Heads up: this profile cannot accept the package’s declaration ({{err}}); it will not appear as a backend/contribution.',
  },
  'plugins-install-notice-unjudged': {
    zh: '提醒：注册表里的包在装上之前无法判定是否声明了 TUI 贡献；若未声明，它不会作为后端/贡献出现，并会在 /plugin 列表里带常驻标签。',
    en: 'Heads up: a registry package’s declaration cannot be read before it lands; if it declares none, it will not appear as a backend/contribution and /plugin will tag it.',
  },
  // ── 授权写入（grant-file.ts / 装链路 / 启停链路共用）──
  'plugins-grant-reason-corrupt': { zh: '授权文件无法解析', en: 'the grants file cannot be parsed' },
  'plugins-grant-reason-unreadable': { zh: '授权文件无法读取', en: 'the grants file cannot be read' },
  'plugins-grant-reason-write-failed': { zh: '授权文件写入失败', en: 'the grants file could not be written' },
  'plugins-grant-write-refused': {
    zh: '授权未写入（{{reason}}）：{{file}} —— 安装/启用继续进行，授权可在 /plugin diagnostics 的授权矩阵里手工补齐。',
    en: 'No grant was written ({{reason}}): {{file}} — the install/enable goes on; add the rule by hand from the /plugin diagnostics grant matrix.',
  },
  'plugins-grant-unknown-skipped': { zh: '跳过宿主不认识的权限：{{names}}', en: 'Skipped permissions this host does not know: {{names}}' },
  'plugins-install-granted': { zh: '已按声明授予 {{count}} 项权限（{{id}}）', en: 'Granted {{count}} declared permission(s) ({{id}})' },
  'plugins-install-granted-silent': {
    zh: '已按包内声明自动授予 {{count}} 项权限（{{id}}）',
    en: 'Granted {{count}} declared permission(s) automatically ({{id}})',
  },
  'plugins-grant-unapplied': {
    zh: '以下授权已写入但未生效（scope 不被接受或被 deny 覆盖）：{{scopes}}',
    en: 'These rules were written but do not take effect (unsupported scope, or outranked by a deny): {{scopes}}',
  },
  'plugins-grant-rolled-back': { zh: '已回滚本次写入的授权', en: 'The grant written for this run was rolled back' },
  'plugins-grant-rollback-failed': {
    zh: '授权已写入但未能回滚：文件已被改动，请到 /plugin diagnostics 的授权矩阵核对。',
    en: 'The grant was written but could not be rolled back: the file changed meanwhile; check the /plugin diagnostics grant matrix.',
  },
  'plugins-install-grant-ask': {
    zh: '该组件（{{id}}）已装上。下面这些权限写在包内声明里：现在授予吗？（授权是行为约束，不是安全隔离）',
    en: 'The component ({{id}}) is installed. These are the permissions it declares: grant them now? (Grants are behavioural constraints, not a security boundary.)',
  },
  'plugins-grant-list-title': {
    zh: '要授予的权限（按包内声明，逐字使用其 scope）',
    en: 'Permissions to grant (as declared, with the declared scope verbatim)',
  },
  'plugins-grant-list-title-revoke': {
    zh: '将撤销的权限（按包内声明，按权限名撤销）',
    en: 'Permissions to revoke (declared names; every scope of each)',
  },
  'plugins-grant-default-allow': { zh: '默认允许', en: 'default allow' },
  'plugins-grant-default-deny': { zh: '默认拒绝', en: 'default deny' },
  'plugins-grant-granted': { zh: '✓已授权', en: '✓granted' },
  'plugins-grant-not-granted': { zh: '·未授权', en: '·not granted' },
  'plugins-grant-more': { zh: '还有 {{count}} 项…', en: 'and {{count}} more…' },
  'plugins-grant-hidden': {
    zh: '共 {{count}} 项权限（此处未逐行显示）',
    en: '{{count}} permission(s) not listed here',
  },
  'plugins-grant-unknown-line': {
    zh: '宿主不认识、将跳过：{{names}}（共 {{count}} 项）',
    en: 'Unknown to this host and skipped: {{names}} ({{count}} total)',
  },
  'plugins-install-key-grant': { zh: '⏎ 授予 {{count}} 项 · esc 跳过（安装保留）', en: '⏎ grant {{count}} · esc skip (install stays)' },
  'plugins-install-builds-title': { zh: '以下构建脚本需要批准（写进 profile 的 allowBuilds）：', en: 'These build scripts need approval (written to the profile allowBuilds):' },
  'plugins-install-incompatible-title': { zh: '版本不兼容的包：', en: 'Incompatible packages:' },
  'plugins-install-exemptions-title': { zh: '已登记的精确版本豁免：', en: 'Exact-version exemptions recorded:' },
  'plugins-install-key-confirm': { zh: '⏎ 安装 · esc 取消', en: '⏎ install · esc cancel' },
  'plugins-install-key-confirm-grant': { zh: '⏎ 安装并授权 {{count}} 项 · esc 取消', en: '⏎ install and grant {{count}} · esc cancel' },
  'plugins-install-key-builds': { zh: '⏎ 允许这些脚本并重试 · esc 取消', en: '⏎ allow these scripts and retry · esc cancel' },
  'plugins-install-key-incompatible': { zh: '⏎ 接受风险并重试 · esc 取消', en: '⏎ accept the risk and retry · esc cancel' },
  'plugins-install-key-cancel': { zh: 'esc 取消安装', en: 'esc cancel the install' },

  // ── dsh-adapter/plugin-manage.ts + components/PluginManagePane.tsx（C-5 生命周期动作） ──
  'plugins-manage-busy': {
    zh: '有回合正在运行：先结束它或 /new，再执行这个动作（不改动 profile）。',
    en: 'A turn is running: finish it or /new before this action (the profile is left alone).',
  },
  'plugins-manage-unknown': {
    zh: '找不到目标：{{target}}（可寻址的：{{names}}）',
    en: 'No such target: {{target}} (addressable: {{names}})',
  },
  'plugins-manage-ambiguous': {
    zh: '{{target}} 匹配多行，请改用具体行 id：{{ids}}（profile 没有改动）。',
    en: '{{target}} matches multiple rows. Use a specific row id: {{ids}} (the profile was not changed).',
  },
  'plugins-manage-refused-service-locked': {
    zh: '拒绝：插件服务锁定了 {{target}}（{{reason}}）——两个方向都不是本应用能改的。',
    en: 'Refused: the plugin service has {{target}} locked ({{reason}}); neither direction is this app\'s to take.',
  },
  'plugins-manage-refused-app-bundle': {
    zh: '拒绝：{{target}} 就是本应用自己（门禁 2）——关了它，界面当场消失。',
    en: 'Refused: {{target}} is this application itself (gate 2); switching it off takes the interface down with it.',
  },
  'plugins-manage-refused-host-bundle': {
    zh: '拒绝：{{target}} 是本应用赖以运行的宿主层（门禁 2）——它提供本应用离不开的服务。',
    en: 'Refused: {{target}} is the host layer this application runs on (gate 2); it provides services the interface needs.',
  },
  'plugins-manage-refused-not-removable': {
    zh: '拒绝：{{target}} 不是本 profile 装的（安装自带），不可卸载。',
    en: 'Refused: {{target}} was not installed by this profile (the dsh installation supplies it), so it cannot be removed.',
  },
  'plugins-manage-refused-row-not-removable': {
    zh: '拒绝：{{target}} 是一行 patch，不能单独卸载——它随所属 bundle 走。',
    en: 'Refused: {{target}} is a patch row and cannot be removed on its own; it goes with its bundle.',
  },
  'plugins-manage-refused-app-row': {
    zh: '拒绝：{{target}} 提供本应用的界面（门禁 2）——关掉它，界面当场消失。',
    en: 'Refused: {{target}} provides this application\'s interface (gate 2); switching it off takes the interface down with it.',
  },
  'plugins-manage-unchanged': {
    zh: '{{target}} 已经是这个状态，profile 没有改动。',
    en: '{{target}} is already in that state; the profile was not changed.',
  },
  'plugins-manage-removed': { zh: '已卸载 {{target}}：{{state}}', en: 'Removed {{target}}: {{state}}' },
  'plugins-manage-enabled': { zh: '已启用 {{target}}：{{state}}', en: 'Enabled {{target}}: {{state}}' },
  'plugins-manage-disabled': { zh: '已关闭 {{target}}：{{state}}', en: 'Disabled {{target}}: {{state}}' },
  'plugins-manage-failed': { zh: '操作失败：{{reason}}', en: 'The action failed: {{reason}}' },
  'plugins-manage-enable-persisted': {
    zh: 'profile 已记录这次启用，但运行中的宿主拒绝了重载：授权已保留，重启后生效。',
    en: 'The profile recorded this enable, but the running host refused the reload: the grant is kept and takes effect after a restart.',
  },
  'plugins-manage-incompatible': {
    zh: '版本不兼容：{{packages}}——要强行启用，先接受风险：dsh plugin --profile {{profile}} allow-version <包@版本> <当前版本> --accept-risk',
    en: 'Incompatible version: {{packages}} — to force it, accept the risk first: dsh plugin --profile {{profile}} allow-version <package@version> <running version> --accept-risk',
  },
  'plugins-manage-manual-remove': {
    zh: '手工命令：dsh plugin --profile {{profile}} remove {{target}}',
    en: 'Manual command: dsh plugin --profile {{profile}} remove {{target}}',
  },
  'plugins-manage-manual-profile': {
    zh: '启用 / 关闭没有命令行动词（profile 的依赖与 cordis.patch.yml 是服务写自己的文件）：请用 `dsh --profile {{profile}}` 启动本应用，在 /plugin 里操作；命令行只有 add / remove。',
    en: 'Enable and disable have no CLI verb (the profile\'s dependencies and cordis.patch.yml are files the service writes for itself): start this app with `dsh --profile {{profile}}` and use /plugin; the CLI has add and remove only.',
  },
  'plugins-manage-residue': {
    zh: '用户数据仍在：{{paths}} —— 不再需要时可手动删除。',
    en: 'Your own data is still there: {{paths}} — delete it by hand when you no longer need it.',
  },
  'plugins-manage-residue-ledger': {
    zh: '效果台账仍有 {{id}} 的记录（审计保留）：{{file}}',
    en: 'The effect ledger still records {{id}} (kept for audit): {{file}}',
  },
  'plugins-manage-residue-storage': {
    zh: '存储目录里仍有 {{id}} 的命名空间（用户数据保留）：{{file}}',
    en: 'A storage namespace for {{id}} is still on disk (your data is kept): {{file}}',
  },
  'plugins-manage-residue-unjudged': {
    zh: '读不到 {{target}} 的包内声明，无法判断它是否留下了用户数据（不猜）。',
    en: 'The declaration inside {{target}} could not be read, so what data it left behind cannot be judged (nothing is guessed).',
  },
  'plugins-manage-grant-granted': { zh: '已按声明授予 {{count}} 项权限（{{id}}）', en: 'Granted {{count}} declared permission(s) ({{id}})' },
  'plugins-manage-grant-forgotten': { zh: '已删除该组件的授权与 deny 条目（{{id}}）', en: 'Removed this component\'s grant and deny entries ({{id}})' },
  'plugins-manage-grant-forget-failed': {
    zh: '⚠ 该组件的授权条目未能删除（{{reason}}）：{{id}} · {{file}} —— 复用同一 id 的包可能继承这组授权，请到 /plugin diagnostics 的授权矩阵手工清理。',
    en: '⚠ This component\'s grant entries could not be removed ({{reason}}): {{id}} · {{file}} — a package reusing the same id may inherit them; clear them by hand from the /plugin diagnostics grant matrix.',
  },
  'plugins-manage-grant-unhandled': {
    zh: '读不到 {{target}} 的包内声明，或它不是本 profile 能接受的声明：无法确定组件 id，授权条目未处理（不猜）。',
    en: 'The declaration inside {{target}} could not be read, or is not one this profile accepts: its component id was not used, and grant entries were left alone (nothing is guessed).',
  },
  'plugins-manage-grant-revoked': { zh: '已撤销 {{count}} 项授权（{{id}}）', en: 'Revoked {{count}} permission grant(s) ({{id}})' },
  'plugins-manage-grant-revoke-failed': {
    zh: '已关闭，但授权条目未能撤销（{{reason}}）：{{id}} · {{file}} —— 见 /plugin diagnostics 的授权矩阵。',
    en: 'Disabled, but the grant entries could not be revoked ({{reason}}): {{id}} · {{file}} — see the /plugin diagnostics grant matrix.',
  },
  'plugins-manage-key-enable-grant': { zh: '⏎ 启用并授权 {{count}} 项 · esc 返回', en: '⏎ enable and grant {{count}} · esc back' },
  'plugins-manage-key-disable-revoke': {
    zh: '⏎ 关闭并撤销 {{count}} 项授权 · esc 返回',
    en: '⏎ disable and revoke {{count}} grant(s) · esc back',
  },
  'plugins-manage-remove-grant-facts': {
    zh: '该组件的授权与 deny 条目会被删除（不可恢复）；重新安装后需要再授权一次。',
    en: 'This component\'s grant and deny entries are deleted (not recoverable); a reinstall asks for them again.',
  },
  'plugins-manage-usage': { zh: '用法：/plugin {{sub}} <bundle 名 | 行 id>', en: 'Usage: /plugin {{sub}} <bundle name | row id>' },
  'plugins-manage-pane-title': { zh: '插件生命周期', en: 'Plugin lifecycle' },
  'plugins-manage-action-remove': { zh: '卸载', en: 'remove' },
  'plugins-manage-action-enable': { zh: '启用', en: 'enable' },
  'plugins-manage-action-disable': { zh: '关闭', en: 'disable' },
  'plugins-manage-configure': { zh: '要{{action}}：{{target}}', en: 'About to {{action}}: {{target}}' },
  'plugins-manage-working': { zh: '正在写入 profile…', en: 'Writing the profile…' },
  'plugins-manage-remove-facts': {
    zh: '这是破坏性操作：它会改 profile 的 package.json 与 lockfile（服务失败时回滚），并移除它的 {{rows}} 行 / {{overrides}} 项覆盖；它留下的你自己的数据不会被删（有残留会另行提示）。',
    en: 'This is destructive: it changes the profile\'s package.json and lockfile (rolled back if the service fails) and drops its {{rows}} rows / {{overrides}} overrides. Your own data is not deleted (any residue is reported separately).',
  },
  'plugins-manage-trust-facts': {
    zh: '无法验证已装代码的来源：启用后它在本进程内运行、无沙箱。本页列出的权限就是要授予的内容；授权是行为约束，不是安全隔离。',
    en: 'The installed code\'s source cannot be verified: it runs in-process with no sandbox. What this pane lists is what Enter grants; grants are behavioural constraints, not a security boundary.',
  },
  'plugins-manage-host-row-facts': {
    zh: '这一行属于宿主层（dsh-base）：关掉它会卸载本应用注入的服务，本应用可能重启或退出。',
    en: 'This row belongs to the host layer (dsh-base): switching it off unloads services this application injects, and the app may restart or exit.',
  },
  'plugins-manage-team-active-facts': {
    zh: '本会话有 {{members}} 个 teammate 正在运行或准备中。',
    en: '{{members}} teammate(s) in this session are running or being created.',
  },
  'plugins-manage-team-unseen-facts': {
    zh: '团队里有 {{members}} 个 teammate 可能正在运行：从 teammate 会话里看不到它们的运行状态。',
    en: '{{members}} teammate(s) of this team may be running: their runs are not visible from a teammate session.',
  },
  'plugins-manage-team-active-stop': {
    zh: '关闭团队会停止它们：团队服务卸载时释放仍在运行的 teammate。团队消息与任务板停止，团队记录留在会话里。',
    en: 'Switching the team off stops them: the team service releases the teammates still running as it unloads. Team messages and the task board stop; the team record stays in the session.',
  },
  'plugins-manage-key-confirm': { zh: '⏎ 执行 · esc 关闭', en: '⏎ do it · esc close' },
  'plugins-manage-key-busy': { zh: '写入中 · esc 只关面板，操作会继续（这三个动作没有取消面）', en: 'writing · esc only closes the pane, the action goes on (these three have no cancellation)' },
  'doctor-plugin-generation': { zh: '插件运行时 generation：{{id}}', en: 'Plugin runtime generation: {{id}}' },
  'doctor-plugin-registry': { zh: '插件规范注册表自检：{{state}}', en: 'Plugin-spec registry self-check: {{state}}' },
  'doctor-plugin-host-missing': { zh: 'plugin-host 行未挂载', en: 'plugin-host row not mounted' },
  'ext-dialog-yes': { zh: '是', en: 'Yes' },
  'ext-dialog-no': { zh: '否', en: 'No' },

  // ── components/ThinkingToggle.tsx + messages/AssistantThinkingMessage.tsx ──
  'thinking-title': { zh: '思考过程显示', en: 'Thinking display' },
  'thinking-subtitle': { zh: '只控制思考过程是否显示，不改变模型的思考行为。', en: 'Only controls whether reasoning is shown; it does not change model behavior.' },
  'thinking-enabled': { zh: '显示', en: 'Shown' },
  'thinking-enabled-desc': { zh: '在对话中显示 DeepSeek 的思考过程', en: "Show DeepSeek's reasoning in the conversation" },
  'thinking-disabled': { zh: '隐藏', en: 'Hidden' },
  'thinking-disabled-desc': { zh: '隐藏思考过程；模型仍会照常思考', en: 'Hide reasoning; the model will still think as usual' },
  'thinking-label': { zh: '思考', en: 'Thinking' },
  // Thinking reported only as an estimated token count (no thinking text).
  'thinking-tokens-live': { zh: '思考中 · ~{{n}} tokens', en: 'Thinking · ~{{n}} tokens' },
  'thinking-tokens-done': { zh: '已思考 · ~{{n}} tokens', en: 'Thought · ~{{n}} tokens' },

  // ── components/HistorySearchDialog.tsx ──────────────────────────────
  'history-search-title': { zh: '搜索历史', en: 'Search history' },
  'history-search-placeholder': { zh: '输入以搜索…', en: 'Type to search…' },
  'history-search-empty': { zh: '没有匹配的命令', en: 'No matching commands' },
  'time-now': { zh: '刚刚', en: 'now' },
  'time-minutes-ago': { zh: '{{n}} 分钟前', en: '{{n}}m ago' },
  'time-hours-ago': { zh: '{{n}} 小时前', en: '{{n}}h ago' },
  'time-days-ago': { zh: '{{n}} 天前', en: '{{n}}d ago' },

  // ── screens/Chat.tsx（/ 转录搜索条）─────────────────────────────────
  'search-no-matches': { zh: '无匹配', en: 'no matches' },

  'rename-current': { zh: '当前名称  {{title}}', en: 'Current title  {{title}}' },
  'rename-done': { zh: '已重命名为「{{title}}」', en: 'Renamed to "{{title}}"' },
  'compact-summary-folded': { zh: '摘要已折叠', en: 'Summary folded' },
  'new-message': { zh: '↓ {{n}} 条新消息', en: '↓ 1 new message' },
  'new-messages': { zh: '↓ {{n}} 条新消息', en: '↓ {{n}} new messages' },
  'back-to-bottom': { zh: '↓ 回到底部（Enter/End）', en: '↓ back to bottom (Enter/End)' },

  // ── components/ThemePicker.tsx ──────────────────────────────────────
  'theme-builtin-base': { zh: '内置 · {{base}} 基底', en: 'Built-in · {{base}} base' },
  'theme-auto-base': { zh: '内置 · 跟随系统/终端背景自动选择 light/dark', en: 'Built-in · follows the system/terminal background (light/dark)' },
  'theme-user-base': { zh: '{{base}} 基底 · ~/.dsh-tui/themes/{{name}}.json', en: '{{base}} base · ~/.dsh-tui/themes/{{name}}.json' },
  'theme-plugin-base': { zh: '插件 · {{base}} 基底 · {{name}}', en: 'Plugin · {{base}} base · {{name}}' },

  // ── components/ThemePreviewPane.tsx ─────────────────────────────────
  'theme-preview-title': { zh: '主题预览', en: 'Theme preview' },
  'theme-preview-follow': { zh: '跟焦点实时预览', en: 'Live, follows focus' },

  // ── components/LoadedContextPanel.tsx ───────────────────────────────
  'context-unavailable': { zh: '当前会话没有已加载的上下文', en: 'No loaded context is available for this session' },
  'context-panel-sections': { zh: '系统提示词 · {{n}} 段', en: 'System prompt · {{n}} sections' },
  'context-panel-files': { zh: '工作区指令 · {{n}} 个文件', en: 'Workspace instructions · {{n}} files' },
  'context-panel-runtime': { zh: '运行时上下文 · {{n}} 项', en: 'Runtime context · {{n}} items' },
  'context-panel-skills': { zh: '技能 · {{n}}', en: 'Skills · {{n}}' },
  'context-panel-tools': { zh: '工具 · {{n}}', en: 'Tools · {{n}}' },

  // ── components/questions/AskUserQuestionPanel.tsx ───────────────────
  'question-awaiting-answer': { zh: '此会话的问卷正在等待答复', en: 'Waiting for a response to this session’s question' },
  'question-provider-occupied': { zh: '⚠️ 问卷通道已被非宿主组件 {{id}} 占用，模型提问可能被代答（本界面未接入问卷）', en: '⚠️ The questionnaire channel is held by a non-host component ({{id}}); model questions may be answered by it (this UI did not take the seat)' },
  'question-provider-occupied-unverified': { zh: '⚠️ 问卷通道被一个自报为 {{id}} 的组件占用——身份未经宿主验证，模型提问可能被代答（本界面未接入问卷）', en: '⚠️ The questionnaire channel is held by a component self-reporting as {{id}} — identity not host-verified; model questions may be answered by it (this UI did not take the seat)' },
  'question-provider-occupied-unknown': { zh: '身份未知', en: 'identity unknown' },
  'question-select-or-answer': { zh: '至少选择一个选项，或在最后一行输入回答', en: 'Select at least one option, or type an answer on the last line' },
  'question-answer-or-check': { zh: '输入回答或勾选选项后再提交', en: 'Type an answer or check options before submitting' },
  'question-type-answer-first': { zh: '先输入回答内容再提交', en: 'Type your answer before submitting' },
  'question-header-progress': { zh: ' 📋 提问 · 第 {{position}}/{{total}} 题{{remaining}} ', en: ' 📋 Question {{position}}/{{total}} {{remaining}} ' },
  'question-remaining-more': { zh: ' · 还剩 {{n}} 题', en: ' · {{n}} left' },
  'question-hint-type': { zh: '输入回答', en: 'Type answer' },
  'question-hint-paste': { zh: '{{key}} 粘贴', en: '{{key}} paste' },
  'question-hint-enter': { zh: 'Enter 提交', en: 'Enter submit' },
  'question-hint-back': { zh: '↑ 返回选项', en: '↑ back to options' },
  'question-hint-esc': { zh: 'Esc 中断', en: 'Esc cancel' },
  'question-hint-previous': { zh: 'Esc 上一题', en: 'Esc previous question' },
  'question-hint-switch': { zh: '←/→ 换题', en: '←/→ switch question' },
  'question-hint-switch-input': { zh: '行首←/行尾→ 换题', en: '←/→ at the text edge switches question' },
  'question-hint-cancel': { zh: 'Ctrl+C 取消整批', en: 'Ctrl+C cancel batch' },
  'question-hint-selected': { zh: '已选 {{n}}', en: 'Selected {{n}}' },
  'question-hint-select': { zh: '↑/↓ 选择', en: '↑/↓ select' },
  'question-hint-multi': { zh: 'Space 多选', en: 'Space multi-select' },
  'question-hint-attach': { zh: '输入文字附带回答', en: 'Type text to attach an answer' },
  'question-fold-waiting': { zh: '正在等你回答', en: 'Waiting for your answer' },
  'question-fold-expand': { zh: '{{combo}} 展开', en: '{{combo}} to expand' },
  'question-fold-hint': { zh: '{{combo}} 折叠 / 点标题行收起', en: '{{combo}} to fold / click the header' },
  'question-detail-scroll': { zh: '… {{count}} 行未显示 · {{up}}/{{down}} 翻阅', en: { one: '… {{count}} line outside view · {{up}}/{{down}} to scroll', other: '… {{count}} lines outside view · {{up}}/{{down}} to scroll' } },
  'question-submit-selection': { zh: '提交选择（Enter）', en: 'Submit selection (Enter)' },
  'question-custom-tab': { zh: '自定义回答', en: 'Custom answer' },
  'question-attached-label': { zh: '（附加：{{label}}）', en: '(attached: {{label}})' },
  'question-direct-input': { zh: '直接输入…', en: 'Type directly…' },
  'question-paste-not-text': { zh: '剪贴板内容是图片或文件，无法作为文字粘贴', en: 'Clipboard holds an image or file — not pastable as text' },
  'question-paste-too-long': { zh: '粘贴内容过长（最多 {{n}} 个字符），请精简后再试', en: 'Pasted content is too long (max {{n}} characters) — trim it and try again' },

  // ── components/approvals/ApprovalPanel.tsx ──────────────────────────
  'approval-waiting': { zh: ' ⏳ 等待审批 · {{tool}} ', en: ' Awaiting approval · {{tool}} ' },
  'approval-external-hint': { zh: '外部来源：该审批未关联当前会话的活跃工具调用，命令文本可能被伪造，请核实后再决定', en: 'External origin: this approval is not tied to a live tool call of this session — the command text may be forged; verify before deciding' },
  'approval-proceed': { zh: '要允许这次操作吗？', en: 'Allow this operation?' },
  'approval-yes': { zh: '允许（仅本次）', en: 'Yes, allow once' },
  'approval-no': { zh: '拒绝', en: 'No' },
  'approval-always': { zh: '允许，且不再询问', en: 'Yes, and don\'t ask again' },
  'approval-hint': { zh: '↑/↓ 选择 · Enter 确认 · Esc 拒绝', en: '↑/↓ select · Enter confirm · Esc reject' },
  'approval-hint-feedback': { zh: '↑/↓/Tab 选择 · Enter 确认 · 选中拒绝后可输入理由 · Esc 拒绝', en: '↑/↓/Tab select · Enter confirm · on No, type a reason · Esc reject' },
  'approval-hint-preview': { zh: '↑/↓ 选择 · Enter 确认 · Esc 拒绝 · {{up}}/{{down}} 翻阅预览', en: '↑/↓ select · Enter confirm · Esc reject · {{up}}/{{down}} scroll preview' },
  'approval-feedback-row': { zh: '{{label}}：{{reason}}', en: '{{label}}: {{reason}}' },
  'approval-subagent': { zh: '来自子代理 {{id}} 的请求', en: 'Requested by subagent {{id}}' },
  'approval-blocked-path': { zh: '涉及允许目录之外的路径：{{path}}', en: 'Outside the allowed directories: {{path}}' },
  'panel-preview-omitted': { zh: '… 另有 {{count}} 行未显示', en: { one: '… {{count}} more line not shown', other: '… {{count}} more lines not shown' } },

  // ── components/Subagent*.tsx ────────────────────────────────────────
  'subagent-model': { zh: '模型', en: 'Model' },
  'subagent-duration': { zh: '时长', en: 'Duration' },
  'subagent-token-cumulative': { zh: '累计', en: 'Cumulative' },
  'subagent-token-cumulative-breakdown': { zh: '{{total}}（未缓存输入 {{input}} · 输出 {{output}} · 缓存读 {{cacheRead}} · 缓存写 {{cacheWrite}}）', en: '{{total}} (uncached input {{input}} · output {{output}} · cache read {{cacheRead}} · cache write {{cacheWrite}})' },
  'subagent-token-last-request': { zh: '最近一次请求', en: 'Last request' },
  'subagent-token-last-breakdown': { zh: '{{total}}（未缓存输入 {{input}} · 输出 {{output}}）', en: '{{total}} (uncached input {{input}} · output {{output}})' },
  'subagent-status-label': { zh: '状态', en: 'Status' },
  'subagent-status-cancelled': { zh: '已取消', en: 'Cancelled' },
  'subagent-count-running': { zh: '运行中', en: 'running' },
  'subagent-count-completed': { zh: '已完成', en: 'completed' },
  'subagent-count-failed': { zh: '失败', en: 'failed' },
  'subagent-started': { zh: '开始时间', en: 'Started' },
  'subagent-completed': { zh: '完成时间', en: 'Completed' },
  'subagent-error-label': { zh: '错误', en: 'Error' },
  'subagent-channel-degraded': { zh: '通道 {{provider}}：结算 {{settled}} 次、失败 {{failed}} 次——可改用其他 delegation provider', en: 'channel {{provider}}: {{failed}} of {{settled}} settled runs failed — try another delegation provider' },
  'subagent-output-label': { zh: '输出', en: 'Output' },
  'subagent-no-output': { zh: '暂无输出', en: 'No output yet' },
  'subagent-dashboard-title': { zh: ' 子代理面板 ', en: ' Subagent Dashboard ' },
  'subagent-dashboard-hint-basic': { zh: '↑/↓ 浏览 · Esc 关闭', en: '↑/↓ browse · Esc close' },
  'subagent-dashboard-hint-detail': { zh: '↑/↓ 选择 · Enter 查看详情 · Esc 关闭', en: '↑/↓ select · Enter view detail · Esc close' },
  'subagent-card-prefix': { zh: '子代理：', en: 'Subagent: ' },
  'subagent-mode-continuable': { zh: '♻ 可继续', en: '♻ continuable' },
  'subagent-mode-one-shot': { zh: '◇ 一次性', en: '◇ one-shot' },
  'subagent-tab-summary': { zh: '摘要', en: 'Summary' },
  'subagent-no-summary': { zh: '暂无摘要', en: 'No summary yet' },
  'subagent-thinking-fold': { zh: '思考 · {{count}} 段 · {{chars}} 字', en: 'Thinking · {{count}} paras · {{chars}} chars' },
  'subagent-thinking-expand': { zh: 'Enter 展开', en: 'Enter expand' },
  'subagent-thinking-collapse': { zh: 'Enter 收起', en: 'Enter collapse' },
  'subagent-conclusion': { zh: '结论', en: 'Conclusion' },
  'subagent-hint-fold': { zh: 'Enter 思考折叠', en: 'Enter thinking' },
  'subagent-no-tools': { zh: '暂无工具调用', en: 'No tool calls' },
  'subagent-last-tool': { zh: '最近工具', en: 'last tool' },
  'subagent-tools-kept': { zh: '显示 {{kept}} 条记录（共 {{reported}} 次工具调用，其余未保留）', en: '{{kept}} records shown ({{reported}} tool uses in total; the rest were not kept)' },
  'subagent-tab-transcript': { zh: '转录', en: 'Transcript' },
  'subagent-transcript-loading': { zh: '正在读取子代理转录…', en: 'Reading the subagent transcript…' },
  'subagent-transcript-unavailable': { zh: '子代理转录暂时读不到', en: 'Subagent transcript unavailable' },
  'subagent-transcript-empty': { zh: '子代理转录为空', en: 'The subagent transcript is empty' },
  'subagent-transcript-history': { zh: '历史', en: 'history' },
  'subagent-transcript-live': { zh: '实时', en: 'live' },
  'subagent-transcript-readonly': { zh: '只读', en: 'read-only' },
  'subagent-transcript-load-older': { zh: '载入更早 {{count}} 条', en: 'Load {{count}} older' },
  'subagent-thinking-count-only': { zh: '思考内容不可见 · 约 {{tokens}} tokens', en: 'Thinking not shown · ~{{tokens}} tokens' },
  'subagent-thinking-unavailable': { zh: '思考内容不可见', en: 'Thinking not shown' },
  'subagent-transcript-retained': { zh: '已保留 {{count}} 条', en: '{{count}} lines retained' },
  'subagent-transcript-parent': { zh: '父代理 {{id}}', en: 'parent {{id}}' },
  'subagent-transcript-old-format': { zh: '旧格式：没有记录父代理，按深度 {{depth}} 显示', en: 'old format: no parent recorded; shown at depth {{depth}}' },
  'subagent-hint-page': { zh: '切页', en: 'page' },
  'subagent-hint-scroll': { zh: '滚动', en: 'scroll' },
  'subagent-hint-back': { zh: '返回', en: 'back' },
  'subagent-hint-compose': { zh: '发消息', en: 'compose' },
  'subagent-empty-hint': { zh: '让主代理发起 Task 后，子代理会出现在这里', en: 'Subagents appear here once the main agent starts Task delegations' },

  // ── Agent Teams：代理面板的团队模式（components/SubagentDashboard.tsx）──
  'team-dashboard-title': { zh: ' 代理团队 ', en: ' Agent Team ' },
  'team-dashboard-title-off': { zh: ' 代理团队（已关闭） ', en: ' Agent Team (off) ' },
  'team-mode-off-note': {
    zh: '团队已关闭：任务板只读，子代理继续运行；/team on 重新开启。',
    en: 'Team is off: the task board is read-only and subagents keep running; /team on enables it again.',
  },
  'team-status-provisioning': { zh: '准备中', en: 'provisioning' },
  'team-status-running': { zh: '运行中', en: 'running' },
  'team-status-idle': { zh: '空闲', en: 'idle' },
  'team-status-active': { zh: '活跃', en: 'active' },
  'team-status-failed': { zh: '失败', en: 'failed' },
  'team-members-title': { zh: '成员', en: 'Members' },
  'team-lead-row': { zh: 'lead · 当前会话', en: 'lead · this session' },
  'team-lead-row-peer': { zh: 'lead', en: 'lead' },
  'team-self-mark': { zh: '当前会话', en: 'this session' },
  'team-others-title': { zh: '其他子代理', en: 'Other subagents' },
  'team-tasks-title': { zh: '任务板 · {{completed}}/{{total}}', en: 'Tasks · {{completed}}/{{total}}' },
  'team-tasks-empty': { zh: '暂无任务', en: 'No tasks' },
  'team-tasks-count': { zh: '任务 {{completed}}/{{total}}', en: 'tasks {{completed}}/{{total}}' },
  'team-last-run-failed': { zh: '上一轮失败 {{error}}', en: 'last run failed {{error}}' },
  'team-task-blocked': { zh: '阻塞', en: 'blocked' },
  'team-failure': { zh: '团队记录被拒：{{failure}}', en: 'Team record rejected: {{failure}}' },

  // ── /team：团队状态与开关。旧宿主（≤0.2.2-rc.1）开关是 /plugin enable|disable；
  //    rc.2+ 由 /team on|off 写会话级选择（见 docs/agent-teams-design.md「开关机制」）──
  'team-cmd-unavailable': { zh: '当前内核没有 Agent Teams。', en: 'The current kernel has no Agent Teams.' },
  'team-cmd-usage': { zh: '未知子命令「{{sub}}」。用法：/team [status|on|off]', en: 'Unknown subcommand "{{sub}}". Usage: /team [status|on|off]' },
  'team-cmd-mode': { zh: '团队模式：{{state}}', en: 'Team mode: {{state}}' },
  'team-cmd-mode-unavailable': { zh: '团队模式：无法读取（取不到本会话的根 Agent）', en: 'Team mode: unreadable (the root agent of this session is unavailable)' },
  'team-cmd-use-switch': { zh: '切换：/team on · /team off', en: 'Switch: /team on · /team off' },
  'team-cmd-switch-confirm': {
    zh: '本会话有 {{members}} 个子代理在运行或可能仍在运行：关闭团队不会停止它们（任务工具停止，任务板与子代理保留）。确认关闭请执行 /team off force。',
    en: '{{members}} subagent(s) in this session are running or may still be running: switching Team off does not stop them (task tools stop; the task board and subagents stay). Run /team off force to confirm.',
  },
  'team-cmd-switch-failed': { zh: '切换团队模式失败：{{reason}}', en: 'Switching Team mode failed: {{reason}}' },
  'team-cmd-default-saved': { zh: '新会话将沿用此状态。', en: 'New sessions will inherit this state.' },
  'team-cmd-default-save-failed': {
    zh: '当前会话已生效，但默认设置保存失败：{{reason}}（新会话不会沿用）',
    en: 'The current session switched, but saving the default failed: {{reason}} (new sessions will not inherit it)',
  },
  'team-cmd-switch-unavailable': {
    zh: '当前启动取不到绑定会话的根 Agent，不能在会话内切换团队模式；/team 仍可查看状态。',
    en: 'This launch cannot resolve the bound session\'s root agent, so Team mode cannot be switched here; /team still reports status.',
  },
  'team-cmd-switch-moved': {
    zh: '团队开关已改为 /plugin enable|disable {{bundle}}；/team 只报告状态。',
    en: 'The team switch moved to /plugin enable|disable {{bundle}}; /team only reports status.',
  },
  'team-cmd-not-enabled': {
    zh: '团队服务未运行（bundle 未启用、启用后尚未生效，或激活失败）。开启/应用：/plugin enable {{bundle}}；需要时重启。',
    en: 'The team service is not running (bundle off, enabled but not applied yet, or activation failed). Enable/apply with /plugin enable {{bundle}}; restart if needed.',
  },
  'team-cmd-no-manager-route': {
    zh: '本次启动没有 profile 插件服务，无法在会话内切换。在终端用 dsh plugin --profile {{profile}} add {{bundle}}@<已装 DSH 版本>（关闭用 remove），然后重启；版本须与已装 DSH 完全一致。',
    en: 'This launch has no profile plugin service, so the team cannot be switched here. In a terminal run dsh plugin --profile {{profile}} add {{bundle}}@<your DSH version> (remove to switch off), then restart; the version must match the installed DSH exactly.',
  },
  'team-cmd-bundle-absent': {
    zh: '本次运行的 DSH 安装不自带团队包（/plugin list 不显示它）：先把 DSH 换到自带团队包的版本线，再重启并开启。',
    en: 'The running DSH installation does not ship the team bundle (/plugin list does not show it): switch DSH to a line that ships the team packages first, then restart and enable it.',
  },
  'team-cmd-no-manager': {
    zh: '本次启动没有 profile 插件服务：只能报告团队服务状态。',
    en: 'This launch has no profile plugin service: only the team service state can be reported.',
  },
  'team-cmd-bundle': { zh: '团队 bundle：{{state}}', en: 'Team bundle: {{state}}' },
  'team-cmd-bundle-unknown': { zh: '团队 bundle：未知（插件服务没有列出该包）', en: 'Team bundle: unknown (the plugin service does not list it)' },
  'team-cmd-on': { zh: '已开启', en: 'on' },
  'team-cmd-off': { zh: '已关闭', en: 'off' },
  'team-cmd-service': { zh: '团队服务：{{state}}', en: 'Team service: {{state}}' },
  'team-cmd-running': { zh: '运行中', en: 'running' },
  'team-cmd-pending-on': { zh: 'profile 已开启团队，但服务没有运行：重启后生效，或服务激活失败（见日志）。', en: 'The profile has the team on but the service is not running: it applies after a restart, or the service failed to activate (see the log).' },
  'team-cmd-pending-off': { zh: 'profile 已关闭团队，但服务仍在运行：重启后生效。', en: 'The profile has the team off but the service is still running: it applies after a restart.' },
  'team-cmd-no-members': { zh: '本会话没有 teammate。', en: 'No teammates in this session.' },
  'team-cmd-members': { zh: '本会话 teammate：{{total}} 个，其中 {{active}} 个运行中或准备中。', en: 'Teammates in this session: {{total}}, {{active}} running or provisioning.' },
  'team-cmd-members-unseen': {
    zh: '本会话 teammate：{{total}} 个，其中 {{active}} 个运行中或准备中，{{unseen}} 个可能在运行（从 teammate 会话里看不到）。',
    en: 'Teammates in this session: {{total}}, {{active}} running or provisioning, {{unseen}} may be running (not visible from a teammate).',
  },

  // ── agent team：子代理转录视图、发消息输入框、消息流 ──
  'agent-view-title': { zh: '子代理转录', en: 'Agent transcript' },
  'agent-view-readonly': { zh: '只读', en: 'read-only' },
  'agent-view-live': { zh: '实时', en: 'live' },
  'agent-view-history': { zh: '历史', en: 'history' },
  'agent-view-back': { zh: '返回来源', en: 'back to source' },
  'agent-view-open-action': { zh: '主屏查看', en: 'open in main view' },
  'agent-view-source-chat': { zh: '来自聊天', en: 'from chat' },
  'agent-view-source-dashboard': { zh: '来自代理面板', en: 'from agents panel' },
  'agent-view-source-detail': { zh: '来自详情', en: 'from detail' },
  'agent-view-source-card': { zh: '来自转录卡', en: 'from transcript card' },
  'agent-view-no-transcript': { zh: '此代理没有可查看的转录', en: 'No transcript for this agent' },
  'agent-view-retained-tail': { zh: '没有完整历史，只显示最近 {{count}} 条输出', en: 'No full history; showing the last {{count}} output lines' },
  // 转录视图右侧的工作台：信息、工具、父代理与同级切换
  'agent-view-panel-title': { zh: '工作台', en: 'workbench' },
  'agent-view-panel-metadata': { zh: '信息', en: 'metadata' },
  'agent-view-panel-tools': { zh: '工具', en: 'tools' },
  'agent-view-parent-context': { zh: '父代理与同级', en: 'parent & siblings' },
  'agent-view-field-status': { zh: '状态', en: 'status' },
  'agent-view-field-mode': { zh: '模式', en: 'mode' },
  'agent-view-field-model': { zh: '模型', en: 'model' },
  'agent-view-field-tokens': { zh: 'token', en: 'tokens' },
  'agent-view-field-duration': { zh: '时长', en: 'duration' },
  'agent-view-field-run': { zh: '运行', en: 'run' },
  'agent-view-field-session': { zh: '会话', en: 'session' },
  'agent-view-field-depth': { zh: '深度', en: 'depth' },
  'agent-view-tools-none': { zh: '无工具记录', en: 'no tool records' },
  'agent-view-tools-reported': { zh: '共 {{reported}} 次 · 显示 {{kept}}', en: '{{reported}} in total · {{kept}} shown' },
  'agent-view-tools-more': { zh: '还有 {{count}} 条', en: '{{count}} more' },
  'agent-view-parent-main': { zh: '↑ 主循环', en: '↑ main loop' },
  'agent-view-parent-unknown': { zh: '父代理未知', en: 'parent unknown' },
  'agent-view-parent-agent': { zh: '父代理 {{id}}', en: 'parent {{id}}' },
  'agent-view-parent-not-in-roster': { zh: '父代理 {{id}}（不在当前列表）', en: 'parent {{id}} (not in the list)' },
  'agent-view-siblings-none': { zh: '没有同级代理', en: 'no siblings' },
  'agent-view-siblings-more': { zh: '还有 {{count}} 个同级', en: '{{count}} more siblings' },
  'agent-view-select-sibling': { zh: 'Tab 工作台 · 切换同级', en: 'Tab workbench · switch siblings' },
  'agent-view-select-sibling-focused': { zh: '↑↓ 选择 · ⏎ 切换 · Esc 退出面板', en: '↑↓ select · ⏎ switch · Esc leave panel' },
  // 代理面板里「其他会话的代理」一栏
  'agents-peers-title': { zh: '其他会话的代理', en: 'agents in other sessions' },
  'agents-peers-empty': { zh: '列表为空', en: 'none' },
  'agents-peers-note': { zh: '无法从这里给其他会话的代理发消息', en: 'agents in other sessions cannot be messaged from here' },
  'subagent-count-nested': { zh: '嵌套', en: 'nested' },
  'subagent-nested-mark': { zh: '嵌套子代理', en: 'nested subagent' },
  'agent-message-source-user': { zh: '用户', en: 'user' },
  'agent-message-source-parent': { zh: '父代理', en: 'parent' },
  'agent-message-source-child': { zh: '子代理', en: 'child' },
  'agent-message-from-to': { zh: '{{from}} → {{to}}', en: '{{from}} → {{to}}' },
  'agent-message-unknown-target': { zh: '收发方未知', en: 'unknown sender/recipient' },
  'agent-message-no-delivery-fact': { zh: '送达状态未知', en: 'delivery status unknown' },
  'agent-message-delivery-issued': { zh: '已发出', en: 'issued' },
  'agent-message-delivery-queued': { zh: '已入队', en: 'queued' },
  'agent-message-delivery-delivered': { zh: '已送达', en: 'delivered' },
  'agent-message-delivery-held': { zh: '暂扣', en: 'held' },
  'agent-message-delivery-refused': { zh: '已拒收', en: 'refused' },
  'agent-message-delivery-expired': { zh: '已过期', en: 'expired' },
  'agent-message-delivery-unknown': { zh: '未知', en: 'unknown' },
  'agent-message-via-parent-mediated': { zh: '经父代理转发', en: 'via parent relay' },
  'agent-message-via-direct-continuable': { zh: '直发子代理', en: 'direct to child' },
  'agent-message-via-agent-relay': { zh: '代理中继', en: 'agent relay' },
  'agent-message-compose-title': { zh: '发送给 {{name}}', en: 'Send to {{name}}' },
  'agent-message-submitted': { zh: '最近发送', en: 'submitted' },
  'agent-message-inbox-note': { zh: '已送进对方收件箱，不代表已读或已执行', en: 'in the inbox; not necessarily read or acted on' },
  'agent-message-unavailable': { zh: '当前无法发送', en: 'sending is unavailable right now' },
  'agent-message-target-ambiguous': { zh: '有同名代理，按 id {{id}} 区分', en: 'duplicate names; told apart by id {{id}}' },
  'agent-message-target-nameless': { zh: '此代理没有可用的名称，无法发送', en: 'this agent has no name to address; cannot send' },
  'agent-message-target-not-resumable': { zh: '目标代理已无法恢复', en: 'target cannot be resumed' },
  'agent-message-parent-unavailable': { zh: '父代理不可用，未发送', en: 'parent unavailable; not sent' },
  'agent-message-unauthorized': { zh: '没有向该代理发消息的权限', en: 'not allowed to message this agent' },
  'agent-message-delivery-unavailable': { zh: '当前无法投递给目标代理', en: 'delivery to the target is unavailable' },
  'send-message-card-resuming': { zh: '唤醒中', en: 'resuming' },
  'send-message-card-resumed': { zh: '已唤醒 {{id}}', en: 'resumed {{id}}' },
  'send-message-card-args': { zh: '── 参数 ──', en: '── args ──' },
  'send-message-card-result': { zh: '── 结果 ──', en: '── result ──' },
  'send-message-card-summary-label': { zh: '摘要', en: 'summary' },
  'agent-message-dispatch-failed': { zh: '发送失败', en: 'dispatch failed' },
  'agent-message-parent-interrupted': { zh: '父回合被中断，未送达', en: 'parent turn interrupted; not delivered' },
  'agent-message-draft-retained': { zh: '草稿已保留', en: 'draft retained' },
  'agent-message-hint-queue': { zh: 'Enter 发送（排在父代理当前回合之后，不打断）· Esc 退出输入', en: 'Enter send (after the parent\'s current turn, no interrupt) · Esc leave input' },
  'agent-message-hint-queue-steer': { zh: 'Enter 排队 · Ctrl+Enter 插话 · Esc 退出输入', en: 'Enter queue · Ctrl+Enter steer · Esc leave input' },
  'agent-message-hint-nameless': { zh: '此代理没有名称：只能查看，不能发送', en: 'nameless agent: view only, cannot send' },
  'agent-messages-tab': { zh: '消息', en: 'Messages' },

  // ── background jobs (ctx.jobs): JobCard / JobsPanel / status chip ─────
  'jobs-card-prefix': { zh: '任务：', en: 'job: ' },
  'jobs-status-running': { zh: '运行中', en: 'running' },
  'jobs-status-stopping': { zh: '停止中', en: 'stopping' },
  'jobs-status-completed': { zh: '已完成', en: 'completed' },
  'jobs-status-failed': { zh: '失败', en: 'failed' },
  'jobs-status-killed': { zh: '已停止', en: 'killed' },
  'jobs-panel-title': { zh: ' 后台任务 ', en: ' Background Jobs ' },
  'jobs-panel-count-running': { zh: '运行中', en: 'running' },
  'jobs-panel-count-completed': { zh: '已完成', en: 'completed' },
  'jobs-panel-count-failed': { zh: '失败', en: 'failed' },
  'jobs-panel-empty': { zh: '当前会话暂无后台任务', en: 'No background jobs in the current session' },
  'jobs-panel-empty-hint': { zh: '后台运行的命令（run_in_background）会出现在这里', en: 'Commands the agent runs in the background appear here' },
  'jobs-panel-hint': { zh: '↑/↓ 选择 · e 展开/收起 · k 两次停止 · Esc 关闭', en: '↑/↓ select · e expand/fold · press k twice to stop · Esc close' },
  'jobs-kill-armed': { zh: '再按 k 确认停止', en: 'press k again to confirm' },
  'jobs-panel-started': { zh: '开始', en: 'started' },
  'jobs-panel-finished': { zh: '结束', en: 'finished' },
  'jobs-panel-context-title': { zh: '后台任务 {{id}}', en: 'Background job {{id}}' },
  'jobs-panel-context-heading': { zh: '后台任务 {{id}}（{{status}}）', en: 'Background job {{id}} ({{status}})' },
  'jobs-panel-context-command': { zh: '命令：{{command}}', en: 'Command: {{command}}' },
  'jobs-panel-context-output': { zh: '输出（末 {{n}} 行）：', en: 'Output (last {{n}} lines):' },
  'jobs-panel-context-no-output': { zh: '（暂无输出）', en: '(no output yet)' },
  'jobs-panel-output': { zh: '输出', en: 'output' },
  'jobs-panel-output-at': { zh: '输出更新于', en: 'output updated' },
  'jobs-panel-no-output-yet': { zh: '（暂无镜像输出——agent 读取后显示）', en: '(no mirrored output yet — appears when the agent reads it)' },
  'jobs-output-gap': { zh: '……较早的输出已丢弃……', en: '……earlier output discarded……' },
  'jobs-output-dropped': { zh: '部分输出未保留', en: 'some output not retained' },
  // jobs 详情：最近进度、时间线、只保留尾部输出的说明。进度文本原样显示，
  // 不解析成百分比。
  'jobs-progress-latest': { zh: '进度', en: 'progress' },
  'jobs-progress-updated-at': { zh: '更新 {{time}}', en: 'updated {{time}}' },
  'jobs-progress-source': { zh: '来源 {{source}}', en: 'source {{source}}' },
  'jobs-timeline': { zh: '时间线（最近）', en: 'timeline (latest)' },
  'jobs-timeline-started': { zh: '启动', en: 'started' },
  'jobs-timeline-progress': { zh: '进度', en: 'progress' },
  'jobs-timeline-output': { zh: '输出', en: 'output' },
  'jobs-timeline-gap': { zh: '缺口', en: 'gap' },
  'jobs-timeline-settled': { zh: '结束', en: 'ended' },
  'jobs-timeline-gap-count': { zh: '输出缺口 {{n}} 处', en: '{{n}} output gaps' },
  'jobs-timeline-events-unavailable': { zh: '时间线不可用（任务在本次启动前就已开始）', en: 'timeline unavailable (the job started before this launch)' },
  'jobs-output-retained-tail': { zh: '仅保留最近 {{n}} 行', en: 'last {{n}} lines retained' },
  'jobs-output-spill': { zh: '完整输出落盘：{{path}}', en: 'full output retained at: {{path}}' },
  'jobs-toast-completed': { zh: '后台任务完成：{{label}}（{{id}} · 用时 {{duration}}）', en: 'Background job completed: {{label}} ({{id}} · {{duration}})' },
  'jobs-toast-failed': { zh: '后台任务失败：{{label}}（{{id}} · {{detail}}）', en: 'Background job failed: {{label}} ({{id}} · {{detail}})' },
  'jobs-toast-killed': { zh: '后台任务已停止：{{label}}（{{id}} · 用时 {{duration}}）', en: 'Background job killed: {{label}} ({{id}} · {{duration}})' },
  'jobs-kill-failed': { zh: '无法停止任务 {{id}}（任务不存在或任务服务未挂载）', en: 'Could not kill job {{id}} (unknown job or jobs service not mounted)' },
  'jobs-detail-unknown': { zh: '状态未知', en: 'status unknown' },
  'jobs-steer-killed': { zh: '我通过 /jobs 面板停止了后台任务 {{id}}（{{label}}）', en: 'I killed background job {{id}} ({{label}}) via the /jobs panel' },
  // 连续任务卡成组（JobGroupHeader）：一批 run_in_background 连着落下时，
  // 组头一行汇总整组、组内不再互相空行；全组落定后整组折叠成这一行。
  'jobs-group-title': { zh: '后台任务 ×{{count}}', en: 'background jobs ×{{count}}' },
  'jobs-group-folded': { zh: '已折叠 {{count}} 个后台任务', en: '{{count}} background jobs folded' },
  'jobs-group-running': { zh: '{{count}} 运行中', en: '{{count}} running' },
  'jobs-group-completed': { zh: '{{count}} 已完成', en: '{{count}} completed' },
  'jobs-group-failed': { zh: '{{count}} 失败', en: '{{count}} failed' },
  'jobs-group-killed': { zh: '{{count}} 已停止', en: '{{count}} killed' },
  'jobs-group-all-completed': { zh: '全部完成', en: 'all completed' },
  'jobs-group-elapsed': { zh: '合计 {{duration}}', en: '{{duration}} total' },
  'jobs-group-hint-expand': { zh: '点击展开', en: 'click to expand' },
  'jobs-group-hint-fold': { zh: '点击折叠', en: 'click to fold' },

  // ── components/questions/PlanReviewPanel.tsx ────────────────────────
  'plan-review-fallback-header': { zh: '计划评审', en: 'Plan review' },
  'plan-review-feedback-placeholder': { zh: '输入反馈，告诉模型要改什么…', en: 'Tell the model what to change…' },
  'plan-review-approve-needs-empty': { zh: '请先清空反馈再批准（或在输入行回车提交反馈）', en: 'Clear the feedback to approve (or press Enter on the input row to send it)' },
  'plan-review-hint': { zh: '↑/↓ 选择 · 1/2 快选 · 打字输入反馈 · {{paste}} 粘贴 · Enter 提交 · Esc 打断评审', en: '↑/↓ select · 1/2 quick-pick · type feedback · {{paste}} paste · Enter submit · Esc dismiss' },

  // ── providerWizard.ts ────────────────────────────────────────────────
  'provider-unavailable': { zh: '/provider 需要经 dsh profile 启动（settings / credentials / llm-pi-ai 服务未挂载）', en: '/provider requires starting through a dsh profile (settings / credentials / llm-pi-ai services not mounted)' },
  'provider-q-mode': { zh: '要添加哪种模型提供方？', en: 'Which kind of model provider do you want to add?' },
  'provider-opt-catalog': { zh: '内置 provider', en: 'Built-in provider' },
  'provider-opt-catalog-desc': { zh: 'openai、anthropic、deepseek 等内置目录，自动继承端点与协议', en: 'Built-in catalog such as openai, anthropic, deepseek — endpoint and protocol inherited' },
  'provider-opt-custom': { zh: '自定义 API 端点', en: 'Custom API endpoint' },
  'provider-opt-custom-desc': { zh: 'OpenAI / Anthropic 兼容的网关或自建服务', en: 'An OpenAI/Anthropic-compatible gateway or self-hosted server' },
  'provider-q-catalog': { zh: '选择 provider', en: 'Choose a provider' },
  'provider-opt-other-route': { zh: '其他（手动输入路由名）', en: 'Other (enter a route name)' },
  'provider-opt-other-route-desc': { zh: '目录里没列出的 catalog 路由', en: 'A catalog route not listed above' },
  'provider-q-route-id': { zh: '输入路由名', en: 'Enter a route name' },
  'provider-q-route-id-detail': { zh: '小写字母开头，可含数字与连字符，如 my-gateway', en: 'Lowercase letter first, digits and dashes allowed, e.g. my-gateway' },
  'provider-route-id-invalid': { zh: '路由名不合法：须以小写字母开头，仅含小写字母 / 数字 / 连字符', en: 'Invalid route name: must start with a lowercase letter, only lowercase letters / digits / dashes' },
  'provider-q-apikey': { zh: '输入 API key', en: 'Enter the API key' },
  'provider-q-apikey-detail': { zh: '密钥将写入 ~/.dsh/.credentials.yaml（权限 0600），不会出现在会话记录中', en: 'The key is stored in ~/.dsh/.credentials.yaml (mode 0600) and never shown in the transcript' },
  'provider-q-baseurl-choice': { zh: '是否覆盖默认 API 端点（baseURL）？', en: 'Override the default API endpoint (baseURL)?' },
  'provider-opt-baseurl-skip': { zh: '跳过，使用默认端点', en: 'Skip — use the default endpoint' },
  'provider-opt-baseurl-input': { zh: '现在输入 baseURL', en: 'Enter a baseURL now' },
  'provider-q-baseurl': { zh: '输入 baseURL', en: 'Enter the baseURL' },
  'provider-q-protocol': { zh: '选择 API 协议', en: 'Choose the wire protocol' },
  'provider-protocol-completions-desc': { zh: 'OpenAI Chat Completions 兼容（大多数网关）', en: 'OpenAI Chat Completions compatible (most gateways)' },
  'provider-protocol-responses-desc': { zh: 'OpenAI Responses API', en: 'OpenAI Responses API' },
  'provider-protocol-anthropic-desc': { zh: 'Anthropic Messages API', en: 'Anthropic Messages API' },
  'provider-discovery-running': { zh: '正在探测该端点公布的模型…', en: 'Discovering the models this endpoint advertises…' },
  'provider-discovery-failed': { zh: '模型探测失败，改为手动输入模型 id', en: 'Model discovery failed — enter model ids manually instead' },
  'provider-q-models': { zh: '选择要启用的模型（可在输入行逗号分隔补充）', en: 'Select the models to enable (add more comma-separated on the input row)' },
  'provider-model-edit-hint': { zh: '聚焦模型 / 输入自定义 id 后按 Tab 编辑能力', en: 'Tab edits the focused model or last manual id' },
  'provider-model-editor-title': { zh: '编辑模型能力', en: 'Edit model capabilities' },
  'provider-model-context-window': { zh: '上下文窗口', en: 'Context window' },
  'provider-model-max-tokens': { zh: '最大输出 token', en: 'Max output tokens' },
  'provider-model-reasoning-efforts': { zh: '支持的推理档位', en: 'Supported reasoning efforts' },
  'provider-model-multimodal': { zh: '多模态（图片）', en: 'Multimodal (images)' },
  'provider-model-multimodal-short': { zh: '图片', en: 'image' },
  'provider-model-save': { zh: '保存能力草稿', en: 'Save capability draft' },
  'provider-model-save-short': { zh: '保存', en: 'save' },
  'provider-model-enter-to-save': { zh: 'Enter 保存', en: 'Enter saves' },
  'provider-model-inherit': { zh: '继承默认', en: 'Inherit default' },
  'provider-model-default-capacity': { zh: '目录/端点公布：{{n}}', en: 'Catalog/endpoint reports: {{n}}' },
  'provider-model-default-image': { zh: '继承默认 · 文本+图片', en: 'Inherit · text+images' },
  'provider-model-default-text': { zh: '继承默认 · 仅文本', en: 'Inherit · text only' },
  'provider-model-input-image': { zh: '是 · 文本+图片', en: 'Yes · text+images' },
  'provider-model-input-text': { zh: '否 · 仅文本', en: 'No · text only' },
  'provider-model-capacity-hint': { zh: '正整数/K/M；留空恢复继承', en: 'Positive tokens / K / M; blank inherits' },
  'provider-model-reasoning-hint': { zh: 'none 禁用 · 如 off,low,high,max=ultra', en: 'none disables · e.g. off,low,high,max=ultra' },
  'provider-model-input-hint': { zh: '←/→ 或空格切换；目前支持文本/图片', en: '←/→ or Space changes text/image support' },
  'provider-model-capacity-invalid': { zh: '容量必须为正的安全整数（支持 K/M）', en: 'Capacity must be a positive safe integer (K/M supported)' },
  'provider-model-reasoning-invalid': { zh: '档位须为 off/minimal/low/medium/high/xhigh/max；不能重复或只含 off', en: 'Use off/minimal/low/medium/high/xhigh/max; no duplicates or off-only list' },
  'provider-model-input-invalid': { zh: '至少保留文本或图片输入', en: 'Keep at least one text or image input modality' },
  'provider-model-field-too-long': { zh: '字段最多 {{n}} 个字符', en: 'Field limit: {{n}} characters' },
  'provider-model-paste-text-only': { zh: '此字段只接受文本粘贴', en: 'This field only accepts text paste' },
  'provider-model-reasoning-unavailable': { zh: '推理档位编辑需要 DSH 0.2.0-rc.1+', en: 'Reasoning effort editing requires DSH 0.2.0-rc.1+' },
  'provider-model-reasoning-unavailable-short': { zh: '上游版本不支持', en: 'unsupported by host' },
  'provider-model-override-unavailable': { zh: '保持整个 catalog 时的单模型覆盖需要 DSH 0.2.0-rc.2+；请更新 DSH 后重试', en: 'Per-model overrides while keeping the full catalog require DSH 0.2.0-rc.2+; update DSH and retry' },
  'provider-model-edited': { zh: '（能力已编辑）', en: '(capabilities edited)' },
  'provider-models-stored-only': { zh: '模型探测失败，仍可编辑已有模型的能力', en: 'Discovery failed; stored model capabilities are still editable' },
  'provider-line-model-capabilities': { zh: '能力覆盖：{{models}}', en: 'Capability overrides: {{models}}' },
  'hint-provider-model-editor': { zh: '↑/↓/Tab 字段 · Enter 保存 · Esc 返回', en: '↑/↓/Tab fields · Enter save · Esc back' },
  'provider-q-models-fallback': { zh: '输入模型 id（逗号分隔）', en: 'Enter model ids (comma-separated)' },
  'provider-models-required': { zh: '自定义端点至少需要一个模型 id', en: 'A custom endpoint needs at least one model id' },
  'provider-q-confirm': { zh: '确认写入该 provider 配置？', en: 'Write this provider configuration?' },
  'provider-route-exists-warning': { zh: '⚠ 该路由已有配置，写入将覆盖现有设置', en: '⚠ This route is already configured — writing overwrites it' },
  'provider-opt-confirm-write': { zh: '写入并启用', en: 'Write and enable' },
  'provider-opt-confirm-cancel': { zh: '取消', en: 'Cancel' },
  'provider-line-action-added': { zh: '✓ {{route}} · 已添加', en: '✓ {{route}} · added' },
  'provider-line-action-updated': { zh: '✓ {{route}} · 配置已更新', en: '✓ {{route}} · configuration updated' },
  'provider-line-action-updated-models': { zh: '✓ {{route}} · 模型列表已更新', en: '✓ {{route}} · model list updated' },
  'provider-line-action-deleted': { zh: '✓ {{route}} · 已删除', en: '✓ {{route}} · deleted' },
  'provider-line-route': { zh: '路由：{{route}}', en: 'Route: {{route}}' },
  'provider-line-keyref': { zh: '密钥引用：{{ref}}（已写入 ~/.dsh/.credentials.yaml）', en: 'Key ref: {{ref}} (stored in ~/.dsh/.credentials.yaml)' },
  'provider-line-keyref-preview': { zh: '密钥引用：{{ref}}（确认后写入 ~/.dsh/.credentials.yaml）', en: 'Key ref: {{ref}} (will be stored in ~/.dsh/.credentials.yaml after confirmation)' },
  'provider-line-keyref-env': { zh: '密钥引用：{{ref}}（进程环境已提供同名变量，跳过写入）', en: 'Key ref: {{ref}} (already in the process environment, write skipped)' },
  'provider-line-endpoint': { zh: '端点：{{url}}', en: 'Endpoint: {{url}}' },
  'provider-line-models': { zh: '模型：{{models}}', en: 'Models: {{models}}' },
  'provider-line-models-catalog': { zh: '模型：整个 catalog（未收窄）', en: 'Models: the whole catalog (not narrowed)' },
  'provider-models-delta-added': { zh: '新增 {{n}}', en: '+{{n}}' },
  'provider-models-delta-removed': { zh: '移除 {{n}}', en: '-{{n}}' },
  'provider-models-delta-wrap': { zh: '（{{parts}}）', en: ' ({{parts}})' },
  'provider-row-model-new': { zh: '线上新增', en: 'new on endpoint' },
  'provider-live-fetch-failed': { zh: '端点模型列表拉取失败，仅显示内置目录', en: 'Live model fetch failed — showing the installed catalog only' },
  'provider-catalog-fetch-failed': { zh: '内置目录读取失败，线上模型容量不会写入 catalog 配置', en: 'Installed catalog lookup failed — endpoint capacities will not be written into the catalog profile' },
  'provider-live-fetch-unavailable': { zh: '该路由无法安全实时拉取模型，已回退到内置目录', en: 'Live model fetch is unavailable for this route — showing the installed catalog only' },
  'provider-catalog-models-only': { zh: '该 catalog 路由的协议无法确定，线上新增模型请先改用自定义端点并指定协议', en: 'This catalog route has no single known protocol; use a custom endpoint with an explicit protocol for new models' },
  'provider-catalog-snapshot-note': { zh: '下方 {{n}} 项来自内置目录快照；该路由未设置 baseURL，无法实时拉取端点模型', en: 'The {{n}} items below come from the installed catalog snapshot; this route sets no baseURL, so its endpoint cannot be probed live' },
  'provider-rollback-ok': { zh: '已回滚刚写入的密钥', en: 'Rolled back the just-written key' },
  'provider-rollback-failed': { zh: '密钥回滚失败，请手动检查 ~/.dsh/.credentials.yaml', en: 'Key rollback failed — check ~/.dsh/.credentials.yaml manually' },
  'provider-write-failed': { zh: 'provider 配置写入失败 · {{{err}}}', en: 'Failed to write the provider configuration · {{{err}}}' },
  'provider-cancelled': { zh: '已取消添加 provider', en: 'Provider setup cancelled' },
  'provider-success': { zh: 'provider {{route}} 已添加', en: 'Provider {{route}} added' },
  'provider-switch-hint': { zh: '运行 /model 可切换到新 provider 的模型', en: 'Run /model to switch to the new provider’s models' },
  'provider-q-switch': { zh: '要切换到新 provider 的哪个模型？', en: 'Switch to which model from the new provider?' },
  'provider-opt-switch-now': { zh: '切换到 {{model}}', en: 'Switch to {{model}}' },
  'provider-opt-switch-keep': { zh: '保持当前模型', en: 'Keep the current model' },
  'provider-opt-switch-keep-desc': { zh: '当前：{{model}}', en: 'Current: {{model}}' },
  // /provider OAuth 分支（内置 OAuth 模块挂载 ctx.dshAuth 时出现）
  'provider-opt-oauth': { zh: '账号登录（OAuth）', en: 'Account sign-in (OAuth)' },
  'provider-opt-oauth-desc': { zh: '使用当前宿主支持的账号登录，无需 API key', en: 'Sign in with an account supported by this host — no API key' },
  'provider-q-oauth': { zh: '登录哪个账号？', en: 'Sign in to which account?' },
  'provider-oauth-state-in': { zh: '已登录 · 令牌到期 {{time}}', en: 'Signed in · token expires {{time}}' },
  'provider-oauth-state-in-no-expiry': { zh: '已登录', en: 'Signed in' },
  'provider-oauth-state-expired': { zh: '已登录但令牌已过期，重新登录即可恢复', en: 'Signed in but the token expired — sign in again to restore' },
  'provider-q-oauth-signed': { zh: '{{provider}} 已登录，接下来？', en: '{{provider}} is signed in — what next?' },
  'provider-opt-oauth-relogin': { zh: '重新登录', en: 'Sign in again' },
  'provider-opt-oauth-relogin-desc': { zh: '更换账号或刷新已有凭据', en: 'Switch accounts or refresh the stored credential' },
  'provider-opt-oauth-logout': { zh: '登出', en: 'Sign out' },
  'provider-opt-oauth-logout-desc': { zh: '删除本地保存的 OAuth 凭据', en: 'Remove the locally stored OAuth credential' },
  'provider-oauth-none': { zh: '没有可 OAuth 登录的 provider（检查 OAuth 模块是否挂载）', en: 'No OAuth-capable providers (check whether the OAuth module is mounted)' },
  'provider-oauth-login-ok': { zh: '{{provider}} 登录成功', en: 'Signed in to {{provider}}' },
  'provider-oauth-login-failed': { zh: 'OAuth 登录失败 · {{{err}}}', en: 'OAuth sign-in failed · {{{err}}}' },
  'provider-oauth-logout-ok': { zh: '{{provider}} 已登出', en: 'Signed out of {{provider}}' },
  'provider-line-oauth-provider': { zh: '路由：{{provider}}', en: 'Route: {{provider}}' },
  'provider-line-oauth-flow': { zh: '登录方式：{{flow}}', en: 'Sign-in: {{flow}}' },
  'provider-line-oauth-expires': { zh: '令牌到期：{{time}}', en: 'Token expires: {{time}}' },
  'provider-line-oauth-out': { zh: '已登出，本地 OAuth 凭据已删除', en: 'Signed out — the stored OAuth credential was removed' },
  // 内置 OAuth 与 pi-ai AuthInteraction 之间的问卷桥（provider 自带提示原文不改写）
  'oauth-event-auth-url': { zh: '打开以下 URL 完成授权（本地回调会自动结束登录）：\n{{url}}', en: 'Open this URL to authorize (a local callback completes sign-in):\n{{url}}' },
  'oauth-event-device-code': { zh: '访问 {{uri}} 并输入以下代码：\n  {{code}}', en: 'Visit {{uri}} and enter this code:\n  {{code}}' },
  'oauth-copy-link': { zh: '复制授权链接', en: 'Copy authorization link' },
  'oauth-copy-code': { zh: '复制代码', en: 'Copy code' },
  'oauth-open-again': { zh: '重新打开浏览器', en: 'Open browser again' },
  'oauth-cancel': { zh: '取消登录', en: 'Cancel sign-in' },
  'oauth-auth-url-opened': { zh: '授权页面已在浏览器打开，请在浏览器中完成登录。', en: 'Authorization page opened in your browser — complete the sign-in there.' },
  'oauth-auth-url-opened-fallback': { zh: '若页面未打开，请复制下方链接手动访问。', en: 'If it did not open, copy the link below and open it by hand.' },
  'oauth-auth-url-manual': { zh: '打开以下 URL 完成授权。', en: 'Open this URL to authorize.' },
  'oauth-auth-url-copy-hint': { zh: '链接较长，换行后不宜手选；可使用复制操作。', en: 'Copy the link below (it is too long to select reliably once wrapped):' },
  'oauth-device-opened': { zh: '请在已打开的浏览器页面（{{uri}}）输入以下代码：', en: 'Enter this code on the page opened in your browser ({{uri}}):' },
  'oauth-device-manual': { zh: '访问 {{uri}} 并输入以下代码：', en: 'Visit {{uri}} and enter this code:' },
  'oauth-secret-unmasked': { zh: '此输入界面不会隐藏内容，请留意屏幕可见范围', en: 'Input is not masked on this surface — mind your screen' },
  'oauth-copied': { zh: '已复制，可粘贴到需要的位置。', en: 'Copied — paste it where you need it.' },
  'oauth-copy-failed': { zh: '复制失败；请手动选取文字。', en: 'Copy failed — no clipboard helper answered; select the text manually.' },
  'oauth-reopened': { zh: '已在浏览器重新打开。', en: 'Reopened in your browser.' },
  'oauth-open-failed': { zh: '无法打开浏览器，请改为复制链接。', en: 'Could not open the browser; copy the link instead.' },
  'oauth-waiting': { zh: '等待授权…', en: 'Waiting for authorization…' },
  'oauth-choose-action': { zh: '请选择一个操作。', en: 'Choose an action.' },
  // /provider 动作层（添加/编辑；删除并入编辑菜单）
  'provider-q-action': { zh: '要做什么？', en: 'What do you want to do?' },
  'provider-opt-action-add': { zh: '添加新 provider', en: 'Add a new provider' },
  'provider-opt-action-add-desc': { zh: '内置目录或自定义 API 端点', en: 'Built-in catalog or a custom API endpoint' },
  'provider-opt-action-edit': { zh: '编辑已有 provider', en: 'Edit an existing provider' },
  'provider-opt-action-edit-desc': { zh: '修改密钥、端点、协议、模型，或删除该 provider', en: 'Change the key, endpoint, protocol, or models — or delete the provider' },
  'provider-q-edit': { zh: '选择要编辑的 provider', en: 'Choose a provider to edit' },
  'provider-none-configured': { zh: '没有已配置的 provider，先用「添加新 provider」创建', en: 'No configured providers — create one with “Add a new provider” first' },
  'provider-row-models': { zh: '{{n}} 个模型', en: '{{n}} models' },
  'provider-row-catalog': { zh: '整个 catalog', en: 'whole catalog' },
  'provider-row-key-shadowed': { zh: '密钥来自环境变量', en: 'key from the environment' },
  // /provider 编辑菜单（选中 provider 后；每项改完立即保存并退出）
  'provider-q-edit-menu': { zh: '{{route}} 要编辑哪一项？', en: 'What would you like to change for {{route}}?' },
  'provider-opt-edit-key': { zh: '编辑 API Key', en: 'Edit API Key' },
  'provider-opt-edit-baseurl': { zh: '编辑 Base URL', en: 'Edit Base URL' },
  'provider-opt-edit-protocol': { zh: '编辑 wire protocol', en: 'Edit wire protocol' },
  'provider-opt-edit-models': { zh: '编辑模型列表', en: 'Edit model list' },
  'provider-opt-edit-delete': { zh: '删除该 provider', en: 'Delete this provider' },
  'provider-opt-edit-delete-desc': { zh: '移除配置与 API key', en: 'Remove the configuration and the API key' },
  'provider-key-env-not-editable': { zh: '{{route}} 的 API key 来自环境变量（{{ref}}），无法在此修改', en: '{{route}}’s API key comes from the environment ({{ref}}) and cannot be edited here' },
  'provider-key-no-ref': { zh: '{{route}} 未配置密钥引用（没有可持久化的 API key），无法在此修改', en: '{{route}} has no credential ref (no persisted API key) and cannot be edited here' },
  'provider-line-key-none': { zh: '密钥：未配置（无密钥引用，环境提供时按需读取）', en: 'Key: none configured (no credential ref; resolved from environment when present)' },
  'provider-key-empty': { zh: 'API key 不能为空，未作修改', en: 'API key cannot be empty — no change made' },
  'provider-q-key-overwrite-confirm': { zh: '密钥 {{ref}} 被多个 provider 共用，确认覆盖？', en: 'Key ref {{ref}} is shared by several providers — overwrite it?' },
  'provider-opt-key-overwrite-yes': { zh: '覆盖共用密钥', en: 'Overwrite the shared key' },
  'provider-key-overwrite-warning': { zh: '⚠ 该密钥还被 {{routes}} 使用，写入新 key 会同时替换它们的凭据', en: '⚠ This key is also used by {{routes}}; writing a new one rotates the credential for all of them' },
  'provider-row-model-missing': { zh: '本次未发现（保留现有配置）', en: 'not found in this discovery (kept as configured)' },
  'provider-edit-no-changes': { zh: '没有做任何修改', en: 'No changes made' },
  'provider-line-key-kept': { zh: '密钥：保持不变（{{ref}}）', en: 'Key: unchanged ({{ref}})' },
  'provider-line-key-updated': { zh: '密钥引用：{{ref}}（已更新）', en: 'Key ref: {{ref}} (updated)' },
  'provider-edit-current': { zh: '当前值：{{value}}', en: 'Current: {{value}}' },
  'provider-edit-success': { zh: 'provider {{route}} 已更新', en: 'Provider {{route}} updated' },
  'provider-edit-cancelled': { zh: '已取消编辑 provider', en: 'Provider edit cancelled' },
  // /provider 删除分支
  'provider-q-delete-confirm': { zh: '确认删除 provider {{route}}？', en: 'Delete provider {{route}}?' },
  'provider-opt-delete-yes': { zh: '删除配置和密钥', en: 'Delete config and key' },
  'provider-delete-cancelled': { zh: '已取消删除 provider', en: 'Provider deletion cancelled' },
  'provider-delete-success': { zh: 'provider {{route}} 已删除', en: 'Provider {{route}} deleted' },
  'provider-delete-failed': { zh: '删除失败 · {{{err}}}', en: 'Failed to delete · {{{err}}}' },
  'provider-line-deleted-key': { zh: '已删除密钥引用 {{ref}}', en: 'Removed key ref {{ref}}' },
  'provider-line-deleted-key-shadowed': { zh: '密钥引用 {{ref}} 来自环境变量，未删除', en: 'Key ref {{ref}} comes from the environment; not removed' },
  'provider-delete-shared-warning': { zh: '⚠ 密钥 {{ref}} 与 {{routes}} 共用，删除本 provider 不会移除该密钥', en: '⚠ Key ref {{ref}} is shared with {{routes}}; deleting this provider keeps the key' },
  'provider-line-deleted-key-shared': { zh: '密钥引用 {{ref}} 仍被 {{routes}} 使用，未删除', en: 'Key ref {{ref}} is still used by {{routes}}; not removed' },
  'provider-line-deleted-key-reserved': { zh: '密钥引用 {{ref}} 属于宿主保留命名空间，未删除', en: 'Key ref {{ref}} is in the host-reserved credential namespace; not removed' },
  'provider-unknown-ref-users': { zh: '（引用查询不可用）', en: '(ref query unavailable)' },
  'provider-line-deleted-key-cleanup-failed': { zh: '密钥引用 {{ref}} 清理失败，请手动检查 ~/.dsh/.credentials.yaml', en: 'Failed to remove key ref {{ref}} — check ~/.dsh/.credentials.yaml manually' },
  'provider-delete-key-cleanup-failed': { zh: 'provider {{route}} 已删除，但密钥 {{ref}} 清理失败，请手动处理', en: 'Provider {{route}} deleted, but removing key {{ref}} failed — clean it up manually' },

  // ── commands.ts — slash-command descriptions ─────────────────────────
  // zh-only on purpose: the English text stays in `LOCAL_COMMANDS` (and in
  // the DSH registry for external commands) as the single source of truth,
  // so `localizedDescription` falls back to it whenever the active language
  // has no entry here. `cmd-desc-<name>` keys are resolved at render time,
  // so `/lang` switches apply on the next repaint.
  // Conversation
  'cmd-desc-new': { zh: '新开会话' },
  'cmd-desc-clear': { zh: '清空当前会话' },
  'cmd-desc-compact': { zh: '压缩会话历史' },
  // 能力缺失时的替代描述（`annotateCommandCapabilities` 按需改指到这里）：
  // Help 与 `/` 补全都说清「为什么不可用」，而不是按下去才报错。en 必须写全，
  // 因为 cmd-desc-* 在 en 下会回退到 LOCAL_COMMANDS 的原文（不带标注）。
  'cmd-desc-compact-unavailable': {
    zh: '压缩会话历史（当前 agent 预设未挂载压缩服务，不可用）',
    en: 'Summarize earlier turns to free context space (unavailable: this agent preset mounts no compaction service)',
  },
  'cmd-desc-plan-unavailable': {
    zh: '切换计划模式（当前 agent 未注册 /plan 命令，不可用）',
    en: 'Toggle plan mode (unavailable: this agent has no /plan command registered)',
  },
  'cmd-desc-resume': { zh: '恢复历史会话' },
  'cmd-desc-agentview': { zh: '打开会话总览' },
  'cmd-desc-bg': { zh: '打开会话总览（DSH 先转后台）' },
  'cmd-desc-background': { zh: '打开会话总览（DSH 先转后台）' },
  'cmd-desc-rename': { zh: '重命名当前会话' },
  'cmd-desc-recap': { zh: '生成最近会话活动摘要（可应用建议标题）' },
  'cmd-desc-quit': { zh: '退出 dsh-tui' },
  'cmd-desc-q': { zh: '退出 dsh-tui' },
  'cmd-desc-rewind': { zh: '回退会话到历史消息' },
  'cmd-desc-tree': { zh: '浏览会话分叉树（回退/分叉/切分支）' },
  'cmd-desc-fork': { zh: '把当前会话分叉为可恢复副本' },
  'cmd-desc-export': { zh: '导出会话为 Markdown 文件' },
  'cmd-desc-copy': { zh: '复制助手回复到剪贴板（/copy N 取倒数第 N 条，默认 1）' },
  // Session / environment
  'cmd-desc-context': { zh: '查看已加载的上下文明细' },
  'cmd-desc-status': { zh: '查看会话状态' },
  'cmd-desc-cost': { zh: '查看会话 token 用量' },
  'cmd-desc-balance': { zh: '查看 DeepSeek 账户余额' },
  'cmd-desc-config': { zh: '查看 dsh-tui 配置来源' },
  'cmd-desc-reload': { zh: '重读偏好文件并立即生效' },
  'cmd-desc-settings': { zh: '查看和编辑插件设置' },
  'cmd-desc-doctor': { zh: '运行环境检查' },
  'cmd-desc-migrate': { zh: '从其他编程代理导入对话（claude-code/codex/omp/zcode/grok-build）' },
  'cmd-desc-init': { zh: '在工作目录创建 AGENTS.md' },
  'cmd-desc-agents': { zh: '查看本会话的子代理' },
  'cmd-desc-team': { zh: '团队模式：查看状态；开关方式见 /team' },
  'cmd-desc-jobs': { zh: '查看本会话的后台任务' },
  'cmd-desc-panel': { zh: '侧栏面板：开关 / 聚焦 / 缩放 / 切换', en: 'Side panel: toggle / focus / zoom / switch' },
  'cmd-desc-kernel': { zh: '选择或直切内核（/kernel [id]，切换后重启进入）', en: 'Choose or switch the kernel (/kernel [id], restarts into it)' },
  'cmd-desc-dsh': { zh: '切换到 DSH 内核（重启进入新会话）' },
  'cmd-desc-codex': { zh: '切换到 Codex 内核（重启进入新会话）' },
  'cmd-desc-claude': { zh: '切换到 Claude 内核（重启进入新会话）' },
  'cmd-desc-acp': { zh: '选择或切换 ACP 内核（/acp [agy|opencode|gemini|qwen|pi|id]）', en: 'Open ACP kernels or switch directly (/acp [agy|opencode|gemini|qwen|pi|id])' },
  'cmd-desc-agy': { zh: '切换到 Antigravity (ACP) 内核（重启进入新会话）', en: 'Switch to the Antigravity (ACP) kernel (restarts into a new session)' },
  'cmd-desc-pi': { zh: '切换到 Pi (ACP) 内核（重启进入新会话）', en: 'Switch to the Pi (ACP) kernel (restarts into a new session)' },
  'cmd-desc-channel': { zh: '渠道档案：切换 / 导入 / 查看映射（Claude）', en: 'Channel profiles: switch / import / view mappings (Claude)' },
  // Side panel（侧栏）
  'panel-title-todo': { zh: '待办', en: 'Todo' },
  'panel-title-jobs': { zh: '任务', en: 'Jobs' },
  'panel-title-agents': { zh: '代理', en: 'Agents' },
  'panel-title-companion': { zh: '伙伴', en: 'Companion' },
  'panel-title-trajectory': { zh: '轨迹', en: 'Trajectory' },
  'panel-title-info': { zh: '信息', en: 'Info' },
  'panel-title-workspace': { zh: '工作区', en: 'Workspace' },
  'panel-title-plugins': { zh: '插件', en: 'Plugins' },
  // 面板一句话描述：/settings 的 sidePanel.panels 勾选行用（panel-desc-<id>）。
  'panel-desc-todo': { zh: '目标与待办清单，Enter 勾选完成', en: 'Goal and todo checklist; Enter ticks items done' },
  'panel-desc-info': { zh: '模型、上下文与消耗的信息栏', en: 'Model, context and cost readout' },
  'panel-desc-trajectory': { zh: '回合轨迹：耗时、工具与重试', en: 'Per-turn trace: timing, tools, retries' },
  'panel-desc-jobs': { zh: '后台任务名册与实时输出', en: 'Background jobs roster and live output' },
  'panel-desc-agents': { zh: '子代理列表与详情', en: 'Subagent list and detail' },
  'panel-desc-workspace': { zh: '工作区目录与最近会话', en: 'Workspace directories and recent sessions' },
  'panel-desc-btw': { zh: '侧问线程：不打断主线的旁路问答', en: 'btw threads: side questions without derailing' },
  'panel-desc-companion': { zh: '桌面宠物：状态、互动与通知气泡', en: 'Desktop pet: mood, interactions, notice bubbles' },
  'panel-desc-plugins': { zh: '已装插件列表，支持启用、禁用与卸载', en: 'Installed plugin list; enable, disable and remove' },
  // 任务时间线（DSH 可选 timeline bundle 的 `timeline` 投影；与轨迹面板的
  // 「时序」页签与 scrollGutter 的 timeline 档无关，键一律带 task-timeline 前缀）。
  'panel-title-task-timeline': { zh: '任务时间线', en: 'Task timeline' },
  'panel-desc-task-timeline': { zh: '任务树、加权进度与定时报告（开启 timeline 插件后出现）', en: 'Task trees, weighted progress and timed reports (with the timeline plugin on)' },
  'task-timeline-status-pending': { zh: '待开始', en: 'Pending' },
  'task-timeline-status-active': { zh: '进行中', en: 'Active' },
  'task-timeline-status-paused': { zh: '已暂停', en: 'Paused' },
  'task-timeline-status-blocked': { zh: '已阻塞', en: 'Blocked' },
  'task-timeline-status-done': { zh: '已完成', en: 'Done' },
  'task-timeline-status-retired': { zh: '已移出计划', en: 'Removed from plan' },
  'task-timeline-view-tasks': { zh: '任务树', en: 'Tasks' },
  'task-timeline-view-reports': { zh: '报告', en: 'Reports' },
  'task-timeline-whole-plan': { zh: '整个计划', en: 'Whole plan' },
  'task-timeline-empty': { zh: '本会话没有任务时间线', en: 'No task timeline in this session' },
  'task-timeline-no-trees': { zh: '智能体还没有创建任务树', en: 'The agent has not created a task tree' },
  'task-timeline-no-reports': { zh: '还没有报告', en: 'No reports yet' },
  'task-timeline-leaves-done': { zh: '{{done}}/{{total}} 项完成', en: '{{done}}/{{total}} done' },
  'task-timeline-level': { zh: '第 {{n}} 层', en: 'Level {{n}}' },
  'task-timeline-report-no-activity': { zh: '无活动', en: 'no activity' },
  'task-timeline-report-progress': { zh: '进展', en: 'Progress' },
  'task-timeline-report-uncertainties': { zh: '待定事项', en: 'Open questions' },
  'task-timeline-report-user-actions': { zh: '你可以做的事', en: 'Things you can do' },
  'task-timeline-report-failed': { zh: '报告生成失败（会话运行时自动重试）', en: 'Report failed (retried while the session runs)' },
  'task-timeline-detail-steps': { zh: '步骤 {{done}}/{{total}}', en: 'steps {{done}}/{{total}}' },
  'task-timeline-detail-weight': { zh: '权重 {{n}}', en: 'weight {{n}}' },
  'task-timeline-detail-remaining': { zh: '剩余约 {{n}} 分钟', en: '~{{n}} min left' },
  'task-timeline-detail-parallel': { zh: '并行', en: 'parallel' },
  'task-timeline-detail-note': { zh: '最近进展', en: 'Latest' },
  'task-timeline-detail-priority': { zh: '优先级 {{priority}}', en: 'priority {{priority}}' },
  'task-timeline-detail-inherited': { zh: '优先级 {{priority}}（继承）', en: 'priority {{priority}} (inherited)' },
  'task-timeline-priority-none': { zh: '无', en: 'none' },
  'task-timeline-control-pause': { zh: '已请求暂停', en: 'Pause requested' },
  'task-timeline-control-resume': { zh: '已请求继续', en: 'Continue requested' },
  'task-timeline-control-waiting': { zh: '等待确认', en: 'awaiting confirmation' },
  'task-timeline-control-applied': { zh: '计划已更新', en: 'plan updated' },
  'task-timeline-control-completed': { zh: '已完成', en: 'completed' },
  'task-timeline-control-unavailable': { zh: '任务已不在计划中', en: 'no longer in the plan' },
  'task-timeline-control-answered': { zh: '已回复，状态未变', en: 'replied, state unchanged' },
  'task-timeline-control-superseded': { zh: '已被新请求替代', en: 'replaced by a newer request' },
  'task-timeline-control-undelivered': { zh: '未确认送达', en: 'delivery unconfirmed' },
  'task-timeline-note-you': { zh: '你', en: 'You' },
  'task-timeline-note-agent': { zh: '智能体', en: 'Agent' },
  'task-timeline-note-awaiting': { zh: '待回复', en: 'awaiting reply' },
  'task-timeline-note-label': { zh: '留言 → {{target}}', en: 'Note → {{target}}' },
  'task-timeline-note-placeholder': { zh: '描述问题、提问或请求补充工作…', en: 'Describe an issue, ask, or request more work…' },
  'task-timeline-priority-prompt': { zh: '优先级：0 紧急 · 1 高 · 2 中 · 3 低 · x 清除 · Esc 取消', en: 'Priority: 0 urgent · 1 high · 2 medium · 3 low · x clear · Esc cancel' },
  'task-timeline-remove-confirm': { zh: '再按 d 删除「{{title}}」及其讨论 · Esc 取消', en: 'Press d again to remove "{{title}}" and its discussions · Esc cancel' },
  'task-timeline-sending': { zh: '发送中…', en: 'Sending…' },
  'task-timeline-previous-session': { zh: '上一个会话：{{text}}', en: 'Previous session: {{text}}' },
  'task-timeline-hint-tasks': { zh: '↑↓ 选择 · Enter 详情 · Tab 报告 · t 换树 · p 优先级 · 空格 暂停/继续 · a 留言 · d 删树', en: '↑↓ select · Enter details · Tab reports · t tree · p priority · Space pause/resume · a note · d remove' },
  'task-timeline-hint-reports': { zh: '↑↓ 选择 · Tab 任务树 · t 换树 · a 留言', en: '↑↓ select · Tab tasks · t tree · a note' },
  'task-timeline-hint-note': { zh: 'Enter 发送 · Esc 取消', en: 'Enter send · Esc cancel' },
  'task-timeline-hint-choice': { zh: 'Esc 取消', en: 'Esc cancel' },
  'task-timeline-pick-task': { zh: '先选中一个任务', en: 'Select a task first' },
  'task-timeline-already-done': { zh: '这部分工作已完成，无需暂停或继续', en: 'This work is already done' },
  'task-timeline-edit-unavailable': { zh: '本会话没有时间线服务（/plugin enable @deepseek-ai/dsh-timeline）', en: 'No timeline service in this session (/plugin enable @deepseek-ai/dsh-timeline)' },
  'task-timeline-edit-failed': { zh: '时间线操作失败：{{err}}', en: 'Timeline edit failed: {{err}}' },
  'task-timeline-priority-set': { zh: '「{{title}}」优先级：{{priority}}', en: '"{{title}}" priority: {{priority}}' },
  'task-timeline-pause-sent': { zh: '已请求暂停「{{title}}」', en: 'Asked the agent to pause "{{title}}"' },
  'task-timeline-resume-sent': { zh: '已请求继续「{{title}}」', en: 'Asked the agent to continue "{{title}}"' },
  'task-timeline-control-unconfirmed': { zh: '请求已保存但未发出（已有请求在等待，或送达未确认）；先看对话再重试', en: 'Request saved but not sent (one is still pending, or delivery is unconfirmed); check the conversation first' },
  'task-timeline-note-sent': { zh: '留言已保存并发到对话', en: 'Note saved and posted to the conversation' },
  'task-timeline-note-unconfirmed': { zh: '留言已保存，但未确认发到对话；请先查看对话', en: 'Note saved; posting it was not confirmed, check the conversation' },
  'task-timeline-note-too-long': { zh: '留言有 {{n}} 字，最多 {{max}} 字；请缩短后再发', en: 'The note has {{n}} characters; the limit is {{max}}. Shorten it and send again' },
  'task-timeline-removed': { zh: '已删除任务树「{{title}}」', en: 'Removed task tree "{{title}}"' },
  'task-timeline-receipt-more': { zh: '另有 {{n}} 项变更', en: '+{{n}} more changes' },
  // 发给智能体的请求/留言正文（与官方 Web 客户端同构：上下文块 + 回复引用）。
  'task-timeline-msg-title': { zh: '时间线', en: 'Timeline' },
  'task-timeline-msg-controls': { zh: '工作控制', en: 'Work controls' },
  'task-timeline-msg-discussion': { zh: '讨论', en: 'Discussion' },
  'task-timeline-msg-task': { zh: '任务', en: 'Task' },
  'task-timeline-msg-plan': { zh: '计划', en: 'Plan' },
  'task-timeline-msg-latest': { zh: '最近进展', en: 'Latest update' },
  'task-timeline-msg-details': { zh: '详情', en: 'Details' },
  'task-timeline-msg-report': { zh: '报告', en: 'Report' },
  'task-timeline-msg-progress': { zh: '进展', en: 'Progress' },
  'task-timeline-msg-uncertainties': { zh: '待定事项', en: 'Open questions' },
  'task-timeline-msg-user-actions': { zh: '你可以做的事', en: 'Things you can do' },
  'task-timeline-msg-ref': { zh: '回复引用', en: 'Reply reference' },
  'task-timeline-msg-user': { zh: '用户留言', en: 'User message' },
  'task-timeline-msg-annotation-request': {
    zh: '请在安全节点处理用户留言，使用回复引用通过 timeline_reply 保存结果，然后继续当前工作。',
    en: 'At a safe checkpoint, address the user’s message. Save the outcome with timeline_reply using the reply reference, then continue ongoing work.',
  },
  'task-timeline-msg-control-reply': {
    zh: '记录任务状态的变化，再使用回复引用通过 timeline_reply 说明结果或阻碍。',
    en: 'Record any task state changes. Use the reply reference with timeline_reply to report the outcome or blocker.',
  },
  'task-timeline-msg-pause': {
    zh: '请在安全节点暂停此范围内进行中或待开始的任务，并记录原因。保留已保存的进度和现有阻塞状态。如果还有用户要求的其他工作，请继续处理，否则结束本轮。',
    en: 'At a safe checkpoint, pause active and pending tasks in this scope and record why. Keep saved progress and existing blockers. Continue other requested work if any, or finish the turn.',
  },
  'task-timeline-msg-resume': {
    zh: '继续所选范围内的任务，保留进度。先检查阻塞依赖，再将可执行叶任务设为进行中。',
    en: 'Continue the selected work, preserving progress. Check blocked dependencies and activate an eligible leaf before working.',
  },
  'panel-trajectory-empty': { zh: '本次会话还没有轨迹：发出第一条消息后，这里会画出唤醒带与账本。', en: 'No trajectory yet — the wake band and ledger appear once this session has turns.' },
  'panel-trajectory-hint': { zh: '↑/↓ 选中 · Enter 展开 · Tab 热点 · ⤢ 全屏', en: '↑/↓ select · Enter expand · Tab hotspots · ⤢ fullscreen' },
  // ── 插件面板 ──
  'plugins-panel-group-extra': { zh: '已安装', en: 'Installed' },
  'plugins-panel-group-experimental': { zh: '实验功能', en: 'Experimental' },
  'plugins-panel-group-base': { zh: '基础组件', en: 'Base' },
  'plugins-panel-loading': { zh: '加载插件列表…', en: 'Loading plugins…' },
  'plugins-panel-error': { zh: '加载失败：{{reason}}', en: 'Failed to load: {{reason}}' },
  'plugins-panel-empty': { zh: '没有已注册的插件。/plugin install 安装。', en: 'No registered plugins. Use /plugin install.' },
  'plugins-panel-unavailable-title': { zh: '插件服务未挂载', en: 'Plugin service absent' },
  // 逐行存放：侧栏最小宽度下没有 textAlign，正文必须按短句居中而不是整段自动换行。
  'plugins-panel-unavailable-body-1': { zh: '当前启动没有 profile', en: 'No plugin service here.' },
  'plugins-panel-unavailable-body-2': { zh: '插件服务，bundle 列表', en: 'Bundle list and actions' },
  'plugins-panel-unavailable-body-3': { zh: '与启用/禁用/卸载不可用', en: 'are unavailable.' },
  'plugins-panel-unavailable-action': { zh: '查看完整诊断', en: 'Full diagnostics' },
  'plugins-panel-hint-unavailable': { zh: 'd:诊断', en: 'd:diagnostics' },
  'plugins-panel-hint-empty': { zh: 'i:安装', en: 'i:install' },
  'plugins-panel-hint-group': { zh: 'Enter/点击:展开/折叠', en: 'Enter/Click:expand/collapse' },
  'plugins-panel-hint-bundle': { zh: 'm/右键:操作', en: 'm/right-click:menu' },
  'plugins-panel-hint-menu': { zh: '↑/↓ 选择 · Enter 执行 · Esc 关闭', en: '↑/↓ select · Enter run · Esc close' },
  'plugins-panel-menu-enable': { zh: '启用', en: 'Enable' },
  'plugins-panel-menu-disable': { zh: '禁用', en: 'Disable' },
  'plugins-panel-menu-remove': { zh: '卸载', en: 'Remove' },
  'plugins-panel-install-prompt-busy': { zh: '请先发送或清空当前输入，再使用 /plugin install 安装。', en: 'Send or clear your current draft, then run /plugin install.' },
  'plugins-panel-detail-rows': { zh: '{{rows}} 行 · {{overrides}} 覆盖', en: '{{rows}} rows · {{overrides}} overrides' },
  'plugins-panel-detail-error': { zh: '错误：{{code}}', en: 'Error: {{code}}' },
  'plugins-panel-detail-readonly': { zh: '只读：{{reason}}', en: 'Read-only: {{reason}}' },
  'plugins-panel-detail-kept': { zh: '不可卸载', en: 'Not removable' },
  // 内核不提供轨迹数据时的说明，与上面的「还没有轨迹」是两种状态：这里不承诺
  // 下一回合会有数据。
  'trajectory-unsupported': { zh: '当前内核不提供轨迹数据，本会话没有可显示的时间线。', en: 'This kernel provides no trajectory data; there is no session timeline to show.' },
  'trajectory-unsupported-fullscreen': { zh: '当前内核没有轨迹数据，⤢ 全屏不可用。', en: 'This kernel has no trajectory data, so ⤢ fullscreen is unavailable.' },
  'trajectory-unsupported-exit': { zh: 'q / Esc 返回对话', en: 'q / Esc to return' },
  // 事件本身没有时间戳时，行时间取收到事件的时刻，检查器要注明。
  'trajectory-time-observed': { zh: '时间为收到事件的时刻', en: 'time is when the event was received' },
  // 审批/问卷等待段的已等待时长；事件原文已被压缩时的说明。
  'trajectory-wait-elapsed': { zh: '已等待 {{duration}}', en: 'waiting {{duration}}' },
  'trajectory-inspect-unavailable': { zh: '事件原文已读不到（可能已被压缩）', en: 'source event no longer readable (likely compacted)' },
  // 按代理过滤轨迹：范围标签（当前代理 / 父回合 / 全部后代）与按键提示。
  'trajectory-view-agent': { zh: '代理 {{label}}', en: 'agent {{label}}' },
  'trajectory-view-parent': { zh: '父回合 {{turn}}', en: 'parent turn {{turn}}' },
  'trajectory-view-descendants': { zh: '后代 {{label}}', en: 'descendants {{label}}' },
  'trajectory-drill-hint': { zh: 'a 只看该代理', en: 'a focus this agent' },
  'trajectory-scope-hint-panel': { zh: 'a 切换范围', en: 'a cycle scope' },
  'trajectory-scope-hint': { zh: 'a 切换范围 · Esc 返回会话', en: 'a cycle scope · Esc back to session' },
  // 全屏轨迹标注数据来源：DSH 会话日志，或其他内核的会话事件。
  'trajectory-backend-label': { zh: '轨迹源：{{name}}', en: 'trajectory source: {{name}}' },
  'trajectory-backend-dsh': { zh: 'DSH 会话日志', en: 'DSH session log' },
  'trajectory-backend-agent-events': { zh: '会话事件', en: 'session events' },
  'info-section-session': { zh: '会话', en: 'Session' },
  'info-section-model': { zh: '模型', en: 'Model' },
  'info-section-context': { zh: '上下文', en: 'Context' },
  'info-section-runtime': { zh: '运行时', en: 'Runtime' },
  'info-row-title': { zh: '标题', en: 'Title' },
  'info-row-session-id': { zh: '会话 ID', en: 'Session ID' },
  'info-row-agent-id': { zh: '代理 ID', en: 'Agent ID' },
  'info-row-cwd': { zh: '工作目录', en: 'Working dir' },
  'info-row-branch': { zh: '分支', en: 'Branch' },
  'info-row-model': { zh: '模型', en: 'Model' },
  'info-row-effort': { zh: '思考深度', en: 'Effort' },
  'info-row-mode': { zh: '工作模式', en: 'Mode' },
  'info-row-approval': { zh: '权限', en: 'Permissions' },
  'info-row-context': { zh: '上下文占用', en: 'Context' },
  'info-row-window': { zh: '上下文窗口', en: 'Window' },
  'info-row-tokens': { zh: 'Token 用量', en: 'Tokens' },
  'info-row-cache': { zh: '缓存命中', en: 'Cache hit' },
  'info-row-cost': { zh: '消耗额度', en: 'Spend' },
  'info-row-tps': { zh: '生成速度', en: 'Throughput' },
  'info-row-status': { zh: '状态', en: 'Status' },
  'info-row-activity': { zh: '动作', en: 'Activity' },
  'info-row-jobs': { zh: '后台任务', en: 'Background jobs' },
  'info-row-subagents': { zh: '子代理', en: 'Subagents' },
  'info-row-exec-host': { zh: '执行主机', en: 'Exec host' },
  'info-value-none': { zh: '—', en: '—' },
  'panel-workspace-current': { zh: '当前工作区', en: 'Current workspace' },
  'panel-workspace-list': { zh: '已登记工作区 ×{{n}}', en: 'Registered workspaces ×{{n}}' },
  'panel-workspace-empty': { zh: '还没有登记的工作区（用 /workspace open <目录> 添加）', en: 'No registered workspaces yet (/workspace open <dir> to add one)' },
  'panel-workspace-missing': { zh: '目录不存在', en: 'directory missing' },
  'panel-workspace-sessions': { zh: '{{n}} 个会话', en: '{{n}} sessions' },
  'panel-workspace-loading': { zh: '正在读取工作区…', en: 'Loading workspaces…' },
  'panel-workspace-failed': { zh: '读取工作区失败 · {{err}}', en: 'Failed to load workspaces · {{err}}' },
  'panel-workspace-hint': { zh: '↑/↓ 选择 · Enter 打开工作区主页 · r 刷新', en: '↑/↓ select · Enter opens the workspace home · r refresh' },
  'companion-mood-sleeping': { zh: '睡觉中', en: 'Sleeping' },
  'companion-mood-idle': { zh: '发呆', en: 'Idle' },
  'companion-mood-waiting': { zh: '等待回复', en: 'Waiting' },
  'companion-mood-thinking': { zh: '思考中', en: 'Thinking' },
  'companion-mood-working': { zh: '工作中', en: 'Working' },
  'companion-mood-responding': { zh: '回复中', en: 'Responding' },
  'companion-mood-attention': { zh: '需要你', en: 'Needs you' },
  'companion-mood-celebrate': { zh: '完成啦', en: 'Done!' },
  'companion-mood-error': { zh: '出错了', en: 'Error' },
  'companion-stats-working': { zh: '{{duration}} · {{count}} 个工具', en: '{{duration}} · {{count}} tools' },
  'companion-hint': { zh: '点它戳一戳 · 连点挠痒痒 · 拖拽拎起来', en: 'click to poke · rapid clicks tickle · drag to carry' },
  'companion-cramped': { zh: '好挤呀！{{name}}暂时躲起来了~', en: 'So cramped! {{name}} is hiding for now~' },
  // Built-in companion labels; preserve art-pack Chinese names, translate English.
  'companion-sent-mood': { zh: '宠物心情：{{value}}', en: 'Mood: {{value}}' },
  'companion-sent-activity': { zh: '当前活动：{{value}}', en: 'Activity: {{value}}' },
  'companion-sent-stats': { zh: '统计：{{value}}', en: 'Stats: {{value}}' },
  'companion-skin-deepy': { zh: 'Deepy', en: 'Deepy' },
  'companion-skin-whaleGirl': { zh: '鲸娘', en: 'Whale girl' },
  'companion-skin-whale': { zh: 'Whale', en: 'Whale' },
  'companion-anim-deepy-idle': { zh: '待机', en: 'Idle' },
  'companion-anim-deepy-idle-look': { zh: '东张西望', en: 'Looking around' },
  'companion-anim-deepy-idle-spout': { zh: '开心喷水', en: 'Happy spout' },
  'companion-anim-deepy-thinking': { zh: '思考中', en: 'Thinking' },
  'companion-anim-deepy-typing': { zh: '敲代码', en: 'Typing code' },
  'companion-anim-deepy-music': { zh: '戴耳机听歌', en: 'Headphones on' },
  'companion-anim-deepy-conducting': { zh: '带领小鲸鱼分身', en: 'Leading the whale pups' },
  'companion-anim-deepy-building': { zh: '安全帽顶砖', en: 'Hard-hat brick work' },
  'companion-anim-deepy-error': { zh: '出错啦', en: 'Something broke' },
  'companion-anim-deepy-happy': { zh: '任务完成', en: 'Task done' },
  'companion-anim-deepy-notification': { zh: '需要你确认', en: 'Needs you' },
  'companion-anim-deepy-compacting': { zh: '上下文清理', en: 'Cleaning up context' },
  'companion-anim-deepy-carrying': { zh: '顶箱子', en: 'Carrying a box' },
  'companion-anim-deepy-sleeping': { zh: '呼呼大睡', en: 'Fast asleep' },
  'companion-anim-deepy-waking': { zh: '被吵醒', en: 'Waking up' },
  'companion-anim-deepy-poke-left': { zh: '戳左边', en: 'Poked on the left' },
  'companion-anim-deepy-poke-right': { zh: '戳右边', en: 'Poked on the right' },
  'companion-anim-deepy-tickle': { zh: '被挠痒痒', en: 'Being tickled' },
  'companion-anim-deepy-drag': { zh: '被拎起来', en: 'Being picked up' },
  'companion-anim-deepy-swim': { zh: '游来游去', en: 'Swimming around' },
  'companion-anim-whaleGirl-idle': { zh: '待机眨眼', en: 'Idle blink' },
  'companion-anim-whaleGirl-idle-look': { zh: '东张西望', en: 'Looking around' },
  'companion-anim-whaleGirl-idle-spout': { zh: '开心喷水', en: 'Happy spout' },
  'companion-anim-whaleGirl-thinking': { zh: '思考中', en: 'Thinking' },
  'companion-anim-whaleGirl-typing': { zh: '敲代码', en: 'Typing code' },
  'companion-anim-whaleGirl-music': { zh: '戴耳机听歌', en: 'Headphones on' },
  'companion-anim-whaleGirl-conducting': { zh: '小鲸鱼分身', en: 'Wave of whale pups' },
  'companion-anim-whaleGirl-building': { zh: '施工中', en: 'Under construction' },
  'companion-anim-whaleGirl-error': { zh: '出错啦', en: 'Something broke' },
  'companion-anim-whaleGirl-happy': { zh: '任务完成', en: 'Task done' },
  'companion-anim-whaleGirl-notification': { zh: '需要你确认', en: 'Needs you' },
  'companion-anim-whaleGirl-compacting': { zh: '上下文清理', en: 'Cleaning up context' },
  'companion-anim-whaleGirl-carrying': { zh: '抱书搬运', en: 'Carrying books' },
  'companion-anim-whaleGirl-sleeping': { zh: '呼呼大睡', en: 'Fast asleep' },
  'companion-anim-whaleGirl-waking': { zh: '被吵醒', en: 'Waking up' },
  'companion-anim-whaleGirl-poke-left': { zh: '戳左边', en: 'Poked on the left' },
  'companion-anim-whaleGirl-poke-right': { zh: '戳右边', en: 'Poked on the right' },
  'companion-anim-whaleGirl-tickle': { zh: '被挠痒痒', en: 'Being tickled' },
  'companion-anim-whaleGirl-drag': { zh: '被拎起来', en: 'Being picked up' },
  'companion-anim-whaleGirl-swim': { zh: '游来游去', en: 'Swimming around' },
  'companion-anim-whaleGirl-smile-hearts': { zh: '看着微笑冒爱心', en: 'Smiling with hearts' },
  'companion-anim-whaleGirl-thumbs-up': { zh: '看着举大拇指', en: 'Thumbs up' },
  'companion-now-playing': { zh: '当前动作：{{anim}}', en: 'Now: {{anim}}' },
  'companion-stat-subagents': { zh: '子代理 ×{{n}}', en: 'subagents ×{{n}}' },
  'companion-stat-sessions': { zh: '会话 ×{{n}}', en: 'sessions ×{{n}}' },
  'picker-title-panel': { zh: '打开面板', en: 'Open panel' },
  'panel-sent-to-chat': { zh: '已附加到输入框：{{title}}（Esc 可撤）', en: 'Attached to the composer: {{title}} (Esc to remove)' },
  // 面板把内容送进主输入框之后再撤回时的提示（btw 的 s 二次按下走这条）。
  'panel-context-detached': { zh: '已从输入框撤回，不再附加到主聊天', en: 'Removed from the composer' },
  'companion-send-title': { zh: '伙伴状态', en: 'Companion status' },
  // 底栏是拼出来的：导航（每个面板都有）→ 面板自己的能力键 → 列自身的缩放/调宽。
  // 拼序就是重要性：窄面板从尾部截断（truncate-end），面板键因此不会被列控制挤掉。
  'panel-hint-focused': { zh: 'Esc 聊天 · ←/→ 切换', en: 'Esc chat · ←/→ panels' },
  // 声明 capabilities.sendToChat 的面板自己绑 s（btw/jobs 都是）。
  'panel-hint-send-to-chat': { zh: 's 送聊天', en: 's to chat' },
  'panel-hint-zoom-width': { zh: 'z 缩放 · +/- 调宽', en: 'z zoom · +/- width' },
  'panel-hint-unfocused': { zh: 'Ctrl+B 聚焦侧栏', en: 'Ctrl+B focus panel' },
  'panel-empty-none': { zh: '没有已启用的面板（/panel manage 管理）', en: 'No enabled panels (/panel manage)' },
  'panel-too-narrow': { zh: '宽度不足（需 ≥ {{min}} 列）', en: 'Too narrow (needs ≥ {{min}} cols)' },
  'panel-error-title': { zh: '面板渲染出错', en: 'Panel render error' },
  'panel-error-hint': { zh: '该面板已被隔离，聊天不受影响', en: 'This panel is isolated; chat is unaffected' },
  'panel-plugin-disabled': { zh: '面板已禁用（连续崩溃）', en: 'Panel disabled (repeated crashes)' },
  'panel-plugin-disabled-hint': { zh: '本会话内不再挂载该插件面板；重启后恢复', en: 'This plugin panel stays unmounted for the session; restart resets it' },
  'panel-plugin-disabled-toast': { zh: '插件面板因连续崩溃已被禁用', en: 'A plugin panel was disabled after repeated crashes' },
  'panel-send-to-chat-denied': { zh: 'Send to Chat 需要 panels.chat.attach 授权（后续版本）', en: 'Send to Chat requires the panels.chat.attach grant (coming in a later version)' },
  'sugg-panel-toggle-desc': { zh: '开关侧栏', en: 'Toggle the sidebar' },
  'sugg-panel-focus-desc': { zh: '聚焦侧栏面板', en: 'Focus the side panel' },
  'sugg-panel-zoom-desc': { zh: '缩放当前面板', en: 'Zoom the active panel' },
  'sugg-panel-id-desc': { zh: '打开该面板', en: 'Open this panel' },
  // /plugin 的子命令提示（补全树；动态实参见 plugin-completions.ts）
  'sugg-plugin-list-desc': { zh: '列出额外插件与实验性功能', en: 'List added plugins and experimental features' },
  'sugg-plugin-diagnostics-desc': { zh: '输出完整插件诊断报告', en: 'Print the full plugin diagnostics report' },
  'sugg-plugin-info-desc': { zh: '查单个条目或待装 spec', en: 'Describe an installed plugin or an install spec' },
  'sugg-plugin-registries-desc': { zh: '查看安装源', en: 'Show where installations ask' },
  'sugg-plugin-check-desc': { zh: '校验清单，不安装', en: 'Validate a manifest without installing it' },
  'sugg-plugin-install-desc': { zh: '把这个插件装进当前 profile', en: 'Install a plugin bundle into this profile' },
  'sugg-plugin-remove-desc': { zh: '把这个插件从 profile 卸载', en: 'Uninstall a plugin bundle from this profile' },
  'sugg-plugin-enable-desc': { zh: '重新启用一个 bundle 或行', en: 'Switch a plugin bundle or row back on' },
  'sugg-plugin-disable-desc': { zh: '关闭一个 bundle 或行', en: 'Switch a plugin bundle or row off' },
  // /plugin install | info 的参数位（示例 spec 的形状，不是可插入的候选）
  'sugg-plugin-spec-path-desc': { zh: '示例：本地目录或仓库路径', en: 'Example: a local directory' },
  'sugg-plugin-spec-git-desc': { zh: '示例：git 仓库 URL', en: 'Example: a git URL' },
  'sugg-plugin-spec-package-desc': { zh: '示例：registry 包名（@版本 可钉死）', en: 'Example: a registry package, @version pins it' },
  'panel-unavailable-hint': { zh: '侧栏需要全屏且内容区 ≥93 列；该面板没有整屏形态', en: 'Sidebar needs fullscreen and ≥93 content columns; this panel has no fullscreen form' },
  // Model / display
  'cmd-desc-activity': { zh: '切换工作状态指示器预设' },
  'cmd-desc-preset': { zh: '切换 Agent 预设' },
  'cmd-desc-theme': { zh: '切换配色主题（auto 跟随系统，或内置/静态 JSON/插件主题）' },
  'cmd-desc-color': { zh: '设置当前会话强调色（输入框边框与会话标签）' },
  'cmd-desc-lang': { zh: '切换界面语言（en / zh）' },
  'cmd-desc-model': { zh: '查看当前模型' },
  'cmd-desc-thinking': { zh: '显示或隐藏思考过程' },
  'cmd-desc-tokens': { zh: '查看会话 token 用量' },
  // Account / policy
  'cmd-desc-provider': { zh: '添加、编辑或删除模型提供方（内置目录或自定义 API 端点）' },
  'cmd-desc-login': { zh: '查看 API 凭证状态' },
  'cmd-desc-logout': { zh: '清除 API 凭证' },
  'cmd-desc-add-dir': { zh: '查看文件系统策略范围' },
  'cmd-desc-hooks': { zh: '查看 hooks 状态' },
  'cmd-desc-mcp': { zh: '查看 MCP 状态' },
  'cmd-desc-skills': { zh: '列出所有可用技能' },
  'cmd-desc-plugin': { zh: '打开插件面板管理插件；`list`/`info` 查看条目，`diagnostics` 输出完整诊断' },
  'cmd-desc-update': { zh: '一次性对齐 dsh-tui、dsh 引擎与全局启动器并重启' },
  // Misc
  'cmd-desc-vim': { zh: '切换 vim 模式' },
  'cmd-desc-terminal-setup': { zh: '查看终端配置建议' },
  'cmd-desc-connect': { zh: '连接远程机器' },
  'cmd-desc-workspace': { zh: '切换、重命名、打开工作区或管理其目录' },
  'cmd-desc-workspace-resume': { zh: '切换到另一个工作区', en: 'Switch to another workspace' },
  'cmd-desc-workspace-dirs': { zh: '查看当前工作区的目录与可用状态', en: 'Show this workspace\'s folders and availability' },
  'cmd-desc-workspace-add-dir': { zh: '向当前工作区追加目录（下一轮生效）', en: 'Add a folder to this workspace (applies next turn)' },
  'cmd-desc-workspace-remove-dir': { zh: '移除当前工作区的附加目录（下一轮生效）', en: 'Remove an additional folder (applies next turn)' },
  'cmd-desc-workspace-rename': { zh: '重命名当前工作区', en: 'Rename the current workspace' },
  'cmd-desc-workspace-open': { zh: '打开路径或工作区 URI', en: 'Open a path or workspace URI' },
  // Help / exit
  'cmd-desc-help': { zh: '查看快捷键与命令' },
  'cmd-desc-restart': { zh: '重启 dsh-tui 并恢复当前会话' },
  'cmd-desc-exit': { zh: '退出 dsh-tui' },
  // Registry-injected (external) commands — zh only; en falls back to the
  // registry's own description, and unlisted externals always fall back.
  'cmd-desc-plan': { zh: '切换计划模式（/plan off 退出）' },
  'cmd-desc-goal': { zh: '设置或查看会话目标' },
  'cmd-desc-feedback': { zh: '提交使用反馈' },

  // ── /lang command ───────────────────────────────────────────────────
  'lang-current': { zh: '当前语言  {{lang}}', en: 'Current language  {{lang}}' },
  'lang-switch-hint': { zh: '切换      /lang en | /lang zh', en: 'Switch      /lang en | /lang zh' },
  'lang-persist-hint': { zh: '持久化    ~/.dsh-tui/lang.json（重启后仍生效；DSH_TUI_LANG 优先）', en: 'Persisted    ~/.dsh-tui/lang.json (survives restart; DSH_TUI_LANG wins)' },
  'lang-switched': { zh: '语言已切换：{{lang}}（已保存）', en: 'Language switched: {{lang}} (saved)' },
  'lang-unknown': { zh: '未知语言「{{lang}}」· /lang 查看全部（en / zh）', en: 'Unknown language "{{lang}}" · /lang to view all (en / zh)' },
  'lang-switch-failed': { zh: '语言「{{lang}}」切换失败（无法写入 ~/.dsh-tui/lang.json）', en: 'Language "{{lang}}" switch failed (cannot write ~/.dsh-tui/lang.json)' },
  'lang-picker-title': { zh: '界面语言', en: 'UI language' },
  'lang-zh-desc': { zh: '简体中文（默认）', en: 'Simplified Chinese (default)' },
  'lang-en-desc': { zh: 'English（英文）', en: 'English' },

  // ── screens/StatusLine.tsx ───────────────────────────────────────────
  'status-cache-label': { zh: '缓存 ', en: 'cache ' },

  // ── screens/TrajectoryScene.tsx（issue #80 演进：全屏轨迹场景）──────────
  'traj-title': { zh: '轨迹', en: 'Trajectory' },
  'traj-totals': { zh: '{{turns}} 轮 · {{steps}} 步', en: '{{turns}} turns · {{steps}} rows' },
  'traj-errors': { zh: '{{n}} 错', en: '{{n}} failed' },
  'traj-retries': { zh: '{{n}} 重试', en: '{{n}} retries' },
  'traj-matches': { zh: '{{n}}/{{total}} 匹配', en: '{{n}}/{{total}} matched' },
  'traj-tab-timeline': { zh: '时序', en: 'Timeline' },
  'traj-tab-hotspot': { zh: '热点', en: 'Hotspot' },
  'traj-hot-tools': { zh: '工具', en: 'Tools' },
  'traj-hot-model': { zh: '模型', en: 'Model' },
  'traj-hot-turns': { zh: '轮次', en: 'Turns' },
  'traj-sort-duration': { zh: '按耗时', en: 'by duration' },
  'traj-sort-count': { zh: '按次数', en: 'by count' },
  'traj-sort-tokens': { zh: '按 token', en: 'by tokens' },
  'traj-proj-sequence': { zh: '序号等宽', en: 'even' },
  'traj-proj-time': { zh: '真实墙钟', en: 'wall-clock' },
  'traj-proj-compressed': { zh: '压缩空闲', en: 'compressed' },
  'traj-hint-timeline': {
    zh: '**↑/↓** 移动 · **←/→** 视图 · **[ ]** 跳错 · **{ }** 跳轮 · **/** 查询 · **m** 投影 · **enter** 详情 · **q** 退出',
    en: '**↑/↓** move · **←/→** view · **[ ]** failures · **{ }** turns · **/** query · **m** projection · **enter** detail · **q** exit',
  },
  'traj-hint-hotspot': {
    zh: '**↑/↓** 移动 · **←/→** 视图 · **t** 排序 · **enter** 回时序定位 · **q** 退出',
    en: '**↑/↓** move · **←/→** view · **t** sort · **enter** locate in timeline · **q** exit',
  },
  'traj-hint-query': {
    zh: '**tool:** **kind:** **turn:** **err:** **run:** **>10s** **tok>1k** · 裸词全文 · **enter** 确认 · **esc** 清除',
    en: '**tool:** **kind:** **turn:** **err:** **run:** **>10s** **tok>1k** · bare word = full text · **enter** apply · **esc** clear',
  },
  'traj-hint-expanded': {
    zh: '**j/k** 翻页 · **enter/esc** 收起 · **q** 退出',
    en: '**j/k** page · **enter/esc** collapse · **q** exit',
  },
  'traj-hint-failure': { zh: '{{key}} 看完整轨迹', en: '{{key}} for the full trajectory' },

  // ── screens/Launchpad.tsx（开屏落地页：取代旧的"只有标题的空白会话"）───────
  // 落地页是"启动后第一屏"：大标题与吉祥物居中、输入框在下、再往下是
  // 信息与快捷入口。发送首句或开始多行编辑时进入聊天页；这里的文案要短。
  'launchpad-placeholder': { zh: '说点什么，或输入 / 看命令…', en: 'Say something, or type / for commands…' },
  // （launchpad-param-*-label / launchpad-param-mode-* 六键已删：2026-10 第四版
  // 参数行只画值不画字段名——用户原话"大家都知道是模型啊，不用画蛇添足"；
  // 模式值固定产品词 Plan/Execute，不再本地化。）
  'launchpad-tip': {
    zh: '输入 / 看全部命令，/setup 可随时重跑引导',
    en: 'Type / for every command; /setup re-runs the guide anytime',
  },
  // 第六版设计 2：Tips 可点击轮换（点击/焦点+Enter 切下一条，循环）。
  // 轮换顺序 = launchpad-tip → launchpad-tip-2 → launchpad-tip-3 → 回到首条；
  // 首启那一条（launchpad-first-run）优先级最高，不参与轮换。
  'launchpad-tip-2': {
    zh: 'Ctrl+V 直接粘贴，Shift+Enter 进入聊天页换行',
    en: 'Ctrl+V pastes; Shift+Enter opens chat with a newline',
  },
  'launchpad-tip-3': {
    zh: '参数行四段都能点：模型 · 思考深度 · 模式 · 权限',
    en: 'Every param chip is clickable: model · effort · mode · permission',
  },
  // Tips 前缀（第三版：● 彩色圆点 + Tips： 前缀，整行居中）。
  'launchpad-tip-prefix': { zh: 'Tips：', en: 'Tips: ' },
  // 入口行：Continue(条件) · 会话与工作区 · 设置 · 内核 · 条件位。
  // （launchpad-action-theme / -lang 三键早已删；第六版的 -sessions / -workspace
  // / -doctor / -setup / -setup-provider 五键随第七版合并/移除一并删除——
  // 历史会话与工作区合并成 -sessions-workspace，doctor 入口退役，首启由
  // 引导向导承担。verify-i18n 的死键检查同步收口。）
  'launchpad-action-continue': { zh: '继续上次', en: 'Continue' },
  'launchpad-action-continue-titled': { zh: '继续「{{title}}」', en: 'Continue "{{title}}"' },
  'launchpad-action-sessions-workspace': { zh: '会话与工作区', en: 'Sessions & workspaces' },
  'launchpad-action-settings': { zh: '设置', en: 'Settings' },
  // 内核入口；{{name}} 是品牌名（DSH / Claude），不翻译。
  'launchpad-action-backend': { zh: '内核', en: 'Kernel' },
  'launchpad-action-backend-named': { zh: '内核 · {{name}}', en: 'Kernel · {{name}}' },
  'launchpad-action-help': { zh: '帮助', en: 'Help' },
  // 条件位（优先级 jobs > update > star > help，见 launchpadActions.ts）。
  'launchpad-action-jobs': { zh: '后台任务', en: 'Background jobs' },
  'launchpad-action-update': { zh: '有新版本', en: 'Update available' },
  'launchpad-action-star': { zh: '投喂一颗 Star', en: 'Feed us a star' },
  // 内核选择器：行标签、不可选原因、切换重启提示。
  // 这三个 label 键只给**随包内置**的后端（manifest 的 `inTree: true` /
  // `label.kind: 'key'`）。插件后端的名字是外部字面量：原样渲染、不进本字典、
  // 不过 t()（P0 D2，见 components/KernelPicker.tsx）。
  'kernel-label-dsh': { zh: 'DeepSeek Harness', en: 'DeepSeek Harness' },
  'kernel-label-claude': { zh: 'Claude Agent', en: 'Claude Agent' },
  'kernel-label-codex': { zh: 'Codex', en: 'Codex' },
  'kernel-login-in-session': { zh: '未登录', en: 'Not signed in' },
  'kernel-status-ready': { zh: '已就绪', en: 'Ready' },
  'kernel-status-needs-login': { zh: '未登录（启动后 /login）', en: 'Not signed in (/login after start)' },
  'kernel-badge-custom': { zh: '自定义', en: 'custom' },
  'kernel-corner-acp-count': { zh: '{{count}} 个后端', en: '{{count}} backends' },
  'kernel-acp-capability-hint': { zh: 'ACP 协议：支持流式输出、diff 审批、串行排队与 /login；暂不支持团队、轨迹与本地回退', en: 'ACP: streaming, diff approvals, serial queue & /login; teams, trace & local rewind unavailable' },
  'kernel-manage-custom-acp': { zh: '管理自定义 ACP 后端 (m)', en: 'Manage custom ACP backends (m)' },
  'kernel-picker-hint-manage': { zh: 'Enter 确认 · m 管理自定义 ACP · Esc 退出', en: 'Enter to confirm · m manage custom ACP · Esc to close' },
  'kernel-unknown': { zh: '未找到内核「{{id}}」', en: 'Unknown kernel "{{id}}"' },
  'kernel-unavailable-not-installed': { zh: '未安装', en: 'Not installed' },
  'kernel-unavailable-too-old': { zh: '版本过旧 · 需升级', en: 'Too old · upgrade needed' },
  'kernel-switch-restarting': { zh: '正在以 {{name}} 内核重启…', en: 'Restarting on the {{name}} kernel…' },
  // 切换内核时的过场行。failed/crashed 由旧进程报告新进程的结局；安全模式
  // 提示只跟在失败之后。
  'kernel-handoff-starting': { zh: '正在切换到 {{name}}，启动新会话…', en: 'Switching to {{name}} and starting a new session…' },
  'kernel-handoff-session-kept': { zh: '当前会话仍保留，可随时切回', en: 'The current session is preserved; switch back anytime' },
  'kernel-handoff-stage-start': { zh: '正在启动 {{name}}…', en: 'Starting {{name}}…' },
  'kernel-handoff-failed': { zh: '切换未完成（{{reason}}）。当前会话仍保留。', en: 'Switch did not complete ({{reason}}). The current session is preserved.' },
  'kernel-handoff-failed-reason-boot': { zh: '新会话启动失败', en: 'the new session failed to start' },
  'kernel-handoff-failed-reason-spawn': { zh: '无法启动替换进程', en: 'could not spawn the replacement process' },
  'kernel-handoff-crashed': { zh: '新会话异常退出（代码 {{code}}）。', en: 'The new session exited abnormally (code {{code}}).' },
  'kernel-handoff-safe-hint': { zh: '可运行 dsh-tui safe 进入安全模式诊断。', en: 'Run dsh-tui safe for read-only diagnostics.' },
  'kernel-picker-title': { zh: '选择内核', en: 'Choose kernel' },
  'kernel-probing': { zh: '检测中…', en: 'Checking…' },
  'kernel-already-current': { zh: '已经是当前内核', en: 'Already the current kernel' },
  'kernel-switch-unavailable': { zh: '当前环境不支持切换内核', en: 'Switching kernels is unavailable here' },
  'kernel-switch-while-working': { zh: '回合运行中，无法切换内核', en: 'Cannot switch kernels while a turn is running' },
  'kernel-memory-fallback': {
    zh: '上次选择的 {{name}} 内核启动失败，已先以 DSH 内核启动：{{reason}}',
    en: 'The remembered {{name}} kernel failed to start; booted on DSH instead: {{reason}}',
  },
  // 启动恢复的失败面（roadmap §6 第 11 条，B-2a）：恢复目标只归派生它的后端，落在
  // 别的后端上就明确报错 + 非零退出，不跨后端恢复、不冷启动、不新建会话。唯一例外
  // 是安全模式重试（RESUME_RETRY_ENV），它降级为告警并冷启动——那是用户最后的退路。
  // {{from}} 是后端 id（可直接喂给 --backend），{{kernel}} 是显示名，{{kernelId}} 是
  // 本次所选后端的 id（命令里只能用 id）。建议必须可执行（PR #1449 review R2）：来源
  // 后端已不在注册表时，`--backend {{from}} --resume` 会再撞同一条拒绝，那一支因此走
  // resume-target-revoked-uninstalled，只给「装上再试」。
  'resume-target-revoked': {
    zh: '无法恢复上次会话：它由「{{from}}」后端记录，而本次启动使用的是「{{kernel}}」后端。启动恢复只针对所选后端——要恢复「{{from}}」记下的那条：dsh-tui --backend {{from}} --resume；要恢复本次所选后端自己的上次会话：dsh-tui --backend {{kernelId}} --resume；也可以去掉 --resume 重新启动。',
    en: 'Cannot resume the last session: it was recorded by the "{{from}}" backend while this launch runs on "{{kernel}}". Startup recovery only ever targets the selected backend — to reopen the session "{{from}}" recorded: `dsh-tui --backend {{from}} --resume`; to reopen the last session of this launch\'s backend: `dsh-tui --backend {{kernelId}} --resume`; or drop --resume to start fresh.',
  },
  'resume-target-revoked-uninstalled': {
    zh: '无法恢复上次会话：它由「{{from}}」后端记录，而该后端本次启动未安装（或已不在此 profile 的注册表里），本次启动使用的是「{{kernel}}」后端。恢复它要先装上该后端，再运行 dsh-tui --backend {{from}} --resume；或去掉 --resume 重新启动。',
    en: 'Cannot resume the last session: it was recorded by the "{{from}}" backend, which is not installed for this launch (or is no longer in this profile\'s registry), while this launch runs on "{{kernel}}". Resuming it needs that backend installed first, then `dsh-tui --backend {{from}} --resume`; or drop --resume to start fresh.',
  },
  'resume-target-revoked-retry': {
    zh: '安全模式重试：忽略由「{{from}}」后端记录的上次会话（本次启动用的是「{{kernel}}」），按冷启动继续。',
    en: 'Safe-mode retry: ignoring the last session recorded by the "{{from}}" backend (this launch runs on "{{kernel}}") and continuing with a cold start.',
  },
  'resume-backend-unavailable': {
    zh: '无法恢复会话：本次启动指定的后端「{{backend}}」不可用（未安装或 id 不合法；已注册：{{installed}}），而要恢复的会话「{{session}}」属于它。回落 DSH 只会把别的后端的会话 id 交给 dsh，因此本次启动失败——装上该后端后重试，或去掉 --resume 重新启动。',
    en: 'Cannot resume: the backend named for this launch, "{{backend}}", is unavailable (not installed, or not a valid id; registered: {{installed}}), and the session "{{session}}" belongs to it. Falling back to DSH would only hand another backend\'s session id to dsh, so this launch fails — install the backend and retry, or drop --resume to start fresh.',
  },
  'kernel-pinned-hint': {
    zh: '启动参数已指定内核：本次会按你的选择重启，下次直接启动仍按参数进入。',
    en: 'A startup flag pins the kernel: this restart follows your choice, a later direct launch follows the flag.',
  },
  // SDK 安装向导（内核选择器「未安装」行 Enter 进入）：确认、安装中、结果
  // 与手动兜底。{{dir}} 是 profile 目录，{{specifier}} 是锁定版本的完整包名。
  'kernel-not-installed-installable': { zh: 'SDK 未就绪 · 按 Enter 安装', en: 'SDK unavailable · Enter to install' },
  'sdk-install-title': { zh: '安装内核依赖', en: 'Install kernel dependencies' },
  'sdk-install-confirm-what': { zh: '将安装 {{specifier}}（验证版本：{{version}}）', en: 'This installs {{specifier}} (validated version: {{version}})' },
  'sdk-install-confirm-where': { zh: '安装位置：{{dir}}', en: 'Install location: {{dir}}' },
  'sdk-install-confirm-note': {
    zh: '只安装到当前 profile 目录。需要网络与 pnpm。',
    en: 'Installs only into the current profile directory. Needs network and pnpm.',
  },
  'sdk-install-confirm-hint': { zh: '**Enter** 安装 · Esc 返回', en: '**Enter** install · Esc back' },
  'sdk-install-checking': { zh: '正在检查 pnpm…', en: 'Checking pnpm…' },
  'sdk-install-running': { zh: '正在安装，可能需要一分钟…', en: 'Installing… this can take a minute' },
  'sdk-install-running-sub': { zh: 'Esc 取消', en: 'Esc to cancel' },
  'sdk-install-done': { zh: '依赖安装完成，返回内核选择查看可用状态。', en: 'Dependencies installed. Return to the kernel picker to check availability.' },
  'sdk-install-rebuilt': { zh: '检测到 pnpm store 漂移，已自动重建依赖后装好。', en: 'pnpm store drift detected — dependencies were rebuilt automatically.' },
  'sdk-install-done-hint': { zh: '**Enter** 返回内核选择 · Esc 关闭', en: '**Enter** back to the kernel picker · Esc close' },
  'sdk-install-failed': { zh: '安装失败（pnpm 退出码 {{code}}）。可手动安装：', en: 'Install failed (pnpm exit code {{code}}). Manual install:' },
  'sdk-install-manual': { zh: '{{command}}', en: '{{command}}' },
  'sdk-install-failed-hint': { zh: 'r 重试 · Esc 返回', en: 'r retry · Esc back' },
  'sdk-install-pnpm-missing': { zh: '未检测到 pnpm。先运行 npm install -g pnpm 再回来重试，或手动安装：', en: 'pnpm was not found. Run npm install -g pnpm first and retry, or install manually:' },
  'sdk-install-cancelled': { zh: '已取消安装。', en: 'Install cancelled.' },
  'sdk-install-no-target-standalone': {
    zh: '当前是独立构建，没有可安装的 profile 目录；一键安装暂不支持。',
    en: 'This is a standalone build — there is no profile directory to install into; one-click install is unavailable here.',
  },
  'sdk-install-no-target-no-profile': {
    zh: '本次启动未关联 dsh profile（源码运行或 --config 启动），没有可安装的目录；请用 dsh --profile 启动后重试。',
    en: 'This launch has no dsh profile (source checkout or --config start), so there is no install directory; launch via dsh --profile and retry.',
  },
  'sdk-install-exit-hint': { zh: 'Esc 返回', en: 'Esc back' },
  // 渠道档案（/channel，仅 Claude 内核）：选择器、动作行、切换/导入反馈、映射明细。
  'channel-picker-title': { zh: '渠道档案', en: 'Channel profiles' },
  'channel-empty-hint': {
    zh: '还没有渠道：从 settings.json 导入一个，或直接编辑 channels.json（路径见「查看映射」）。',
    en: 'No channels yet: import one from settings.json, or edit channels.json directly (the path is in the mapping view).',
  },
  'channel-row-summary': { zh: '{{models}} 条精确映射 · {{tiers}} 条档位规则', en: '{{models}} exact mappings · {{tiers}} tier rules' },
  'channel-action-import': { zh: '＋ 从 settings.json 导入', en: '＋ Import from settings.json' },
  'channel-action-view': { zh: '≡ 查看映射', en: '≡ View mappings' },
  'channel-picker-hint': { zh: '↑↓ 移动 · Enter 切换/执行 · Esc 关闭', en: '↑↓ move · Enter switch/run · Esc close' },
  'channel-already-active': { zh: '已是当前渠道', en: 'Already the active channel' },
  'channel-switch-while-working': { zh: '回合运行中，无法切换或改动渠道', en: 'Cannot switch or change channels while a turn is running' },
  'timeline-transfer-while-working': { zh: '回合运行中，无法导入或删除任务树；等回合结束或先停止它', en: 'Cannot import or remove a task tree while a turn is running; wait for it to finish or stop it first' },
  'channel-switched': { zh: '已切换到 {{name}}，模型显示已刷新', en: 'Switched to {{name}}; the model display refreshed' },
  'channel-import-done': { zh: '已导入渠道 {{name}}（重复导入会刷新它）', en: 'Imported channel {{name}} (a re-import refreshes it)' },
  'channel-import-none': { zh: 'settings.json 里没有可导入的映射（ANTHROPIC_BASE_URL / ANTHROPIC_*_MODEL）', en: 'Nothing importable in settings.json (ANTHROPIC_BASE_URL / ANTHROPIC_*_MODEL)' },
  'channel-map-none': { zh: '当前没有激活的渠道（/channel 里选一个）', en: 'No active channel (pick one in /channel)' },
  'channel-map-heading': { zh: '当前渠道：{{name}}', en: 'Active channel: {{name}}' },
  'channel-map-models-heading': { zh: '精确映射（models）', en: 'Exact mappings (models)' },
  'channel-map-models-none': { zh: '精确映射（models）：无', en: 'Exact mappings (models): none' },
  'channel-map-tiers-heading': { zh: '档位规则（tiers）', en: 'Tier rules (tiers)' },
  'channel-map-tiers-none': { zh: '档位规则（tiers）：无', en: 'Tier rules (tiers): none' },
  'channel-map-row': { zh: '{{from}} → {{to}}', en: '{{from}} → {{to}}' },
  'channel-map-file-hint': {
    zh: '编辑 ~/.dsh-tui/backends/claude/channels.json 可增删映射，改动会立即反映到模型显示。',
    en: 'Edit ~/.dsh-tui/backends/claude/channels.json to change mappings; the model display follows the changes right away.',
  },
  // 渠道连接（baseUrl / token / 渠道自带的环境变量）：选择器行、切换重启与
  // 新增/管理向导。
  'channel-row-summary-conn': { zh: '{{url}} · token {{token}} · 环境变量 {{env}} · 精确 {{models}} · 档位 {{tiers}}', en: '{{url}} · token {{token}} · env {{env}} · exact {{models}} · tiers {{tiers}}' },
  'channel-row-no-url': { zh: '未设 baseUrl', en: 'no baseUrl' },
  'channel-action-add': { zh: '＊ 新增渠道（向导）', en: '＊ Add a channel (wizard)' },
  'channel-action-manage': { zh: '⚙ 管理渠道（编辑/删除）', en: '⚙ Manage channels (edit/delete)' },
  'channel-switch-restart': { zh: '已切换到 {{name}}：连接信息不同，正在以新会话重启……', en: 'Switched to {{name}}: the connection differs — restarting with a fresh session…' },
  'channel-switch-restart-unavailable': { zh: '已切换到 {{name}}，新连接从下次会话起生效', en: 'Switched to {{name}}; the new connection applies from the next session' },
  'channel-wiz-active-channel': { zh: '激活渠道', en: 'the active channel' },
  'channel-wiz-q-action': { zh: '要做什么？', en: 'What would you like to do?' },
  'channel-wiz-opt-add': { zh: '新增渠道', en: 'Add a channel' },
  'channel-wiz-opt-add-desc': { zh: '名字 → baseUrl → token → 映射来源，向导一次配好', en: 'Name → baseUrl → token → mapping source, in one pass' },
  'channel-wiz-opt-manage': { zh: '管理已有渠道', en: 'Manage an existing channel' },
  'channel-wiz-opt-manage-desc': { zh: '编辑 baseUrl / token / 映射，或删除', en: 'Edit baseUrl / token / mappings, or delete' },
  'channel-wiz-cancelled': { zh: '已取消（未写入任何内容）', en: 'Cancelled (nothing was written)' },
  'channel-wiz-q-name': { zh: '渠道名字（id 由它派生）', en: 'Channel name (its id is derived from it)' },
  'channel-wiz-q-name-detail': { zh: '例如 智谱、packycode；重复的名字会刷新同一条渠道', en: 'e.g. ZhiPu, packycode; the same name refreshes the same channel' },
  'channel-wiz-name-required': { zh: '名字不能为空', en: 'The name cannot be empty' },
  'channel-wiz-q-clash': { zh: '名字「{{name}}」会派生出与它相同的渠道 ID（{{id}}），继续将覆盖该渠道的连接与凭据。覆盖？', en: 'The name would derive the same channel id ({{id}}) as "{{name}}" — continuing replaces that channel\'s connection and stored token. Overwrite?' },
  'channel-wiz-opt-clash-overwrite': { zh: '覆盖该渠道', en: 'Overwrite that channel' },
  'channel-wiz-opt-clash-overwrite-desc': { zh: '旧渠道的 baseUrl/token/映射将被本次输入替换', en: 'Replaces the old channel\'s baseUrl/token/mappings with this input' },
  'channel-wiz-opt-clash-cancel': { zh: '取消（不写入任何内容）', en: 'Cancel (nothing is written)' },
  'channel-wiz-opt-clash-cancel-desc': { zh: '换一个名字重试即可避开冲突', en: 'Retry with a different name to avoid the clash' },
  'channel-wiz-q-baseurl': { zh: 'API base URL（留空跳过）', en: 'API base URL (leave blank to skip)' },
  'channel-wiz-q-baseurl-detail': { zh: '渠道的中转端点，如 https://open.bigmodel.cn/api/anthropic；settings.json 当前值：{{current}}', en: 'The relay endpoint, e.g. https://open.bigmodel.cn/api/anthropic; settings.json currently says: {{current}}' },
  'channel-wiz-q-token': { zh: '渠道 Token（留空跳过）', en: 'Channel token (leave blank to skip)' },
  'channel-wiz-q-token-detail': { zh: '存入 ~/.dsh/.credentials.yaml（权限 0600），channels.json 只存引用，不存明文', en: 'Stored in ~/.dsh/.credentials.yaml (mode 0600); channels.json keeps only a reference, never the token itself' },
  'channel-wiz-q-tiers': { zh: '模型映射来源？', en: 'Model mapping source?' },
  'channel-wiz-opt-tiers-absorb': { zh: '从 settings.json 导入档位规则', en: 'Import the tier rules from settings.json' },
  'channel-wiz-opt-tiers-absorb-desc': { zh: '导入 {{n}} 条 ANTHROPIC_*_MODEL 档位规则', en: 'Imports {{n}} ANTHROPIC_*_MODEL tier rules' },
  'channel-wiz-opt-tiers-skip': { zh: '跳过（以后可再导入或手编 channels.json）', en: 'Skip (import later or hand-edit channels.json)' },
  'channel-wiz-opt-tiers-skip-desc': { zh: '渠道先只有连接信息', en: 'The channel starts connection-only' },
  'channel-wiz-save-failed': { zh: '写入失败（详情见调试日志）', en: 'The write failed (see the debug log)' },
  'channel-wiz-saved': { zh: '已保存渠道 {{name}}', en: 'Saved channel {{name}}' },
  'channel-wiz-q-switch': { zh: '立即切换到 {{name}}？', en: 'Switch to {{name}} now?' },
  'channel-wiz-opt-switch-yes': { zh: '切换（连接不同会以新会话重启）', en: 'Switch (a different connection restarts with a fresh session)' },
  'channel-wiz-opt-switch-no': { zh: '先不切（/channel 里随时可切）', en: 'Not now (switch any time in /channel)' },
  'channel-wiz-empty': { zh: '还没有渠道可管理（先新增或导入）', en: 'No channels to manage yet (add or import one first)' },
  'channel-wiz-q-pick': { zh: '管理哪条渠道？', en: 'Which channel?' },
  'channel-wiz-row-mapping-only': { zh: '仅映射（未管理连接）', en: 'mapping-only (connection not managed)' },
  'channel-wiz-q-edit': { zh: '编辑 {{name}} 的什么？', en: 'Edit what of {{name}}?' },
  'channel-wiz-opt-edit-baseurl': { zh: 'baseUrl', en: 'baseUrl' },
  'channel-wiz-opt-edit-token': { zh: 'token', en: 'token' },
  'channel-wiz-opt-edit-tiers': { zh: '从 settings.json 刷新映射', en: 'Refresh mappings from settings.json' },
  'channel-wiz-opt-edit-tiers-desc': { zh: '当前 {{n}} 条档位规则，将被 settings.json 的值替换', en: '{{n}} tier rules now; replaced by settings.json\'s values' },
  'channel-wiz-opt-edit-delete': { zh: '删除这条渠道', en: 'Delete this channel' },
  'channel-wiz-opt-edit-delete-desc': { zh: '连同凭据库里的 token 一起删', en: 'Removes the stored token too' },
  'channel-wiz-opt-edit-done': { zh: '完成（不改动）', en: 'Done (change nothing)' },
  'channel-wiz-token-present': { zh: '已存 token（输入新值替换，- 清除）', en: 'token stored (type a new one to replace, - to clear)' },
  'channel-wiz-token-absent': { zh: '未存 token（输入即保存）', en: 'no token stored (typing stores one)' },
  'channel-wiz-q-delete': { zh: '删除 {{name}}？', en: 'Delete {{name}}?' },
  'channel-wiz-opt-delete-yes': { zh: '删除', en: 'Delete' },
  'channel-wiz-opt-delete-no': { zh: '取消', en: 'Cancel' },
  'channel-wiz-deleted': { zh: '已删除渠道 {{name}}', en: 'Deleted channel {{name}}' },
  'channel-wiz-q-edit-value-hint': { zh: '留空保持不变；输入 - 清除该值', en: 'Leave blank to keep; type - to clear' },
  'channel-wiz-summary-heading': { zh: '即将保存渠道：{{name}}', en: 'About to save the channel: {{name}}' },
  'channel-wiz-summary-url-set': { zh: 'baseUrl：将设置', en: 'baseUrl: will be set' },
  'channel-wiz-summary-url-skip': { zh: 'baseUrl：不设置', en: 'baseUrl: not set' },
  'channel-wiz-summary-token-set': { zh: 'token：将写入凭据库（0600）', en: 'token: stored in the credential store (0600)' },
  'channel-wiz-summary-token-skip': { zh: 'token：不设置', en: 'token: not set' },
  'channel-wiz-summary-tiers': { zh: '档位规则：导入 {{n}} 条', en: 'tier rules: {{n}} imported' },
  'channel-wiz-summary-tiers-none': { zh: '档位规则：无', en: 'tier rules: none' },
  'channel-wiz-summary-store': { zh: 'channels.json 不保存 token 明文；新连接在下次启动会话时生效', en: 'channels.json never stores the token itself; the connection applies when the next session starts' },
  // 自定义 ACP 后端管理向导（~/.dsh-tui/acp-backends.json，channel/acp-backend-wizard.ts）。
  'acp-wiz-cancelled': { zh: '已取消自定义 ACP 管理', en: 'Custom ACP setup cancelled' },
  'acp-wiz-q-action': { zh: '管理自定义 ACP 后端（~/.dsh-tui/acp-backends.json）', en: 'Manage custom ACP backends (~/.dsh-tui/acp-backends.json)' },
  'acp-wiz-opt-add': { zh: '新增自定义 ACP 后端', en: 'Add custom ACP backend' },
  'acp-wiz-opt-add-desc': { zh: '填写 id、命令与参数，保存后立即出现在 /kernel', en: 'Configure id, command and args; appears in /kernel immediately' },
  'acp-wiz-opt-manage': { zh: '编辑或删除已有自定义后端', en: 'Edit or remove an existing custom backend' },
  'acp-wiz-opt-manage-desc': { zh: '修改名称、命令、参数、环境变量或删除条目', en: 'Update label, command, args, env or delete an entry' },
  'acp-wiz-q-id': { zh: '后端 ID（用于 /kernel <id> 与 --backend）', en: 'Backend ID (used with /kernel <id> and --backend)' },
  'acp-wiz-q-id-detail': { zh: '仅允许小写字母、数字和连字符，例如 my-agent（不可与内置后端重名）', en: 'Lowercase letters, digits and hyphens only, e.g. my-agent (cannot reuse a built-in id)' },
  'acp-wiz-id-required': { zh: '请输入后端 ID', en: 'Backend ID is required' },
  'acp-wiz-q-label': { zh: '显示名称（留空则使用 ID）', en: 'Display label (leave blank to use the ID)' },
  'acp-wiz-q-command': { zh: '启动命令（可执行文件名或路径）', en: 'Launch command (executable name or path)' },
  'acp-wiz-q-command-detail': { zh: '例如 my-acp-cli、npx 或可执行文件路径', en: 'For example my-acp-cli, npx or an executable path' },
  'acp-wiz-command-required': { zh: '请输入启动命令', en: 'Launch command is required' },
  'acp-wiz-q-args': { zh: '命令行参数（空格分隔，留空表示无参数）', en: 'Command arguments (space-separated; leave blank for none)' },
  'acp-wiz-q-args-detail': { zh: '例如 --acp 或 -y my-acp-adapter（含空格的参数请用引号包裹）', en: 'For example --acp or -y my-acp-adapter (quote args containing spaces)' },
  'acp-wiz-q-env': { zh: '附加环境变量（KEY=VALUE，空格分隔，留空跳过）', en: 'Extra environment variables (KEY=VALUE, space-separated; leave blank to skip)' },
  'acp-wiz-q-env-detail': { zh: '输入内容已隐藏，仅写入 ~/.dsh-tui/acp-backends.json（权限 0600）', en: 'Input is hidden and saved only to ~/.dsh-tui/acp-backends.json (mode 0600)' },
  'acp-wiz-q-cwd': { zh: '默认工作目录（留空则使用当前会话目录）', en: 'Default working directory (leave blank for the session directory)' },
  'acp-wiz-save-failed': { zh: '保存自定义 ACP 后端失败：{{err}}', en: 'Failed to save custom ACP backend: {{err}}' },
  'acp-wiz-saved': { zh: '已保存自定义 ACP 后端：{{name}}', en: 'Saved custom ACP backend: {{name}}' },
  'acp-wiz-empty': { zh: '还没有自定义 ACP 后端，请先新增', en: 'No custom ACP backends configured yet; add one first' },
  'acp-wiz-q-pick': { zh: '选择要管理的自定义 ACP 后端', en: 'Choose a custom ACP backend' },
  'acp-wiz-q-edit': { zh: '编辑 {{name}}', en: 'Edit {{name}}' },
  'acp-wiz-opt-edit-label': { zh: '显示名称', en: 'Display label' },
  'acp-wiz-opt-edit-command': { zh: '启动命令', en: 'Command' },
  'acp-wiz-opt-edit-args': { zh: '命令行参数', en: 'Arguments' },
  'acp-wiz-opt-edit-env': { zh: '环境变量', en: 'Environment' },
  'acp-wiz-opt-edit-cwd': { zh: '默认工作目录', en: 'Working directory' },
  'acp-wiz-opt-edit-delete': { zh: '删除此后端', en: 'Delete this backend' },
  'acp-wiz-opt-edit-delete-desc': { zh: '从 acp-backends.json 移除并刷新 /kernel 列表', en: 'Remove from acp-backends.json and refresh /kernel' },
  'acp-wiz-opt-edit-done': { zh: '完成（不改动）', en: 'Done (no changes)' },
  'acp-wiz-none': { zh: '未设置', en: 'not set' },
  'acp-wiz-env-count': { zh: '已设 {{n}} 项', en: '{{n}} var(s) set' },
  'acp-wiz-q-edit-value-hint': { zh: '留空保持不变；输入 - 清除该项', en: 'Leave blank to keep; type - to clear' },
  'acp-wiz-q-edit-required-hint': { zh: '留空保持不变', en: 'Leave blank to keep unchanged' },
  'acp-wiz-q-delete': { zh: '确定删除自定义 ACP 后端「{{name}}」？', en: 'Delete custom ACP backend "{{name}}"?' },
  'acp-wiz-opt-delete-yes': { zh: '删除', en: 'Delete' },
  'acp-wiz-opt-delete-no': { zh: '取消', en: 'Cancel' },
  'acp-wiz-deleted': { zh: '已删除自定义 ACP 后端：{{name}}', en: 'Deleted custom ACP backend: {{name}}' },
  'acp-wiz-delete-failed': { zh: '删除自定义 ACP 后端失败', en: 'Failed to delete custom ACP backend' },
  'acp-wiz-summary-heading': { zh: '已保存自定义 ACP 后端：{{name}} ({{id}})', en: 'Saved custom ACP backend: {{name}} ({{id}})' },
  'acp-wiz-summary-cmd': { zh: '命令：{{cmd}}', en: 'Command: {{cmd}}' },
  'acp-wiz-summary-env': { zh: '环境变量：{{n}} 项', en: 'Env vars: {{n}}' },
  'acp-wiz-summary-cwd': { zh: '工作目录：{{cwd}}', en: 'Working directory: {{cwd}}' },
  'acp-wiz-summary-hint': { zh: '现在可在 /kernel 或 /acp {{id}} 中选择该后端', en: 'Select it now from /kernel or run /acp {{id}}' },
  // Continue 的失败/空态（Chat 的 /continue 分支）：绝不静默。
  'launchpad-continue-none': {
    zh: '没有可继续的会话，已打开历史会话列表',
    en: 'No session to continue — opened the session list',
  },
  'launchpad-continue-failed': {
    zh: '继续上次会话失败，已打开历史会话列表',
    en: 'Could not resume the last session — opened the session list',
  },
  'launchpad-first-run': {
    zh: '第一次用 dsh-TUI？花一分钟跑一遍引导，把 API Key、语言、主题、模型一次配好。',
    en: 'New to dsh-TUI? One minute of setup wires up your API key, language, theme and model.',
  },

  // （launchpad-cwd-prefix 已删：2026-10 落地页改版删掉了底部工作目录行。）
  // （launchpad-handoff 已删：第五版起落地页回车直接发送（channel.submit），
  //  没有草稿要交接，那句"已放进输入框"的提示反而是假的。）

  // ── screens/Onboarding.tsx（首次引导：四步把常用配置配好）────────────────
  'onboarding-title': { zh: '欢迎使用 dsh-TUI', en: 'Welcome to dsh-TUI' },
  'onboarding-step-progress': { zh: '第 {{n}} / {{total}} 步', en: 'Step {{n}} of {{total}}' },
  'onboarding-step-access-title': { zh: '账号与模型接入', en: 'Accounts and models' },
  'onboarding-step-access-desc': {
    zh: '登录订阅账号或加一个 API key，再把接入进来的模型选一个作为默认。',
    en: 'Sign in to a subscription or add an API key, then pick one of the models it brings in as the default.',
  },
  'onboarding-step-look-title': { zh: '语言与主题', en: 'Language and theme' },
  'onboarding-step-look-desc': {
    zh: '换成你顺眼的语言和配色；移动光标即可实时预览。',
    en: 'Pick the language and colors you like — moving the cursor previews them live.',
  },
  'onboarding-step-model-title': { zh: '模型与工作区', en: 'Model and workspace' },
  'onboarding-step-model-desc': {
    zh: '定下默认模型、推理强度，以及这次要在哪个目录里干活。',
    en: 'Choose the default model, reasoning effort, and the directory to work in.',
  },
  'onboarding-step-keys-title': { zh: '快捷键与招式', en: 'Shortcuts and commands' },
  'onboarding-step-keys-desc': {
    zh: '几个最省时间的键和最常用的命令，每一张都能直接点开试试。',
    en: 'The few keys and commands that save the most time — click any card to try it.',
  },
  // 第一步：账号与模型接入。上半是状态（凭证 + 订阅登录，只报掩码事实），
  // 下半是动作行——登录与"加 API key"都由 Chat 交给既有流程执行。
  'onboarding-key-checking': { zh: '正在读取凭证…', en: 'Reading credentials…' },
  'onboarding-key-configured': { zh: '已检测到 DEEPSEEK_API_KEY', en: 'DEEPSEEK_API_KEY detected' },
  'onboarding-key-source-env': { zh: '来源：环境变量', en: 'Source: environment variable' },
  'onboarding-key-source-config': { zh: '来源：配置文件', en: 'Source: config file' },
  'onboarding-key-source-unknown': { zh: '来源：未知', en: 'Source: unknown' },
  'onboarding-key-missing': { zh: '还没检测到 DEEPSEEK_API_KEY', en: 'No DEEPSEEK_API_KEY yet' },
  'onboarding-key-optional': { zh: '未配置 DEEPSEEK_API_KEY（只有 DeepSeek 官方 API 需要）', en: 'DEEPSEEK_API_KEY is not set (only the DeepSeek official API needs it)' },
  'onboarding-key-shape': { zh: '形如 sk-…（只判断存在与否，永远不显示完整值）', en: 'Looks like sk-… (presence only — the value is never printed)' },
  'onboarding-access-oauth-in': { zh: '已登录：{{providers}}（共 {{n}} 个账号）', en: 'Signed in: {{providers}} ({{n}} accounts)' },
  'onboarding-access-oauth-none': { zh: '还没有登录任何订阅账号', en: 'No subscription account signed in yet' },
  'onboarding-access-action-signin': { zh: '登录订阅账号（OAuth）', en: 'Sign in to a subscription (OAuth)' },
  'onboarding-access-action-signin-desc': {
    zh: 'ChatGPT / Claude / Grok 等订阅，或 DeepSeek 账号浏览器授权（已登录 {{signed}} / {{total}}）',
    en: 'ChatGPT / Claude / Grok subscriptions, or DeepSeek account browser sign-in ({{signed}} / {{total}} signed in)',
  },
  'onboarding-access-action-add': { zh: '添加模型提供方（API key）', en: 'Add a model provider (API key)' },
  'onboarding-access-action-add-desc': {
    zh: '内置目录或自定义端点，密钥写进 DSH 凭据库（与 /provider 同一条路）',
    en: 'A built-in catalog or a custom endpoint; the key goes into the DSH credential store (the same path as /provider)',
  },
  'onboarding-access-action-recheck': { zh: '重新检查', en: 'Check again' },
  'onboarding-access-action-recheck-desc': {
    zh: '重读凭证、登录状态与可用模型',
    en: 'Re-read credentials, sign-in state and available models',
  },
  'onboarding-access-action-next': { zh: '跳过这一步', en: 'Skip this step' },
  'onboarding-access-action-next-desc': {
    zh: '之后随时可用 /provider 或 /auth 配置',
    en: 'You can configure it later with /provider or /auth',
  },
  'onboarding-access-fallback': { zh: '当前组合里没有可用的接入入口，也可以手工配置：', en: 'No in-app access route is available in this composition; you can also configure it by hand:' },
  'onboarding-access-fallback-signin': { zh: '当前组合里订阅登录不可用', en: 'Subscription sign-in is not available in this composition' },
  'onboarding-access-fallback-provider': { zh: '/provider 需要经 dsh profile 启动', en: '/provider needs a launch through a dsh profile' },
  'onboarding-access-fallback-env': { zh: '环境变量（重启生效）：', en: 'Environment variable (takes effect after a restart):' },
  'onboarding-access-fallback-powershell': { zh: 'PowerShell: [Environment]::SetEnvironmentVariable(\'DEEPSEEK_API_KEY\',\'sk-…\',\'User\')', en: 'PowerShell: [Environment]::SetEnvironmentVariable(\'DEEPSEEK_API_KEY\',\'sk-…\',\'User\')' },
  'onboarding-access-fallback-cmd': { zh: 'cmd: setx DEEPSEEK_API_KEY "sk-…"', en: 'cmd: setx DEEPSEEK_API_KEY "sk-…"' },
  'onboarding-access-fallback-store': { zh: '或写进 DSH 凭据库的 refs 段（默认位置）：', en: 'Or write it into the DSH credential store\'s refs block (default location):' },
  'onboarding-access-fallback-store-path': { zh: '~/.dsh/.credentials.yaml（DSH_HOME 覆盖时随之改变）', en: '~/.dsh/.credentials.yaml (moves with a DSH_HOME override)' },
  'onboarding-access-signin-title': { zh: '选择要登录的账号', en: 'Choose an account to sign in' },
  'onboarding-access-signin-hint': { zh: '**↑/↓** 选账号 · **Enter** 登录 · **Esc** 返回', en: '**↑/↓** pick · **Enter** sign in · **Esc** back' },
  'onboarding-access-oauth-row': { zh: '{{provider}} — {{state}}', en: '{{provider}} — {{state}}' },
  'onboarding-access-back': { zh: '← 返回', en: '← Back' },
  'onboarding-access-in-flight': { zh: '上一项配置还在进行：接下来的问题会在问答面板里弹出，结束后这里显示结果', en: 'A configuration is still in progress: its next questions open in the question panel, and the result shows here when it ends' },
  'onboarding-access-action-busy-desc': { zh: '上一项配置结束前不能再发起', en: 'Unavailable until the current configuration ends' },
  'onboarding-access-cancelled': { zh: '已取消，没有写入任何东西', en: 'Cancelled — nothing was written' },
  'onboarding-access-action-failed': { zh: '这次配置没有完成，可以重试或换一种方式', en: 'That configuration did not complete — retry, or use another route' },
  'onboarding-access-action-failed-reason': { zh: '这次配置没有完成：{{reason}}', en: 'That configuration did not complete: {{reason}}' },
  'onboarding-access-changed': { zh: '设置已更新，没有新增模型', en: 'Settings updated; no models were added' },
  'onboarding-access-added-none': { zh: '这次没有新增可用模型（若取消了登录，可再试一次）', en: 'No new models this time (if you cancelled the sign-in, try again)' },
  'onboarding-access-added-none-for': { zh: '{{provider}} 这次没有新增可用模型', en: '{{provider}} brought in no new models this time' },
  'onboarding-access-added-auto': { zh: '已接入 {{provider}}，默认模型设为 {{name}}', en: 'Adopted {{provider}}; default model set to {{name}}' },
  'onboarding-access-added-provider': { zh: '已接入 {{provider}} 的 {{n}} 个模型；默认模型：{{model}}', en: 'Added {{n}} models from {{provider}}; default model: {{model}}' },
  'onboarding-access-adopt-title': { zh: '{{provider}} 接入 {{n}} 个可用模型', en: '{{provider}} brought in {{n}} models' },
  'onboarding-access-adopt-title-multi': { zh: '接入 {{n}} 个可用模型（{{providers}} 个 provider）', en: '{{n}} models became available ({{providers}} providers)' },
  'onboarding-access-adopt-note': {
    zh: '登录后这些模型都已可用（/model 里随时能换）；这里只选一个作为默认模型。',
    en: 'All of these are usable now that you are signed in (switch anytime in /model); this only picks the default model.',
  },
  'onboarding-access-adopt-hint': { zh: '**↑/↓** 移动 · **Enter** 设为默认 · **Esc** 保持当前模型', en: '**↑/↓** moves · **Enter** sets the default · **Esc** keeps the current model' },
  'onboarding-access-adopt-cancelled': { zh: '已保持当前模型；新模型都已可用，随时可在 /model 里切换', en: 'Kept the current model; the new models are all available and can be switched in /model anytime' },
  'onboarding-conn-running': { zh: '正在连接 DeepSeek…', en: 'Connecting to DeepSeek…' },
  'onboarding-conn-ok': { zh: '连通正常', en: 'Connected' },
  'onboarding-conn-models': { zh: '{{count}} 个可用模型', en: '{{count}} models available' },
  'onboarding-conn-balance': { zh: '余额 {{amount}}', en: 'Balance {{amount}}' },
  'onboarding-conn-balance-none': { zh: '本次没有返回余额信息', en: 'No balance returned this time' },
  'onboarding-conn-skipped': { zh: '已跳过 DeepSeek 余额检查（它只针对 DeepSeek 官方 key）；已接入：{{providers}}', en: 'Skipped the DeepSeek balance check (it only covers the DeepSeek official key); connected: {{providers}}' },
  'onboarding-conn-fail-no-key': { zh: '没有可用的凭证，连通性检查没法开始', en: 'No usable credential, so the check cannot start' },
  'onboarding-conn-fail-network': { zh: '网络不通：检查代理、防火墙或离线环境', en: 'Network unreachable: check proxy, firewall or offline setup' },
  'onboarding-conn-fail-unauthorized': { zh: '凭证被拒绝：检查 key 是否复制完整、是否已失效', en: 'Credential rejected: check the key is complete and still valid' },
  'onboarding-conn-fail-http': { zh: '服务端返回 HTTP {{status}}：稍后重试', en: 'Server returned HTTP {{status}}: retry shortly' },
  'onboarding-conn-fail-invalid': { zh: '返回内容无法解析：可能被代理或网关改写', en: 'Unparseable response: a proxy or gateway may be rewriting it' },
  'onboarding-conn-fail-unknown': { zh: '连通性检查没通过', en: 'The connectivity check did not pass' },
  'onboarding-look-preview-note': { zh: '移动光标即时预览；选中即保存', en: 'Moving the cursor previews live; picking saves it' },
  'onboarding-model-workspace': { zh: '工作区', en: 'Workspace' },
  'onboarding-model-workspace-note': { zh: '切换工作区会新建一个会话', en: 'Switching the workspace starts a new session' },
  'onboarding-model-loading': { zh: '正在读取模型列表…', en: 'Loading the model list…' },
  'onboarding-model-empty': { zh: '没有读到可用模型（可先跳过，用 /provider 配置）', en: 'No models available yet (skip, then configure with /provider)' },
  'onboarding-model-back': { zh: '← 返回分组（Esc）', en: '← Back to providers (Esc)' },
  'onboarding-model-switch-failed': { zh: '模型「{{name}}」切换失败', en: 'Could not switch to model "{{name}}"' },
  'onboarding-model-switched': { zh: '默认模型已切换为 {{name}}', en: 'Default model switched to {{name}}' },
  'onboarding-effort-switched': { zh: '推理强度已设为 {{name}}', en: 'Reasoning effort set to {{name}}' },
  'onboarding-workspace-switched': { zh: '工作区已切换：{{name}}', en: 'Workspace switched: {{name}}' },
  'onboarding-workspace-failed': { zh: '工作区「{{name}}」切换失败', en: 'Could not switch to workspace "{{name}}"' },
  // 第四步：招式卡。每张卡 = 一句"它能干什么" + 一行可点/可读的键或命令。
  'onboarding-cards-title': { zh: '先记这六张，够用很久', en: 'Six cards that cover most of it' },
  'onboarding-card-cmd-title': { zh: '命令菜单', en: 'Command menu' },
  'onboarding-card-cmd-desc': { zh: '输入 / 打开全部命令，Tab 补全', en: 'Type / for every command, Tab to complete' },
  'onboarding-card-help-title': { zh: '帮助与快捷键', en: 'Help and shortcuts' },
  'onboarding-card-help-desc': { zh: '一张表看懂全部键位', en: 'Every key in one table' },
  'onboarding-card-model-title': { zh: '换模型', en: 'Switch model' },
  'onboarding-card-model-desc': { zh: '列出全部 provider 与模型', en: 'List every provider and model' },
  'onboarding-card-sessions-title': { zh: '会话与工作区', en: 'Sessions and workspaces' },
  'onboarding-card-sessions-desc': { zh: '找回旧会话、换工作区、后台并行', en: 'Reopen old sessions, switch workspace, work in parallel' },
  'onboarding-card-rewind-title': { zh: '回退一步', en: 'Rewind' },
  'onboarding-card-rewind-desc': { zh: '退回到任意一条消息重来', en: 'Go back to any earlier message' },
  'onboarding-card-interrupt-title': { zh: '打断与后台', en: 'Interrupt and background' },
  'onboarding-card-interrupt-desc': { zh: '停下手上的活；或把它丢到后台继续跑', en: 'Stop the current turn, or push it to the background' },
  'onboarding-card-try': { zh: '试一下', en: 'Try it' },
  'onboarding-card-tried': { zh: '已经试过', en: 'Tried' },
  // 收尾
  'onboarding-hint': {
    zh: '**←/→** 换步骤 · **Enter** 执行这一步 / 下一步 · **Esc** 跳过引导',
    en: '**←/→** step · **Enter** act on this step / go next · **Esc** skip the guide',
  },
  'onboarding-hint-last': { zh: '**Enter** 完成 · **Esc** 跳过引导', en: '**Enter** finish · **Esc** skip the guide' },
  'onboarding-skipped': { zh: '已跳过首次引导，随时可用 /setup 重跑', en: 'Setup skipped — run /setup whenever you like' },
  'onboarding-finished': { zh: '引导完成', en: 'Setup complete' },
  'onboarding-write-failed': {
    zh: '这次引导没能记进 ~/.dsh-tui/onboarding.json，下次启动可能还会再问一次',
    en: 'Could not record the guide in ~/.dsh-tui/onboarding.json, so it may ask again next launch',
  },
  'cmd-desc-setup': { zh: '重跑首次引导（账号与模型接入 / 语言主题 / 模型工作区 / 快捷键）' },
} as const satisfies Record<string, { zh: I18nText; en?: I18nText }>

export type I18nKey = keyof typeof dict
export type I18nParams = Record<string, string | number>

/** The active language, module-level so non-React modules (channel.ts,
 *  loaded-context.ts) resolve strings without a context. Defaults to `zh`
 *  (the original hard-coded language). */
// Resolved at import time (env var → persisted /lang → OS locale → zh) so
// direct consumers of t() — repro/verify scripts that never reach
// plugin.apply — still get the pinned language instead of a hardcoded zh.
let activeLang: Lang = resolveStartupLang()

/** Emitted on every language switch so React screens can re-render. */
type Listener = () => void
const listeners = new Set<Listener>()

/** Subscribe to language switches (mirrors themePrefs subscription style). */
export function subscribeLang(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The currently active language. */
export function getLang(): Lang {
  return activeLang
}

/** Switch the active language and notify subscribers. */
export function setLang(lang: Lang): void {
  activeLang = lang
  for (const listener of listeners) listener()
}

/** Is a string a valid shipped language code? */
export function isLang(value: unknown): value is Lang {
  return value === 'zh' || value === 'en'
}

/**
 * Translate a dictionary key into the active language, substituting
 * `{{name}}` placeholders with params. Missing keys render the key itself
 * so a typo is visible instead of silently blank.
 * @param key - Dictionary key (see dict).
 * @param params - Placeholder values.
 */
export function t(key: I18nKey, params: I18nParams = {}): string {
  const entry = dict[key] as Partial<Record<Lang, I18nText>> | undefined
  return substitute(pickText(entry?.[activeLang], params) ?? key, params)
}

// Cached per shipped language; CLDR-backed and built into Node, so zh always
// selects `other` and en selects `one` exactly at count 1.
const pluralRules: Record<Lang, Intl.PluralRules> = {
  zh: new Intl.PluralRules('zh'),
  en: new Intl.PluralRules('en'),
}

/** Resolve plural forms to one template using the `count` param. */
function pickText(text: I18nText | undefined, params: I18nParams): string | undefined {
  if (text === undefined || typeof text === 'string') return text
  const count = Number(params.count)
  const category = pluralRules[activeLang].select(Number.isFinite(count) ? count : 0)
  return category === 'one' ? text.one : text.other
}

/** Substitute `{{name}}` placeholders, leaving unknown names visible. */
function substitute(template: string, params: I18nParams): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  )
}

/**
 * Translate a runtime-computed key (e.g. `cmd-desc-${name}`), falling back
 * to the given text when the key is missing or has no entry in the active
 * language — unlike {@link t}, which renders the key itself. Used where the
 * fallback holds the authoritative text (command descriptions: the en copy
 * lives in `LOCAL_COMMANDS` / the DSH registry, the dict carries zh only).
 * @param key - Dictionary key, computed at runtime so it is not type-checked.
 * @param fallback - Text used when no translation exists.
 * @param params - Placeholder values substituted into whichever text wins.
 */
export function tOr(key: string, fallback: string, params: I18nParams = {}): string {
  const entry = (dict as Record<string, Partial<Record<Lang, I18nText>>>)[key]
  return substitute(pickText(entry?.[activeLang], params) ?? fallback, params)
}

/** Read-only view of the dictionary for audits (scripts/verify-i18n.ts). */
export const i18nDict: Readonly<Record<string, { readonly zh?: I18nText; readonly en?: I18nText }>> = dict

// ── persistence (~/.dsh-tui/lang.json) ─────────────────────────────────

/**
 * Parse a persisted `{ lang }` value; anything else yields undefined.
 * @param text - Raw file contents.
 */
export function parseLangPref(text: string): Lang | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const lang = (parsed as Record<string, unknown>).lang
    return isLang(lang) ? lang : undefined
  } catch {
    return undefined
  }
}

/** The persisted `/lang` choice, or undefined when unset or invalid. */
export function readLangPref(dir: string = PREFS_DIR): Lang | undefined {
  try {
    return parseLangPref(readFileSync(join(dir, 'lang.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/** Persist the chosen language (best effort). */
export function writeLangPref(lang: Lang, dir: string = PREFS_DIR): boolean {
  try {
    // 0700 on creation: DATA_DIR hosts private history/logs; match that mode
    // whenever this happens to be the first writer.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(join(dir, 'lang.json'), JSON.stringify({ lang }, null, 2))
    return true
  } catch {
    return false
  }
}

/**
 * Guess the user's language from the OS locale (`LC_ALL`, `LC_MESSAGES`,
 * `LANG`). Only consulted when nothing else (env var, cordis.yml `lang`,
 * persisted `/lang` choice) pinned a language. `zh*` maps to zh; every
 * other stated locale (en, but also fr/de/ja/…) maps to en — English is
 * the lingua-franca fallback for a locale we don't ship, and a German
 * user must not get a Chinese UI. The POSIX/C locale means "no locale
 * selected" and conventionally maps to English — importantly it is what
 * CI runners (LANG=C.UTF-8) report, so tests asserting English UI copy
 * stay deterministic. Only an ABSENT locale (typical on Windows, where
 * these POSIX vars don't exist and imply nothing about the user) keeps
 * the zh default.
 */
export function detectLocaleLang(): Lang {
  // `||` (not `??`): an EMPTY locale variable means "unset" and must fall
  // through to the next one — runners and shells sometimes export LC_ALL=''.
  const raw =
    process.env.LC_ALL ||
    process.env.LC_MESSAGES ||
    process.env.LANG ||
    ''
  const locale = raw.split('.')[0]?.toLowerCase() ?? ''
  if (locale === '') return 'zh'
  return locale.startsWith('zh') ? 'zh' : 'en'
}

/**
 * Resolve the startup language: `DSH_TUI_LANG` when it holds a valid value
 * (pinned at process start — the repro/verify scripts rely on this for
 * deterministic UI copy), else the persisted `/lang` choice, else the OS
 * locale guess, else `zh` (the original hard-coded language). The
 * cordis.yml `lang` precedence lives in plugin.apply.
 */
export function resolveStartupLang(): Lang {
  const envLang = process.env.DSH_TUI_LANG
  if (isLang(envLang)) return envLang
  return readLangPref() ?? detectLocaleLang()
}
