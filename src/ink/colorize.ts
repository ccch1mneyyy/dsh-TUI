import chalk from 'chalk'
import type { Color, TextStyles } from './styles.js'

/**
 * xterm.js (VS Code, Cursor, code-server, Coder) has supported truecolor
 * since 2017, but code-server/Coder containers often don't set
 * COLORTERM=truecolor. chalk's supports-color doesn't recognize
 * TERM_PROGRAM=vscode (it only knows iTerm.app/Apple_Terminal), so it falls
 * through to the -256color regex → level 2. At level 2, chalk.rgb()
 * downgrades to the nearest 6×6×6 cube color: rgb(215,119,87) → idx 174 rgb(215,135,135) — washed-out salmon.
 *
 * Windows Terminal has had truecolor since 2019 and sets WT_SESSION instead
 * (forwarded into WSL), but neither COLORTERM nor TERM_PROGRAM; the same 256
 * round-trip there collapses every dark diff/card tint onto one grey.
 *
 * Gated on level === 2 (not < 3) to preserve FORCE_COLOR=0 (level 0) and
 * already-detected truecolor. NO_COLOR keeps chalk's existing detection
 * semantics; this module does not add a separate NO_COLOR policy. Desktop
 * VS Code sets COLORTERM=truecolor itself, so this is a no-op there (already 3).
 * An explicit FORCE_COLOR=2 is a caller asking for 256 colors, so neither
 * VS Code nor Windows Terminal overrides it.
 *
 * Must run BEFORE the tmux clamp — inside either truecolor host, tmux's
 * passthrough limitation wins and we want level 2.
 */
function boostChalkLevelForXtermJs(): boolean {
  const truecolorHost = process.env.TERM_PROGRAM === 'vscode'
    || Boolean(process.env.WT_SESSION)
  if (truecolorHost && process.env.FORCE_COLOR !== '2' && chalk.level === 2) {
    chalk.level = 3
    return true
  }
  return false
}

/**
 * tmux parses truecolor SGR (\e[48;2;r;g;bm) into its cell buffer correctly,
 * but its client-side emitter only re-emits truecolor to the outer terminal if
 * the outer terminal advertises Tc/RGB capability (via terminal-overrides).
 * Default tmux config doesn't set this, so tmux emits the cell to iTerm2/etc
 * WITHOUT the bg sequence — outer terminal's buffer has bg=default → black on
 * dark profiles. Clamping to level 2 makes chalk emit 256-color (\e[48;5;Nm),
 * which tmux passes through cleanly. grey93 (255) is visually identical to
 * rgb(240,240,240).
 *
 * Users who HAVE set `terminal-overrides ,*:Tc` get a technically-unnecessary
 * downgrade, but the visual difference is imperceptible. Querying
 * `tmux show -gv terminal-overrides` to detect this would add a subprocess on
 * startup — not worth it.
 *
 * $TMUX is a pty-lifecycle env var set by tmux itself; it never comes from
 * globalSettings.env, so reading it here is correct. chalk is a singleton, so
 * this clamps ALL truecolor output (fg+bg+hex) across the entire app.
 */
function clampChalkLevelForTmux(): boolean {
  // A terminal wrapper may set terminal-overrides :Tc so truecolor passes
  // through — skip the clamp. General escape hatch for anyone who's
  // configured their tmux correctly.
  if (process.env.DSH_TUI_TMUX_TRUECOLOR) return false
  if (process.env.TMUX && chalk.level > 2) {
    chalk.level = 2
    return true
  }
  return false
}
// Computed once at module load — terminal/tmux environment doesn't change mid-session.
// Order matters: boost first so the tmux clamp can re-clamp if tmux is running
// inside either truecolor host. Exported for debugging — tree-shaken if unused.
/** Whether chalk's color level was boosted to 3 for VS Code or Windows Terminal. */
export const CHALK_BOOSTED_FOR_XTERMJS = boostChalkLevelForXtermJs()
/** Whether chalk's color level was clamped to 2 for tmux passthrough. */
export const CHALK_CLAMPED_FOR_TMUX = clampChalkLevelForTmux()

/** Which part of a cell a color applies to: text or background. */
export type ColorType = 'foreground' | 'background'

// Whitespace tolerance must stay a superset of the theme-color validators
// (`customTheme.isValidThemeColor`, shared by theme files and plugin
// descriptors): those accept `rgb(34 ,48,95)`, `rgb(34,  48, 95)` and
// `ansi256(  33)`. A value that passes validation but fails to parse here is
// not a visible error but a silent no-color (a caret with no fill, an unfilled
// context-bar segment), so the two must move together.
const RGB_REGEX = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/
const ANSI_REGEX = /^ansi256\(\s*(\d+)\s*\)$/

type StyleFn = (text: string) => string

// Bounded cache of parsed chalk stylers (#hex, ansi256(), rgb()), split by
// foreground/background so lookups never allocate a composite key string.
// Invalidated immediately whenever `chalk.level` changes.
const COLOR_CACHE_MAX_ENTRIES = 512
const fgColorCache = new Map<string, StyleFn>()
const bgColorCache = new Map<string, StyleFn>()
let cachedChalkLevel = chalk.level

function syncChalkCacheLevel(): void {
  if (chalk.level !== cachedChalkLevel) {
    fgColorCache.clear()
    bgColorCache.clear()
    cachedChalkLevel = chalk.level
  }
}

function setCachedStyle(cache: Map<string, StyleFn>, color: string, fn: StyleFn): void {
  if (fgColorCache.size + bgColorCache.size >= COLOR_CACHE_MAX_ENTRIES) {
    const target = cache.size > 0 ? cache : (cache === fgColorCache ? bgColorCache : fgColorCache)
    const oldest = target.keys().next().value
    if (oldest !== undefined) target.delete(oldest)
  }
  cache.set(color, fn)
}

function getDynamicStyle(color: string, type: ColorType): StyleFn | undefined {
  syncChalkCacheLevel()
  const cache = type === 'foreground' ? fgColorCache : bgColorCache
  const cached = cache.get(color)
  if (cached !== undefined) return cached

  let fn: StyleFn | undefined
  if (color.startsWith('#')) {
    fn = type === 'foreground' ? chalk.hex(color) : chalk.bgHex(color)
  } else if (color.startsWith('ansi256')) {
    const matches = ANSI_REGEX.exec(color)
    if (!matches) return undefined
    const value = Number(matches[1])
    fn = type === 'foreground' ? chalk.ansi256(value) : chalk.bgAnsi256(value)
  } else if (color.startsWith('rgb')) {
    const matches = RGB_REGEX.exec(color)
    if (!matches) return undefined
    const firstValue = Number(matches[1])
    const secondValue = Number(matches[2])
    const thirdValue = Number(matches[3])
    fn = type === 'foreground'
      ? chalk.rgb(firstValue, secondValue, thirdValue)
      : chalk.bgRgb(firstValue, secondValue, thirdValue)
  }
  if (fn !== undefined) {
    setCachedStyle(cache, color, fn)
  }
  return fn
}

/**
 * Apply a raw color value to a string using chalk.
 * @param str - the text to color.
 * @param color - the raw color value (ansi:*, hex, ansi256, or rgb); empty or unparsable values leave `str` unchanged.
 * @param type - whether the color applies to foreground or background.
 * @returns `str` wrapped in the chalk color sequence, or `str` unchanged when no color applies.
 */
export const colorize = (
  str: string,
  color: string | undefined,
  type: ColorType,
): string => {
  if (!color) {
    return str
  }

  if (color.startsWith('ansi:')) {
    const value = color.substring('ansi:'.length)
    switch (value) {
      case 'black':
        return type === 'foreground' ? chalk.black(str) : chalk.bgBlack(str)
      case 'red':
        return type === 'foreground' ? chalk.red(str) : chalk.bgRed(str)
      case 'green':
        return type === 'foreground' ? chalk.green(str) : chalk.bgGreen(str)
      case 'yellow':
        return type === 'foreground' ? chalk.yellow(str) : chalk.bgYellow(str)
      case 'blue':
        return type === 'foreground' ? chalk.blue(str) : chalk.bgBlue(str)
      case 'magenta':
        return type === 'foreground' ? chalk.magenta(str) : chalk.bgMagenta(str)
      case 'cyan':
        return type === 'foreground' ? chalk.cyan(str) : chalk.bgCyan(str)
      case 'white':
        return type === 'foreground' ? chalk.white(str) : chalk.bgWhite(str)
      case 'blackBright':
        return type === 'foreground'
          ? chalk.blackBright(str)
          : chalk.bgBlackBright(str)
      case 'redBright':
        return type === 'foreground'
          ? chalk.redBright(str)
          : chalk.bgRedBright(str)
      case 'greenBright':
        return type === 'foreground'
          ? chalk.greenBright(str)
          : chalk.bgGreenBright(str)
      case 'yellowBright':
        return type === 'foreground'
          ? chalk.yellowBright(str)
          : chalk.bgYellowBright(str)
      case 'blueBright':
        return type === 'foreground'
          ? chalk.blueBright(str)
          : chalk.bgBlueBright(str)
      case 'magentaBright':
        return type === 'foreground'
          ? chalk.magentaBright(str)
          : chalk.bgMagentaBright(str)
      case 'cyanBright':
        return type === 'foreground'
          ? chalk.cyanBright(str)
          : chalk.bgCyanBright(str)
      case 'whiteBright':
        return type === 'foreground'
          ? chalk.whiteBright(str)
          : chalk.bgWhiteBright(str)
    }
  }

  if (color.startsWith('#') || color.startsWith('ansi256') || color.startsWith('rgb')) {
    const fn = getDynamicStyle(color, type)
    return fn !== undefined ? fn(str) : str
  }

  return str
}

/**
 * Apply TextStyles to a string using chalk.
 * This is the inverse of parsing ANSI codes - we generate them from structured styles.
 * Theme resolution happens at component layer, not here.
 * @param text - the text to style.
 * @param styles - the structured styles to apply.
 * @returns `text` wrapped in the chalk sequences for the enabled styles.
 */
export function applyTextStyles(text: string, styles: TextStyles): string {
  let result = text

  // Apply styles in reverse order of desired nesting.
  // chalk wraps text so later calls become outer wrappers.
  // Desired order (outermost to innermost):
  //   background > foreground > text modifiers
  // So we apply: text modifiers first, then foreground, then background last.

  if (styles.inverse) {
    result = chalk.inverse(result)
  }

  if (styles.strikethrough) {
    result = chalk.strikethrough(result)
  }

  if (styles.underline) {
    result = chalk.underline(result)
  }

  if (styles.italic) {
    result = chalk.italic(result)
  }

  if (styles.bold) {
    result = chalk.bold(result)
  }

  if (styles.dim) {
    result = chalk.dim(result)
  }

  if (styles.color) {
    // Color is now always a raw color value (theme resolution happens at component layer)
    result = colorize(result, styles.color, 'foreground')
  }

  if (styles.backgroundColor) {
    // backgroundColor is now always a raw color value
    result = colorize(result, styles.backgroundColor, 'background')
  }

  return result
}

/**
 * Apply a raw color value to text.
 * Theme resolution should happen at component layer, not here.
 * @param text - the text to color.
 * @param color - the raw foreground color value; undefined or empty leaves `text` unchanged.
 * @returns `text` wrapped in the foreground color sequence.
 */
export function applyColor(text: string, color: Color | undefined): string {
  if (!color) {
    return text
  }
  return colorize(text, color, 'foreground')
}

/**
 * Marker used to split chalk's open/close pair. No SGR sequence contains a NUL,
 * so everything before it is the opening code.
 */
const SGR_OPEN_MARKER = '\u0000'

/**
 * The opening SGR sequence for a raw background color — no text, no reset.
 *
 * SixelGraphicsManager needs it to give Erase-Character the placement's surface
 * color as its fill: the erased cells keep a "background-only" style in the cell
 * model, so filling them with the terminal default would leave a black patch.
 * @param color - the raw background color value; undefined or empty yields ''.
 * @returns the opening SGR sequence, or '' when no color applies.
 */
export function backgroundOpenCode(color: Color | undefined): string {
  if (!color) return ''
  const styled = colorize(SGR_OPEN_MARKER, color, 'background')
  const end = styled.indexOf(SGR_OPEN_MARKER)
  return end <= 0 ? '' : styled.slice(0, end)
}

/**
 * The opening SGR for a raw foreground color, without text or a reset.
 * @param color - raw color; missing or disabled colors yield an empty string.
 * @returns the capability-aware foreground opening sequence.
 */
export function foregroundOpenCode(color: Color | undefined): string {
  if (!color) return ''
  const styled = colorize(SGR_OPEN_MARKER, color, 'foreground')
  const end = styled.indexOf(SGR_OPEN_MARKER)
  return end <= 0 ? '' : styled.slice(0, end)
}
