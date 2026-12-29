/**
 * Side-panel controller regression (Phase 1, keyboard): drives useSidePanel
 * through REAL stdin key injection (FakeStdin PassThrough + ink raw mode,
 * the repro-ctrlc pattern). A harness component forwards every parsed key
 * to sidePanel.handleKey — exactly Chat's call point — and renders the
 * controller state as a text line; when handleKey returns false the key is
 * counted as "received by chat" (the fall-through contract).
 *
 * Locked behavior:
 *  a. ctrl+b three-state at 120 cols: closed -> open+focus panel ->
 *     close+focus chat -> open+focus panel (panel-focus press closes);
 *     a fresh open session with chat focus -> panel focus (not close).
 *  b. panel-focused keys: arrows and [ ] cycle activePanelId, '2' jumps,
 *     z toggles zoom (chatColumns 81<->64), +/- resize by 4 columns each
 *     way, plain 'x' swallowed (no chat key), ctrl combos (ctrl+l) fall
 *     through to chat; global alt+z zooms from any focus.
 *  e. Esc: a real lone ESC arrives from this ink fork as
 *     {escape:true, meta:true}; the ctrl/meta fall-through guard exempts
 *     escape (meta && escape!==true), so Esc returns focus to chat, and
 *     ctrl+b afterwards re-focuses the panel (three-state intact).
 *  c. 90 cols (splitAvailable=false): ctrl+b returns false, no state move.
 *  d. editorOpen=true at 120 cols: ctrl+b likewise inert.
 * Run: node --import tsx/esm scripts/verify-side-panel-keys.tsx
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_LANG = 'en'

const [{ PassThrough, Writable }, React, { Terminal: XTerm }, ui, { useSidePanel }, prefs, termTest, { registerBuiltinPanels }, { panelStore }] = await Promise.all([
  import('node:stream'),
  import('react'),
  import('@xterm/headless'),
  import('../src/ui.js'),
  import('../src/components/sidePanel/useSidePanel.js'),
  import('../src/tuiDisplayPrefs.js'),
  import('./lib/term-test.mjs'),
  import('../src/components/sidePanel/builtinPanels.js'),
  import('../src/components/sidePanel/PanelStore.js'),
])
const { render, AlternateScreen, Box, Text, useInput } = ui
const { applySidePanelOpen, applySidePanelRatio, setTemporarySidePanelHidden } = prefs
const { settled, sleep, viewportLines } = termTest

// `sidePanel.panels` defaults to `*`, which derives the tab list from the
// registry: register the built-ins the way the app does before any mount
// (otherwise the controller legitimately has no enabled panel).
registerBuiltinPanels()

const COLS = 84
const ROWS = 6

let failed = 0
function check(name: string, ok: boolean, extra = '') {
  console.log((ok ? 'PASS' : 'FAIL') + ': ' + name + (extra ? '  (' + extra + ')' : ''))
  if (!ok) failed += 1
}

// Mutable probes the harness reports on its state line.
let chatKeyCount = 0
let lastHandled = -1 // -1 none yet, 1 handled by panel, 0 fell through
let exposedHandleKey: ((input: string, key: Record<string, boolean | undefined>) => boolean) | undefined
let exposedFocus = ''
let exposedRuntime: ReturnType<typeof useSidePanel>['runtime'] | undefined

function Harness({ columns, fullscreen, editorOpen }: { columns: number; fullscreen: boolean; editorOpen: boolean }): React.ReactNode {
  const sp = useSidePanel({ columns, fullscreen, editorOpen })
  const [, bump] = React.useState(0)
  exposedHandleKey = sp.handleKey
  exposedFocus = sp.focus
  exposedRuntime = sp.runtime
  useInput((input: string, key: { escape?: boolean; leftArrow?: boolean; rightArrow?: boolean; ctrl?: boolean; meta?: boolean }) => {
    // Chat's call point (v2.1 contract): sidePanel.handleKey first; only a
    // false return lets the key reach the chat surface.
    const handled = sp.handleKey(input, key)
    lastHandled = handled ? 1 : 0
    if (!handled) chatKeyCount += 1
    bump(t => t + 1)
  })
  return (
    <Box flexDirection="column" paddingX={1}>
      <Text>{'SP split=' + (sp.split ? 1 : 0) + ' focus=' + sp.focus + ' zoom=' + (sp.zoom ? 1 : 0) + ' active=' + (sp.activePanelId ?? 'none') + ' chat=' + sp.chatColumns + ' avail=' + (sp.splitAvailable ? 1 : 0) + ' handled=' + lastHandled + ' chatKeys=' + chatKeyCount}</Text>
    </Box>
  )
}

class FakeStdout extends Writable {
  columns = COLS
  rows = ROWS
  isTTY = true
  term: import('@xterm/headless').Terminal
  constructor(term: import('@xterm/headless').Terminal) { super(); this.term = term }
  _write(chunk: unknown, _e: BufferEncoding, cb: () => void) { this.term.write(String(chunk), cb) }
}
class FakeStderr extends Writable { isTTY = true; _write(_c: unknown, _e: BufferEncoding, cb: () => void) { cb() } }
class FakeStdin extends PassThrough { isTTY = true; setRawMode() { return this }; ref() { return this }; unref() { return this } }

interface Session {
  stdin: FakeStdin
  state(): string
  close(): Promise<void>
}

async function openSession(columns: number, fullscreen = true, editorOpen = false, preOpen = false): Promise<Session> {
  // Live stores are module-level: reset them so every scenario starts at
  // the default ratio (focus/zoom are component state, fresh per mount;
  // open/ratio persist across mounts within this process).
  applySidePanelOpen(preOpen)
  applySidePanelRatio(0.68)
  chatKeyCount = 0
  lastHandled = -1
  const term = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const stdout = new FakeStdout(term)
  const stdin = new FakeStdin()
  const app = await render(
    <AlternateScreen mouseTracking={false}>
      <Harness columns={columns} fullscreen={fullscreen} editorOpen={editorOpen} />
    </AlternateScreen>,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: new FakeStderr() as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  const session: Session = {
    stdin,
    state() { return viewportLines(term, ROWS).find(l => l.includes('SP ')) ?? '' },
    async close() { await app.unmount() },
  }
  await settled(() => session.state().includes('split='))
  return session
}

async function press(session: Session, bytes: string, expectState: string): Promise<string> {
  session.stdin.write(bytes)
  const ok = await settled(() => session.state().includes(expectState), { timeout: 4000 })
  const state = session.state()
  if (!ok) throw new Error('state never reached ' + JSON.stringify(expectState) + '; last: ' + JSON.stringify(state))
  return state
}

// --- a. ctrl+b three-state at 120 columns --------------------------------
{
  const s = await openSession(120)
  check('a: initial state is closed, chat focus, chat=120', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1'), s.state())
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  check('a: ctrl+b #1 opens and focuses the panel (chat=81)', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=81 avail=1 handled=1'), s.state())
  await press(s, '\x02', 'split=0 focus=chat zoom=0 active=todo chat=120')
  check('a: ctrl+b #2 (panel focused) closes and returns to chat', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1 handled=1'), s.state())
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  check('a: ctrl+b #3 re-opens with panel focus', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=81 avail=1 handled=1'), s.state())
  await s.close()
  // open + focus chat -> ctrl+b moves focus to the panel (not close).
  const s2 = await openSession(120, true, false, true)
  check('a: pre-opened session starts open with chat focus', s2.state().includes('split=1 focus=chat zoom=0 active=todo chat=81'), s2.state())
  await press(s2, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  check('a: ctrl+b with open+chat-focus focuses the panel', s2.state().includes('split=1 focus=panel zoom=0 active=todo chat=81'), s2.state())
  await s2.close()
}

// --- b. panel-focused host keys -------------------------------------------
{
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  await press(s, '\x1b[D', 'active=plugins')
  check('b: leftArrow cycles todo -> plugins (wrap)', s.state().includes('active=plugins'), s.state())
  await press(s, '\x1b[C', 'active=todo')
  check('b: rightArrow cycles back to todo', s.state().includes('active=todo'), s.state())
  await press(s, '[', 'active=plugins')
  check('b: [ cycles backwards', s.state().includes('active=plugins'), s.state())
  await press(s, ']', 'active=todo')
  check('b: ] cycles forwards', s.state().includes('active=todo'), s.state())
  await press(s, '2', 'active=jobs')
  check('b: 2 jumps to the second panel', s.state().includes('active=jobs'), s.state())
  // Resize (ratio store, split stays): the panel-focused '+' WIDENS THE
  // PANEL (nudge -4 → chat 81->77); '-' gives the width back to chat.
  await press(s, '+', 'chat=77')
  check('b: + widens the panel (chat shrinks by 4)', s.state().includes('chat=77'), s.state())
  await press(s, '-', 'chat=81')
  check('b: - returns the width to the chat column', s.state().includes('chat=81'), s.state())
  // Zoom: chat pinned to CHAT_MIN (64) and back.
  await press(s, 'z', 'zoom=1')
  check('b: z zooms (chat=64)', s.state().includes('zoom=1 active=jobs chat=64'), s.state())
  await press(s, 'z', 'zoom=0')
  check('b: z again restores the split (chat=81)', s.state().includes('zoom=0 active=jobs chat=81'), s.state())
  // Plain letter swallowed: handled=1 and the chat counter does not move.
  const before = chatKeyCount
  await press(s, 'x', 'handled=1 chatKeys=' + before)
  check('b: plain x swallowed by the panel (no chat key)', s.state().includes('handled=1') && chatKeyCount === before, s.state() + ' chatKeys=' + chatKeyCount)
  // Ctrl combo falls through to Chat.
  await press(s, '\x0c', 'chatKeys=' + (before + 1))
  check('b: ctrl+l falls through to chat (handled=0, counted)', s.state().includes('handled=0') && chatKeyCount === before + 1, s.state())
  // Global alt+z zoom works from panel focus too (input 'z' + meta).
  await press(s, '\x1bz', 'zoom=1')
  check('b: alt+z (global) toggles zoom from panel focus', s.state().includes('zoom=1 active=jobs chat=64'), s.state())
  await press(s, '\x1bz', 'zoom=0')
  check('b: alt+z toggles zoom back', s.state().includes('zoom=0 active=jobs chat=81'), s.state())
  await s.close()
}

// --- f. a temporary panel's visibility is this run's state ------------------
// `/settings` hides one by moving the session set, never the stored value, so
// the bar's ONE derivation must drop it — and bring it back — on its own.
{
  const id = 'session:act777:scratch'
  const dispose = panelStore.register({ id, title: 'Scratch', icon: '◉', source: 'plugin', component: () => null }, { pluginId: 'session:act777' })
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel')
  // 9 built-ins sit at indices 0..8, so the temporary panel is index 9; press '[' from todo to wrap to it.
  await press(s, '[', 'active=' + id)
  check('f: a registered temporary panel is reachable under *', s.state().includes('active=' + id), s.state())
  setTemporarySidePanelHidden(id, true)
  check('f: hiding it removes it from the bar', await settled(() => s.state().includes('active=todo')), s.state())
  setTemporarySidePanelHidden(id, false)
  // unhiding puts it back at the tail; now at todo, '[' wraps to it again
  await press(s, ']', 'active=jobs')
  await press(s, '1', 'active=todo')
  await press(s, '[', 'active=' + id)
  check('f: unhiding brings it back without a stored id', s.state().includes('active=' + id), s.state())
  await s.close()
  dispose()
}

// --- e. Esc returns focus to chat (real key path) --------------------------
{
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  // e.1 Programmatic: the escape branch itself handles {escape:true}.
  const handledEsc = exposedHandleKey?.('', { escape: true }) ?? null
  await settled(() => exposedFocus === 'chat')
  check('e: handleKey({escape:true}) returns to chat focus (branch works)', handledEsc === true && exposedFocus === 'chat', 'handled=' + String(handledEsc) + ' focus=' + exposedFocus)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  // e.2 Real lone ESC arrives as {escape:true, meta:true} from this ink
  //     fork; the ctrl/meta fall-through guard exempts escape, so the key
  //     is consumed here and focus returns to chat (split stays open).
  await press(s, '\x1b', 'split=1 focus=chat zoom=0 active=todo chat=81')
  check('e: real Esc key returns focus to chat (stays open, handled)', s.state().includes('split=1 focus=chat zoom=0 active=todo chat=81 avail=1 handled=1'), s.state())
  // e.3 Three-state intact: ctrl+b re-focuses the panel, next press closes.
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  check('e: ctrl+b after Esc re-focuses the panel', s.state().includes('split=1 focus=panel zoom=0 active=todo chat=81'), s.state())
  await press(s, '\x02', 'split=0 focus=chat zoom=0 active=todo chat=120')
  check('e: ctrl+b from panel focus closes and returns to chat', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=1 handled=1'), s.state())
  await s.close()
}

// --- c. 90 columns: split unavailable, ctrl+b inert -----------------------
{
  const s = await openSession(90)
  check('c: 90 cols -> splitAvailable=false', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=90 avail=0'), s.state())
  await press(s, '\x02', 'handled=0')
  check('c: ctrl+b returns false (chat would process it)', s.state().includes('handled=0') && chatKeyCount === 1, s.state())
  check('c: state unchanged (still closed, chat focus, chat=90)', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=90'), s.state())
  await s.close()
}

// --- d. editorOpen=true: ctrl+b inert -------------------------------------
{
  const s = await openSession(120, true, true)
  check('d: editorOpen -> splitAvailable=false at 120 cols', s.state().includes('avail=0'), s.state())
  await press(s, '\x02', 'handled=0')
  check('d: ctrl+b returns false with the editor open', s.state().includes('handled=0') && chatKeyCount === 1, s.state())
  check('d: state unchanged', s.state().includes('split=0 focus=chat zoom=0 active=todo chat=120 avail=0'), s.state())
  await s.close()
}

// --- g. auto-repeat never cycles panels; fresh presses still do ------------
{
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  // Kitty event types: explicit press switches once; repeat swallowed even
  // after the page changed.
  s.stdin.write('\x1b[1;1:1C')
  check('g: Kitty fresh arrow press switches one panel', await settled(() => s.state().includes('active=jobs')), s.state())
  s.stdin.write('\x1b[1;1:2C')
  await sleep(150) // 固定窗:探针 — 确认 Kitty 重复键不会触发第二次切页
  check('g: Kitty arrow repeat does not switch again', s.state().includes('active=jobs'), s.state())
  s.stdin.write('\x1b[1;1:3C')
  s.stdin.write('\x1b[1;1:1C')
  check('g: fresh press after release switches immediately',
    await settled(() => s.state().includes('active=agents')), s.state())
  s.stdin.write('\x1b[1;1:2C\x1b[1;1:2C')
  await sleep(150) // 固定窗:探针 — 确认切页后的尾随重复键不会继续切页
  check('g: trailing repeats after a fresh switch stay put', s.state().includes('active=agents'), s.state())
  // Default Kitty CSI >3u omits `:1` on press (`\x1b[C`) and emits `:3` on
  // release: rapid taps must each switch immediately without being swallowed
  // as fallback repeats.
  s.stdin.write('\x1b[C\x1b[1;1:3C')
  check('g: Kitty default omitted-:1 press switches immediately',
    await settled(() => s.state().includes('active=info')), s.state())
  s.stdin.write('\x1b[C\x1b[1;1:3C')
  check('g: rapid Kitty default omitted-:1 tap switches immediately',
    await settled(() => s.state().includes('active=trajectory')), s.state())
  s.stdin.write('\x1b[C\x1b[1;1:2C\x1b[1;1:2C')
  check('g: Kitty default press + repeats switches once',
    await settled(() => s.state().includes('active=workspace')), s.state())
  await sleep(150) // 固定窗:探针 — 确认默认按下的后续重复键不会继续切页
  check('g: Kitty default press trailing repeats stay put', s.state().includes('active=workspace'), s.state())
  await s.close()
}
{
  // A repeat that follows a host switch must be swallowed before the newly
  // active panel can react to it — both under Kitty `:2` and under legacy
  // terminals whose OS initial repeat delay lands in the 120–700ms defer band.
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  let newPanelArrows = 0
  const dispose = exposedRuntime!.registerInput('jobs', (_input, key) => {
    if (key.rightArrow === true) { newPanelArrows += 1; return true }
    return false
  }, true)
  s.stdin.write('\x1b[1;1:1C')
  await settled(() => s.state().includes('active=jobs'))
  s.stdin.write('\x1b[1;1:2C')
  await sleep(120) // 固定窗:探针 — 确认 Kitty 重复键不透传给新面板
  check('g: Kitty held-key repeat is swallowed before the new panel',
    s.state().includes('active=jobs') && newPanelArrows === 0,
    s.state() + ' arrows=' + newPanelArrows)
  dispose()
  await s.close()

  const sLegacy = await openSession(120)
  await press(sLegacy, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  let legacyNewPanelArrows = 0
  const disposeLegacy = exposedRuntime!.registerInput('jobs', (_input, key) => {
    if (key.rightArrow === true) { legacyNewPanelArrows += 1; return true }
    return false
  }, true)
  sLegacy.stdin.write('\x1b[C')
  await settled(() => sLegacy.state().includes('active=jobs'))
  await sleep(250) // 固定窗:墙钟 — 模拟旧终端系统首次自动重复延迟（120–700ms 待确认区）
  sLegacy.stdin.write('\x1b[C')
  await sleep(35) // 固定窗:墙钟 — 模拟系统连续自动重复间隔（≤120ms），取消待确认定时器
  sLegacy.stdin.write('\x1b[C')
  await sleep(150) // 固定窗:探针 — 确认取消后的确认窗不会再向新面板泄漏或切页
  check('g: legacy OS repeat after switch is held back and never leaks into the new panel',
    sLegacy.state().includes('active=jobs') && legacyNewPanelArrows === 0,
    sLegacy.state() + ' arrows=' + legacyNewPanelArrows)
  // A genuine second tap (250ms later, no follow-up repeat within 100ms)
  // confirms and dispatches to the newly active panel instead of cycling past it.
  await sleep(250) // 固定窗:墙钟 — 模拟松开后再次独立按下（进入 120–700ms 待确认区）
  sLegacy.stdin.write('\x1b[C')
  check('g: confirmed legacy second tap dispatches to the new panel',
    await settled(() => legacyNewPanelArrows === 1) && sLegacy.state().includes('active=jobs'),
    sLegacy.state() + ' arrows=' + legacyNewPanelArrows)
  disposeLegacy()
  await sLegacy.close()
}
{
  // Legacy terminals without event types use the host fallback: a same-tick
  // burst cycles once; an ambiguous gap waits for the 100ms confirmation window
  // (canceled if a repeat arrives inside the window), preserves the press
  // timestamp for a third tap, and cancels on unrelated editing/shortcut keys.
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  const handled = [
    exposedHandleKey?.('', { rightArrow: true }) ?? false,
    exposedHandleKey?.('', { rightArrow: true }) ?? false,
    exposedHandleKey?.('', { rightArrow: true }) ?? false,
  ]
  check('g: legacy arrow hold cycles exactly one panel',
    await settled(() => s.state().includes('active=jobs')) && handled.every(Boolean),
    s.state() + ' handled=' + JSON.stringify(handled))
  const brackets = [
    exposedHandleKey?.(']', {}) ?? false,
    exposedHandleKey?.(']', {}) ?? false,
    exposedHandleKey?.(']', {}) ?? false,
  ]
  check('g: legacy ] hold cycles exactly one panel',
    await settled(() => s.state().includes('active=agents')) && brackets.every(Boolean),
    s.state() + ' handled=' + JSON.stringify(brackets))
  // 1) A second event inside the 100ms confirmation window cancels the switch.
  await sleep(250) // 固定窗:墙钟 — 越过 120ms 连发窗进入待确认区
  const deferredCancel = exposedHandleKey?.(']', {}) ?? false
  await sleep(40) // 固定窗:探针 — 确认窗（100ms）内尚未切换
  const stillBeforeCancel = s.state().includes('active=agents')
  exposedHandleKey?.(']', {})
  await sleep(150) // 固定窗:探针 — 确认被取消的待确认切页不会补发
  check('g: repeat arriving inside the 100ms window cancels deferred switch',
    deferredCancel && stillBeforeCancel && s.state().includes('active=agents'),
    s.state())
  // 2) An uncancelled ambiguous press confirms once after 100ms, and a third
  //    tap ~190ms after tap 2 (only ~90ms after confirmation) is NOT swallowed.
  await sleep(250) // 固定窗:墙钟 — 进入待确认区测试未取消的确认切页
  const tap2At = Date.now()
  const deferredConfirm = exposedHandleKey?.(']', {}) ?? false
  await sleep(40) // 固定窗:探针 — 100ms 确认窗到期前仍停在原面板
  const beforeConfirm = s.state().includes('active=agents')
  const confirmed = await settled(() => s.state().includes('active=info'))
  check('g: ambiguous same-key press waits then confirms once',
    deferredConfirm && beforeConfirm && confirmed,
    s.state())
  const elapsedSinceTap2 = Date.now() - tap2At
  if (elapsedSinceTap2 < 190) {
    await sleep(190 - elapsedSinceTap2) // 固定窗:墙钟 — 距第 2 次按键 190ms（距定时器触发仅约 90ms）
  }
  exposedHandleKey?.(']', {})
  check('g: third tap 190ms after tap 2 is not swallowed by confirmation time',
    await settled(() => s.state().includes('active=trajectory')),
    s.state())
  // 3) An editing shortcut (Ctrl+U) cancels a pending deferred switch.
  let canceledByEditor = 0
  const disposeEditor = exposedRuntime!.registerInput('trajectory', (input, key) => {
    if (key.ctrl === true && input === 'u') { canceledByEditor += 1; return true }
    return false
  }, true, true)
  await sleep(250) // 固定窗:墙钟 — 进入待确认区
  exposedHandleKey?.(']', {})
  await sleep(30) // 固定窗:探针 — 确认窗内收到编辑快捷键
  exposedHandleKey?.('u', { ctrl: true })
  await sleep(150) // 固定窗:探针 — 确认编辑快捷键已取消待确认切页
  check('g: editing shortcut cancels a pending deferred switch',
    canceledByEditor === 1 && s.state().includes('active=trajectory'),
    s.state() + ' editor=' + canceledByEditor)
  disposeEditor()
  // 4) Explicit fresh presses bypass the fallback timer and cycle every time,
  //    even when sent back-to-back.
  exposedHandleKey?.('', { rightArrow: true, isRepeat: false })
  exposedHandleKey?.('', { rightArrow: true, isRepeat: false })
  check('g: rapid explicit fresh presses each switch one panel',
    await settled(() => s.state().includes('active=btw')), s.state())
  await s.close()
}
{
  // Same-batch fresh presses must dispatch to the newly active panel via
  // activeIdRef instead of letting the old panel steal or skipping the new one.
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel zoom=0 active=todo chat=81')
  let jobsFreshArrows = 0
  const disposeJobs = exposedRuntime!.registerInput('jobs', (_input, key) => {
    if (key.rightArrow === true) { jobsFreshArrows += 1; return true }
    return false
  }, true)
  exposedHandleKey?.('', { rightArrow: true, isRepeat: false })
  exposedHandleKey?.('', { rightArrow: true, isRepeat: false })
  check('g: same-batch second fresh press dispatches to the newly active panel',
    jobsFreshArrows === 1 && await settled(() => s.state().includes('active=jobs')),
    s.state() + ' jobsArrows=' + jobsFreshArrows)
  disposeJobs()
  await s.close()
}

// Text-editing handlers get modified keys first, only while the panel renders.
{
  const s = await openSession(120)
  await press(s, '\x02', 'split=1 focus=panel')
  let editorKeys = 0
  const dispose = exposedRuntime!.registerInput('todo', (input, key) => {
    if (key.ctrl === true && input === 'u') { editorKeys += 1; return true }
    return false
  }, true, true)
  s.stdin.write('\x15')
  check('editing: Ctrl+U reaches editor without Chat',
    await settled(() => editorKeys === 1 && lastHandled === 1 && chatKeyCount === 0))
  for (const [bytes, count] of [['\x03', 1], ['\x04', 2], ['\x0c', 3]] as const) {
    await press(s, bytes, `chatKeys=${count}`)
    check('editing: interrupt/exit/redraw still reach Chat', chatKeyCount === count && editorKeys === 1)
  }
  dispose()
  const disposeReader = exposedRuntime!.registerInput('todo', () => { editorKeys += 1; return true }, true)
  await press(s, '\x15', 'chatKeys=4')
  check('editing: a non-editor cannot intercept modified keys', editorKeys === 1 && chatKeyCount === 4)
  await press(s, '\x1b[13;9u', 'handled=1')
  check('editing: non-editor Cmd+Enter retains the existing panel route', editorKeys === 2 && chatKeyCount === 4)
  disposeReader()
  const disposeDisabled = exposedRuntime!.registerInput('todo', () => { editorKeys += 1; return true }, false, true)
  await press(s, '\x15', 'chatKeys=5')
  check('editing: a disabled editor cannot intercept modified keys', editorKeys === 2 && chatKeyCount === 5)
  disposeDisabled()
  const disposeHidden = exposedRuntime!.registerInput('todo', () => { editorKeys += 1; return true }, true, true)
  await press(s, '\x02', 'split=0 focus=chat')
  await press(s, '\x15', 'chatKeys=6')
  check('editing: a hidden panel cannot intercept modified keys', editorKeys === 2 && chatKeyCount === 6)
  disposeHidden()
  await s.close()
}

if (failed > 0) {
  console.error('FAILED: ' + failed + ' check(s).')
  process.exit(1)
}
console.log('OK: side-panel keys all checks passed.')
process.exit(0)
