/** Run after compile: node --expose-gc scripts/verify-transcript-preview-retention.mjs */
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { preview, previewIndented } from '../lib/types/channel/transcript.js'
import { foldRows } from '../lib/types/dsh-adapter/channel/transcript.js'

assert.equal(preview('  a\n  b  ', 8), 'a b')
assert.equal(previewIndented('  a\nb  ', 8), '  a b')
assert.equal(previewIndented('  ', 8), '\u00a0')
assert.equal(preview('a🙂', 2), 'a\ud83d…')
assert.equal(previewIndented('\udc00', 8), '\udc00')

function fold(text) {
  const row = { id: 1, kind: 'assistant', text }
  assert.equal(foldRows([row], 0), 1)
  return row.text
}

async function heapUsed() {
  await setImmediate()
  global.gc()
  return process.memoryUsage().heapUsed
}

// Each cohort supplies 16 MiB of distinct flat strings. Retain the previews
// across GC, exactly as folded rows and tool cards do during a session.
for (const [label, read, expected] of [
  ['folded message', fold, 201],
  ['short input view', text => preview(text.slice(0, 80), 200), 80],
  ['indented output', text => previewIndented(text, 240), 241],
  ['short indented view', text => previewIndented(text.slice(0, 80), 240), 80],
]) {
  const before = await heapUsed()
  const saved = Array.from({ length: 64 }, (_, index) => {
    const block = String(index).padStart(128, 'x')
    return read(Array(2048).fill(block).join(''))
  })
  const retained = (await heapUsed()) - before
  assert.ok(saved.every(text => text.length === expected), label)
  assert.ok(retained < 8 * 1024 * 1024, `${label}: retained ${retained} bytes`)
  console.log(`PASS ${label}: ${retained} retained bytes`)
  // Release this cohort before measuring the next baseline.
  saved.length = 0
}
