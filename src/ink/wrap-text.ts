import sliceAnsi from '../utils/sliceAnsi.js'
import { stringWidth } from './stringWidth.js'
import type { Styles } from './styles.js'
import { wrapAnsi } from './wrapAnsi.js'
import { noteWrapCompute } from './render-stats.js'
import stripAnsi from 'strip-ansi'

const ELLIPSIS = '…'

/** Pre-wrapped display rows; keep source newlines and omitted copy separators. */
export function wrapTextLines(
  text: string,
  maxWidth: number,
  wrapLine: (line: string) => string = line => wrapText(line, maxWidth, 'wrap'),
): { text: string; continuation: boolean; gap: boolean }[] {
  return text.split('\n').flatMap(sourceLine => {
    const pieces = wrapLine(sourceLine).split('\n')
    return pieces.map((line, index) => {
      // Blank rows keep their width for copy joins and trailing trim.
      const gap = index > 0 && stringWidth(pieces[index - 1]!) === maxWidth
        && stripAnsi(line).startsWith(' ') && stringWidth(stripAnsi(line).trim()) > 0
      return {
        text: gap ? sliceAnsi(line, 1, stringWidth(line)) : line,
        continuation: index > 0,
        gap,
      }
    })
  })
}

// --- cross-mount wrap cache ------------------------------------------------
// wrapText is pure: (text, maxWidth, wrapType) deterministically maps to one
// output string. Yet before this cache every consumer re-wrapped from
// scratch:
//
//  - dom.ts measureTextNode caches dimensions per node; virtualization
//    unmounts scrolled-away rows, so scrolling back
//    re-mounts the row's Text nodes and re-runs the FULL wrap (wrap-ansi
//    tokenizes + string-width-measures every word — 100-300ms single-frame
//    yoga spikes when a row of large settled text scrolls in, the dominant
//    long-session scroll stall);
//  - render-node-to-output.ts wraps every VISIBLE text node on every full
//    paint pass (no per-node cache at all there).
//
// A two-level content-addressed LRU here makes both paths O(1) for immutable
// settled text (Markdown memo keeps content identity stable for the whole
// session). The outer map keys on `${maxWidth}\0${wrapType}` (with a 1-slot
// hot cache for the active width/wrapType) and the inner map keys directly on
// `text`, avoiding an 8KB+ `${maxWidth}\0${wrapType}\0${text}` key allocation
// on every cache probe. Keys are detached via UTF-16LE round-trip on insert so
// SlicedString slices never pin large streaming buffers, while preserving lone
// surrogates bit-for-bit. Eviction drops the least-recently-used entries
// instead of clearing the whole cache on overflow.
const WRAP_CACHE_MAX_ENTRIES = 2048
const WRAP_CACHE_MAX_CHARS = 2_000_000

type WrapCacheEntry = {
  readonly key: string
  readonly value: string
}

const wrapCacheBuckets = new Map<string, Map<string, WrapCacheEntry>>()
let wrapCacheEntries = 0
let wrapCacheChars = 0

// 1-slot hot bucket cache: almost every probe in a frame shares (maxWidth, wrapType).
let lastBucketWidth = NaN
let lastBucketType: Styles['textWrap'] | undefined
let lastBucketKey = ''
let lastBucket: Map<string, WrapCacheEntry> | undefined

/** Values below this are not worth a cache entry (key lookup costs about
 *  as much as the wrap itself for trivial single-word strings). */
const WRAP_CACHE_MIN_LENGTH = 24

function detachString(s: string): string {
  return Buffer.from(s, 'utf16le').toString('utf16le')
}

function getBucket(
  maxWidth: number,
  wrapType: Styles['textWrap'],
  create: boolean,
): { key: string; bucket: Map<string, WrapCacheEntry> } | undefined {
  if (lastBucket !== undefined && maxWidth === lastBucketWidth && wrapType === lastBucketType) {
    return { key: lastBucketKey, bucket: lastBucket }
  }
  const key = `${maxWidth}\u0000${wrapType}`
  let bucket = wrapCacheBuckets.get(key)
  if (bucket === undefined) {
    if (!create) return undefined
    bucket = new Map<string, WrapCacheEntry>()
    wrapCacheBuckets.set(key, bucket)
  }
  lastBucketWidth = maxWidth
  lastBucketType = wrapType
  lastBucketKey = key
  lastBucket = bucket
  return { key, bucket }
}

function promoteBucket(key: string, bucket: Map<string, WrapCacheEntry>): void {
  if (wrapCacheBuckets.size > 1) {
    wrapCacheBuckets.delete(key)
    wrapCacheBuckets.set(key, bucket)
  }
}

function evictWrapCacheFor(incomingChars: number): void {
  while (
    wrapCacheEntries >= WRAP_CACHE_MAX_ENTRIES ||
    wrapCacheChars + incomingChars > WRAP_CACHE_MAX_CHARS
  ) {
    const oldestBucketPair = wrapCacheBuckets.entries().next().value
    if (oldestBucketPair === undefined) {
      wrapCacheEntries = 0
      wrapCacheChars = 0
      break
    }
    const [oldestBucketKey, oldestBucket] = oldestBucketPair
    const oldestEntryKey = oldestBucket.keys().next().value
    if (oldestEntryKey === undefined) {
      wrapCacheBuckets.delete(oldestBucketKey)
      if (lastBucket === oldestBucket) lastBucket = undefined
      continue
    }
    oldestBucket.delete(oldestEntryKey)
    wrapCacheEntries -= 1
    wrapCacheChars -= oldestEntryKey.length
    if (oldestBucket.size === 0) {
      wrapCacheBuckets.delete(oldestBucketKey)
      if (lastBucket === oldestBucket) lastBucket = undefined
    }
  }
}

function cachedWrap(
  text: string,
  maxWidth: number,
  wrapType: Styles['textWrap'],
  compute: () => string,
): string {
  if (text.length < WRAP_CACHE_MIN_LENGTH) {
    noteWrapCompute()
    return compute()
  }
  const found = getBucket(maxWidth, wrapType, false)
  if (found !== undefined) {
    const hit = found.bucket.get(text)
    if (hit !== undefined) {
      if (found.bucket.size > 1) {
        found.bucket.delete(hit.key)
        found.bucket.set(hit.key, hit)
      }
      promoteBucket(found.key, found.bucket)
      return hit.value
    }
  }
  noteWrapCompute()
  const result = compute()
  if (text.length > WRAP_CACHE_MAX_CHARS) {
    return result
  }
  evictWrapCacheFor(text.length)
  const target = getBucket(maxWidth, wrapType, true)!
  const detachedKey = detachString(text)
  target.bucket.set(detachedKey, { key: detachedKey, value: result })
  promoteBucket(target.key, target.bucket)
  wrapCacheEntries += 1
  wrapCacheChars += detachedKey.length
  return result
}

// sliceAnsi may include a boundary-spanning wide char (e.g. CJK at position
// end-1 with width 2 overshoots by 1). Retry with a tighter bound once.
function sliceFit(text: string, start: number, end: number): string {
  const s = sliceAnsi(text, start, end)
  return stringWidth(s) > end - start ? sliceAnsi(text, start, end - 1) : s
}

function truncate(
  text: string,
  columns: number,
  position: 'start' | 'middle' | 'end',
): string {
  if (columns < 1) return ''
  if (columns === 1) return ELLIPSIS

  const length = stringWidth(text)
  if (length <= columns) return text

  if (position === 'start') {
    return ELLIPSIS + sliceFit(text, length - columns + 1, length)
  }
  if (position === 'middle') {
    const half = Math.floor(columns / 2)
    return (
      sliceFit(text, 0, half) +
      ELLIPSIS +
      sliceFit(text, length - (columns - half) + 1, length)
    )
  }
  return sliceFit(text, 0, columns - 1) + ELLIPSIS
}

/**
 * Wrap or truncate text to a maximum width according to a textWrap style.
 * @param text - the text to fit.
 * @param maxWidth - the maximum display width in columns.
 * @param wrapType - the textWrap style: wrap, wrap-trim, truncate, truncate-start, or truncate-middle.
 * @returns the wrapped or truncated text, or `text` unchanged when no wrapping applies.
 */
export default function wrapText(
  text: string,
  maxWidth: number,
  wrapType: Styles['textWrap'],
): string {
  if (wrapType === 'wrap') {
    return cachedWrap(text, maxWidth, wrapType, () =>
      wrapAnsi(text, maxWidth, {
        trim: false,
        hard: true,
      }),
    )
  }

  if (wrapType === 'wrap-trim') {
    return cachedWrap(text, maxWidth, wrapType, () =>
      wrapAnsi(text, maxWidth, {
        trim: true,
        hard: true,
      }),
    )
  }

  if (wrapType!.startsWith('truncate')) {
    let position: 'end' | 'middle' | 'start' = 'end'

    if (wrapType === 'truncate-middle') {
      position = 'middle'
    }

    if (wrapType === 'truncate-start') {
      position = 'start'
    }

    return cachedWrap(text, maxWidth, wrapType, () =>
      truncate(text, maxWidth, position),
    )
  }

  return text
}
