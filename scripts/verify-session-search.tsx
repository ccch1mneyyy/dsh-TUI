/**
 * verify-session-search — workspace-scoped full-text session search (PR 2 / #2311).
 *
 * Covers the three layers that must agree:
 *   1. sanitization + display-width clipping (ANSI/control injection, remapped
 *      highlight offsets, CJK/emoji/surrogate safety, centred first highlight);
 *   2. the DSH adapter (`ctx.sessionSearch`): fixed workspace scope, never
 *      global, empty-scope empty result, streaming matches + done, controlled
 *      provider errors, caller/owner abort linking, DSH-only capability mount;
 *   3. the real `SessionSupervisor` over a stub channel: 0-latency local
 *      metadata filter, debounced content search, batch merge/dedupe,
 *      body-only supplemental rows (visibility + occupancy guarded), workspace
 *      switch/query/Esc cancellation and stale-result isolation, indexing/error
 *      indicators, legacy/non-DSH degradation, and 60-column inline/fullscreen
 *      row rendering (real xterm screen text).
 *
 * Run: node --import tsx/esm scripts/verify-session-search.tsx
 * Add `--capture` to print the 60-column rendered frame used in the PR body.
 */
import './lib/fake-home.mjs'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'

process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

const CAPTURE = process.argv.includes('--capture')
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-session-search-'))
const fakeHome = process.env.HOME ?? sandbox
const alphaDir = join(sandbox, 'alpha')
const betaDir = join(sandbox, 'beta')
const gammaDir = join(sandbox, 'gamma')
for (const dir of [alphaDir, betaDir, gammaDir]) mkdirSync(dir)

const [
  React,
  xterm,
  ui,
  { SessionSupervisor },
  { SessionListRow },
  { clipHighlightedSnippet },
  { sanitizeHighlightedSnippet },
  { createSessionContentSearch, SESSION_CONTENT_SEARCH_FIELDS, SESSION_CONTENT_SEARCH_LIMIT },
  { createChannel },
  { mountChannelUi },
  { createStartingSession },
  { createDshSession },
  { createChannelUi, createChannelUiLease },
  { CONTENT_SEARCH_MAX_RETRIES, contentSearchRetryDelay, contentSearchShouldRetry, contentSearchWorkspacePaths, hiddenContentSearchSessionIds, sameContentSearchWorkspacePath },
  { renderToScreen },
  { cellAtIndex },
  { stringWidth },
  { t, setLang },
  { findText, settled, sleep, viewportLines },
] = await Promise.all([
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/screens/SessionSupervisor.js'),
  import('../src/components/sessions/SessionListRow.js'),
  import('../src/sessions/format.js'),
  import('../src/channel/sanitize.js'),
  import('../src/dsh-adapter/channel/session-search.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/dsh-adapter/channel-ui.js'),
  import('../src/agent/starting-session.js'),
  import('../src/dsh-adapter/backend/session.js'),
  import('../src/adapter/channel/ui.js'),
  import('../src/screens/sessionSupervisor/model.js'),
  import('../src/ink/render-to-screen.js'),
  import('../src/ink/screen.js'),
  import('../src/ink/stringWidth.js'),
  import('../src/i18n.js'),
  import('./lib/term-test.mjs'),
])
const { Terminal: XTerm } = xterm
const { render, ThemeProvider, AlternateScreen } = ui

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`ok   ${name}`)
  else {
    failures++
    console.error(`FAIL ${name}${detail === '' ? '' : `\n      ${detail}`}`)
  }
}

// ── 1. sanitize + display-width clipping ──────────────────────────────────

{
  const raw = 'pre \u001b[32mhi\u001b[0m \u001b]0;title\u0007match\u001b[1m tail\u0001\nnext'
  const rawStart = raw.indexOf('match')
  const clean = sanitizeHighlightedSnippet(raw, [{ start: rawStart, end: rawStart + 5 }])
  check('sanitize: ANSI/OSC/controls stripped and whitespace folded', clean.text === 'pre hi match tail next' && !/[\u001b\x00-\u001f\u007f-\u009f]/u.test(clean.text), JSON.stringify(clean))
  check(
    'sanitize: highlight offsets remapped onto the sanitized text',
    clean.highlights.length === 1 && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === 'match',
    JSON.stringify(clean),
  )
}
{
  const raw = 'alpha \u001b[31mbeta\u001b[0m gamma'
  const start = raw.indexOf('\u001b[')
  const end = raw.indexOf(' gamma')
  const clean = sanitizeHighlightedSnippet(raw, [{ start, end }])
  check(
    'sanitize: a highlight spanning an ANSI sequence still covers visible text',
    clean.text === 'alpha beta gamma' && clean.highlights.length === 1
      && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === 'beta',
    JSON.stringify(clean),
  )
}
{
  const raw = 'a\n\t  b 😀 目标'
  const start = raw.indexOf('目标')
  const clean = sanitizeHighlightedSnippet(raw, [{ start, end: start + 2 }])
  check(
    'sanitize: collapsed whitespace and emoji keep the highlight aligned',
    clean.text === 'a b 😀 目标' && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === '目标',
    JSON.stringify(clean),
  )
}
{
  const raw = 'foo \u001b[31m bar'
  const clean = sanitizeHighlightedSnippet(raw, [{ start: 4, end: 9 }])
  check('sanitize: a highlight covering only removed ANSI drops out', clean.text === 'foo bar' && clean.highlights.length === 0, JSON.stringify(clean))
}
{
  const raw = '\u202Ematch\u202C rest'
  const rawStart = raw.indexOf('match')
  const clean = sanitizeHighlightedSnippet(raw, [{ start: rawStart, end: rawStart + 5 }])
  check(
    'sanitize: bidi controls are stripped and offsets remain valid',
    clean.text === 'match rest' && clean.highlights.length === 1
      && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === 'match',
    JSON.stringify(clean),
  )
}
{
  const clean = sanitizeHighlightedSnippet('abcdef', [{ start: 4, end: 99 }, { start: -3, end: 3 }, { start: 2, end: 5 }])
  check('sanitize: clamped and overlapping highlight ranges merge', clean.text === 'abcdef' && clean.highlights.length === 1 && clean.highlights[0]!.start === 0 && clean.highlights[0]!.end === 6, JSON.stringify(clean))
}
{
  // Reviewer protocol edge: ST-terminated OSC followed by a BEL-terminated
  // OSC must stop at its own ST and preserve the visible marker between them.
  const raw = 'before \u001b]0;title\u001b\\ visible word \u001b]8;;https://example.com\u0007 after'
  const clean = sanitizeHighlightedSnippet(raw, [])
  check('sanitize: OSC-ST stops before a later BEL-OSC and keeps visible text', clean.text === 'before visible word after', JSON.stringify(clean))
}
{
  const raw = 'alpha \u001b]0;title\u001b\\ keep me \u0007 tail'
  const start = raw.indexOf('keep me')
  const clean = sanitizeHighlightedSnippet(raw, [{ start, end: start + 'keep me'.length }])
  check(
    'sanitize: ST+BEL mixed control run keeps marker and remapped highlight',
    clean.text === 'alpha keep me tail' && clean.highlights.length === 1
      && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === 'keep me',
    JSON.stringify(clean),
  )
}
{
  // A highlight that only covers a control/whitespace run must not paint a
  // blank cell after collapsing.
  const clean = sanitizeHighlightedSnippet('ab\u0001cd', [{ start: 2, end: 3 }])
  check(
    'sanitize: control-only highlight collapses out instead of highlighting a space',
    clean.text === 'ab cd' && clean.highlights.every(span => clean.text.slice(span.start, span.end).trim() !== ''),
    JSON.stringify(clean),
  )
}
{
  const clean = sanitizeHighlightedSnippet('x😀y', [{ start: 2, end: 3 }])
  check(
    'sanitize: a highlight splitting a surrogate pair cannot split the scalar',
    clean.text === 'x😀y' && clean.highlights.length <= 1
      && clean.highlights.every(span => clean.text.slice(0, span.start).isWellFormed() && clean.text.slice(span.end).isWellFormed()),
    JSON.stringify(clean),
  )
}
for (const [label, char] of [
  ['ALM U+061C', '\u061C'],
  ['MVS U+180E', '\u180E'],
  ['SHY U+00AD', '\u00AD'],
  ['ZWSP U+200B', '\u200B'],
  ['RLO U+202E', '\u202E'],
  ['tag U+E0001', '\u{E0001}'],
] as const) {
  const clean = sanitizeHighlightedSnippet(`a${char}b`, [{ start: 1, end: 1 + char.length }])
  check(`sanitize: invisible ${label} removed and offsets stay valid`, clean.text === 'ab' && clean.highlights.every(span => clean.text.slice(span.start, span.end).trim() !== ''), JSON.stringify(clean))
}
{
  const raw = 'AA \u001b[31mBB\u001b[0m  CC \u001b]0;t\u0007DD'
  const bStart = raw.indexOf('BB')
  const clean = sanitizeHighlightedSnippet(raw, [{ start: bStart, end: bStart + 2 }])
  check('sanitize: highlight mapping over known substring survives repeated strips', clean.highlights.length === 1 && clean.text.slice(clean.highlights[0]!.start, clean.highlights[0]!.end) === 'BB', JSON.stringify(clean))
  const raw2 = 'A   B   C'
  const bAt = raw2.indexOf('B')
  const cAt = raw2.indexOf('C')
  const clean2 = sanitizeHighlightedSnippet(raw2, [{ start: bAt, end: cAt + 1 }])
  check('sanitize: range across collapsed spaces maps to one visible phrase', clean2.text === 'A B C' && clean2.highlights.length === 1 && clean2.text.slice(clean2.highlights[0]!.start, clean2.highlights[0]!.end) === 'B C', JSON.stringify(clean2))
}

{
  const text = 'prefix 中文 目标词 suffix 结尾 more text here 目标词 end'
  const start = text.indexOf('目标词')
  const joinedOf = (segments: readonly { text: string }[]): string => segments.map(segment => segment.text).join('')
  const clipped = clipHighlightedSnippet(text, [{ start, end: start + 3 }], 8)
  const joined = joinedOf(clipped.segments)
  check(
    'clip: narrow budget centres the first highlight with ellipses',
    clipped.width <= 8 && joined.startsWith('…') && joined.endsWith('…') && joined.includes('目标词')
      && clipped.segments.filter(segment => segment.highlighted).map(segment => segment.text).join('') === '目标词',
    JSON.stringify(clipped),
  )
  check('clip: reported width equals display width and stays within budget', clipped.width === stringWidth(joined) && clipped.width <= 8)
  const exact = clipHighlightedSnippet('exact text', [{ start: 6, end: 10 }], 10)
  check('clip: exact fit keeps the whole snippet without ellipsis', joinedOf(exact.segments) === 'exact text' && exact.width === 10, JSON.stringify(exact))
  const noHighlight = clipHighlightedSnippet('abcdefghijklmnopqrstuvwxyz', [], 8)
  check('clip: no highlight falls back to leading truncation', joinedOf(noHighlight.segments) === 'abcdefg…' && noHighlight.width === 8, JSON.stringify(noHighlight))
  for (const budget of [0, 1, 2, 3, 4, 5, 6, 12, 20, 60]) {
    const result = clipHighlightedSnippet(text, [{ start, end: start + 3 }], budget)
    const value = joinedOf(result.segments)
    check(`clip: width ${budget} stays in budget and well-formed`, result.width <= budget && value.isWellFormed(), `${result.width} ${JSON.stringify(value)}`)
  }
}
{
  const text = '😀🎉 before 🚀 target 👨‍👩‍👧‍👦 after'
  const rocket = text.indexOf('🚀')
  for (const budget of [2, 4, 6, 8, 12, 20]) {
    const result = clipHighlightedSnippet(text, [{ start: rocket, end: rocket + 2 }], budget)
    const joined = result.segments.map(segment => segment.text).join('')
    const familyIntact = !joined.includes('👨‍') || joined.includes('👨‍👩‍👧‍👦')
    check(
      `clip: emoji/ZWJ budget ${budget} never splits a cluster`,
      result.width <= budget && joined.isWellFormed() && familyIntact && joined.includes('🚀'),
      `${result.width} ${JSON.stringify(joined)}`,
    )
  }
  const family = text.indexOf('👨‍👩‍👧‍👦')
  const focused = clipHighlightedSnippet(text, [{ start: family, end: family + '👨‍👩‍👧‍👦'.length }], 8)
  const focusedText = focused.segments.map(segment => segment.text).join('')
  check(
    'clip: a highlighted ZWJ family stays one grapheme',
    focusedText.includes('👨‍👩‍👧‍👦') && focused.segments.some(segment => segment.highlighted && segment.text.includes('👨‍👩‍👧‍👦')),
    JSON.stringify(focused),
  )
}
{
  // Reviewer fuzz: grapheme-safe clipping and sanitization must keep width,
  // well-formedness and control-free output for every random combination.
  const rng = (seed: number): (() => number) => {
    let state = seed >>> 0
    return () => {
      state = (state * 1664525 + 1013904223) >>> 0
      return state / 0x100000000
    }
  }
  const pieces = ['a', 'Z', ' ', '中', '文', '😀', '🚀', '👨‍👩‍👧‍👦', 'e\u0301', '👩🏽‍💻', '…', '\u001b[31m', '\u001b]0;t\u001b\\', '\u202E', '\u200D', '\u200C', '\u061C']
  const rand = rng(42)
  let fuzzOk = true
  let fuzzDetail = ''
  for (let iter = 0; iter < 1000 && fuzzOk; iter++) {
    let raw = ''
    const n = Math.floor(rand() * 30)
    for (let i = 0; i < n; i++) raw += pieces[Math.floor(rand() * pieces.length)]!
    const highlights: { start: number; end: number }[] = []
    for (let h = 0; h < Math.floor(rand() * 4); h++) {
      const start = Math.floor(rand() * (raw.length + 1))
      const end = start + Math.floor(rand() * (raw.length - start + 1))
      highlights.push({ start, end })
    }
    const budget = Math.floor(rand() * 30)
    try {
      const clipped = clipHighlightedSnippet(raw, highlights, budget)
      const joined = clipped.segments.map(segment => segment.text).join('')
      if (clipped.width > budget || clipped.width !== stringWidth(joined) || !joined.isWellFormed()
        || /[\x00-\x1f\x7f-\x9f]/u.test(joined) || joined.includes('\u202E') || joined.includes('\u061C')) {
        fuzzOk = false
        fuzzDetail = JSON.stringify({ iter, raw, highlights, budget, clipped, joined })
      }
    } catch (error) {
      fuzzOk = false
      fuzzDetail = JSON.stringify({ iter, raw, highlights, budget, error: String(error) })
    }
  }
  check('clip: 1000-case fuzz keeps budget/width/well-formed/control invariants', fuzzOk, fuzzDetail)
}
for (const weird of [NaN, -Infinity, Infinity, -1, 1.5]) {
  let result: ReturnType<typeof clipHighlightedSnippet> | undefined
  let threw = false
  try {
    result = clipHighlightedSnippet('abcdef', [{ start: 1, end: 3 }], weird)
  } catch {
    threw = true
  }
  const joined = result?.segments.map(segment => segment.text).join('') ?? ''
  check(
    `clip: maxCells=${String(weird)} stays finite, non-throwing and within bounds`,
    !threw && result !== undefined && Number.isFinite(result.width) && result.width >= 0
      && (weird <= 0 ? result.width <= 1 : true) && stringWidth(joined) === result.width,
    JSON.stringify({ weird, result, joined }),
  )
}

// Row rendering: a match swaps only the secondary line, so the row stays two
// lines and the list's window arithmetic (`SESSION_ROW_LINES`) cannot drift.
{
  const NOW = Date.now()
  const rowSession = {
    id: 'row', kind: { kind: 'root' as const }, title: { text: 'a session with a long enough title', source: 'prompt' as const },
    cwd: '/tmp/work', createdAt: NOW - 60_000, updatedAt: NOW - 30_000, bytes: 2048,
    hasPrompt: true, agentPreset: undefined, model: undefined, label: undefined, branch: 'main', childCount: 0,
  }
  const snippet = '前文 目标词 😀 长片段内容继续延伸用于验证裁剪与高亮定位 后面还有更多文字'
  const raw = `\u001b[31m${snippet}\u001b[0m`
  const start = raw.indexOf('目标词')
  const match = { field: 'response' as const, snippet: raw, highlights: [{ start, end: start + 3 }] }
  const readRows = (rendered: ReturnType<typeof renderToScreen>, width: number): string[] =>
    Array.from({ length: rendered.height }, (_, row) => {
      let line = ''
      for (let col = 0; col < width; col++) line += cellAtIndex(rendered.screen, row * width + col).char
      return line.trimEnd()
    })
  for (const width of [60, 40, 20]) {
    const rendered = renderToScreen(
      <SessionListRow session={rowSession} width={width} depth={0} focused={false} pinned={false} now={NOW} match={match} />,
      width,
    )
    const rows = readRows(rendered, width)
    const joined = rows.join('\n')
    check(`row ${width} cols: match keeps the two-line height`, rendered.height === 2, `height=${rendered.height}\n${joined}`)
    check(
      `row ${width} cols: match shows label + sanitized snippet without raw ANSI/control residue`,
      joined.includes('[Reply]') && joined.includes('目标词') && !joined.includes('[31m')
        && rows.every(row => !/[\u001b\x00-\u001f]/u.test(row))
        && rows.every(row => stringWidth(row) <= width),
      joined,
    )
  }
  setLang('zh')
  const zhRows = readRows(renderToScreen(
    <SessionListRow session={rowSession} width={60} depth={0} focused={false} pinned={false} now={NOW} match={match} />,
    60,
  ), 60)
  check('row zh: field label is localized', zhRows.join('\n').includes('[回复]') && zhRows.join('\n').includes('目标词'), zhRows.join('\n'))
  setLang('en')
}

// ── 2. DSH adapter + channel capability wiring ─────────────────────────────

function ownerFixture() {
  const controller = new AbortController()
  return {
    controller,
    owner: { current: () => !controller.signal.aborted, signal: controller.signal },
  }
}

const ctxWithSearch = (service: unknown, extra: Readonly<Record<string, unknown>> = {}): never =>
  ({ get: (name: string) => (name === 'sessionSearch' ? service : extra[name]) } as never)

{
  interface CapturedQuery {
    readonly query: string
    readonly scope: { readonly kind: string; readonly paths: readonly string[] }
    readonly fields: readonly string[]
    readonly limit: number
    readonly origins: readonly (string | null)[]
    readonly excludeSessionIds?: readonly string[]
  }
  interface CapturedOptions {
    readonly signal?: AbortSignal
    readonly preferContentExcerpt?: boolean
    readonly continuation?: boolean
  }
  const calls: { query: CapturedQuery; options?: CapturedOptions }[] = []
  const service = {
    capabilities: () => ({ enabled: true, indexedFields: [...SESSION_CONTENT_SEARCH_FIELDS], maxLimit: 100 }),
    async *stream(query: CapturedQuery, options?: CapturedOptions) {
      calls.push({ query, options })
      const rawSnippet = 'raw \u001b[31mneedle\u001b[0m tail'
      const needleAt = rawSnippet.indexOf('needle')
      yield {
        type: 'matches',
        items: [
          {
            sessionId: 's-1', title: 'one', cwd: '/w/a', createdAt: 10,
            match: { field: 'response', seq: 1, time: 10, snippet: rawSnippet, highlights: [{ start: needleAt, end: needleAt + 6 }] },
          },
          { sessionId: 's-2', createdAt: 11, match: { field: 'tool-call', snippet: 'call', highlights: [] } },
          { sessionId: 'malformed', createdAt: 12, match: { field: 'not-a-field', snippet: 'x', highlights: [] } },
        ],
      }
      yield { type: 'matches', items: [{ sessionId: 's-3', createdAt: 12, match: { field: 'thinking', snippet: 'think', highlights: [{ start: 0, end: 5 }] } }] }
      yield { type: 'unknown-frame', payload: true }
      yield { type: 'done', hasMore: true, complete: false, progress: { state: 'indexing' } }
    },
  }
  const { controller, owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(service, { workspaceRegistry: { archivedSessionIds: ['archived-1'] } }), owner)
  check('adapter: an enabled provider reports available', bridge.available === true)
  const batches: unknown[][] = []
  const result = await bridge.search({ query: '  needle  ', workspacePaths: ['/w/a'], excludeSessionIds: ['hidden-local', '', 'hidden-local'] }, batch => batches.push([...batch]), controller.signal)
  check(
    'adapter: scope is fixed to the requested workspace, never global',
    calls.length === 1 && calls[0]!.query.scope.kind === 'workspace'
      && calls[0]!.query.scope.paths.length === 1 && calls[0]!.query.scope.paths[0] === '/w/a',
    JSON.stringify(calls[0]?.query),
  )
  check('adapter: query is trimmed and requests all six canonical fields', calls[0]!.query.query === 'needle' && JSON.stringify(calls[0]!.query.fields) === JSON.stringify(SESSION_CONTENT_SEARCH_FIELDS))
  check(
    'adapter: passes explicit Web-window limit, closed-origin filter and preferContentExcerpt',
    calls[0]!.query.limit === SESSION_CONTENT_SEARCH_LIMIT && SESSION_CONTENT_SEARCH_LIMIT === 20
      && JSON.stringify(calls[0]!.query.origins) === JSON.stringify([null, 'rewind', 'side'])
      && calls[0]!.options?.preferContentExcerpt === true && calls[0]!.options?.continuation === undefined,
    JSON.stringify(calls[0]),
  )
  check(
    'adapter: locally hidden and registry-archived ids are excluded before ranking',
    JSON.stringify(calls[0]!.query.excludeSessionIds) === JSON.stringify(['hidden-local', 'archived-1']),
    JSON.stringify(calls[0]!.query.excludeSessionIds),
  )
  check('adapter: caller signal is passed through the linked signal', calls[0]!.options?.signal !== undefined && calls[0]!.options?.signal.aborted === false)
  check('adapter: matches batches stream through onBatch', batches.length === 2 && (batches[0] as unknown[]).length === 2 && (batches[1] as unknown[]).length === 1, JSON.stringify(batches))
  const first = (batches[0] as { sessionId: string; match: { snippet: string; highlights: { start: number; end: number }[] } }[])[0]!
  check(
    'adapter: snippet is sanitized and highlight offset remapped before the UI',
    first.sessionId === 's-1' && first.match.snippet === 'raw needle tail'
      && first.match.snippet.slice(first.match.highlights[0]!.start, first.match.highlights[0]!.end) === 'needle',
    JSON.stringify(first),
  )
  check(
    'adapter: unknown frames are ignored, done ends the stream and indexing progress is exposed',
    result.complete === false && result.hasMore === true && result.error === undefined
      && result.progress?.state === 'indexing',
    JSON.stringify(result),
  )
}
{
  // Protocol-level done/progress matrix, continuation option and maxLimit clamp.
  interface CapturedQuery {
    readonly query: string
    readonly limit: number
    readonly excludeSessionIds?: readonly string[]
  }
  interface CapturedOptions {
    readonly preferContentExcerpt?: boolean
    readonly continuation?: boolean
  }
  const frames = [
    { type: 'done', hasMore: true, complete: false, progress: { state: 'indexing', counts: { indexed: 1, total: 5 } } },
    { type: 'done', hasMore: false, complete: false, progress: { state: 'settled' } },
    { type: 'done', hasMore: false, complete: false, progress: { state: 'failed' } },
    { type: 'done', hasMore: false, complete: false },
    { type: 'done', hasMore: false, complete: true },
  ]
  const calls: { query: CapturedQuery; options?: CapturedOptions }[] = []
  const service = {
    capabilities: () => ({ enabled: true, maxLimit: 5 }),
    async *stream(query: CapturedQuery, options?: CapturedOptions) {
      calls.push({ query, options })
      yield frames[calls.length - 1]
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(service), owner)
  const indexing = await bridge.search({ query: 'needle', workspacePaths: ['/w/a'], continuation: true }, () => {})
  check(
    'adapter: indexing progress keeps hasMore/counts and retry sends continuation:true with clamped limit',
    calls[0]?.query.limit === 5 && calls[0]?.options?.continuation === true
      && calls[0]?.options?.preferContentExcerpt === true
      && indexing.progress?.state === 'indexing' && indexing.progress.counts?.indexed === 1
      && indexing.progress.counts.total === 5 && indexing.hasMore === true && indexing.error === undefined,
    JSON.stringify({ call: calls[0], indexing }),
  )
  const settled = await bridge.search({ query: 'needle', workspacePaths: ['/w/a'], continuation: true }, () => {})
  check('adapter: progress settled completes without error and marks coverage settled', settled.progress?.state === 'settled' && settled.error === undefined && settled.complete === false, JSON.stringify(settled))
  const failed = await bridge.search({ query: 'needle', workspacePaths: ['/w/a'], continuation: true }, () => {})
  check(
    'adapter: progress failed becomes the localized controlled index error',
    failed.progress?.state === 'failed' && failed.error === t('session-search-index-failed'),
    JSON.stringify(failed),
  )
  const noProgress = await bridge.search({ query: 'needle', workspacePaths: ['/w/a'], continuation: true }, () => {})
  check('adapter: done without progress stays supported and non-retryable', noProgress.progress === undefined && noProgress.error === undefined && noProgress.complete === false, JSON.stringify(noProgress))
  const complete = await bridge.search({ query: 'needle', workspacePaths: ['/w/a'], continuation: true }, () => {})
  check('adapter: complete done frame reports complete coverage', complete.complete === true && complete.hasMore === false && complete.error === undefined, JSON.stringify(complete))
  check('adapter: retries pass continuation:true on every retry attempt', calls.slice(0, 5).every(call => call.options?.continuation === true && call.options?.preferContentExcerpt === true))
}
{
  let streamCalls = 0
  const service = {
    capabilities: () => ({ enabled: true }),
    async *stream() {
      streamCalls += 1
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(service), owner)
  const empty = await bridge.search({ query: 'x', workspacePaths: [] }, () => {})
  const blank = await bridge.search({ query: 'x', workspacePaths: [''] }, () => {})
  const emptyQuery = await bridge.search({ query: '   ', workspacePaths: ['/w/a'] }, () => {})
  check(
    'adapter: empty workspacePaths/query return empty results without touching the provider',
    streamCalls === 0 && empty.complete && blank.complete && emptyQuery.complete && empty.error === undefined,
    JSON.stringify({ streamCalls, empty, blank, emptyQuery }),
  )
}
{
  const makeErrorService = (error: unknown, yieldBefore = false) => ({
    capabilities: () => ({ enabled: true }),
    async *stream() {
      if (yieldBefore) yield { type: 'matches', items: [{ sessionId: 'partial', match: { field: 'prompt', snippet: 'partial hit', highlights: [] } }] }
      throw error
    },
  })
  const { owner } = ownerFixture()
  const partialBatches: string[][] = []
  const indexFailure = await createSessionContentSearch(ctxWithSearch(makeErrorService({ code: 'SESSION_SEARCH_INDEX_FAILED', message: 'index disk full' }, true)), owner)
    .search({ query: 'q', workspacePaths: ['/w/a'] }, batch => partialBatches.push(batch.map(hit => hit.sessionId)))
  check(
    'adapter: SESSION_SEARCH_INDEX_FAILED becomes a controlled error with partial hits kept',
    indexFailure.error !== undefined && indexFailure.error.includes('index disk full') && partialBatches.length === 1,
    JSON.stringify({ indexFailure, partialBatches }),
  )
  const disabled = await createSessionContentSearch(ctxWithSearch(makeErrorService({ code: 'SESSION_SEARCH_DISABLED', message: 'off' })), owner)
    .search({ query: 'q', workspacePaths: ['/w/a'] }, () => {})
  check('adapter: SESSION_SEARCH_DISABLED returns the localized unavailable text', disabled.error === t('session-search-unavailable'), JSON.stringify(disabled))
  const aborted = await createSessionContentSearch(ctxWithSearch(makeErrorService({ code: 'SESSION_SEARCH_ABORTED', message: 'cancelled' })), owner)
    .search({ query: 'q', workspacePaths: ['/w/a'] }, () => {})
  check('adapter: SESSION_SEARCH_ABORTED is ignored without an error', aborted.error === undefined && aborted.complete === false, JSON.stringify(aborted))
  const incomplete = await createSessionContentSearch(ctxWithSearch({
    capabilities: () => ({ enabled: true }),
    async *stream() {
      yield { type: 'matches', items: [] }
    },
  }), owner).search({ query: 'q', workspacePaths: ['/w/a'] }, () => {})
  check('adapter: a stream without a done frame is a controlled failure', incomplete.error === t('session-search-failed-generic'), JSON.stringify(incomplete))
}
{
  let called = 0
  const disabled = {
    capabilities: () => ({ enabled: false }),
    async *stream() {
      called += 1
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(disabled), owner)
  const result = await bridge.search({ query: 'q', workspacePaths: ['/w/a'] }, () => {})
  check(
    'adapter: capabilities().enabled=false is unavailable and never calls stream',
    bridge.available === false && called === 0 && result.error === t('session-search-unavailable'),
    JSON.stringify({ available: bridge.available, called, result }),
  )
  let brokenCalled = 0
  const broken = createSessionContentSearch(ctxWithSearch({
    capabilities: () => { throw new Error('probe broke') },
    async *stream() { brokenCalled += 1; yield { type: 'done', complete: true, hasMore: false } },
  }), owner)
  check('adapter: a throwing capabilities probe degrades to unavailable', broken.available === false && brokenCalled === 0)
}
{
  const { controller: ownerController, owner } = ownerFixture()
  const caller = new AbortController()
  let linked: AbortSignal | undefined
  let releaseStream!: () => void
  const gate = new Promise<void>(resolve => { releaseStream = resolve })
  const service = {
    capabilities: () => ({ enabled: true }),
    async *stream(_query: unknown, options?: { signal?: AbortSignal }) {
      linked = options?.signal
      yield { type: 'matches', items: [{ sessionId: 'first', match: { field: 'prompt', snippet: 'first', highlights: [] } }] }
      await gate
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const bridge = createSessionContentSearch(ctxWithSearch(service), owner)
  const seen: string[] = []
  const pending = bridge.search({ query: 'q', workspacePaths: ['/w/a'] }, batch => seen.push(...batch.map(hit => hit.sessionId)), caller.signal)
  await settled(() => seen.length === 1)
  caller.abort()
  releaseStream()
  const result = await pending
  check(
    'adapter: aborting an independent caller signal reaches the provider, leaves the channel owner live, and is not an error',
    linked?.aborted === true && result.error === undefined && result.complete === false
      && owner.signal.aborted === false && owner.current() === true && ownerController.signal.aborted === false,
    JSON.stringify({ linked: linked?.aborted, ownerAborted: owner.signal.aborted, ownerCurrent: owner.current(), result }),
  )
}
{
  const { controller, owner } = ownerFixture()
  let linked: AbortSignal | undefined
  const service = {
    capabilities: () => ({ enabled: true }),
    async *stream(_query: unknown, options?: { signal?: AbortSignal }) {
      linked = options?.signal
      await new Promise<void>(resolve => { options?.signal?.addEventListener('abort', () => resolve(), { once: true }) })
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const bridge = createSessionContentSearch(ctxWithSearch(service), owner)
  const pending = bridge.search({ query: 'q', workspacePaths: ['/w/a'] }, () => {})
  await settled(() => linked !== undefined)
  controller.abort()
  const result = await pending
  check('adapter: aborting the channel owner cancels the provider call', linked?.aborted === true && result.error === undefined, JSON.stringify({ aborted: linked?.aborted, result }))
}
{
  // A provider that observes the abort and returns silently — no done frame,
  // no thrown abort error — is a cancelled search, not a generic failure.
  const { controller: ownerController, owner } = ownerFixture()
  const caller = new AbortController()
  let started!: () => void
  const startedPromise = new Promise<void>(resolve => { started = resolve })
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const service = {
    capabilities: () => ({ enabled: true }),
    async *stream(_query: unknown, options?: { signal?: AbortSignal }) {
      started()
      await gate
      if (options?.signal?.aborted) return
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const bridge = createSessionContentSearch(ctxWithSearch(service), owner)
  const pending = bridge.search({ query: 'q', workspacePaths: ['/w/a'] }, () => {}, caller.signal)
  await startedPromise
  caller.abort()
  release()
  const result = await pending
  check(
    'adapter: provider returning silently after abort yields cancellation, not a generic failure',
    result.error === undefined && result.complete === false && result.hasMore === false
      && owner.signal.aborted === false && owner.current() === true && ownerController.signal.aborted === false,
    JSON.stringify({ result, ownerAborted: owner.signal.aborted }),
  )
}

// Real `createChannel`: only a DSH session whose host mounts an enabled
// `sessionSearch` exposes the fields/method; legacy DSH and non-DSH stay undefined.
{
  const agent = (id: string) => ({
    id,
    status: 'idle',
    options: {},
    session: { id: `${id}-session`, seq: 0, events: [], header: { cwd: '/w/a' } },
    ctx: { on: () => () => undefined },
    followup() {},
    steer() {},
    cancel() {},
    inbox: { remove: () => true },
  })
  const makeContext = (sessionSearch: unknown) => {
    const services: Record<string, unknown> = {
      settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
      credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
      llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
    }
    if (sessionSearch !== undefined) services.sessionSearch = sessionSearch
    return {
      on: () => () => undefined,
      effect: (setup: () => () => void) => setup(),
      get: (name: string) => services[name],
      logger: { warn() {}, info() {}, debug() {} },
    }
  }
  const searchService = {
    capabilities: () => ({ enabled: true }),
    async *stream(query: { scope: { kind: string; paths: readonly string[] } }) {
      if (query.scope.kind !== 'workspace' || query.scope.paths[0] !== '/w/a') throw new Error('unexpected scope')
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const dshOptions = { model: 'm', provider: 'p', cwd: '/w/a', activity: false, initialHistory: [] }
  {
    const ctx = makeContext(searchService)
    const raw = createChannel(ctx as never, agent('dsh-search') as never, dshOptions as never)
    const lease = createChannelUiLease(() => true)
    const uiChannel = createChannelUi(raw, 'new', lease)
    check('extensions: enabled DSH host exposes the availability flag and method', raw.sessionContentSearchAvailable === true && typeof raw.searchSessions === 'function', JSON.stringify({ flag: raw.sessionContentSearchAvailable, method: typeof raw.searchSessions }))
    check('ui facade: searchSessions is callable through the guarded ChannelUi view', uiChannel.sessionContentSearchAvailable === true && typeof uiChannel.searchSessions === 'function')
    let batches = 0
    const result = await uiChannel.searchSessions!({ query: 'q', workspacePaths: ['/w/a'] }, () => { batches += 1 })
    check('ui facade: delegated search runs with the caller signal and returns its controlled result', result.complete === true && result.error === undefined && batches === 0, JSON.stringify(result))
    lease.dispose()
    raw.releaseContributions()
  }
  {
    const ctx = makeContext(undefined)
    const raw = createChannel(ctx as never, agent('dsh-legacy') as never, dshOptions as never)
    const lease = createChannelUiLease(() => true)
    const uiChannel = createChannelUi(raw, 'new', lease)
    check('extensions: legacy DSH host without sessionSearch keeps both fields undefined', raw.sessionContentSearchAvailable === undefined && raw.searchSessions === undefined && uiChannel.sessionContentSearchAvailable === undefined && uiChannel.searchSessions === undefined)
    const mounted = mountChannelUi(ctx as never, raw, undefined, 'new')
    check('mountChannelUi: legacy DSH host view keeps searchSessions undefined', mounted.channel.sessionContentSearchAvailable === undefined && mounted.channel.searchSessions === undefined)
    mounted.dispose()
    lease.dispose()
    raw.releaseContributions()
  }
  {
    const ctx = makeContext(searchService)
    const session = {
      ref: { backendId: 'claude', sessionId: 'non-dsh' }, cwd: '/w/a', status: 'idle', capabilities: { native: {} },
      history: async () => [], subscribe: () => () => undefined,
      submit: async () => ({ accepted: true }), cancel: async () => ({ stillQueued: [], outcome: 'confirmed' as const }),
      dispose: async () => undefined,
    }
    const raw = createChannel(ctx as never, session as never, dshOptions as never)
    const lease = createChannelUiLease(() => true)
    const uiChannel = createChannelUi(raw, 'new', lease)
    check('extensions: non-DSH backend never mounts session search', raw.sessionContentSearchAvailable === undefined && raw.searchSessions === undefined && uiChannel.searchSessions === undefined)
    const mounted = mountChannelUi(ctx as never, raw, undefined, 'new')
    check('mountChannelUi: non-DSH backend view keeps searchSessions undefined', mounted.channel.sessionContentSearchAvailable === undefined && mounted.channel.searchSessions === undefined)
    mounted.dispose()
    lease.dispose()
    raw.releaseContributions()
  }
}

// ── 3. real SessionSupervisor: debounce, merge, races, degradation, 60 cols ─

const now = Date.now()
const session = (over: Record<string, unknown>): never => ({
  id: 's',
  kind: { kind: 'root' },
  title: { text: 'a session', source: 'prompt' },
  cwd: alphaDir,
  createdAt: now - 60_000,
  updatedAt: now - 30_000,
  bytes: 2048,
  hasPrompt: true,
  agentPreset: 'standard',
  model: 'deepseek-flash',
  label: undefined,
  branch: 'main',
  childCount: 0,
  ...over,
}) as never

const registry = [
  { id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 },
  { id: 'w-beta', path: betaDir, title: 'Beta', present: true, sessionCount: 0 },
]
const fixtureSessions = [
  session({ id: 'current-ses', kind: { kind: 'fork', parent: 'fork-parent' }, title: { text: 'Current conversation', source: 'prompt' }, updatedAt: now - 500 }),
  session({ id: 'fork-parent', title: { text: 'Superseded ancestor', source: 'prompt' }, updatedAt: now - 1_000 }),
  session({ id: 'local-one', title: { text: 'local zebra notes', source: 'prompt' }, updatedAt: now - 2_000 }),
  session({ id: 'body-one', title: { text: 'unrelated history', source: 'prompt' }, updatedAt: now - 3_000 }),
  session({ id: 'body-two', title: { text: 'second body notes', source: 'prompt' }, updatedAt: now - 3_500 }),
  session({ id: 'occupied-body', title: { text: 'occupied notes', source: 'prompt' }, updatedAt: now - 4_000 }),
  session({ id: 'subagent-hit', kind: { kind: 'subagent', parent: 'local-one', depth: 1 }, title: { text: 'zebra subagent', source: 'prompt' }, updatedAt: now - 5_000 }),
  session({ id: 'archived-hit', archived: true, title: { text: 'zebra archived', source: 'prompt' }, updatedAt: now - 5_500 }),
  session({ id: 'empty-hit', hasPrompt: false, title: { text: 'zebra empty', source: 'prompt' }, updatedAt: now - 6_000 }),
  session({ id: 'gamma-one', cwd: gammaDir, title: { text: 'gamma history', source: 'prompt' }, updatedAt: now - 800 }),
  session({ id: 'beta-one', cwd: betaDir, title: { text: 'beta history', source: 'prompt' }, updatedAt: now - 1_500 }),
]

const FOREIGN_PID = process.ppid
{
  const dataDir = join(fakeHome, '.dsh-tui')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'session-mounts.json'),
    JSON.stringify({
      version: 1,
      owners: [{ pid: FOREIGN_PID, startedAt: Date.now(), sessionIds: ['occupied-body'] }],
    }),
    'utf8',
  )
}

/** Build one search hit whose highlight covers `highlightText` in `snippet`. */
const hit = (
  sessionId: string,
  field: 'title' | 'prompt' | 'response' | 'thinking' | 'tool-call' | 'tool-result',
  snippet: string,
  highlightText?: string,
) => {
  const start = highlightText === undefined ? 0 : snippet.indexOf(highlightText)
  const end = highlightText === undefined ? snippet.length : start + highlightText.length
  return {
    sessionId,
    createdAt: now - 10_000,
    match: {
      field,
      snippet,
      highlights: start >= 0 && end > start ? [{ start, end }] : [],
    },
  }
}

interface ContentSearchRequest {
  readonly query: string
  readonly workspacePaths: readonly string[]
  readonly continuation?: boolean
  readonly excludeSessionIds?: readonly string[]
}

interface ContentSearchResult {
  readonly complete: boolean
  readonly hasMore: boolean
  readonly progress?: { readonly state: 'indexing' | 'settled' | 'failed'; readonly counts?: { readonly indexed: number; readonly total: number } }
  readonly error?: string
}

interface SearchCall {
  readonly request: ContentSearchRequest
  readonly query: string
  readonly workspacePaths: readonly string[]
  readonly continuation: boolean
  readonly excludeSessionIds: readonly string[]
  readonly signal: AbortSignal
  readonly onBatch: (hits: readonly { sessionId: string; match: unknown }[]) => void
  readonly resolve: (result: ContentSearchResult) => void
  readonly reject: (error: unknown) => void
  readonly at: number
}

function makeSearchStub() {
  const calls: SearchCall[] = []
  const searchSessions = (
    request: ContentSearchRequest,
    onBatch: (hits: readonly { sessionId: string; match: unknown }[]) => void,
    signal?: AbortSignal,
  ): Promise<ContentSearchResult> => new Promise((resolve, reject) => {
    calls.push({
      request: { ...request, workspacePaths: [...request.workspacePaths], ...(request.excludeSessionIds === undefined ? {} : { excludeSessionIds: [...request.excludeSessionIds] }) },
      query: request.query,
      workspacePaths: [...request.workspacePaths],
      continuation: request.continuation === true,
      excludeSessionIds: request.excludeSessionIds ?? [],
      signal: signal ?? new AbortController().signal,
      onBatch,
      resolve,
      reject,
      at: performance.now(),
    })
  })
  return { calls, searchSessions }
}

interface StubConfig {
  readonly sessions?: readonly unknown[]
  /** Custom listing provider (e.g. a deferred cold-start listing). */
  readonly listSessionsImpl?: () => Promise<readonly unknown[]>
  readonly registry?: readonly unknown[]
  readonly cwd?: string
  readonly agentId?: string
  readonly backendId?: 'claude' | 'codex'
  readonly search?: ReturnType<typeof makeSearchStub>
  /** One-attempt search implementation (e.g. the real DSH adapter bridge). */
  readonly searchImpl?: (request: ContentSearchRequest, onBatch: (hits: readonly { sessionId: string; match: unknown }[]) => void, signal?: AbortSignal) => Promise<ContentSearchResult>
  readonly searchAvailable?: boolean
  readonly cols?: number
  readonly inline?: boolean
  /** Pre-built channel (e.g. a mounted real ChannelUi view) instead of a stub. */
  readonly channel?: never
  readonly calls?: string[]
}

class FakeStdout extends Writable {
  isTTY = true
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns(): number { return this.terminal.cols }
  get rows(): number { return this.terminal.rows }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

function makeChannel(config: StubConfig) {
  const calls: string[] = []
  const sessions = config.sessions ?? fixtureSessions
  const stubRegistry = config.registry ?? registry
  const searchAvailable = config.searchAvailable ?? (config.search !== undefined || config.searchImpl !== undefined)
  const channel: Record<string, unknown> = {
    version: 0,
    cwd: config.cwd ?? alphaDir,
    working: false,
    agentId: config.agentId ?? 'current-ses',
    ...(config.backendId === undefined ? {} : {
      backendCapabilities: { backendId: config.backendId, backendLabel: config.backendId, commands: [] },
    }),
    listWorkspaceRegistry: async () => stubRegistry,
    listSessions: config.listSessionsImpl ?? (async () => sessions),
    resumeTo: async (id: string) => { calls.push(`resumeTo:${id}`); return { ok: true } },
    switchWorkspace: async () => true,
    resolveWorkspace: async (reference: string) => {
      calls.push(`resolveWorkspace:${reference}`)
      return { cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }
    },
    stopBackgroundAgent: async () => true,
    removeWorkspace: async () => false,
    notify: () => undefined,
    subscribe: () => () => undefined,
    ...(config.search === undefined ? {} : { searchSessions: config.search.searchSessions }),
    ...(config.search === undefined && config.searchImpl !== undefined ? { searchSessions: config.searchImpl } : {}),
    ...(searchAvailable ? { sessionContentSearchAvailable: true } : config.searchAvailable === false ? { sessionContentSearchAvailable: false } : {}),
  }
  return { channel: channel as never, calls, config }
}

interface XCellView {
  getFgColor(): number
  isBold(): boolean
  isFgDefault(): boolean
}

interface Screen {
  readonly channel: never
  readonly calls: string[]
  readonly search: ReturnType<typeof makeSearchStub> | undefined
  write(data: string): void
  lines(): string[]
  text(): string
  find(needle: string): { col: number; row: number } | null
  cell(col: number, row: number): XCellView | undefined
  click(needle: string): Promise<void>
  close(): void
}

async function mountScreen(config: StubConfig): Promise<Screen> {
  const built = config.channel === undefined
    ? makeChannel(config)
    : { channel: config.channel, calls: config.calls ?? [], config }
  const cols = config.cols ?? 120
  const rows = 28
  const terminal = new XTerm({ cols, rows, scrollback: 0, allowProposedApi: true })
  const input = new FakeStdin()
  const output = new FakeStdout(terminal)
  const Mode = config.inline === true ? React.Fragment : AlternateScreen
  let closed = false
  const app = await render(
    <ThemeProvider theme="dark">
      <Mode>
        <SessionSupervisor
          channel={built.channel}
          home={fakeHome}
          onClose={() => undefined}
          onOpenSession={async (id) => {
            await (built.channel as unknown as { resumeTo(id: string): Promise<{ ok: boolean }> }).resumeTo(id)
            return { ok: true }
          }}
          onNewSession={async () => true}
          onStopSession={async () => true}
          approval={null}
          onApprove={() => undefined}
          liveStateOf={(id) => (id === 'current-ses' ? { live: true, current: true, status: 'idle', summary: '' } : undefined)}
        />
      </Mode>
    </ThemeProvider>,
    {
      stdin: input as never,
      stdout: output as never,
      stderr: new FakeStderr() as never,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  return {
    channel: built.channel,
    calls: built.calls,
    search: config.search,
    write: (data: string) => { input.write(data) },
    lines: () => viewportLines(terminal),
    text: () => viewportLines(terminal).join('\n'),
    find: (needle) => {
      const lines = viewportLines(terminal)
      for (let row = 0; row < lines.length; row++) {
        const at = (lines[row] ?? '').indexOf(needle)
        if (at >= 0) return { col: stringWidth((lines[row] ?? '').slice(0, at)), row }
      }
      return null
    },
    cell: (col, row) => terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.getCell(col) as unknown as XCellView | undefined,
    click: async (needle) => {
      await settled(() => findText(terminal, needle) !== null, { timeoutMs: 3_000 })
      const found = findText(terminal, needle)
      if (found === null) throw new Error(`text not found: ${needle}`)
      input.write(`\u001b[<0;${found.col + 1};${found.row + 1}M\u001b[<0;${found.col + 1};${found.row + 1}m`)
    },
    close: () => {
      if (closed) return
      closed = true
      app.unmount()
      terminal.dispose()
      input.destroy()
      output.destroy()
    },
  }
}

async function openReady(config: StubConfig): Promise<Screen> {
  const screen = await mountScreen(config)
  await settled(() => screen.text().includes('Current conversation'), { timeoutMs: 6_000 })
  return screen
}

// R1: the real plugin mounts the UI against a placeholder session before the
// DSH session opens; the mounted view must pick up searchSessions on adoption.
console.log('channel capability: placeholder adoption through mountChannelUi')
{
  const workdir = mkdtempSync(join(tmpdir(), 'dsh-search-adopt-'))
  const calls: { query: string; scope: { kind: string; paths: readonly string[] }; limit?: number }[] = []
  let searchCalls = 0
  let firstOptions: { preferContentExcerpt?: boolean; continuation?: boolean } | undefined
  const searchService = {
    capabilities: () => ({ enabled: true, indexedFields: [...SESSION_CONTENT_SEARCH_FIELDS], maxLimit: 100 }),
    async *stream(query: { query: string; scope: { kind: string; paths: readonly string[] }; limit?: number }, options?: { preferContentExcerpt?: boolean; continuation?: boolean }) {
      searchCalls += 1
      calls.push({ query: query.query, scope: query.scope, limit: query.limit })
      firstOptions ??= { preferContentExcerpt: options?.preferContentExcerpt, continuation: options?.continuation }
      if (query.query === 'zebra') {
        const raw = 'late \u001b[32mzebra\u001b[0m hit'
        const at = raw.indexOf('zebra')
        yield {
          type: 'matches',
          items: [{ sessionId: 'late-one', createdAt: now - 1_000, match: { field: 'response', snippet: raw, highlights: [{ start: at, end: at + 5 }] } }],
        }
      }
      yield { type: 'done', complete: true, hasMore: false }
    },
  }
  const services: Record<string, unknown> = {
    sessionSearch: searchService,
    settings: { describe: () => [], get: () => ({}), mutate: async () => undefined },
    credentials: { resolve: async () => undefined, set: async () => undefined, unset: async () => undefined },
    llm: { listConfigurableProviders: () => [], discoverModels: async () => [] },
  }
  const ctx = {
    on: () => () => undefined,
    effect: (setup: () => () => void) => setup(),
    get: (name: string) => services[name],
    logger: { warn() {}, info() {}, debug() {} },
  } as never
  const dshAgent = (sessionId: string) => ({
    id: `agent-${sessionId}`,
    status: 'idle',
    options: {},
    session: { id: sessionId, seq: 0, events: [], header: { cwd: workdir } },
    ctx: { on: () => () => undefined },
    followup() {},
    steer() {},
    cancel() {},
    inbox: { remove: () => true },
  })
  const launch = { model: 'deepseek-chat', provider: 'deepseek', cwd: workdir, activity: false }
  let finishStartup!: (opened: { session: ReturnType<typeof createDshSession>; history: readonly never[] }) => void
  const startup = new Promise<{ session: ReturnType<typeof createDshSession>; history: readonly never[] }>(resolve => { finishStartup = resolve })
  const placeholder = createChannel(ctx, createStartingSession('dsh', workdir) as never, { ...launch, startup } as never)
  const mount = mountChannelUi(ctx, placeholder, undefined, 'new')
  try {
    check(
      'placeholder adoption: mounted UI has no searchSessions before the real session opens',
      placeholder.sessionContentSearchAvailable === undefined && placeholder.searchSessions === undefined
        && mount.channel.sessionContentSearchAvailable === undefined && mount.channel.searchSessions === undefined,
      JSON.stringify({ available: mount.channel.sessionContentSearchAvailable, search: typeof mount.channel.searchSessions }),
    )
    finishStartup({ session: createDshSession(ctx, { agent: dshAgent('late') as never, handle: undefined }), history: [] })
    check(
      'placeholder adoption: mounted UI exposes searchSessions as soon as the DSH session is adopted',
      await settled(() => placeholder.ready && mount.channel.sessionContentSearchAvailable === true
        && typeof mount.channel.searchSessions === 'function', { timeoutMs: 4_000 }),
      JSON.stringify({ ready: placeholder.ready, available: mount.channel.sessionContentSearchAvailable, search: typeof mount.channel.searchSessions }),
    )
    const direct = await mount.channel.searchSessions!({ query: 'probe', workspacePaths: [workdir] }, () => {})
    check(
      'placeholder adoption: mounted searchSessions invokes the real service with workspace scope',
      direct.complete === true && searchCalls === 1 && calls[0]?.scope.kind === 'workspace'
        && calls[0]?.scope.paths[0] === workdir && calls[0]?.limit === 20
        && firstOptions?.preferContentExcerpt === true,
      JSON.stringify({ direct, calls, firstOptions }),
    )
    // Drive the real SessionSupervisor through the same mounted view.
    const raw = placeholder as unknown as Record<string, unknown>
    raw.listWorkspaceRegistry = async () => [{ id: 'w-late', path: workdir, title: 'Late', present: true, sessionCount: 0 }]
    raw.listSessions = async () => [session({ id: 'late-one', cwd: workdir, title: { text: 'late adopted session', source: 'prompt' }, updatedAt: now - 1_000 })]
    const app = await mountScreen({ channel: mount.channel as never, calls: [], cols: 120 })
    try {
      check(
        'placeholder adoption: SessionSupervisor lists the adopted workspace session',
        await settled(() => app.text().includes('late adopted session') && app.text().includes('Sessions in Late'), { timeoutMs: 4_000 }),
        app.text(),
      )
      app.write('zebra')
      check(
        'placeholder adoption: typing in SessionSupervisor triggers the mounted searchSessions',
        await settled(() => searchCalls === 2 && calls[1]?.query === 'zebra', { timeoutMs: 4_000 }),
        JSON.stringify({ searchCalls, calls }),
      )
      check(
        'placeholder adoption: the real hit renders through the same mounted UI',
        await settled(() => app.text().includes('[Reply]') && app.text().includes('late zebra hit'), { timeoutMs: 3_000 }),
        app.text(),
      )
    } finally {
      app.close()
    }
  } finally {
    mount.dispose()
    placeholder.releaseContributions()
    rmSync(workdir, { recursive: true, force: true })
  }
}

// 3.1 local metadata filter stays instant; debounce delays the host call;
// batches merge/dedupe; body-only hits supplement; visibility/occupancy hold.
console.log('workspace content search: debounce, streamed merge, supplemental rows')
{
  const search = makeSearchStub()
  const screen = await openReady({ search })
  try {
    const wroteAt = performance.now()
    screen.write('zebra')
    // The local metadata filter (title contains "zebra") paints without waiting
    // for the debounce or the host; no content batch has been emitted yet.
    check(
      'local metadata filter responds before any content-search result',
      await settled(() => screen.text().includes('local zebra notes')
        && !screen.text().includes('Current conversation')
        && !screen.text().includes('unrelated history'), { timeoutMs: 2_000, stepMs: 5 }),
      screen.text(),
    )
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const firstCall = search.calls[0]!
    check('content search is debounced before reaching the host', firstCall.at - wroteAt >= 120, `${(firstCall.at - wroteAt).toFixed(1)} ms`)
    check(
      'search request is scoped to the selected workspace only (no global scope)',
      firstCall.query === 'zebra' && firstCall.workspacePaths.length === 1 && firstCall.workspacePaths[0] === alphaDir,
      JSON.stringify({ query: firstCall.query, workspacePaths: firstCall.workspacePaths }),
    )
    {
      const excluded = new Set(firstCall.excludeSessionIds)
      check(
        'locally hidden sessions are pushed down as excludeSessionIds (subagent/archived/empty/fork ancestor)',
        excluded.size === 4 && ['fork-parent', 'subagent-hit', 'archived-hit', 'empty-hit'].every(id => excluded.has(id))
          && !excluded.has('current-ses') && !excluded.has('local-one'),
        JSON.stringify(firstCall.request),
      )
    }
    check('searching indicator appears beside the filter while the request is pending', await settled(() => screen.text().includes(t('session-search-searching')), { timeoutMs: 2_000 }), screen.text())

    const rawLocal = 'deploy \u001b[32mzebra\u001b[0m guide'
    firstCall.onBatch([
      hit('local-one', 'response', rawLocal, 'zebra'),
      hit('body-one', 'thinking', 'thought about zebra migration', 'zebra'),
      hit('occupied-body', 'tool-call', 'ran zebra tool', 'zebra'),
      hit('subagent-hit', 'response', 'should stay hidden'),
      hit('fork-parent', 'prompt', 'ancestor should stay hidden'),
      hit('archived-hit', 'response', 'archived should stay hidden'),
      hit('empty-hit', 'response', 'empty should stay hidden'),
      hit('beta-one', 'response', 'wrong workspace should stay hidden'),
    ])
    check(
      'first matches batch attaches labels + sanitized highlighted snippets',
      await settled(() => screen.text().includes('[Reply]') && screen.text().includes('deploy zebra guide')
        && screen.text().includes('[Thinking]') && screen.text().includes('thought about zebra migration'), { timeoutMs: 2_000 }),
      screen.text(),
    )
    check(
      'body-only hits supplement the workspace history while subagent/ancestor/archived/empty remain hidden',
      screen.text().includes('unrelated history') && !screen.text().includes('should stay hidden')
        && !screen.text().includes('zebra subagent') && !screen.text().includes('Superseded ancestor')
        && !screen.text().includes('zebra archived') && !screen.text().includes('zebra empty'),
      screen.text(),
    )
    check('ANSI bytes from a snippet never reach the rendered screen', !screen.text().includes('[32m') && !screen.text().includes('\u001b'), screen.text())
    check(
      'occupied supplemental hit is listed with the holder pid',
      await settled(() => screen.text().includes('occupied notes') && screen.text().includes(`held by pid ${FOREIGN_PID}`), { timeoutMs: 2_000 }),
      screen.text(),
    )

    // Second batch: duplicate session id must not duplicate or replace the row;
    // a new body-only session joins the list.
    firstCall.onBatch([
      hit('local-one', 'thinking', 'duplicate zebra should lose', 'zebra'),
      hit('body-two', 'prompt', 'second body zebra match', 'zebra'),
    ])
    check(
      'second batch merges new sessions and deduplicates by sessionId (first match wins)',
      await settled(() => screen.text().includes('second body notes') && screen.text().includes('second body zebra match'), { timeoutMs: 2_000 }),
      screen.text(),
    )
    check(
      'duplicate batch hit neither duplicates nor overrides the first match',
      !screen.text().includes('duplicate zebra should lose')
        && screen.lines().filter(line => line.includes('local zebra notes')).length === 1,
      screen.text(),
    )

    // A settled-but-incomplete provider answer is final for this query: no
    // indexing indicator, no automatic retry.
    firstCall.resolve({ complete: false, hasMore: false, progress: { state: 'settled' } })
    check(
      'settled incomplete done frame stays ready without an indexing indicator or retry',
      await settled(() => !screen.text().includes(t('session-search-indexing')) && !screen.text().includes(t('session-search-searching')), { timeoutMs: 2_000 })
        && search.calls.length === 1,
      screen.text(),
    )

    // An occupied supplemental row cannot be entered; a free one can. Clicking
    // the free row afterwards proves the earlier click was processed, not lost.
    await screen.click('occupied notes')
    await screen.click('unrelated history')
    check(
      'clicking an occupied supplemental row never reaches resumeTo, while a free body-only row opens',
      await settled(() => screen.calls.includes('resumeTo:body-one'), { timeoutMs: 2_000 }) && !screen.calls.includes('resumeTo:occupied-body'),
      screen.calls.join(', '),
    )
  } finally {
    screen.close()
  }
}

// 3.2 query change cancels the in-flight request and stale batches/results do
// not contaminate the new query.
console.log('content search: query-change race cancellation and stale isolation')
{
  const search = makeSearchStub()
  const screen = await openReady({ search })
  try {
    screen.write('first')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const call1 = search.calls[0]!
    call1.onBatch([hit('body-one', 'response', 'FIRST-OLD')])
    await settled(() => screen.text().includes('FIRST-OLD'), { timeoutMs: 2_000 })
    // Typing over the query cancels call1 in flight and schedules call2.
    screen.write('x')
    await settled(() => search.calls.length === 2, { timeoutMs: 4_000 })
    const call2 = search.calls[1]!
    check('typing over a pending query aborts the previous request', call1.signal.aborted === true, JSON.stringify({ aborted: call1.signal.aborted }))
    check('new query reaches the host with its own trimmed text', call2.query === 'firstx' && call2.workspacePaths[0] === alphaDir, JSON.stringify({ query: call2.query, paths: call2.workspacePaths }))
    call1.onBatch([hit('body-one', 'response', 'LATE-OLD')])
    call1.resolve({ complete: true, hasMore: false })
    call2.onBatch([hit('body-one', 'response', 'SECOND-NEW')])
    await settled(() => screen.text().includes('SECOND-NEW'), { timeoutMs: 2_000 })
    call2.resolve({ complete: true, hasMore: false })
    await settled(() => !screen.text().includes(t('session-search-searching')) && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 })
    check(
      'old query batches/results cannot pollute the new query',
      !screen.text().includes('FIRST-OLD') && !screen.text().includes('LATE-OLD') && screen.text().includes('SECOND-NEW'),
      screen.text(),
    )
    check('complete done frame clears the searching/indexing indicator', !screen.text().includes(t('session-search-searching')) && !screen.text().includes(t('session-search-indexing')))
  } finally {
    screen.close()
  }
}

// 3.3 switching workspace cancels immediately and starts the new workspace's
// query; an unregistered history group never triggers content search.
console.log('content search: workspace switch cancellation and unregistered groups')
{
  const search = makeSearchStub()
  const screen = await openReady({ search })
  try {
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const alphaCall = search.calls[0]!
    alphaCall.onBatch([hit('body-one', 'response', 'ALPHA-WORKSPACE-HIT')])
    await settled(() => screen.text().includes('ALPHA-WORKSPACE-HIT'), { timeoutMs: 2_000 })

    // ← to the rail, ↓ onto Beta, → back to the list.
    screen.write('\u001b[D')
    await settled(() => screen.lines().some(line => /^\s*❯\s+▣ Alpha/u.test(line)), { timeoutMs: 2_000 })
    screen.write('\u001b[B')
    await settled(() => screen.text().includes('Sessions in Beta'), { timeoutMs: 2_000 })
    check('switching workspace aborts the previous in-flight request', alphaCall.signal.aborted === true, JSON.stringify({ aborted: alphaCall.signal.aborted }))
    screen.write('\u001b[C')
    await settled(() => search.calls.length === 2, { timeoutMs: 4_000 })
    const betaCall = search.calls[1]!
    check(
      'the new workspace searches its own path with the same query, never global',
      betaCall.query === 'zebra' && betaCall.workspacePaths.length === 1 && betaCall.workspacePaths[0] === betaDir,
      JSON.stringify({ query: betaCall.query, paths: betaCall.workspacePaths }),
    )
    alphaCall.onBatch([hit('body-one', 'response', 'ALPHA-LATE-HIT')])
    betaCall.onBatch([hit('beta-one', 'response', 'BETA-WORKSPACE-HIT')])
    check(
      'stale alpha results do not leak into the Beta pane',
      await settled(() => screen.text().includes('BETA-WORKSPACE-HIT') && !screen.text().includes('ALPHA-WORKSPACE-HIT') && !screen.text().includes('ALPHA-LATE-HIT'), { timeoutMs: 2_000 }),
      screen.text(),
    )

    // Move to the unregistered "History only" group.
    screen.write('\u001b[D')
    await settled(() => screen.lines().some(line => /^\s*❯\s+▣ Beta/u.test(line)), { timeoutMs: 2_000 })
    screen.write('\u001b[B')
    await settled(() => screen.text().includes('Sessions in gamma'), { timeoutMs: 2_000 })
    check('switching to an unregistered group aborts its in-flight request', betaCall.signal.aborted === true, JSON.stringify({ aborted: betaCall.signal.aborted }))
    screen.write('\u001b[C')
    // Clear the query (Esc) and type a local-metadata match for the history group.
    screen.write('\u001b')
    await settled(() => !screen.text().includes('/ zebra'), { timeoutMs: 2_000 })
    screen.write('gamma')
    check(
      'unregistered history group uses local metadata filter and never starts content search',
      await settled(() => screen.text().includes('gamma history') && search.calls.length === 2, { timeoutMs: 2_000 }),
      `${screen.text()}\nsearchCalls=${search.calls.length}`,
    )
    check(
      'no content-search request ever used an empty/global scope',
      search.calls.every(call => call.workspacePaths.length === 1 && call.workspacePaths[0] !== gammaDir),
      JSON.stringify(search.calls.map(call => call.workspacePaths)),
    )
  } finally {
    screen.close()
  }
}

// 3.4 Esc cancels an in-flight content search and restores the local listing.
console.log('content search: Esc cancellation')
{
  const search = makeSearchStub()
  const screen = await openReady({ search })
  try {
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const call = search.calls[0]!
    await settled(() => screen.text().includes(t('session-search-searching')), { timeoutMs: 2_000 })
    screen.write('\u001b')
    check('Esc aborts the in-flight search and clears the indicator', await settled(() => call.signal.aborted === true
      && !screen.text().includes(t('session-search-searching'))
      && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 }), JSON.stringify({ aborted: call.signal.aborted }))
    check('Esc clears the query and restores the unfiltered local list', await settled(() => screen.text().includes('Current conversation')
      && screen.text().includes('local zebra notes') && screen.text().includes('unrelated history'), { timeoutMs: 2_000 }), screen.text())
    check('no further search is started after Esc', search.calls.length === 1, `calls=${search.calls.length}`)
  } finally {
    screen.close()
  }
}

// 3.5 indexing indicator + controlled error degradation + legacy/non-DSH hosts.
console.log('content search: progress indexing retries, hasMore, failures and degradation')
{
  // First query answers with 0/partial coverage + progress.indexing: the hook
  // retries with continuation:true, merges both batches (deduping by id) and
  // surfaces the provider's hasMore.
  interface AdapterQuery {
    readonly query: string
    readonly scope: { readonly kind: string; readonly paths: readonly string[] }
    readonly limit: number
    readonly origins: readonly (string | null)[]
    readonly excludeSessionIds?: readonly string[]
  }
  interface AdapterOptions {
    readonly signal?: AbortSignal
    readonly preferContentExcerpt?: boolean
    readonly continuation?: boolean
  }
  const streamCalls: { query: AdapterQuery; options?: AdapterOptions }[] = []
  const pages: readonly (readonly unknown[])[] = [
    [
      { type: 'matches', items: [hit('body-one', 'response', 'PARTIAL zebra hit', 'zebra')] },
      { type: 'done', hasMore: false, complete: false, progress: { state: 'indexing', counts: { indexed: 1, total: 2 } } },
    ],
    [
      {
        type: 'matches',
        items: [
          hit('body-two', 'prompt', 'RETRY zebra hit', 'zebra'),
          hit('body-one', 'response', 'DUPLICATE zebra hit', 'zebra'),
        ],
      },
      { type: 'done', hasMore: true, complete: false, progress: { state: 'settled' } },
    ],
  ]
  const rawService = {
    capabilities: () => ({ enabled: true, indexedFields: [...SESSION_CONTENT_SEARCH_FIELDS], maxLimit: 100 }),
    async *stream(query: AdapterQuery, options?: AdapterOptions) {
      streamCalls.push({ query, options })
      const page = pages[streamCalls.length - 1]
      if (page === undefined) {
        yield { type: 'done', complete: true, hasMore: false }
        return
      }
      for (const frame of page) yield frame
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(rawService, { workspaceRegistry: { archivedSessionIds: ['archived-registry-only'] } }), owner)
  const screen = await openReady({ searchImpl: bridge.search })
  try {
    screen.write('zebra')
    await settled(() => streamCalls.length === 1, { timeoutMs: 4_000 })
    check('progress indexing shows the Indexing… indicator beside the filter', await settled(() => screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 }), screen.text())
    const first = streamCalls[0]!
    check(
      'first attempt sends limit/origins/hidden+archived exclusions and preferContentExcerpt',
      first.query.limit === 20 && JSON.stringify(first.query.origins) === JSON.stringify([null, 'rewind', 'side'])
        && ['fork-parent', 'subagent-hit', 'archived-hit', 'empty-hit', 'archived-registry-only'].every(id => first.query.excludeSessionIds?.includes(id))
        && first.options?.preferContentExcerpt === true && first.options?.continuation === undefined,
      JSON.stringify(first),
    )
    await settled(() => streamCalls.length === 2, { timeoutMs: 6_000 })
    const second = streamCalls[1]!
    check(
      'incomplete indexing retries automatically with continuation:true and preferContentExcerpt',
      second.query.query === 'zebra' && second.query.limit === 20
        && second.options?.continuation === true && second.options?.preferContentExcerpt === true
        && JSON.stringify(second.query.scope.paths) === JSON.stringify([alphaDir]),
      JSON.stringify(second),
    )
    check(
      'retry batches merge/dedupe with earlier hits; settled clears indexing and shows the hasMore hint',
      await settled(() => screen.text().includes('PARTIAL zebra hit') && screen.text().includes('RETRY zebra hit')
        && !screen.text().includes('DUPLICATE zebra hit')
        && !screen.text().includes(t('session-search-indexing'))
        && screen.text().includes(t('session-search-more')), { timeoutMs: 3_000 }),
      screen.text(),
    )
    check('settled progress does not schedule another retry', streamCalls.length === 2, `calls=${streamCalls.length}`)
  } finally {
    screen.close()
  }
}
{
  // Failed indexing progress becomes a controlled error; partial hits and the
  // local metadata filter stay usable and no further retry follows.
  const streamCalls: unknown[] = []
  const rawService = {
    capabilities: () => ({ enabled: true, maxLimit: 100 }),
    async *stream(query: unknown, options?: unknown) {
      streamCalls.push({ query, options })
      if (streamCalls.length === 1) {
        yield { type: 'matches', items: [hit('body-one', 'response', 'FAIL-PARTIAL zebra', 'zebra')] }
        yield { type: 'done', hasMore: false, complete: false, progress: { state: 'indexing' } }
      } else {
        yield { type: 'done', hasMore: false, complete: false, progress: { state: 'failed' } }
      }
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(rawService), owner)
  const screen = await openReady({ searchImpl: bridge.search })
  try {
    screen.write('zebra')
    await settled(() => streamCalls.length === 1, { timeoutMs: 4_000 })
    await settled(() => screen.text().includes('FAIL-PARTIAL zebra'), { timeoutMs: 2_000 })
    await settled(() => streamCalls.length === 2, { timeoutMs: 6_000 })
    check(
      'progress failed shows the controlled localized error while local filter and partial hits remain',
      await settled(() => screen.text().includes(t('session-search-index-failed'))
        && screen.text().includes('local zebra notes') && screen.text().includes('FAIL-PARTIAL zebra')
        && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 3_000 }),
      screen.text(),
    )
    check('failed progress is not retried again', streamCalls.length === 2, `calls=${streamCalls.length}`)
    screen.write('\u007f\u007f\u007f\u007f\u007f')
    check(
      'failed index error clears once the query is cleared',
      await settled(() => !screen.text().includes(t('session-search-index-failed')) && screen.text().includes('Current conversation'), { timeoutMs: 2_000 }),
      screen.text(),
    )
  } finally {
    screen.close()
  }
}
{
  // Pure retry policy: only progress.state==='indexing' may retry; delays
  // follow the Web defaults (2s doubling to 30s) with a bounded budget.
  check(
    'retry policy: only progress.state=indexing retries; settled/failed/absent/complete/error stop',
    contentSearchShouldRetry({ complete: false, hasMore: false, progress: { state: 'indexing' } }) === true
      && contentSearchShouldRetry({ complete: false, hasMore: false, progress: { state: 'indexing' }, error: 'x' }) === false
      && contentSearchShouldRetry({ complete: false, hasMore: false, progress: { state: 'settled' } }) === false
      && contentSearchShouldRetry({ complete: false, hasMore: false, progress: { state: 'failed' } }) === false
      && contentSearchShouldRetry({ complete: false, hasMore: false }) === false
      && contentSearchShouldRetry({ complete: true, hasMore: false, progress: { state: 'indexing' } }) === false,
  )
  const delays = Array.from({ length: CONTENT_SEARCH_MAX_RETRIES }, (_, index) => contentSearchRetryDelay(index))
  check(
    'retry policy: 2s doubling to a 30s cap with a finite attempt budget',
    JSON.stringify(delays) === JSON.stringify([2_000, 4_000, 8_000, 16_000, 30_000])
      && CONTENT_SEARCH_MAX_RETRIES === 5
      && contentSearchRetryDelay(CONTENT_SEARCH_MAX_RETRIES) === undefined
      && contentSearchRetryDelay(-1) === undefined,
    JSON.stringify({ delays, max: CONTENT_SEARCH_MAX_RETRIES }),
  )
}

{
  // Budget exhaustion: after the 5-retry budget the UI stops polling, keeps
  // already-merged hits, and shows a distinct incomplete hint instead of a
  // forever-spinning Indexing indicator. Editing the query starts a fresh
  // non-continuation request and clears the hint. Only the exact retry delays
  // are shortened so the real hook/UI path runs without waiting ~60s.
  const originalSetTimeout = globalThis.setTimeout
  const accelerated = new Set([2_000, 4_000, 8_000, 16_000, 30_000])
  globalThis.setTimeout = ((handler: (...args: unknown[]) => void, timeout?: number, ...args: unknown[]) => {
    if (typeof timeout === 'number' && accelerated.has(timeout)) return originalSetTimeout(handler, 0, ...args)
    return originalSetTimeout(handler, timeout, ...args)
  }) as typeof setTimeout
  interface BudgetQuery {
    readonly query: string
    readonly scope: { readonly kind: string; readonly paths: readonly string[] }
  }
  interface BudgetOptions {
    readonly signal?: AbortSignal
    readonly preferContentExcerpt?: boolean
    readonly continuation?: boolean
  }
  const streamCalls: { query: BudgetQuery; options?: BudgetOptions }[] = []
  const rawService = {
    capabilities: () => ({ enabled: true, maxLimit: 100 }),
    async *stream(query: BudgetQuery, options?: BudgetOptions) {
      streamCalls.push({ query, options })
      if (streamCalls.length === 1) {
        yield { type: 'matches', items: [hit('body-one', 'response', 'BUDGET zebra hit', 'zebra')] }
      }
      if (streamCalls.length > CONTENT_SEARCH_MAX_RETRIES + 1) {
        yield { type: 'done', hasMore: false, complete: true }
        return
      }
      yield { type: 'done', hasMore: false, complete: false, progress: { state: 'indexing' } }
    },
  }
  const { owner } = ownerFixture()
  const bridge = createSessionContentSearch(ctxWithSearch(rawService), owner)
  const screen = await openReady({ searchImpl: bridge.search })
  try {
    screen.write('zebra')
    const exhausted = await settled(() => screen.text().includes(t('session-search-incomplete')), { timeoutMs: 5_000 })
    const callsAtExhaustion = streamCalls.length
    check(
      'exhausted retry budget shows the incomplete hint with merged hits and stops showing Indexing',
      exhausted && callsAtExhaustion === CONTENT_SEARCH_MAX_RETRIES + 1
        && screen.text().includes('BUDGET zebra hit')
        && !screen.text().includes(t('session-search-indexing'))
        && streamCalls.slice(1).every(call => call.options?.continuation === true),
      JSON.stringify({ exhausted, callsAtExhaustion, text: screen.text() }),
    )
    await sleep(150) // 固定窗:探针 预算耗尽后不得再自动续查
    check('exhausted retry budget sends no further requests', streamCalls.length === callsAtExhaustion, `calls=${streamCalls.length}`)
    screen.write('x')
    const restarted = await settled(() => streamCalls.length === callsAtExhaustion + 1, { timeoutMs: 4_000 })
    const fresh = streamCalls[callsAtExhaustion]!
    check(
      'editing the query after exhaustion starts a fresh non-continuation request and clears the incomplete hint',
      restarted && fresh.query.query === 'zebrax' && fresh.options?.continuation === undefined
        && await settled(() => !screen.text().includes(t('session-search-incomplete'))
          && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 }),
      JSON.stringify({ restarted, fresh, text: screen.text() }),
    )
  } finally {
    screen.close()
    globalThis.setTimeout = originalSetTimeout
  }
}

{
  const failing = makeSearchStub()
  const errorScreen = await openReady({ search: failing })
  try {
    errorScreen.write('zebra')
    await settled(() => failing.calls.length === 1, { timeoutMs: 4_000 })
    const call = failing.calls[0]!
    call.resolve({ complete: false, hasMore: false, error: 'Full-text search failed · fixture index unavailable' })
    check(
      'index failure shows a controlled error while the local metadata filter keeps working',
      await settled(() => errorScreen.text().includes('fixture index unavailable') && errorScreen.text().includes('local zebra notes') && !errorScreen.text().includes('unrelated history'), { timeoutMs: 2_000 }),
      errorScreen.text(),
    )
    errorScreen.write('\u007f\u007f\u007f\u007f\u007f')
    check('error state clears once the query is cleared', await settled(() => !errorScreen.text().includes('fixture index unavailable') && errorScreen.text().includes('Current conversation'), { timeoutMs: 2_000 }), errorScreen.text())
  } finally {
    errorScreen.close()
  }

  // Legacy DSH host / non-DSH backend: no capability flags -> local filter only.
  for (const variant of [
    { label: 'legacy DSH host', config: { search: undefined, searchAvailable: undefined } },
    { label: 'non-DSH backend', config: { search: undefined, searchAvailable: undefined, backendId: 'claude' as const } },
  ] as const) {
    const screen = await openReady(variant.config)
    try {
      screen.write('zebra')
      check(
        `${variant.label}: typing filters locally and shows no search indicator`,
        await settled(() => screen.text().includes('local zebra notes') && !screen.text().includes('unrelated history')
          && !screen.text().includes(t('session-search-searching')) && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 }),
        screen.text(),
      )
    } finally {
      screen.close()
    }
  }
}

// 3.6 retry timers are cancelled by query change, workspace switch, Esc and
// unmount; no old query is retried after the cancellation window.
console.log('content search: retry cancellation on query/workspace/Esc/unmount')
{
  const beginIndexing = async (screen: Screen, search: ReturnType<typeof makeSearchStub>): Promise<SearchCall> => {
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const call = search.calls[0]!
    call.resolve({ complete: false, hasMore: false, progress: { state: 'indexing' } })
    await settled(() => screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 })
    return call
  }
  const search1 = makeSearchStub()
  const s1 = await openReady({ search: search1 })
  const search2 = makeSearchStub()
  const s2 = await openReady({ search: search2 })
  const search3 = makeSearchStub()
  const s3 = await openReady({ search: search3 })
  const search4 = makeSearchStub()
  const s4 = await openReady({ search: search4 })
  try {
    // Query change.
    const call1 = await beginIndexing(s1, search1)
    s1.write('x')
    await settled(() => search1.calls.length === 2, { timeoutMs: 4_000 })
    check(
      'typing a new query during the retry backoff aborts the old attempt and starts only the new query',
      call1.signal.aborted === true && search1.calls[1]!.query === 'zebrax',
      JSON.stringify({ aborted: call1.signal.aborted, calls: search1.calls.map(call => call.query) }),
    )
    const count1 = search1.calls.length
    // Workspace switch.
    const call2 = await beginIndexing(s2, search2)
    s2.write('\u001b[D')
    await settled(() => s2.lines().some(line => /^\s*❯\s+▣ Alpha/u.test(line)), { timeoutMs: 2_000 })
    s2.write('\u001b[B')
    await settled(() => s2.text().includes('Sessions in Beta'), { timeoutMs: 2_000 })
    await settled(() => search2.calls.length === 2, { timeoutMs: 4_000 })
    check(
      'switching workspace during the retry backoff aborts the old attempt and scopes the new query to Beta',
      call2.signal.aborted === true && search2.calls[1]!.workspacePaths[0] === betaDir,
      JSON.stringify({ aborted: call2.signal.aborted, paths: search2.calls[1]?.workspacePaths }),
    )
    const count2 = search2.calls.length
    // Esc.
    const call3 = await beginIndexing(s3, search3)
    s3.write('\u001b')
    await settled(() => call3.signal.aborted === true && !s3.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 })
    const count3 = search3.calls.length
    // Unmount.
    const call4 = await beginIndexing(s4, search4)
    s4.close()
    await settled(() => call4.signal.aborted === true, { timeoutMs: 1_000 })
    const count4 = search4.calls.length

    await sleep(2_300) // 固定窗:墙钟 等待 2s 首轮重试窗口，验证取消后的旧查询不再重试
    check('query change leaves no old-query retry behind', search1.calls.length === count1 && !search1.calls.some(call => call.continuation), `calls=${search1.calls.length}`)
    check('workspace switch leaves no old-workspace retry behind', search2.calls.length === count2 && !search2.calls.some(call => call.continuation), `calls=${search2.calls.length}`)
    check('Esc leaves no retry behind', search3.calls.length === count3 && search3.calls.length === 1, `calls=${search3.calls.length}`)
    check('unmount leaves no retry behind', search4.calls.length === count4 && search4.calls.length === 1, `calls=${search4.calls.length}`)
  } finally {
    s1.close()
    s2.close()
    s3.close()
    s4.close()
  }
}

// 3.7 path normalization bridge: a session the local grouping already places
// under the selected workspace (trailing slash / Windows case) is included in
// the provider's exact-match scope without widening to another workspace.
console.log('content search: workspace path spelling bridge (Q1)')
{
  const trailing = `${alphaDir}/`
  // On POSIX a backslash is an ordinary filename character; the historical
  // `samePath` normalization maps it to `/`, so this spelling would wrongly
  // enter the exact-match scope without the platform-aware bridge helper.
  const backslash = alphaDir.replace(/\//gu, '\\')
  const variantSessions = [
    session({ id: 'current-ses', title: { text: 'Current conversation', source: 'prompt' }, updatedAt: now - 500 }),
    session({ id: 'local-one', cwd: alphaDir, title: { text: 'local zebra notes', source: 'prompt' }, updatedAt: now - 2_000 }),
    session({ id: 'trailing-one', cwd: trailing, title: { text: 'trailing zebra notes', source: 'prompt' }, updatedAt: now - 1_500 }),
    session({ id: 'backslash-one', cwd: backslash, title: { text: 'backslash zebra notes', source: 'prompt' }, updatedAt: now - 1_200 }),
    session({ id: 'beta-one', cwd: betaDir, title: { text: 'beta history', source: 'prompt' }, updatedAt: now - 1_000 }),
  ]
  const search = makeSearchStub()
  const screen = await openReady({ search, sessions: variantSessions, registry: [{ id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 }] })
  try {
    check('path bridge: trailing-slash session is grouped under the workspace row', screen.text().includes('trailing zebra notes'), screen.text())
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    check(
      'path bridge: search scope carries canonical workspace path plus grouped session spelling only',
      JSON.stringify(search.calls[0]!.workspacePaths) === JSON.stringify([alphaDir, trailing]),
      JSON.stringify(search.calls[0]!.workspacePaths),
    )
    search.calls[0]!.onBatch([hit('trailing-one', 'response', 'variant zebra hit', 'zebra')])
    check(
      'path bridge: provider hit for the variant cwd renders on the grouped row',
      await settled(() => screen.text().includes('[Reply]') && screen.text().includes('variant zebra hit'), { timeoutMs: 2_000 }),
      screen.text(),
    )
    search.calls[0]!.resolve({ complete: true, hasMore: false })
  } finally {
    screen.close()
  }
  const entry = { id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0, from: 'registry' as const }
  const helperPaths = contentSearchWorkspacePaths(
    entry,
    [
      session({ id: 'a', cwd: alphaDir }),
      session({ id: 'b', cwd: trailing }),
      session({ id: 'c', cwd: backslash }),
      session({ id: 'd', cwd: betaDir }),
    ],
    'linux',
  )
  check(
    'path bridge helper POSIX: trailing slash included, backslash spelling excluded, canonical path first',
    JSON.stringify(helperPaths) === JSON.stringify([alphaDir, trailing]),
    JSON.stringify(helperPaths),
  )
  const winEntry = { id: 'w-win', path: 'C:\\Work\\Proj', title: 'Proj', present: true, sessionCount: 0, from: 'registry' as const }
  const winPaths = contentSearchWorkspacePaths(
    winEntry,
    [
      session({ id: 'w1', cwd: 'c:/work/proj/' }),
      session({ id: 'w2', cwd: 'C:\\Work\\Proj' }),
      session({ id: 'w3', cwd: 'C:/Work\\Proj' }),
      session({ id: 'w4', cwd: 'D:\\Work\\Proj' }),
      session({ id: 'w5', cwd: '' }),
    ],
    'win32',
  )
  check(
    'path bridge helper win32: case/separator/trailing variants included, other drive/empty excluded',
    JSON.stringify(winPaths) === JSON.stringify(['C:\\Work\\Proj', 'c:/work/proj/', 'C:/Work\\Proj']),
    JSON.stringify(winPaths),
  )
  const equalities: readonly { readonly label: string; readonly actual: boolean; readonly expected: boolean }[] = [
    { label: 'POSIX trailing slash', actual: sameContentSearchWorkspacePath('/repo/proj/', '/repo/proj', 'linux'), expected: true },
    { label: 'POSIX backslash is a filename character', actual: sameContentSearchWorkspacePath('/repo\\proj', '/repo/proj', 'linux'), expected: false },
    { label: 'POSIX root slashes', actual: sameContentSearchWorkspacePath('///', '/', 'linux'), expected: true },
    { label: 'POSIX empty strings', actual: sameContentSearchWorkspacePath('', '', 'linux'), expected: true },
    { label: 'win32 case+separator+trailing', actual: sameContentSearchWorkspacePath('C:\\Work\\Proj\\', 'c:/work/proj', 'win32'), expected: true },
    { label: 'win32 mixed separators', actual: sameContentSearchWorkspacePath('C:/Work\\Proj', 'c:\\work\\proj', 'win32'), expected: true },
    { label: 'win32 UNC case+separators', actual: sameContentSearchWorkspacePath('\\\\Server\\Share\\Dir\\', '//server/share/dir', 'win32'), expected: true },
    { label: 'win32 other drive', actual: sameContentSearchWorkspacePath('C:\\Work\\Proj', 'D:\\Work\\Proj', 'win32'), expected: false },
    { label: 'win32 root', actual: sameContentSearchWorkspacePath('C:\\', 'c:/', 'win32'), expected: true },
  ]
  for (const item of equalities) {
    check(`path bridge equality: ${item.label}`, item.actual === item.expected, JSON.stringify(item))
  }
  const hiddenPosix = hiddenContentSearchSessionIds(
    [
      session({ id: 'arch-back', cwd: backslash, archived: true }),
      session({ id: 'arch-slash', cwd: trailing, archived: true }),
    ],
    'none',
    alphaDir,
    'linux',
  )
  check(
    'path bridge hidden ids POSIX: trailing-slash session excluded, backslash spelling stays outside',
    JSON.stringify(hiddenPosix) === JSON.stringify(['arch-slash']),
    JSON.stringify(hiddenPosix),
  )
  const hiddenWin = hiddenContentSearchSessionIds(
    [session({ id: 'arch-win', cwd: 'c:/work/proj/', archived: true })],
    'none',
    'C:\\Work\\Proj',
    'win32',
  )
  check('path bridge hidden ids win32: case/separator/trailing variant matched', JSON.stringify(hiddenWin) === JSON.stringify(['arch-win']), JSON.stringify(hiddenWin))
}

// 3.7b R1: a cold-start listing that arrives after the first search completes
// can add a platform-equivalent cwd spelling; the active search must re-run
// once with the expanded scope, while a same-path listing update must not
// restart it.
console.log('content search: cold-start listing path expansion (R1)')
{
  const trailing = `${alphaDir}/`
  const deferredSessions = [
    session({ id: 'current-ses', title: { text: 'Current conversation', source: 'prompt' }, updatedAt: now - 500 }),
    session({ id: 'local-one', cwd: alphaDir, title: { text: 'local zebra notes', source: 'prompt' }, updatedAt: now - 2_000 }),
    session({ id: 'trailing-one', cwd: trailing, title: { text: 'trailing zebra notes', source: 'prompt' }, updatedAt: now - 1_500 }),
  ]
  let releaseListing!: () => void
  const listingGate = new Promise<readonly unknown[]>(resolve => { releaseListing = () => resolve(deferredSessions) })
  let listingCalls = 0
  const search = makeSearchStub()
  const screen = await mountScreen({
    search,
    registry: [{ id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 }],
    listSessionsImpl: async () => {
      listingCalls += 1
      return listingCalls === 1 ? await listingGate : deferredSessions
    },
  })
  try {
    await settled(() => screen.text().includes('Sessions in Alpha'), { timeoutMs: 5_000 })
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    check(
      'R1 cold start: first search runs with canonical workspace path while listing is pending',
      JSON.stringify(search.calls[0]!.workspacePaths) === JSON.stringify([alphaDir]),
      JSON.stringify(search.calls[0]!.workspacePaths),
    )
    search.calls[0]!.resolve({ complete: true, hasMore: false })
    await settled(() => !screen.text().includes(t('session-search-searching'))
      && !screen.text().includes(t('session-search-indexing')), { timeoutMs: 2_000 })
    releaseListing()
    await settled(() => search.calls.length === 2, { timeoutMs: 5_000 })
    check(
      'R1 cold start: late variant-cwd listing triggers exactly one supplemental search with the expanded scope',
      search.calls.length === 2 && search.calls[1]!.query === 'zebra'
        && search.calls[1]!.continuation === false
        && JSON.stringify(search.calls[1]!.workspacePaths) === JSON.stringify([alphaDir, trailing]),
      JSON.stringify({ calls: search.calls.map(call => ({ paths: call.workspacePaths, continuation: call.continuation })) }),
    )
    search.calls[1]!.onBatch([hit('trailing-one', 'response', 'VARIANT zebra hit', 'zebra')])
    check(
      'R1 cold start: body-only hit for the late variant cwd renders on its grouped row',
      await settled(() => screen.text().includes('VARIANT zebra hit') && screen.text().includes('[Reply]'), { timeoutMs: 2_000 }),
      screen.text(),
    )
    search.calls[1]!.resolve({ complete: true, hasMore: false })
    await sleep(200) // 固定窗:探针 补充搜索完成后不得再自动重启
    check('R1 cold start: no search is restarted after the supplemental request settles', search.calls.length === 2, `calls=${search.calls.length}`)
  } finally {
    releaseListing()
    screen.close()
  }
}
{
  const first = [
    session({ id: 'current-ses', title: { text: 'Current conversation', source: 'prompt' }, updatedAt: now - 500 }),
    session({ id: 'local-one', cwd: alphaDir, title: { text: 'local zebra notes', source: 'prompt' }, updatedAt: now - 2_000 }),
  ]
  let listing = first
  let listingCalls = 0
  const search = makeSearchStub()
  const screen = await openReady({
    search,
    sessions: first,
    registry: [{ id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 }],
    listSessionsImpl: async () => {
      listingCalls += 1
      return listing
    },
  })
  try {
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    search.calls[0]!.onBatch([hit('local-one', 'response', 'KEEP zebra hit', 'zebra')])
    search.calls[0]!.resolve({ complete: true, hasMore: false })
    await settled(() => screen.text().includes('KEEP zebra hit'), { timeoutMs: 2_000 })
    listing = [
      ...first,
      session({ id: 'local-two', cwd: alphaDir, title: { text: 'second zebra notes', source: 'prompt' }, updatedAt: now - 1_000 }),
    ]
    screen.write('\u000c')
    await settled(() => listingCalls >= 2 && screen.text().includes('second zebra notes'), { timeoutMs: 4_000 })
    await sleep(200) // 固定窗:探针 同路径 listing 更新不得重启搜索
    check(
      'R1 same-path listing update does not restart the search or drop existing hits',
      search.calls.length === 1 && screen.text().includes('KEEP zebra hit'),
      JSON.stringify({ calls: search.calls.length, listingCalls, text: screen.text() }),
    )
  } finally {
    screen.close()
  }
}

// 3.8 60-column inline/fullscreen rendering with a long CJK+emoji match.
console.log('content search: row rendering at 60 columns (inline + fullscreen)')
for (const inline of [false, true]) {
  const search = makeSearchStub()
  const screen = await mountScreen({
    sessions: fixtureSessions.filter(sessionRow => (sessionRow as { id: string }).id !== 'current-ses'),
    cwd: alphaDir,
    search,
    cols: 60,
    inline,
  })
  try {
    await settled(() => screen.text().includes('Sessions in Alpha') && screen.text().includes('local zebra notes'), { timeoutMs: 6_000 })
    screen.write('zebra')
    await settled(() => search.calls.length === 1, { timeoutMs: 4_000 })
    const call = search.calls[0]!
    const rawSnippet = '前文 \u001b[31m目标词\u001b[0m 😀 长片段内容继续延伸用于验证裁剪与高亮定位 后面还有更多文字'
    call.onBatch([hit('body-one', 'response', rawSnippet, '目标词')])
    call.resolve({ complete: true, hasMore: false })
    const label = inline ? 'inline' : 'fullscreen'
    check(
      `${label} 60 cols: match row renders label and centred highlighted snippet`,
      await settled(() => screen.text().includes('unrelated history') && screen.text().includes('[Reply]') && screen.text().includes('目标词'), { timeoutMs: 3_000 }),
      screen.text(),
    )
    const lines = screen.lines()
    check(
      `${label} 60 cols: no rendered line exceeds 60 display cells`,
      lines.every(line => stringWidth(line.trimEnd()) <= 60 && !line.includes('\u001b')),
      lines.map(line => `${stringWidth(line.trimEnd())}:${line}`).join('\n'),
    )
    const row = lines.findIndex(line => line.includes('unrelated history'))
    const snippetRow = row >= 0 ? lines[row + 1] ?? '' : ''
    check(
      `${label} 60 cols: title and snippet occupy exactly two adjacent rows`,
      row >= 0 && snippetRow.includes('[Reply]') && snippetRow.includes('目标词') && !(lines[row + 2] ?? '').includes('更多文字'),
      `row=${row}\n${lines.join('\n')}`,
    )
    const match = screen.find('目标词')
    const plain = screen.find('前文')
    const targetCell = match === null ? undefined : screen.cell(match.col, match.row)
    const baseCell = plain === null
      ? (match === null ? undefined : screen.cell(0, match.row))
      : screen.cell(plain.col, plain.row)
    check(
      `${label} 60 cols: highlighted match is bold and colour-emphasised`,
      targetCell !== undefined && baseCell !== undefined && targetCell.isBold() && targetCell.getFgColor() !== baseCell.getFgColor(),
      JSON.stringify({ match, targetFg: targetCell?.getFgColor(), baseFg: baseCell?.getFgColor(), bold: targetCell?.isBold() }),
    )
    if (CAPTURE) {
      console.log(`\n--- captured ${label} 60-col frame ---`)
      console.log(lines.map(line => line.trimEnd()).join('\n'))
      console.log('--- end capture ---\n')
    }
  } finally {
    screen.close()
  }
}

rmSync(sandbox, { recursive: true, force: true })
console.log(failures === 0 ? '\nAll session-search checks passed.' : `\n${failures} check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
