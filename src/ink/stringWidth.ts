import emojiRegex from 'emoji-regex'
import { eastAsianWidth } from 'get-east-asian-width'
import stripAnsi from 'strip-ansi'
import { getGraphemeSegmenter } from '../utils/intl.js'

const EMOJI_REGEX = emojiRegex()
const EAW_OPTS = { ambiguousAsWide: false } as const

/**
 * Whether a code point can start or join a multi-codepoint grapheme cluster
 * (emoji, regional indicator, variation selector, ZWJ) that requires
 * Intl.Segmenter. Exported for sibling text helpers (e.g. truncateToWidth).
 */
export function isSegmentationTrigger(cp: number): boolean {
  if (cp >= 0x1f300 && cp <= 0x1faff) return true
  if (cp >= 0x2600 && cp <= 0x27bf) return true
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return true
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true
  if (cp === 0x200d) return true
  return false
}

/**
 * Display width of a single non-segmentation-triggering code point.
 * Equivalent to `stringWidth(String.fromCodePoint(cp))` when `!isSegmentationTrigger(cp)`.
 */
export function codePointSimpleWidth(cp: number): number {
  if (cp >= 0x20 && cp < 0x7f) return 1
  if (cp >= 0x4e00 && cp <= 0x9fff) return 2
  return isZeroWidth(cp) ? 0 : eastAsianWidth(cp, EAW_OPTS)
}

/**
 * Measure visible terminal cells using Unicode and ANSI rules.
 *
 * Get the display width of a string as it would appear in a terminal.
 *
 * This is a more accurate alternative to the string-width package that correctly handles
 * characters like ⚠ (U+26A0) which string-width incorrectly reports as width 2.
 *
 * The implementation uses eastAsianWidth directly with ambiguousAsWide: false,
 * which correctly treats ambiguous-width characters as narrow (width 1) as
 * recommended by the Unicode standard for Western contexts.
 */
function stringWidthJavaScript(str: string): number {
  if (typeof str !== 'string') {
    return 0
  }
  const len = str.length
  if (len === 0) {
    return 0
  }

  // Single-pass fast path: pure ASCII string (no ANSI codes, no wide chars)
  let asciiWidth = 0
  let nonAsciiAt = -1
  let hasEsc = false
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i)
    if (code >= 0x20 && code < 0x7f) {
      asciiWidth++
    } else if (code === 0x1b) {
      hasEsc = true
      nonAsciiAt = i
      break
    } else if (code >= 0x7f) {
      nonAsciiAt = i
      break
    }
    // Control chars 0x00..0x1f (excluding 0x1b) contribute 0 width.
  }
  if (nonAsciiAt === -1) {
    return asciiWidth
  }

  // Strip ANSI if escape character is present
  let startIndex = nonAsciiAt
  let width = asciiWidth
  if (hasEsc || str.indexOf('\x1b', nonAsciiAt + 1) !== -1) {
    str = stripAnsi(str)
    if (str.length === 0) {
      return 0
    }
    startIndex = 0
    width = 0
  }

  // Single-pass fast path: simple Unicode (no emoji, variation selectors, or joiners).
  // Walks UTF-16 code units without per-character string allocations; falls back to
  // Intl.Segmenter only if a segmentation-triggering code point is encountered.
  const cleanLen = str.length
  let needsSeg = false
  for (let i = startIndex; i < cleanLen; ) {
    const cu = str.charCodeAt(i)
    if (cu >= 0x20 && cu < 0x7f) {
      width += 1
      i += 1
      continue
    }
    if (cu >= 0x4e00 && cu <= 0x9fff) {
      width += 2
      i += 1
      continue
    }
    let cp: number
    let step: number
    if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < cleanLen) {
      const next = str.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cu - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        step = 2
      } else {
        cp = cu
        step = 1
      }
    } else {
      cp = cu
      step = 1
    }
    if (isSegmentationTrigger(cp)) {
      needsSeg = true
      break
    }
    if (!isZeroWidth(cp)) {
      width += eastAsianWidth(cp, EAW_OPTS)
    }
    i += step
  }
  if (!needsSeg) {
    return width
  }

  width = 0

  for (const { segment: grapheme } of getGraphemeSegmenter().segment(str)) {
    // Check for emoji first (most emoji sequences are width 2)
    EMOJI_REGEX.lastIndex = 0
    if (EMOJI_REGEX.test(grapheme)) {
      width += getEmojiWidth(grapheme)
      continue
    }

    // Calculate width for non-emoji graphemes
    // For grapheme clusters (like Devanagari conjuncts with virama+ZWJ), only count
    // the first non-zero-width character's width since the cluster renders as one glyph
    const gLen = grapheme.length
    for (let i = 0; i < gLen; ) {
      const cp = grapheme.codePointAt(i)!
      if (!isZeroWidth(cp)) {
        width += eastAsianWidth(cp, EAW_OPTS)
        break
      }
      i += cp > 0xffff ? 2 : 1
    }
  }

  return width
}

function getEmojiWidth(grapheme: string): number {
  const first = grapheme.codePointAt(0)!
  const isSingleCodePoint = grapheme.length === (first > 0xffff ? 2 : 1)
  // Regional indicators: single = 1, pair = 2
  if (first >= 0x1f1e6 && first <= 0x1f1ff) {
    return isSingleCodePoint ? 1 : 2
  }

  // Incomplete keycap: digit/symbol + VS16 without U+20E3
  if (grapheme.length === 2) {
    const second = grapheme.codePointAt(1)
    if (
      second === 0xfe0f &&
      ((first >= 0x30 && first <= 0x39) || first === 0x23 || first === 0x2a)
    ) {
      return 1
    }
  }

  // Single codepoint without VS16: only Emoji_Presentation=Yes characters
  // actually render as wide emoji. Text-default emoji (✳ U+2733, ⚠ U+26A0,
  // ❤ U+2764, ❄ U+2744, ✂ U+2702 …) render width 1 in terminals
  // (ghostty/kitty/iTerm2/xterm.js all agree) unless VS16 forces emoji
  // presentation. emoji-regex matches BOTH categories, so counting every
  // match as 2 desyncs the layout from the terminal: the spinner glyph ✳
  // measured 2 but painted 1, shifting the whole spinner row 1 column every
  // time the animation cycle hit it — leaving stray cells ("tthinking",
  // orphan "t" residue). VS16 sequences fall through to width 2 below.
  if (isSingleCodePoint && first !== 0xfe0f && !hasEmojiPresentation(first)) {
    return 1
  }

  return 2
}

/**
 * Emoji_Presentation=Yes codepoints (Unicode emoji-data.txt, merged
 * ranges). These render as wide emoji without VS16; everything else
 * emoji-regex matches is text-default and renders narrow.
 */
const EMOJI_PRESENTATION_RANGES: Array<number | [number, number]> = [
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

/** Binary search over the merged, sorted Emoji_Presentation ranges. */
function hasEmojiPresentation(cp: number): boolean {
  let lo = 0
  let hi = EMOJI_PRESENTATION_RANGES.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const entry = EMOJI_PRESENTATION_RANGES[mid]!
    const start = typeof entry === 'number' ? entry : entry[0]
    const end = typeof entry === 'number' ? entry : entry[1]
    if (cp < start) hi = mid - 1
    else if (cp > end) lo = mid + 1
    else return true
  }
  return false
}

function isZeroWidth(codePoint: number): boolean {
  // Fast path for common printable range
  if (codePoint >= 0x20 && codePoint < 0x7f) return false
  if (codePoint >= 0xa0 && codePoint < 0x0300) return codePoint === 0x00ad

  // Control characters
  if (codePoint <= 0x1f || (codePoint >= 0x7f && codePoint <= 0x9f)) return true

  // Zero-width and invisible characters
  if (
    (codePoint >= 0x200b && codePoint <= 0x200d) || // ZW space/joiner
    codePoint === 0xfeff || // BOM
    (codePoint >= 0x2060 && codePoint <= 0x2064) // Word joiner etc.
  ) {
    return true
  }

  // Variation selectors
  if (
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return true
  }

  // Combining diacritical marks
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f)
  ) {
    return true
  }

  // Indic script combining marks (covers Devanagari through Malayalam)
  if (codePoint >= 0x0900 && codePoint <= 0x0d4f) {
    // Signs and vowel marks at start of each script block
    const offset = codePoint & 0x7f
    if (offset <= 0x03) return true // Signs at block start
    if (offset >= 0x3a && offset <= 0x4f) return true // Vowel signs, virama
    if (offset >= 0x51 && offset <= 0x57) return true // Stress signs
    if (offset >= 0x62 && offset <= 0x63) return true // Vowel signs
  }

  // Thai/Lao combining marks
  // Note: U+0E32 (SARA AA), U+0E33 (SARA AM), U+0EB2, U+0EB3 are spacing vowels (width 1), not combining marks
  if (
    codePoint === 0x0e31 || // Thai MAI HAN-AKAT
    (codePoint >= 0x0e34 && codePoint <= 0x0e3a) || // Thai vowel signs (skip U+0E32, U+0E33)
    (codePoint >= 0x0e47 && codePoint <= 0x0e4e) || // Thai vowel signs and marks
    codePoint === 0x0eb1 || // Lao MAI KAN
    (codePoint >= 0x0eb4 && codePoint <= 0x0ebc) || // Lao vowel signs (skip U+0EB2, U+0EB3)
    (codePoint >= 0x0ec8 && codePoint <= 0x0ecd) // Lao tone marks
  ) {
    return true
  }

  // Arabic formatting
  if (
    (codePoint >= 0x0600 && codePoint <= 0x0605) ||
    codePoint === 0x06dd ||
    codePoint === 0x070f ||
    codePoint === 0x08e2
  ) {
    return true
  }

  // Surrogates, tag characters
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true
  if (codePoint >= 0xe0000 && codePoint <= 0xe007f) return true

  return false
}

/** Terminal display cells, including ANSI, emoji and combining marks. */
export const stringWidth: (str: string) => number = stringWidthJavaScript

/** Width stored in the terminal grid for an already segmented grapheme. */
export function graphemeGridWidth(grapheme: string): number {
  const width = stringWidth(grapheme)
  // Unjoined Devanagari consonants separated by viramas occupy one cell per
  // base in xterm. Other clusters keep the existing single narrow/wide cell.
  return width > 2 && !/^(?:\p{Letter}\u094d){2,}\p{Letter}$/u.test(grapheme) ? 2 : width
}
