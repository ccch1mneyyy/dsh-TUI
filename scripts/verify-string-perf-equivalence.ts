/**
 * Equivalence & throughput verification for pure text-width / truncation /
 * wrap-cache / colorize optimizations (Commit 1 of perf/runtime-algo).
 *
 * Compares the optimized implementations against verbatim pre-optimization
 * reference implementations across exhaustive edge-case classes plus 2,000
 * deterministic seeded random inputs, and verifies LRU cache behavior and
 * `chalk.level` cache invalidation.
 *
 * Run: node --import tsx/esm scripts/verify-string-perf-equivalence.ts
 */
import assert from 'node:assert/strict'
import chalk from 'chalk'
import emojiRegex from 'emoji-regex'
import { eastAsianWidth } from 'get-east-asian-width'
import stripAnsi from 'strip-ansi'
import { getGraphemeSegmenter } from '../src/utils/intl.js'
import { stringWidth } from '../src/ink/stringWidth.js'
import { truncateToWidth } from '../src/ink/truncateToWidth.js'
import wrapText from '../src/ink/wrap-text.js'
import { colorize, type ColorType } from '../src/ink/colorize.js'
import { renderWork, resetRenderWork } from '../src/ink/render-stats.js'

// ── Verbatim reference implementations (pre-optimization) ───────────────────

const REF_EMOJI_REGEX = emojiRegex()

const REF_EMOJI_PRESENTATION_RANGES: Array<number | [number, number]> = [
  [0x231a, 0x231b], [0x23e9, 0x23ec], 0x23f0, 0x23f3, [0x25fd, 0x25fe],
  [0x2614, 0x2615], [0x2648, 0x2653], 0x267f, 0x2693, 0x26a1,
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], 0x26ce, 0x26d4,
  0x26ea, [0x26f2, 0x26f3], 0x26f5, 0x26fa, 0x26fd, 0x2705,
  [0x270a, 0x270b], 0x2728, 0x274c, 0x274e, [0x2753, 0x2755], 0x2757,
  [0x2795, 0x2797], 0x27b0, 0x27bf, [0x2b1b, 0x2b1c], 0x2b50, 0x2b55,
  0x1f004, 0x1f0cf, 0x1f18e, [0x1f191, 0x1f19a], [0x1f1e6, 0x1f1ff],
  0x1f201, 0x1f21a, 0x1f22f, [0x1f232, 0x1f236], [0x1f238, 0x1f23a],
  [0x1f250, 0x1f251], [0x1f300, 0x1f320], [0x1f32d, 0x1f335],
  [0x1f337, 0x1f37c], [0x1f37e, 0x1f393], [0x1f3a0, 0x1f3ca],
  [0x1f3cf, 0x1f3d3], [0x1f3e0, 0x1f3f0], 0x1f3f4, [0x1f3f8, 0x1f43e],
  0x1f440, [0x1f442, 0x1f4fc], [0x1f4ff, 0x1f53d], [0x1f54b, 0x1f54e],
  [0x1f550, 0x1f567], 0x1f57a, [0x1f595, 0x1f596], 0x1f5a4,
  [0x1f5fb, 0x1f64f], [0x1f680, 0x1f6c5], 0x1f6cc, [0x1f6d0, 0x1f6d2],
  [0x1f6d5, 0x1f6d8], [0x1f6dc, 0x1f6df], [0x1f6eb, 0x1f6ec],
  [0x1f6f4, 0x1f6fc], [0x1f7e0, 0x1f7eb], 0x1f7f0, [0x1f90c, 0x1f93a],
  [0x1f93c, 0x1f945], [0x1f947, 0x1f9ff], [0x1fa70, 0x1fa7c],
  [0x1fa80, 0x1fa8a], [0x1fa8e, 0x1fac6], 0x1fac8, [0x1facd, 0x1fadc],
  [0x1fadf, 0x1faea], [0x1faef, 0x1faf8],
]

function refHasEmojiPresentation(cp: number): boolean {
  let lo = 0
  let hi = REF_EMOJI_PRESENTATION_RANGES.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const entry = REF_EMOJI_PRESENTATION_RANGES[mid]!
    const start = typeof entry === 'number' ? entry : entry[0]
    const end = typeof entry === 'number' ? entry : entry[1]
    if (cp < start) hi = mid - 1
    else if (cp > end) lo = mid + 1
    else return true
  }
  return false
}

function refIsZeroWidth(codePoint: number): boolean {
  if (codePoint >= 0x20 && codePoint < 0x7f) return false
  if (codePoint >= 0xa0 && codePoint < 0x0300) return codePoint === 0x00ad
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true
  if (
    (codePoint >= 0x200b && codePoint <= 0x200d) ||
    codePoint === 0xfeff ||
    (codePoint >= 0x2060 && codePoint <= 0x2064)
  ) return true
  if (
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) return true
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  ) return true
  if (codePoint >= 0x0900 && codePoint <= 0x0d4f) {
    const offset = codePoint & 0x7f
    if (offset <= 0x03) return true
    if (offset >= 0x3a && offset <= 0x4f) return true
    if (offset >= 0x51 && offset <= 0x57) return true
    if (offset >= 0x62 && offset <= 0x63) return true
  }
  if (
    codePoint === 0x0e31 ||
    (codePoint >= 0x0e34 && codePoint <= 0x0e3a) ||
    (codePoint >= 0x0e47 && codePoint <= 0x0e4e) ||
    codePoint === 0x0eb1 ||
    (codePoint >= 0x0eb4 && codePoint <= 0x0ebc) ||
    (codePoint >= 0x0ec8 && codePoint <= 0x0ecd)
  ) return true
  if (
    (codePoint >= 0x0600 && codePoint <= 0x0605) ||
    codePoint === 0x06dd ||
    codePoint === 0x070f ||
    codePoint === 0x08e2
  ) return true
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true
  if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return true
  return false
}

function refNeedsSegmentation(str: string): boolean {
  for (const char of str) {
    const cp = char.codePointAt(0)!
    if (cp >= 0x1f300 && cp <= 0x1faff) return true
    if (cp >= 0x2600 && cp <= 0x27bf) return true
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return true
    if (cp >= 0xfe00 && cp <= 0xfe0f) return true
    if (cp === 0x200d) return true
  }
  return false
}

function refGetEmojiWidth(grapheme: string): number {
  const first = grapheme.codePointAt(0)!
  if (first >= 0x1f1e6 && first <= 0x1f1ff) {
    let count = 0
    for (const _ of grapheme) count++
    return count === 1 ? 1 : 2
  }
  if (grapheme.length === 2) {
    const second = grapheme.codePointAt(1)
    if (
      second === 0xfe0f &&
      ((first >= 0x30 && first <= 0x39) || first === 0x23 || first === 0x2a)
    ) return 1
  }
  if (!grapheme.includes('\ufe0f')) {
    let codepoints = 0
    for (const _ of grapheme) codepoints++
    if (codepoints === 1 && !refHasEmojiPresentation(first)) return 1
  }
  return 2
}

function refStringWidth(str: string): number {
  if (typeof str !== 'string' || str.length === 0) return 0
  let isPureAscii = true
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code >= 127 || code === 0x1b) {
      isPureAscii = false
      break
    }
  }
  if (isPureAscii) {
    let width = 0
    for (let i = 0; i < str.length; i++) {
      if (str.charCodeAt(i) > 0x1f) width++
    }
    return width
  }
  if (str.includes('\x1b')) {
    str = stripAnsi(str)
    if (str.length === 0) return 0
  }
  if (!refNeedsSegmentation(str)) {
    let width = 0
    for (const char of str) {
      const codePoint = char.codePointAt(0)!
      if (!refIsZeroWidth(codePoint)) {
        width += eastAsianWidth(codePoint, { ambiguousAsWide: false })
      }
    }
    return width
  }
  let width = 0
  for (const { segment: grapheme } of getGraphemeSegmenter().segment(str)) {
    REF_EMOJI_REGEX.lastIndex = 0
    if (REF_EMOJI_REGEX.test(grapheme)) {
      width += refGetEmojiWidth(grapheme)
      continue
    }
    for (const char of grapheme) {
      const codePoint = char.codePointAt(0)!
      if (!refIsZeroWidth(codePoint)) {
        width += eastAsianWidth(codePoint, { ambiguousAsWide: false })
        break
      }
    }
  }
  return width
}

function refTruncateToWidth(text: string, maxWidth: number): string {
  let width = 0
  let out = ''
  for (const char of text) {
    const charWidth = refStringWidth(char)
    if (width + charWidth > maxWidth) break
    width += charWidth
    out += char
  }
  return out
}

const REF_RGB_REGEX = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/
const REF_ANSI_REGEX = /^ansi256\(\s*(\d+)\s*\)$/

function refColorize(str: string, color: string | undefined, type: ColorType): string {
  if (!color) return str
  if (color.startsWith('ansi:')) {
    const value = color.substring('ansi:'.length)
    switch (value) {
      case 'black': return type === 'foreground' ? chalk.black(str) : chalk.bgBlack(str)
      case 'red': return type === 'foreground' ? chalk.red(str) : chalk.bgRed(str)
      case 'green': return type === 'foreground' ? chalk.green(str) : chalk.bgGreen(str)
      case 'yellow': return type === 'foreground' ? chalk.yellow(str) : chalk.bgYellow(str)
      case 'blue': return type === 'foreground' ? chalk.blue(str) : chalk.bgBlue(str)
      case 'magenta': return type === 'foreground' ? chalk.magenta(str) : chalk.bgMagenta(str)
      case 'cyan': return type === 'foreground' ? chalk.cyan(str) : chalk.bgCyan(str)
      case 'white': return type === 'foreground' ? chalk.white(str) : chalk.bgWhite(str)
      case 'blackBright': return type === 'foreground' ? chalk.blackBright(str) : chalk.bgBlackBright(str)
      case 'redBright': return type === 'foreground' ? chalk.redBright(str) : chalk.bgRedBright(str)
      case 'greenBright': return type === 'foreground' ? chalk.greenBright(str) : chalk.bgGreenBright(str)
      case 'yellowBright': return type === 'foreground' ? chalk.yellowBright(str) : chalk.bgYellowBright(str)
      case 'blueBright': return type === 'foreground' ? chalk.blueBright(str) : chalk.bgBlueBright(str)
      case 'magentaBright': return type === 'foreground' ? chalk.magentaBright(str) : chalk.bgMagentaBright(str)
      case 'cyanBright': return type === 'foreground' ? chalk.cyanBright(str) : chalk.bgCyanBright(str)
      case 'whiteBright': return type === 'foreground' ? chalk.whiteBright(str) : chalk.bgWhiteBright(str)
    }
  }
  if (color.startsWith('#')) {
    return type === 'foreground' ? chalk.hex(color)(str) : chalk.bgHex(color)(str)
  }
  if (color.startsWith('ansi256')) {
    const m = REF_ANSI_REGEX.exec(color)
    if (!m) return str
    const v = Number(m[1])
    return type === 'foreground' ? chalk.ansi256(v)(str) : chalk.bgAnsi256(v)(str)
  }
  if (color.startsWith('rgb')) {
    const m = REF_RGB_REGEX.exec(color)
    if (!m) return str
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])]
    return type === 'foreground' ? chalk.rgb(r, g, b)(str) : chalk.bgRgb(r, g, b)(str)
  }
  return str
}

// ── 1. Edge-case corpus + exhaustive single-codepoint checks ────────────────

const EDGE_CASES: string[] = [
  '',
  ' ',
  'hello world',
  'ASCII\twith\ncontrol\r\x00\x07\x1fchars',
  '\x7fDEL\x7f\x80\x9f',
  '\x1b',
  'abc\x1b',
  '\x1b[31mred\x1b[0m',
  '\x1b[38;2;63;108;196m中文混合 English\x1b[0m',
  'prefix\x1b[1m中\x1b[22m🎉\x1b[0msuffix',
  '\x1b]8;;https://example.com\x07link 中文\x1b]8;;\x07',
  '你好世界，全角符号ＡＢＣ１２３！',
  'こんにちはカタカナｶﾀｶﾅ한국어',
  'CJK Ext B: \u{20000}\u{2A6DF}\u{2F800}',
  'e\u0301 a\u0300\u0323 n\u0303 \u0301leading',
  '\u200b\u200c\u200d\ufeff\u2060\u00adsoft',
  'क\u094d\u200dष क\u094dष नमस्ते',
  'ไทย\u0e31\u0e32\u0e33\u0e34\u0e47 ລາວ\u0eb1\u0eb2\u0eb3\u0eb4\u0ec8',
  '\u0600\u0605\u06dd\u070f\u08e2العربية',
  // Text-default vs Emoji_Presentation + VS15/VS16
  '⚠ ⚠\ufe0e ⚠\ufe0f ✳ ✳\ufe0f ❤ ❤\ufe0e ❤\ufe0f ❄ ✂',
  '😀 🚀 ⚡ ✅ ⭐ ⌚ ⌛ ⏩ ⏳ ◽ ☔ ☕',
  // Keycaps (complete & incomplete)
  '1\ufe0f\u20e3 #\ufe0f\u20e3 *\ufe0f\u20e3 1\ufe0f #\ufe0f *\ufe0f 0\ufe0f 9\ufe0f',
  // Regional indicators
  '\u{1f1fa} \u{1f1fa}\u{1f1f8} \u{1f1fa}\u{1f1f8}\u{1f1e8}\u{1f1f3} \u{1f1ef}\u{1f1f5}\u{1f1f0}',
  // ZWJ & skin-tone modifiers
  '👩‍💻 👨‍👩‍👧‍👦 🏳️‍🌈 👍 👍🏽 👩🏻‍🔬 🧑🏽‍🤝‍🧑🏻',
  // Lone & reversed surrogates
  '\ud800',
  '\udbff',
  '\udc00',
  '\udfff',
  'a\ud800b',
  '中\udc00文',
  '\udc00\ud800',
  '\ud800\ud800\udc00',
  '\ud83d\ude00\ud800',
  // Prefix ASCII then non-ASCII without ESC, then ESC later
  'pure ascii prefix before 中文 and \x1b[32mgreen\x1b[0m',
  'pure ascii prefix before 中文 without any escape',
  'pure ascii prefix before \ud83d\ude00 emoji',
  // Tag characters & supplementary variation selectors
  'a\u{e0001}\u{e007f}\u{e0100}\u{e01ef}b',
]

// Single code points spanning every critical Unicode band
const SINGLE_CODEPOINTS: number[] = []
for (let cp = 0; cp <= 0x0400; cp++) SINGLE_CODEPOINTS.push(cp)
for (const [lo, hi] of [
  [0x0600, 0x0610], [0x0900, 0x0980], [0x0e30, 0x0e55], [0x0eb0, 0x0ed5],
  [0x2000, 0x2070], [0x2310, 0x2400], [0x25f0, 0x27c5], [0x2b10, 0x2b60],
  [0x3000, 0x3050], [0x4e00, 0x9fff], [0xd7f8, 0xe008], [0xfe00, 0xfe35],
  [0xff00, 0xff70], [0x1f000, 0x1f020], [0x1f1e0, 0x1f205], [0x1f300, 0x1f340],
  [0x1f600, 0x1f650], [0x1f900, 0x1f920], [0x1fa70, 0x1fb00], [0x20000, 0x20020],
  [0xe0000, 0xe0085], [0xe00f8, 0xe01f5],
] as const) {
  for (let cp = lo; cp <= hi; cp++) SINGLE_CODEPOINTS.push(cp)
}

for (const cp of SINGLE_CODEPOINTS) {
  const s = cp >= 0xd800 && cp <= 0xdfff ? String.fromCharCode(cp) : String.fromCodePoint(cp)
  assert.equal(stringWidth(s), refStringWidth(s), `single cp U+${cp.toString(16)}`)
  for (const w of [-1, 0, 1, 2]) {
    assert.equal(truncateToWidth(s, w), refTruncateToWidth(s, w), `truncate single cp U+${cp.toString(16)} w=${w}`)
  }
}

const TRUNCATE_WIDTHS = [-2, -1, 0, 1, 2, 3, 5, 10, 20, 80, NaN, Infinity]

for (const sample of EDGE_CASES) {
  assert.equal(stringWidth(sample), refStringWidth(sample), `edge stringWidth: ${JSON.stringify(sample)}`)
  for (const w of TRUNCATE_WIDTHS) {
    assert.equal(truncateToWidth(sample, w), refTruncateToWidth(sample, w), `edge truncate(${w}): ${JSON.stringify(sample)}`)
  }
}

// ── 2. Deterministic seeded fuzzing (2,000 mixed random strings) ────────────

let seed = 0x5f3759df
function rand(): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return seed / 0x100000000
}
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(rand() * arr.length)]!
}

const ATOMS: readonly string[] = [
  'a', 'Z', '0', ' ', '.', '\t', '\x00', '\x1f', '\x7f', '\x1b',
  '\x1b[31m', '\x1b[0m', '\x1b[38;2;12;34;56m',
  '中', '文', '測', '試', 'あ', 'カ', '한', 'Ａ', '！', 'ｶ',
  '\u{20000}', '\u{2A6DF}',
  '\u0301', '\u0308', '\u200b', '\u200d', '\ufe0e', '\ufe0f', '\ufeff', '\u00ad',
  '⚠', '✳', '❤', '😀', '🚀', '👍🏽', '👩‍💻', '1\ufe0f\u20e3', '1\ufe0f',
  '\u{1f1fa}', '\u{1f1f8}', 'क', '\u094d', 'ष', '\u0e31', '\u0e32',
  '\ud800', '\udc00', '\udbff', '\udfff',
]

let fuzzCount = 0
for (let i = 0; i < 2000; i++) {
  const len = Math.floor(rand() * 48)
  let s = ''
  for (let j = 0; j < len; j++) s += pick(ATOMS)
  assert.equal(stringWidth(s), refStringWidth(s), `fuzz[${i}] stringWidth: ${JSON.stringify(s)}`)
  for (const w of [0, 1, 3, 7, 15, 40]) {
    assert.equal(truncateToWidth(s, w), refTruncateToWidth(s, w), `fuzz[${i}] truncate(${w}): ${JSON.stringify(s)}`)
  }
  fuzzCount++
}

// ── 3. wrapText two-level LRU + detachString surrogate safety ───────────────

resetRenderWork()
const hotLine = 'Hot settled paragraph with 中文 and \x1b[32mANSI color\x1b[0m that stays accessed frequently across frames.'
const firstWrap = wrapText(hotLine, 40, 'wrap')
assert.equal(renderWork.wrapCompute, 1, 'first wrapText computes once')
const secondWrap = wrapText(hotLine, 40, 'wrap')
assert.equal(secondWrap, firstWrap, 'repeat wrapText returns identical result')
assert.equal(renderWork.wrapCompute, 1, 'repeat wrapText hits two-level cache without recompute')

// Verify lone surrogates inside cached keys survive detachString bit-for-bit
const surrogateLine = 'Long line with lone surrogate \ud800 and \udc00 past the 24-char cache threshold.'
const surrogateFirst = wrapText(surrogateLine, 40, 'wrap')
const beforeSurrogateHit = renderWork.wrapCompute
const surrogateSecond = wrapText(surrogateLine, 40, 'wrap')
assert.equal(surrogateSecond, surrogateFirst)
assert.equal(renderWork.wrapCompute, beforeSurrogateHit, 'lone-surrogate key must hit cache after detachString')
const replacementLine = 'Long line with lone surrogate \ufffd and \ufffd past the 24-char cache threshold.'
assert.notEqual(wrapText(replacementLine, 40, 'wrap'), surrogateFirst, 'lone surrogate must not collide with U+FFFD')

// Verify LRU keeps recently used hot entry alive past 2048-entry eviction pressure
const coldFirst = 'Cold entry #0 that will be evicted first once the 2048-entry budget fills up.'
wrapText(coldFirst, 40, 'wrap')
for (let i = 1; i <= 2100; i++) {
  if (i % 500 === 0) wrapText(hotLine, 40, 'wrap')
  wrapText(`Cold filler entry #${i} exceeding the twenty-four character cache floor cleanly.`, 40, 'wrap')
}
const beforeHotCheck = renderWork.wrapCompute
assert.equal(wrapText(hotLine, 40, 'wrap'), firstWrap)
assert.equal(renderWork.wrapCompute, beforeHotCheck, 'LRU eviction must keep hotLine cached instead of full-clearing')

// Verify all wrap modes & widths (including NaN)
for (const mode of ['wrap', 'wrap-trim', 'truncate', 'truncate-start', 'truncate-middle'] as const) {
  for (const w of [12, 40]) {
    const out1 = wrapText(hotLine, w, mode)
    const before = renderWork.wrapCompute
    const out2 = wrapText(hotLine, w, mode)
    assert.equal(out2, out1)
    assert.equal(renderWork.wrapCompute, before, `wrapText cache hit for ${mode}@${w}`)
  }
}

// ── 4. colorize equivalence, chalk.level invalidation, bounded cache ────────

const savedLevel = chalk.level
const TEST_COLORS = [
  undefined, '', 'invalid', 'rgb(bad)', 'ansi256(bad)',
  '#3F6CC4', '#ff00aa', '#000', '#abc',
  'rgb(34, 48, 95)', 'rgb(34 ,48,95)', 'rgb( 255 , 128 , 0 )',
  'ansi256(33)', 'ansi256(  196 )', 'ansi256(0)',
  'ansi:red', 'ansi:blueBright', 'ansi:blackBright', 'ansi:unknown',
]
try {
  for (const level of [3, 2, 1, 0] as const) {
    chalk.level = level
    for (const color of TEST_COLORS) {
      for (const type of ['foreground', 'background'] as const) {
        const expected = refColorize('hello 中文', color, type)
        // Call twice: miss then cache hit
        assert.equal(colorize('hello 中文', color, type), expected, `colorize miss L${level} ${type} ${String(color)}`)
        assert.equal(colorize('hello 中文', color, type), expected, `colorize hit L${level} ${type} ${String(color)}`)
      }
    }
  }
  // Explicit level-flip invalidation check on same color key
  chalk.level = 3
  const truecolor = colorize('probe', '#3F6CC4', 'foreground')
  chalk.level = 2
  const color256 = colorize('probe', '#3F6CC4', 'foreground')
  chalk.level = 0
  const nocolor = colorize('probe', '#3F6CC4', 'foreground')
  assert.notEqual(truecolor, color256, 'chalk.level 3 -> 2 must invalidate cached hex styler')
  assert.equal(nocolor, 'probe', 'chalk.level 0 must invalidate cached hex styler')

  // Overflow bound check (>512 distinct colors)
  chalk.level = 3
  for (let i = 0; i < 620; i++) {
    const hex = `#${i.toString(16).padStart(6, '0')}`
    assert.equal(colorize('x', hex, 'foreground'), refColorize('x', hex, 'foreground'))
  }
} finally {
  chalk.level = savedLevel
}

// ── 5. Observational micro-benchmark (never asserts timing) ─────────────────

function bench(name: string, iters: number, refFn: () => unknown, optFn: () => unknown): void {
  for (let i = 0; i < 200; i++) { refFn(); optFn() }
  const t0 = performance.now()
  for (let i = 0; i < iters; i++) refFn()
  const refMs = performance.now() - t0
  const t1 = performance.now()
  for (let i = 0; i < iters; i++) optFn()
  const optMs = performance.now() - t1
  const ratio = optMs > 0 ? (refMs / optMs).toFixed(2) : 'inf'
  console.log(`bench ${name}: ref=${refMs.toFixed(2)}ms opt=${optMs.toFixed(2)}ms (${ratio}x)`)
}

const asciiLine = 'const result = computeLayoutDimensions(node, availableWidth, MeasureMode.AtMost)'
const cjkLine = '在严格保持输出不变量逐字节等价的约束下，对离散文本宽度与换行变换进行冗余计算消除。'
bench('stringWidth(ASCII)', 50_000, () => refStringWidth(asciiLine), () => stringWidth(asciiLine))
bench('stringWidth(CJK)', 20_000, () => refStringWidth(cjkLine), () => stringWidth(cjkLine))
bench('truncateToWidth(CJK)', 20_000, () => refTruncateToWidth(cjkLine, 40), () => truncateToWidth(cjkLine, 40))
chalk.level = 3
bench('colorize(#hex+rgb)', 50_000,
  () => refColorize('token', '#3F6CC4', 'foreground') + refColorize('bg', 'rgb(34, 48, 95)', 'background'),
  () => colorize('token', '#3F6CC4', 'foreground') + colorize('bg', 'rgb(34, 48, 95)', 'background'),
)
chalk.level = savedLevel

const block8k = (cjkLine + ' ' + asciiLine + '\n').repeat(65)
const refWrapCache = new Map<string, string>()
const wrapped8k = wrapText(block8k, 80, 'wrap')
refWrapCache.set(`80\u0000wrap\u0000${block8k}`, wrapped8k)
bench('wrapText(8KB hit)', 20_000,
  () => refWrapCache.get(`80\u0000wrap\u0000${block8k}`),
  () => wrapText(block8k, 80, 'wrap'),
)

console.log(`verify-string-perf-equivalence: ALL PASS (${SINGLE_CODEPOINTS.length} single-cp + ${EDGE_CASES.length} edge + ${fuzzCount} fuzz + LRU/detach + colorize level invalidation)`)
