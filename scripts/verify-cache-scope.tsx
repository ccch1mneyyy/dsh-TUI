/**
 * 底栏缓存命中率的「本次 / 累计」双口径。
 *
 * 同一夹具在 request / session / both 下有不同读数；both 在底栏可用宽度
 * 80 列以下降级。覆盖缺失与真实零值、配置解析，以及带 PageMargin 的真实渲染。
 *
 * Run: node --import tsx/esm scripts/verify-cache-scope.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.TERM_PROGRAM = 'WezTerm'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'zh'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, { render }, { StatusLine }, { PageMargin }, prefs, { SETTING_DEFINITIONS }, { Config }, { configValues }, i18n, termTest, { activateModernEmojiWidths }] =
  await Promise.all([
    import('node:stream'),
    import('react'),
    import('@xterm/headless'),
    import('../src/ui.js'),
    import('../src/screens/StatusLine.js'),
    import('../src/components/PageMargin.js'),
    import('../src/tuiDisplayPrefs.js'),
    import('../src/settings/definitions.js'),
    import('../src/dsh-adapter/index.js'),
    import('../src/dsh-adapter/compat/settings.js'),
    import('../src/i18n.js'),
    import('./lib/term-test.mjs'),
    import('./lib/modern-widths.mjs'),
  ])

const { formatCacheHitRateFor, resolveCacheScope, normalizeStatusBar, DEFAULT_STATUS_BAR, applyPageMargin } = prefs
const { settled, screenHas, viewportLines } = termTest

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

// ── 1. 纯函数层 ─────────────────────────────────────────────────────────
// lastUsage 的三桶合计 643 544，累计合计 248 939 837。两个比率分别是
// 99.946% 与 85.636%，一位小数即 99.9% 与 85.6%——both 的斜杠两侧因此
// 不可能相同，档位接反会立刻露馅。
const REQUEST_USAGE = { input: 344, output: 12, cacheRead: 643_200, cacheWrite: 0 }
const SESSION_TOKENS = { input: 30_562_681, output: 0, cacheRead: 213_180_668, cacheWrite: 5_196_488 }

{
  const both = formatCacheHitRateFor('both', REQUEST_USAGE, SESSION_TOKENS)
  const request = formatCacheHitRateFor('request', REQUEST_USAGE, SESSION_TOKENS)
  const session = formatCacheHitRateFor('session', REQUEST_USAGE, SESSION_TOKENS)
  check('both = 本次/累计（本次在前）', both === '99.9%/85.6%', `both=${both}`)
  check('request 只给本次率', request === '99.9%', `request=${request}`)
  check('session 只给累计率', session === '85.6%', `session=${session}`)
}
{
  // 生产者（以及多个旧夹具）只报 { input, output }，缺的两个缓存桶必须读作
  // 未命中（0），否则除数出现 undefined → 'NaN%'。
  const noCacheBuckets = { input: 1_000, output: 0 }
  const rate = formatCacheHitRateFor('session', undefined, noCacheBuckets)
  const both = formatCacheHitRateFor('both', { input: 344, output: 0 }, SESSION_TOKENS)
  check('缺 cacheRead/cacheWrite → 0.0% 而非 NaN', rate === '0.0%', `rate=${rate}`)
  check('both 的缺桶一侧也不产 NaN', both === '0.0%/85.6%' && !String(both).includes('NaN'), `both=${both}`)
  const zeroTokens = { input: 0, output: 0 }
  check('全零且缺桶 → undefined', formatCacheHitRateFor('session', undefined, zeroTokens) === undefined)
}
{
  const zero = { input: 0, cacheRead: 0, cacheWrite: 0 }
  check('三桶全零 → undefined（三档一致）',
    ['request', 'session', 'both'].every(scope => formatCacheHitRateFor(scope as never, zero, zero) === undefined))
  const firstMiss = { input: 4_228, output: 15, cacheRead: 0, cacheWrite: 0 }
  check('真 0 命中 → 0.0%（不是 undefined）',
    formatCacheHitRateFor('request', firstMiss, SESSION_TOKENS) === '0.0%')
}
{
  check(`resolveCacheScope：79 列 both → session`, resolveCacheScope('both', 79) === 'session')
  check('resolveCacheScope：80 列 both 不降级', resolveCacheScope('both', 80) === 'both')
  check('resolveCacheScope：request/session 不受列宽影响',
    resolveCacheScope('request', 40) === 'request' && resolveCacheScope('session', 40) === 'session')
}

// ── 2. 归一化层 ─────────────────────────────────────────────────────────
{
  check('归一化：未知档位回落 both', normalizeStatusBar({ cacheScope: 'bogus' }).cacheScope === 'both')
  const off = normalizeStatusBar({ cache: false })
  check('cache:false 不吞掉 cacheScope 默认值',
    off.cache === false && off.cacheScope === 'both' && off.cacheScope === DEFAULT_STATUS_BAR.cacheScope)
  check('布尔循环不覆盖显式档位',
    normalizeStatusBar({ cache: false, cacheScope: 'request' }).cacheScope === 'request')
}

// ── 2b. 设置选项经归一化与配置解析后保留 ────────────────────────────────
{
  const { options } = SETTING_DEFINITIONS['statusBar.cacheScope']
  if (options.length === 0) throw new Error('statusBar.cacheScope declares no options to compare')
  for (const { value } of options) {
    const normalized = normalizeStatusBar({ cacheScope: value }).cacheScope
    check(`取值域互比：选项 '${value}' 被 normalizeStatusBar 原样接受`,
      normalized === value, `normalized=${normalized}`)
    const parsed = configValues(Config({ statusBar: { cacheScope: value } } as never)) as unknown as {
      statusBar: { cacheScope: string }
    }
    check(`Config 保留所选档位 '${value}'`, parsed.statusBar.cacheScope === value)
  }
}

// ── 3. 非法字符串不阻止配置加载 ─────────────────────────────────────────
{
  const parsed = configValues(Config({ statusBar: { cacheScope: 'bogus' } } as never)) as unknown as {
    statusBar: { cacheScope: string }
  }
  check('Config 把非法档位归一化而不是拒绝文档', parsed.statusBar.cacheScope === 'both', `scope=${parsed.statusBar.cacheScope}`)
}

// ── 4. 渲染层（真实 StatusLine + @xterm/headless）──────────────────────
const ROWS = 20

class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, cb: () => void): void { cb() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

const BASE_CHANNEL = {
  minimalUi: false,
  model: 'deepseek-v4-flash',
  provider: 'volcengine',
  agentId: 'abcdef0123456789',
  displayCwd: '~',
  cwd: '~',
  mode: { plan: false, sandbox: 'workspace-write', approval: 'on-request' },
  modeIndex: 0,
  contextWindow: 262_000,
  contextUsed: 30_000,
  contextSegments: {},
  contextBarEnabled: false,
  working: false,
  tpsSamples: [],
  activityFrames: [],
  backgroundJobs: [],
}

async function statusLines(
  cols: number,
  scope: string | undefined,
  tokens: Record<string, number>,
  lastUsage: Record<string, number> | undefined,
  wrapInPageMargin = false,
): Promise<string[]> {
  const term = new XTerm({ cols, rows: ROWS, scrollback: 20, allowProposedApi: true })
  activateModernEmojiWidths(term)
  const stdout = new Writable({
    write(chunk, _e, cb) { term.write(String(chunk), cb) },
  }) as unknown as NodeJS.WriteStream & { columns: number; rows: number; isTTY: boolean }
  stdout.columns = cols
  stdout.rows = ROWS
  stdout.isTTY = true
  const channel = {
    ...BASE_CHANNEL,
    tokens,
    lastUsage,
    statusBar: { cache: true, cacheScope: scope },
  }
  const footer = <StatusLine channel={channel as never} />
  // PageMargin 提供收窄后的 TerminalSizeContext，与真实 Chat 树一致。
  const instance = await render(wrapInPageMargin ? <PageMargin>{footer}</PageMargin> : footer, {
    stdout,
    stdin: new FakeStdin() as never,
    stderr: new FakeStderr() as never,
    exitOnCtrlC: false,
    patchConsole: false,
  })
  // 页脚上屏即断言：model 字段在每种缓存工况下都在，用它当上屏信号；
  // ctx 不能当信号——空 usage 时整段 ctx 读数本来就不渲染。
  const painted = await settled(() => screenHas(term, 'deepseek-v4-flash'))
  const lines = viewportLines(term, ROWS)
  instance.unmount()
  term.dispose()
  if (!painted) throw new Error(`status line never painted at ${cols} columns`)
  return lines
}

/** 命中的缓存字段本身（标签 + 读数），行内其它字段的 '/'（如 ctx 的
 *  `57k/262k`）不得被当成缓存分隔符。 */
function cacheField(lines: readonly string[]): string | undefined {
  for (const line of lines) {
    const match = /(?:缓存|cache) \S+/u.exec(line)
    if (match !== null) return match[0]
  }
  return undefined
}

{
  const both = cacheField(await statusLines(100, 'both', SESSION_TOKENS, REQUEST_USAGE))
  check('渲染 both@100 列 = 缓存 99.9%/85.6%', both === '缓存 99.9%/85.6%', `field=${both}`)

  i18n.setLang('en')
  try {
    const english = cacheField(await statusLines(100, 'both', SESSION_TOKENS, REQUEST_USAGE))
    check('英文环境 = cache 99.9%/85.6%', english === 'cache 99.9%/85.6%', `field=${english}`)
  } finally {
    i18n.setLang('zh')
  }

  const request = cacheField(await statusLines(100, 'request', SESSION_TOKENS, REQUEST_USAGE))
  check('渲染 request 档只有单值', request === '缓存 99.9%', `field=${request}`)

  const session = cacheField(await statusLines(100, 'session', SESSION_TOKENS, REQUEST_USAGE))
  check('渲染 session 档 = 85.6%', session === '缓存 85.6%', `field=${session}`)

  const narrow = cacheField(await statusLines(79, 'both', SESSION_TOKENS, REQUEST_USAGE))
  check('79 列 both 降级为累计单值', narrow === '缓存 85.6%', `field=${narrow}`)

  const edge = cacheField(await statusLines(80, 'both', SESSION_TOKENS, REQUEST_USAGE))
  check('80 列 both 仍带斜杠', edge === '缓存 99.9%/85.6%', `field=${edge}`)

  const empty = cacheField(await statusLines(100, 'both', { input: 0, output: 0 }, undefined))
  check('无 usage 且累计全零 → 缓存字段整段不渲染', empty === undefined, `field=${empty}`)

  const firstMiss = { input: 4_228, output: 15, cacheRead: 0, cacheWrite: 0 }
  const zeroHit = cacheField(await statusLines(100, 'request', firstMiss, firstMiss))
  check('首请求 0 命中仍渲染 0.0%', zeroHit === '缓存 0.0%', `field=${zeroHit}`)
}

// ── 4b. 真实树边界：PageMargin 收窄后的可用宽度 ────────────────────────
// normal 页边距左右各 2 列：终端 83/84 列分别给底栏 79/80 列。
{
  applyPageMargin('normal')
  const narrow = cacheField(await statusLines(83, 'both', SESSION_TOKENS, REQUEST_USAGE, true))
  check('真实树：终端 83 列（可用 79）只显示累计', narrow === '缓存 85.6%', `field=${narrow}`)

  const edge = cacheField(await statusLines(84, 'both', SESSION_TOKENS, REQUEST_USAGE, true))
  check('真实树：终端 84 列（可用 80）仍带斜杠', edge === '缓存 99.9%/85.6%', `field=${edge}`)

  // 终端 80 列在默认页边距下只有 76 可用列。
  const typical = cacheField(await statusLines(80, 'both', SESSION_TOKENS, REQUEST_USAGE, true))
  check('真实树：终端 80 列（可用 76）不是双值', typical === '缓存 85.6%', `field=${typical}`)
}

console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
