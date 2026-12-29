/**
 * Regression tests for Option+Enter / Shift+Enter and Option+Backspace
 * parsing (#110, #1448).
 *
 * Covers three delivery shapes:
 *  1. exact  — the sequence arrives alone ('\x1b\r', CSI u, modifyOtherKeys)
 *  2. merged — Option+Enter immediately followed by typed text in the same
 *     stdin chunk ('\x1b\rabc'): the tokenizer must split ESC CR off as a
 *     sequence instead of merging it into a text token (the CR would
 *     otherwise submit the prompt — P1 regression)
 *  3. chunked — ESC and CR arrive in separate reads ('\x1b' | '\rabc'):
 *     the tokenizer buffers across feed() calls and must still split
 *
 * Run with: node --import tsx/esm scripts/verify-keys.tsx
 * Exits 1 on the first failed assertion (CI gate).
 */
import { parseMultipleKeypresses, type KeyParseState, type ParsedInput } from '../src/ink/parse-keypress.js'
import { InputEvent } from '../src/ink/events/input-event.js'

type KeySummary = {
  kind: string
  name?: string
  shift?: boolean
  meta?: boolean
  ctrl?: boolean
  super?: boolean
  isRepeat?: boolean
  seq?: string
}

function summarize(keys: ParsedInput[]): KeySummary[] {
  return keys.map((k) =>
    k.kind === 'key'
      ? {
          kind: 'key',
          name: k.name,
          shift: k.shift,
          meta: k.meta,
          ctrl: k.ctrl,
          super: k.super,
          seq: k.sequence,
          ...(k.isRepeat === undefined ? {} : { isRepeat: k.isRepeat }),
        }
      : { kind: k.kind },
  )
}

class Feeder {
  private state: KeyParseState = { mode: 'NORMAL', incomplete: '', pasteBuffer: '' }

  feed(s: string | null): KeySummary[] {
    const [keys, st] = parseMultipleKeypresses(this.state, s)
    this.state = st
    return summarize(keys)
  }
}

let failures = 0

function check(label: string, actual: KeySummary[], expected: KeySummary[]): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) {
    console.log(`ok   ${label}`)
  } else {
    failures++
    console.log(`FAIL ${label}\n     expected ${e}\n     actual   ${a}`)
  }
}

const ret = (mods: Partial<KeySummary> = {}, seq = '\r'): KeySummary => ({
  kind: 'key',
  name: 'return',
  shift: false,
  meta: false,
  ctrl: false,
  super: false,
  seq,
  ...mods,
})
const text = (seq: string): KeySummary => ({
  kind: 'key',
  name: '',
  shift: false,
  meta: false,
  ctrl: false,
  super: false,
  seq,
})
// A single printable char parses with its letter as name; multi-char text
// tokens get name ''. Both are plain text for input purposes.
const char = (c: string): KeySummary => ({ ...text(c), name: c })
const escape = (seq = '\x1b'): KeySummary => ({
  kind: 'key',
  name: 'escape',
  shift: false,
  meta: false,
  ctrl: false,
  super: false,
  seq,
})
const named = (name: string, seq: string, mods: Partial<KeySummary> = {}): KeySummary => ({
  kind: 'key',
  name,
  shift: false,
  meta: false,
  ctrl: false,
  super: false,
  seq,
  ...mods,
})

// --- 1. exact sequences ---------------------------------------------------

check('plain CR is return without modifiers', new Feeder().feed('\r'), [ret()])
check('ESC CR is meta+return (Option+Enter)', new Feeder().feed('\x1b\r'), [
  ret({ meta: true }, '\x1b\r'),
])
check('ESC LF is meta+return', new Feeder().feed('\x1b\n'), [ret({ meta: true }, '\x1b\n')])
check('CSI 13;2u is shift+return', new Feeder().feed('\x1b[13;2u'), [
  ret({ shift: true }, '\x1b[13;2u'),
])
check('CSI 13;3u is meta+return', new Feeder().feed('\x1b[13;3u'), [
  ret({ meta: true }, '\x1b[13;3u'),
])
check('CSI 13;5u is ctrl+return (interruptSend path)', new Feeder().feed('\x1b[13;5u'), [
  ret({ ctrl: true }, '\x1b[13;5u'),
])
check('modifyOtherKeys CSI 27;2;13~ is shift+return', new Feeder().feed('\x1b[27;2;13~'), [
  ret({ shift: true }, '\x1b[27;2;13~'),
])
check('CSI 106;5u is ctrl+j', new Feeder().feed('\x1b[106;5u'), [
  named('j', '\x1b[106;5u', { ctrl: true }),
])
check('modifyOtherKeys CSI 27;5;106~ is ctrl+j', new Feeder().feed('\x1b[27;5;106~'), [
  named('j', '\x1b[27;5;106~', { ctrl: true }),
])
// Kitty numpad keys 57416–57426 (KP_SEPARATOR + the navigation cluster). The
// protocol is newly enabled for rio (issue #1820), so every code must land on
// a name the keymap already understands instead of becoming an unbound key.
check(
  'CSI-u numpad separator and navigation keep their key names',
  new Feeder().feed(
    '\x1b[57416u\x1b[57417u\x1b[57418u\x1b[57419u\x1b[57420u\x1b[57421u\x1b[57422u\x1b[57423u\x1b[57424u\x1b[57425u\x1b[57426u',
  ),
  [
    named(',', '\x1b[57416u'),
    named('left', '\x1b[57417u'),
    named('right', '\x1b[57418u'),
    named('up', '\x1b[57419u'),
    named('down', '\x1b[57420u'),
    named('pageup', '\x1b[57421u'),
    named('pagedown', '\x1b[57422u'),
    named('home', '\x1b[57423u'),
    named('end', '\x1b[57424u'),
    named('insert', '\x1b[57425u'),
    named('delete', '\x1b[57426u'),
  ],
)
check('CSI-u numpad up with modifiers keeps its name', new Feeder().feed('\x1b[57419;2u'), [
  named('up', '\x1b[57419;2u', { shift: true }),
])

// Kitty event types: explicit press/repeat, and release events are dropped
// before dispatch so they can never duplicate a keypress or leak text.
check('Kitty arrow press carries explicit press metadata', new Feeder().feed('\x1b[1;1:1C'), [
  named('right', '\x1b[1;1:1C', { isRepeat: false }),
])
check('Kitty arrow repeat is marked repeat', new Feeder().feed('\x1b[1;1:2C'), [
  named('right', '\x1b[1;1:2C', { isRepeat: true }),
])
check('Kitty arrow release is dropped', new Feeder().feed('\x1b[1;1:3C'), [])
check('Kitty modified arrow repeat keeps modifiers and marks repeat', new Feeder().feed('\x1b[1;5:2D'), [
  named('left', '\x1b[1;5:2D', { ctrl: true, isRepeat: true }),
])
check('Kitty tilde-key repeat is marked repeat', new Feeder().feed('\x1b[5;1:2~'), [
  named('pageup', '\x1b[5;1:2~', { isRepeat: true }),
])
check('Kitty CSI-u press carries explicit press metadata', new Feeder().feed('\x1b[13;1:1u'), [
  ret({ isRepeat: false }, '\x1b[13;1:1u'),
])
check('Kitty CSI-u repeat is marked repeat', new Feeder().feed('\x1b[13;1:2u'), [
  ret({ isRepeat: true }, '\x1b[13;1:2u'),
])
check('Kitty CSI-u release is dropped', new Feeder().feed('\x1b[13;1:3u\x1b[99;5:3u'), [])
check('Kitty release does not affect adjacent text', new Feeder().feed('a\x1b[1;1:3Cb'), [
  char('a'), char('b'),
])
check(
  'Kitty event-type subfield keeps text mapping intact',
  new Feeder().feed('\x1b[97;5:2u'),
  [named('a', '\x1b[97;5:2u', { ctrl: true, isRepeat: true })],
)
// Under Kitty CSI >3u (flags 1|2), default presses omit `:1` (e.g. `\x1b[C`),
// while repeats (`:2`) and releases (`:3`) carry explicit event types. Once
// any Kitty event type has been observed, omitted-`:1` functional/CSI-u
// presses must report `isRepeat: false` so rapid taps are not mistaken for
// repeats, while plain text (`[`/`]`) keeps `isRepeat` undefined.
{
  const f = new Feeder()
  check('legacy arrow before Kitty evidence leaves isRepeat undefined', f.feed('\x1b[C'), [
    named('right', '\x1b[C'),
  ])
  check('Kitty release alone is dropped and enables event-type tracking', f.feed('\x1b[1;1:3C'), [])
  check('subsequent omitted-:1 arrow press reports isRepeat: false', f.feed('\x1b[C'), [
    named('right', '\x1b[C', { isRepeat: false }),
  ])
  check('cross-key omitted-:1 arrow/CSI-u/tilde presses report isRepeat: false',
    f.feed('\x1b[D\x1b[27u\x1b[5~'), [
      named('left', '\x1b[D', { isRepeat: false }),
      escape('\x1b[27u'),
      named('pageup', '\x1b[5~', { isRepeat: false }),
    ].map(item => ({ ...item, isRepeat: false })),
  )
  check('plain text brackets stay untyped under Kitty CSI >3u', f.feed('[]'), [
    text('[]'),
  ])
  check('single plain bracket stays untyped under Kitty CSI >3u', f.feed('['), [
    text('['),
  ])
  check('single closing bracket stays untyped under Kitty CSI >3u', f.feed(']'), [
    text(']'),
  ])
}
{
  const f = new Feeder()
  check('same-chunk press + release + omitted-:1 press marks second press fresh',
    f.feed('\x1b[C\x1b[1;1:3C\x1b[C'), [
      named('right', '\x1b[C'),
      named('right', '\x1b[C', { isRepeat: false }),
    ])
}
// Fragmented Kitty release/repeat CSI split across the 50ms escape flush
// boundary must hold its CSI prefix and never leak trailing bytes as text.
for (const [label, head, tail, expected] of [
  ['fragmented Kitty arrow release after colon', '\x1b[1;1:', '3C', []],
  ['fragmented Kitty arrow release before final byte', '\x1b[1;1:3', 'C', []],
  ['fragmented Kitty CSI-u release after colon', '\x1b[27;1:', '3u', []],
  ['fragmented Kitty arrow repeat after colon', '\x1b[1;1:', '2C', [named('right', '\x1b[1;1:2C', { isRepeat: true })]],
] as const) {
  const f = new Feeder()
  check(`${label}: prefix holds`, f.feed(head), [])
  check(`${label}: 50ms flush keeps prefix buffered`, f.feed(null), [])
  check(`${label}: tail completes cleanly without leaking text`, f.feed(tail), [...expected])
}
{
  const f = new Feeder()
  f.feed('\x1b[1;1:3C') // light kittyEventTypes
  check('active Kitty mode holds numeric CSI prefix across 50ms flush', f.feed('\x1b[1;1'), [])
  check('active Kitty mode flush preserves numeric CSI prefix', f.feed(null), [])
  check('active Kitty mode completes fragmented release cleanly', f.feed(':3C'), [])
  check('active Kitty mode completes fragmented repeat cleanly',
    [...f.feed('\x1b[1;1'), ...f.feed(null), ...f.feed(':2C')],
    [named('right', '\x1b[1;1:2C', { isRepeat: true })])
}
{
  // A stalled/truncated Kitty CSI prefix followed by a new sequence must not
  // wedge the parser.
  const f = new Feeder()
  f.feed('\x1b[1;1:')
  f.feed(null)
  const recovered = f.feed('\x1b[C')
  const last = recovered.at(-1)
  if (last?.kind === 'key' && last.name === 'right') {
    console.log('ok   abandoned Kitty CSI prefix recovers on next sequence')
  } else {
    failures++
    console.log(`FAIL abandoned Kitty CSI prefix recovery\n     actual ${JSON.stringify(recovered)}`)
  }
}

// The CSI-u text mapping turns a key name into `input`. Navigation names must
// stay out of it: a handler that only checks part of the flag set (the agent
// message composer handles left/right/home/end, not up/down/pageup/pagedown/
// insert) inserts any non-empty input into its draft.
function inputOf(seq: string): string {
  const [keys] = parseMultipleKeypresses(
    { mode: 'NORMAL', incomplete: '', pasteBuffer: '' },
    seq,
  )
  const parsed = keys[0]
  if (parsed === undefined || parsed.kind !== 'key') {
    throw new Error(`no key parsed for ${JSON.stringify(seq)}`)
  }
  return new InputEvent(parsed).input
}

function checkText(label: string, seq: string, expected: string): void {
  const actual = inputOf(seq)
  if (actual === expected) {
    console.log(`ok   ${label}`)
    return
  }
  failures++
  console.log(
    `FAIL ${label}\n     expected ${JSON.stringify(expected)}\n     actual   ${JSON.stringify(actual)}`,
  )
}

checkText('CSI-u KP_SEPARATOR still inserts a comma', '\x1b[57416u', ',')
checkText('CSI-u numpad up inserts no text', '\x1b[57419u', '')
checkText('CSI-u numpad left with shift inserts no text', '\x1b[57417;2u', '')
checkText('CSI-u return inserts no text', '\x1b[13u', '')
checkText('CSI-u shift+return inserts no text', '\x1b[13;2u', '')
checkText('CSI-u shift+tab inserts no text', '\x1b[9;2u', '')
checkText('CSI-u shift+backspace inserts no text', '\x1b[127;2u', '')
checkText('modifyOtherKeys shift+return inserts no text', '\x1b[27;2;13~', '')

for (const sequence of ['\x1b\x7f', '\x1b\b', '\x1b[127;3u']) {
  const key = named('backspace', sequence, { meta: true })
  check(`${JSON.stringify(sequence)} is one meta+backspace`, new Feeder().feed(sequence), [key])
  check(`${JSON.stringify(sequence)} keeps adjacent text ordered`, new Feeder().feed(`a${sequence}bc`), [
    char('a'), key, text('bc'),
  ])
  const feeder = new Feeder()
  check(`${JSON.stringify(sequence)} buffers its ESC prefix`, feeder.feed('\x1b'), [])
  check(`${JSON.stringify(sequence)} completes across stdin reads`, feeder.feed(sequence.slice(1) + 'bc'), [
    key, text('bc'),
  ])
}

// --- 2. merged with following text ----------------------------------------

check('ESC CR + text splits into meta+return then text', new Feeder().feed('\x1b\rabc'), [
  ret({ meta: true }, '\x1b\r'),
  text('abc'),
])
check('ESC LF + text splits into meta+return then text', new Feeder().feed('\x1b\nabc'), [
  ret({ meta: true }, '\x1b\n'),
  text('abc'),
])
check('text + ESC CR + text keeps order', new Feeder().feed('a\x1b\rb'), [
  char('a'),
  ret({ meta: true }, '\x1b\r'),
  char('b'),
])
check('CSI-u Shift+Enter + text keeps order', new Feeder().feed('\x1b[13;2uabc'), [
  ret({ shift: true }, '\x1b[13;2u'),
  text('abc'),
])
check('text + DEL Backspace + text keeps order', new Feeder().feed('ab\x7fc'), [
  text('ab'),
  named('backspace', '\x7f'),
  char('c'),
])
check('text + BS Backspace + text keeps order', new Feeder().feed('ab\bc'), [
  text('ab'),
  named('backspace', '\b'),
  char('c'),
])
check('text + Tab + text keeps order', new Feeder().feed('ab\tc'), [
  text('ab'),
  named('tab', '\t'),
  char('c'),
])
check('text + Ctrl+C + text keeps order', new Feeder().feed('ab\x03d'), [
  text('ab'),
  named('c', '\x03', { ctrl: true }),
  char('d'),
])
check('mixed CR stays a piped-line text token', new Feeder().feed('ab\rc'), [
  text('ab\rc'),
])
check('bracketed paste preserves embedded controls', new Feeder().feed('\x1b[200~a\tb\x7fc\x1b[201~'), [
  text('a\tb\x7fc'),
])

// --- 3. chunked delivery ---------------------------------------------------

{
  const f = new Feeder()
  check('lone ESC buffers (no keys yet)', f.feed('\x1b'), [])
  check('CR+text completing a buffered ESC splits correctly', f.feed('\rabc'), [
    ret({ meta: true }, '\x1b\r'),
    text('abc'),
  ])
}
{
  const f = new Feeder()
  f.feed('\x1b')
  const flushed = f.feed(null)
  check('flush of a lone ESC still yields Escape', flushed, [
    { kind: 'key', name: 'escape', shift: false, meta: false, ctrl: false, super: false, seq: '\x1b' },
  ])
  check('Backspace after an ESC timeout remains unmodified', f.feed('\x7f'), [
    named('backspace', '\x7f'),
  ])
}

// --- unrelated regression guards -------------------------------------------

check('plain text passes through as one token', new Feeder().feed('hello'), [text('hello')])
check('double ESC emits the first Escape and buffers the second', (() => {
  const f = new Feeder()
  const first = f.feed('\x1b\x1b')
  const flushed = f.feed(null)
  return [...first, ...flushed]
})(), [escape(), escape()])

// A negotiated Herdr pane forwards macOS Cmd as Kitty's Super modifier.
// Preserve the bit for both supported encodings and a fragmented delivery.
check('Kitty Super+v retains the Super bit', new Feeder().feed('\x1b[118;9u'), [named('v', '\x1b[118;9u', { super: true })])
check('modifyOtherKeys Super+v retains the Super bit', new Feeder().feed('\x1b[27;9;118~'), [named('v', '\x1b[27;9;118~', { super: true })])
{
  const split = new Feeder()
  check('split Kitty Super+v retains the Super bit', [...split.feed('\x1b[118;'), ...split.feed('9u')], [named('v', '\x1b[118;9u', { super: true })])
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed`)
  process.exit(1)
}
console.log('\nall keypress assertions passed')
