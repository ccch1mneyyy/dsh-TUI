/**
 * Wide (CJK) text breaks between characters instead of moving a whole space-free
 * run to the next row, which left rows short and English terms alone on a row
 * (#2287). Latin words stay whole, closing punctuation never starts a row, copy
 * across the inserted breaks adds no separator, a streamed answer wraps like the
 * settled one, and text without wide characters wraps exactly as before.
 * Run: node --import tsx/esm scripts/verify-wrap-cjk.tsx
 */
process.env.FORCE_COLOR = '3'
import assert from 'node:assert/strict'

const [React, { default: Text }, { renderToScreen }, { cellAt }, { createSelectionState, getSelectedText, startSelection, updateSelection }, { stringWidth }, { default: wrapText, wrapTextLines }, { default: stripAnsi }] = await Promise.all([
  import('react'), import('../src/ink/components/Text.js'), import('../src/ink/render-to-screen.js'),
  import('../src/ink/screen.js'), import('../src/ink/selection.js'), import('../src/ink/stringWidth.js'),
  import('../src/ink/wrap-text.js'), import('strip-ansi'),
])
type Screen = ReturnType<typeof renderToScreen>['screen']

const sample =
  '这个问题本质上和中英文混排的处理方式有关。在 wrap-ansi 里只有空格才被视为单词边界，'
  + '中文整句会被当作一个超长单词；于是英文术语 wrap-ansi 或 URI 就会被迫单独占一行。'

function rows(screen: Screen, width: number): string[] {
  return Array.from({ length: screen.height }, (_, y) =>
    Array.from({ length: width }, (_, x) => cellAt(screen, x, y)?.char ?? ' ').join('').trimEnd())
}

function select(screen: Screen, fromCol: number, fromRow: number, toCol: number, toRow: number): string {
  const s = createSelectionState()
  startSelection(s, fromCol, fromRow)
  updateSelection(s, toCol, toRow)
  return getSelectedText(s, screen)
}

// No row overflows and nothing is added or lost.
for (const width of [20, 32, 76]) {
  const wrapped = wrapText(sample, width, 'wrap').split('\n')
  for (const [index, row] of wrapped.entries()) {
    assert.ok(stringWidth(row) <= width, `row ${index + 1} fits ${width} columns: ${JSON.stringify(row)}`)
  }
  assert.equal(wrapped.join(''), sample, 'the rows join back to the source')
}
// At the widths reported in #2287 every row but the last is filled to within one wide character.
for (const width of [32, 76]) {
  const wrapped = wrapText(sample, width, 'wrap').split('\n')
  for (const [index, row] of wrapped.slice(0, -1).entries()) {
    assert.ok(stringWidth(row) >= width - 1, `row ${index + 1} is full at ${width} columns: ${JSON.stringify(wrapped)}`)
  }
}
assert.deepEqual(wrapText(sample, 32, 'wrap').split('\n').slice(-2), ['wrap-ansi 或 URI 就会被迫单独占', '一行。'], 'the row reported in #2287 is no longer left at 17 columns')

// Pre-wrapped components restore the same source from the row metadata.
const lines = wrapTextLines(sample, 32)
assert.equal(lines.map((row, index) => (index === 0 ? '' : row.continuation ? (row.gap ? ' ' : '') : '\n') + stripAnsi(row.text)).join(''), sample)

{
  const { screen } = renderToScreen(<Text>{sample}</Text>, 32)
  assert.deepEqual(rows(screen, 32).slice(-2), ['wrap-ansi 或 URI 就会被迫单独占', '一行。'])
  assert.equal(select(screen, 0, 0, 31, screen.height - 1), sample, 'copy adds nothing across the inserted breaks and keeps the real separators')
}

// Punctuation that cannot start a row stays with the character before it; an
// opening bracket or quote never ends a row.
for (const width of [7, 8, 9, 10, 11, 12, 20, 21, 22]) {
  for (const sentence of [
    '他说：「这样不行。」然后走了，没有回头。',
    '他说：“这样不行。”然后走了，没有回头。',
    '他说：‘这样不行。’然后走了，没有回头。',
    '（括号里的内容）结束后继续。',
    '测试｟括号内容｠结束，然后继续。',
    '列举：甲、乙、丙；丁。',
  ]) {
    const wrapped = wrapText(sentence, width, 'wrap').split('\n')
    for (const row of wrapped) {
      assert.ok(stringWidth(row) <= width, `punctuation sample fits ${width} columns: ${JSON.stringify(row)}`)
      assert.ok(!/^[、。，．；：！？）」』】’”｠]/u.test(row), `closing punctuation does not start a row at ${width}: ${JSON.stringify(row)}`)
      assert.ok(!/[（「『【‘“｟]$/u.test(row), `an opening bracket or quote does not end a row at ${width}: ${JSON.stringify(row)}`)
    }
    assert.equal(wrapped.join(''), sentence, 'punctuation rows join back to the source')
  }
}

// Break opportunities sit around the wide characters only.
assert.deepEqual(wrapText('abcd 中文中文', 10, 'wrap').split('\n'), ['abcd 中文', '中文'], 'wide characters split once the row is full')
assert.deepEqual(wrapText('中文abcdefgh中文', 10, 'wrap').split('\n'), ['中文', 'abcdefgh中', '文'], 'a Latin word that fits a row stays whole')
assert.deepEqual(wrapText('术语 wrap-ansi 或 URI 就会被迫单独占一行。', 20, 'wrap-trim').split('\n'), ['术语 wrap-ansi 或', 'URI 就会被迫单独占一', '行。'], 'wrap-trim breaks the same way')

// Styles and hyperlinks are closed before every inserted break and reopened after it.
const paragraph = '中文整句会被当作一个超长单词于是英文术语就会被迫单独占一行这意味着正文会提前换行出现明显的短行。'
const styledRows = wrapText(`\x1b[1m${paragraph}\x1b[22m`, 20, 'wrap').split('\n')
assert.deepEqual(styledRows.map(stripAnsi), paragraph.match(/.{1,10}/g), 'each row carries its own slice of the source')
for (const [index, row] of styledRows.entries()) {
  assert.ok(row.startsWith('\x1b[1m') && row.endsWith('\x1b[22m'), `row ${index + 1} closes and reopens the style: ${JSON.stringify(row)}`)
}
const link = '\x1b]8;;https://example.com\x07'
const endLink = '\x1b]8;;\x07'
for (const row of wrapText(`${link}${paragraph}${endLink}`, 20, 'wrap').split('\n')) {
  assert.ok(row.startsWith(link) && row.endsWith(endLink), `the hyperlink spans the row: ${JSON.stringify(row)}`)
}
{
  const { screen } = renderToScreen(<Text bold>{paragraph}</Text>, 20)
  const styles = new Set()
  for (let y = 0; y < screen.height; y++) {
    for (let x = 0; x < 20; x++) {
      const cell = cellAt(screen, x, y)
      if (cell !== undefined && cell.char.trim() !== '') styles.add(cell.styleId)
    }
  }
  assert.equal(styles.size, 1, 'one style across every row of the rendered paragraph')
}

// Text without wide characters wraps as before.
{
  const { screen } = renderToScreen(<Text>aaa the PR.</Text>, 7)
  assert.deepEqual(rows(screen, 7), ['aaa the', 'PR.'])
  assert.equal(select(screen, 0, 0, 6, 1), 'aaa the PR.')
}
assert.deepEqual(wrapText('abcdefghi', 7, 'wrap').split('\n'), ['abcdefg', 'hi'])

// A streamed answer ends up wrapped exactly like the settled one. The incremental slot in
// wrapAnsi.ts assumes greedy wrapping is prefix-stable, which a space-free wide run broke
// for as long as it was still growing.
{
  const options = { trim: false, hard: true }
  const answer = '这个问题本质上和中英文混排的处理方式有关。在 wrap-ansi 里只有空格才被视为单词边界，于是英文术语 wrap-ansi 或 URI 就会被迫单独占一行。他说：「这样不行。」然后走了，没有回头。'
  const text = answer.repeat(70)
  const streaming = (await import('../src/ink/wrapAnsi.js')).wrapAnsi
  const settled = (await import('../src/ink/wrapAnsi.js?settled')).wrapAnsi
  const streamed: [string, string][] = []
  for (let prefix = ''; prefix.length < text.length;) {
    prefix = text.slice(0, prefix.length + 1 + (streamed.length * 13) % 29)
    streamed.push([prefix, streaming(prefix, 32, options)])
  }
  // Longest first: the reference instance never extends a previous input, so it always wraps from scratch.
  for (const [prefix, wrapped] of streamed.reverse()) {
    assert.equal(settled(prefix, 32, options), wrapped, `streamed and settled wrapping agree at ${prefix.length} characters`)
  }
}

console.log('wrap CJK passed (full rows, whole Latin words, punctuation rules, styles, links, copy, streaming)')
