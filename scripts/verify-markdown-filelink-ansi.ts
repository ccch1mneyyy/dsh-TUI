/**
 * Markdown 文件链接 ANSI 完整性回归。
 *
 * renderCodeSpan 曾把【已上色的】路径代码段直接作为 content 传给
 * createHyperlink——其防注入消毒会把合法 `\x1b` 剥掉，SGR 参数文本
 * （`[38;2;…m` / `[39m`）原样上屏（浅色主题 permission `#3F6CC4` 场景）。
 * 回归断言：路径代码段输出要么带完整 `\x1b` 序列、要么无任何参数残片；
 * 样式化链接标签（加粗等）同样不得残留 `[1m` 等裸参数。
 *
 * Run: node --import tsx/esm scripts/verify-markdown-filelink-ansi.ts
 */

// supportsHyperlinks 在模块加载时缓存 stdout 探测结果；TERM_PROGRAM=kitty
// 走 wrapper 的附加终端名单，保证 OSC 8 路径被覆盖且不依赖运行环境。
process.env.TERM_PROGRAM = 'kitty'

const { default: chalk } = await import('chalk')
const { default: stripAnsi } = await import('strip-ansi')
const { applyMarkdown } = await import('../src/terminal-utils/markdown.js')
const { createHyperlink } = await import('../src/terminal-utils/hyperlink.js')
const React = await import('react')
const { Markdown } = await import('../src/components/Markdown.js')
const { StreamingMarkdown } = await import('../src/components/StreamingMarkdown.js')
const { renderToScreen } = await import('../src/ink/render-to-screen.js')
const { cellAtIndex } = await import('../src/ink/screen.js')
const { setActiveThemeName } = await import('../src/theme.js')
const { t } = await import('../src/i18n.js')

let failures = 0
let checks = 0
const check = (name: string, ok: boolean, detail = ''): void => {
  checks += 1
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === '' ? '' : `: ${detail}`}`)
}

const prevLevel = chalk.level
chalk.level = 3 // truecolor（38;2;r;g;b）；level 2 会把 rgb 降级成 256 色

try {
  // Ordinary slash-delimited prose must not acquire an OSC 8 file target.
  // Exercise the real Markdown text path, not just looksLikeFilePath.
  for (const text of ['working/idle/needs-input state,', '2024/01/15', '工作/空闲/等待输入']) {
    const prose = applyMarkdown(text)
    check(`正文不产生文件链接：${text}`, !prose.includes('dsh-file:'), JSON.stringify(prose))
  }
  const mixed = applyMarkdown('working/idle/needs-input state, see src/utils/fileTarget.ts')
  check(
    '正文误匹配被拒绝后仍识别后续真实路径',
    !mixed.includes('dsh-file:%2Fidle') && mixed.includes('dsh-file:src%2Futils%2FfileTarget.ts'),
    JSON.stringify(mixed),
  )
  const explicit = applyMarkdown('[working/idle/needs-input](file:///tmp/state)')
  check(
    '显式 Markdown 文件链接保留原目标且不嵌套自动链接',
    explicit.includes('file:///tmp/state') && !explicit.includes('dsh-file:'),
    JSON.stringify(explicit),
  )

  const boundedPath = 'src/' + 'a'.repeat(193) + '.ts'
  for (const [label, path, source] of [
    ['方括号目录', '[slug]/page.tsx', 'Edit [slug]/page.tsx now.'],
    ['圆括号目录', '(app)/page.tsx', 'Edit (app)/page.tsx now.'],
    ['赋值中的圆括号目录', './app/(admin)', 'DIR=./app/(admin)'],
    ['满长度路径和闭括号', boundedPath, `See ${boundedPath})`],
  ] as const) {
    for (const [name, Component] of [['Markdown', Markdown], ['StreamingMarkdown', StreamingMarkdown]] as const) {
      const { screen, height } = renderToScreen(React.createElement(Component, { children: source, cacheTokens: false }), 80)
      const cells = Array.from({ length: 80 * height }, (_, index) => cellAtIndex(screen, index))
      const linked = cells.filter(cell => cell.hyperlink !== undefined)
      check(`${name} ${label} 保留完整正文`,
        cells.map(cell => cell.char).join('').replace(/\s/gu, '') === source.replace(/\s/gu, ''))
      check(`${name} ${label} 的可点击文字和目标保留完整路径`,
        linked.length > 0 && linked.every(cell => cell.hyperlink === 'dsh-file:' + encodeURIComponent(path)) &&
          linked.map(cell => cell.char).join('') === path)
    }
  }

  const source = 'working/idle/needs-input state,\n\nsrc/utils/fileTarget.ts'
  for (const [name, Component] of [['Markdown', Markdown], ['StreamingMarkdown', StreamingMarkdown]] as const) {
    for (const width of [24, 80]) {
      const { screen, height } = renderToScreen(React.createElement(Component, { children: source }), width)
      const cells = Array.from({ length: width * height }, (_, index) => cellAtIndex(screen, index))
      const linked = cells.filter(cell => cell.hyperlink !== undefined)
      check(
        `${name} ${width} 列屏幕保留完整正文`,
        cells.map(cell => cell.char).join('').replace(/\s/gu, '') === source.replace(/\s/gu, ''),
      )
      check(
        `${name} ${width} 列屏幕仅真实路径可点击`,
        linked.length > 0 &&
          linked.every(cell => cell.hyperlink === 'dsh-file:src%2Futils%2FfileTarget.ts') &&
          linked.map(cell => cell.char).join('') === 'src/utils/fileTarget.ts',
      )
      if (Component === Markdown && width === 80) {
        const rows = Array.from({ length: height }, (_, row) =>
          cells.slice(row * width, (row + 1) * width).map(cell => cell.char).join('').trimEnd(),
        )
        console.log(`Rendered screen (${width} columns):\n${rows.join('\n')}`)
      }
    }
  }

  // ── renderCodeSpan 端到端：路径内联代码 ─────────────────────────────
  const out = applyMarkdown('看 `src/dsh-adapter/plugin.ts` 这个文件')
  const bareSgr = (out.match(/\[38;2;/g) ?? []).length
  const escSgr = (out.match(/\u001b\[38;2;/g) ?? []).length
  check(
    '路径代码段不残留裸 SGR 参数文本（每个 [38;2; 都必须带 ESC 前缀）',
    bareSgr === escSgr,
    JSON.stringify(out),
  )
  check(
    '路径代码段保留完整真彩色 ESC 序列',
    out.includes('\u001b[38;2;') && out.includes('src/dsh-adapter/plugin.ts\u001b[39m'),
    JSON.stringify(out),
  )
  check(
    '路径代码段带 OSC 8 超链接（kitty 环境）',
    out.includes('\u001b]8;;dsh-file:'),
    JSON.stringify(out),
  )

  // ── renderLink：带样式的链接标签 ───────────────────────────────────
  const linkOut = applyMarkdown('去 [**加粗链接**](https://example.com/x) 看看')
  check(
    '样式化链接标签不残留 [1m/[22m 裸参数',
    !linkOut.includes('[1m') && !linkOut.includes('[22m'),
    JSON.stringify(linkOut),
  )

  // ── createHyperlink 直接契约 ────────────────────────────────────────
  const paint = (text: string): string => `\u001b[38;2;63;108;196m${text}\u001b[39m`
  const withPainted = createHyperlink('dsh-file:///x', paint('src/dsh-adapter/plugin.ts'), {
    supportsHyperlinks: true,
    style: (text: string) => text,
  })
  check(
    '已上色 content 被完整消毒：SGR 序列全剥、仅剩 OSC 8 包裹与纯文本',
    !withPainted.includes('\u001b[38;') &&
      !withPainted.includes('[38;2;') &&
      withPainted.includes('src/dsh-adapter/plugin.ts'),
    JSON.stringify(withPainted),
  )
  const withStyle = createHyperlink('dsh-file:///x', 'src/dsh-adapter/plugin.ts', {
    supportsHyperlinks: true,
    style: paint,
  })
  check(
    'style 回调在消毒后上色：ESC 完整、OSC 8 包裹',
    withStyle.includes(
      '\u001b]8;;dsh-file:///x\u0007\u001b[38;2;63;108;196msrc/dsh-adapter/plugin.ts\u001b[39m\u001b]8;;\u0007',
    ),
    JSON.stringify(withStyle),
  )

  // ── 默认链接色跟随主题 accent（不再是固定 ANSI 蓝）──────────────────
  setActiveThemeName('light')
  const themedLink = createHyperlink('https://example.com/x', 'example', {
    supportsHyperlinks: true,
  })
  check(
    '默认链接色取主题 accent（light = #3F6CC4）',
    themedLink.includes('\u001b[38;2;63;108;196mexample\u001b[39m'),
    JSON.stringify(themedLink),
  )
  check(
    '默认链接仍带成对 OSC 8 包裹、不再固定 34m 蓝',
    themedLink.startsWith('\u001b]8;;https://example.com/x\u0007') &&
      themedLink.endsWith('\u001b]8;;\u0007') &&
      !themedLink.includes('\u001b[34m'),
    JSON.stringify(themedLink),
  )
  setActiveThemeName('dark-ansi')
  const ansiLink = createHyperlink('https://example.com/x', 'example', {
    supportsHyperlinks: true,
  })
  check(
    'ANSI 主题的链接色退回 16 色（accent = ansi:blueBright）',
    ansiLink.includes('\u001b[94mexample\u001b[39m'),
    JSON.stringify(ansiLink),
  )

  // ── 折行不丢色 ──────────────────────────────────────────────────────
  // 代码注释与 docs/themes.md 曾把「真彩链接折行处丢色」写成已知取舍；实测
  // wrap-ansi 10 在续行重发 SGR 并补齐 OSC 8，取舍不成立。这里钉住
  // 渲染器真正使用的折行入口（wrap 样式 = trim:false + hard:true）。
  setActiveThemeName('dark')
  const { wrapAnsi } = await import('../src/ink/wrapAnsi.js')
  const longLink = createHyperlink(
    'https://example.com/x',
    'dsh-tui-theme-plugin-link-label',
    { supportsHyperlinks: true },
  )
  const wrappedLink = wrapAnsi(longLink, 14, { trim: false, hard: true }).split('\n')
  check(
    '真彩链接折行后每一条续行仍带 accent SGR 与 OSC 8 打开序列',
    wrappedLink.length > 1 &&
      wrappedLink.slice(1).every(line =>
        line.includes('\u001b[38;2;125;161;222m') &&
        line.includes('\u001b]8;;https://example.com/x\u0007')),
    JSON.stringify(wrappedLink),
  )

  // #1839: these uncached Markdown inputs used to spend seconds in the
  // file-span regex, even though none can produce a file link. Keep the
  // CPU guard generous for shared CI; it is not a frame-latency claim.
  for (const [name, source] of [
    ['no separator', 'a'.repeat(100_000)],
    ['late separator', 'a'.repeat(99_999) + '/'],
    ['many separators', 'abc/def/'.repeat(12_500)],
    ['overlong file prefix', 'src/a.ts' + 'a'.repeat(100_000)],
  ] as const) {
    const started = performance.now()
    const ansi = applyMarkdown(source)
    const durationMs = performance.now() - started
    check(`长文本 ${name} 保留全文`, stripAnsi(ansi) === source)
    check(`长文本 ${name} 不产生部分文件链接`, !ansi.includes('dsh-file:'))
    check(`长文本 ${name} 在1秒内完成格式化`, durationMs < 1_000, `${durationMs.toFixed(3)}ms`)
    console.log(JSON.stringify({ case: name, characters: source.length, durationMs }))
  }
  const longSource = 'a'.repeat(99_999) + '/'
  for (const [name, Component] of [['Markdown', Markdown], ['StreamingMarkdown', StreamingMarkdown]] as const) {
    const started = performance.now()
    const { screen, height } = renderToScreen(React.createElement(Component, { children: longSource, cacheTokens: false }), 80)
    const durationMs = performance.now() - started
    const cells = Array.from({ length: 80 * height }, (_, index) => cellAtIndex(screen, index))
    const painted = cells.map(cell => cell.char).join('').trimEnd()
    if (Component === Markdown) {
      check('Markdown 100k 屏幕保留完整正文', painted === longSource)
    } else {
      check('StreamingMarkdown 保留既有截尾提示和完整末尾',
        painted.replace(/\s+/gu, ' ').includes(t('streaming-folded', { count: longSource.length - 3584 })) &&
          painted.endsWith(longSource.slice(-3584)))
    }
    check(`${name} 100k 屏幕不产生部分文件链接`, cells.every(cell => cell.hyperlink === undefined))
    console.log(JSON.stringify({ case: `${name}-100k-screen`, characters: longSource.length, durationMs, rows: height }))
  }
} finally {
  chalk.level = prevLevel
}

console.log(`${checks - failures}/${checks} checks passed`)
if (failures > 0) process.exit(1)
