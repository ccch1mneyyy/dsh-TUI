/**
 * verify-messagelist-frozen-cache — regression + hit-rate test for MessageList's
 * frozen-array visibleRows fast path and timelineMemoRef stability.
 *
 * Production `read-view` returns a fresh `Object.freeze(rows)` container on
 * every 16ms streaming frame while sharing unchanged frozen historical rows.
 * Covers:
 *   1. Streaming tail updates across fresh frozen arrays (fast-path & timeline hit rate)
 *   2. Settled empty-assistant → non-empty → empty filter boundary transitions
 *   3. Row insertion, row deletion, and same-length id swap
 *   4. User turn text update invalidating timeline preview
 *   5. Consecutive job-group live output update preserving `jobGroup` decoration
 *   6. `row.folded` toggle updating the load-earlier divider without `rows.some`
 *
 * Run: node --import tsx/esm scripts/verify-messagelist-frozen-cache.tsx
 */
process.env.FORCE_COLOR = '0'
process.env.DSH_TUI_LANG = 'en'
process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES = '1'

import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import type { ChatRow } from '../src/dsh-adapter/channel.js'
import type { TimelineSnapshot } from '../src/ink/timeline-rail.js'
import { render, ScrollBox, type ScrollBoxHandle } from '../src/ui.js'
import {
  MessageList,
  getMessageListCacheStats,
  resetMessageListCacheStats,
} from '../src/components/MessageList.js'
import { setLang, t } from '../src/i18n.js'
import { settle, settled, sleep, viewportLines } from './lib/term-test.mjs'

const { Terminal: XTerm } = await import('@xterm/headless')
setLang('en')

const COLS = 100
const ROWS = 30

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  constructor(private readonly term: InstanceType<typeof XTerm>) {
    super()
  }
  _write(chunk: unknown, _enc: BufferEncoding, cb: () => void): void {
    this.term.write(String(chunk), cb)
  }
}

class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
}

function freezeRow(row: ChatRow): ChatRow {
  return Object.freeze({ ...row })
}

function freezeRows(rows: readonly ChatRow[]): readonly ChatRow[] {
  return Object.freeze(rows.slice())
}

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`)
  } else {
    failures++
    console.error(`FAIL  ${name}${detail ? `  (${detail})` : ''}`)
  }
}

const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 1000, allowProposedApi: true })
const stdout = new FakeStdout(term) as unknown as NodeJS.WriteStream
const stdin = new FakeStdin() as unknown as NodeJS.ReadStream
const screen = (): string => viewportLines(term, ROWS).join('\n')

let latestTimeline: TimelineSnapshot | null = null
const NO_EXPANDED = new Set<number>()

function Harness({ rows }: { readonly rows: readonly ChatRow[] }): React.ReactNode {
  const [handle, setHandle] = React.useState<ScrollBoxHandle | null>(null)
  return (
    <ScrollBox ref={setHandle} flexDirection="column" height={ROWS} stickyScroll>
      <MessageList
        rows={rows}
        expanded={false}
        expandedRows={NO_EXPANDED}
        selectedId={null}
        model="test-model"
        smoothStreaming={false}
        scrollHandle={handle}
        fullscreen
        onTimeline={snap => { latestTimeline = snap }}
      />
    </ScrollBox>
  )
}

// Build initial frozen history: 20 user/assistant pairs + 1 streaming tail row.
const baseRows: ChatRow[] = []
for (let i = 0; i < 20; i++) {
  baseRows.push(freezeRow({ id: i * 2 + 1, kind: 'user', text: `turn prompt ${i + 1}` } as ChatRow))
  baseRows.push(freezeRow({ id: i * 2 + 2, kind: 'assistant', text: `turn answer ${i + 1}`, streaming: false } as ChatRow))
}
const tailId = 100
baseRows.push(freezeRow({ id: tailId, kind: 'assistant', text: 'stream:', streaming: true } as ChatRow))

let currentRows = freezeRows(baseRows)
const instance = await render(<Harness rows={currentRows} />, {
  stdout,
  stdin,
  stderr: stdout,
  exitOnCtrlC: false,
  patchConsole: false,
})

try {
  await settle(() => screen().includes('stream:') && latestTimeline !== null)

  // --- Scenario 1: 40 frozen-array streaming tail frames --------------------
  resetMessageListCacheStats()
  let text = 'stream:'
  for (let frame = 1; frame <= 40; frame++) {
    // Keep most chunks on the same wrapped line, wrapping only occasionally.
    text += frame % 12 === 0 ? `\nL${frame}:` : 'a'
    const next = currentRows.slice()
    next[next.length - 1] = freezeRow({
      id: tailId,
      kind: 'assistant',
      text,
      streaming: true,
    } as ChatRow)
    currentRows = freezeRows(next)
    instance.rerender(<Harness rows={currentRows} />)
    // Yield once every few frames so layout effects run like real streaming ticks.
    if (frame % 4 === 0) await sleep(20)
  }
  const tailRendered = await settled(() => screen().includes('L36:'))
  const s1 = getMessageListCacheStats()
  const visTotal = s1.visibleRowsExactHits + s1.visibleRowsFastPathHits + s1.visibleRowsRebuilds
  const visHitPct = visTotal === 0 ? 0 : Math.round(((s1.visibleRowsExactHits + s1.visibleRowsFastPathHits) / visTotal) * 100)
  const tlTotal = s1.timelineMemoHits + s1.timelineMemoRebuilds
  const tlHitPct = tlTotal === 0 ? 0 : Math.round((s1.timelineMemoHits / tlTotal) * 100)
  check(
    'S1 streaming frozen arrays render tail text',
    tailRendered,
  )
  check(
    'S1 visibleRowsCacheRef hits fast path with 0 rebuilds across 40 frozen streaming frames',
    s1.visibleRowsFastPathHits >= 40 && s1.visibleRowsRebuilds === 0,
    `fastHits=${s1.visibleRowsFastPathHits} exactHits=${s1.visibleRowsExactHits} rebuilds=${s1.visibleRowsRebuilds} (${visHitPct}%)`,
  )
  check(
    'S1 timelineMemoRef stays warm on same-height streaming frames',
    s1.timelineMemoHits > 0 && tlHitPct >= 60,
    `hits=${s1.timelineMemoHits} rebuilds=${s1.timelineMemoRebuilds} (${tlHitPct}%)`,
  )

  // --- Scenario 2: empty settled assistant -> non-empty -> empty ------------
  const emptyId = 200
  const withEmpty = freezeRows([
    ...currentRows.slice(0, -1),
    freezeRow({ id: tailId, kind: 'assistant', text: 'settled tail', streaming: false } as ChatRow),
    freezeRow({ id: emptyId, kind: 'assistant', text: '', streaming: false } as ChatRow),
  ])
  currentRows = withEmpty
  instance.rerender(<Harness rows={currentRows} />)
  await settle(() => screen().includes('settled tail'))

  resetMessageListCacheStats()
  const becameNonEmpty = currentRows.slice()
  becameNonEmpty[becameNonEmpty.length - 1] = freezeRow({
    id: emptyId,
    kind: 'assistant',
    text: 'EMPTY_BECAME_VISIBLE_MARKER',
    streaming: false,
  } as ChatRow)
  currentRows = freezeRows(becameNonEmpty)
  instance.rerender(<Harness rows={currentRows} />)
  const appeared = await settled(() => screen().includes('EMPTY_BECAME_VISIBLE_MARKER'))
  const s2a = getMessageListCacheStats()
  check(
    'S2a settled empty assistant -> non-empty bails fast path and renders',
    appeared && s2a.visibleRowsRebuilds >= 1,
    `appeared=${appeared} rebuilds=${s2a.visibleRowsRebuilds}`,
  )

  resetMessageListCacheStats()
  const becameEmptyAgain = currentRows.slice()
  becameEmptyAgain[becameEmptyAgain.length - 1] = freezeRow({
    id: emptyId,
    kind: 'assistant',
    text: '',
    streaming: false,
  } as ChatRow)
  currentRows = freezeRows(becameEmptyAgain)
  instance.rerender(<Harness rows={currentRows} />)
  const disappeared = await settled(() => !screen().includes('EMPTY_BECAME_VISIBLE_MARKER'))
  const s2b = getMessageListCacheStats()
  check(
    'S2b settled non-empty assistant -> empty bails fast path and hides',
    disappeared && s2b.visibleRowsRebuilds >= 1,
    `disappeared=${disappeared} rebuilds=${s2b.visibleRowsRebuilds}`,
  )

  // --- Scenario 3: row append, delete, and same-length id swap --------------
  const turnsBefore = latestTimeline?.turns.length ?? 0
  resetMessageListCacheStats()
  currentRows = freezeRows([
    ...currentRows,
    freezeRow({ id: 301, kind: 'user', text: 'APPENDED_TURN_301' } as ChatRow),
    freezeRow({ id: 302, kind: 'assistant', text: 'APPENDED_REPLY_302', streaming: false } as ChatRow),
  ])
  instance.rerender(<Harness rows={currentRows} />)
  const appendedOk = await settled(
    () => screen().includes('APPENDED_REPLY_302') && (latestTimeline?.turns.length ?? 0) === turnsBefore + 1,
  )
  const s3a = getMessageListCacheStats()
  check(
    'S3a row append rebuilds visibleRows and updates timeline',
    appendedOk && s3a.visibleRowsRebuilds >= 1,
    `turns=${latestTimeline?.turns.length} rebuilds=${s3a.visibleRowsRebuilds}`,
  )

  resetMessageListCacheStats()
  currentRows = freezeRows(currentRows.slice(0, -2))
  instance.rerender(<Harness rows={currentRows} />)
  const deletedOk = await settled(
    () => !screen().includes('APPENDED_REPLY_302') && (latestTimeline?.turns.length ?? 0) === turnsBefore,
  )
  const s3b = getMessageListCacheStats()
  check(
    'S3b row delete rebuilds visibleRows and shrinks timeline',
    deletedOk && s3b.visibleRowsRebuilds >= 1,
    `turns=${latestTimeline?.turns.length} rebuilds=${s3b.visibleRowsRebuilds}`,
  )

  resetMessageListCacheStats()
  const swapped = currentRows.slice()
  swapped[swapped.length - 2] = freezeRow({
    id: 999,
    kind: 'assistant',
    text: 'SWAPPED_ID_999',
    streaming: false,
  } as ChatRow)
  currentRows = freezeRows(swapped)
  instance.rerender(<Harness rows={currentRows} />)
  const swappedOk = await settled(() => screen().includes('SWAPPED_ID_999'))
  const s3c = getMessageListCacheStats()
  check(
    'S3c same-length row id swap bails fast path and renders new row',
    swappedOk && s3c.visibleRowsRebuilds >= 1,
    `rebuilds=${s3c.visibleRowsRebuilds}`,
  )

  // --- Scenario 4: user turn text edit updates timeline preview -------------
  resetMessageListCacheStats()
  const editedUser = currentRows.slice()
  editedUser[0] = freezeRow({ id: 1, kind: 'user', text: 'UPDATED_TURN_PREVIEW_01' } as ChatRow)
  currentRows = freezeRows(editedUser)
  instance.rerender(<Harness rows={currentRows} />)
  const previewUpdated = await settled(
    () => latestTimeline?.turns[0]?.preview.includes('UPDATED_TURN_PREVIEW_01') === true,
  )
  const s4 = getMessageListCacheStats()
  check(
    'S4 user turn text change bails fast path and refreshes timeline preview',
    previewUpdated && s4.visibleRowsRebuilds >= 1,
    `preview=${latestTimeline?.turns[0]?.preview} rebuilds=${s4.visibleRowsRebuilds}`,
  )

  // --- Scenario 5: consecutive job group live output preserves jobGroup -----
  const now = Date.now()
  const withJobs = freezeRows([
    ...currentRows,
    freezeRow({
      id: 401,
      kind: 'job',
      text: '',
      job: { id: 'j1', label: 'job-one', status: 'running', startedAt: now, outputLines: [{ text: 'j1 line 1' }] },
    } as ChatRow),
    freezeRow({
      id: 402,
      kind: 'job',
      text: '',
      job: { id: 'j2', label: 'job-two', status: 'running', startedAt: now + 1, outputLines: [{ text: 'j2 line 1' }] },
    } as ChatRow),
  ])
  currentRows = withJobs
  instance.rerender(<Harness rows={currentRows} />)
  await settle(() => screen().includes('j2 line 1'))

  resetMessageListCacheStats()
  const updatedJobs = currentRows.slice()
  updatedJobs[updatedJobs.length - 1] = freezeRow({
    id: 402,
    kind: 'job',
    text: '',
    job: { id: 'j2', label: 'job-two', status: 'running', startedAt: now + 1, outputLines: [{ text: 'j2 LIVE_OUTPUT_2' }] },
  } as ChatRow)
  currentRows = freezeRows(updatedJobs)
  instance.rerender(<Harness rows={currentRows} />)
  const jobUpdated = await settled(() => screen().includes('j2 LIVE_OUTPUT_2'))
  const s5 = getMessageListCacheStats()
  check(
    'S5 job-group live output hits fast path without losing group decoration',
    jobUpdated && s5.visibleRowsFastPathHits >= 1 && s5.visibleRowsRebuilds === 0,
    `fastHits=${s5.visibleRowsFastPathHits} rebuilds=${s5.visibleRowsRebuilds}`,
  )

  // --- Scenario 6: folded row toggles load-earlier divider ------------------
  // Use a short list so the top divider is in the viewport.
  const shortFolded = freezeRows([
    freezeRow({ id: 501, kind: 'tool', text: 't', folded: true } as ChatRow),
    freezeRow({ id: 502, kind: 'assistant', text: 'SHORT_VISIBLE', streaming: false } as ChatRow),
  ])
  instance.rerender(<Harness rows={shortFolded} />)
  const loadEarlierLabel = t('load-earlier')
  const dividerShown = await settled(() => screen().includes(loadEarlierLabel))
  check('S6a folded row shows load-earlier divider', dividerShown)

  const shortUnfolded = freezeRows([
    freezeRow({ id: 501, kind: 'tool', text: 't', folded: false } as ChatRow),
    freezeRow({ id: 502, kind: 'assistant', text: 'SHORT_VISIBLE', streaming: false } as ChatRow),
  ])
  instance.rerender(<Harness rows={shortUnfolded} />)
  const dividerHidden = await settled(() => !screen().includes(loadEarlierLabel))
  check('S6b unfolded row hides load-earlier divider', dividerHidden)
} finally {
  instance.unmount()
  term.dispose()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
