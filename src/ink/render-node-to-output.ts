import indentString from 'indent-string'
import { applyTextStyles } from './colorize.js'
import type { DOMElement } from './dom.js'
import { GEOMETRY_TRACE_ENABLED, noteScrollGeometry } from './geometry-trace.js'
import getMaxWidth from './get-max-width.js'
import type { Rectangle } from './layout/geometry.js'
import type { CachedLayout } from './node-cache.js'
import { LayoutDisplay, LayoutEdge, type LayoutNode } from './layout/node.js'
import {
  nodeCache,
  pendingClears,
  textPaintCache,
  type TextNoSelectRun,
} from './node-cache.js'
import type Output from './output.js'
import type { SoftWrapFlag } from './output.js'
import renderBorder from './render-border.js'
import { countPaintedFlankColumns, type Screen } from './screen.js'
import {
  type StyledSegment,
  squashTextNodesToSegments,
} from './squash-text-nodes.js'
import type { Color, TextDecoration } from './styles.js'
import {
  decoratedWrapBudget,
  deriveHang,
  hangWidthAt,
  rebuildHangPrefix,
  wrapDecoratedLine,
  type HangInfo,
} from './text-decoration.js'
import { isXtermJs } from './terminal.js'
import { terminalImageSourceFromAttributes } from './terminal-image.js'
import type { TerminalImagePlacement } from './terminal-image.js'
import { lineWidth } from './line-width-cache.js'
import { stringWidth } from './stringWidth.js'
import { widestLine } from './widest-line.js'
import wrapText from './wrap-text.js'

// Matches detectXtermJsWheel() in ScrollKeybindingHandler.tsx — the curve
// and drain must agree on terminal detection. TERM_PROGRAM check is the sync
// fallback; isXtermJs() is the authoritative XTVERSION-probe result.
function isXtermJsHost(): boolean {
  return process.env.TERM_PROGRAM === 'vscode' || isXtermJs()
}

// Per-frame scratch: set when any node's yoga position/size differs from
// its cached value, or a child was removed. Read by ink.tsx to decide
// whether the full-damage sledgehammer (PR #20120) is needed this frame.
// Applies on both alt-screen and main-screen. Steady-state frames
// (spinner tick, clock tick, text append into a fixed-height box) don't
// shift layout → narrow damage bounds → O(changed cells) diff instead of
// O(rows×cols).
let layoutShifted = false

/** Reset the per-frame layout-shift flag. */
export function resetLayoutShifted(): void {
  layoutShifted = false
}

/**
 * Whether any node's layout position or size shifted this frame, or a child was removed.
 * @returns true when the full-damage path is needed this frame.
 */
export function didLayoutShift(): boolean {
  return layoutShifted
}

// DECSTBM scroll optimization hint. When a ScrollBox's scrollTop changes
// between frames (and nothing else moved), log-update.ts can emit a
// hardware scroll (DECSTBM + SU/SD) instead of rewriting the whole
// viewport. top/bottom are 0-indexed inclusive screen rows; delta > 0 =
// content moved up (scrollTop increased, CSI n S).
/**
 * DECSTBM scroll optimization hint: when a ScrollBox's scrollTop changed
 * between frames and nothing else moved, log-update.ts can emit a hardware
 * scroll (DECSTBM + SU/SD) instead of rewriting the whole viewport.
 * top/bottom are 0-indexed inclusive screen rows; delta > 0 means content
 * moved up (scrollTop increased, CSI n S).
 */
export type ScrollHint = { top: number; bottom: number; delta: number }
/**
 * How many painted columns may live outside a scroll container's x-range
 * (within the shifted rows) before the DECSTBM fast path is rejected in
 * favor of the box-clipped full path: the hardware scroll displaces those
 * columns and the diff must write every displaced cell back. Blank margins
 * and the 1-2 column gutter rail qualify; a sibling split column does not.
 */
const DECSTBM_MAX_FLANK_COLUMNS = 4
let scrollHint: ScrollHint | null = null

// Rects of position:absolute nodes from the PREVIOUS frame, used by
// ScrollBox's blit+shift third-pass repair (see usage site). Recorded at
// three paths — full-render nodeCache.set, node-level blit early-return,
// blitEscapingAbsoluteDescendants — so clean-overlay consecutive scrolls
// still have the rect.
let absoluteRectsPrev: CachedLayout[] = []
let absoluteRectsCur: CachedLayout[] = []

// position:absolute nodes of the CURRENT frame with their paint rects, for
// pointer hit-testing. hitTest's containment recursion cannot reach an
// absolute child that paints OUTSIDE its parent's rect (OverlayAbove uses
// bottom:'100%' to float pickers over the transcript — the click point is
// inside the overlay but outside every ancestor's rect, so the subtree is
// skipped and the overlay's handlers are unreachable). Dispatchers consult
// this list first, in reverse paint order (later = visually on top).
export type AbsoluteHitEntry = { node: DOMElement; rect: Rectangle }
let absoluteHitList: AbsoluteHitEntry[] = []

// Occlusion-eligible surfaces (occlusionColor set, backgroundColor unset)
// with the cover decision made the last time each surface was WALKED. A
// surface skipped by a clean-subtree blit — or painted before an image
// that registers later in walk order — keeps a decision made against an
// older placement set, so its cover lags behind images appearing, moving,
// or disappearing behind it. getOcclusionMismatchNodes() re-checks every
// recorded surface against the frame-end placement set so renderer.ts can
// re-walk stale surfaces on a frame it schedules itself (no React commit
// needed to correct the cover).
export type OcclusionSurface = {
  node: DOMElement
  x: number
  y: number
  width: number
  height: number
  filled: boolean
}
let occlusionSurfacesPrev: OcclusionSurface[] = []
let occlusionSurfacesCur: OcclusionSurface[] = []

/**
 * The current frame's absolute-positioned nodes in paint order.
 * @returns read-only list; reverse-iterate for topmost-first hit-testing.
 */
export function getAbsoluteHitList(): readonly AbsoluteHitEntry[] {
  return absoluteHitList
}

/** Reset the scroll hint for the next frame and rotate the per-frame buffers. */
export function resetScrollHint(): void {
  scrollHint = null
  absoluteRectsPrev = absoluteRectsCur
  absoluteRectsCur = []
  absoluteHitList = []
  occlusionSurfacesPrev = occlusionSurfacesCur
  occlusionSurfacesCur = []
}

/** A node fills every cell of its rect when it has its own background or
 *  is declared `opaque`; anything else leaves gaps to the layer below. */
function paintsOwnRect(node: DOMElement): boolean {
  return node.style.opaque === true || node.style.backgroundColor !== undefined
}

/** Whether a ready terminal-image placement overlaps the given screen rect
 *  — the paint condition for `occlusionColor`. Consults the previous
 *  frame's placements (the overlay may cover an image rendered in an
 *  earlier tree position that has not painted yet this frame) and the
 *  current frame's (an image may appear behind an already-open overlay);
 *  same intersection and graphicsReady semantics as
 *  Output.hasPreviousImageInRegion. */
function terminalImageBehindRect(
  output: Output,
  x: number,
  y: number,
  width: number,
  height: number,
): boolean {
  const left = Math.floor(x)
  const top = Math.floor(y)
  const occlusionWidth = Math.floor(width)
  const occlusionHeight = Math.floor(height)
  if (output.hasPreviousImageInRegion(left, top, occlusionWidth, occlusionHeight)) {
    return true
  }
  const right = left + occlusionWidth
  const bottom = top + occlusionHeight
  return output.getImages().some(
    placement =>
      placement.graphicsReady !== false &&
      placement.x < right &&
      placement.x + placement.columns > left &&
      placement.y < bottom &&
      placement.y + placement.rows > top,
  )
}

function sameRect(a: CachedLayout, b: CachedLayout): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/** Whether a READY placement from the CURRENT frame's registrations overlaps
 *  the rect — the frame-end truth for getOcclusionMismatchNodes. Unlike the
 *  walk-time check it does not consult the previous frame: a cover that
 *  outlived its image must be corrected, and reuseImages keeps every
 *  still-valid placement in the current set even under clean-subtree blits.
 *  Coordinates are pre-floored (OcclusionSurface records). */
function currentImageBehindRect(
  images: readonly TerminalImagePlacement[],
  x: number,
  y: number,
  width: number,
  height: number,
): boolean {
  const right = x + width
  const bottom = y + height
  return images.some(
    placement =>
      placement.graphicsReady !== false &&
      placement.x < right &&
      placement.x + placement.columns > x &&
      placement.y < bottom &&
      placement.y + placement.rows > y,
  )
}

/**
 * Frame-end check: did any PREVIOUS frame's absolute overlay vacate cells
 * that no CURRENT overlay rect covers (the overlay shrank or moved)?
 *
 * Opaque/filled absolute overlays (OverlayAbove pickers above the input,
 * tooltips) paint over non-sibling subtrees (e.g. the transcript ScrollBox,
 * which rendered EARLIER in tree order). When such a rect shrinks, the cells
 * it vacated exist in prevScreen only as the overlay's own pixels; the
 * underlying subtree is clean, so its blit would restore those stale pixels
 * and the diff never clears them (real-machine report: the slash menu keeps
 * its old rows after a filter narrows it, until any unrelated repaint).
 * DOM removal covers the CLOSE case (consumeAbsoluteRemovedFlag); this check
 * covers shrink/move: the caller poisons the NEXT frame (renders without
 * prevScreen) so the vacated cells are re-derived from the real tree.
 * Growth is fine — a current rect that fully contains the previous rect
 * repaints the whole area itself this frame — but only when that current
 * node is opaque (own background or `opaque`). A transparent absolute node
 * (a click-catcher spanning the transcript) paints nothing of its own, so
 * it cannot stand in for the cells an opaque sibling card vacated when it
 * shrank: the clean subtree underneath would blit the old card's pixels
 * back from prevScreen (real-machine report: switching the image preview to
 * a smaller image left the wider card's borders and title on screen).
 */
export function hasOverlayVacatedCells(): boolean {
  if (absoluteRectsPrev.length === 0) return false
  outer: for (const prev of absoluteRectsPrev) {
    if (prev.width <= 0 || prev.height <= 0) continue
    for (const cur of absoluteRectsCur) {
      // A node that kept its exact rect vacated nothing, opaque or not.
      // Without this the transparent click-catcher spanning the transcript
      // was never "covered" and poisoned every frame while a preview was
      // open (full re-render instead of the blit fast path).
      if (cur.opaque !== true && !sameRect(cur, prev)) continue
      if (
        cur.x <= prev.x &&
        cur.y <= prev.y &&
        cur.x + cur.width >= prev.x + prev.width &&
        cur.y + cur.height >= prev.y + prev.height
      ) {
        // A current overlay still covers this previous rect completely.
        continue outer
      }
    }
    return true
  }
  return false
}

/**
 * Frame-end check: occlusion surfaces whose recorded cover decision no
 * longer matches the frame's terminal-image placements.
 *
 * Two paths leave a surface stale: (1) it painted before a same-frame
 * image that registers later in walk order — output.getImages() had not
 * admitted the placement yet and the previous frame had none; (2) a
 * clean-subtree blit skipped the surface entirely, restoring its old
 * cells while an image behind it appeared, moved, or was removed. The
 * caller re-walks each stale surface (markDirty) and schedules a frame
 * so the cover follows image changes even with no pending React commit.
 * @param output - the output whose previous/current placements re-decide.
 * @returns surfaces (nodes) whose recorded decision mismatches; may be empty.
 */
export function getOcclusionMismatchNodes(output: Output): DOMElement[] {
  const stale: DOMElement[] = []
  const walked = new Set<DOMElement>()
  // One snapshot for every surface: getImages() rescans the operation
  // stream per placement, so calling it per surface would be quadratic.
  const images = output.getImages()
  for (const surface of occlusionSurfacesCur) {
    walked.add(surface.node)
    if (
      currentImageBehindRect(images, surface.x, surface.y, surface.width, surface.height) !==
      surface.filled
    ) {
      stale.push(surface.node)
    }
  }
  for (const surface of occlusionSurfacesPrev) {
    if (walked.has(surface.node)) continue
    if (
      currentImageBehindRect(images, surface.x, surface.y, surface.width, surface.height) !==
      surface.filled
    ) {
      stale.push(surface.node)
    }
  }
  return stale
}

/**
 * The scroll hint captured this frame, or null.
 * @returns the scroll hint, or null when none was captured.
 */
export function getScrollHint(): ScrollHint | null {
  return scrollHint
}

// The ScrollBox DOM node (if any) with pendingScrollDelta left after this
// frame's drain. renderer.ts calls markDirty(it) post-render so the NEXT
// frame's root blit check fails and we descend to continue draining.
// Without this, after the render pass clears the scrollbox's dirty flag,
// the next frame blits root and never reaches the scrollbox — drain stalls.
let scrollDrainNode: DOMElement | null = null

/** Clear the pending scroll drain node for the next frame. */
export function resetScrollDrainNode(): void {
  scrollDrainNode = null
}

/**
 * The ScrollBox node still draining pending scroll delta, or null.
 * @returns the draining ScrollBox node, or null.
 */
export function getScrollDrainNode(): DOMElement | null {
  return scrollDrainNode
}

// At-bottom follow scroll event this frame. When streaming content
// triggers scrollTop = maxScroll, the ScrollBox records the delta +
// viewport bounds here. ink.tsx consumes it post-render to translate any active
// text selection by -delta so the highlight stays anchored to the TEXT
// (native terminal behavior — the selection walks up the screen as content
// scrolls, eventually clipping at the top). The frontFrame screen buffer
// still holds the old content at that point — captureScrolledRows reads
// from it before the front/back swap to preserve the text for copy.
// Wheel drains report here too (issue #438): the pendingScrollDelta drain
// below records its SIGNED per-frame delta (negative = content moved
// down, wheel-up) so the selection follows wheel scrolls as well. One
// event per ScrollBox per frame; when several boxes scroll in the same
// frame, ink.tsx attributes the selection to the innermost viewport
// containing it (see pickFollowForSelection).
/**
 * At-bottom follow scroll recorded this frame: the scroll delta and
 * viewport bounds, consumed by ink.tsx to translate the active text
 * selection so the highlight stays anchored to the text.
 */
export type FollowScroll = {
  delta: number
  viewportTop: number
  viewportBottom: number
  viewportLeft?: number
  viewportRight?: number
  /** Current viewport rows map to PREVIOUS screen rows by this offset. */
  screenRowOffset?: number
}
let followScrolls: FollowScroll[] = []

/**
 * A ScrollBox viewport-edges change with NO content scroll: chrome mounting
 * or unmounting around the box (the new-messages pill, the sticky prompt
 * header, the working spinner, prompt multi-line growth) moves the edges
 * while scrollTop stands still, so no FollowScroll fires. `delta` is
 * therefore always 0 — the type extends FollowScroll only so
 * pickFollowForSelection can attribute the change by the PREVIOUS bounds
 * (viewportTop/viewportBottom carry the old edges, exactly what
 * anchor-containment needs). Equal movement of both edges is a viewport
 * translation, not an edge resize: its rowDelta must move the selection
 * without capturing or popping scroll debt. ink.tsx consumes these alongside
 * followScrolls and dispatches the two geometries separately.
 */
export type ViewportResize = FollowScroll & {
  /** Geometry kind: chrome edge change or a same-height viewport move. */
  kind: 'edge-resize' | 'translate'
  /** Signed screen-row movement of the ScrollBox itself this frame. Edge
   *  changes alone are 0; a chrome row mounting above the box moves it. */
  boxDeltaY?: number
  /** Screen-row movement for a `translate`; 0 for an edge resize. */
  rowDelta: number
  /** Viewport bounds BEFORE this frame's layout (= the frontFrame's). */
  prevTop: number
  prevBottom: number
  /** Viewport bounds AFTER this frame's layout. */
  top: number
  bottom: number
}
let viewportResizes: ViewportResize[] = []

/**
 * Classify a viewport edge change without consulting scroll state. A valid
 * same-height range whose two edges move by the same non-zero amount is a
 * screen-space translation; every other change is an edge resize. Invalid
 * ranges deliberately stay on the resize path so its collapse guards can
 * clear or preserve selection safely.
 * @param prevTop - previous viewport top row.
 * @param prevBottom - previous viewport bottom row.
 * @param top - current viewport top row.
 * @param bottom - current viewport bottom row.
 * @returns the geometry kind for the viewport event.
 */
export function classifyViewportChange(
  prevTop: number,
  prevBottom: number,
  top: number,
  bottom: number,
): 'edge-resize' | 'translate' {
  const valid = (lo: number, hi: number): boolean =>
    Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi
  if (!valid(prevTop, prevBottom) || !valid(top, bottom)) return 'edge-resize'
  const topDelta = top - prevTop
  const bottomDelta = bottom - prevBottom
  return topDelta !== 0 && topDelta === bottomDelta ? 'translate' : 'edge-resize'
}

/**
 * Read and clear this frame's viewport-resize events. At most one per
 * ScrollBox per frame; empty unless some box's edges moved.
 * @returns this frame's viewport-resize events; empty when none.
 */
export function consumeViewportResizes(): ViewportResize[] {
  const v = viewportResizes
  viewportResizes = []
  return v
}

/**
 * Read and clear the follow-scroll events recorded this frame. At most one
 * per ScrollBox (a box that follows AND drains reports only the follow —
 * the follow branch clears pendingScrollDelta before the drain runs);
 * several boxes may each report when they scroll in the same frame.
 * @returns this frame's follow-scroll events; empty when none.
 */
export function consumeFollowScroll(): FollowScroll[] {
  const f = followScrolls
  followScrolls = []
  return f
}

// ── Native terminal drain (iTerm2/Ghostty/etc. — proportional events) ──
// Minimum rows applied per frame. Above this, drain is proportional (~3/4
// of remaining) so big bursts catch up in log₄ frames while the tail
// decelerates smoothly. Hard cap is innerHeight-1 so DECSTBM hint fires.
const SCROLL_MIN_PER_FRAME = 4

// ── xterm.js (VS Code) smooth drain ──
// Low pending (≤5) drains ALL in one frame — slow wheel clicks should be
// instant (click → visible jump → done), not micro-stutter 1-row frames.
// Higher pending drains at a small fixed step so fast-scroll animation
// stays smooth (no big jumps). Pending >MAX snaps excess.
const SCROLL_INSTANT_THRESHOLD = 5 // ≤ this: drain all at once
const SCROLL_HIGH_PENDING = 12 // threshold for HIGH step
const SCROLL_STEP_MED = 2 // pending (INSTANT, HIGH): catch-up
const SCROLL_STEP_HIGH = 3 // pending ≥ HIGH: fast flick
const SCROLL_MAX_PENDING = 30 // snap excess beyond this

// xterm.js adaptive drain. Returns rows applied; mutates pendingScrollDelta.
function drainAdaptive(
  node: DOMElement,
  pending: number,
  innerHeight: number,
): number {
  const sign = pending > 0 ? 1 : -1
  let abs = Math.abs(pending)
  let applied = 0
  // Snap excess beyond animation window so big flicks don't coast.
  if (abs > SCROLL_MAX_PENDING) {
    applied += sign * (abs - SCROLL_MAX_PENDING)
    abs = SCROLL_MAX_PENDING
  }
  // ≤5: drain all (slow click = instant). Above: small fixed step.
  const step =
    abs <= SCROLL_INSTANT_THRESHOLD
      ? abs
      : abs < SCROLL_HIGH_PENDING
        ? SCROLL_STEP_MED
        : SCROLL_STEP_HIGH
  applied += sign * step
  const rem = abs - step
  // Cap total at innerHeight-1 so DECSTBM blit+shift fast path fires
  // (matches drainProportional). Excess stays in pendingScrollDelta.
  const cap = Math.max(1, innerHeight - 1)
  const totalAbs = Math.abs(applied)
  if (totalAbs > cap) {
    const excess = totalAbs - cap
    node.pendingScrollDelta = sign * (rem + excess)
    return sign * cap
  }
  node.pendingScrollDelta = rem > 0 ? sign * rem : undefined
  return applied
}

// Native proportional drain. step = max(MIN, floor(abs*3/4)), capped at
// innerHeight-1 so DECSTBM + blit+shift fast path fire.
function drainProportional(
  node: DOMElement,
  pending: number,
  innerHeight: number,
): number {
  const abs = Math.abs(pending)
  const cap = Math.max(1, innerHeight - 1)
  const step = Math.min(cap, Math.max(SCROLL_MIN_PER_FRAME, (abs * 3) >> 2))
  if (abs <= step) {
    node.pendingScrollDelta = undefined
    return pending
  }
  const applied = pending > 0 ? step : -step
  node.pendingScrollDelta = pending - applied
  return applied
}

// OSC 8 hyperlink escape sequences. Empty params (;;) — ansi-tokenize only
// recognizes this exact prefix. The id= param (for grouping wrapped lines)
// is added at terminal-output time in termio/osc.ts link().
const OSC = '\u001B]'
const BEL = '\u0007'

function wrapWithOsc8Link(text: string, url: string): string {
  return `${OSC}8;;${url}${BEL}${text}${OSC}8;;${BEL}`
}

/**
 * Build a mapping from each character position in the plain text to its segment index.
 * Returns an array where charToSegment[i] is the segment index for character i.
 * @param segments - the styled segments whose characters to map.
 * @returns an array mapping each plain-text character index to its segment index.
 */
function buildCharToSegmentMap(segments: StyledSegment[]): number[] {
  const map: number[] = []
  for (let i = 0; i < segments.length; i++) {
    const len = segments[i]!.text.length
    for (let j = 0; j < len; j++) {
      map.push(i)
    }
  }
  return map
}

/**
 * Apply styles to wrapped text by mapping each character back to its original segment.
 * This preserves per-segment styles even when text wraps across lines.
 * @param wrappedPlain - the wrapped plain text to style.
 * @param segments - the original styled segments.
 * @param charToSegment - character-to-segment index map for the original plain text.
 * @param originalPlain - the original unwrapped plain text.
 * @param trimEnabled - Whether whitespace trimming is enabled (wrap-trim mode).
 *   When true, we skip whitespace in the original that was trimmed from the output.
 *   When false (wrap mode), only separators marked 'gap' are skipped.
 * @param softWrap - per-line flags from wrapWithSoftWrap; a 'gap' line had its
 *   leading separator space elided, so that original character is skipped.
 * @returns the styled wrapped text.
 */
function applyStylesToWrappedText(
  wrappedPlain: string,
  segments: StyledSegment[],
  charToSegment: number[],
  originalPlain: string,
  trimEnabled: boolean = false,
  softWrap?: SoftWrapFlag[],
): string {
  const lines = wrappedPlain.split('\n')
  const resultLines: string[] = []

  let charIndex = 0
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx]!
    if (softWrap?.[lineIdx] === 'gap') charIndex++

    // In trim mode, skip leading whitespace that was trimmed from this line.
    // Only skip if the original has whitespace but the output line doesn't start
    // with whitespace (meaning it was trimmed). If both have whitespace, the
    // whitespace was preserved and we shouldn't skip.
    if (trimEnabled && line.length > 0) {
      const lineStartsWithWhitespace = /\s/.test(line[0]!)
      const originalHasWhitespace =
        charIndex < originalPlain.length && /\s/.test(originalPlain[charIndex]!)

      // Only skip if original has whitespace but line doesn't
      if (originalHasWhitespace && !lineStartsWithWhitespace) {
        while (
          charIndex < originalPlain.length &&
          /\s/.test(originalPlain[charIndex]!)
        ) {
          charIndex++
        }
      }
    }

    let styledLine = ''
    let runStart = 0
    let runSegmentIndex = charToSegment[charIndex] ?? 0

    for (let i = 0; i < line.length; i++) {
      const currentSegmentIndex = charToSegment[charIndex] ?? runSegmentIndex

      if (currentSegmentIndex !== runSegmentIndex) {
        // Flush the current run
        const runText = line.slice(runStart, i)
        const segment = segments[runSegmentIndex]
        if (segment) {
          let styled = applyTextStyles(runText, segment.styles)
          if (segment.hyperlink) {
            styled = wrapWithOsc8Link(styled, segment.hyperlink)
          }
          styledLine += styled
        } else {
          styledLine += runText
        }
        runStart = i
        runSegmentIndex = currentSegmentIndex
      }

      charIndex++
    }

    // Flush the final run
    const runText = line.slice(runStart)
    const segment = segments[runSegmentIndex]
    if (segment) {
      let styled = applyTextStyles(runText, segment.styles)
      if (segment.hyperlink) {
        styled = wrapWithOsc8Link(styled, segment.hyperlink)
      }
      styledLine += styled
    } else {
      styledLine += runText
    }

    resultLines.push(styledLine)

    // Skip newline character in original that corresponds to this line break.
    // This is needed when the original text contains actual newlines (not just
    // wrapping-inserted newlines). Without this, charIndex gets out of sync
    // because the newline is in originalPlain/charToSegment but not in the
    // split lines.
    if (charIndex < originalPlain.length && originalPlain[charIndex] === '\n') {
      charIndex++
    }

    // In trim mode, skip whitespace that was replaced by newline when wrapping.
    // We skip whitespace in the original until we reach a character that matches
    // the first character of the next line. This handles cases like:
    // - "AB   \tD" wrapped to "AB\n\tD" - skip spaces until we hit the tab
    // In non-trim mode, whitespace is preserved so no skipping is needed.
    if (trimEnabled && lineIdx < lines.length - 1) {
      const nextLine = lines[lineIdx + 1]!
      const nextLineFirstChar = nextLine.length > 0 ? nextLine[0] : null

      // Skip whitespace until we hit a char that matches the next line's first char
      while (
        charIndex < originalPlain.length &&
        /\s/.test(originalPlain[charIndex]!)
      ) {
        // Stop if we found the character that starts the next line
        if (
          nextLineFirstChar !== null &&
          originalPlain[charIndex] === nextLineFirstChar
        ) {
          break
        }
        charIndex++
      }
    }
  }

  return resultLines.join('\n')
}

/**
 * Wrap text and record which output lines are soft-wrap continuations
 * (i.e. the `\n` before them was inserted by word-wrap, not in the
 * source). wrapAnsi already processes each input line independently, so
 * wrapping per-input-line here gives identical output to a single
 * whole-string wrap while letting us mark per-piece provenance.
 * Truncate modes never add newlines (cli-truncate is whole-string) so
 * they fall through with softWrap undefined — no tracking, no behavior
 * change from the pre-softWrap path.
 *
 * `wrapLine` replaces the per-line wrap for decorated text (see
 * wrapDecoratedLine); without it every line wraps at maxWidth.
 * In 'wrap' mode wrap-ansi moves the separator space to the start of the
 * next row when a word exactly fills the width; that space is elided and
 * the row flagged 'gap' (row count and widest line are unchanged).
 */
function wrapWithSoftWrap(
  plainText: string,
  maxWidth: number,
  textWrap: Parameters<typeof wrapText>[2],
  wrapLine?: (line: string) => string[],
): { wrapped: string; softWrap: SoftWrapFlag[] | undefined } {
  if (textWrap !== 'wrap' && textWrap !== 'wrap-trim') {
    return {
      wrapped: wrapText(plainText, maxWidth, textWrap),
      softWrap: undefined,
    }
  }
  const origLines = plainText.split('\n')
  const outLines: string[] = []
  const softWrap: SoftWrapFlag[] = []
  for (const orig of origLines) {
    const pieces = wrapLine !== undefined
      ? wrapLine(orig)
      : wrapText(orig, maxWidth, textWrap).split('\n')
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!
      // Blank pieces retain their width for copy joins and trailing trim.
      if (
        i > 0 && textWrap === 'wrap' && piece.startsWith(' ') &&
        stringWidth(pieces[i - 1]!) === maxWidth && stringWidth(piece.trim()) > 0
      ) {
        outLines.push(piece.slice(1))
        softWrap.push('gap')
        continue
      }
      outLines.push(piece)
      softWrap.push(i > 0)
    }
  }
  return { wrapped: outLines.join('\n'), softWrap }
}

// If parent container is `<Box>`, text nodes will be treated as separate nodes in
// the tree and will have their own coordinates in the layout.
// To ensure text nodes are aligned correctly, take X and Y of the first text node
// and use it as offset for the rest of the nodes
// Only first node is taken into account, because other text nodes can't have margin or padding,
// so their coordinates will be relative to the first node anyway
function applyPaddingToText(
  node: DOMElement,
  text: string,
  softWrap?: SoftWrapFlag[],
): string {
  const yogaNode = node.childNodes[0]?.yogaNode

  if (yogaNode) {
    const offsetX = yogaNode.getComputedLeft()
    const offsetY = yogaNode.getComputedTop()
    text = '\n'.repeat(offsetY) + indentString(text, offsetX)
    if (softWrap && offsetY > 0) {
      // Prepend `false` for each padding line so indices stay aligned
      // with text.split('\n'). Mutate in place — caller owns the array.
      softWrap.unshift(...Array<SoftWrapFlag>(offsetY).fill(false))
    }
  }

  return text
}

/** Re-apply sorted, non-overlapping decoration runs at a new position. */
function pushNoSelectRuns(
  output: Output,
  x: number,
  y: number,
  runs: readonly TextNoSelectRun[] | undefined,
): void {
  if (runs === undefined) return
  const bx = Math.floor(x)
  const by = Math.floor(y)
  // A long block can alternate hard/soft masks on every row. Cache hits
  // must seek to the viewport instead of scanning all source rows.
  let lo = 0
  let hi = runs.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const run = runs[mid]!
    if (by + run.offset + run.height <= 0) lo = mid + 1
    else hi = mid
  }
  for (let i = lo; i < runs.length; i++) {
    const run = runs[i]!
    if (by + run.offset >= output.height) break
    if (run.width <= 0 || run.height <= 0) continue
    if (!output.isRectVisible(bx, by + run.offset, run.width, run.height)) continue
    output.noSelect({ x: bx, y: by + run.offset, width: run.width, height: run.height })
  }
}

/**
 * Paint one decorated text leaf (Styles.decoration). Same steps as the
 * plain ink-text paint (squash to segments, wrap, re-apply styles), then
 * the decoration is added per visual row: the header row above, the
 * prefix before every row, or hang prefixes on wrap continuations. It all
 * goes out in one output.write so cells, softWrap bookkeeping and copy
 * clearing see the rows the screen ends up holding. Decorated columns are
 * marked with output.noSelect, the same plane NoSelect boxes use.
 */
function paintDecoratedTextNode(
  node: DOMElement,
  x: number,
  y: number,
  output: Output,
  maxWidth: number,
  paddingLeft: number,
  paddingTop: number,
  decoration: TextDecoration,
  inheritedBackgroundColor: Color | undefined,
): void {
  const segments = squashTextNodesToSegments(
    node,
    inheritedBackgroundColor
      ? { backgroundColor: inheritedBackgroundColor }
      : undefined,
  )
  const plainText = segments.map(s => s.text).join('')
  const prefix = decoration.prefix
  const prefixWidth = prefix?.width ?? 0
  const textWrap = node.style.textWrap ?? 'wrap'
  const wraps = textWrap === 'wrap' || textWrap === 'wrap-trim'

  // The header row, padded to the node width when a fill unit is given and
  // cut to it when the header itself is wider: the measure counts it as
  // exactly one row.
  let headerRow =
    decoration.header === undefined
      ? undefined
      : decoration.headerFill === undefined
        ? decoration.header
        : decoration.header +
          decoration.headerFill.repeat(
            Math.max(0, maxWidth - stringWidth(decoration.header)),
          )
  if (headerRow !== undefined && stringWidth(headerRow) > maxWidth) {
    headerRow = wrapText(headerRow, maxWidth, 'truncate')
  }

  // Header-only decoration (an empty fenced block): one noSelect row.
  if (plainText === '') {
    if (headerRow === undefined) return
    // The whole header row is excluded from selection, fill or not.
    const width = Math.max(stringWidth(headerRow), maxWidth)
    const runs: TextNoSelectRun[] = width > 0 ? [{ offset: 0, height: 1, width }] : []
    textPaintCache.set(node, {
      maxWidth, background: inheritedBackgroundColor, paddingLeft, paddingTop,
      text: headerRow, lines: [headerRow], softWrap: undefined, decoration,
      noSelectRuns: runs.length > 0 ? runs : undefined,
    })
    output.write(Math.floor(x), Math.floor(y), headerRow, undefined, [headerRow])
    pushNoSelectRuns(output, x, y, runs)
    return
  }

  // Same decision and per-line wrap as measureDecoratedText: if any line
  // overflows its budget, every line goes through wrapDecoratedLine.
  const rawLines = plainText.split('\n')
  const budget = decoratedWrapBudget(decoration, maxWidth)
  const needsWrapping = wraps && rawLines.some(raw => lineWidth(raw) > budget)

  let styled: string
  let softWrap: SoftWrapFlag[] | undefined
  if (needsWrapping) {
    const wrap = (t: string, w: number): string => wrapText(t, w, textWrap)
    const w = wrapWithSoftWrap(plainText, maxWidth, textWrap, line =>
      wrapDecoratedLine(line, line, maxWidth, decoration, wrap))
    softWrap = w.softWrap
    if (segments.length === 1) {
      const segment = segments[0]!
      styled = w.wrapped
        .split('\n')
        .map(line => {
          let styledLine = applyTextStyles(line, segment.styles)
          if (segment.hyperlink) {
            styledLine = wrapWithOsc8Link(styledLine, segment.hyperlink)
          }
          return styledLine
        })
        .join('\n')
    } else {
      const charToSegment = buildCharToSegmentMap(segments)
      styled = applyStylesToWrappedText(
        w.wrapped,
        segments,
        charToSegment,
        plainText,
        textWrap === 'wrap-trim',
        w.softWrap,
      )
    }
  } else {
    styled = segments
      .map(segment => {
        let styledText = applyTextStyles(segment.text, segment.styles)
        if (segment.hyperlink) {
          styledText = wrapWithOsc8Link(styledText, segment.hyperlink)
        }
        return styledText
      })
      .join('')
  }

  const contentRows = softWrap?.length ?? rawLines.length
  styled = applyPaddingToText(node, styled, softWrap)

  const rows = styled.split('\n')
  const flags: SoftWrapFlag[] = softWrap ?? new Array<SoftWrapFlag>(rows.length).fill(false)
  const noSelectRuns: TextNoSelectRun[] = []
  // Rows applyPaddingToText put above the content.
  const paddingRows = rows.length - contentRows

  let headerOffset = 0
  if (headerRow !== undefined) {
    rows.unshift(headerRow)
    flags.unshift(false)
    headerOffset = 1
    const headerWidth = Math.max(stringWidth(headerRow), maxWidth)
    if (headerWidth > 0) {
      noSelectRuns.push({ offset: 0, height: 1, width: headerWidth })
    }
  }

  if (prefixWidth > 0 && prefix !== undefined) {
    for (let r = headerOffset; r < rows.length; r++) {
      rows[r] = prefix.text + rows[r]!
      const ns = (flags[r] ? prefix.continuationNoSelect : undefined) ?? prefix.noSelect ?? 0
      if (ns <= 0) continue
      const last = noSelectRuns.at(-1)
      if (last?.width === ns && last.offset + last.height === r) last.height++
      else noSelectRuns.push({ offset: r, height: 1, width: ns })
    }
  } else if (decoration.hang === true) {
    // Continuation rows get their source line's leading structure: rails
    // repeat as glyphs, markers/checkboxes/indents become spaces. The
    // prefix is parsed from the line's first row and is never wider than
    // the hang the wrap budgeted for. Injected columns are noSelect so
    // copied bytes match the unwrapped line.
    const firstContentRow = headerOffset + paddingRows
    let sourceLine = -1
    let lineStart = headerOffset
    let lineHang: HangInfo | null | undefined
    let runStart = -1
    let runWidth = 0
    const closeRun = (endRow: number): void => {
      if (runStart >= 0 && endRow > runStart && runWidth > 0) {
        noSelectRuns.push({ offset: runStart, height: endRow - runStart, width: runWidth })
      }
      runStart = -1
      runWidth = 0
    }
    for (let r = headerOffset; r < rows.length; r++) {
      if (!flags[r]) {
        closeRun(r)
        lineStart = r
        lineHang = undefined
        if (r >= firstContentRow) sourceLine++
        continue
      }
      if (lineHang === undefined) {
        // null: this line paints its continuations without a prefix
        // (no structure, or too narrow for one; see hangWidthAt).
        lineHang = hangWidthAt(rawLines[sourceLine] ?? '', maxWidth) > 0
          ? deriveHang(rows[lineStart]!) ?? null
          : null
      }
      if (lineHang === null) {
        closeRun(r)
        continue
      }
      rows[r] = rebuildHangPrefix(rows[lineStart]!, lineHang) + rows[r]!
      if (runStart >= 0 && runWidth === lineHang.width) continue
      closeRun(r)
      runStart = r
      runWidth = lineHang.width
    }
    closeRun(rows.length)
  }

  const text = rows.join('\n')
  textPaintCache.set(node, {
    maxWidth, background: inheritedBackgroundColor, paddingLeft, paddingTop,
    text, lines: rows, softWrap: flags, decoration,
    noSelectRuns: noSelectRuns.length > 0 ? noSelectRuns : undefined,
  })
  output.write(Math.floor(x), Math.floor(y), text, flags, rows)
  pushNoSelectRuns(output, x, y, noSelectRuns)
}
/**
 * Render a laid-out node subtree into the output buffer.
 * After yoga lays out the tree, each node is painted to the output object,
 * which later gets written to the terminal.
 * @param node - the DOM node to render.
 * @param output - the output buffer receiving paint operations.
 * @param options - render options: the child coordinate offset, the
 *   previous frame's screen for blitting, whether to skip the node's own
 *   blit, and the inherited background color.
 */
function renderNodeToOutput(
  node: DOMElement,
  output: Output,
  options: {
    offsetX?: number
    offsetY?: number
    prevScreen: Screen | undefined
    // Force this node to descend instead of blitting its own rect, while
    // still passing prevScreen to children. Used for non-opaque absolute
    // overlays over a dirty clipped region: the overlay's full rect has
    // transparent gaps (stale underlying content in prevScreen), but its
    // opaque descendants' narrower rects are safe to blit.
    skipSelfBlit?: boolean
    inheritedBackgroundColor?: Color
  },
): void {
  const {
    offsetX = 0,
    offsetY = 0,
    prevScreen,
    skipSelfBlit = false,
    inheritedBackgroundColor,
  } = options
  const { yogaNode } = node

  if (yogaNode) {
    if (yogaNode.getDisplay() === LayoutDisplay.None) {
      // Clear old position if node was visible before becoming hidden
      if (node.dirty) {
        const cached = nodeCache.get(node)
        if (cached) {
          output.clear({
            x: Math.floor(cached.x),
            y: Math.floor(cached.y),
            width: Math.floor(cached.width),
            height: Math.floor(cached.height),
          })
          // Drop descendants' cache too — hideInstance's markDirty walks UP
          // only, so descendants' .dirty stays false. Their nodeCache entries
          // survive with pre-hide rects. On unhide, if position didn't shift,
          // the clean-subtree blit check passes and copies EMPTY cells from
          // prevScreen (cleared here) → content vanishes.
          dropSubtreeCache(node)
          layoutShifted = true
        }
      }
      return
    }

    // Left and top positions in Yoga are relative to their parent node
    const x = offsetX + yogaNode.getComputedLeft()
    const yogaTop = yogaNode.getComputedTop()
    let y = offsetY + yogaTop
    const width = yogaNode.getComputedWidth()
    const height = yogaNode.getComputedHeight()
    const imageSource =
      node.nodeName === 'ink-image'
        ? terminalImageSourceFromAttributes(node.attributes)
        : undefined
    const imageAdmitted =
      imageSource === undefined
        ? false
        : output.image(node, x, y, width, height, imageSource, node.style.backgroundColor ?? inheritedBackgroundColor)

    // Absolute-positioned overlays anchored above their parent
    // (bottom='100%') compute negative screen y when their content is
    // taller than the space above the anchor. Do NOT clamp y to 0 here:
    // shifting the node down breaks the bottom-anchoring contract — the
    // panel's BOTTOM would overflow past the anchor and paint over the
    // composer/status rows below it (small-terminal overlay reports).
    // Instead let the y<0 rows clip naturally: setCellAt drops cells above
    // row 0 and blitRegion clamps in screen space, so the panel keeps its
    // bottom pinned at the anchor and only loses its topmost rows — the
    // same semantics as CSS clipping above the containing block. Producers
    // prevent the case entirely by maxHeight-ing the overlay to the actual
    // space above the anchor (OverlayAbove), so clipping is the last
    // resort, not the layout.

    // Check if we can skip this subtree (clean node with unchanged layout).
    // Blit cells from previous screen instead of re-rendering.
    const cached = nodeCache.get(node)
    // The node's EFFECTIVE background = its own + the inherited one. When it
    // changed since the last frame (hover on/off toggles a row's
    // backgroundColor, a parent's bg swap changes every child's inherited
    // value), prevScreen still holds the OLD background — a clean child
    // blitting it would resurrect the stale color (stuck hover highlights:
    // the row's fill is skipped once the bg is removed, its clean children
    // then blit the previous bg'd cells, the frame equals prevScreen, the
    // diff finds nothing, and the highlight never clears). Compare against
    // the value recorded at the previous render and refuse the blit when it
    // moved.
    // `occlusionColor` promotes to a real background only while a
    // terminal image sits behind this node's rect (see the Styles doc):
    // transparent overlay surfaces in the common frame, covered image
    // placements otherwise.
    const occlusionBackground =
      node.style.backgroundColor === undefined &&
      node.style.occlusionColor !== undefined &&
      terminalImageBehindRect(output, x, y, width, height)
        ? node.style.occlusionColor
        : undefined
    if (
      node.style.occlusionColor !== undefined &&
      node.style.backgroundColor === undefined
    ) {
      occlusionSurfacesCur.push({
        node,
        x: Math.floor(x),
        y: Math.floor(y),
        width: Math.floor(width),
        height: Math.floor(height),
        filled: occlusionBackground !== undefined,
      })
    }
    const effectiveBg =
      node.style.backgroundColor ?? occlusionBackground ?? inheritedBackgroundColor
    const bgChanged = cached?.bg !== effectiveBg
    const imageBackingChanged =
      node.nodeName === 'ink-image' &&
      output.terminalImagesEnabled &&
      imageAdmitted !== output.hadPreviousImage(node)
    if (
      !node.dirty &&
      !skipSelfBlit &&
      // A backdrop node re-emits its shade every frame: the cells beneath it
      // may have been rewritten by an earlier sibling (streaming text), and
      // only a shade placed at this node's point in the paint order dims
      // them without touching the card painted after it.
      node.style.backdrop === undefined &&
      node.pendingScrollDelta === undefined &&
      cached &&
      cached.x === x &&
      cached.y === y &&
      cached.width === width &&
      cached.height === height &&
      !bgChanged &&
      !imageBackingChanged &&
      prevScreen
    ) {
      const fx = Math.floor(x)
      const fy = Math.floor(y)
      const fw = Math.floor(width)
      const fh = Math.floor(height)
      if (output.reuseImages(node)) {
        if (node.style.position === 'absolute' && paintsOwnRect(node)) {
          output.selectionOcclusion({ x: fx, y: fy, width: fw, height: fh }, paneIdsForSurface(node), prevScreen)
        }
        output.blit(prevScreen, fx, fy, fw, fh)
        if (node.style.position === 'absolute') {
          absoluteRectsCur.push(cached)
          absoluteHitList.push({ node, rect: cached })
        }
        // Absolute descendants can paint outside this node's layout bounds
        // (e.g. a slash menu with position='absolute' bottom='100%' floats
        // above). If a dirty clipped sibling re-rendered and overwrote those
        // cells, the blit above only restored this node's own rect — the
        // absolute descendants' cells are lost. Re-blit them from prevScreen
        // so the overlays survive.
        blitEscapingAbsoluteDescendants(
          node,
          output,
          prevScreen,
          fx,
          fy,
          fw,
          fh,
        )
        return
      }
    }

    // Clear stale content from the old position when re-rendering.
    // Dirty: content changed. Moved: position/size changed (e.g., sibling
    // above changed height), old cells still on the terminal.
    const positionChanged =
      cached !== undefined &&
      (cached.x !== x ||
        cached.y !== y ||
        cached.width !== width ||
        cached.height !== height)
    if (positionChanged) {
      layoutShifted = true
    }
    if (cached && (node.dirty || positionChanged)) {
      output.clear(
        {
          x: Math.floor(cached.x),
          y: Math.floor(cached.y),
          width: Math.floor(cached.width),
          height: Math.floor(cached.height),
        },
        node.style.position === 'absolute',
      )
    }

    // Read before deleting — hasRemovedChild disables prevScreen blitting
    // for siblings to prevent stale overflow content from being restored.
    const clears = pendingClears.get(node)
    const hasRemovedChild = clears !== undefined
    if (hasRemovedChild) {
      layoutShifted = true
      for (const rect of clears) {
        output.clear({
          x: Math.floor(rect.x),
          y: Math.floor(rect.y),
          width: Math.floor(rect.width),
          height: Math.floor(rect.height),
        })
      }
      pendingClears.delete(node)
    }

    // Yoga squeezed this node to zero height (overflow in a height-constrained
    // parent) AND a sibling lands at the same y. Skip rendering — both would
    // write to the same row; if the sibling's content is shorter, this node's
    // tail chars ghost (e.g. "false" + "true" = "truee"). The clear above
    // already handled the visible→squeezed transition.
    //
    // The sibling-overlap check is load-bearing: Yoga's pixel-grid rounding
    // can give a box h=0 while still leaving a row for it (next sibling at
    // y+1, not y). HelpV2's third shortcuts column hits this — skipping
    // unconditionally drops its last row from /help output.
    if (height === 0 && siblingSharesY(node, yogaNode)) {
      nodeCache.set(node, { x, y, width, height, top: yogaTop, opaque: paintsOwnRect(node) })
      node.dirty = false
      return
    }

    // Text is a paint leaf: unlike boxes, it cannot own an escaping overlay.
    // Keep the old-position cleanup above, but cull before squash/wrap/style.
    if (node.nodeName === 'ink-text' && width > 0 && height > 0 && !output.isRectVisible(x, y, width, height)) {
      nodeCache.delete(node)
      node.dirty = false
      return
    }

    if (node.nodeName === 'ink-raw-ansi') {
      // Pre-rendered ANSI content. The producer already wrapped to width and
      // emitted terminal-ready escape codes. Skip squash, measure, wrap, and
      // style re-application — output.write() parses ANSI directly into cells.
      const text = node.attributes['rawText'] as string
      if (text) {
        output.write(x, y, text)
      }
    } else if (node.nodeName === 'ink-text') {
      // A partially visible long block moves on every scroll/stream frame.
      // Node blits cannot reuse it at a new y, but its prepared lines can.
      // Keep one current preparation, independent of the shared wrap LRU
      // (a single large tool/code block can overflow that cache by itself).
      const maxWidth = Math.min(getMaxWidth(yogaNode), output.width - x)
      const paddingNode = node.childNodes[0]?.yogaNode
      const paddingLeft = paddingNode?.getComputedLeft() ?? 0
      const paddingTop = paddingNode?.getComputedTop() ?? 0
      const decoration = node.style.decoration
      const prepared = textPaintCache.get(node)
      if (
        prepared !== undefined &&
        prepared.maxWidth === maxWidth &&
        prepared.background === inheritedBackgroundColor &&
        prepared.paddingLeft === paddingLeft &&
        prepared.paddingTop === paddingTop &&
        prepared.decoration === decoration
      ) {
        output.write(x, y, prepared.text, prepared.softWrap, prepared.lines)
        pushNoSelectRuns(output, x, y, prepared.noSelectRuns)
      } else if (decoration !== undefined) {
        paintDecoratedTextNode(
          node,
          x,
          y,
          output,
          maxWidth,
          paddingLeft,
          paddingTop,
          decoration,
          inheritedBackgroundColor,
        )
      } else {
        const segments = squashTextNodesToSegments(
          node,
          inheritedBackgroundColor
            ? { backgroundColor: inheritedBackgroundColor }
            : undefined,
        )

        // First, get plain text to check if wrapping is needed
        const plainText = segments.map(s => s.text).join('')

        if (plainText.length > 0) {
          // Use the same content constraint as measurement, not the rounded
          // pixel-grid box. Offscreen overflow still clips at the terminal edge.
          const textWrap = node.style.textWrap ?? 'wrap'

          // Check if wrapping is needed
          const needsWrapping = widestLine(plainText) > maxWidth

          let text: string
          let softWrap: SoftWrapFlag[] | undefined
          if (needsWrapping && segments.length === 1) {
            // Single segment: wrap plain text first, then apply styles to each line
            const segment = segments[0]!
            const w = wrapWithSoftWrap(plainText, maxWidth, textWrap)
            softWrap = w.softWrap
            text = w.wrapped
              .split('\n')
              .map(line => {
                let styled = applyTextStyles(line, segment.styles)
                // Apply OSC 8 hyperlink per-line so each line is independently
                // clickable. output.ts splits on newlines and tokenizes each
                // line separately, so a single wrapper around the whole block
                // would only apply the hyperlink to the first line.
                if (segment.hyperlink) {
                  styled = wrapWithOsc8Link(styled, segment.hyperlink)
                }
                return styled
              })
              .join('\n')
          } else if (needsWrapping) {
            // Multiple segments with wrapping: wrap plain text first, then re-apply
            // each segment's styles based on character positions. This preserves
            // per-segment styles even when text wraps across lines.
            const w = wrapWithSoftWrap(plainText, maxWidth, textWrap)
            softWrap = w.softWrap
            const charToSegment = buildCharToSegmentMap(segments)
            text = applyStylesToWrappedText(
              w.wrapped,
              segments,
              charToSegment,
              plainText,
              textWrap === 'wrap-trim',
              softWrap,
            )
            // Hyperlinks are handled per-run in applyStylesToWrappedText via
            // wrapWithOsc8Link, similar to how styles are applied per-run.
          } else {
            // No wrapping needed: apply styles directly
            text = segments
              .map(segment => {
                let styledText = applyTextStyles(segment.text, segment.styles)
                if (segment.hyperlink) {
                  styledText = wrapWithOsc8Link(styledText, segment.hyperlink)
                }
                return styledText
              })
              .join('')
          }

          text = applyPaddingToText(node, text, softWrap)

          const lines = text.split('\n')
          textPaintCache.set(node, {
            maxWidth, background: inheritedBackgroundColor, paddingLeft, paddingTop,
            text, lines, softWrap,
            decoration: undefined, noSelectRuns: undefined,
          })
          output.write(x, y, text, softWrap, lines)
        }
      }
    } else if (
      node.nodeName === 'ink-image' &&
      imageAdmitted &&
      output.terminalImagesEnabled
    ) {
      // Kitty placements use an extreme negative z-index so later terminal
      // cells can cover them. A colored ancestor has already filled this
      // rect, though, and those non-default-background cells would also hide
      // the image itself. Replace only the image-owned cells with default-
      // background spaces; layout and surrounding inherited color stay intact.
      //
      // Sixel paints the raster OVER the cells instead, so its backing may
      // (and must) carry the surface background: the raster covers those
      // cells anyway, and terminal-default blanks would show as black holes
      // wherever the raster misses a cell — aspect rounding at the right
      // edge, or a suppressed placement whose cells the frame no longer
      // repaints.
      const imageWidth = Math.floor(width)
      const imageHeight = Math.floor(height)
      // Sixel paints the raster OVER the cells only when the placement has a
      // backing colour to composite onto. A transparent placement (no
      // background) keeps the Kitty rule instead: blank cells, so a wallpaper
      // or translucent terminal shows through around the ink.
      const backingColor = output.opaqueImageBacking
        ? output.imagePlacementBackground(node) as Color | undefined
        : undefined
      const imageLine = ' '.repeat(imageWidth)
      const fillLine = backingColor === undefined
        ? imageLine
        : applyTextStyles(imageLine, { backgroundColor: backingColor })
      output.write(
        Math.floor(x),
        Math.floor(y),
        Array(imageHeight).fill(fillLine).join('\n'),
      )
      output.imageBacking(node)
      for (const child of node.childNodes) {
        if (child.nodeName !== '#text') dropSubtreeCache(child as DOMElement)
      }
    } else if (node.nodeName === 'ink-box' || node.nodeName === 'ink-image') {
      const boxBackgroundColor =
        node.style.backgroundColor ?? occlusionBackground ?? inheritedBackgroundColor

      // Mark this box's region as non-selectable (fullscreen text
      // selection). noSelect ops are applied AFTER blits/writes in
      // output.get(), so this wins regardless of what's rendered into
      // the region. On the clean-subtree path, blitRegion preserves the
      // noSelect bitmap alongside cells copied from prevScreen.
      //
      // 'from-left-edge' extends the exclusion from col 0 so any
      // upstream indentation (tool prefix, tree lines) is covered too
      // — a multi-row drag over a diff gutter shouldn't pick up the
      // `  ⎿  ` prefix on row 0 or the blank cells under it on row 1+.
      if (node.style.position === 'absolute' && paintsOwnRect(node)) {
        output.selectionOcclusion({ x: Math.floor(x), y: Math.floor(y), width: Math.floor(width), height: Math.floor(height) }, paneIdsForSurface(node))
      }
      if (node.style.selectionPane !== undefined) {
        output.selectionPane({ x: Math.floor(x), y: Math.floor(y), width: Math.floor(width), height: Math.floor(height) }, node.style.selectionPane, node.style.selectionPaneViewport)
      }
      if (node.style.noSelect) {
        const boxX = Math.floor(x)
        const fromEdge = node.style.noSelect === 'from-left-edge'
        output.noSelect({
          x: fromEdge ? 0 : boxX,
          y: Math.floor(y),
          width: fromEdge ? boxX + Math.floor(width) : Math.floor(width),
          height: Math.floor(height),
        })
      }

      const overflowX = node.style.overflowX ?? node.style.overflow
      const overflowY = node.style.overflowY ?? node.style.overflow
      const clipHorizontally = overflowX === 'hidden' || overflowX === 'scroll'
      const clipVertically = overflowY === 'hidden' || overflowY === 'scroll'
      const isScrollY = overflowY === 'scroll'

      const needsClip = clipHorizontally || clipVertically
      let y1: number | undefined
      let y2: number | undefined
      if (needsClip) {
        const x1 = clipHorizontally
          ? x + yogaNode.getComputedBorder(LayoutEdge.Left)
          : undefined

        const x2 = clipHorizontally
          ? x +
            yogaNode.getComputedWidth() -
            yogaNode.getComputedBorder(LayoutEdge.Right)
          : undefined

        y1 = clipVertically
          ? y + yogaNode.getComputedBorder(LayoutEdge.Top)
          : undefined

        y2 = clipVertically
          ? y +
            yogaNode.getComputedHeight() -
            yogaNode.getComputedBorder(LayoutEdge.Bottom)
          : undefined

        output.clip({ x1, x2, y1, y2 })
      }

      if (isScrollY) {
        // Scroll containers follow the ScrollBox component structure:
        // a single content-wrapper child with flexShrink:0 (doesn't shrink
        // to fit), whose children are the scrollable items. scrollHeight
        // comes from the wrapper's intrinsic Yoga height. The wrapper is
        // rendered with its Y translated by -scrollTop; its children are
        // culled against the visible window.
        const padTop = yogaNode.getComputedPadding(LayoutEdge.Top)
        const innerHeight = Math.max(
          0,
          (y2 ?? y + height) -
            (y1 ?? y) -
            padTop -
            yogaNode.getComputedPadding(LayoutEdge.Bottom),
        )

        const content = node.childNodes.find(c => (c as DOMElement).yogaNode) as
          | DOMElement
          | undefined
        const contentYoga = content?.yogaNode
        // scrollHeight is the intrinsic height of the content wrapper.
        // Do NOT add getComputedTop() — that's the wrapper's offset
        // within the viewport (equal to the scroll container's
        // paddingTop), and innerHeight already subtracts padding, so
        // including it double-counts padding and inflates maxScroll.
        let scrollHeight = contentYoga?.getComputedHeight() ?? 0
        // Defensive extent floor: the wrapper's Yoga height can land ONE LINE
        // short of its children's laid-out extent (the engine's flex-basis
        // measure cache and the child's final subtree layout can disagree by
        // a row — measured on resume of a long session: wrapper 286 while the
        // last row's bottom sat at 287, stable across forced re-layouts). A
        // short scrollHeight clamps maxScroll below the real bottom, so the
        // sticky pin parks the viewport a line up and the tail line culls
        // against the viewport edge — permanently invisible AND unreachable
        // (no scroll position ever shows it; the user loses the newest
        // message). The children's real extent is the authoritative floor.
        // O(direct children) — the windowed list keeps this tiny, and the
        // painter walks the same nodes right below.
        if (content !== undefined) {
          for (const child of content.childNodes) {
            const childYoga = (child as DOMElement).yogaNode
            if (childYoga === undefined) continue
            const bottom = childYoga.getComputedTop() + childYoga.getComputedHeight()
            if (bottom > scrollHeight) scrollHeight = bottom
          }
        }
        // Capture previous scroll bounds BEFORE overwriting — the at-bottom
        // follow check compares against last frame's max.
        const prevScrollHeight = node.scrollHeight ?? scrollHeight
        const prevViewportHeight = node.scrollViewportHeight
        const prevInnerHeight = prevViewportHeight ?? innerHeight
        const prevViewportTop = node.scrollViewportTop
        node.scrollHeight = scrollHeight
        node.scrollViewportHeight = innerHeight
        // Viewport-height change is the one geometry move no scroll notify
        // covers: chrome above/below the box mounts or unmounts (pill,
        // pinned header, recap row) or the terminal changes row count —
        // the viewport resizes with no scroll delta and no sticky flip,
        // while subscribers that paint from the handle's bounds still hold
        // the previous pass's geometry. Fire only on a real transition
        // between two passes: a first frame (`undefined`) observed no
        // change, and scrollTop/scrollViewportTop motion is excluded on
        // purpose (see DOMElement.onViewportHeightChange). Called in the
        // render pass like onStickyRestore below.
        if (
          prevViewportHeight !== undefined &&
          prevViewportHeight !== innerHeight
        ) {
          node.onViewportHeightChange?.()
        }
        // Absolute screen-buffer row where the scrollable area (inside
        // padding) begins. Exposed via ScrollBoxHandle.getViewportTop() so
        // drag-to-scroll can detect when the drag leaves the scroll viewport.
        const boxY = y1 ?? y
        const boxDeltaY =
          node.scrollBoxY === undefined ? 0 : boxY - node.scrollBoxY
        node.scrollBoxY = boxY
        node.scrollViewportTop = boxY + padTop
        // Viewport-edges change with no scroll delta (chrome mount/unmount
        // around the box) — recorded for the selection translate in ink.tsx.
        // prevViewportTop defined ⇒ a previous frame wrote both bounds, so
        // prevInnerHeight is that frame's real height (the ?? fallback only
        // fires on the first frame, which the prevViewportTop check skips).
        const viewportBottom = node.scrollViewportTop + innerHeight - 1
        const screenRowOffset =
          prevViewportTop !== undefined &&
          classifyViewportChange(
            prevViewportTop,
            prevViewportTop + prevInnerHeight - 1,
            node.scrollViewportTop,
            viewportBottom,
          ) === 'translate'
            ? node.scrollViewportTop - prevViewportTop
            : boxDeltaY
        if (
          prevViewportTop !== undefined &&
          (node.scrollViewportTop !== prevViewportTop ||
            viewportBottom !== prevViewportTop + prevInnerHeight - 1)
        ) {
          const prevViewportBottom = prevViewportTop + prevInnerHeight - 1
          const kind = classifyViewportChange(
            prevViewportTop,
            prevViewportBottom,
            node.scrollViewportTop,
            viewportBottom,
          )
          viewportResizes.push({
            delta: 0,
            viewportTop: prevViewportTop,
            viewportLeft: Math.floor(x),
            viewportRight: Math.floor(x + width) - 1,
            viewportBottom: prevViewportBottom,
            kind,
            boxDeltaY,
            rowDelta: kind === 'translate' ? node.scrollViewportTop - prevViewportTop : 0,
            prevTop: prevViewportTop,
            prevBottom: prevViewportBottom,
            top: node.scrollViewportTop,
            bottom: viewportBottom,
          })
        }

        const maxScroll = Math.max(0, scrollHeight - innerHeight)
        // scrollAnchor: scroll so the anchored element's top is at the
        // viewport top (plus offset). Yoga is FRESH — same calculateLayout
        // pass that just produced scrollHeight. Deterministic alternative
        // to scrollTo(N) which bakes a number that's stale by the throttled
        // render; the element ref defers the read to now. One-shot snap.
        // A prior eased-seek version (proportional drain over ~5 frames)
        // moved scrollTop without firing React's notify → parent's quantized
        // store snapshot never updated → StickyTracker got stale range props
        // → firstVisible wrong. Also: SCROLL_MIN_PER_FRAME=4 with snap-at-1
        // ping-ponged forever at delta=2. Smooth needs drain-end notify
        // plumbing; shipping instant first. stickyScroll overrides.
        if (node.scrollAnchor) {
          const anchorTop = node.scrollAnchor.el.yogaNode?.getComputedTop()
          if (anchorTop != null) {
            node.scrollTop = anchorTop + node.scrollAnchor.offset
            node.pendingScrollDelta = undefined
            node.scrollFollowPending = false
            node.scrollPaintedTop = undefined
          }
          node.scrollAnchor = undefined
        }
        // At-bottom follow. Positional: if scrollTop was at (or past) the
        // previous max, pin to the new max. Scroll away → stop following;
        // scroll back (or scrollToBottom/sticky attr) → resume. The sticky
        // flag is OR'd in for cold start (scrollTop=0 before first layout)
        // and scrollToBottom-from-far-away (flag set before scrollTop moves)
        // — the imperative field takes precedence over the attribute so
        // scrollTo/scrollBy can break stickiness. pendingDelta<0 guard:
        // don't cancel an in-flight scroll-up when content races in.
        // Capture scrollTop before follow so ink.tsx can translate any
        // active text selection by the same delta (native terminal behavior:
        // view keeps scrolling, highlight walks up with the text).
        const scrollTopBeforeFollow = node.scrollTop ?? 0
        const sticky =
          node.stickyScroll ?? Boolean(node.attributes['stickyScroll'])
        const prevMaxScroll = node.scrollPrevMax ?? Math.max(0, prevScrollHeight - prevInnerHeight)
        // Positional check only valid when content grew — virtualization can
        // transiently SHRINK scrollHeight (tail unmount + stale heightCache
        // spacer) making scrollTop >= prevMaxScroll true by artifact, not
        // because the user was at bottom.
        const grew = scrollHeight >= prevScrollHeight
        // A shrink frame is a MEASUREMENT artifact, not real content loss:
        // following it (or clamping to its smaller maxScroll) would yank an
        // explicitly scrolled-away view up — all the way to 0 when the
        // transient measurement drops below the viewport. Freeze the
        // position for that frame; the next growth frame re-validates it.
        const shrunk = scrollHeight < prevScrollHeight
        // Only real growth (or a settled measurement) refreshes the trusted
        // maxScroll used by the positional at-bottom check — otherwise the
        // frame AFTER an artifact shrink compares against the shrunken
        // maxScroll and yanks a mid-scroll view to the bottom (opentui #709:
        // content-size changes must not reset the manual-scroll state).
        if (!shrunk) node.scrollPrevMax = maxScroll
        // Positional at-bottom also fires on NO-GROWTH frames when the
        // scroll position already sits at maxScroll: a wheel-down that
        // lands exactly on the bottom re-pins the follow (and restores
        // stickyScroll below) so the "N new messages" pill clears once the
        // user scrolls home — otherwise sticky stays broken until the next
        // content growth, and an idle stream leaves the pill stuck.
        // `followBottom={false}` opts a list out of the positional pin while
        // leaving explicit scrolling (and an explicit stickyScroll) intact.
        const followBottom = node.attributes['followBottom'] !== false
          && node.attributes['followBottom'] !== 'false'
        const atBottom =
          sticky ||
          (followBottom &&
            scrollTopBeforeFollow >= prevMaxScroll &&
            (grew || scrollTopBeforeFollow >= maxScroll))
        if (atBottom && (node.pendingScrollDelta ?? 0) >= 0 && !shrunk) {
          node.scrollTop = maxScroll
          node.pendingScrollDelta = undefined
          // Sync flag so useVirtualScroll's isSticky() agrees with positional
          // state — sticky-broken-but-at-bottom (wheel tremor, click-select
          // at max) otherwise leaves useVirtualScroll's clamp holding the
          // viewport short of new streaming content. scrollTo/scrollBy set
          // false; this restores true, same as scrollToBottom() would.
          // Only restore when (a) positionally at bottom and (b) the flag
          // was explicitly broken (===false) by scrollTo/scrollBy. When
          // undefined (never set by user action) leave it alone — setting it
          // would make the sticky flag sticky-by-default and lock out
          // direct scrollTop writes (e.g. the alt-screen-perf test).
          if (
            node.stickyScroll === false &&
            scrollTopBeforeFollow >= prevMaxScroll
          ) {
            node.stickyScroll = true
            node.onStickyRestore?.()
          }
        }
        // Selection follow is recorded after the paint clamp below: the
        // requested scrollTop may run ahead of the mounted window, and
        // translating a selection by the requested delta would capture rows
        // that are still on screen (duplicate copy rows).
        // Drain pendingScrollDelta. Native terminals (proportional burst
        // events) use proportional drain; xterm.js (VS Code, sparse events +
        // app-side accel curve) uses adaptive small-step drain. isXtermJs()
        // depends on the async XTVERSION probe, but by the time this runs
        // (pendingScrollDelta is only set by wheel events, >>50ms after
        // startup) the probe has resolved — same timing guarantee the
        // wheel-accel curve relies on.
        let cur = node.scrollTop ?? 0
        // An explicit jump resets scrollPaintedTop. Resolve its baseline after
        // anchor/bottom positioning but before a same-batch wheel is drained.
        // Match the paint clamp: normalizing a negative anchor is not a scroll.
        const followOrigin = node.scrollPaintedTop === undefined
          ? Math.max(0, shrunk && !sticky ? cur : Math.min(cur, maxScroll))
          : scrollTopBeforeFollow
        const pending = node.pendingScrollDelta
        const cMin = node.scrollClampMin
        const cMax = node.scrollClampMax
        // Single-sided clamps are valid: sticky virtualization sets only the
        // min (scroll-up protection during the sticky->manual transition)
        // and leaves the max open for bottom-follow.
        if (pending !== undefined && pending !== 0) {
          // Drain continues even past the clamp — the render-clamp below
          // holds the VISUAL at the mounted edge regardless. Hard-stopping
          // here caused stop-start jutter: drain hits edge → pause → React
          // commits → clamp widens → drain resumes → edge again. Letting
          // scrollTop advance smoothly while the clamp lags gives continuous
          // visual scroll at React's commit rate (the clamp catches up each
          // commit). But THROTTLE the drain when already past the clamp so
          // scrollTop doesn't race 5000 rows ahead of the mounted range
          // (slide-cap would then take 200 commits to catch up = long
          // perceived stall at the edge). Past-clamp drain caps at ~4 rows/
          // frame, roughly matching React's slide rate so the gap stays
          // bounded and catch-up is quick once input stops.
          const pastClamp =
            (pending < 0 && cMin !== undefined && cur < cMin) ||
            (pending > 0 && cMax !== undefined && cur > cMax)
          const eff = pastClamp ? Math.min(4, innerHeight >> 3) : innerHeight
          cur += isXtermJsHost()
            ? drainAdaptive(node, pending, eff)
            : drainProportional(node, pending, eff)
        } else if (pending === 0) {
          // Opposite scrollBy calls cancelled to zero — clear so we don't
          // schedule an infinite loop of no-op drain frames.
          node.pendingScrollDelta = undefined
        }
        // Keep the pre-frame position on a shrink frame (measurement
        // artifact) instead of clamping to the shrunken maxScroll — the
        // clamp would persist the yank even after content grows back.
        // Exception: a STICKY view must stay pinned to the bottom. A width
        // change clears MessageList's row-height cache, collapsing the
        // estimated scrollHeight; freezing the pre-shrink scrollTop then
        // parks it PAST the whole shrunken content — every child culls and
        // the frame paints only the bottom chrome. With the resize erase
        // (needsEraseBeforePaint) that lands as a pure blank screen with
        // just the input box, and an idle app produces no follow-up frame
        // to heal it (user-reported full-screen loss on pane-width jitter —
        // issue #421; repro-resize-blank). Clamping a sticky view to the shrunken
        // maxScroll is exactly its contract — show the bottom.
        let scrollTop =
          Math.max(0, shrunk && !sticky ? cur : Math.min(cur, maxScroll))
        // Virtual-scroll clamp: if scrollTop raced past the currently-mounted
        // range (burst PageUp before React re-renders), render at the EDGE of
        // the mounted children instead of blank spacer. Do NOT write back to
        // node.scrollTop — the clamped value is for this paint only; the real
        // scrollTop stays so React's next commit sees the target and mounts
        // the right range. Not scheduling scrollDrainNode here keeps the
        // clamp passive — React's commit → resetAfterCommit → onRender will
        // paint again with fresh bounds.
        // Cap both bounds at maxScroll: the clamp bounds come from
        // MessageList's height ESTIMATES while maxScroll comes from the
        // frame's actual Yoga height. A width change resets the estimates
        // (row-height cache clear), and a stale bound can point PAST the
        // shrunken content bottom — the painted viewport then sits entirely
        // below the content and every child culls to blank (the sticky
        // full-screen loss — issue #421; repro-resize-blank). Nothing renderable exists
        // below maxScroll regardless of what the estimates claim.
        const clamped = Math.max(
          Math.min(cMin ?? -Infinity, maxScroll),
          Math.min(scrollTop, Math.min(cMax ?? Infinity, maxScroll)),
        )
        node.scrollTop = scrollTop
        // Clamp hitting top/bottom consumes any remainder. Set drainPending
        // only after clamp so a wasted no-op frame isn't scheduled.
        if (scrollTop !== cur) node.pendingScrollDelta = undefined
        if (node.pendingScrollDelta !== undefined) scrollDrainNode = node
        // Selection follow: translate by what this frame actually painted,
        // not by the requested scrollTop. The virtual-scroll clamp may hold
        // the paint at the mounted-window edge for several frames while the
        // drain runs; the deferred remainder is emitted on the frame the
        // paint catches up, exactly once (scrollFollowPending).
        const nominalDelta = scrollTop - followOrigin
        const previousPaintedTop = node.scrollPaintedTop ?? followOrigin
        if (nominalDelta !== 0) node.scrollFollowPending = true
        // A jump can itself remain behind the mount clamp. Only progress
        // between its baseline and the wheel target belongs to the new
        // follow; catching up the jump must not become deferred wheel debt.
        const followedTop =
          clamped < Math.min(previousPaintedTop, scrollTop) ||
          clamped > Math.max(previousPaintedTop, scrollTop)
            ? previousPaintedTop
            : clamped
        const paintedDelta = followedTop - previousPaintedTop
        node.scrollPaintedTop = followedTop
        if (node.scrollFollowPending && paintedDelta !== 0) {
          const followVpTop = node.scrollViewportTop ?? 0
          followScrolls.push({
            delta: paintedDelta,
            viewportTop: followVpTop,
            viewportLeft: Math.floor(x),
            viewportRight: Math.floor(x + width) - 1,
            viewportBottom: followVpTop + innerHeight - 1,
            screenRowOffset,
          })
        }
        // Painted position caught up with the requested one and the drain is
        // empty: no deferred selection delta remains. Explicit jumps reset the
        // baseline, so only a later wheel can establish new follow debt.
        if (
          node.scrollFollowPending &&
          clamped === scrollTop &&
          (node.pendingScrollDelta ?? 0) === 0
        ) {
          node.scrollFollowPending = false
        }
        // Geometry forensics (#421/#433): everything that decides where this
        // viewport painted — captured AFTER all clamps so the trace shows the
        // final renderScrollTop, not the requested one.
        if (GEOMETRY_TRACE_ENABLED) {
          noteScrollGeometry({
            sticky,
            shrunk,
            grew,
            atBottom,
            scrollTopBeforeFollow,
            cur,
            scrollTop,
            renderScrollTop: clamped,
            scrollHeight,
            prevScrollHeight,
            innerHeight,
            maxScroll,
            prevMaxScroll,
            clampMin: cMin ?? null,
            clampMax: cMax ?? null,
          })
        }
        // A manual scroll that lands exactly on the bottom re-pins sticky
        // IMMEDIATELY on this frame — the follow-block restore above only
        // fires when a later frame happens, but an idle stream (turn done,
        // no ticks) produces none, leaving sticky broken and the
        // new-messages pill stuck at its peak count. Only restores a flag
        // that was explicitly broken by scrollTo/scrollBy (=== false);
        // shrink-artifact frames and still-draining scrolls are excluded.
        // `followBottom={false}` opts out here too: an explicit scroll that
        // lands on the bottom (including a fitting list where maxScroll is 0)
        // must not re-arm the positional follow that :1637 just disabled.
        if (
          followBottom &&
          !shrunk &&
          node.stickyScroll === false &&
          node.pendingScrollDelta === undefined &&
          scrollTop >= maxScroll
        ) {
          node.stickyScroll = true
          node.onStickyRestore?.()
        } else if (pending !== undefined && node.pendingScrollDelta === undefined) {
          // Draining and boundary clamps mutate the handle after its input
          // notification. Publish the settled position once, so virtual
          // windows can tighten without relying on an unrelated React tick.
          // A bottom re-pin already notified the same subscribers above.
          node.onScrollDrainEnd?.()
        }
        scrollTop = clamped

        if (content && contentYoga) {
          // Compute content wrapper's absolute render position with scroll
          // offset applied, then render its children with culling.
          const contentX = x + contentYoga.getComputedLeft()
          const contentY = y + contentYoga.getComputedTop() - scrollTop
          // layoutShifted detection gap: when scrollTop moves by >= viewport
          // height (batched PageUps, fast wheel), every visible child gets
          // culled (cache dropped) and every newly-visible child has no
          // cache — so the children's positionChanged check can't fire.
          // The content wrapper's cached y (which encodes -scrollTop) is
          // the only node that survives to witness the scroll.
          const contentCached = nodeCache.get(content)
          let hint: ScrollHint | null = null
          if (contentCached && contentCached.y !== contentY) {
            // delta = newScrollTop - oldScrollTop (positive = scrolled down).
            // Capture a DECSTBM hint if the container itself didn't move
            // and the shift fits within the viewport — otherwise the full
            // rewrite is needed anyway, and layoutShifted stays the fallback.
            const delta = contentCached.y - contentY
            const regionTop = Math.floor(y + contentYoga.getComputedTop())
            const regionBottom = regionTop + innerHeight - 1
            // DECSTBM + SU/SD scroll WHOLE terminal rows — ANSI has no
            // column-scoped hardware scroll — while this fast path's edge
            // repaint covers only the box's own x-range. The model-side
            // shift below is therefore COLUMN-SCOPED to the box: the flanks
            // keep their correct cells in next.screen, log-update simulates
            // the hardware scroll on the previous frame full-width, and the
            // shift op's full-width damage makes the frame diff compare the
            // flank cells and write them back to the terminal. (Before that
            // scoping the model shift was full-width too, so prev and next
            // agreed on the displaced flanks, nothing repaired them, and the
            // damage stuck — the reported "scrolling the agents panel breaks
            // the divider seam and the chat column".) The flank repair costs
            // O(painted flank cells), so the hardware path is only worth it
            // while the flanks are near-empty (blank page margins, the 1-2
            // column gutter rail); a wide painted flank (a sibling column
            // while split) takes the full path below, which repaints the box
            // clipped to its own bounds.
            const flankColumns = prevScreen
              ? countPaintedFlankColumns(
                  prevScreen,
                  regionTop,
                  regionBottom,
                  Math.floor(x),
                  Math.floor(x) + Math.floor(width),
                )
              : Number.MAX_SAFE_INTEGER
            const inBoxScroll =
              cached?.y === y &&
              cached.height === height &&
              innerHeight > 0 &&
              Math.abs(delta) < innerHeight
            if (inBoxScroll && flankColumns <= DECSTBM_MAX_FLANK_COLUMNS) {
              hint = { top: regionTop, bottom: regionBottom, delta }
              scrollHint = hint
            } else if (!inBoxScroll) {
              layoutShifted = true
            }
          }
          // Fast path: scroll (hint captured) with usable prevScreen.
          // Blit prevScreen's scroll region into next.screen, shift in-place
          // by delta (mirrors DECSTBM), then render ONLY the edge rows. The
          // nested clip keeps child writes out of stable rows — a tall child
          // that spans edge+stable still renders but stable cells are
          // clipped, preserving the blit. Avoids re-rendering every visible
          // child (expensive for long syntax-highlighted transcripts).
          //
          // When content.dirty (e.g. streaming text at the bottom of the
          // scroll), we still use the fast path — the dirty child is almost
          // always in the edge rows (the bottom, where new content appears).
          // After edge rendering, any dirty children in stable rows are
          // re-rendered in a second pass to avoid showing stale blitted
          // content.
          //
          // Guard: the fast path only handles pure scroll or bottom-append.
          // Child removal/insertion changes the content height in a way that
          // doesn't match the scroll delta — fall back to the full path so
          // removed children don't leave stale cells and shifted siblings
          // render at their new positions.
          const scrollHeight = contentYoga.getComputedHeight()
          const prevHeight = contentCached?.height ?? scrollHeight
          const heightDelta = scrollHeight - prevHeight
          // NOTE: scroll-up + streaming growth (delta < 0, heightDelta > 0)
          // deliberately stays OUT of the fast path. Virtualization moves the
          // topPad spacer on the same frame (every mounted row's yogaTop
          // shifts), so the appended-content screen mapping is not derivable
          // from prevHeight - a widened edge region misses rows and leaves
          // blitted stale copies next to the new ones (content duplication).
          // Upstream observed the same class of bug ("content bleeding
          // through during scroll-up + streaming") and chose the full path.
          const safeForFastPath =
            !hint ||
            heightDelta === 0 ||
            (hint.delta > 0 && heightDelta === hint.delta)
          const graphicsInScrollRegion =
            hint !== null &&
            output.hasPreviousImageInRegion(
              Math.floor(x),
              hint.top,
              Math.floor(width),
              hint.bottom - hint.top + 1,
            )
          // scrollHint is set above when hint is captured. If safeForFastPath
          // is false the full path renders a next.screen that doesn't match
          // the DECSTBM shift — emitting DECSTBM leaves stale rows (seen as
          // content bleeding through during scroll-up + streaming). Clear it.
          if (!safeForFastPath || graphicsInScrollRegion) scrollHint = null
          if (
            hint &&
            prevScreen &&
            safeForFastPath &&
            !graphicsInScrollRegion
          ) {
            const { top, bottom, delta } = hint
            const w = Math.floor(width)
            output.blit(prevScreen, Math.floor(x), top, w, bottom - top + 1)
            // Full rows carry soft-wrap metadata with their cells. A narrow
            // column leaves the flanks' row metadata live; the diff repairs
            // those flanks after the terminal scrolls whole rows.
            if (Math.floor(x) === 0 && w === output.width) {
              output.shift(top, bottom, delta)
            } else {
              output.shift(top, bottom, delta, Math.floor(x), w)
            }
            // Edge rows: new content entering the viewport.
            const edgeTop = delta > 0 ? bottom - delta + 1 : top
            const edgeBottom = delta > 0 ? bottom : top - delta - 1
            output.clear({
              x: Math.floor(x),
              y: edgeTop,
              width: w,
              height: edgeBottom - edgeTop + 1,
            })
            output.clip({
              x1: undefined,
              x2: undefined,
              y1: edgeTop,
              y2: edgeBottom + 1,
            })
            // Snapshot dirty children before the first pass — the first
            // pass clears dirty flags, and edge-spanning children would be
            // missed by the second pass without this snapshot.
            const dirtyChildren = content.dirty
              ? new Set(content.childNodes.filter(c => (c as DOMElement).dirty))
              : null
            renderScrolledChildren(
              content,
              output,
              contentX,
              contentY,
              hasRemovedChild,
              undefined,
              // Cull to edge in child-local coords (inverse of contentY offset).
              edgeTop - contentY,
              edgeBottom + 1 - contentY,
              boxBackgroundColor,
              true,
            )
            output.unclip()

            // Second pass: re-render children in stable rows whose screen
            // position doesn't match where the shift put their old pixels.
            // Covers TWO cases:
            //   1. Dirty children — their content changed, blitted pixels are
            //      stale regardless of position.
            //   2. Clean children BELOW a middle-growth point — when a dirty
            //      sibling above them grows, their yogaTop increases but
            //      scrollTop increases by the same amount (sticky), so their
            //      screenY is CONSTANT. The shift moved their old pixels to
            //      screenY-delta (wrong); they should stay at screenY. Without
            //      this, the spinner/tmux-monitor ghost at shifted positions
            //      during streaming (e.g. triple spinner, pill duplication).
            //   For bottom-append (the common case), all clean children are
            //   ABOVE the growth point; their screenY decreased by delta and
            //   the shift put them at the right place — skipped here, fast
            //   path preserved.
            if (dirtyChildren) {
              const edgeTopLocal = edgeTop - contentY
              const edgeBottomLocal = edgeBottom + 1 - contentY
              const spaces = ' '.repeat(w)
              // Track cumulative height change of children iterated so far.
              // A clean child's yogaTop is unchanged iff this is zero (no
              // sibling above it grew/shrank/mounted). When zero, the skip
              // check cached.y−delta === screenY reduces to delta === delta
              // (tautology) → skip without yoga reads. Restores O(dirty)
              // that #24536 traded away: for bottom-append the dirty child
              // is last (all clean children skip); for virtual-scroll range
              // shift the topSpacer shrink + new-item heights self-balance
              // to zero before reaching the clean block. Middle-growth
              // leaves shift non-zero → clean children after the growth
              // point fall through to yoga + the fine-grained check below,
              // preserving the ghost-box fix.
              let cumHeightShift = 0
              for (const childNode of content.childNodes) {
                const childElem = childNode as DOMElement
                const isDirty = dirtyChildren.has(childNode)
                if (!isDirty && cumHeightShift === 0) {
                  if (nodeCache.has(childElem)) continue
                  // Uncached = culled last frame, now re-entering. blit
                  // never painted it → fall through to yoga + render.
                  // Height unchanged (clean), so cumHeightShift stays 0.
                }
                const cy = childElem.yogaNode
                if (!cy) continue
                const childTop = cy.getComputedTop()
                const childH = cy.getComputedHeight()
                const childBottom = childTop + childH
                if (isDirty) {
                  const prev = nodeCache.get(childElem)
                  cumHeightShift += childH - (prev ? prev.height : 0)
                }
                // Skip culled children (outside viewport)
                if (
                  childBottom <= scrollTop ||
                  childTop >= scrollTop + innerHeight
                )
                  continue
                // Skip children entirely within edge rows (already rendered)
                if (childTop >= edgeTopLocal && childBottom <= edgeBottomLocal)
                  continue
                const screenY = Math.floor(contentY + childTop)
                // Clean children reaching here have cumHeightShift ≠ 0 OR
                // no cache. Re-check precisely: cached.y − delta is where
                // the shift left old pixels; if it equals new screenY the
                // blit is correct (shift re-balanced at this child, or
                // yogaTop happens to net out). No cache → blit never
                // painted it → render.
                if (!isDirty) {
                  const childCached = nodeCache.get(childElem)
                  if (
                    childCached &&
                    Math.floor(childCached.y) - delta === screenY
                  ) {
                    continue
                  }
                }
                // Wipe this child's region with spaces to overwrite stale
                // blitted content — output.clear() only expands damage and
                // cannot zero cells that the blit already wrote.
                const screenBottom = Math.min(
                  Math.floor(contentY + childBottom),
                  Math.floor((y1 ?? y) + padTop + innerHeight),
                )
                const fillTop = Math.max(screenY, top)
                if (fillTop < screenBottom) {
                  const fill = Array(screenBottom - fillTop)
                    .fill(spaces)
                    .join('\n')
                  output.write(Math.floor(x), fillTop, fill)
                  output.clip({
                    x1: undefined,
                    x2: undefined,
                    y1: screenY,
                    y2: screenBottom,
                  })
                  renderNodeToOutput(childElem, output, {
                    offsetX: contentX,
                    offsetY: contentY,
                    prevScreen: undefined,
                    inheritedBackgroundColor: boxBackgroundColor,
                  })
                  output.unclip()
                }
              }
            }

            // Third pass: repair rows where shifted copies of absolute
            // overlays landed. The blit copied prevScreen cells INCLUDING
            // overlay pixels (overlays render AFTER this ScrollBox so they
            // painted into prevScreen's scroll region). After shift, those
            // pixels sit at (rect.y - delta) — neither edge render nor the
            // overlay's own re-render covers them. Wipe and re-render
            // ScrollBox content so the diff writes correct cells.
            const spaces = absoluteRectsPrev.length ? ' '.repeat(w) : ''
            for (const r of absoluteRectsPrev) {
              if (r.y >= bottom + 1 || r.y + r.height <= top) continue
              const shiftedTop = Math.max(top, Math.floor(r.y) - delta)
              const shiftedBottom = Math.min(
                bottom + 1,
                Math.floor(r.y + r.height) - delta,
              )
              // Skip if entirely within edge rows (already rendered).
              if (shiftedTop >= edgeTop && shiftedBottom <= edgeBottom + 1)
                continue
              if (shiftedTop >= shiftedBottom) continue
              const fill = Array(shiftedBottom - shiftedTop)
                .fill(spaces)
                .join('\n')
              output.write(Math.floor(x), shiftedTop, fill)
              output.clip({
                x1: undefined,
                x2: undefined,
                y1: shiftedTop,
                y2: shiftedBottom,
              })
              renderScrolledChildren(
                content,
                output,
                contentX,
                contentY,
                hasRemovedChild,
                undefined,
                shiftedTop - contentY,
                shiftedBottom - contentY,
                boxBackgroundColor,
                true,
              )
              output.unclip()
            }
          } else {
            // Full path. Two sub-cases:
            //
            // Scrolled without a usable hint (big jump, container moved):
            // child positions in prevScreen are stale. Clear the viewport
            // and disable blit so children don't restore shifted content.
            //
            // No scroll (spinner tick, content edit): child positions in
            // prevScreen are still valid. Skip the viewport clear and pass
            // prevScreen so unchanged children blit. Dirty children already
            // self-clear via their own cached-rect clear. Without this, a
            // spinner inside ScrollBox forces a full-content rewrite every
            // frame — on wide terminals over tmux (no BSU/ESU) the
            // bandwidth crosses the chunk boundary and the frame tears.
            const scrolled = contentCached && contentCached.y !== contentY
            if (scrolled && y1 !== undefined && y2 !== undefined) {
              output.clear({
                x: Math.floor(x),
                y: Math.floor(y1),
                width: Math.floor(width),
                height: Math.floor(y2 - y1),
              })
            }
            // positionChanged (ScrollBox height shrunk — pill mount) means a
            // child spanning the old bottom edge would blit its full cached
            // rect past the new clip. output.ts clips blits now, but also
            // disable prevScreen here so the partial-row child re-renders at
            // correct bounds instead of blitting a clipped (truncated) old
            // rect.
            renderScrolledChildren(
              content,
              output,
              contentX,
              contentY,
              hasRemovedChild,
              scrolled || positionChanged ? undefined : prevScreen,
              scrollTop,
              scrollTop + innerHeight,
              boxBackgroundColor,
            )
          }
          nodeCache.set(content, {
            x: contentX,
            y: contentY,
            width: contentYoga.getComputedWidth(),
            height: contentYoga.getComputedHeight(),
          })
          content.dirty = false
        }
      } else {
        // Fill interior with background color before rendering children.
        // This covers padding areas and empty space; child text inherits
        // the color via inheritedBackgroundColor so written cells also
        // get the background.
        // Disable prevScreen for children: the fill overwrites the entire
        // interior each render, so child blits from prevScreen would restore
        // stale cells (wrong bg if it changed) on top of the fresh fill.
        // Backdrop: shade whatever earlier nodes painted under this rect
        // before this node's own fill and children go on top.
        if (node.style.backdrop !== undefined) {
          output.shade(
            { x: Math.floor(x), y: Math.floor(y), width: Math.floor(width), height: Math.floor(height) },
          )
        }
        const ownBackgroundColor =
          node.style.backgroundColor ?? occlusionBackground
        // A Sixel image node owns cells the raster normally paints over. When
        // no placement is admitted — the modal suppressed graphics, the decode
        // is still pending, or it failed — those cells must still read as the
        // enclosing surface: the admitted branch above painted them with the
        // same inherited color, so leaving them unwritten would diff them back
        // to terminal-default blanks and punch black holes in the card.
        const imageSurfaceColor =
          output.opaqueImageBacking && node.nodeName === 'ink-image'
            ? ownBackgroundColor ?? inheritedBackgroundColor
            : undefined
        const fillColor = ownBackgroundColor ?? imageSurfaceColor
        if (fillColor || node.style.opaque) {
          const borderLeft = yogaNode.getComputedBorder(LayoutEdge.Left)
          const borderRight = yogaNode.getComputedBorder(LayoutEdge.Right)
          const borderTop = yogaNode.getComputedBorder(LayoutEdge.Top)
          const borderBottom = yogaNode.getComputedBorder(LayoutEdge.Bottom)
          const innerWidth = Math.floor(width) - borderLeft - borderRight
          const innerHeight = Math.floor(height) - borderTop - borderBottom
          if (innerWidth > 0 && innerHeight > 0) {
            const spaces = ' '.repeat(innerWidth)
            const fillLine = fillColor
              ? applyTextStyles(spaces, { backgroundColor: fillColor })
              : spaces
            const fill = Array(innerHeight).fill(fillLine).join('\n')
            output.write(x + borderLeft, y + borderTop, fill)
          }
        }

        renderChildren(
          node,
          output,
          x,
          y,
          hasRemovedChild,
          // backgroundColor and opaque both disable child blit: the fill
          // overwrites the entire interior each render, so any child whose
          // layout position shifted would blit stale cells from prevScreen
          // on top of the fresh fill. bgChanged (effective background moved,
          // e.g. a hover highlight removed) must disable child blit for the
          // same reason: the old fill lives in prevScreen and the children's
          // blits would resurrect it — the frame then equals prevScreen and
          // the diff never clears the stale highlight.
          node.nodeName === 'ink-image' ||
            ownBackgroundColor ||
            node.style.opaque ||
            bgChanged
            ? undefined
            : prevScreen,
          boxBackgroundColor,
        )
      }

      if (needsClip) {
        output.unclip()
      }

      // Render border AFTER children to ensure it's not overwritten by child
      // clearing operations. When a child shrinks, it clears its old area,
      // which may overlap with where the parent's border now is.
      // A border's cells belong to the surface it frames: pass the node's
      // effective background so they never fall back to the terminal default
      // (a black frame around a colored surface, and a black hole where a
      // Sixel raster is otherwise exposed by a border row or column).
      renderBorder(
        x,
        y,
        node,
        output,
        node.style.backgroundColor ?? occlusionBackground ?? inheritedBackgroundColor,
      )
      // Child writes clear row markers, so record the continuation after paint.
      if (node.style.softWrapContinuation !== undefined) {
        const continuation = node.style.softWrapContinuation
        const contentEnd = Math.floor(x) + Math.abs(continuation)
        output.softWrapRow(Math.floor(y), continuation < 0 ? -contentEnd : contentEnd, Math.floor(x))
      }
    } else if (node.nodeName === 'ink-root') {
      renderChildren(
        node,
        output,
        x,
        y,
        hasRemovedChild,
        prevScreen,
        inheritedBackgroundColor,
      )
    }

    // Cache layout bounds for dirty tracking
    const rect: CachedLayout = {
      x,
      y,
      width,
      height,
      top: yogaTop,
      bg: effectiveBg,
      opaque: paintsOwnRect(node),
    }
    nodeCache.set(node, rect)
    if (node.style.position === 'absolute') {
      absoluteRectsCur.push(rect)
      absoluteHitList.push({ node, rect })
    }
    node.dirty = false
  }
}

// Overflow contamination: content overflows right/down, so clean siblings
// AFTER a dirty/removed sibling can contain stale overflow in prevScreen.
// Disable blit for siblings after a dirty child — but still pass prevScreen
// TO the dirty child itself so its clean descendants can blit. The dirty
// child's own blit check already fails (node.dirty=true, set by markDirty
// in dom.ts), so
// passing prevScreen only benefits its subtree.
// For removed children we don't know their original position, so
// conservatively disable blit for all.
//
// Clipped children (overflow hidden/scroll on both axes) cannot overflow
// onto later siblings — their content is confined to their layout bounds.
// Skip the contamination guard for them so later siblings can still blit.
// Without this, a spinner inside a ScrollBox dirties the wrapper on every
// tick and the bottom prompt section never blits → 100% writes every frame.
//
// Exception: absolute-positioned clipped children may have layout bounds
// that overlap arbitrary siblings, so the clipping does not help.
//
// Overlap contamination (seenDirtyClipped): a later ABSOLUTE sibling whose
// rect sits inside a dirty clipped child's bounds would blit stale cells
// from prevScreen — the clipped child just rewrote those cells this frame.
// The clipsBothAxes skip only protects against OVERFLOW (clipped child
// painting outside its bounds), not overlap (absolute sibling painting
// inside them). For non-opaque absolute siblings, skipSelfBlit forces
// descent (the full-width rect has transparent gaps → stale blit) while
// still passing prevScreen so opaque descendants can blit their narrower
// rects (NewMessagesPill's inner Text with backgroundColor). Opaque
// absolute siblings fill their entire rect — direct blit is safe.
function renderChildren(
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  inheritedBackgroundColor: Color | undefined,
): void {
  let seenDirtyChild = false
  let seenDirtyClipped = false
  for (const childNode of node.childNodes) {
    const childElem = childNode as DOMElement
    // Capture dirty before rendering — renderNodeToOutput clears the flag
    const wasDirty = childElem.dirty
    const isAbsolute = childElem.style.position === 'absolute'
    renderNodeToOutput(childElem, output, {
      offsetX,
      offsetY,
      prevScreen: hasRemovedChild || seenDirtyChild ? undefined : prevScreen,
      // Short-circuits on seenDirtyClipped (false in the common case) so
      // the opaque/bg reads don't happen per-child per-frame.
      skipSelfBlit:
        seenDirtyClipped &&
        isAbsolute &&
        !childElem.style.opaque &&
        childElem.style.backgroundColor === undefined,
      inheritedBackgroundColor,
    })
    if (wasDirty && !seenDirtyChild) {
      if (!clipsBothAxes(childElem) || isAbsolute) {
        seenDirtyChild = true
      } else {
        seenDirtyClipped = true
      }
    }
  }
}

function clipsBothAxes(node: DOMElement): boolean {
  const ox = node.style.overflowX ?? node.style.overflow
  const oy = node.style.overflowY ?? node.style.overflow
  return (
    (ox === 'hidden' || ox === 'scroll') && (oy === 'hidden' || oy === 'scroll')
  )
}

// When Yoga squeezes a box to h=0, the ghost only happens if a sibling
// lands at the same computed top — then both write to that row and the
// shorter content leaves the longer's tail visible. Yoga's pixel-grid
// rounding can give h=0 while still advancing the next sibling's top
// (HelpV2's third shortcuts column), so h=0 alone isn't sufficient.
function siblingSharesY(node: DOMElement, yogaNode: LayoutNode): boolean {
  const parent = node.parentNode
  if (!parent) return false
  const myTop = yogaNode.getComputedTop()
  const siblings = parent.childNodes
  const idx = siblings.indexOf(node)
  for (let i = idx + 1; i < siblings.length; i++) {
    const sib = (siblings[i] as DOMElement).yogaNode
    if (!sib) continue
    return sib.getComputedTop() === myTop
  }
  // No next sibling with a yoga node — check previous. A run of h=0 boxes
  // at the tail would all share y with each other.
  for (let i = idx - 1; i >= 0; i--) {
    const sib = (siblings[i] as DOMElement).yogaNode
    if (!sib) continue
    return sib.getComputedTop() === myTop
  }
  return false
}

// When a node blits, its absolute-positioned descendants that paint outside
// the node's layout bounds are NOT covered by the blit (which only copies
// the node's own rect). If a dirty sibling re-rendered and overwrote those
// cells, we must re-blit them from prevScreen so the overlays survive.
// Example: CommandSuggestions' slash menu uses position='absolute' bottom='100%'
// to float above the prompt; a spinner tick in the ScrollBox above re-renders
// and overwrites those cells. Without this, the menu vanishes on the next frame.
function paneIdsForSurface(node: DOMElement): ReadonlySet<string> {
  const ids = new Set<string>()
  // An overlay remains in its ancestor column; only unrelated panes below it are hidden.
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.style.selectionPane !== undefined) ids.add(parent.style.selectionPane)
  }
  const visit = (element: DOMElement): void => {
    if (element.style.selectionPane !== undefined) ids.add(element.style.selectionPane)
    for (const child of element.childNodes) if (child.nodeName !== '#text') visit(child)
  }
  visit(node)
  return ids
}

function blitEscapingAbsoluteDescendants(
  node: DOMElement,
  output: Output,
  prevScreen: Screen,
  px: number,
  py: number,
  pw: number,
  ph: number,
): void {
  const pr = px + pw
  const pb = py + ph
  for (const child of node.childNodes) {
    if (child.nodeName === '#text') continue
    const elem = child as DOMElement
    if (elem.style.position === 'absolute') {
      const cached = nodeCache.get(elem)
      if (cached) {
        absoluteRectsCur.push(cached)
        absoluteHitList.push({ node: elem, rect: cached })
        const cx = Math.floor(cached.x)
        const cy = Math.floor(cached.y)
        const cw = Math.floor(cached.width)
        const ch = Math.floor(cached.height)
        // Only blit rects that extend outside the parent's layout bounds —
        // cells within the parent rect are already covered by the parent blit.
        if (paintsOwnRect(elem)) {
          output.selectionOcclusion({ x: cx, y: cy, width: cw, height: ch }, paneIdsForSurface(elem), prevScreen)
        }
        if (cx < px || cy < py || cx + cw > pr || cy + ch > pb) {
          output.blit(prevScreen, cx, cy, cw, ch)
        }
      }
    }
    // Recurse — absolute descendants can be nested arbitrarily deep
    blitEscapingAbsoluteDescendants(elem, output, prevScreen, px, py, pw, ph)
  }
}

// Render children of a scroll container with viewport culling.
// scrollTopY..scrollBottomY are the visible window in CHILD-LOCAL Yoga coords
// (i.e. what getComputedTop() returns). Children entirely outside this window
// are skipped; their nodeCache entry is deleted so if they re-enter the
// viewport later they don't emit a stale clear for a position now occupied
// by a sibling.
function renderScrolledChildren(
  node: DOMElement,
  output: Output,
  offsetX: number,
  offsetY: number,
  hasRemovedChild: boolean,
  prevScreen: Screen | undefined,
  scrollTopY: number,
  scrollBottomY: number,
  inheritedBackgroundColor: Color | undefined,
  // When true (DECSTBM fast path), culled children keep their cache —
  // the blit+shift put stable rows in next.screen so stale cache is
  // never read. Avoids walking O(total_children * subtree_depth) per frame.
  preserveCulledCache = false,
): void {
  let seenDirtyChild = false
  // Track cumulative height shift of dirty children iterated so far. When
  // zero, a clean child's yogaTop is unchanged (no sibling above it grew),
  // so cached.top is fresh and the cull check skips yoga. Bottom-append
  // has the dirty child last → all prior clean children hit cache →
  // O(dirty) not O(mounted). Middle-growth leaves shift non-zero after
  // the dirty child → subsequent children yoga-read (needed for correct
  // culling since their yogaTop shifted).
  let cumHeightShift = 0
  for (const childNode of node.childNodes) {
    const childElem = childNode as DOMElement
    const cy = childElem.yogaNode
    if (cy) {
      const cached = nodeCache.get(childElem)
      let top: number
      let height: number
      if (
        cached?.top !== undefined &&
        !childElem.dirty &&
        cumHeightShift === 0
      ) {
        top = cached.top
        height = cached.height
      } else {
        top = cy.getComputedTop()
        height = cy.getComputedHeight()
        if (childElem.dirty) {
          cumHeightShift += height - (cached ? cached.height : 0)
        }
        // Refresh cached top so next frame's cumShift===0 path stays
        // correct. For culled children with preserveCulledCache=true this
        // is the ONLY refresh point — without it, a middle-growth frame
        // leaves stale tops that misfire next frame.
        if (cached) cached.top = top
      }
      const bottom = top + height
      if (bottom <= scrollTopY || top >= scrollBottomY) {
        // Culled — outside visible window. Drop stale cache entries from
        // the subtree so when this child re-enters it doesn't fire clears
        // at positions now occupied by siblings. The viewport-clear on
        // scroll-change handles the visible-area repaint.
        if (!preserveCulledCache) dropSubtreeCache(childElem)
        continue
      }
    }
    const wasDirty = childElem.dirty
    renderNodeToOutput(childElem, output, {
      offsetX,
      offsetY,
      prevScreen: hasRemovedChild || seenDirtyChild ? undefined : prevScreen,
      inheritedBackgroundColor,
    })
    if (wasDirty) {
      seenDirtyChild = true
    }
  }
}

function dropSubtreeCache(node: DOMElement): void {
  nodeCache.delete(node)
  for (const child of node.childNodes) {
    if (child.nodeName !== '#text') {
      dropSubtreeCache(child as DOMElement)
    }
  }
}

// Exported for testing
export { buildCharToSegmentMap, applyStylesToWrappedText }

export default renderNodeToOutput
