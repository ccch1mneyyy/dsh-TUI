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
 *    delete / move, CRLF, duplicate paths, malformed args, an empty patch;
 *  - title shapes: one file, a move, two and three files, four-plus count,
 *    stopped, and the deletion that gets no click target;
 *  - the self-expiring pin: a changed upstream title, another tool, a
 *    non-diff card, and unparseable args all return the input view by
 *    identity (no accidental rewrite).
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
  check('5. duplicate path deduped', targets?.length === 1 && targets[0]?.path === 'src/a.ts')
}
{
  const targets = patchTargets(JSON.stringify({
    input: '*** Begin Patch\r\n*** Update File: src/crlf.ts\r\n*** End Patch',
  }))
  check('6. CRLF headers parsed', targets?.length === 1 && targets[0]?.path === 'src/crlf.ts')
}
{
  check('7a. malformed JSON yields no targets', patchTargets('{not json') === undefined)
  check('7b. empty patch yields no targets', patchTargets(args()) === undefined)
  check('7c. non-patch args yield no targets', patchTargets(JSON.stringify({ file_path: 'a.ts' })) === undefined)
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
  const view = resultView('Apply patch')
  check('24a. undefined result left alone', refineApplyPatchResultTitle(APPLY_PATCH_TOOL, undefined, raw) === undefined)
  const generic: ToolResultView = { card: 'generic', title: 'Apply patch' }
  check('24b. unknown title left alone', refineApplyPatchResultTitle(APPLY_PATCH_TOOL, generic, raw) === generic)
}

// ── translator wiring ────────────────────────────────────────────────────
{
  const raw = args(...update('src/a.ts'))
  const translator = createDshTranslator({
    tools: () => ({ get: () => ({ presentCall: () => callView('Apply patch (1 file)') }) }),
    scope: () => ({}),
    attachments: () => undefined,
  })
  const event = {
    type: 'tool/call',
    seq: 1,
    time: 1,
    data: { callId: 'c1', name: 'apply_patch', arguments: raw, turn: 1, step: 1 },
  } as unknown as Parameters<typeof translator.translateEvent>[0]
  const [translated] = translator.translateEvent(event)
  const presentation = translated?.type === 'tool.call' ? translated.presentation : undefined
  check('25. translator wires the call rewrite',
    presentation?.card === 'diff' && presentation.title === 'Patch(src/a.ts)')
}

console.log(results.join('\n'))
if (failures > 0) {
  console.error(`\n${failures} failure(s)`)
  process.exit(1)
}
console.log(`\nOK: ${results.length} checks`)
