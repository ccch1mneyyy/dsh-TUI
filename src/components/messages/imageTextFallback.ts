/**
 * Character-cell rendering of a decoded transcript thumbnail for color
 * terminals where terminal graphics cannot paint (tmux without explicit Sixel,
 * screen, the inline main screen, terminals without Kitty or Sixel).
 *
 * One cell holds two vertically stacked pixels: `▀` with the top pixel as
 * foreground and the bottom pixel as background (`▄` / `▀` when one half is
 * transparent, a background-filled space when both halves share the same
 * quantized color, and an unstyled space when both are transparent). Terminals
 * without color (`chalk.level === 0`) fall back to the plain `[Image · name]`
 * label without decoding pixels.
 *
 * Every target pixel is the alpha-weighted area average of the source pixels
 * it covers, quantized onto a fixed 6×6×6 RGB palette (216 colors) so flat
 * regions merge into long runs and StylePool churn stays low. Pure and
 * allocation-bounded: the output is at most `columns × rows` cells, cached
 * per source buffer.
 */
import chalk from 'chalk'
import type { TerminalImageSource } from '../../ink/terminal-image.js'
import type { RGBColor } from '../../ink/styles.js'
import { getImageTextFallback, isImageTextFallbackDisabledByEnv } from '../../tuiDisplayPrefs.js'

/** How a fallback paints, or `off` when it must not paint pixels at all. */
export type ImageTextMode = 'color' | 'off'

/** One horizontal run of identically styled cells. */
export interface ImageTextRun {
  readonly text: string
  /** Raw foreground, or undefined for the terminal default. */
  readonly color?: RGBColor
  /** Raw background, or undefined for the terminal default. */
  readonly backgroundColor?: RGBColor
}

/** Exactly `rows` lines, each exactly `columns` cells wide. */
export type ImageTextGrid = readonly (readonly ImageTextRun[])[]

/** A target pixel at or below this mean coverage is treated as transparent. */
const TRANSPARENT_COVERAGE = 0.5
/** Fixed 6×6×6 RGB palette step: levels {0, 51, 102, 153, 204, 255} (216 colors). */
const PALETTE_STEP = 51

/**
 * The mode for this process: `off` when disabled via `/settings`, forced off by
 * `DSH_TUI_IMAGE_TEXT_FALLBACK`, or when the terminal has no color support
 * (`chalk.level === 0`); `color` otherwise.
 */
export function imageTextMode(settingEnabled = getImageTextFallback()): ImageTextMode {
  if (!settingEnabled || isImageTextFallbackDisabledByEnv()) return 'off'
  return chalk.level === 0 ? 'off' : 'color'
}

const cache = new WeakMap<Uint8Array, Map<string, ImageTextGrid>>()

/**
 * Render `source` into a `columns × rows` cell box, aspect-fit and centered
 * (letterbox cells are blank). Memoized per source buffer and box, so a
 * re-render never repeats the pass; sources are immutable by contract.
 */
export function buildImageTextGrid(
  source: TerminalImageSource,
  columns: number,
  rows: number,
): ImageTextGrid {
  const width = Math.max(1, Math.floor(columns))
  const height = Math.max(1, Math.floor(rows))
  const key = `${width}x${height}`
  let entries = cache.get(source.data)
  const hit = entries?.get(key)
  if (hit !== undefined) return hit
  const grid = colorGrid(source, width, height)
  if (entries === undefined) cache.set(source.data, entries = new Map())
  entries.set(key, grid)
  return grid
}

/** Target pixel box inside `columns × pixelRows`, preserving the source aspect. */
function fitBox(
  source: TerminalImageSource,
  columns: number,
  pixelRows: number,
): { left: number; top: number; width: number; height: number } {
  // One cell is twice as tall as it is wide, so a cell column and a
  // half-cell row are the same physical size: the pixel grid is square.
  const scale = Math.min(columns / source.width, pixelRows / source.height)
  const width = Math.max(1, Math.min(columns, Math.round(source.width * scale)))
  const height = Math.max(1, Math.min(pixelRows, Math.round(source.height * scale)))
  return {
    left: Math.floor((columns - width) / 2),
    top: Math.floor((pixelRows - height) / 2),
    width,
    height,
  }
}

interface Sample {
  readonly r: number
  readonly g: number
  readonly b: number
  /** Mean alpha coverage in [0, 1]. */
  readonly coverage: number
}

/**
 * Average the source pixels a `width × height` target grid's cell (x, y)
 * covers. Colours are alpha-weighted so transparent pixels do not darken
 * the edge they share with an opaque one.
 */
function sampler(source: TerminalImageSource, width: number, height: number): (x: number, y: number) => Sample {
  const { data, width: sw, height: sh } = source
  return (x, y) => {
    const x0 = Math.floor((x * sw) / width)
    const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / width))
    const y0 = Math.floor((y * sh) / height)
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / height))
    let r = 0
    let g = 0
    let b = 0
    let alpha = 0
    let count = 0
    for (let sy = y0; sy < Math.min(y1, sh); sy++) {
      for (let sx = x0; sx < Math.min(x1, sw); sx++) {
        const at = (sy * sw + sx) * 4
        const a = data[at + 3]! / 255
        r += data[at]! * a
        g += data[at + 1]! * a
        b += data[at + 2]! * a
        alpha += a
        count++
      }
    }
    if (count === 0 || alpha === 0) return { r: 0, g: 0, b: 0, coverage: 0 }
    return { r: r / alpha, g: g / alpha, b: b / alpha, coverage: alpha / count }
  }
}

function colorGrid(source: TerminalImageSource, columns: number, rows: number): ImageTextGrid {
  const box = fitBox(source, columns, rows * 2)
  const sample = sampler(source, box.width, box.height)
  const pixel = (x: number, y: number): RGBColor | undefined => {
    const px = x - box.left
    const py = y - box.top
    if (px < 0 || py < 0 || px >= box.width || py >= box.height) return undefined
    const value = sample(px, py)
    return value.coverage <= TRANSPARENT_COVERAGE ? undefined : quantizeRgb(value)
  }
  const grid: ImageTextRun[][] = []
  for (let row = 0; row < rows; row++) {
    const line = new RunBuilder()
    for (let column = 0; column < columns; column++) {
      const top = pixel(column, row * 2)
      const bottom = pixel(column, row * 2 + 1)
      if (top === undefined && bottom === undefined) line.push(' ')
      else if (top === undefined) line.push('▄', bottom)
      else if (bottom === undefined) line.push('▀', top)
      else if (top === bottom) line.push(' ', undefined, top)
      else line.push('▀', top, bottom)
    }
    grid.push(line.done())
  }
  return grid
}

/** Quantize each channel to the fixed 6×6×6 RGB cube ({0, 51, 102, 153, 204, 255}). */
function quantizeRgb(sample: Sample): RGBColor {
  const snap = (value: number): number => Math.max(0, Math.min(255, Math.round(value / PALETTE_STEP) * PALETTE_STEP))
  return `rgb(${snap(sample.r)},${snap(sample.g)},${snap(sample.b)})`
}

/** Merges adjacent cells that share a glyph and both colours into one run. */
class RunBuilder {
  private readonly runs: ImageTextRun[] = []
  private text = ''
  private color: RGBColor | undefined
  private backgroundColor: RGBColor | undefined

  push(glyph: string, color?: RGBColor, backgroundColor?: RGBColor): void {
    if (this.text !== '' && (this.text.at(-1) !== glyph || this.color !== color || this.backgroundColor !== backgroundColor)) {
      this.flush()
    }
    this.text += glyph
    this.color = color
    this.backgroundColor = backgroundColor
  }

  done(): ImageTextRun[] {
    this.flush()
    return this.runs
  }

  private flush(): void {
    if (this.text === '') return
    this.runs.push({
      text: this.text,
      ...(this.color === undefined ? {} : { color: this.color }),
      ...(this.backgroundColor === undefined ? {} : { backgroundColor: this.backgroundColor }),
    })
    this.text = ''
  }
}
