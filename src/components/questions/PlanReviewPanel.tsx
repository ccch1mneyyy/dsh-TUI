/**
 * The plan-review panel — exit-plan-mode decision card
 * for the DSH user-interaction seam. plan-mode's `exit_plan_mode` tool asks
 * through `ctx.userQuestions` with `intent: { kind: 'plan-review',
 * approve }`: the plan markdown arrives in `detail`, the approve/decline
 * choices in `options` (labels verbatim — the protocol answers with the
 * asker's own labels).
 *
 * Protocol-exact answer mapping (dsh-plan-mode):
 * - Approve: `{ selected: [intent.approve] }` — custom MUST be absent, or
 *   plan-mode treats it as keep-planning-with-feedback. An asker may name
 *   further approving options (`intent.approveAlso`, e.g. Claude's "approve,
 *   but keep asking for edits"): they follow the same clean-answer rule.
 * - Keep planning / feedback: `{ selected: [declineLabel], custom? }` where
 *   declineLabel is `intent.decline` when the asker names it, else the first
 *   option that does not approve (dsh-plan-mode names none).
 * - Esc / Ctrl+C: the store rejects with ASK_CANCELLED, which plan-mode
 *   reads as "the user dismissed the review to speak instead".
 *
 * Paste works on the feedback row like the composer: Ctrl+V/Alt+V (the
 * keymap `paste` binding) reads the system clipboard, and a bracketed
 * paste inserts its chunk — newlines/control chars flatten to spaces, and
 * pasted content NEVER picks an option or approves (a pasted digit or a
 * chunk of line breaks is text, not a quick-pick or an Enter). Editing
 * state (value + caret) lives in refs mutated synchronously per event —
 * one stdin chunk is one React batch, and the clipboard read resolves
 * asynchronously — with the caret counting code points so an emoji can
 * never be split by ←/→/⌫/Del (same contract as the plugin InputDialog).
 */

import React from 'react'
import { t } from '../../i18n.js'
import { Box, Text, useInput, ScrollBox, useTerminalSize, type ScrollBoxHandle } from '../../ui.js'
import { useDeclaredCursor, useNativeCursor } from '../../ink/hooks/use-declared-cursor.js'
import type { DOMElement } from '../../ink/dom.js'
import measureElement from '../../ink/measure-element.js'
import { graphemeGridWidth, stringWidth } from '../../ink/stringWidth.js'
import wrapText from '../../ink/wrap-text.js'
import { wrapPathWidth } from '../../sessions/format.js'
import { getGraphemeSegmenter } from '../../utils/intl.js'
import { Divider } from '../design-system/Divider.js'
import { Markdown } from '../Markdown.js'
import { POINTER } from '../../terminal-utils/figures.js'
import type { QuestionIntentView, QuestionSelection } from '../../channel/questions.js'
import { isPlainReturnInput } from '../../utils/modifiers.js'
import { actionMatches, comboDisplay, primaryComboString } from '../../utils/keymap.js'
import { flattenPasteInline } from '../../dsh-adapter/sanitize.js'
import { readClipboard, type ClipboardRead } from '../../utils/clipboard.js'

const PENCIL = '✎'

/** Grid painting and native cursor movement each follow their own cell model. */
function feedbackCells(text: string, native = false): number {
  let cells = 0
  for (const { segment } of getGraphemeSegmenter().segment(text)) {
    cells += native ? stringWidth(segment) : graphemeGridWidth(segment)
  }
  return cells
}

/** Paint one whole glyph at the caret cell without splitting a cluster or
 * consuming the following text when editing inside a multi-point glyph. */
function feedbackGlyphAt(text: string, column: number): { start: number; end: number } {
  let cells = 0
  for (const { segment, index } of getGraphemeSegmenter().segment(text)) {
    cells += feedbackCells(segment)
    if (cells > column) return { start: index, end: index + segment.length }
  }
  return { start: text.length, end: text.length }
}

function layoutFeedback(display: string, width: number, focused: boolean) {
  const rows: { text: string; start: number; continuationWidth?: number }[] = []
  let start = 0
  for (const paragraph of display.split('\n')) {
    const measure = (text: string) => ({ text, cells: feedbackCells(text) })
    let pieces = wrapText(paragraph, width, 'wrap').split('\n').map(measure)
    // Conjuncts can differ between wrap-ansi, cell painting and Text truncation.
    if (pieces.some(piece => piece.cells > width || stringWidth(piece.text) > width)) {
      pieces = wrapPathWidth(paragraph.normalize(), width).map(measure)
    }
    let continuationWidth: number | undefined
    for (const { text, cells } of pieces) {
      rows.push({ text, start, continuationWidth })
      start += text.length
      continuationWidth = cells
    }
    if (focused) {
      // Reserve the caret cell at a hard line ending (or end of input).
      if (continuationWidth === width || stringWidth(rows[rows.length - 1]!.text) === width) {
        rows.push({ text: ' ', start, continuationWidth })
      } else rows[rows.length - 1]!.text += ' '
    }
    start++ // the LF in the source, absent from the painted rows
  }
  return rows
}

/**
 * Paste cap for the feedback field, in code points — twin constant of
 * AskUserQuestionPanel's ANSWER_PASTE_MAX_POINTS (same input contract):
 * typing is naturally bounded, but a stray Ctrl+V of a file/log must not
 * inflate the feedback row or ship a megabyte `custom`. Generous on
 * purpose; the inline error names the bound.
 */
const ANSWER_PASTE_MAX_POINTS = 8000

export type PlanReviewPanelProps = {
  /** The plan-review question (intent.kind === 'plan-review'). */
  readonly question: {
    readonly question: string
    readonly header?: string
    readonly detail?: string
    readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>
    readonly intent?: Extract<QuestionIntentView, { readonly kind: 'plan-review' }>
  }
  readonly onAnswer: (selection: QuestionSelection) => void
  /** Esc / Ctrl+C — dismissed to speak instead (ASK_CANCELLED). */
  readonly onCancel: () => void
  /**
   * Test seam: clipboard reader for the Ctrl+V paste arm. Defaults to the
   * real cross-platform reader; headless verification injects a fake.
   */
  readonly readClipboardOverride?: () => Promise<ClipboardRead>
}

export function PlanReviewPanel({
  question,
  onAnswer,
  onCancel,
  readClipboardOverride,
}: PlanReviewPanelProps): React.ReactNode {
  const options = question.options ?? []
  const approveLabel = question.intent?.approve ?? options[0]?.label
  const approveAlso = question.intent?.approveAlso ?? []
  const approves = (label: string | undefined): boolean => label !== undefined && (label === approveLabel || approveAlso.includes(label))
  const declineLabel = question.intent?.decline ?? options.find(option => !approves(option.label))?.label
  /** Rows: the asker's options plus the feedback input row at the tail. */
  const rowCount = options.length + 1
  const [focusIndex, setFocusIndex] = React.useState(0)
  const [feedback, setFeedback] = React.useState('')
  const [cursor, setCursor] = React.useState(0)
  const [error, setError] = React.useState<string | null>(null)
  // Synchronous source of truth for the handlers (see the module header):
  // one stdin chunk is one React batch, and the clipboard read resolves
  // asynchronously — the state mirrors exist only to re-render.
  const textRef = React.useRef('')
  const cursorRef = React.useRef(0)
  /** Single choke point for every text/caret mutation: refs first, then the
   *  state mirrors so the render sees the committed value. */
  const applyFeedback = (nextText: string, nextCursor: number): void => {
    textRef.current = nextText
    cursorRef.current = nextCursor
    setFeedback(nextText)
    setCursor(nextCursor)
  }
  /** True while the component is mounted (async clipboard continuation
   *  guard: the panel can unmount when the user answers first). */
  const mountedRef = React.useRef(true)
  React.useEffect(() => () => { mountedRef.current = false }, [])
  /** True while a clipboard read is in flight (ignore repeat Ctrl+V). */
  const pasteBusyRef = React.useRef(false)
  const clipboardReader = readClipboardOverride ?? readClipboard
  const { rows: terminalRows, columns } = useTerminalSize()
  const field = React.useRef<DOMElement | null>(null)
  const [feedbackWidth, setFeedbackWidth] = React.useState(Math.max(1, columns - 7))
  React.useLayoutEffect(() => {
    if (!field.current) return
    const measured = measureElement(field.current).width
    if (measured > 0 && measured !== feedbackWidth) setFeedbackWidth(measured)
  })
  const inputFocused = focusIndex === options.length
  const offset = [...feedback].slice(0, cursor).join('').length
  // Editing counts code points, including positions inside a grapheme. Keep
  // that source prefix for the cursor; only the painted glyph is clustered.
  const beforeCaret = feedback.slice(0, offset)
  const display = inputFocused ? feedback : beforeCaret + '▏' + feedback.slice(offset)
  // Paint these same rows explicitly. In an editor a space at a soft wrap
  // needs its own cell: both sides of it are distinct insertion positions.
  const lines = React.useMemo(() => layoutFeedback(display, feedbackWidth, inputFocused), [display, feedbackWidth, inputFocused])
  const displayOffset = beforeCaret.normalize().length
  let caretLine = lines.findLastIndex(row => row.start <= displayOffset)
  const inLine = displayOffset - lines[caretLine]!.start
  const native = useNativeCursor()
  let caretColumn = feedbackCells(lines[caretLine]!.text.slice(0, inLine), native)
  // A partial ZWJ cluster can already occupy its full cell width while its
  // UTF-16 offset is still inside the previous row's text.
  if (caretColumn >= feedbackWidth && caretLine + 1 < lines.length) {
    caretLine++
    caretColumn = 0
  }
  const caretRef = useDeclaredCursor({
    line: 0, column: caretColumn, active: true, visible: native && inputFocused,
  })
  // Chat chrome (status line) + panel scaffolding (divider, question,
  // spacings, hint) consume twelve rows before the plan body — same
  // constant as AskUserQuestionPanel. Option/feedback/error rows are
  // charged on top so a long markdown detail cannot push them off-screen.
  // A definite `height` (not just maxHeight) is required: otherwise the
  // ScrollBox grows with the markdown and scrollBy is a no-op.
  const optionRows = React.useMemo(() => {
    // Option text starts one cell earlier than the feedback. Long labels
    // and descriptions take several rows when a split pane narrows.
    const width = feedbackWidth + 1
    const height = (text: string): number => wrapText(text, width, 'wrap').split('\n').length
    return options.reduce((sum, option, i) =>
      sum + height(`${i + 1}. ${option.label}`) + (option.description === undefined ? 0 : height(option.description)), 0)
  }, [options, feedbackWidth]) + 1 /* focused-row gap */ + 1 /* feedback row */
  const reservedRows = 12 + optionRows + (error === null ? 0 : 2)
  // Floor at zero, not four: on a short terminal the decision rows fill the
  // budget and no plan-body rows remain. Forcing four here would re-inflate
  // the panel past the viewport and push the controls off-screen again — the
  // exact regression this panel exists to prevent. When nothing remains, the
  // body viewport is omitted entirely (a zero-height ScrollBox is neither
  // readable nor a useful wheel target).
  const bodyReserve = question.detail === undefined ? 0 : 1
  const feedbackRows = Math.min(lines.length, Math.max(1, terminalRows - reservedRows + 1 - bodyReserve))
  const firstLine = Math.max(0, caretLine - feedbackRows + 1)
  const detailMax = Math.max(0, terminalRows - reservedRows - (feedbackRows - 1))
  const detailScrollRef = React.useRef<ScrollBoxHandle | null>(null)

  const moveFocus = (delta: 1 | -1): void => {
    setFocusIndex(index => (index + delta + rowCount) % rowCount)
    setError(null)
  }

  /** Typing anywhere appends to the feedback buffer and focuses the input
   *  row — plan review has no "attach" semantics: approve must be clean. */
  const appendFeedback = (text: string): void => {
    applyFeedback(textRef.current + text, cursorRef.current + [...text].length)
    setFocusIndex(options.length)
    setError(null)
  }

  const backspaceFeedback = (): void => {
    const points = [...textRef.current]
    const at = cursorRef.current
    if (at <= 0) return
    points.splice(at - 1, 1)
    applyFeedback(points.join(''), at - 1)
  }

  /**
   * Paste-path entry shared by both transports (bracketed-paste chunk and
   * the async clipboard read). Newlines/control chars flatten to spaces; a
   * chunk with nothing visible inserts nothing, and one past the cap is
   * refused (never truncated). Where the text lands mirrors plain typing:
   * at the caret while the feedback row is focused, otherwise appended at
   * the tail with the input row focused (typing on an option row behaves
   * exactly that way). NEVER a quick-pick or submit.
   * @returns 'ok' | 'empty' (nothing visible to insert) | 'too-long'
   */
  const insertPastedFeedback = (raw: string, atCaret: boolean): 'ok' | 'empty' | 'too-long' => {
    const text = flattenPasteInline(raw)
    if (text.trim() === '') return 'empty'
    if ([...text].length > ANSWER_PASTE_MAX_POINTS) return 'too-long'
    const points = [...textRef.current]
    const at = atCaret ? cursorRef.current : points.length
    points.splice(at, 0, ...text)
    applyFeedback(points.join(''), at + [...text].length)
    if (!atCaret) setFocusIndex(options.length)
    return 'ok'
  }

  /** Inline error for an over-cap paste (shared by both transports). */
  const pasteTooLongError = (): string =>
    t('question-paste-too-long', { n: ANSWER_PASTE_MAX_POINTS })

  /** Ctrl+V/Alt+V arm: read the system clipboard and insert its text. */
  const pasteFromClipboard = (): void => {
    if (pasteBusyRef.current) return
    pasteBusyRef.current = true
    // Capture which landing the keypress asked for (typing on an option
    // row appends + focuses); the read resolves later, after the user may
    // have moved focus or typed (the refs make either safe).
    const atCaret = inputFocused
    void clipboardReader()
      .then(content => {
        if (!mountedRef.current) return
        if (content === null || content.kind === 'unavailable') {
          setError(t(content === null ? 'input-clipboard-empty' : 'input-clipboard-unavailable'))
          return
        }
        if (content.kind !== 'text') {
          // File/image offers have no text form in a feedback field.
          setError(t('question-paste-not-text'))
          return
        }
        if (content.text === '') {
          setError(t('input-clipboard-empty'))
          return
        }
        const result = insertPastedFeedback(content.text, atCaret)
        setError(result === 'too-long' ? pasteTooLongError() : null)
      })
      .catch(() => {
        if (mountedRef.current) setError(t('input-clipboard-read-failed'))
      })
      .finally(() => {
        pasteBusyRef.current = false
      })
  }

  /** The decline answer: the other option's label when the asker named one,
   *  else an empty selection (plan-mode reads any non-approve as decline). */
  const declineSelected = (): string[] => declineLabel !== undefined ? [declineLabel] : []

  /** Enter on an option row. Approve with feedback in the buffer is an
   *  error — the protocol would silently read it as keep-planning. */
  const submitOption = (index: number): void => {
    const label = options[index]?.label
    if (label === undefined) return
    const text = textRef.current.trim()
    if (approves(label) && text !== '') {
      setError(t('plan-review-approve-needs-empty'))
      return
    }
    if (approves(label)) {
      onAnswer({ selected: [label] })
      return
    }
    onAnswer({ selected: [label], ...(text !== '' ? { custom: text } : {}) })
  }

  /** Enter on the feedback row: text routes to keep-planning-with-feedback;
   *  empty is a plain keep-planning. */
  const submitFeedback = (): void => {
    const text = textRef.current.trim()
    onAnswer({ selected: declineSelected(), ...(text !== '' ? { custom: text } : {}) })
  }

  useInput((input, key, event) => {
    // Steal the wheel while this panel is mounted so Chat's fallback cannot
    // scroll the transcript. Position-first already hits the ScrollBox when
    // the pointer is over it; this covers the option/hint rows and any
    // dispatchWheelAt miss. Up/Down stay on the decision rows.
    if (key.wheelUp || key.wheelDown) {
      detailScrollRef.current?.scrollBy(key.wheelUp ? -3 : 3)
      event.stopImmediatePropagation()
      return
    }
    if (key.escape || (key.ctrl && input === 'c')) {
      onCancel()
      return
    }

    // ── Paste ─────────────────────────────────────────────────────────
    // A bracketed paste arrives as ONE chunk flagged isPasted. Where it
    // lands mirrors plain typing: at the caret on the feedback row, else
    // appended at the tail with the feedback row focused. It NEVER picks
    // an option — a pasted digit or an all-line-breaks chunk is text, not
    // a quick-pick or an Enter press (isPlainReturnInput refuses pastes).
    if (key.isPasted === true) {
      if (input !== '') {
        const result = insertPastedFeedback(input, inputFocused)
        setError(result === 'too-long' ? pasteTooLongError() : null)
      }
      return
    }
    // Clipboard paste (default Ctrl+V / Alt+V — the keymap `paste`
    // binding, remappable in /settings): raw mode hands the key to the
    // app, so the clipboard is read here (mirrors the composer's arm).
    if (actionMatches('paste', input, key)) {
      pasteFromClipboard()
      return
    }

    if (inputFocused) {
      if (key.upArrow) {
        moveFocus(-1)
        return
      }
      if (key.downArrow) {
        moveFocus(1)
        return
      }
      if (isPlainReturnInput(input, key)) {
        submitFeedback()
        return
      }
      if (key.backspace) {
        backspaceFeedback()
        return
      }
      if (key.delete) {
        const points = [...textRef.current]
        const at = cursorRef.current
        if (at < points.length) {
          points.splice(at, 1)
          applyFeedback(points.join(''), at)
        }
        return
      }
      if (key.leftArrow) {
        applyFeedback(textRef.current, Math.max(0, cursorRef.current - 1))
        return
      }
      if (key.rightArrow) {
        applyFeedback(textRef.current, Math.min([...textRef.current].length, cursorRef.current + 1))
        return
      }
      if (key.home) {
        applyFeedback(textRef.current, 0)
        return
      }
      if (key.end) {
        applyFeedback(textRef.current, [...textRef.current].length)
        return
      }
      if (!key.ctrl && !key.meta && input) {
        // Ordinary typing at the live caret (a text run may carry several
        // characters in one event — e.g. an unbracketed terminal paste).
        const points = [...textRef.current]
        const at = cursorRef.current
        points.splice(at, 0, ...input)
        applyFeedback(points.join(''), at + [...input].length)
        setError(null)
      }
      return
    }

    // An option row.
    if (key.upArrow) {
      moveFocus(-1)
      return
    }
    if (key.downArrow) {
      moveFocus(1)
      return
    }
    if (isPlainReturnInput(input, key)) {
      submitOption(focusIndex)
      return
    }
    if (key.backspace) {
      if (textRef.current !== '') backspaceFeedback()
      return
    }
    if (!key.ctrl && !key.meta && input) {
      // Number quick-pick submits the option outright — but only with an
      // empty buffer; with feedback pending, digits are feedback chars.
      const digit = /^[1-9]$/.test(input) ? Number(input) : 0
      if (textRef.current === '' && digit >= 1 && digit <= options.length) {
        submitOption(digit - 1)
        return
      }
      appendFeedback(input)
    }
  }, { isActive: true })

  /** Mouse: click a decision row = focus it + submit (same as Enter). */
  const [hoverIndex, setHoverIndex] = React.useState(-1)
  const clickOption = (index: number): void => {
    setFocusIndex(index)
    submitOption(index)
  }
  /** Mouse: click the feedback row to focus it. */
  const focusFeedbackRow = (): void => {
    setFocusIndex(options.length)
    setError(null)
  }

  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2} paddingRight={2} width="100%">
      <Divider
        color="permission"
        title={` ${question.header ?? t('plan-review-fallback-header')} `}
      />
      <Box flexDirection="column" marginTop={1}>
        <Text bold wrap="wrap">
          {question.question}
        </Text>
        {question.detail !== undefined && detailMax > 0 && (
          <Box flexDirection="column" marginTop={1} height={detailMax} flexShrink={0}>
            <ScrollBox ref={detailScrollRef} flexDirection="column" flexGrow={1} height={detailMax}>
              <Markdown>{question.detail}</Markdown>
            </ScrollBox>
          </Box>
        )}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {options.map((option, index) => {
          const focused = index === focusIndex
          const isApprove = approves(option.label)
          return (
            <Box
              key={option.label}
              flexDirection="row"
              marginTop={focused ? 1 : 0}
              onClick={() => clickOption(index)}
              onMouseEnter={() => setHoverIndex(index)}
              onMouseLeave={() => setHoverIndex(current => (current === index ? -1 : current))}
              backgroundColor={hoverIndex === index && !focused ? 'userMessageBackgroundHover' : undefined}
            >
              <Box width={1} flexShrink={0}>
                <Text color={focused ? 'accent' : undefined} bold={focused}>
                  {focused ? POINTER : ' '}
                </Text>
              </Box>
              <Box flexDirection="column" marginLeft={1}>
                <Text
                  bold={focused}
                  color={focused || isApprove ? 'accent' : undefined}
                  wrap="wrap"
                >
                  {index + 1}. {option.label}
                </Text>
                {option.description !== undefined && (
                  <Text dimColor wrap="wrap">
                    {option.description}
                  </Text>
                )}
              </Box>
            </Box>
          )
        })}
        <Box
          flexDirection="row"
          marginTop={inputFocused ? 1 : 0}
          onClick={focusFeedbackRow}
          onMouseEnter={() => setHoverIndex(options.length)}
          onMouseLeave={() => setHoverIndex(current => (current === options.length ? -1 : current))}
          backgroundColor={hoverIndex === options.length && !inputFocused ? 'userMessageBackgroundHover' : undefined}
        >
          <Box width={1} flexShrink={0}>
            <Text color={inputFocused ? 'accent' : undefined} bold={inputFocused}>
              {inputFocused ? POINTER : ' '}
            </Text>
          </Box>
          <Box width={1} flexShrink={0}>
            <Text color={inputFocused ? 'accent' : 'suggestion'}>{PENCIL}</Text>
          </Box>
          <Box ref={field} flexDirection="column" flexGrow={1} flexBasis={0} marginLeft={1}>
            {feedback === '' && !inputFocused ? (
              <Text ref={caretRef}>{' '}<Text dimColor>{t('plan-review-feedback-placeholder')}</Text></Text>
            ) : lines.slice(firstLine, firstLine + feedbackRows).map(({ text: line, continuationWidth }, index) => {
              const active = firstLine + index === caretLine
              const glyph = active && inputFocused && !native ? feedbackGlyphAt(line, caretColumn) : undefined
              return (
                <Box key={firstLine + index} width={feedbackWidth} flexShrink={0}
                  softWrapContinuation={index === 0 ? undefined : continuationWidth}>
                  <Text ref={active ? caretRef : undefined} wrap="truncate-end">
                    {glyph !== undefined
                      ? <>{line.slice(0, glyph.start)}<Text inverse>{line.slice(glyph.start, glyph.end) || ' '}</Text>{line.slice(glyph.end)}</>
                      : line}
                  </Text>
                </Box>
              )
            })}
          </Box>
        </Box>
      </Box>
      {error !== null && (
        <Box marginTop={1}>
          <Text color="error">{error}</Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Text dimColor>{t('plan-review-hint', { paste: comboDisplay(primaryComboString('paste')) })}</Text>
      </Box>
    </Box>
  )
}
