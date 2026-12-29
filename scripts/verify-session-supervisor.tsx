/**
 * verify-session-supervisor — the unified session screen (issue #879).
 *
 * `/resume`, `/agentview` and `/home` are one screen over one runtime now, and
 * the two properties worth a regression are the ones that used to be spread
 * across three implementations and drifted:
 *
 *   1. it is genuinely ONE surface — a workspace rail, the sessions of the
 *      selected workspace, and a live-state cell on every row, with the
 *      current session marked;
 *   2. a session held by ANOTHER TUI terminal is shown as occupied and cannot
 *      be entered: clicking it must NOT reach the channel's resume path, which
 *      is what would interleave two processes into one append-only log;
 *   3. the rail is the ledger and nothing else — no `+` row, because a
 *      workspace joins by being the directory a terminal started in (the
 *      startup attach), not by an in-screen picker.
 *
 * Plus the pure behaviours the screen leans on: the search predicate, and the
 * rail's window math.
 *
 * It also pins the snapshot-then-refresh first paint (issue #987): a mount
 * paints its channel's previous listing instead of a loading placeholder, and
 * the fresh listing corrects it wholesale when it lands. A rejected listing
 * keeps the previous snapshot beside its error notice — only a successful
 * listing ever writes the snapshot, and only the newest reload may (a listing
 * that lands late must not repaint over a newer one).
 *
 * The snapshot is keyed by the CHANNEL, so every case below owns one: a case
 * that wants a carried-over first frame mounts the SAME stub twice, and a case
 * that wants a cold one builds a fresh stub. No case inherits another's rows,
 * and none of them depends on where it sits in this file.
 *
 * A restart is the case that paragraph cannot cover: the in-memory slot is
 * gone, so the first frame comes from the channel's on-disk cache
 * (`cachedSessions()`), synchronously, before the listing promise can answer.
 * Those cases read the PAINTED stream (`saw`), because a placeholder that
 * lived for a single frame is overwritten in the viewport and would read as a
 * pass there. The same section pins what a cache may NOT do: an empty cached
 * listing paints the empty state instead of the placeholder, a rejected
 * listing leaves the painted rows (and the cache) alone, and a superseded
 * answer never rolls the screen back. Before any cache exists the channel can
 * hand over a partial enumeration (the second callback of `listSessions`) so
 * a cold scan stops showing nothing, and a partial answer from a superseded
 * call must not repaint.
 *
 * The source tabs (other coding agents' conversations) are pinned too: the
 * strip renders only when a source has data and degrades by width (subtitle
 * first, then trailing tabs into `+N`, never the active one); a click or
 * Tab / Shift+Tab switches source and clears the query; a source tab groups
 * by directory, filters by title and cwd, and Enter imports then opens the
 * deterministic id — a second Enter opens the existing copy; a conversation
 * whose directory is gone reports it and opens nothing.
 *
 * Renders the real `SessionSupervisor` into an in-memory terminal with a stub
 * channel, then drives it with real stdin bytes (SGR mouse reports).
 *
 * Run: node --import tsx/esm scripts/verify-session-supervisor.tsx
 * Set DSH_TUI_RESUME_CAPTURE to save the rendered Codex cache-plus-progress
 * frame while the complete listing is still pending (for PR screenshots).
 */
process.env.FORCE_COLOR = '3'
process.env.DSH_TUI_THEME = 'dark'
process.env.DSH_TUI_LANG = 'en'

import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import React from 'react'
import xterm from '@xterm/headless'
import fakeHome from './lib/fake-home.mjs'
import { findText, settled, sleep, viewportLines, writeParsed } from './lib/term-test.mjs'

const sandbox = mkdtempSync(join(tmpdir(), 'dsh-sup-'))
process.once('exit', () => {
  for (const dir of [sandbox, fakeHome]) rmSync(dir, { recursive: true, force: true })
})

const { Terminal: XTerm } = xterm
const [
  { render, ThemeProvider, AlternateScreen },
  { SessionSupervisor, sessionMatchesQuery, railWindowTop },
  { layoutSourceTabs },
  { groupForeignRows, foreignRowMatchesQuery, FOREIGN_UNKNOWN_GROUP },
  { wrapPathWidth },
  // The REAL persistent listing cache, so one case can put actual bytes under
  // this run's fake home and prove the screen paints them.
  { beginListingSnapshot, readListingSnapshot },
  { getTooltipSnapshot },
  { HomeWorkspaceRow },
  { renderToScreen, scanPositions },
  { setLang },
] = await Promise.all([
  import('../src/ui.js'),
  import('../src/screens/SessionSupervisor.js'),
  import('../src/components/sessions/SourceTabs.js'),
  import('../src/screens/sessionSupervisor/useForeignSessions.js'),
  import('../src/sessions/format.js'),
  import('../src/dsh-adapter/sessions/snapshot.js'),
  import('../src/components/Tooltip.js'),
  import('../src/components/workspaces/HomeWorkspaceRow.js'),
  import('../src/ink/render-to-screen.js'),
  import('../src/i18n.js'),
])

let failures = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) console.log(`ok   ${name}`)
  else {
    failures++
    console.error(`FAIL ${name}${detail === '' ? '' : `\n      ${detail}`}`)
  }
}

// Render the shared row at real rail widths: counts and the missing marker
// must survive even when long labels or the history prefix consume the name.
for (const lang of ['en', 'zh'] as const) {
  setLang(lang)
  for (const width of [25, 27, 36]) {
    for (const present of [true, false]) {
      for (const historyOnly of [true, false]) {
        for (const title of ['work', 'very-long-project-name', '工作项目很长']) {
          for (const count of [0, 1234]) {
            const row = renderToScreen(<HomeWorkspaceRow title={title} sessionCount={count} historyOnly={historyOnly} present={present} selected focused={false} width={width} />, width)
            const has = (text: string): boolean => scanPositions(row.screen, text).length > 0
            const label = `${lang} ${width} ${present ? 'present' : 'missing'} ${historyOnly ? 'history' : 'registered'} ${title} ${count}`
            check(`${label}: single line keeps selection and count`, row.height === 1 && has('▣') && has(String(count)))
            if (!present) check(`${label}: missing marker remains visible`, has(lang === 'en' ? 'gone' : '缺失'))
            if (historyOnly) check(`${label}: history marker and name remain visible`, has(lang === 'en' ? 'Hist' : '历史') && has(title[0]!))
            else check(`${label}: project name remains visible`, has(title === 'work' ? 'work' : title[0]!))
          }
        }
      }
    }
  }
  const extreme = renderToScreen(<HomeWorkspaceRow title="work" sessionCount={1_000_000_000_000_000} present={false} selected focused={false} width={25} />, 25)
  check(`${lang}: unusually large count keeps a compact warning`, extreme.height === 1 && scanPositions(extreme.screen, '!').length > 0 && scanPositions(extreme.screen, '1000000000000000').length > 0)
}
setLang('en')

const COLS = 120
const ROWS = 28
/** Workspaces in the long-rail case: comfortably more than the rail can show. */
const RAIL_ENTRIES = 24

class FakeStdout extends Writable {
  isTTY = true
  /**
   * Every chunk ever handed to the terminal, in order — what was PAINTED, not
   * what the composed screen happens to show now. A single frame of
   * placeholder text is overwritten by the next frame and is therefore
   * invisible in the viewport, so "the cache was never awaited" can only be
   * asserted here.
   */
  readonly painted: string[] = []
  constructor(private readonly terminal: InstanceType<typeof XTerm>) { super() }
  get columns(): number { return this.terminal.cols }
  get rows(): number { return this.terminal.rows }
  _write(chunk: unknown, _encoding: BufferEncoding, callback: () => void): void {
    this.painted.push(String(chunk))
    this.terminal.write(String(chunk), callback)
  }
}
class FakeStderr extends Writable {
  isTTY = true
  _write(_c: unknown, _e: BufferEncoding, callback: () => void): void { callback() }
}
class FakeStdin extends PassThrough {
  isTTY = true
  setRawMode(): this { return this }
  override ref(): this { return this }
  override unref(): this { return this }
}

/** The directory an unregistered-only listing falls back to; never created. */
const GHOST_DIR = join(sandbox, 'dsh-tui-supervisor-ghost')
const alphaDir = join(sandbox, 'alpha')
mkdirSync(alphaDir)
// A SECOND workspace that sorts BEFORE the terminal's own directory. It exists
// so "the rail opens on the workspace this terminal is in" is provable: a
// first-entry default would select Beta and the pane header would name it.
const betaDir = join(sandbox, 'beta')
mkdirSync(betaDir)

const now = Date.now()
const session = (over: Record<string, unknown>): never => ({
  id: 's',
  kind: { kind: 'root' },
  title: { text: 'a session', source: 'prompt' },
  cwd: alphaDir,
  createdAt: now - 60_000,
  updatedAt: now - 30_000,
  bytes: 2048,
  hasPrompt: true,
  agentPreset: 'standard',
  model: 'deepseek-flash',
  label: undefined,
  branch: 'main',
  childCount: 0,
  ...over,
}) as never

const registry = [
  // Beta first, on purpose: the ledger's order must not decide the selection.
  { id: 'w-beta', path: betaDir, title: 'Beta', present: true, sessionCount: 0 },
  { id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 },
  // A workspace that exists ONLY in the ledger: no session ever ran in it. It
  // is the control for "sessions are matched by directory", and it makes the
  // registry longer than the set of directories the listing knows about.
  { id: 'w-empty', path: join(sandbox, 'gamma'), title: 'Gamma', present: true, sessionCount: 0 },
]
const sessions = [
  session({ id: 'free-one', title: { text: 'free session', source: 'prompt' }, updatedAt: now - 1_000 }),
  session({ id: 'held-one', title: { text: 'held session', source: 'prompt' }, updatedAt: now - 2_000 }),
  session({ id: 'live-one', title: { text: 'live session', source: 'prompt' }, updatedAt: now - 3_000 }),
]

/**
 * A pid that is certainly alive so the ledger's liveness witness passes; the
 * screen must only report it. `process.ppid` is a running process on every
 * platform (pid 1 is not guaranteed to exist on Windows).
 */
const FOREIGN_PID = process.ppid
/** The session another terminal has mounted, seeded into the REAL ledger. */
const HELD_SESSION_ID = 'held-one'

// Seed the cross-process ledger the screen reads for itself. It is a FILE in
// `~/.dsh-tui` (fake-home pinned HOME before any lib import), so the regression
// proves the live path — the screen reads the ledger on its own pulse — rather
// than an injected occupancy callback that could hide a stale-snapshot bug.
{
  const dataDir = join(fakeHome, '.dsh-tui')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(
    join(dataDir, 'session-mounts.json'),
    JSON.stringify({
      version: 1,
      owners: [{
        pid: FOREIGN_PID,
        startedAt: Date.now(),
        sessionIds: [HELD_SESSION_ID],
      }],
    }, null, 2),
    'utf8',
  )
}

const calls: string[] = []
const channel = {
  version: 0,
  cwd: alphaDir,
  working: false,
  agentId: 'live-one',
  listWorkspaceRegistry: async () => registry,
  listSessions: async () => sessions,
  // Deliberately NO `cachedSessions`: this fixture is the older host, whose
  // rows live in the hook's in-memory slot — the path the main body below
  // drives with real keystrokes and mouse reports. A stub that answered
  // `undefined` from the method would clear that slot on every mount.
  resumeTo: async (id: string) => {
    calls.push(`resumeTo:${id}`)
    return { ok: true }
  },
  switchWorkspace: async (target: { cwd: string }) => {
    calls.push(`switchWorkspace:${target.cwd}`)
    return true
  },
  resolveWorkspace: async (reference: string) => ({ cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }),
  stopBackgroundAgent: async (id: string) => {
    calls.push(`stop:${id}`)
    return true
  },
  notify: (text: string) => { calls.push(`notify:${text}`) },
  subscribe: () => () => {},
} as never

const liveState = {
  'live-one': { status: 'working' as const, live: true, current: true, summary: 'doing work' },
  'claude-current': { status: 'idle' as const, live: true, current: true, summary: '' },
}

/**
 * The persistent listing cache a stub channel reads through
 * `cachedSessions()`.
 *
 * A mutable cell rather than a plain array because it stands in for the FILE:
 * two stubs sharing one cell are two processes over the same store, and a stub
 * that lists successfully writes the cell the way the channel writes the file.
 * `undefined` rows model an install that has never written one.
 */
interface CacheCell {
  rows: readonly unknown[] | undefined
}

/** A cache cell holding `rows`, as a previous process left it. */
function cacheCell(rows?: readonly unknown[]): CacheCell {
  return { rows }
}

/**
 * A cell that reads through to a REAL snapshot file instead of holding rows.
 *
 * Every access re-reads, so a stub built over it is scoped by what is on disk —
 * never by a previous mount of this screen. The setter is inert on purpose: the
 * stub models a channel write by assigning the cell, and for a real file the
 * writer is `beginListingSnapshot`, not the model.
 * @param read - Reads the rows a fresh channel would be scoped by.
 * @returns The cell a stub's `cachedSessions()` answers from.
 */
function diskCacheCell(read: () => readonly unknown[] | undefined): CacheCell {
  return {
    get rows(): readonly unknown[] | undefined { return read() },
    set rows(_rows: readonly unknown[] | undefined) { /* the file owns the rows; see above */ },
  }
}

/** What one stub channel answers with, and how its reads fail. */
interface StubChannelConfig {
  readonly registry: readonly unknown[]
  readonly cwd: string
  /** Simulate a successful host registry removal without touching user data. */
  readonly removeWorkspace?: (path: string) => boolean
  /** Rows the listing answers with; the shared stub listing by default. */
  readonly sessions?: readonly unknown[]
  /** True when the registry read itself fails (service missing / throwing). */
  readonly registryRejects?: boolean
  readonly registryAbsent?: boolean
  /** What the host's open path reports; defaults to a successful mount. */
  readonly openResult?: { ok: true } | { ok: false; reason: 'failed'; error: string } | { ok: false; reason: 'cancelled' }
  /** Terminal width for this screen; {@link COLS} by default. */
  readonly cols?: number
  /** Exercise the normal screen buffer as well as fullscreen. */
  readonly inline?: boolean
  /** Native backends derive workspace groups without the DSH ledger. */
  readonly backendId?: 'claude' | 'codex'
  /**
   * The persistent cache this channel reads.
   *
   * Omitting it omits the `cachedSessions` METHOD as well, and that is not a
   * detail of the fixture: the hook re-scopes its in-memory slot from that
   * read on EVERY mount, so a stub that had the method and answered
   * `undefined` would clear the slot the reopen cases carry their rows in.
   * A host older than the cache read is exactly a channel without it.
   */
  readonly cache?: CacheCell
  /** Foreign sources the channel's facade answers with; absent = no facade. */
  readonly foreign?: ForeignStubConfig
  /** Stored-session deletion behaviour; receives the channel's callback options. */
  readonly deleteSession?: (id: string, options?: { onError?: (message: string) => void }) => Promise<boolean>
}

/** What the stub's foreign-session facade answers with. */
interface ForeignStubConfig {
  readonly sources: readonly { agentId: string; label: string }[]
  readonly rows: Readonly<Record<string, readonly ForeignRowFixture[]>>
  /** Held unresolved to keep an import in flight (the import-after-close case). */
  importGate?: Promise<void>
}

interface ForeignRowFixture {
  readonly agentId: string
  readonly key: string
  readonly title: string
  readonly cwd: string
  readonly updatedAt: number
}

/** How the NEXT listing call behaves; a case swaps it between mounts. */
interface ListingPlan {
  /** Held unresolved to keep the listing in flight (the snapshot cases). */
  readonly defer?: Promise<void>
  /** Reject instead of answering — a channel listing rejection. */
  readonly reject?: boolean
  /** Rows to answer with; the shared stub listing by default. */
  readonly sessions?: readonly unknown[]
}

/**
 * One stub channel: its own identity, its own call log, its own listing plan.
 *
 * The screen's snapshot is keyed by the channel, so a case controls its first
 * frame by building a fresh channel (a cold screen) or by mounting the same
 * one twice (rows carried over) — never by another case's leftovers.
 */
interface StubChannel {
  /** Passed as the screen's channel; `never` so the JSX site needs no cast. */
  channel: never
  readonly calls: string[]
  /** Behaviour of the next listing call. */
  plan: ListingPlan
  /** Listings that finished, resolved or rejected: the deterministic "the
   *  held-back answer really landed" signal, instead of a fixed sleep. */
  landed: number
  readonly config: StubChannelConfig
  enrich?: (row: never) => void
  /** The progress callback of the newest listing call, when the screen asked
   *  for one (`listSessions(onEnriched, onPartial)`). */
  onPartial?: (rows: readonly unknown[]) => void
}

/** Build one stub channel over the shared fixtures. */
function makeChannel(config: StubChannelConfig): StubChannel {
  const calls: string[] = []
  const stub: StubChannel = { channel: undefined as never, calls, plan: {}, landed: 0, config }
  /**
   * This stub's own listing generation, mirroring the real channel: the
   * backend keeps exactly this guard (`channel/session-metadata.ts`), so a
   * superseded listing never publishes to the cache it writes either.
   */
  let listingGeneration = 0
  stub.channel = {
    version: 0,
    cwd: config.cwd,
    working: false,
    agentId: 'live-one',
    ...(config.backendId === undefined ? {} : {
      backendCapabilities: { backendId: config.backendId, backendLabel: config.backendId, commands: [] },
    }),
    ...(config.registryAbsent === true ? {} : {
      listWorkspaceRegistry: async () => {
        if (config.registryRejects === true) throw new Error('workspace service unavailable')
        return config.registry
      },
    }),
    ...(config.cache === undefined ? {} : {
      // Synchronous by contract: the screen paints its first frame from this,
      // before any listing promise can resolve. See StubChannelConfig.cache
      // for why the method exists only when a cache was configured.
      cachedSessions: () => config.cache?.rows,
    }),
    listSessions: async (
      onEnriched?: (row: never) => void,
      onPartial?: (rows: readonly unknown[]) => void,
    ) => {
      const generation = ++listingGeneration
      stub.enrich = onEnriched
      stub.onPartial = onPartial
      // Read per call, not per channel: a case swaps the plan between mounts.
      const plan = stub.plan
      if (plan.reject === true) {
        stub.landed++
        throw new Error('session listing rejected')
      }
      if (plan.defer !== undefined) await plan.defer
      stub.landed++
      const answered = plan.sessions ?? config.sessions ?? sessions
      // Only a successful listing writes the persistent cache, and only while
      // it is still the newest one — a late answer is not the store's state.
      if (config.cache !== undefined && generation === listingGeneration) config.cache.rows = answered
      return answered
    },
    resumeTo: async (id: string) => {
      calls.push(`resumeTo:${id}`)
      return { ok: true }
    },
    ...(config.foreign === undefined ? {} : foreignFacade(config.foreign, calls)),
    ...(config.deleteSession === undefined ? {} : {
      deleteSession: async (id: string, options?: { onError?: (message: string) => void }) => {
        calls.push(`delete:${id}`)
        return config.deleteSession!(id, options)
      },
    }),
    switchWorkspace: async () => true,
    resolveWorkspace: async (reference: string) => {
      calls.push(`resolveWorkspace:${reference}`)
      return { cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }
    },
    stopBackgroundAgent: async () => true,
    removeWorkspace: async (path: string) => {
      calls.push(`removeWorkspace:${path}`)
      return config.removeWorkspace?.(path) ?? false
    },
    notify: () => {},
    subscribe: () => () => {},
  } as never
  return stub
}

/**
 * The foreign-session facade over fixtures. Import mimics the real importer's
 * contract: a missing directory refuses, the first import creates, a repeat
 * finds the copy; the id is derived from the source key, never random.
 */
function foreignFacade(config: ForeignStubConfig, calls: string[]): Record<string, unknown> {
  const imported = new Set<string>()
  const rowsOf = (agentId: string): readonly ForeignRowFixture[] => config.rows[agentId] ?? []
  return {
    listForeignSources: async () => {
      calls.push('probe')
      return config.sources
    },
    // Rows stream as the scan finds them, then the whole list resolves.
    listForeignSessions: async (agentId: string, onRow?: (row: ForeignRowFixture) => void) => {
      calls.push(`scan:${agentId}`)
      for (const row of rowsOf(agentId)) onRow?.(row)
      return rowsOf(agentId)
    },
    importForeignSession: async (agentId: string, key: string) => {
      calls.push(`import:${agentId}:${key}`)
      if (config.importGate !== undefined) await config.importGate
      const row = rowsOf(agentId).find(candidate => candidate.key === key)
      if (row === undefined) return { kind: 'failed', reason: 'missing' }
      if (row.cwd !== '' && !existsSync(row.cwd)) return { kind: 'cwd-missing', cwd: row.cwd }
      const sessionId = `foreign-${row.key}`
      const created = !imported.has(sessionId)
      imported.add(sessionId)
      calls.push(`${created ? 'created' : 'existing'}:${sessionId}`)
      return { kind: 'ready', sessionId, created }
    },
  }
}

/** A mounted screen over one stub channel. */
interface SupervisorScreen {
  write: (data: string) => void
  lines: () => string[]
  /** Physical terminal caret, independent of the painted focus marker. */
  cursor: () => { col: number; row: number; visible: boolean }
  /** Read a display cell without treating CJK text offsets as columns. */
  cell: (col: number, row: number) => string
  /** Real mouse motion, acknowledged by the row's hover background. */
  hover: (needle: string) => Promise<boolean>
  /** One real SGR click on the first occurrence of `needle`. */
  click: (needle: string) => Promise<void>
  /** One real SGR right click on the first occurrence of `needle`. */
  rightClick: (needle: string) => Promise<void>
  /**
   * True when `text` was written to the terminal at ANY point, even when a
   * later frame erased it again. `lines()` reads the final composition, so a
   * placeholder that lived for one frame is invisible there.
   */
  saw: (text: string) => boolean
  calls: readonly string[]
  close: () => void
}

/**
 * One screen over one stub channel, on its own terminal: each case's frame
 * stays independent (a shared window would carry the previous case's rows into
 * the next), including the cases whose assertions need a different registry
 * (an empty one, and one longer than the rail can show).
 *
 * Mounting the SAME stub twice is what a reopen of one channel looks like.
 */
async function mountSupervisor(target: StubChannel): Promise<SupervisorScreen> {
  const screen = new XTerm({ cols: target.config.cols ?? COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
  const out = new FakeStdout(screen)
  const input = new FakeStdin()
  let cursorVisible = true
  for (const [final, visible] of [['h', true], ['l', false]] as const) {
    screen.parser.registerCsiHandler({ prefix: '?', final }, params => {
      if (params.includes(25)) cursorVisible = visible
      return false
    })
  }
  const ScreenMode = target.config.inline ? React.Fragment : AlternateScreen
  const app = await render(
    <ThemeProvider theme="dark">
      <ScreenMode>
        <SessionSupervisor
          channel={target.channel}
          home={sandbox}
          onClose={() => {}}
          onOpenSession={async (id) => {
            // Same path Chat.tsx wires: the screen hands the row's id to the
            // channel, which is where "did Enter open the RIGHT row" is
            // observable.
            await (target.channel as unknown as { resumeTo(id: string): Promise<{ ok: boolean }> }).resumeTo(id)
            return target.config.openResult ?? { ok: true }
          }}
          onNewSession={async () => true}
          onStopSession={async () => true}
          approval={null}
          onApprove={() => {}}
          liveStateOf={(id) => liveState[id as keyof typeof liveState]}
        />
      </ScreenMode>
    </ThemeProvider>,
    {
      stdin: input as never,
      stdout: out as never,
      stderr: new FakeStderr() as never,
      exitOnCtrlC: false,
      patchConsole: false,
    },
  )
  return {
    write: (data: string) => { input.write(data) },
    lines: () => viewportLines(screen),
    cursor: () => ({ col: screen.buffer.active.cursorX, row: screen.buffer.active.cursorY, visible: cursorVisible }),
    cell: (col, row) => screen.buffer.active.getLine(screen.buffer.active.baseY + row)?.getCell(col)?.getChars() ?? '',
    hover: async (needle) => {
      await settled(() => findText(screen, needle) !== null)
      const found = findText(screen, needle)
      if (found === null) throw new Error(`text not found: ${needle}`)
      const background = () => screen.buffer.active.getLine(screen.buffer.active.baseY + found.row)?.getCell(found.col)?.getBgColor()
      const before = background()
      input.write(`\u001b[<35;${found.col + 1};${found.row + 1}M`)
      return settled(() => background() !== before)
    },
    click: async (needle: string) => {
      await settled(() => findText(screen, needle) !== null)
      const found = findText(screen, needle)
      if (found === null) throw new Error(`text not found: ${needle}`)
      input.write(`\u001b[<0;${found.col + 1};${found.row + 1}M\u001b[<0;${found.col + 1};${found.row + 1}m`)
      await sleep(120) // 固定窗:pacing 输入泵需要一轮事件循环把点击交给解析器
    },
    rightClick: async (needle: string) => {
      await settled(() => findText(screen, needle) !== null)
      const found = findText(screen, needle)
      if (found === null) throw new Error(`text not found: ${needle}`)
      input.write(`\u001b[<2;${found.col + 1};${found.row + 1}M\u001b[<2;${found.col + 1};${found.row + 1}m`)
      await sleep(120) // 固定窗:pacing 输入泵需要一轮事件循环把右键交给解析器
    },
    saw: (text: string) => out.painted.join('').includes(text),
    calls: target.calls,
    close: () => { app.unmount() },
  }
}

/** A screen over a channel of its own, for the cases that mount once. */
async function openSupervisor(config: StubChannelConfig): Promise<SupervisorScreen> {
  return mountSupervisor(makeChannel(config))
}

// A real SGR first-click can arrive after the rail is painted and before
// React flushes its passive effects. Exercise that ordering on every run.
{
  const { useSessionSupervisor } = await import('../src/screens/sessionSupervisor/useSessionSupervisor.js')
  const groupA = session({ id: 'early-a', cwd: alphaDir })
  const groupB = session({ id: 'early-b', cwd: betaDir })
  const target = makeChannel({ registry: [], cwd: betaDir, backendId: 'claude', sessions: [groupA, groupB] })
  let latest: ReturnType<typeof useSessionSupervisor> | undefined
  let picked = false
  function FirstPick(): null {
    const model = useSessionSupervisor({ channel: target.channel, home: sandbox, columns: COLS, rows: ROWS,
      onOpenSession: async () => ({ ok: true }), onNewSession: async () => true,
      onStopSession: async () => true, liveStateOf: () => undefined })
    React.useLayoutEffect(() => {
      const index = model.railEntries.findIndex(entry => entry.path === alphaDir)
      if (picked || index < 0) return
      picked = true
      model.railRef.current = index
      model.setRailFocus(index)
      model.selectEntry(model.railEntries[index]!)
    })
    React.useEffect(() => { latest = model })
    return null
  }
  const screen = new XTerm({ cols: COLS, rows: ROWS })
  const app = await render(<React.StrictMode><FirstPick /></React.StrictMode>, {
    stdin: new FakeStdin() as never, stdout: new FakeStdout(screen) as never,
    stderr: new FakeStderr() as never, exitOnCtrlC: false, patchConsole: false,
  })
  try {
    check('a first-commit pick keeps its group, focused rail row and session', await settled(() => picked
      && latest?.selected?.path === alphaDir && latest.railEntries[latest.railFocus]?.path === alphaDir
      && latest.visibleSessions.some(row => row.id === 'early-a')))
    target.plan = { sessions: [groupB] }
    await latest?.reload()
    check('removing the picked group restores the remaining workspace and its cursor', await settled(() =>
      latest?.railEntries.length === 1 && latest.selected?.path === betaDir
      && latest.railEntries[latest.railFocus]?.path === betaDir && latest.visibleSessions.some(row => row.id === 'early-b')))
  } finally { app.unmount() }
}

console.log('native caret follows workspace, session and live filter focus')
for (const inline of [false, true]) {
  for (const cols of [120, 36]) {
    const app = await openSupervisor({ registry: registry.map(entry => ({ ...entry, title: `${entry.title} 工作区` })), cwd: alphaDir, cols, inline })
    const markerAt = (title: string): boolean => {
      const cursor = app.cursor()
      const line = app.lines()[cursor.row] ?? ''
      return cursor.visible && line.includes(title) && app.cell(cursor.col, cursor.row) === '❯'
    }
    const searchAt = (query: string, cells: number): boolean => {
      const cursor = app.cursor()
      const line = app.lines()[cursor.row] ?? ''
      const prefix = line.indexOf(`/ ${query}`)
      return cursor.visible && prefix >= 0 && app.cell(cursor.col - 2 - cells, cursor.row) === '/'
    }
    const label = `${inline ? 'inline' : 'fullscreen'} ${cols} cols`
    try {
      check(`${label}: opening parks the native caret on the focused session`, await settled(() => markerAt('free session')))
      if (cols === 120) {
        app.write('\u001b[D')
        check(`${label}: left hands the caret to the selected workspace`, await settled(() => markerAt('Alpha')))
        app.write('free')
        check(`${label}: typing from the rail hands the caret to the live filter`, await settled(() => searchAt('free', 4)))
        app.write('\u001b[D')
        check(`${label}: navigating away from the filter restores the rail caret`, await settled(() => markerAt('Alpha')))
        app.write('\u001b')
        await settled(() => app.lines().some(line => line.includes('live session')))
      } else {
        app.write('\u001b[D')
        check(`${label}: a hidden rail falls back to the visible filter caret`, await settled(() => searchAt('', 0)))
      }
      app.write('\u001b[C')
      await settled(() => markerAt('free session'))
      for (let step = 0; step < sessions.length && !markerAt('+ New session'); step++) {
        const previous = app.cursor().row
        app.write('\u001b[A')
        await settled(() => app.cursor().row !== previous)
      }
      check(`${label}: the new-session card owns the same list caret`, await settled(() => markerAt('+ New session')))
      app.write('\u001b[B')
      check(`${label}: down moves the native caret to a session row`, await settled(() => markerAt('free session') || markerAt('live session')))
      app.write('中')
      check(`${label}: the search caret counts CJK display cells`, await settled(() => searchAt('中', 2)))
      app.write('\u007f')
      await settled(() => app.lines().some(line => line.includes('live session')))
      app.write('\u001b[C')
      check(`${label}: list navigation returns the native caret from search`, await settled(() => markerAt('live session')))
      if (!inline) {
        // SGR mouse hit-testing is enabled in fullscreen; inline uses keys.
        await app.click('Type to search sessions')
        check(`${label}: clicking the filter claims its native caret`, await settled(() => searchAt('', 0)))
      }
    } finally { app.close() }
  }
}

console.log('pane changes preserve selection; workspace changes choose their newest session')
const workspaceRows = [
  session({ id: 'a-latest', title: { text: 'a latest', source: 'prompt' }, updatedAt: now - 1_000 }),
  session({ id: 'a-older', title: { text: 'a older', source: 'prompt' }, updatedAt: now - 2_000 }),
  session({ id: 'b-latest', cwd: betaDir, title: { text: 'b latest', source: 'prompt' }, updatedAt: now - 500 }),
  session({ id: 'b-older', cwd: betaDir, title: { text: 'b older', source: 'prompt' }, updatedAt: now - 3_000 }),
]
for (const backendId of [undefined, 'claude', 'codex'] as const) {
  const label = backendId ?? 'dsh'
  const app = await openSupervisor({ registry, cwd: alphaDir, sessions: workspaceRows, backendId })
  const focused = (title: string): boolean => app.lines().some(line => line.includes(title) && line.includes('❯'))
  const railFocused = (): boolean => app.lines().some(line => /❯\s+[▣▢]/u.test(line))
  try {
    check(`${label}: opening selects the latest session`, await settled(() => focused('a latest')))
    check(`${label}: mouse motion reaches another session row`, await app.hover('a older'))
    check(`${label}: mouse motion leaves the initial latest selection intact`, focused('a latest'))
    app.write('\u001b[B')
    await settled(() => focused('a older'))
    app.write('\u001b[D')
    await settled(railFocused)
    app.write('\u001b[C')
    check(`${label}: left/right returns to the selected session`, await settled(() => focused('a older')))
    if (backendId === undefined) {
      await app.click('▣ Alpha')
      app.write('\u001b[C')
      check('reselecting the same workspace retains its session selection', await settled(() => focused('a older')))
    }
    app.write('\u001b[D')
    await settled(railFocused)
    app.write(backendId === undefined ? '\u001b[A' : '\u001b[B')
    await settled(() => app.lines().some(line => line.includes('b latest')))
    app.write('\u001b[C')
    check(`${label}: another workspace defaults to its latest session`, await settled(() => focused('b latest')))
    app.write('\u001b[B')
    await settled(() => focused('b older'))
    app.write('\u001b[D')
    await settled(railFocused)
    app.write(backendId === undefined ? '\u001b[B' : '\u001b[A')
    await settled(() => app.lines().some(line => line.includes('a latest')))
    app.write('\u001b[C')
    check(`${label}: returning to a workspace resets to latest instead of remembering its old selection`, await settled(() => focused('a latest')))
    app.write('\u001b[A')
    await settled(() => focused('+ New session'))
    app.write('\u001b[D')
    await settled(railFocused)
    app.write('\u001b[C')
    check(`${label}: an explicitly selected new-session card also survives a pane round trip`, await settled(() => focused('+ New session')))
  } finally { app.close() }
}

// ── snapshot-then-refresh (issue #987) ─────────────────────────────────────
//
// What a mount paints BEFORE the fresh listing lands. The snapshot lives on
// the channel, so every case below owns one: a case that wants rows carried
// over mounts the SAME stub twice, and a case that wants a cold screen builds
// a fresh stub. Nothing here depends on the order of these blocks.

/** The loading placeholder the pane shows while the listing is in flight (i18n en). */
const LOADING_PLACEHOLDER = 'Loading sessions…'

/** A gate this test opens by hand, to hold one listing in flight. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

console.log('an idle empty workspace follows refreshed defaults until the user selects a row')
{
  const target = makeChannel({ registry, cwd: alphaDir, sessions: workspaceRows.filter(row => (row as { cwd: string }).cwd === alphaDir) })
  const app = await mountSupervisor(target)
  const focused = (title: string): boolean => app.lines().some(line => line.includes(title) && line.includes('❯'))
  const later = session({ id: 'b-later', cwd: betaDir, title: { text: 'b later', source: 'prompt' }, updatedAt: now + 1_000 })
  const newest = session({ id: 'b-newest', cwd: betaDir, title: { text: 'b newest', source: 'prompt' }, updatedAt: now + 2_000 })
  try {
    await settled(() => target.landed === 1 && focused('a latest'))
    app.write('\u001b[D')
    await settled(() => app.lines().some(line => /❯\s+▣ Alpha/u.test(line)))
    app.write('\u001b[A')
    await settled(() => app.lines().some(line => line.includes('Sessions in Beta')))
    app.write('\u001b[C')
    await settled(() => focused('+ New session'))

    target.plan = { sessions: workspaceRows }
    app.write('\u000c')
    await settled(() => target.landed === 2 && app.lines().some(line => line.includes('b latest')))
    check('an idle empty workspace picks the newest session after Ctrl+L', await settled(() => focused('b latest')), app.lines().join('\n'))
    target.plan = { sessions: [...workspaceRows, later] }
    app.write('\u000c')
    await settled(() => target.landed === 3 && app.lines().some(line => line.includes('b later')))
    check('refresh continues following the default without an explicit row choice', await settled(() => focused('b later')))
    app.write('\r')
    check('Enter opens the refreshed default instead of creating a session', await settled(() => app.calls.includes('resumeTo:b-later')))

    app.write('\u001b[B')
    await settled(() => focused('b latest'))
    target.plan = { sessions: [...workspaceRows, later, newest] }
    app.write('\u000c')
    await settled(() => target.landed === 4 && app.lines().some(line => line.includes('b newest')))
    check('refresh preserves an explicitly selected session', await settled(() => focused('b latest')))

    for (let step = 0; step < workspaceRows.length && !focused('+ New session'); step++) {
      const before = app.lines().findIndex(line => line.includes('❯'))
      app.write('\u001b[A')
      await settled(() => app.lines().findIndex(line => line.includes('❯')) !== before)
    }
    target.plan = { sessions: [...workspaceRows, later, newest, session({ id: 'b-extra', cwd: betaDir, title: { text: 'b extra', source: 'prompt' }, updatedAt: now + 3_000 })] }
    app.write('\u000c')
    await settled(() => target.landed === 5 && app.lines().some(line => line.includes('b extra')))
    check('refresh preserves an explicitly selected new-session card', await settled(() => focused('+ New session')))
  } finally { app.close() }
}

console.log('a cold workspace chooses its latest session when the listing arrives')
{
  const target = makeChannel({ registry, cwd: alphaDir, cache: cacheCell(workspaceRows.filter(row => (row as { cwd: string }).cwd === alphaDir)) })
  const gate = deferred()
  target.plan = { defer: gate.promise, sessions: workspaceRows }
  const app = await mountSupervisor(target)
  const focused = (title: string): boolean => app.lines().some(line => line.includes(title) && line.includes('❯'))
  try {
    await settled(() => focused('a latest'))
    app.write('\u001b[D')
    await settled(() => app.lines().some(line => /❯\s+▣ Alpha/u.test(line)))
    app.write('\u001b[A')
    await settled(() => app.lines().some(line => line.includes('Sessions in Beta')))
    app.write('\u001b[C')
    await settled(() => focused('+ New session'))
    gate.resolve()
    check('a switched workspace picks its latest session after the cold listing completes', await settled(() => focused('b latest')))
    app.write('\r')
    check('Enter resumes that newest session rather than starting a new one', await settled(() => app.calls.includes('resumeTo:b-latest')))
  } finally { gate.resolve(); app.close() }
}

/** The same listing with one title renamed on disk (same id): a carried-over
 *  snapshot shows the OLD title, the fresh listing corrects it. */
const renamedSessions = [
  session({ id: 'free-one', title: { text: 'renamed on disk', source: 'prompt' }, updatedAt: now - 1_000 }),
  sessions[1],
  sessions[2],
]

console.log('default focus: the latest conversation in this workspace')
for (const config of [
  { registry, cwd: alphaDir },
  { registry, cwd: alphaDir, cols: 70 },
  { registry: [], cwd: alphaDir },
]) {
  const app = await openSupervisor({
    ...config,
    sessions: [
      ...sessions,
      session({ id: 'other-newest', cwd: betaDir, updatedAt: now }),
      session({ id: 'archived-newest', archived: true, updatedAt: now + 3 }),
      session({ id: 'empty-newest', hasPrompt: false, updatedAt: now + 1 }),
      session({ id: 'child-newest', kind: { kind: 'subagent', parent: 'free-one', depth: 1 }, updatedAt: now + 2 }),
    ],
  })
  check('opening focuses the latest eligible session, ahead of the older live row',
    await settled(() => app.lines().some(line => line.includes('free session') && /❯ [★☆]/u.test(line))),
    app.lines().join('\n'))
  app.write('\r')
  check('Enter directly opens that workspace\'s previous session',
    await settled(() => app.calls.includes('resumeTo:free-one')), app.calls.join(', '))
  app.close()
}

console.log('initial focus follows the listing until the user moves it')
for (const move of [false, true]) {
  const target = makeChannel({ registry, cwd: alphaDir, cache: cacheCell(sessions) })
  const gate = deferred()
  target.plan = {
    defer: gate.promise,
    sessions: [...sessions, session({ id: 'fresh-newest', title: { text: 'fresh session', source: 'prompt' }, updatedAt: now })],
  }
  const app = await mountSupervisor(target)
  const cursorOn = (title: string): boolean => app.lines().some(line => line.includes(title) && /❯ [★☆]/u.test(line))
  await settled(() => cursorOn('free session'))
  if (move) {
    app.write('\u001b[A')
    await settled(() => cursorOn('live session'))
  }
  gate.resolve()
  const expectedTitle = move ? 'live session' : 'fresh session'
  check(move ? 'a late listing preserves the user\'s cursor' : 'a fresh listing corrects the untouched default',
    await settled(() => app.lines().join('\n').includes('fresh session') && cursorOn(expectedTitle)),
    app.lines().join('\n'))
  app.write('\r')
  check('Enter follows the visible cursor after the listing arrives',
    await settled(() => app.calls.includes(`resumeTo:${move ? 'live-one' : 'fresh-newest'}`)), app.calls.join(', '))
  app.close()
}
{
  const app = await openSupervisor({ registry, cwd: alphaDir, sessions: [] })
  check('a workspace without history focuses the new-session card',
    await settled(() => app.lines().some(line => /❯ \+ New session/u.test(line))), app.lines().join('\n'))
  app.close()
}
{
  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  const railFocused = (): boolean => app.lines().some(line => /❯\s+▣ Alpha\b/u.test(line))
  await settled(() => app.lines().join('\n').includes('Sessions in Alpha'))
  app.write('\u001b[D')
  await settled(railFocused)
  gate.resolve()
  check('a cold listing does not take focus back from the workspace rail',
    await settled(() => app.lines().join('\n').includes('free session') && railFocused()), app.lines().join('\n'))
  app.close()
}

console.log('snapshot-then-refresh:')
{
  // Cold start on a fresh channel: no snapshot exists yet, so the screen keeps
  // today's loading path — the placeholder shows and no session row is invented.
  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'cold open shows the loading placeholder before the listing lands',
    await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER)),
    app.lines().join('\n'),
  )
  check(
    'cold open shows no session row before the listing lands',
    !app.lines().join('\n').includes('free session'),
    app.lines().join('\n'),
  )
  gate.resolve()
  check(
    'the landing listing replaces the placeholder with real rows',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('free session') && !shown.includes(LOADING_PLACEHOLDER)
    }),
    app.lines().join('\n'),
  )
  app.close()
}
{
  // Snapshot first paint: the SAME channel reopened while its listing is held
  // back paints the previous listing's rows immediately — a non-empty snapshot
  // skips the placeholder — and the fresh listing corrects them wholesale when
  // it lands.
  const target = makeChannel({ registry, cwd: alphaDir })
  const first = await mountSupervisor(target)
  await settled(() => first.lines().join('\n').includes('free session'))
  first.close()

  const gate = deferred()
  target.plan = { defer: gate.promise, sessions: renamedSessions }
  const app = await mountSupervisor(target)
  check(
    'a non-empty snapshot paints its rows without the loading placeholder',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('free session') && !shown.includes(LOADING_PLACEHOLDER)
    }),
    app.lines().join('\n'),
  )
  gate.resolve()
  check(
    'the fresh listing corrects a stale snapshot title',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('renamed on disk') && !shown.includes('free session')
    }),
    app.lines().join('\n'),
  )
  app.close()
}
{
  // A REJECTED channel listing keeps the previous snapshot: the stale rows stay
  // beside the error notice instead of dropping to an empty list, and the
  // rejection never writes the snapshot — the next mount still paints from it
  // while its own listing is in flight. Only a successful listing may write.
  //
  // Rejection here is the channel's own (`listSessions` itself throws), which
  // is what the hook can observe; a backend enumeration failure is folded into
  // an empty list inside `listSummaries` and reaches this screen as success.
  const target = makeChannel({ registry, cwd: alphaDir })
  const first = await mountSupervisor(target)
  await settled(() => first.lines().join('\n').includes('free session'))
  first.close()

  target.plan = { reject: true }
  const app = await mountSupervisor(target)
  check(
    'a rejected channel listing keeps the previous snapshot rows beside the error notice',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('free session') && shown.includes('Failed to load sessions')
        && !shown.includes(LOADING_PLACEHOLDER)
    }),
    app.lines().join('\n'),
  )
  app.close()

  const gate = deferred()
  target.plan = { defer: gate.promise }
  const next = await mountSupervisor(target)
  check(
    'the rejected listing never wrote the snapshot (the next mount paints it)',
    await settled(() => {
      const shown = next.lines().join('\n')
      return shown.includes('free session') && !shown.includes(LOADING_PLACEHOLDER)
    }),
    next.lines().join('\n'),
  )
  gate.resolve()
  await settled(() => target.landed >= 3, { timeoutMs: 4_000 })
  next.close()
}
{
  // The newest reload wins. `Ctrl+L` re-runs the listing while a slower one is
  // still in flight — an earlier press, or the previous mount's — and the
  // older answer landing afterwards must not repaint over the newer rows, nor
  // become the next mount's snapshot.
  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'an in-flight listing holds the first paint',
    await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER)),
    app.lines().join('\n'),
  )

  target.plan = { sessions: renamedSessions }
  app.write('\u000c') // Ctrl+L: the documented manual re-listing
  check(
    'the newer listing paints the rows it answered with',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('renamed on disk') && !shown.includes('free session')
    }),
    app.lines().join('\n'),
  )

  gate.resolve()
  const shown = (): string => app.lines().join('\n')
  await settled(() => target.landed >= 2, { timeoutMs: 4_000 })
  // This assertion is about a repaint that must NOT happen, so there is no
  // positive anchor to poll for: let one render cycle pass first, and only
  // then read the frame.
  await sleep(150) // 固定窗:pacing 等陈旧 listing 的一次重绘窗口（没有可轮询的正向锚点）
  check(
    'the older listing landing late does not repaint over the newer one',
    shown().includes('renamed on disk') && !shown().includes('free session'),
    shown(),
  )
  app.close()

  const reopen = deferred()
  target.plan = { defer: reopen.promise }
  const again = await mountSupervisor(target)
  check(
    'and the late listing did not become the snapshot either',
    await settled(() => {
      const rows = again.lines().join('\n')
      return rows.includes('renamed on disk') && !rows.includes('free session')
    }),
    again.lines().join('\n'),
  )
  reopen.resolve()
  await settled(() => target.landed >= 3, { timeoutMs: 4_000 })
  again.close()
}
{
  // A snapshot belongs to its own channel: a screen opened on a DIFFERENT
  // channel must not paint another channel's rows while its own listing is in
  // flight, even though both answer from the same store here.
  const other = makeChannel({ registry, cwd: alphaDir })
  const first = await mountSupervisor(other)
  await settled(() => first.lines().join('\n').includes('free session'))
  first.close()

  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'a different channel does not paint the previous channel snapshot',
    await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER)),
    app.lines().join('\n'),
  )
  check(
    'and shows none of its rows',
    !app.lines().join('\n').includes('free session'),
    app.lines().join('\n'),
  )
  gate.resolve()
  await settled(() => target.landed >= 1, { timeoutMs: 4_000 })
  app.close()
}

// ── the persistent snapshot: what a RESTART paints first ───────────────────
//
// The snapshot above lives on the channel and dies with the process, so a
// cold start had nothing to paint and sat on the placeholder until a whole
// listing landed — the empty /resume wait after a restart. The channel now
// answers cachedSessions() synchronously from its own on-disk cache, so a
// fresh channel (no in-memory slot to reuse) paints real rows on its FIRST
// frame. That is why these cases read the PAINTED stream: a placeholder that
// lived for exactly one frame is overwritten in the viewport and would look
// like a pass there.

/** What the pane shows once a listing succeeded and found nothing. */
const EMPTY_STATE = 'No sessions in this workspace yet'

console.log('persistent snapshot: a fresh channel paints the disk cache first')
{
  // No in-memory slot exists for this channel — it IS a restart — and the
  // listing is held open, so everything asserted here happens before any
  // promise could have answered.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const gate = deferred()
  target.plan = { defer: gate.promise, sessions: renamedSessions }
  const app = await mountSupervisor(target)
  check(
    'a fresh channel paints the cached rows while the listing is in flight',
    await settled(() => app.lines().join('\n').includes('free session')),
    app.lines().join('\n'),
  )
  check('the listing really is still unresolved', target.landed === 0, 'landed: ' + target.landed)
  check('no loading placeholder was ever painted on this mount', !app.saw(LOADING_PLACEHOLDER))
  // The refresh is still running under the cached rows, and it is reported ON
  // the counts line rather than on a line of its own — so the rows it is
  // refreshing must not move while it shows.
  const countsLine = (): string => app.lines().find(line => line.includes('working ·')) ?? ''
  const heldRow = (): number => app.lines().findIndex(line => line.includes('held session'))
  await settled(() => heldRow() >= 0)
  const heldBefore = heldRow()
  check(
    'the counts line reports the refresh that is still running',
    countsLine().includes('refreshing'),
    countsLine(),
  )
  gate.resolve()
  check(
    'the fresh listing still corrects the cached rows',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('renamed on disk') && !shown.includes('free session')
    }),
    app.lines().join('\n'),
  )
  check('the refresh marker clears once the listing landed', !countsLine().includes('refreshing'), countsLine())
  check(
    'the marker took no row: the cached rows keep their place',
    heldRow() === heldBefore && heldBefore >= 0,
    'before: ' + String(heldBefore) + ' after: ' + String(heldRow()),
  )
  app.close()
}
{
  // The same first paint, with the cache coming from the REAL module instead
  // of a hand-built cell: `beginListingSnapshot` writes the actual file under
  // this run's fake home, and the stub reads straight through
  // `readListingSnapshot`. Every access re-reads the disk, and the channel is
  // brand new, so no row painted here can be a previous mount's memory.
  // The snapshot is the size a real install carries, because the FIRST frame is
  // the thing under study and a three-row list cannot speak for it. The three
  // rows above stay first and newest; the bulk is synthetic — independent ids,
  // older timestamps, no real conversation content copied from anywhere. Only
  // this case grows: every other fixture keeps its short list, so a failure
  // elsewhere still reads as itself.
  const SNAPSHOT_ROWS = 1655
  const bulk = Array.from({ length: SNAPSHOT_ROWS - sessions.length }, (_, index) => session({
    id: 'bulk-' + String(index),
    title: { text: 'bulk session ' + String(index), source: 'prompt' },
    updatedAt: now - 60_000 - index,
  }))
  const snapshotRows = [...sessions, ...bulk]
  const source = { name: 'session-persistence-jsonl', config: { root: sandbox } }
  beginListingSnapshot(source)(snapshotRows)
  check(
    'the snapshot module round-trips ' + String(SNAPSHOT_ROWS) + ' rows through a real file',
    readListingSnapshot(source)?.length === SNAPSHOT_ROWS,
    String(readListingSnapshot(source)?.length ?? -1),
  )

  const cache: CacheCell = diskCacheCell(() => readListingSnapshot(source))
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const gate = deferred()
  target.plan = { defer: gate.promise }

  const mountedAt = performance.now()
  const app = await mountSupervisor(target)
  const painted = await settled(() => app.lines().join('\n').includes('free session'))
  const firstFrameMs = performance.now() - mountedAt
  // Reported for a human reading the log, deliberately NOT an assertion: this
  // machine's load decides it, and a threshold here would be a flake source.
  console.log('info   mount → cached rows on screen at ' + String(SNAPSHOT_ROWS) + ' sessions: ' + firstFrameMs.toFixed(1) + ' ms')

  const rowIndex = (needle: string): number => app.lines().findIndex(line => line.includes(needle))
  check('a disk-scoped channel paints the real snapshot first', painted, app.lines().join('\n'))
  check(
    'the three real rows are still the three FIRST rows',
    rowIndex('live session') >= 0 && rowIndex('live session') < rowIndex('free session') && rowIndex('free session') < rowIndex('held session'),
    'rows: ' + String(rowIndex('live session')) + '/' + String(rowIndex('free session')) + '/' + String(rowIndex('held session')),
  )
  check('the fresh listing is still unresolved', target.landed === 0, 'landed: ' + target.landed)
  check('and the placeholder never reaches the screen', !app.saw(LOADING_PLACEHOLDER))
  // Left unresolved on purpose: this case owns the FIRST frame. The cell also
  // ignores the stub's model of a write — the file owns the rows (diskCacheCell).
  app.close()
}
{
  // A cache that recorded a SUCCESSFUL empty listing is not the same thing as
  // no cache at all: there is nothing to wait for, so the pane shows its empty
  // state instead of the placeholder a cold install sits on.
  const cache = cacheCell([])
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const gate = deferred()
  target.plan = { defer: gate.promise, sessions }
  const app = await mountSupervisor(target)
  check(
    'an empty cache paints the empty state, not the placeholder',
    await settled(() => app.lines().join('\n').includes(EMPTY_STATE)),
    app.lines().join('\n'),
  )
  check('an empty cache invents no session row', !app.lines().join('\n').includes('free session'))
  check('the placeholder was never painted for an empty cache', !app.saw(LOADING_PLACEHOLDER))
  gate.resolve()
  await settled(() => target.landed >= 1, { timeoutMs: 4_000 })
  app.close()
}
{
  // The store emptied after the cache was written (the user deleted the
  // sessions). The successful empty listing must clear the painted rows AND
  // the cache: rows left on screen would be deleted sessions shown as real,
  // and a cache left holding them would resurrect them on the next restart,
  // where only another listing could correct them.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const gate = deferred()
  target.plan = { defer: gate.promise, sessions: [] }
  const app = await mountSupervisor(target)
  check(
    'the cached rows are on screen while the listing is in flight',
    await settled(() => app.lines().join('\n').includes('free session')),
    app.lines().join('\n'),
  )
  gate.resolve()
  check(
    'a successful EMPTY listing clears the cached rows',
    await settled(() => {
      const shown = app.lines().join('\n')
      return !shown.includes('free session') && shown.includes(EMPTY_STATE)
    }),
    app.lines().join('\n'),
  )
  app.close()

  const after = deferred()
  const restarted = makeChannel({ registry, cwd: alphaDir, cache })
  restarted.plan = { defer: after.promise }
  const next = await mountSupervisor(restarted)
  check(
    'a restart over that cache paints the empty state, not the deleted rows',
    await settled(() => {
      const shown = next.lines().join('\n')
      return !shown.includes('free session') && shown.includes(EMPTY_STATE)
    }),
    next.lines().join('\n'),
  )
  check('and never falls back to the placeholder', !next.saw(LOADING_PLACEHOLDER))
  after.resolve()
  await settled(() => restarted.landed >= 1, { timeoutMs: 4_000 })
  next.close()
}
{
  // A rejected listing writes nothing: the cached rows stay beside the error
  // notice, and a restart still reads them. A failure is not an empty store.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  target.plan = { reject: true }
  const app = await mountSupervisor(target)
  check(
    'a rejected listing keeps the cached rows beside the error notice',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('free session') && shown.includes('Failed to load sessions')
    }),
    app.lines().join('\n'),
  )
  check('the placeholder was never painted for a cached failure', !app.saw(LOADING_PLACEHOLDER))
  app.close()

  const gate = deferred()
  const restarted = makeChannel({ registry, cwd: alphaDir, cache })
  restarted.plan = { defer: gate.promise }
  const next = await mountSupervisor(restarted)
  check(
    'a restart after the failure still paints the cached rows',
    await settled(() => next.lines().join('\n').includes('free session')),
    next.lines().join('\n'),
  )
  check('and does not fall back to the placeholder', !next.saw(LOADING_PLACEHOLDER))
  gate.resolve()
  await settled(() => restarted.landed >= 1, { timeoutMs: 4_000 })
  next.close()
}
{
  // A restart paints the cache, then Ctrl+L starts a newer listing while the
  // first is still in flight. The older answer landing late must not roll the
  // screen back, and must not become what the next restart reads.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'the restart opens on the cached rows',
    await settled(() => app.lines().join('\n').includes('free session')),
    app.lines().join('\n'),
  )

  target.plan = { sessions: renamedSessions }
  app.write('\u000c') // Ctrl+L: the documented manual re-listing
  check(
    'the newer listing paints the rows it answered with',
    await settled(() => app.lines().join('\n').includes('renamed on disk')),
    app.lines().join('\n'),
  )

  gate.resolve()
  await settled(() => target.landed >= 2, { timeoutMs: 4_000 })
  await sleep(150) // 固定窗:pacing 等陈旧 listing 的一次重绘窗口（没有可轮询的正向锚点）
  check(
    'the older listing landing late does not roll the screen back',
    app.lines().join('\n').includes('renamed on disk') && !app.lines().join('\n').includes('free session'),
    app.lines().join('\n'),
  )
  app.close()

  const reopen = deferred()
  const again = makeChannel({ registry, cwd: alphaDir, cache })
  again.plan = { defer: reopen.promise }
  const restarted = await mountSupervisor(again)
  check(
    'a restart over that cache paints the newer rows',
    await settled(() => restarted.lines().join('\n').includes('renamed on disk')),
    restarted.lines().join('\n'),
  )
  check('and not the superseded ones', !restarted.lines().join('\n').includes('free session'))
  reopen.resolve()
  await settled(() => again.landed >= 1, { timeoutMs: 4_000 })
  restarted.close()
}

// ── progress: the first enumeration, before the listing can resolve ────────
//
// With no cache there is nothing to paint, so a cold mount shows the
// placeholder. The channel can hand over the summaries it has already
// enumerated while the expensive half (titles, artifacts) is still running:
// that partial answer must clear the placeholder, must not be mistaken for the
// final listing, and must never outlive the call that produced it.

/** Summaries as the early enumeration sees them: right ids, stale titles. */
const partialSessions = [
  session({ id: 'free-one', title: { text: 'partial listing', source: 'prompt' }, updatedAt: now - 1_000 }),
  sessions[1],
  sessions[2],
]

console.log('progress: a partial enumeration paints before the listing resolves')
for (const backendId of [undefined, 'claude', 'codex'] as const) {
  for (const inline of [false, true]) {
    const label = `${backendId ?? 'dsh'} ${inline ? 'inline' : 'fullscreen'}`
    const cached = session({ id: 'cached-latest', title: { text: 'cached latest', source: 'prompt' }, updatedAt: now - 100 })
    const older = session({ id: 'cached-older', title: { text: 'cached older', source: 'prompt' }, updatedAt: now - 200 })
    const foreign = session({ id: 'cached-foreign', cwd: betaDir, title: { text: 'cached foreign', source: 'prompt' }, updatedAt: now - 300 })
    const native = session({ id: 'native-new', title: { text: 'native newest', source: 'prompt' }, updatedAt: now + 1_000 })
    const later = session({ id: 'native-later', title: { text: 'native later', source: 'prompt' }, updatedAt: now + 2_000 })
    const renamed = { ...cached, title: { text: 'fresh title', source: 'auto' } }
    const target = makeChannel({ registry, cwd: alphaDir, backendId, inline, cols: inline ? 64 : COLS, cache: cacheCell([cached, older, foreign]) })
    const gate = deferred()
    target.plan = { defer: gate.promise, sessions: [later, native, renamed, foreign] }
    const app = await mountSupervisor(target)
    const focused = (title: string): boolean => app.lines().some(line => line.includes('❯') && line.includes(title))
    try {
      check(`${label}: cached default paints while the background read is pending`, await settled(() => focused('cached latest')))
      if (!inline) {
        const railRows = app.lines().map((line, index) => /[▣▢] (?:History only · )?(?:Alpha|Beta|alpha|beta)\b/u.test(line) ? index : -1).filter(index => index >= 0)
        check(`${label}: projects occupy adjacent single lines`, railRows.length === 2 && railRows[1] === railRows[0]! + 1, app.lines().join('\n'))
        check(`${label}: selected project path appears once above the panes`, app.lines()[2]?.trim() === alphaDir, app.lines().join('\n'))
      }
      target.onPartial?.([native, renamed])
      check(`${label}: fresh cwd rows and titles appear before the global read finishes`, await settled(() => {
        const shown = app.lines().join('\n')
        return focused('native newest') && shown.includes('fresh title') && shown.includes('cached older') && !shown.includes('cached latest')
      }), app.lines().join('\n'))
      if (backendId === 'codex' && !inline && process.env.DSH_TUI_RESUME_CAPTURE) {
        writeFileSync(process.env.DSH_TUI_RESUME_CAPTURE, app.lines().join('\n') + '\n', 'utf8')
      }
      app.write('\u001b[B')
      await settled(() => focused('fresh title'))
      target.onPartial?.([later, native, renamed])
      check(`${label}: arriving newer rows preserve a manual selection`, await settled(() => focused('fresh title') && app.lines().join('\n').includes('native later')))
      app.write('\r')
      check(`${label}: Enter opens the selected id after background reordering`, await settled(() => app.calls.includes('resumeTo:cached-latest')))
      app.write('\u001b[D')
      await settled(() => app.lines().some(line => line.includes('❯') && line.includes(backendId === undefined ? 'Alpha' : 'alpha')))
      app.write(backendId === undefined ? '\u001b[A' : '\u001b[B')
      check(`${label}: another workspace keeps its cached rows during cwd refresh`, await settled(() => app.lines().join('\n').includes('cached foreign')), app.lines().join('\n'))
      if (!inline) check(`${label}: the path follows project selection`, app.lines()[2]?.trim() === betaDir, app.lines().join('\n'))
      check(`${label}: progress has not resolved the full listing`, target.landed === 0)
      gate.resolve()
      await settled(() => target.landed === 1)
      app.write(backendId === undefined ? '\u001b[B' : '\u001b[A')
      check(`${label}: completion removes stale cached rows`, await settled(() => app.lines().join('\n').includes('native later') && !app.lines().join('\n').includes('cached older')))
    } finally { gate.resolve(); app.close() }
  }
}
{
  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise, sessions: renamedSessions }
  const app = await mountSupervisor(target)
  check(
    'a cold mount with no cache waits on the placeholder',
    await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER)),
    app.lines().join('\n'),
  )
  const partial = target.onPartial
  check('the screen asked the channel for progress', typeof partial === 'function')
  partial?.(partialSessions)
  check(
    'the partial listing clears the placeholder',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('partial listing') && !shown.includes(LOADING_PLACEHOLDER)
    }),
    app.lines().join('\n'),
  )
  check('the real listing is still unresolved', target.landed === 0, 'landed: ' + target.landed)

  gate.resolve()
  check(
    'the fresh listing replaces the partial rows',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('renamed on disk') && !shown.includes('partial listing')
    }),
    app.lines().join('\n'),
  )
  check('the partial rows do not come back', !app.lines().join('\n').includes('partial listing'))
  app.close()
}
{
  // A partial answer belongs to the call that produced it. Once a newer
  // listing has landed, a progress emit from the superseded one must not
  // repaint — the same generation rule the listing answers themselves obey.
  const target = makeChannel({ registry, cwd: alphaDir })
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER))
  const stale = target.onPartial
  target.plan = { sessions: renamedSessions }
  app.write('\u000c') // Ctrl+L: a newer listing
  check(
    'the newer listing lands',
    await settled(() => app.lines().join('\n').includes('renamed on disk')),
    app.lines().join('\n'),
  )
  stale?.(partialSessions)
  await sleep(150) // 固定窗:pacing 等一次可能的重绘，无正向锚点
  check(
    'a stale progress emit does not repaint the screen',
    !app.lines().join('\n').includes('partial listing'),
    app.lines().join('\n'),
  )
  gate.resolve()
  await settled(() => target.landed >= 2, { timeoutMs: 4_000 })
  app.close()
}

const terminal = new XTerm({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true })
const stdout = new FakeStdout(terminal)
const stdin = new FakeStdin()
const instance = await render(
  <ThemeProvider theme="dark">
    {/* The alternate screen is what turns mouse tracking on; without it the
        renderer drops every click before hit-testing (see AlternateScreen). */}
    <AlternateScreen>
      <SessionSupervisor
        channel={channel}
        home={sandbox}
        onClose={() => { calls.push('close') }}
        onOpenSession={async (id) => {
          await (channel as unknown as { resumeTo(id: string): Promise<{ ok: boolean }> }).resumeTo(id)
          return { ok: true }
        }}
        // Same path Chat.tsx wires: the screen resolves the workspace target,
        // the host switches to it and starts the session there.
        onNewSession={async (target) => {
          await (channel as unknown as { switchWorkspace(t: unknown): Promise<boolean> }).switchWorkspace(target)
          return true
        }}
        onStopSession={async (id) => {
          await (channel as unknown as { stopBackgroundAgent(id: string): Promise<boolean> }).stopBackgroundAgent(id)
          return true
        }}
        approval={null}
        onApprove={() => {}}
        liveStateOf={(id) => liveState[id as keyof typeof liveState]}
      />
    </AlternateScreen>
  </ThemeProvider>,
  {
    stdin: stdin as never,
    stdout: stdout as never,
    stderr: new FakeStderr() as never,
    exitOnCtrlC: false,
    patchConsole: false,
  },
)

// Wait for the listing effect to land AND the frame to paint. The first
// condition is what makes this robust: the screen names the terminal's own
// workspace in the pane header only after `listSessions()` resolved, so polling
// for it cannot pass early. (Polling the bare word "Sessions" WOULD pass early —
// the banner carries it from the first paint, before any row exists.)
await settled(() => viewportLines(terminal).join('\n').includes('Sessions in Alpha'))

const line = (y: number): string => viewportLines(terminal)[y] ?? ''
const text = (): string => viewportLines(terminal).join('\n')
const rowOf = (needle: string): number => {
  const lines = viewportLines(terminal)
  for (let y = 0; y < lines.length; y++) if (lines[y].includes(needle)) return y
  return -1
}
/**
 * One real click, routed through the renderer's hit-testing path.
 *
 * The pointer report goes to STDIN (the app's input), not to the terminal's
 * output parser — `writeParsed` feeds the latter and would silently click
 * nothing. A whole SGR report is written in one go, like a real terminal
 * delivering an event burst, and the wait is a predicate so the assertions do
 * not race the render.
 *
 * The brief delay is `固定窗:pacing`: the input pump needs a turn of the event
 * loop to hand the bytes to the parser, and there is no observable anchor for
 * "the parser consumed the burst".
 */
const clickText = async (needle: string, until?: () => boolean): Promise<void> => {
  await settled(() => findText(terminal, needle) !== null)
  const found = findText(terminal, needle)
  if (found === null) throw new Error(`row not found: ${needle}`)
  const x = found.col + 1
  const y = found.row + 1
  stdin.write(`\u001b[<0;${x};${y}M\u001b[<0;${x};${y}m`)
  await new Promise(resolve => setTimeout(resolve, 120))
  await settled(until ?? (() => true))
}

console.log('pure helpers:')
check('empty query matches everything', sessionMatchesQuery(sessions[0] as never, ''))
check('title substring matches', sessionMatchesQuery(sessions[0] as never, 'free'))
check('cwd substring matches', sessionMatchesQuery(sessions[0] as never, 'alpha'))
check('branch substring matches', sessionMatchesQuery(sessions[0] as never, 'main'))
check('non-match is rejected', !sessionMatchesQuery(sessions[0] as never, 'zzzz'))
check('rail window keeps the focused entry visible', railWindowTop(4, 20, 6) <= 3)
check('rail window clamps at zero', railWindowTop(0, 20, 6) === 0)
const spacedPath = '/Users/名字/My Project/🧪-session'
const pathChunks = wrapPathWidth(spacedPath, 12)
check('path wrapping preserves spaces and Unicode graphemes', pathChunks.join('') === spacedPath && pathChunks.every(chunk => [...chunk].length > 0), pathChunks.join(' | '))

console.log('one surface:')
check('screen title renders', text().includes('Sessions'))
check('workspace rail renders', text().includes('Workspaces'))
check('the rail has no add-workspace row', !text().includes('Add workspace'))
check('session pane header renders', text().includes('Sessions in Alpha'))
check('the selected DSH directory is visible as an absolute path above both panes', line(2).includes(alphaDir), line(2))
check(
  'the rail opens on the terminal own workspace, not the first ledger entry',
  text().includes('Sessions in Alpha') && !text().includes('Sessions in Beta'),
)
// Both rows are located by the rail's own `▣`/`▢` marker — matching the bare
// title would hit the sessions pane, whose path line also contains "alpha" —
// and "the cursor is here" is read as the ❯ in the rail's own prefix. The rail
// is a fraction of the frame, so leading cells are skipped rather than assuming
// a fixed indent.
const railCursor = (marker: string, title: string): boolean =>
  viewportLines(terminal).some(raw => new RegExp(`^\\s*❯\\s+${marker} ${title}\\b`, 'u').test(raw))
check(
  'the cursor opens in the session column, leaving both workspace rows quiet',
  // The pane header can paint before the listing and its default-focus effect.
  await settled(() => !railCursor('▣', 'Alpha') && !railCursor('▢', 'Beta')
    && line(rowOf('free session')).includes('❯')),
  `alpha marked: ${railCursor('▣', 'Alpha')}, beta marked: ${railCursor('▢', 'Beta')}`,
)
check('the live-state counts render', /\d+ working · \d+ live · \d+ total/u.test(text()))
check('a free session is listed', text().includes('free session'))
check('the live session is listed', text().includes('live session'))
check('the current session is marked', text().includes('current'))
check('a free session carries no occupancy badge', rowOf('free session') >= 0 && !line(rowOf('free session')).includes('held'))

// ←/→ picks the column, and exactly one column shows the cursor. The rail's own
// cursor is the unambiguous witness for which column owns the keyboard: it is
// read as "the `❯` immediately before this workspace's `▣`/`▢` marker", a shape
// no session row can produce. Asserting on it therefore proves the switch for
// both directions without trying to locate the session cursor inside a line the
// two panes share (the session half starts after the rail's column).
console.log('←/→ picks the column, and only that column shows ❯:')
stdin.write('\u001b[D')
check(
  '← moves the cursor to the selected workspace, not row 0',
  await settled(() => railCursor('▣', 'Alpha') && !railCursor('▢', 'Beta')),
  `alpha=${railCursor('▣', 'Alpha')} beta=${railCursor('▢', 'Beta')}`,
)
stdin.write('\u001b[C')
await settled(() => true)
check(
  '→ hands the cursor to the session column (the rail cursor clears)',
  await settled(() => !railCursor('▣', 'Alpha') && !railCursor('▢', 'Beta')),
  `alpha=${railCursor('▣', 'Alpha')} beta=${railCursor('▢', 'Beta')}`,
)
stdin.write('\u001b[D')
await settled(() => true)
check(
  '← hands it back to the rail',
  await settled(() => railCursor('▣', 'Alpha')),
  `alpha=${railCursor('▣', 'Alpha')}`,
)

// The new-session card is row 0 of the session list, so the cursor can stand on
// it. It used to be a fixed row outside the cursor model — which is what let the
// session window keep its old height, park `❯` on a row that never made it on
// screen (two cursors at once) and leave ↑ unable to reach the bottom.
//
// Cursor presence is read from the BUFFER with escapes stripped: a captured row
// can carry a bare ANSI cursor-move in front of the glyph (see the rail reader),
// which no `^\s*❯` test survives.
const focusedRowOf = (needle: string): boolean => {
  const buffer = terminal.buffer.active
  for (let y = 0; y < terminal.rows; y++) {
    const raw = buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? ''
    if (!raw.includes(needle)) continue
    const plain = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
    return plain.includes('❯')
  }
  return false
}
// The script pins DSH_TUI_LANG=en, so the card's label is the ASCII `+ New
// session` — looking for the Chinese one silently matched nothing and made every
// "is the card focused" question unanswerable.
const CARD_LABEL = '+ New session'
const cardFocus = (): boolean => focusedRowOf(CARD_LABEL)
const sessionRowFocus = (needle: string): boolean => focusedRowOf(needle)
console.log('the new-session card is a row in the cursor model:')
stdin.write('\u001b[C')
await settled(() => true)
check(
  '→ restores the selected latest session, not the card',
  await settled(() => sessionRowFocus('free session') && !cardFocus()),
  `card=${cardFocus()} session=${sessionRowFocus('free session')}`,
)
stdin.write('\u001b[A')
await settled(() => sessionRowFocus('live session'))
stdin.write('\u001b[A')
check(
  '↑ puts the cursor on the card, and the first session stops being selected',
  await settled(() => cardFocus() && !sessionRowFocus('live session')),
  `card=${cardFocus()} session=${sessionRowFocus('live session')}`,
)
stdin.write('\u001b[B')
check(
  '↓ returns the cursor to the first session and the card goes quiet',
  await settled(() => sessionRowFocus('live session') && !cardFocus()),
  `card=${cardFocus()} session=${sessionRowFocus('live session')}`,
)
// The card is IN the list's cursor space (row 0), so it can be picked directly —
// which is how a user reaches it when the list is empty, and what a fixed
// outside-the-list row could never offer.
stdin.write('\u001b[D')
await settled(() => railCursor('▣', 'Alpha'))

// The pane's own new-session entry, next to the counts it acts within.
check('the sessions pane offers a new-session entry', text().includes('+ New session'))
check('the filter box is live', text().includes('Type to search sessions'))

console.log('typing filters the session list (the box is LIVE, not a mode):')
stdin.write('free')
check(
  'typing narrows the list to the matching session',
  await settled(() => text().includes('free session') && !text().includes('live session')),
  text(),
)
// Clear so the occupancy checks below see the full ledger again.
stdin.write('\u007f\u007f\u007f\u007f')
check(
  'backspace restores the full list',
  await settled(() => text().includes('live session') && text().includes('held session')),
  text(),
)

console.log('the pane entry starts a session:')
// The entry is a full session-card row directly under the filter, so the
// column-scan click lands on it rather than on a right-aligned header control.
const entryRow = rowOf('+ New session')
const hintRow = rowOf('Start a session in')
check(
  'the new-session card sits under the filter with a session card\'s height',
  entryRow > rowOf('Type to search sessions') && hintRow === entryRow + 1,
  `entry row=${entryRow} hint row=${hintRow}`,
)
await clickText('+ New session', () => calls.some(call => call.startsWith('switchWorkspace:')))
check(
  'clicking the pane entry starts a session in the selected workspace',
  calls.includes(`switchWorkspace:${alphaDir}`),
  `calls: ${calls.join(', ')}`,
)

console.log('cross-process occupancy:')
check('the occupied row is listed', text().includes('held session'))
check('the occupied row carries the badge', line(rowOf('held session')).includes('held by pid'))
check('the occupied row names the holder pid', text().includes(String(FOREIGN_PID)))

// Click the title text itself (located by search), not a control cell: a
// hard-coded x would land in the rail on any width where the rail is visible,
// and the click would then do nothing for a reason unrelated to the test.
const before = calls.filter(call => call.startsWith('resumeTo')).length
await clickText('held session')
const after = calls.filter(call => call.startsWith('resumeTo')).length
check('clicking an occupied session never reaches resumeTo', after === before, `calls: ${calls.join(', ')}`)

console.log('a free session still opens:')
await clickText('free session', () => calls.includes('resumeTo:free-one'))
check('clicking a free session resumes it', calls.includes('resumeTo:free-one'), `calls: ${calls.join(', ')}`)
check(
  'the occupied and free rows are different rows',
  findText(terminal, 'free session')?.row !== findText(terminal, 'held session')?.row,
)

instance.unmount()

console.log('occupancy follows the LEDGER, not a snapshot taken at first render')
{
  // The screen polls on its own 2s clock and must re-read the ledger there. A
  // snapshot captured by the host during ITS render stayed frozen: a foreign
  // terminal that released the session left the row red and unclickable until
  // some unrelated channel event happened to repaint the parent.
  const ledgerPath = join(fakeHome, '.dsh-tui', 'session-mounts.json')
  const owner = (sessionIds: readonly string[]): string => JSON.stringify({
    version: 1,
    owners: sessionIds.length === 0 ? [] : [{
      pid: FOREIGN_PID,
      startedAt: Date.now(),
      sessionIds,
    }],
  }, null, 2)
  writeFileSync(ledgerPath, owner([HELD_SESSION_ID]), 'utf8')
  const app = await openSupervisor({ registry, cwd: alphaDir })
  await settled(() => app.lines().join('\n').includes('Sessions in Alpha'))
  check(
    'the ledger holder is shown while the peer is alive',
    app.lines().some(line => line.includes('held session') && line.includes('held by pid')),
    app.lines().join('\n'),
  )
  writeFileSync(ledgerPath, owner([]), 'utf8')
  check(
    'the row clears on the poll once the peer releases it',
    await settled(
      () => app.lines().some(line => line.includes('held session') && !line.includes('held by pid')),
      { timeoutMs: 8_000 },
    ),
    app.lines().join('\n'),
  )
  app.close()
  // Leave the ledger empty for any later case: the peer released it above.
}

// ── the rail shows whole rows, and Enter follows the VISIBLE cursor ────────
//
// Two regressions in one screen, both invisible to the older assertions:
//
//   * the rail's window was computed in TERMINAL ROWS while each workspace
//     entry is two of them, so it rendered about twice as many entries as fit
//     and `overflow="hidden"` clipped the focused one — the user was navigating
//     workspaces that were not on screen;
//   * `sessionFocusRef` was a second focus source beside `focusSessionId`: the
//     render drew `❯` from the id while Enter read the ref, so after a filter
//     moved the rows Enter acted on a row the user had never selected.
console.log('long rail: the focused workspace is really on screen')
{
  const manyDir = join(sandbox, 'many')
  const many = Array.from({ length: RAIL_ENTRIES }, (_, index) => {
    const path = join(manyDir, `workspace-${String(index + 1).padStart(2, '0')}`)
    return { id: `w-${index}`, path, title: `Workspace${index + 1}`, present: true, sessionCount: 0 }
  })
  // The terminal sits in the LAST workspace, so the rail opens at the bottom of
  // a list that cannot fit — the exact shape the old row-count window clipped.
  const app = await openSupervisor({ registry: many, cwd: many[many.length - 1]!.path, sessions: [] })
  await settled(() => app.lines().join('\n').includes(`Workspace${RAIL_ENTRIES}`))
  app.write('\u001b[D')
  await settled(() => app.lines().some(line => /❯\s+▣\s+Workspace\d+/u.test(line)))
  const lines = app.lines()
  const focused = lines.findIndex(raw => /❯\s+▣\s+Workspace\d+/u.test(raw))
  check(
    'the focused rail entry is inside the viewport',
    focused >= 0 && focused < ROWS,
    `row ${focused} of ${ROWS}`,
  )
  check(
    'the selected path is shown once above the compact rail',
    lines[2]?.trim() === many[many.length - 1]!.path && lines.filter(line => line.includes(manyDir)).length === 1,
    lines.join('\n'),
  )
  app.close()
}

console.log('a clipped path tooltip closes when the selection moves')
{
  // Longer than four wrapped rows at COLS, so the path bar clips and arms its tooltip.
  const longPath = (name: string): string => join(sandbox, `${name}-${'x'.repeat(600)}`)
  const longRegistry = [
    { id: 'w-long-a', path: longPath('long-a'), title: 'LongA', present: true, sessionCount: 0 },
    { id: 'w-long-b', path: longPath('long-b'), title: 'LongB', present: true, sessionCount: 0 },
  ]
  const app = await openSupervisor({ registry: longRegistry, cwd: longRegistry[0]!.path, sessions: [] })
  await settled(() => app.lines().join('\n').includes('LongB'))
  const bar = app.lines().findIndex(line => line.includes('long-a-x'))
  app.write(`\u001b[<35;5;${bar + 1}M`)
  check('hovering the clipped path shows the full path',
    await settled(() => getTooltipSnapshot()?.content === longRegistry[0]!.path), `bar row ${bar}`)
  // The manager opens on the new-session card; step onto the rail first.
  app.write('\u001b[D')
  await settled(() => app.lines().some(line => /❯\s+▣\s+LongA/u.test(line)))
  app.write('\u001b[B')
  check('moving the selection closes the stale path tooltip',
    await settled(() => app.lines().join('\n').includes('long-b-x') && getTooltipSnapshot() === null),
    JSON.stringify(getTooltipSnapshot()?.content.slice(0, 40) ?? null))
  app.close()
}

console.log('Enter acts on the row the filter left under the cursor')
{
  const app = await openSupervisor({ registry, cwd: alphaDir })
  await settled(() => app.lines().join('\n').includes('Sessions in Alpha'))
  // Explicitly select the older attached row before filtering it away.
  app.write('\u001b[C')
  const cursorOn = (title: string): boolean => app.lines().some(line =>
    line.includes(title) && line.includes('❯'))
  await settled(() => cursorOn('free session'))
  app.write('\u001b[A')
  await settled(() => cursorOn('live session'))
  check(
    'explicit navigation selects the older attached session',
    cursorOn('live session') && !cursorOn('free session'),
    app.lines().join('\n'),
  )
  // The filter re-sorts: the row that WAS second becomes the first. The cursor
  // has to follow the id it was on, not the index it used to occupy. Typing is
  // paced because this harness delivers a whole burst between renders and the
  // first character of a burst is consumed before the filter is live.
  for (const character of 'free') {
    app.write(character)
    await sleep(60) // 固定窗:pacing 逐字投喂：整串一次写入时首字符会被当作导航键吞掉
  }
  await settled(() => app.lines().join('\n').includes('free session'))
  check(
    'the filter leaves the cursor on a real row',
    cursorOn('free session'),
    app.lines().join('\n'),
  )
  await sleep(120) // 固定窗:pacing Enter 处理步间，无可观测锚点
  app.write('\r')
  check(
    'Enter opens the row the cursor is on',
    await settled(() => app.calls.includes('resumeTo:free-one'), { timeoutMs: 4_000 }),
    `calls: ${app.calls.join(', ')}`,
  )
  check(
    'Enter opened exactly that row',
    app.calls.filter(call => call.startsWith('resumeTo')).join(',') === 'resumeTo:free-one',
    `calls: ${app.calls.join(', ')}`,
  )
  app.close()
}

console.log('an unregistered directory does not hide its sessions')
{
  // "No workspace registration" is not "no history": the fallback row is the
  // way back to sessions whose directory was never registered (or was removed).
  // It is titled by the directory itself, so the rail still says WHERE they ran
  // rather than dumping every unregistered project into one anonymous group.
  const app = await openSupervisor({ registry: [], cwd: GHOST_DIR })
  const shown = () => app.lines().join('\n')
  check(
    'the rail offers a row for the unregistered directory',
    await settled(() => /alpha/.test(shown()), { timeoutMs: 6_000 }),
    shown(),
  )
  check(
    'the row lists the sessions the registry does not know',
    await settled(() => shown().includes('free session'), { timeoutMs: 6_000 }),
    shown(),
  )
  check(
    'the fallback row is not backed by a registration',
    !/No workspaces yet/.test(shown()),
    shown(),
  )
  app.close()
}

console.log('removing a registration keeps its history visibly distinct (#1040)')
{
  const records = [{ id: 'w-alpha', path: alphaDir, title: 'Alpha', present: true, sessionCount: 0 }]
  const app = await openSupervisor({
    registry: records,
    cwd: alphaDir,
    removeWorkspace: path => {
      const index = records.findIndex(record => record.path === path)
      if (index < 0) return false
      records.splice(index, 1)
      return true
    },
  })
  const shown = () => app.lines().join('\n')
  check('registered directory starts without a history label',
    await settled(() => shown().includes('Workspaces (1)') && !shown().includes('History only'), { timeoutMs: 6_000 }), shown())
  app.write('\u001b[D')
  await settled(() => app.lines().some(line => /❯\s+▣ Alpha\b/u.test(line)))
  app.write('\r')
  await settled(() => shown().includes('Remove from list'))
  app.write('\u001b[B\u001b[B\u001b[B\r')
  await settled(() => shown().includes('Remove workspace'))
  app.write('\r')
  check('successful removal is acknowledged and the rail distinguishes history',
    await settled(() => shown().includes('Workspace registration removed')
      && shown().includes('Workspaces 0 · History 1')
      && shown().includes('History only · alpha'), { timeoutMs: 6_000 }), shown())
  check('past sessions stay reachable after registration removal', shown().includes('free session'), shown())
  check('the host removal action ran once', app.calls.filter(call => call === `removeWorkspace:${alphaDir}`).length === 1)
  app.close()
}

console.log('history-only rows offer no registration-only actions (#1041)')
{
  const app = await openSupervisor({ registry: [], cwd: alphaDir })
  const shown = () => app.lines().join('\n')
  await settled(() => shown().includes('History only · alpha'))
  app.write('\u001b[D')
  await settled(() => app.lines().some(line => /❯\s+▣ alpha\b/u.test(line)))
  app.write('\r')
  check('keyboard menu omits rename and remove on a history row',
    await settled(() => shown().includes('New session here')
      && !shown().includes('Rename workspace') && !shown().includes('Remove from list')), shown())
  app.write('\u001b[A\r') // Up wraps from Edit to New in the two-action menu.
  check('keyboard can activate the last available action',
    await settled(() => app.calls.includes(`resolveWorkspace:${alphaDir}`)), app.calls.join(', '))
  await app.rightClick('History only · alpha')
  check('right click opens the same reduced menu',
    await settled(() => shown().includes('New session here')
      && !shown().includes('Rename workspace') && !shown().includes('Remove from list')), shown())
  await app.click('New session here')
  check('mouse activates an available action without invoking removal',
    await settled(() => app.calls.filter(call => call === `resolveWorkspace:${alphaDir}`).length === 2)
      && !app.calls.some(call => call.startsWith('removeWorkspace:')), app.calls.join(', '))
  app.close()
}

console.log('a registry that FAILS does not take the history with it')
{
  // The two reads are independent. `Promise.all` used to reject as a whole, so
  // a throwing registry discarded the perfectly good `listSessions()` result
  // and the screen rendered "no sessions" over a directory full of them.
  const app = await openSupervisor({ registry: [], cwd: alphaDir, registryRejects: true })
  check(
    'the sessions are still listed when the registry throws',
    await settled(() => app.lines().join('\n').includes('free session'), { timeoutMs: 6_000 }),
    app.lines().join('\n'),
  )
  check(
    'the rail names the directory the sessions came from',
    app.lines().join('\n').includes('alpha'),
    app.lines().join('\n'),
  )
  // Same screen, no registry service at all (bare composition): the sessions
  // must not vanish just because the workspace stack is unmounted.
  const absent = await openSupervisor({ registry: [], cwd: alphaDir, registryAbsent: true })
  check(
    'the sessions are still listed with no workspace service',
    await settled(() => absent.lines().join('\n').includes('free session'), { timeoutMs: 6_000 }),
    absent.lines().join('\n'),
  )
  absent.close()
  app.close()
}
console.log('narrow header prioritizes the project over redundant counts')
{
  const narrow = await openSupervisor({
    registry: [{ id: 'long-title', path: alphaDir, title: 'dsh-TUI-contrib', present: true, sessionCount: 0 }],
    cwd: alphaDir,
    cols: 56,
  })
  await settled(() => narrow.lines().join('\n').includes('Sessions in dsh-TUI-contrib'))
  check('56 cols: selected project name remains intact', narrow.lines().some(line => line.includes('Sessions in dsh-TUI-contrib')))
  check('56 cols: counts collapse to a single number', narrow.lines().some(line => /Sessions in dsh-TUI-contrib\s+3\s*$/u.test(line)))
  narrow.close()
}
console.log('a refused open shows its REASON on this screen (#939)')
{
  // The screen replaces the conversation, so the composer that draws channel
  // notifications is not mounted: the reason has to reach THIS screen's own
  // notice, in full, on the final frame — at every width the pane can take.
  const REASON = 'provider desktop unreachable: connect ECONNREFUSED 127.0.0.1:8080 while restoring the recorded model route'
  for (const cols of [8, 19, 40, 80, 120]) {
    const app = await openSupervisor({
      registry,
      cwd: alphaDir,
      cols,
      openResult: { ok: false, reason: 'failed', error: REASON },
    })
    await settled(() => app.lines().join('\n').includes('free session'), { timeoutMs: 6_000 })
    app.write('\x1b[C') // → the list pane
    await sleep(50) // 固定窗:pacing 按键步间：焦点切换无可观测锚点
    app.write('\r')
    const joined = (): string => app.lines().map(line => line.trim()).join(' ')
    const flat = (): string => joined().replace(/\s+/gu, '')
    // Three rows of a very narrow pane cannot hold the whole sentence; what
    // must survive there is the START of the reason, not only the title.
    const probe = cols < 40 ? 'provider' : 'ECONNREFUSED'
    const shown = await settled(() => flat().includes(probe), { timeoutMs: 4_000 })
    check(`${cols} cols: the refusal reaches resumeTo`, app.calls.some(call => call.startsWith('resumeTo:')), app.calls.join(', '))
    // At 8 columns nothing on this screen is legible (title and rows clip to
    // 8 cells); the case stays for the spill check, not for the wording.
    if (cols >= 19) check(`${cols} cols: the failure reason is on the screen`, shown, app.lines().join('\n'))
    check(`${cols} cols: no pointer to an unmounted notification`, !joined().includes('notification below'), app.lines().join('\n'))
    if (cols >= 80) {
      // The rail shares these rows, so read the notice from its own column.
      const lines = app.lines()
      const top = lines.findIndex(line => line.includes('Could not enter'))
      const left = top < 0 ? 0 : lines[top].indexOf('Could not enter')
      const notice = lines.slice(top, top + 3).map(line => line.slice(left).trim()).join(' ')
      check(`${cols} cols: the whole reason is readable`, top >= 0 && notice.includes(REASON), notice)
    }
    // The renderer clips at the pane edge rather than spilling, so row widths
    // prove nothing: a clipped notice is caught by its TEXT. Read back in
    // order, the notice rows must be one unbroken prefix of the message, and
    // a message that did not fit must say so with the trailing ellipsis.
    {
      const lines = app.lines()
      // The full phrase when it fits on a row (the rail may sit to its left);
      // on the narrowest panes only its first word does.
      const whole = lines.findIndex(line => line.includes('Could not enter'))
      const top = whole >= 0 ? whole : lines.findIndex(line => line.trimStart().startsWith('Could'))
      const left = top < 0 ? 0 : lines[top].indexOf('Could')
      const rows: string[] = []
      for (let y = top; top >= 0 && y < top + 3 && y < lines.length; y++) {
        const row = lines[y].slice(left).trim()
        if (row === '' || row.includes('switch pane')) break
        rows.push(row)
      }
      const shownFlat = rows.join('').replace(/\s+/gu, '')
      const message = `Could not enter free session · ${REASON}`.replace(/\s+/gu, '')
      const cut = shownFlat.endsWith('…')
      const body = cut ? shownFlat.slice(0, -1) : shownFlat
      check(
        `${cols} cols: the notice is never silently clipped`,
        body.length > 0 && message.startsWith(body) && (cut || body === message),
        `${rows.join(' | ')}\n${lines.join('\n')}`,
      )
    }
    app.close()
  }
  const cancelled = await openSupervisor({ registry, cwd: alphaDir, openResult: { ok: false, reason: 'cancelled' } })
  await settled(() => cancelled.lines().join('\n').includes('free session'), { timeoutMs: 6_000 })
  cancelled.write('\x1b[C')
  await sleep(50) // 固定窗:pacing 按键步间：焦点切换无可观测锚点
  cancelled.write('\x1b[B')
  await sleep(50) // 固定窗:pacing 按键步间：焦点切换无可观测锚点
  cancelled.write('\r')
  await settled(() => cancelled.calls.length > 0, { timeoutMs: 4_000 })
  await sleep(200) // 固定窗:探针 取消的打开不得在此后画出提示
  check('a cancelled open stays silent', !cancelled.lines().join('\n').includes('Could not enter'), cancelled.lines().join('\n'))
  cancelled.close()
}

console.log('background title recovery updates the existing row')
{
  const target = makeChannel({ registry, cwd: alphaDir })
  const app = await mountSupervisor(target)
  check('the foreground row is visible', await settled(() => app.lines().join('\n').includes('free session')))
  target.enrich?.(session({ id: 'free-one', title: { text: 'recovered title', source: 'auto' }, updatedAt: now - 1_000 }))
  check('background metadata repaints the row', await settled(() => app.lines().join('\n').includes('recovered title')))
  app.close()
}
// ── source tabs: other coding agents' conversations ──────────────────────

const foreignRow = (over: Partial<ForeignRowFixture> & { key: string }): ForeignRowFixture => ({
  agentId: 'claude-code',
  title: over.key,
  cwd: alphaDir,
  updatedAt: now - 10_000,
  ...over,
})
const claudeRows = [
  foreignRow({ key: 'cc-1', title: 'fix the parser', updatedAt: now - 5_000 }),
  foreignRow({ key: 'cc-2', title: 'write the docs', updatedAt: now - 9_000 }),
  // Newest overall, in a directory that no longer exists: the group sorts
  // first, but the rail still opens on the terminal's own directory.
  foreignRow({ key: 'cc-3', title: 'ghost chat', cwd: GHOST_DIR, updatedAt: now - 2_000 }),
  foreignRow({ key: 'cc-4', title: 'no directory', cwd: '', updatedAt: now - 20_000 }),
]
const codexRows = [foreignRow({ agentId: 'codex', key: 'cx-1', title: 'codex refactor', updatedAt: now - 7_000 })]
const foreignConfig: ForeignStubConfig = {
  sources: [
    // The strip keeps the channel's order (registry order in the real host).
    { agentId: 'claude-code', label: 'Claude Code' },
    { agentId: 'codex', label: 'Codex' },
  ],
  rows: { 'claude-code': claudeRows, codex: codexRows },
}

console.log('source tabs: compact projects and selected path')
// The suffix alone exceeds the narrow path width, even with a short /tmp root.
const narrowAlphaDir = join(alphaDir, 'long-selected-workspace-'.repeat(3))
mkdirSync(narrowAlphaDir)
for (const source of foreignConfig.sources) {
  for (const cols of [120, 90, 64]) {
    const selectedDir = cols < 84 ? narrowAlphaDir : alphaDir
    const sameTitles = registry.map(entry => ({ ...entry, path: entry.path === alphaDir ? selectedDir : entry.path, title: 'Same project' }))
    const rows = [
      foreignRow({ agentId: source.agentId, key: 'compact-alpha', cwd: selectedDir, updatedAt: now }),
      foreignRow({ agentId: source.agentId, key: 'compact-beta', cwd: betaDir, updatedAt: now - 1_000 }),
    ]
    const app = await openSupervisor({ registry: sameTitles, cwd: selectedDir, cols, foreign: { sources: [source], rows: { [source.agentId]: rows } } })
    await app.click(source.label)
    check(`${source.label} ${cols}: source projects render`, await settled(() => app.lines().join('\n').includes('compact-alpha')))
    if (cols >= 84) {
      const rail = app.lines().map((line, index) => /[▣▢] Same project/u.test(line) ? index : -1).filter(index => index >= 0)
      check(`${source.label} ${cols}: same-name projects use adjacent lines`, rail.length === 2 && rail[1] === rail[0]! + 1, app.lines().join('\n'))
      // A long temporary root can wrap even at 90 columns. Read the whole
      // path bar, keeping it separate from the identically named projects.
      const shownPath = (): string => {
        const lines = app.lines()
        const pane = lines.findIndex(line => line.includes('Workspaces ('))
        return pane > 2 ? lines.slice(2, pane).map(line => line.trim()).join('') : ''
      }
      check(`${source.label} ${cols}: selected path is above the panes`, shownPath() === alphaDir, app.lines().join('\n'))
      app.write('\u001b[D')
      await settled(() => app.lines().some(line => /❯\s+▣ Same project/u.test(line)))
      app.write('\u001b[B')
      check(`${source.label} ${cols}: same-name selection updates the path`, await settled(() => shownPath() === betaDir && app.lines().join('\n').includes('compact-beta')), app.lines().join('\n'))
    } else {
      const banner = app.lines().findIndex(line => line.includes('sessions in Same project'))
      const pathLines = app.lines().slice(2, banner).map(line => line.trim()).filter(Boolean)
      check(`${source.label} ${cols}: narrow screen wraps the selected path above the pane`, banner > 2 && pathLines.length > 1 && pathLines.join('') === selectedDir, app.lines().join('\n'))
    }
    app.close()
  }
}

console.log('source tabs: pure layout and grouping')
{
  const tabs = [
    { id: 'dsh', label: 'DSH' },
    { id: 'a', label: 'Claude Code' },
    { id: 'b', label: 'Codex' },
    { id: 'c', label: 'Grok Build' },
  ]
  // Cells are ` label `; the `│` after DSH costs one more.
  const full = 5 + 1 + 13 + 7 + 12
  const wide = layoutSourceTabs(tabs, 'dsh', full)
  check('a wide strip shows every tab', wide.shown.length === 4 && wide.hidden.length === 0)
  const narrow = layoutSourceTabs(tabs, 'dsh', full - 1)
  check(
    'a narrow strip folds trailing tabs into +N',
    narrow.hidden.map(tab => tab.id).join(',') === 'c' && narrow.shown.map(tab => tab.id).join(',') === 'dsh,a,b',
    JSON.stringify(narrow),
  )
  const keepActive = layoutSourceTabs(tabs, 'c', 5 + 1 + 12 + 4)
  check(
    'the active tab never folds',
    keepActive.shown.some(tab => tab.id === 'c') && keepActive.hidden.length === 2,
    JSON.stringify(keepActive),
  )
  const tiny = layoutSourceTabs(tabs, 'b', 3)
  check(
    'with no room at all only the active tab is drawn',
    tiny.shown.map(tab => tab.id).join(',') === 'b' && tiny.hidden.length === 3,
    JSON.stringify(tiny),
  )

  const groups = groupForeignRows(claudeRows as never, [{ ...registry[1]!, from: 'registry' }] as never)
  check('conversations group by directory', groups.length === 3, JSON.stringify(groups.map(group => group.key)))
  check('groups sort by their newest conversation', groups[0]!.rows[0]!.key === 'cc-3')
  check(
    'a registered directory keeps its DSH title',
    groups.find(group => group.path === alphaDir)?.title === 'Alpha',
  )
  check(
    'a directory with no record lands in the unknown group',
    groups.find(group => group.key === FOREIGN_UNKNOWN_GROUP)?.rows[0]?.key === 'cc-4',
  )
  check('a vanished directory is marked missing', groups.find(group => group.path === GHOST_DIR)?.present === false)
  check('foreign search matches the title', foreignRowMatchesQuery(claudeRows[0] as never, 'parser'))
  check('foreign search matches the directory', foreignRowMatchesQuery(claudeRows[0] as never, 'alpha'))
  check('foreign search rejects a non-match', !foreignRowMatchesQuery(claudeRows[0] as never, 'zzzz'))
}

console.log('source tabs: no strip without sources')
{
  const app = await openSupervisor({ registry, cwd: alphaDir })
  await settled(() => app.lines().join('\n').includes('Sessions in Alpha'))
  check('a channel without the facade draws no tab strip', !app.lines()[0]!.includes('DSH'), app.lines()[0])
  check('and keeps the subtitle', app.lines()[0]!.includes('switching does not stop them'), app.lines()[0])
  app.close()
}

console.log('source tabs: strip, switching and import')
{
  const app = await openSupervisor({ registry, cwd: alphaDir, foreign: foreignConfig })
  const shown = (): string => app.lines().join('\n')
  const header = (): string => app.lines()[0] ?? ''
  await settled(() => shown().includes('Sessions in Alpha') && header().includes('Claude Code'))
  check('the strip renders in the header', /DSH\s*│\s*Claude Code\s+Codex/u.test(header()), header())
  check('the screen opens on the DSH tab', shown().includes('free session'), shown())
  check('the DSH hints name the Tab key', shown().includes('Tab switch source'), shown())

  await app.click('Claude Code')
  check(
    'clicking a tab switches to that source',
    await settled(() => shown().includes('Claude Code · sessions in Alpha')),
    shown(),
  )
  check('the source was scanned', app.calls.includes('scan:claude-code'), app.calls.join(', '))
  check('the DSH rows are gone', !shown().includes('free session'), shown())
  check(
    'the rail groups the source by directory',
    app.lines().some(line => line.includes('dsh-tui-supervisor-g…') && line.includes('gone') && /\b1\b/u.test(line)) && shown().includes('Unknown directory'),
    shown(),
  )
  check('the list shows the selected directory only', shown().includes('fix the parser') && !shown().includes('ghost chat'), shown())
  check('the selected Claude Code directory uses the same full-path bar', app.lines()[2]?.includes(alphaDir) ?? false, app.lines()[2])
  const parserLine = app.lines().findIndex(line => line.includes('fix the parser'))
  const parserFacts = app.lines()[parserLine + 1]
  check('foreign session facts do not repeat the directory', parserLine >= 0 && parserFacts !== undefined && !parserFacts.includes(alphaDir), parserFacts)
  check('there is no new-session card', !shown().includes('+ New session'), shown())

  const cursorOn = (title: string): boolean => app.lines().some(line => line.includes(title) && line.includes('❯'))
  const nativeCursorOn = (title: string): boolean => {
    const cursor = app.cursor()
    const line = app.lines()[cursor.row] ?? ''
    return cursor.visible && line.includes(title) && app.cell(cursor.col, cursor.row) === '❯'
  }
  app.write('\u001b[C')
  check('→ lands the cursor on the first row (no card at 0)', await settled(() => cursorOn('fix the parser')), shown())
  check('the foreign session row owns the native caret', await settled(() => nativeCursorOn('fix the parser')))
  app.write('\u001b[D')
  check('the foreign workspace takes the native caret', await settled(() => nativeCursorOn('Alpha')))
  app.write('\u001b[C')
  await settled(() => nativeCursorOn('fix the parser'))
  for (const character of 'docs') {
    app.write(character)
    await sleep(60) // 固定窗:pacing 逐字投喂：整串一次写入时首字符会被当作导航键吞掉
  }
  check(
    'typing filters by title',
    await settled(() => shown().includes('write the docs') && !shown().includes('fix the parser')),
    shown(),
  )
  check('the filtered cursor stands on a real row', await settled(() => cursorOn('write the docs')), shown())
  check('typing in a foreign source hands the native caret to its filter', await settled(() => {
    const cursor = app.cursor()
    const line = app.lines()[cursor.row] ?? ''
    const prefix = line.indexOf('/ docs')
    return cursor.visible && prefix >= 0 && app.cell(cursor.col - 6, cursor.row) === '/'
  }))
  await sleep(120) // 固定窗:pacing Enter 处理步间，无可观测锚点
  app.write('\r')
  check(
    'Enter imports, then opens the deterministic id',
    await settled(() => app.calls.includes('resumeTo:foreign-cc-2'), { timeoutMs: 4_000 }),
    app.calls.join(', '),
  )
  check(
    'the import ran before the open',
    app.calls.indexOf('created:foreign-cc-2') >= 0
      && app.calls.indexOf('created:foreign-cc-2') < app.calls.indexOf('resumeTo:foreign-cc-2'),
    app.calls.join(', '),
  )
  await sleep(120) // 固定窗:pacing 第二次 Enter 前等导入的防重入标记释放
  app.write('\r')
  check(
    'a second Enter opens the existing copy without creating another',
    await settled(() => app.calls.filter(call => call === 'resumeTo:foreign-cc-2').length === 2, { timeoutMs: 4_000 })
      && app.calls.includes('existing:foreign-cc-2')
      && app.calls.filter(call => call === 'created:foreign-cc-2').length === 1,
    app.calls.join(', '),
  )

  app.write('\t')
  check(
    'Tab moves to the next source',
    await settled(() => shown().includes('Codex · sessions in Alpha')),
    shown(),
  )
  const codexPathCount = app.lines().join('\n').split(alphaDir).length - 1
  check('Codex shows the same selected directory once above the panes', (app.lines()[2]?.includes(alphaDir) ?? false) && codexPathCount === 1, app.lines().join('\n'))
  check('switching source clears the query', shown().includes('codex refactor'), shown())
  app.write('\u001b[Z')
  check(
    'Shift+Tab moves back',
    await settled(() => shown().includes('Claude Code · sessions in Alpha') && shown().includes('fix the parser')),
    shown(),
  )
  check('the query stays cleared on the way back', shown().includes('fix the parser') && shown().includes('write the docs'), shown())
  check('a revisited source is listed afresh (nothing kept across tabs)', app.calls.filter(call => call === 'scan:claude-code').length === 2, app.calls.join(', '))
  check('opening the screen probed the sources once', app.calls.filter(call => call === 'probe').length === 1, app.calls.join(', '))

  await app.click('dsh-tui-supervisor-g…')
  check('clicking a rail group selects it', await settled(() => shown().includes('ghost chat')), shown())
  const opened = app.calls.filter(call => call.startsWith('resumeTo')).length
  await app.click('ghost chat')
  check(
    'a conversation whose directory is gone reports it',
    await settled(() => shown().includes('working directory no longer exists'), { timeoutMs: 4_000 }),
    shown(),
  )
  check(
    'and opens nothing',
    app.calls.filter(call => call.startsWith('resumeTo')).length === opened,
    app.calls.join(', '),
  )

  app.write('\u001b[Z')
  await settled(() => shown().includes('Sessions in Alpha'))
  check('Shift+Tab from the first source returns to DSH', shown().includes('free session'), shown())
  app.close()
}

console.log('source tabs: a slow import respects where the user went meanwhile')
{
  // An import of a large conversation takes seconds. Closing the screen while
  // it runs is the user saying "not now": the import may finish, but it must
  // not pull the terminal into that session afterwards.
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const app = await openSupervisor({ registry, cwd: alphaDir, foreign: { ...foreignConfig, importGate: gate } })
  const shown = (): string => app.lines().join('\n')
  await settled(() => (app.lines()[0] ?? '').includes('Claude Code'))
  await app.click('Claude Code')
  await settled(() => shown().includes('fix the parser'))
  await app.click('fix the parser')
  check(
    'the import started and says so',
    await settled(() => app.calls.includes('import:claude-code:cc-1') && shown().includes('Importing fix the parser')),
    shown(),
  )
  app.close()
  release()
  await settled(() => app.calls.includes('created:foreign-cc-1'), { timeoutMs: 4_000 })
  await sleep(150) // 固定窗:pacing 断言的是不该发生的打开，没有正向锚点可轮询
  check(
    'closing the screen before the import landed opens nothing',
    !app.calls.some(call => call.startsWith('resumeTo')),
    app.calls.join(', '),
  )
}
{
  // A notice belongs to the tab that asked: a failure landing after the user
  // moved to another source must not show up under it.
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const app = await openSupervisor({ registry, cwd: alphaDir, foreign: { ...foreignConfig, importGate: gate } })
  const shown = (): string => app.lines().join('\n')
  await settled(() => (app.lines()[0] ?? '').includes('Claude Code'))
  await app.click('Claude Code')
  await app.click('dsh-tui-supervisor-g…')
  await settled(() => shown().includes('ghost chat'))
  await app.click('ghost chat')
  await settled(() => app.calls.includes('import:claude-code:cc-3'))
  app.write('\t')
  await settled(() => shown().includes('Codex · sessions in Alpha'))
  release()
  await sleep(200) // 固定窗:pacing 断言的是不该出现的提示，没有正向锚点可轮询
  check(
    'an import failure that lands on another tab stays off it',
    shown().includes('codex refactor') && !shown().includes('working directory no longer exists'),
    shown(),
  )
  app.close()
}

console.log('source tabs: width degradation in the header')
{
  // Enough sources that the strip cannot fit next to the subtitle, and then
  // not even on its own: the subtitle goes, then the tail folds into `+N`.
  const many = Array.from({ length: 8 }, (_, index) => ({
    agentId: `src-${index}`,
    label: `Source Number ${index}`,
  }))
  const app = await openSupervisor({
    registry,
    cwd: alphaDir,
    foreign: {
      sources: many,
      rows: Object.fromEntries(many.map(source => [source.agentId, [foreignRow({ agentId: source.agentId, key: `${source.agentId}-row`, title: `row of ${source.label}` })]])),
    },
  })
  const header = (): string => app.lines()[0] ?? ''
  await settled(() => header().includes('Source Number 0'))
  check('a crowded header drops the subtitle', !header().includes('switching does not stop them'), header())
  const fold = /\+(\d+)/u.exec(header())
  check('trailing tabs fold into +N', fold !== null && Number(fold[1]) > 0, header())
  check('the last source is folded away', !header().includes('Source Number 7'), header())
  await app.click(`+${fold?.[1] ?? ''}`)
  check(
    'clicking +N lists the folded tabs',
    await settled(() => app.lines().join('\n').includes('Source Number 7')),
    app.lines().join('\n'),
  )
  await app.click('Source Number 7')
  check(
    'picking a folded tab activates it, and it stays drawn',
    await settled(() => app.lines().join('\n').includes('row of Source Number 7') && header().includes('Source Number 7')),
    app.lines().join('\n'),
  )
  app.close()
}

// ── the cache read re-scopes the in-memory slot on every mount ─────────────
//
// The slot is keyed by the CHANNEL, so it would otherwise outlive the provider
// it describes: the same Channel object can be re-bound to another store
// (service replacement, a workspace switch) between two mounts of this screen.
// Every mount that HAS the cache read re-scopes the slot from it, so a
// different snapshot paints — and `undefined`, "this provider's scope cannot
// be read", clears the rows the previous mount left behind. A channel WITHOUT
// the read keeps the slot: that is the pre-persistence path the reopen cases
// above still drive, not something a configured cache may break.

console.log('the cache read re-scopes the slot on every mount')
{
  // The scope changed under the same channel: another process listed, or the
  // channel was re-bound to another store. The mount must paint what the scope
  // says NOW, not the rows this channel's previous mount left in memory.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const first = await mountSupervisor(target)
  check(
    'the first mount paints the scope it was given',
    await settled(() => first.lines().join('\n').includes('free session')),
    first.lines().join('\n'),
  )
  first.close()

  cache.rows = renamedSessions
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'a remount paints the re-scoped rows, not the ones this channel already had',
    await settled(() => {
      const shown = app.lines().join('\n')
      return shown.includes('renamed on disk') && !shown.includes('free session')
    }),
    app.lines().join('\n'),
  )
  gate.resolve()
  await settled(() => target.landed >= 2, { timeoutMs: 4_000 })
  app.close()
}
{
  // An unreadable scope is not a missing method: it clears the slot, so the
  // mount shows the loading path rather than rows belonging to a store this
  // channel no longer describes.
  const cache = cacheCell(sessions)
  const target = makeChannel({ registry, cwd: alphaDir, cache })
  const first = await mountSupervisor(target)
  await settled(() => first.lines().join('\n').includes('free session'))
  first.close()

  cache.rows = undefined
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'an unreadable scope clears the previous mount rows',
    await settled(() => app.lines().join('\n').includes(LOADING_PLACEHOLDER)),
    app.lines().join('\n'),
  )
  check('and none of the stale rows are painted', !app.lines().join('\n').includes('free session'))
  gate.resolve()
  check(
    'the listing then paints the scope it reads',
    await settled(() => app.lines().join('\n').includes('free session'), { timeoutMs: 4_000 }),
    app.lines().join('\n'),
  )
  app.close()
}

{
  // The contrast, and the reason the stub above omits the method rather than
  // answering `undefined`: a channel with NO cache read keeps its slot, so a
  // reopen still paints the previous listing instead of the placeholder.
  const target = makeChannel({ registry, cwd: alphaDir })
  const first = await mountSupervisor(target)
  await settled(() => first.lines().join('\n').includes('free session'))
  first.close()
  const gate = deferred()
  target.plan = { defer: gate.promise }
  const app = await mountSupervisor(target)
  check(
    'a channel without the cache read still reopens on its in-memory rows',
    await settled(() => app.lines().join('\n').includes('free session')),
    app.lines().join('\n'),
  )
  check('and shows no placeholder for them', !app.saw(LOADING_PLACEHOLDER))
  gate.resolve()
  await settled(() => target.landed >= 2, { timeoutMs: 4_000 })
  app.close()
}
// ── another backend's sessions (Phase 4b: the Claude Agent browser) ──────────
console.log('backend browser:')
{
  // The ledger keys a non-DSH session by its backend-qualified reference; the
  // DSH pins file names a Claude row that must NOT read as pinned here, and
  // the backend's own pins file pins another.
  const dataDir = join(fakeHome, '.dsh-tui')
  writeFileSync(join(dataDir, 'session-mounts.json'), JSON.stringify({ version: 1, owners: [{ pid: FOREIGN_PID, startedAt: Date.now(), sessionIds: [HELD_SESSION_ID, 'claude:claude-held'] }] }, null, 2), 'utf8')
  writeFileSync(join(dataDir, 'session-pins.json'), JSON.stringify(['claude-one']), 'utf8')
  mkdirSync(join(dataDir, 'backends', 'claude'), { recursive: true })
  writeFileSync(join(dataDir, 'backends', 'claude', 'session-pins.json'), JSON.stringify(['claude-two']), 'utf8')
  const rows = [
    session({ id: 'claude-current', backendId: 'claude', title: { text: 'claude current', source: 'auto' }, updatedAt: now - 1_000, agentPreset: undefined, model: undefined }),
    session({ id: 'claude-one', backendId: 'claude', title: { text: 'claude one', source: 'auto' }, updatedAt: now - 2_000, agentPreset: undefined, model: undefined }),
    session({ id: 'claude-two', backendId: 'claude', title: { text: 'claude two', source: 'prompt' }, updatedAt: now - 3_000, agentPreset: undefined, model: undefined }),
    session({ id: 'claude-held', backendId: 'claude', title: { text: 'claude held', source: 'auto' }, updatedAt: now - 4_000, agentPreset: undefined, model: undefined }),
  ]
  const calls: string[] = []
  const backend = {
    version: 0,
    cwd: alphaDir,
    working: false,
    agentId: 'claude-current',
    backendCapabilities: { backendId: 'claude', backendLabel: 'Claude Agent', commands: ['new', 'resume', 'rewind', 'fork'] },
    listWorkspaceRegistry: async () => { calls.push('registry'); return registry },
    listForeignSources: async () => { calls.push('probe'); return [] },
    listSessions: async () => rows,
    resumeTo: async (id: string) => { calls.push(`resumeTo:${id}`); return { ok: true } },
    renameSessionTo: async (id: string, title: string) => { calls.push(`rename:${id}:${title}`); return true },
    deleteSession: async (id: string) => { calls.push(`delete:${id}`); return true },
    switchWorkspace: async () => true,
    resolveWorkspace: async (reference: string) => ({ cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }),
    stopBackgroundAgent: async () => true,
    notify: () => {},
    subscribe: () => () => {},
  } as never
  const target: StubChannel = { channel: backend, calls, plan: {}, landed: 0, config: { registry: [], cwd: alphaDir } }
  const app = await mountSupervisor(target)
  const text = (): string => app.lines().join('\n')
  check('the backend browser lists that backend\'s sessions', await settled(() => text().includes('claude current') && text().includes('claude two'), { timeoutMs: 4_000 }), text())
  check('… its one tab names the backend', text().includes('Claude Agent'))
  check('… it never reads the DSH workspace ledger or probes foreign sources', !calls.includes('registry') && !calls.includes('probe'), calls.join(' '))
  const line = (needle: string): string => app.lines().find(row => row.includes(needle)) ?? ''
  check('pins are the backend\'s own (the DSH pins file does not apply)', line('claude two').includes('★') && !line('claude one').includes('★'), `${line('claude two')} | ${line('claude one')}`)
  check('a session another terminal holds under claude:<id> reads as occupied', await settled(() => line('claude held').includes(String(FOREIGN_PID)) || text().includes(`pid ${FOREIGN_PID}`), { timeoutMs: 4_000 }), line('claude held'))
  check('the backend\'s hint offers rename and delete', text().includes('Ctrl+R rename') || (app.write('\u001b[C'), await settled(() => text().includes('Ctrl+R rename'))))
  // → into the list, ↓ past the new-session card to the second row.
  app.write('\u001b[C')
  await settled(() => text().includes('Ctrl+R rename'))
  const focusRow = async (needle: string, up = false): Promise<boolean> => {
    for (let i = 0; i < 8; i += 1) {
      if ((app.lines().find(row => row.includes('❯') && row.includes(needle))) !== undefined) return true
      app.write(up ? '\u001b[A' : '\u001b[B')
      await sleep(60) // 固定窗:pacing 让光标移动渲染一帧
    }
    return app.lines().some(row => row.includes('❯') && row.includes(needle))
  }
  check('the cursor reaches a stored session', await focusRow('claude one'))
  app.write('\u0012')
  check('Ctrl+R opens the rename line with the current title', await settled(() => text().includes('claude one') && text().includes('✎')), text())
  app.write(' (renamed)')
  await settled(() => text().includes('✎ claude one (renamed)'))
  app.write('\r')
  check('… Enter renames through the catalog', await settled(() => calls.includes('rename:claude-one:claude one (renamed)')), calls.join(' '))
  check('… and the screen re-lists', await settled(() => target.calls.length > 0))
  await focusRow('claude two')
  app.write('\u0004')
  check('Ctrl+D asks before deleting', await settled(() => text().includes('Delete session claude two?')), text())
  app.write('\r')
  check('… Enter deletes through the catalog', await settled(() => calls.includes('delete:claude-two')), calls.join(' '))
  check('the cursor reaches the current session', await focusRow('claude current', true))
  app.write('\u0004')
  await sleep(120) // 固定窗:pacing 让确认行渲染一帧
  app.write('\r')
  check('the session this terminal is in is never deleted', await settled(() => text().includes('cannot be deleted')) && !calls.includes('delete:claude-current'), text())
  app.close()
}

console.log('supervisor delete failures surface the specific backend reason')
{
  const reason = 'The session did not release in time'
  const target = makeChannel({
    registry,
    cwd: alphaDir,
    backendId: 'claude',
    sessions: [session({ id: 'delete-specific', backendId: 'claude', title: { text: 'delete specific', source: 'prompt' }, updatedAt: now - 1_000, agentPreset: undefined, model: undefined })],
    deleteSession: async (_id, options) => {
      options?.onError?.(reason)
      return false
    },
  })
  const app = await mountSupervisor(target)
  const text = (): string => app.lines().join('\n')
  try {
    check('the fixture paints the specific-failure session', await settled(() => text().includes('delete specific'), { timeoutMs: 4_000 }), text())
    app.write('\u0004')
    check('Ctrl+D asks before deleting the specific-failure session', await settled(() => text().includes('Delete session delete specific?')), text())
    app.write('\r')
    check('a mapped delete failure shows the backend reason instead of only the generic failure',
      await settled(() => target.calls.includes('delete:delete-specific')
        && text().includes(reason) && !text().includes('Could not delete delete specific')), text())
  } finally {
    app.close()
  }
}
{
  const target = makeChannel({
    registry,
    cwd: alphaDir,
    backendId: 'claude',
    sessions: [session({ id: 'delete-generic', backendId: 'claude', title: { text: 'delete generic', source: 'prompt' }, updatedAt: now - 1_000, agentPreset: undefined, model: undefined })],
    deleteSession: async () => false,
  })
  const app = await mountSupervisor(target)
  const text = (): string => app.lines().join('\n')
  try {
    check('the fixture paints the generic-failure session', await settled(() => text().includes('delete generic'), { timeoutMs: 4_000 }), text())
    app.write('\u0004')
    check('Ctrl+D asks before deleting the generic-failure session', await settled(() => text().includes('Delete session delete generic?')), text())
    app.write('\r')
    check('a false delete without a specific reason keeps the generic failure notice',
      await settled(() => target.calls.includes('delete:delete-generic') && text().includes('Could not delete delete generic')), text())
  } finally {
    app.close()
  }
}

console.log('backend browser: a SECOND cwd is selectable on the rail')
{
  // The backend browser case above lists Claude sessions that all share ONE
  // directory, so it cannot speak for a backend whose history spans several:
  // with no workspace ledger every directory is its own fallback group, and a
  // pick that remembered only "some unregistered group" (a boolean) always
  // resolved to the FIRST one — clicking (or arrowing onto) the second cwd
  // kept showing (and Enter kept resuming) the first one's sessions. The
  // pick must carry the group's own identity, and the automatic default must
  // still follow the terminal's own directory, not the first group.
  const rows = [
    session({ id: 'cwd-a-one', backendId: 'claude', cwd: alphaDir, title: { text: 'claude in alpha', source: 'prompt' }, updatedAt: now - 1_000, agentPreset: undefined, model: undefined }),
    session({ id: 'cwd-b-one', backendId: 'claude', cwd: betaDir, title: { text: 'claude in beta', source: 'prompt' }, updatedAt: now - 2_000, agentPreset: undefined, model: undefined }),
  ]
  const calls: string[] = []
  const backend = {
    version: 0,
    cwd: betaDir,
    working: false,
    agentId: 'cwd-b-one',
    backendCapabilities: { backendId: 'claude', backendLabel: 'Claude Agent', commands: ['new', 'resume', 'rewind', 'fork'] },
    listWorkspaceRegistry: async () => { calls.push('registry'); return registry },
    listSessions: async () => rows,
    resumeTo: async (id: string) => { calls.push(`resumeTo:${id}`); return { ok: true } },
    switchWorkspace: async () => true,
    resolveWorkspace: async (reference: string) => ({ cwd: reference, uri: reference, label: reference, kind: 'local', badge: 'LOCAL' }),
    stopBackgroundAgent: async () => true,
    notify: () => {},
    subscribe: () => () => {},
  } as never
  const target: StubChannel = { channel: backend, calls, plan: {}, landed: 0, config: { registry: [], cwd: betaDir } }
  const app = await mountSupervisor(target)
  const shown = (): string => app.lines().join('\n')
  await settled(() => shown().includes('History only · alpha') && shown().includes('History only · beta'), { timeoutMs: 6_000 })
  check('the rail opens on the terminal own cwd group, not the first one', await settled(() => shown().includes('Sessions in beta')), shown())
  check('… and shows that directory\'s session', shown().includes('claude in beta') && !shown().includes('claude in alpha'), shown())
  check('the workspace ledger is never read without the capability', !calls.includes('registry'), calls.join(' '))

  // Click the OTHER group by its rail row (the row's own history-only line,
  // which the pane never prints), then click back: the second pick is what
  // used to collapse onto the first group.
  await app.click('History only · alpha')
  check('clicking the other cwd group shows its sessions', await settled(() => shown().includes('Sessions in alpha') && shown().includes('claude in alpha')), shown())
  await app.click('History only · beta')
  check('clicking back to the second-picked group really switches', await settled(() => shown().includes('Sessions in beta') && shown().includes('claude in beta')), shown())

  // Enter follows the VISIBLE pane: with beta's session on screen it must
  // resume beta's row, never the first directory's.
  app.write('\u001b[C')
  await sleep(60) // 固定窗:pacing 按键步间：焦点切换无可观测锚点
  app.write('\u001b[B')
  await sleep(60) // 固定窗:pacing 让光标移动渲染一帧
  app.write('\r')
  check('Enter resumes the session the pane is showing', await settled(() => calls.includes('resumeTo:cwd-b-one'), { timeoutMs: 4_000 }), calls.join(' '))
  check('… and not the first directory\'s session', !calls.includes('resumeTo:cwd-a-one'), calls.join(' '))
  app.close()

  // The keyboard rail (↓) must move the SELECTION with the cursor. Both
  // worlds start from a known place — alpha, picked by hand above — so the
  // move onto beta is what is under test, not the default.
  const second = await mountSupervisor(target)
  const secondShown = (): string => second.lines().join('\n')
  await settled(() => secondShown().includes('History only · alpha'), { timeoutMs: 6_000 })
  await second.click('History only · alpha')
  await settled(() => secondShown().includes('Sessions in alpha'))
  second.write('\u001b[B')
  check('moving the rail cursor onto the second cwd selects it', await settled(() => secondShown().includes('Sessions in beta') && secondShown().includes('claude in beta')), secondShown())
  second.close()
}
console.log(failures === 0 ? '\nAll session-supervisor checks passed.' : `\n${failures} check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
