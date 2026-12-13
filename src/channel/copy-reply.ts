/**
 * `/copy [N]`: pick one assistant reply out of the projected transcript and
 * hand its source text to the clipboard.
 *
 * A "reply" is one TURN, not one projected `assistant` row: a turn that calls
 * tools produces several assistant rows (narration before the call, the final
 * answer after it), and users asking for "the answer" mean the last one. The
 * extractor therefore keeps, per turn, the last non-empty `assistant` row and
 * starts a new turn only at a `user` row. Reasoning, tool cards, notices,
 * local reports and turn summaries never become copy sources.
 *
 * `[N]` is the Nth-latest reply (1 = most recent), matching the established
 * `/copy` semantics of other coding agents. The text is the raw Markdown the
 * model produced — the transcript's decoration is render-only.
 *
 * Rows beyond the transcript window are folded to a short preview. The copy
 * path must not paste that preview as if it were the answer, so the caller
 * passes a `restore` callback that pulls the full text back from the durable
 * record; only a reply that still cannot be restored is refused.
 */
import type { ChatRow } from '../adapter/ports/channel-view.js'

/** One copyable assistant reply, in chronological order. */
export interface AssistantReply {
  /** Raw Markdown source of the turn's final non-empty assistant text. */
  readonly text: string
  /** The row currently holds a folded preview, not the full text. */
  readonly folded: boolean
  /** The row is still receiving stream deltas. */
  readonly streaming: boolean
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
 * A `user` row closes the turn before it; within a turn only the LAST
 * non-empty `assistant` row survives, so an assistant narration followed by
 * tool calls and a final answer yields the answer alone. Rows before the
 * first user row (a resumed window) count as one turn of their own.
 * @param rows - The channel's current transcript rows, in display order.
 * @returns One entry per turn that produced assistant text.
 */
export function assistantReplies(rows: readonly ChatRow[]): AssistantReply[] {
  const replies: AssistantReply[] = []
  let current: ChatRow | undefined
  const flush = (): void => {
    if (current !== undefined) {
      replies.push({
        text: current.text,
        folded: current.folded === true,
        streaming: current.streaming === true,
      })
    }
    current = undefined
  }
  for (const row of rows) {
    if (row.kind === 'user') {
      flush()
      continue
    }
    if (row.kind !== 'assistant') continue
    // A tool-only step has no text; it must not erase the turn's last answer.
    if (row.text.trim() === '') continue
    current = row
  }
  flush()
  return replies
}

/**
 * Resolve one `/copy [N]` request, restoring folded rows on demand.
 *
 * `restore` performs the durable-record restore (the channel's "load earlier"
 * path) and must leave the full text on the same row objects. It is only
 * called when the target reply is folded, so an ordinary copy never touches
 * the transcript. If the restored projection still reports the row folded,
 * the reply is refused rather than pasting its preview.
 * @param rows - The channel's current transcript rows.
 * @param index - 1-based nth-latest reply.
 * @param restore - Pull folded rows' full text back from the durable record.
 * @returns The text to copy, or why the request cannot be served.
 */
export function resolveCopyReply(
  rows: readonly ChatRow[],
  index: number,
  restore: () => void,
): CopyReplyResult {
  const replies = assistantReplies(rows)
  if (replies.length === 0) return { kind: 'empty' }
  if (index > replies.length) return { kind: 'out-of-range', count: replies.length }
  const target = replies[replies.length - index]!
  // A folded row is settled by definition, but a streaming row can still be
  // addressed by `/copy 2`; only the selected reply decides the refusal.
  if (target.streaming) return { kind: 'streaming' }
  if (!target.folded) return { kind: 'ready', text: target.text }

  restore()
  const restored = assistantReplies(rows)
  if (restored.length === 0) return { kind: 'empty' }
  if (index > restored.length) return { kind: 'out-of-range', count: restored.length }
  const next = restored[restored.length - index]!
  if (next.folded) return { kind: 'folded' }
  if (next.streaming) return { kind: 'streaming' }
  return { kind: 'ready', text: next.text }
}
