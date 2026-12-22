/**
 * `/copy [N]`: pick one assistant reply out of the projected transcript and
 * hand its source text to the clipboard.
 *
 * A "reply" is one TURN, not one projected `assistant` row: a turn that calls
 * tools produces several assistant rows (narration before the call, the final
 * answer after it), and users asking for "the answer" mean the last one. The
 * extractor therefore keeps, per turn, the last non-empty `assistant` row and
 * starts a new turn at a `user` or `turn-summary` boundary. Reasoning, tool
 * cards, notices, local reports and turn summaries never become copy sources.
 *
 * `[N]` is the Nth-latest reply (1 = most recent), matching the established
 * `/copy` semantics of other coding agents. The text is the raw Markdown the
 * model produced without the screen-invisible leading `⏵` self-narration line
 * (`stripNarration`, matching `MessageList`).
 *
 * While a turn is running (`working: true`), the tail turn is marked
 * `streaming` across every phase (thinking, tool calls, whitespace-only
 * deltas, or pre-tool narration) so `/copy` refuses it consistently while
 * `/copy 2+` still addresses settled earlier turns.
 *
 * Rows beyond the transcript window are folded to a short preview. The copy
 * path must not paste that preview as if it were the answer, so the caller
 * passes a `restore` callback that pulls the full text back from the durable
 * record and returns a fresh `rows` snapshot (`ChannelUi.rows` hands back
 * detached frozen copies, so re-scanning the pre-restore array would never see
 * the restored text). Only a reply that still cannot be restored is refused.
 */
import type { ChatRow } from '../adapter/ports/channel-view.js'
import { stripNarration } from '../utils/narration.js'

/** One copyable assistant reply, in chronological order. */
export interface AssistantReply {
  /** Raw Markdown source of the turn's final non-empty assistant text. */
  readonly text: string
  /** The row currently holds a folded preview, not the full text. */
  readonly folded: boolean
  /** The turn or row is still actively generating. */
  readonly streaming: boolean
}

/** Options describing live turn state when extracting replies. */
export interface AssistantReplyOptions {
  /** True while the bound channel has a turn in flight (`channel.working`). */
  readonly working?: boolean
}

/** Outcome of resolving one `/copy [N]` request. */
export type CopyReplyResult =
  | { readonly kind: 'ready'; readonly text: string }
  | { readonly kind: 'empty' }
  | { readonly kind: 'out-of-range'; readonly count: number }
  | { readonly kind: 'streaming' }
  | { readonly kind: 'folded' }

/**
 * Parse the optional `/copy` argument. An absent argument means the most
 * recent reply; anything that is not a positive decimal integer is a usage
 * error (returned as `undefined`, never coerced).
 * @param raw - Everything after the command name.
 * @returns The 1-based reply index, or undefined for invalid input.
 */
export function parseCopyCount(raw: string): number | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return 1
  if (!/^[0-9]+$/u.test(trimmed)) return undefined
  const count = Number(trimmed)
  return Number.isSafeInteger(count) && count >= 1 ? count : undefined
}

/**
 * Collect the copyable replies from the projected transcript, oldest first.
 *
 * A `user` or `turn-summary` row closes the turn before it; within a turn only
 * the LAST non-empty `assistant` row survives, so an assistant narration
 * followed by tool calls and a final answer yields the answer alone. Rows
 * before the first user row (a resumed window) count as one turn of their own.
 *
 * Invisible leading `⏵` self-narration lines are stripped on unfolded settled
 * rows (matching `MessageList`); folded rows keep their flattened preview
 * until `restore()` brings back the full multi-line text.
 * @param rows - The channel's current transcript rows, in display order.
 * @param options - Optional live turn state (`working`).
 * @returns One entry per turn that produced assistant text (plus the active
 *   tail turn when `working` is true).
 */
export function assistantReplies(
  rows: readonly ChatRow[],
  options: AssistantReplyOptions = {},
): AssistantReply[] {
  const replies: AssistantReply[] = []
  let current: { text: string; folded: boolean; streaming: boolean; narrationOnly: boolean } | undefined
  const flush = (): void => {
    if (current !== undefined) {
      replies.push({
        text: current.text,
        folded: current.folded,
        streaming: current.streaming,
      })
    }
    current = undefined
  }
  for (const row of rows) {
    if (row.kind === 'user' || row.kind === 'turn-summary') {
      flush()
      continue
    }
    if (row.kind !== 'assistant') continue
    if (row.streaming === true) {
      // An active streaming step supersedes any earlier settled narration in
      // this turn even when its initial delta is whitespace or a partial `⏵`
      // line — never fall back to an intermediate step while streaming.
      current = { text: row.text, folded: false, streaming: true, narrationOnly: false }
      continue
    }
    if (row.folded === true) {
      // Folded previews collapse newlines to spaces (`preview(..., 200)`), so
      // `stripNarration` would wipe a `⏵`-prefixed preview; wait for restore.
      if (row.text.trim() === '') continue
      current = { text: row.text, folded: true, streaming: false, narrationOnly: false }
      continue
    }
    const stripped = stripNarration(row.text)
    if (stripped.trim() !== '') {
      current = { text: stripped, folded: false, streaming: false, narrationOnly: false }
      continue
    }
    // Keep a settled narration-only text reply (visible on screen per
    // MessageList's `assistantDisplayText`) when the turn has no real body,
    // without letting it overwrite an earlier real answer in the same turn.
    if (
      (current === undefined || current.narrationOnly)
      && (row.images?.length ?? 0) === 0
      && row.text.trim() !== ''
    ) {
      current = { text: row.text, folded: false, streaming: false, narrationOnly: true }
    }
  }
  if (options.working === true) {
    // A running turn stays streaming between steps (tool calls, thinking, or
    // before its first text token), keeping `/copy 1` refused and `/copy 2+`
    // pinned to prior settled turns without mid-turn index jumps.
    current = current !== undefined
      ? { ...current, streaming: true }
      : { text: '', folded: false, streaming: true, narrationOnly: false }
  }
  flush()
  return replies
}

/**
 * Resolve one `/copy [N]` request, restoring folded rows on demand.
 *
 * `restore` performs the durable-record restore (the channel's "load earlier"
 * path) and returns the refreshed `rows` snapshot (`ChannelUi.rows` yields
 * detached frozen copies, so re-scanning the pre-restore `rows` would still
 * see `folded: true`). It is only called when the target reply is folded, so an
 * ordinary copy never touches the transcript. If the restored snapshot still
 * reports the row folded, the reply is refused rather than pasting its preview.
 * @param rows - The channel's current transcript rows.
 * @param index - 1-based nth-latest reply.
 * @param restore - Pull folded rows' full text back and return fresh rows.
 * @param options - Optional live turn state (`working`).
 * @returns The text to copy, or why the request cannot be served.
 */
export function resolveCopyReply(
  rows: readonly ChatRow[],
  index: number,
  restore: () => readonly ChatRow[],
  options: AssistantReplyOptions = {},
): CopyReplyResult {
  const replies = assistantReplies(rows, options)
  if (replies.length === 0) return { kind: 'empty' }
  if (index > replies.length) return { kind: 'out-of-range', count: replies.length }
  const target = replies[replies.length - index]!
  // A folded row is settled by definition, but a streaming row can still be
  // addressed by `/copy 2`; only the selected reply decides the refusal.
  if (target.streaming) return { kind: 'streaming' }
  if (!target.folded) return { kind: 'ready', text: target.text }

  const afterRestore = restore()
  const restored = assistantReplies(afterRestore, options)
  if (restored.length === 0) return { kind: 'empty' }
  if (index > restored.length) return { kind: 'out-of-range', count: restored.length }
  const next = restored[restored.length - index]!
  if (next.folded) return { kind: 'folded' }
  if (next.streaming) return { kind: 'streaming' }
  return { kind: 'ready', text: next.text }
}
