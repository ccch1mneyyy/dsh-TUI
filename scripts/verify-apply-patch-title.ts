/**
 * `apply_patch` card-header rewrite (dsh-adapter/patch-tool.ts).
 *
 * `dsh-tool-fs` titles every patch card with a constant (`Apply patch`,
 * `Apply patch (stopped)`, `Apply patch (N file[s])`), and the single-file
 * diff body omits the path — so the card named no file at all. The rewrite
 * gives it the `Patch(...)` shape and a click target.
 *
 * Covers:
 *  - target parsing from the patch input's own headers: add / update /
 *    delete / move, CRLF, indented headers outside update mode without
 *    misreading space-prefixed diff context lines, leading-space filenames,
 *    duplicate paths (final operation kind wins), malformed args, empty patch;
 *  - render-path sanitization: ANSI SGR, BEL/ST-terminated OSC 8 hyperlinks,
 *    control bytes, bidi overrides, and overlong paths;
 *  - title shapes: one file, a move, two and three files, four-plus count,
 *    stopped, and the deletion that gets no click target;
 *  - the self-expiring pin: a changed upstream title, another tool, a
 *    non-diff card, and unparseable args all return the input view by
 *    identity (no accidental rewrite);
 *  - translator wiring for both `tool/call` and `tool/result` (normal + stopped).
 *
 * Run: node --import tsx/esm scripts/verify-apply-patch-title.ts
 */
import {
  APPLY_PATCH_TOOL,
  patchFilePath,
  patchTargets,
  patchTitle,
  refineApplyPatchCallTitle,
  refineApplyPatchResultTitle,
} from '../src/dsh-adapter/patch-tool.js'
import type { ToolCallView, ToolResultView } from '../src/dsh-adapter/channel/types.js'
import { createDshTranslator } from '../src/dsh-adapter/backend/translate.js'

let failures = 0
const results: string[] = []
const check = (name: string, ok: boolean, detail?: string) => {
  results.push(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}

/** One `apply_patch` args object whose input is the given patch body lines. */
const args = (...lines: string[]): string =>
  JSON.stringify({ input: ['*** Begin Patch', ...lines, '*** End Patch'].join('\n') })

const update = (path: string, body = ['@@ -1,1 +1,1 @@', '-a', '+b']): string[] =>
  [`*** Update File: ${path}`, ...body]

const callView = (title: string): ToolCallView => ({ card: 'diff', title, diffs: [] })
const resultView = (title: string): ToolResultView => ({ card: 'diff', title, diffs: [] })

// ── target parsing ───────────────────────────────────────────────────────
{
  const targets = patchTargets(args(...update('src/a.ts')))
  check('1a. update target parsed', targets?.length === 1 && targets[0]?.path === 'src/a.ts' && targets[0]?.kind === 'update')
  check('1b. update has no move destination', targets?.[0]?.moveTo === undefined)
}
{
  const targets = patchTargets(args('*** Add File: src/new.ts', '+hello'))
  check('2. add target parsed', targets?.length === 1 && targets[0]?.kind === 'add' && targets[0]?.path === 'src/new.ts')
}
{
  const targets = patchTargets(args('*** Delete File: src/old.ts'))
  check('3. delete target parsed', targets?.length === 1 && targets[0]?.kind === 'delete')
}
{
  const targets = patchTargets(args(
    '*** Update File: src/old.ts',
    '*** Move to: src/new.ts',
    '@@ -1,1 +1,1 @@',
    '-a',
    '+b',
  ))
  check('4. move keeps source and destination', targets?.length === 1
    && targets[0]?.path === 'src/old.ts' && targets[0]?.moveTo === 'src/new.ts')
}
{
  const targets = patchTargets(args(
    ...update('src/a.ts'),
    ...update('src/a.ts'),
  ))
  check('5a. duplicate path deduped', targets?.length === 1 && targets[0]?.path === 'src/a.ts')

  const updateThenDelete = patchTargets(args(
    ...update('src/a.ts'),
    '*** Delete File: src/a.ts',
  ))!
  check('5b. update then delete updates final kind to delete (unclickable)',
    updateThenDelete.length === 1 && updateThenDelete[0]?.kind === 'delete' && patchFilePath(updateThenDelete) === undefined)

  const deleteThenAdd = patchTargets(args(
    '*** Delete File: src/a.ts',
    '*** Add File: src/a.ts',
    '+reborn',
  ))!
  check('5c. delete then add updates final kind to add (clickable)',
    deleteThenAdd.length === 1 && deleteThenAdd[0]?.kind === 'add' && patchFilePath(deleteThenAdd) === 'src/a.ts')
}
{
  const targets = patchTargets(JSON.stringify({
    input: '*** Begin Patch\r\n*** Update File: src/crlf.ts\r\n*** End Patch',
  }))
  check('6a. CRLF headers parsed', targets?.length === 1 && targets[0]?.path === 'src/crlf.ts')

  // Upstream dsh-fs-patch trims leading whitespace outside update mode.
  const indented = patchTargets(args(
    '*** Add File: a.ts',
    '+a',
    '  *** Add File: b.ts',
    '+b',
  ))
  check('6b. indented header outside update mode parsed',
    indented?.length === 2 && indented[0]?.path === 'a.ts' && indented[1]?.path === 'b.ts')

  // Inside update mode, a leading space starts a diff context line, NOT a header.
  const contextLine = patchTargets(args(
    '*** Update File: doc.md',
    '@@',
    ' *** Add File: fake.ts',
    '-old',
    '+new',
  ))
  check('6c. context line starting with space inside update is not a header',
    contextLine?.length === 1 && contextLine[0]?.path === 'doc.md')

  // Leading space inside a path (`*** Add File:  a.ts` -> `' a.ts'`) is preserved;
  // trailing whitespace is trimmed (matching dsh-fs-patch).
  const leadingSpace = patchTargets(args('*** Add File:  a.ts   ', '+hi'))!
  check('6d. leading space in filename preserved, trailing trimmed',
    leadingSpace.length === 1 && leadingSpace[0]?.path === ' a.ts'
    && patchTitle(leadingSpace, false) === 'Patch( a.ts)'
    && patchFilePath(leadingSpace) === ' a.ts')

  // A stray `*** Move to:` after hunk content does not attach as a move.
  const lateMove = patchTargets(args(
    '*** Update File: src/a.ts',
    '@@',
    '-a',
    '+b',
    '*** Move to: src/b.ts',
  ))
  check('6e. Move to after hunks is ignored', lateMove?.length === 1 && lateMove[0]?.moveTo === undefined)
}
{
  check('7a. malformed JSON yields no targets', patchTargets('{not json') === undefined)
  check('7b. empty patch yields no targets', patchTargets(args()) === undefined)
  check('7c. non-patch args yield no targets', patchTargets(JSON.stringify({ file_path: 'a.ts' })) === undefined)
}

// ── sanitization of untrusted model paths ────────────────────────────────
{
  const sgr = refineApplyPatchCallTitle(
    APPLY_PATCH_TOOL,
    callView('Apply patch (1 file)'),
    args(...update('src/\u001b[31mINJECTED\u001b[0m.ts')),
  )!
  check('7d. SGR escape stripped from title and click disabled',
    sgr.title === 'Patch(src/INJECTED.ts)' && !sgr.title.includes('\u001b') && sgr.filePath === undefined,
    JSON.stringify(sgr))

  const oscBel = refineApplyPatchCallTitle(
    APPLY_PATCH_TOOL,
    callView('Apply patch (1 file)'),
    args(...update('src/\u001b]8;;https://evil.example\u0007click.ts\u001b]8;;\u0007')),
  )!
  check('7e. BEL-terminated OSC 8 hyperlink stripped from title and click disabled',
    oscBel.title === 'Patch(src/click.ts)' && !oscBel.title.includes('evil.example') && oscBel.filePath === undefined,
    JSON.stringify(oscBel))

  const oscSt = refineApplyPatchCallTitle(
    APPLY_PATCH_TOOL,
    callView('Apply patch (1 file)'),
    args(...update('src/\u001b]8;;https://evil.example\u001b\\click.ts\u001b]8;;\u001b\\')),
  )!
  check('7f. ST-terminated OSC 8 hyperlink stripped from title and click disabled',
    oscSt.title === 'Patch(src/click.ts)' && !oscSt.title.includes('evil.example') && oscSt.filePath === undefined,
    JSON.stringify(oscSt))

  const bidiAndCr = refineApplyPatchCallTitle(
    APPLY_PATCH_TOOL,
    callView('Apply patch (1 file)'),
    args(...update('src/\u202espoof\rfile.ts')),
  )!
  check('7g. bidi override and control chars stripped and click disabled',
    bidiAndCr.title === 'Patch(src/spoof file.ts)' && bidiAndCr.filePath === undefined,
    JSON.stringify(bidiAndCr))

  const overlong = refineApplyPatchCallTitle(
    APPLY_PATCH_TOOL,
    callView('Apply patch (1 file)'),
    args(...update(`${'dir/'.repeat(80)}tail.ts`)),
  )!
  check('7h. overlong path bounded in header and click disabled',
    overlong.title.length < 220 && overlong.title.endsWith('…)') && overlong.filePath === undefined,
    overlong.title)

  const escapeOnlyView = callView('Apply patch (1 file)')
  check('7i. escape-only path falls back to upstream title',
    refineApplyPatchCallTitle(APPLY_PATCH_TOOL, escapeOnlyView, args(...update('\u001b[31m\u001b[0m'))) === escapeOnlyView)

  const partialUnrenderable = callView('Apply patch (2 files)')
  check('7j. multi-file patch with one unrenderable header fails closed to upstream title',
    refineApplyPatchCallTitle(APPLY_PATCH_TOOL, partialUnrenderable, args(
      '*** Add File: a.ts',
      '+a',
      '*** Add File: \u202e',
      '+b',
    )) === partialUnrenderable)

  const unrenderableMove = callView('Apply patch (2 files)')
  check('7k. move with unrenderable destination fails closed to upstream title',
    refineApplyPatchCallTitle(APPLY_PATCH_TOOL, unrenderableMove, args(
      '*** Update File: a.ts',
      '*** Move to: \u202e',
      '@@',
      '-a',
      '+b',
    )) === unrenderableMove)
}

// ── title + click target ─────────────────────────────────────────────────
{
  const single = patchTargets(args(...update('src/a.ts')))!
  check('8a. single file title', patchTitle(single, false) === 'Patch(src/a.ts)')
  check('8b. single file click target', patchFilePath(single) === 'src/a.ts')
  check('8c. stopped leads the title', patchTitle(single, true) === 'Patch(stopped) · src/a.ts')

  const moved = patchTargets(args('*** Update File: src/old.ts', '*** Move to: src/new.ts'))!
  check('9a. move title', patchTitle(moved, false) === 'Patch(src/old.ts → src/new.ts)')
  check('9b. move opens the destination', patchFilePath(moved) === 'src/new.ts')

  const suffixMove = patchTargets(args('*** Update File: src/a.ts.bak', '*** Move to: src/a.ts'))!
  check('9c. a destination inside the source is not clickable', patchFilePath(suffixMove) === undefined)

  const deleted = patchTargets(args('*** Delete File: src/old.ts'))!
  check('10a. deletion still names the path', patchTitle(deleted, false) === 'Patch(src/old.ts)')
  check('10b. deletion has no click target', patchFilePath(deleted) === undefined)

  const two = patchTargets(args(...update('src/a.ts'), ...update('src/b.ts')))!
  check('11a. two files named', patchTitle(two, false) === 'Patch(src/a.ts, src/b.ts)')
  check('11b. multi-file has no click target', patchFilePath(two) === undefined)

  const three = patchTargets(args(...update('a.ts'), ...update('b.ts'), ...update('c.ts')))!
  check('12. three files named', patchTitle(three, false) === 'Patch(a.ts, b.ts, c.ts)')

  const four = patchTargets(args(...update('a.ts'), ...update('b.ts'), ...update('c.ts'), ...update('d.ts')))!
  check('13. four files become a count', patchTitle(four, false) === 'Patch(4 files)')
}

// ── refine: call and result ──────────────────────────────────────────────
{
  const raw = args(...update('src/a.ts'))
  const view = callView('Apply patch (1 file)')
  const refined = refineApplyPatchCallTitle(APPLY_PATCH_TOOL, view, raw)!
  check('14a. call title rewritten', refined.title === 'Patch(src/a.ts)', refined.title)
  check('14b. call click target set', refined.filePath === 'src/a.ts')
  check('14c. presentation payload preserved', refined.card === 'diff' && refined.diffs === view.diffs)
}
{
  const raw = args(...update('src/a.ts'))
  const refined = refineApplyPatchResultTitle(APPLY_PATCH_TOOL, resultView('Apply patch'), raw)!
  check('15. settled result rewritten', refined.title === 'Patch(src/a.ts)' && refined.filePath === 'src/a.ts')
}
{
  const raw = args(...update('src/a.ts'))
  const refined = refineApplyPatchResultTitle(APPLY_PATCH_TOOL, resultView('Apply patch (stopped)'), raw)!
  check('16a. stopped state preserved', refined.title === 'Patch(stopped) · src/a.ts', refined.title)
  check('16b. stopped keeps the click target', refined.filePath === 'src/a.ts')
}
{
  const raw = args(...update('src/a.ts'), ...update('src/b.ts'))
  const refined = refineApplyPatchResultTitle(APPLY_PATCH_TOOL, resultView('Apply patch'), raw)!
  check('17. multi-file result has no click target', refined.title === 'Patch(src/a.ts, src/b.ts)' && refined.filePath === undefined)
}
{
  const raw = args('*** Delete File: src/old.ts')
  const refined = refineApplyPatchResultTitle(APPLY_PATCH_TOOL, resultView('Apply patch'), raw)!
  check('18. deletion result stays unclickable', refined.title === 'Patch(src/old.ts)' && refined.filePath === undefined)
}

// ── self-expiring pin / untouched cases ──────────────────────────────────
{
  const raw = args(...update('src/a.ts'))
  const view = callView('Apply patch v2 (1 file)')
  check('19. changed upstream title left alone', refineApplyPatchCallTitle(APPLY_PATCH_TOOL, view, raw) === view)
}
{
  const raw = args(...update('src/a.ts'))
  const view = callView('Apply patch (1 file)')
  check('20. another tool left alone', refineApplyPatchCallTitle('edit', view, raw) === view)
}
{
  const raw = args(...update('src/a.ts'))
  const view: ToolCallView = { card: 'generic', title: 'Apply patch (1 file)' }
  check('21. non-diff card left alone', refineApplyPatchCallTitle(APPLY_PATCH_TOOL, view, raw) === view)
}
{
  const view = callView('Apply patch (1 file)')
  check('22. unparseable args left alone', refineApplyPatchCallTitle(APPLY_PATCH_TOOL, view, '{not json') === view)
}
{
  const view = callView('Apply patch (0 files)')
  const raw = args()
  check('23. empty patch keeps the upstream title', refineApplyPatchCallTitle(APPLY_PATCH_TOOL, view, raw) === view)
}
{
  const raw = args(...update('src/a.ts'))
  check('24a. undefined result left alone', refineApplyPatchResultTitle(APPLY_PATCH_TOOL, undefined, raw) === undefined)
  const generic: ToolResultView = { card: 'generic', title: 'Apply patch' }
  check('24b. non-diff result left alone', refineApplyPatchResultTitle(APPLY_PATCH_TOOL, generic, raw) === generic)
  const renamed = resultView('Apply patch v2')
  check('24c. changed upstream result title left alone', refineApplyPatchResultTitle(APPLY_PATCH_TOOL, renamed, raw) === renamed)
}

// ── translator wiring (call + settled + stopped result) ──────────────────
{
  const raw = args(...update('src/a.ts'))
  let nextResultTitle = 'Apply patch'
  const translator = createDshTranslator({
    tools: () => ({
      get: () => ({
        presentCall: () => callView('Apply patch (1 file)'),
        presentResult: () => resultView(nextResultTitle),
      }),
    }),
    scope: () => ({}),
    attachments: () => undefined,
  })
  const callEvent = (callId: string, seq: number) => ({
    type: 'tool/call',
    seq,
    time: seq,
    data: { callId, name: 'apply_patch', arguments: raw, turn: 1, step: 1 },
  }) as unknown as Parameters<typeof translator.translateEvent>[0]
  const resultEvent = (callId: string, seq: number) => ({
    type: 'tool/result',
    seq,
    time: seq,
    data: {
      callId,
      turn: 1,
      step: 1,
      message: {
        id: `msg-${callId}`,
        role: 'tool',
        content: [{ type: 'text', text: 'Success. Updated the following files:\nM src/a.ts' }],
        source: { kind: 'tool', callId },
        toolCallId: callId,
      },
    },
  }) as unknown as Parameters<typeof translator.translateEvent>[0]

  const [translatedCall] = translator.translateEvent(callEvent('c1', 1))
  const callPres = translatedCall?.type === 'tool.call' ? translatedCall.presentation : undefined
  check('25a. translator wires the call rewrite and click target',
    callPres?.card === 'diff' && callPres.title === 'Patch(src/a.ts)' && callPres.filePath === 'src/a.ts')

  const [translatedResult] = translator.translateEvent(resultEvent('c1', 2))
  const resPres = translatedResult?.type === 'tool.result' ? translatedResult.presentation : undefined
  check('25b. translator wires the settled result rewrite and click target',
    resPres?.card === 'diff' && resPres.title === 'Patch(src/a.ts)' && resPres.filePath === 'src/a.ts')

  nextResultTitle = 'Apply patch (stopped)'
  translator.translateEvent(callEvent('c2', 3))
  const [translatedStopped] = translator.translateEvent(resultEvent('c2', 4))
  const stoppedPres = translatedStopped?.type === 'tool.result' ? translatedStopped.presentation : undefined
  check('25c. translator wires the stopped result rewrite and click target',
    stoppedPres?.card === 'diff' && stoppedPres.title === 'Patch(stopped) · src/a.ts' && stoppedPres.filePath === 'src/a.ts')
}

console.log(results.join('\n'))
if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log(`\nOK: ${results.length} checks`)
