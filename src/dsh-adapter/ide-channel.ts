/**
 * IDE selection channel (PR-B groundwork): the dsh-tui side of a loopback
 * WebSocket link with a companion IDE extension (dsh-tui-vscode). The
 * extension broadcasts caret-selection changes; the TUI consumes them to
 * attach `<attached-file …>` blocks at submit time (ADR-001).
 *
 * Discovery has two paths (DESIGN D4):
 *   1. env direct — DSH_TUI_IDE_PORT + DSH_TUI_IDE_TOKEN, injected when the
 *      extension spawns this TUI itself;
 *   2. lock scan — `~/.dsh-tui/ide/*.lock` files written by the extension
 *      ({port, token, workspaceFolders, pid}); locks whose workspaceFolders
 *      match the session cwd connect first.
 *
 * Both paths fail → silent degradation (AC-4): no error, connected=false,
 * every other TUI feature unaffected. Discovery retries with a bounded,
 * chained backoff while the channel has NEVER connected; once a
 * connection is established, a drop stays disconnected — no auto-reconnect
 * (degrade-on-drop is the design). Retry attempts are reported through
 * logForDebugging — stderr, and only when DSH_TUI_DEBUG is set — so a field
 * report can say whether the dials happened; the reason categories never
 * carry the handshake token. The client is Node's native WebSocket global
 * (engines ^22.19 || >=24, D5) — zero dependencies.
 *
 * Equally specific distinct windows stop automatic discovery and report
 * how to launch from the intended window.
 *
 * Protocol constants here are a cross-repo contract (the extension's server
 * side implements the mirror); changing them requires updating both ends
 * plus ADR-001 (DESIGN §9.5). Protocol version 2:
 * - Handshake: the client's first frame is
 *   `{"method":"ide/hello","params":{"token","protocolVersion"}}`; the
 *   server validates the token and answers
 *   `{"method":"ide/hello_ack","params":{"protocolVersion",
 *   "workspaceFolders"}}`. The client is connected only after a valid ack —
 *   a wrong token closes the socket and the client tries its next
 *   candidate.
 * - Notifications: `{"method":"selection_changed","params":{path,
 *   startLine, endLine, isEmpty, text, documentVersion}}` — coordinates are
 *   0-based, and `text` carries the editor buffer's own selection text
 *   (unsaved edits included); the TUI attaches that text verbatim and only
 *   falls back to reading the file from disk for protocol-1 pushes.
 */

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logForDebugging } from '../utils/debug.js'
import { DATA_DIR } from '../utils/paths.js'

/** Env var carrying the extension's loopback WS port (spawn-injected). */
export const IDE_PORT_ENV = 'DSH_TUI_IDE_PORT'
/** Env var carrying the extension's handshake token (spawn-injected). */
export const IDE_TOKEN_ENV = 'DSH_TUI_IDE_TOKEN'

/** Handshake frame the client must send as its very first message. */
const HELLO_METHOD = 'ide/hello'
/**
 * Ack frame a protocol-2 server must answer with once the hello token is
 * validated. Until it arrives the client is NOT connected: a server that
 * rejects the token just closes, and the client moves on to the next
 * candidate instead of mistaking an open socket for an authenticated one
 * (maintainer review round 3).
 */
const HELLO_ACK_METHOD = 'ide/hello_ack'
/** Wire protocol this client speaks; hello_ack carries the server's value. */
export const IDE_PROTOCOL_VERSION = 2
/** Selection notification method broadcast by the extension. */
const SELECTION_METHOD = 'selection_changed'
/**
 * Per-attempt connection budget across that attempt's candidates, in
 * milliseconds. Each attempt gets a fresh budget; the retry schedule below,
 * not this value, is what bounds the connect phase.
 */
const CONNECT_BUDGET_MS = 300

/**
 * Chained delays before each retry, applied ONLY while the channel has never
 * connected: each delay starts when the previous attempt FAILED, so
 * an event-loop stall delays the next dial instead of collapsing the window
 * into one tick. When the list is exhausted the channel degrades to
 * disconnected and dials no more.
 */
const CONNECT_RETRY_DELAYS_MS = [500, 1500, 3000, 6000]

/**
 * Test seam for start(): production callers pass nothing and get
 * the real retry cadence. Verifiers inject a fast schedule to prove the window
 * exhausts without waiting for the real ~12s.
 */
export type IdeChannelStartOptions = {
  /** Chained delays between attempts; an empty array disables retries. */
  retryDelaysMs?: readonly number[]
  /** Per-attempt budget across that attempt's candidates (default 300ms). */
  attemptTimeoutMs?: number
}

/** Where the extension advertises its loopback server (`~/.dsh-tui/ide`). */
export function ideLockDir(dataDir: string = DATA_DIR): string {
  return join(dataDir, 'ide')
}

/** Connection target resolved from the spawn environment. */
export type IdeChannelConfig = {
  port: number
  token: string
}

/**
 * Parse the direct-connect environment. Returns undefined when the pair is
 * absent or malformed — port must be an integer within 1..65535 and the
 * token non-empty — so a bad env degrades to lock discovery instead of
 * throwing.
 */
export function envDirect(env: NodeJS.ProcessEnv): IdeChannelConfig | undefined {
  const portRaw = env[IDE_PORT_ENV]
  const token = env[IDE_TOKEN_ENV]
  if (typeof portRaw !== 'string' || portRaw === '') return undefined
  if (typeof token !== 'string' || token === '') return undefined
  const port = Number(portRaw)
  if (!Number.isSafeInteger(port)) return undefined
  if (port < 1 || port > 65535) return undefined
  return { port, token }
}

/**
 * A parsed `*.lock` file: the extension's advertisement of its loopback
 * server. workspaceFolders holds the absolute paths of its open workspace
 * roots.
 */
export type LockEntry = {
  port: number
  token: string
  workspaceFolders: string[]
  pid: number
}

/** Snapshot carried by a `selection_changed` notification. */
export type SelectionSnapshot = {
  /** Workspace-relative or absolute file path, as the extension reports it. */
  path: string
  /** First selected line, 0-based. */
  startLine: number
  /** Last selected line, 0-based inclusive. */
  endLine: number
  /** True when the editor selection collapsed to nothing. */
  isEmpty: boolean
  /**
   * Protocol 2: the editor buffer's OWN text for the selection (unsaved
   * edits included), exactly what the user saw when selecting. Always
   * present from a v2 extension (the handshake gates on a v2 ack, so an
   * older extension never gets connected); a missing/empty value only
   * occurs on a degenerate push and falls back to reading the file from
   * disk, which can differ from the editor for unsaved buffers.
   */
  text?: string
  /** Protocol 2: the editor document version the text came from. */
  documentVersion?: number
}

/**
 * Validate an inbound `ide/hello_ack` frame. Returns the server's protocol
 * version and workspace folders, or undefined for anything else — wrong
 * method, malformed envelope, or a version this client does not speak (both
 * ends ship together, so a mismatch is a foreign server and must not be
 * treated as connected).
 */
export function parseHelloAck(message: unknown): {
  protocolVersion: number
  workspaceFolders: string[]
} | undefined {
  if (message === null || typeof message !== 'object') return undefined
  const record = message as Record<string, unknown>
  if (record.method !== HELLO_ACK_METHOD) return undefined
  const params = record.params
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return undefined
  const payload = params as Record<string, unknown>
  const version = payload.protocolVersion
  const folders = payload.workspaceFolders
  if (typeof version !== 'number' || !Number.isSafeInteger(version)) return undefined
  if (version !== IDE_PROTOCOL_VERSION) return undefined
  if (!Array.isArray(folders) || !folders.every(folder => typeof folder === 'string')) {
    return undefined
  }
  return { protocolVersion: version, workspaceFolders: folders }
}

/**
 * Normalize a path for comparison: backslashes folded to forward slashes,
 * trailing slashes stripped, case folded when the platform's filesystem is
 * case-insensitive (same semantics as channel.ts normalizeCwd — sessions.ts
 * precedent). Exported so verifiers can pin the Windows behavior.
 */
export function normalizeIdePath(path: string, caseInsensitive: boolean): string {
  const normalized = path === '/' ? '/' : path.replace(/\\/g, '/').replace(/\/+$/, '')
  return caseInsensitive ? normalized.toLowerCase() : normalized
}

function platformCaseInsensitive(): boolean {
  return process.platform === 'win32' || process.platform === 'darwin'
}

/**
 * Read and parse one lock file. Returns undefined for unreadable or
 * malformed content (broken JSON, wrong field types) — a single bad lock
 * must never break the whole scan.
 */
export function readLockEntry(file: string): LockEntry | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const port = record.port
  const token = record.token
  const folders = record.workspaceFolders
  if (typeof port !== 'number' || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return undefined
  }
  if (typeof token !== 'string' || token === '') return undefined
  if (!Array.isArray(folders) || !folders.every(folder => typeof folder === 'string')) {
    return undefined
  }
  const pid = record.pid
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid)) return undefined
  return { port, token, workspaceFolders: folders, pid }
}

/**
 * True when a process id is currently alive (used to skip stale locks whose
 * owning extension already exited). `process.kill(pid, 0)` probes existence
 * without signalling; a missing process throws ESRCH and reads as dead.
 * Same user, so no permission false-negatives for the loopback's own locks.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Scan a lock directory and return the candidates whose workspaceFolders
 * actually CONTAIN the session cwd, most-specific root first; ties keep
 * directory order (stable sort). Malformed and stale locks are skipped, and
 * an unmatched lock is NOT a candidate at all — dialing another workspace's
 * IDE would attach that project's selections here (maintainer review round 3:
 * "unmatched trails every match" used to make start() connect to an
 * unrelated window when nothing matched). Never throws — an unreadable
 * directory degrades to an empty list.
 *
 * `pid` is part of the lock contract and reserved for future disambiguation
 * (DESIGN R5); matching currently relies on workspaceFolders only.
 */
export function pickLockCandidates(lockDir: string, cwd: string, pid?: number): LockEntry[] {
  void pid
  return rankLockCandidates(lockDir, cwd).map(({ entry }) => entry)
}

function rankLockCandidates(lockDir: string, cwd: string): Array<{ entry: LockEntry; matchLength: number }> {
  let names: string[]
  try {
    names = readdirSync(lockDir)
      .filter(name => name.endsWith('.lock'))
      .sort()
  } catch {
    return []
  }
  const caseInsensitive = platformCaseInsensitive()
  const cwdNorm = normalizeIdePath(cwd, caseInsensitive)
  const entries: Array<{ entry: LockEntry; matchLength: number }> = []
  for (const name of names) {
    const entry = readLockEntry(join(lockDir, name))
    // Stale lock: the extension that wrote it has already exited — a dead
    // process can no longer own the handshake token, so never dial it
    // (maintainer review round 2: stale locks could otherwise win discovery).
    if (entry === undefined || !isProcessAlive(entry.pid)) continue
    // Boundary-checked prefix: `/repo/a` must NOT match a cwd of `/repo/abc`
    // (another workspace's window), only `/repo/a` itself or a path under it.
    // Without the separator guard the wrong window's lock is dialed first and
    // its selections attach here. The POSIX root `/` matches every absolute
    // cwd WITHOUT a `//` boundary. `matchLength` records the longest matching
    // workspace root so candidates rank most-specific-first below.
    let matchLength = 0
    for (const folder of entry.workspaceFolders) {
      const root = normalizeIdePath(folder, caseInsensitive)
      if (root === '') continue
      const hits = root === '/'
        ? cwdNorm.startsWith('/')
        : cwdNorm === root || cwdNorm.startsWith(`${root}/`)
      if (hits && root.length > matchLength) matchLength = root.length
    }
    // No workspace folder covers the session cwd → not a candidate. Keeping
    // unmatched locks "for later" is how a foreign project's selections ended
    // up attachable here (see the doc comment above).
    if (matchLength === 0) continue
    entries.push({ entry, matchLength })
  }
  // Most-specific-first: a `/repo` workspace lock must precede the root `/`
  // fallback when both match the same cwd (coderabbit review).
  return entries.sort((left, right) => right.matchLength - left.matchLength)
}

/** Explicit env first, then unique workspace tiers up to the first tie. */
function discoverTargets(env: NodeJS.ProcessEnv, lockDir: string, cwd: string): {
  targets: IdeChannelConfig[]
  ambiguous: boolean
} {
  const direct = envDirect(env)
  const targets: IdeChannelConfig[] = direct === undefined ? [] : [direct]
  const ranked = rankLockCandidates(lockDir, cwd)
  for (let i = 0; i < ranked.length;) {
    const { entry, matchLength } = ranked[i++]!
    while (i < ranked.length && ranked[i]!.matchLength === matchLength) {
      const other = ranked[i++]!.entry
      if (other.port !== entry.port || other.token !== entry.token) return { targets, ambiguous: true }
    }
    targets.push({ port: entry.port, token: entry.token })
  }
  return { targets, ambiguous: false }
}

/**
 * Validate one inbound notification as a `selection_changed` frame. Returns
 * undefined for anything else — wrong method, malformed envelope, missing or
 * out-of-range coordinates (endLine >= startLine >= 0, non-empty path).
 */
export function parseSelectionChanged(message: unknown): SelectionSnapshot | undefined {
  if (message === null || typeof message !== 'object') return undefined
  const record = message as Record<string, unknown>
  if (record.method !== SELECTION_METHOD) return undefined
  const params = record.params
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return undefined
  const payload = params as Record<string, unknown>
  const path = payload.path
  const startLine = payload.startLine
  const endLine = payload.endLine
  const isEmpty = payload.isEmpty
  if (typeof path !== 'string' || path === '') return undefined
  if (typeof startLine !== 'number' || !Number.isSafeInteger(startLine) || startLine < 0) {
    return undefined
  }
  if (typeof endLine !== 'number' || !Number.isSafeInteger(endLine) || endLine < startLine) {
    return undefined
  }
  if (typeof isEmpty !== 'boolean') return undefined
  // Protocol 2 optional fields. A v2 extension always sends text; the
  // fallback when it is missing is the disk read (see SelectionSnapshot).
  const text = payload.text
  const documentVersion = payload.documentVersion
  const snapshot: SelectionSnapshot = { path, startLine, endLine, isEmpty }
  if (typeof text === 'string' && text !== '') snapshot.text = text
  if (typeof documentVersion === 'number' && Number.isSafeInteger(documentVersion)) {
    snapshot.documentVersion = documentVersion
  }
  return snapshot
}

type SelectionListener = (snapshot: SelectionSnapshot) => void

/**
 * What one consumed selection contributed to a submitted message, recorded
 * next to the user row so the transcript can render a "Selected N lines
 * from <file>" indicator (T06). `lines` is the number of lines actually
 * attached after clamping — the truth the model received, not the request.
 */
export type SelectionAttachedInfo = {
  lines: number
  path: string
}

/**
 * What one dial resolved with: connected, the reason it failed, or
 * `cancelled` when stop()/rebind() moved the generation mid-dial (the
 * caller's generation check discards that one, so it never becomes a retry
 * reason). Reasons are categories only — no token, port or peer address.
 */
type DialOutcome = 'connected' | 'timeout' | 'error' | 'closed' | 'rejected' | 'cancelled'

/** Why one attempt failed: the last dial's reason, or the attempt never got
 *  a dial to fail (no candidate / per-attempt budget already spent). */
type AttemptFailure = 'timeout' | 'error' | 'closed' | 'rejected' | 'no-candidates' | 'budget-exhausted'

/** The dial in flight: its per-attempt budget timer and the resolver that
 *  settles its promise. See teardown() for why both are needed. */
type PendingDial = { timer: ReturnType<typeof setTimeout>; settle: () => void }

/**
 * Connection lifecycle: idle → connecting (env first,
 * then lock candidates under one per-attempt budget) → connected, or silently
 * disconnected once the bounded retry window is exhausted. While the channel
 * has NEVER connected, a failed attempt schedules the next one from a private
 * timer (0.5/1.5/3/6s) — the public start() cannot drive that because it
 * returns early unless the state is idle. Once connected, an error or drop
 * degrades to disconnected and is NOT retried (degrade-on-drop is the design).
 * The latest non-empty selection stays available after consumption so
 * consecutive submits can reuse it; an isEmpty notification clears it.
 */
export class IdeChannel {
  private socket: WebSocket | null = null
  private pendingSocket: WebSocket | null = null
  private state: 'idle' | 'connecting' | 'connected' | 'disconnected' = 'idle'
  private current: SelectionSnapshot | undefined = undefined
  /** Bumped on every start() and stop(): in-flight dials check it in
   *  `finish`, and attempt() checks it before every dial and before
   *  scheduling a retry, so a stopped channel can neither be revived by a
   *  late onopen/ack nor keep dialing candidates or retries (maintainer
   *  review rounds 2–3). */
  private generation = 0
  /** Env/lockDir of the last start(), reused by rebind() so a cwd change
   *  rediscovers against the same environment it originally connected in. */
  private startEnv: NodeJS.ProcessEnv = process.env
  private startLockDir: string = ideLockDir()
  /** Session cwd of the last start(), re-read on every retry attempt so a
   *  lock written after startup can still be discovered. */
  private startCwd: string = process.cwd()
  /** Retry schedule and per-attempt budget from start(); the defaults are the
   *  production policy, the options are the D11 test seam. */
  private retryDelays: readonly number[] = CONNECT_RETRY_DELAYS_MS
  private attemptTimeoutMs: number = CONNECT_BUDGET_MS
  /** Number of retries already scheduled in the current connect phase. */
  private retryStep = 0
  /** 1-based number of the attempt in flight — retryStep counts SCHEDULED
   *  retries, so the first attempt is #1. The retry diagnostics report it. */
  private get attemptNumber(): number {
    return this.retryStep + 1
  }
  /** The single pending retry timer (the chain never has more than one). */
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * The one dial in flight. Registered on the instance so teardown() can end
   * it: it clears the budget timer AND settles the promise, because teardown
   * also detaches the socket handlers — clearing the timer alone would leave
   * start() waiting for a deadline that no longer exists. This is why stop()
   * converges immediately instead of when the budget would have expired.
   */
  private dial: PendingDial | null = null
  /** Workspace folders the connected server reported in hello_ack. */
  private ackedWorkspaceFolders: string[] | undefined = undefined
  private readonly listeners = new Set<SelectionListener>()

  constructor(private readonly onAmbiguous?: (current: () => boolean) => void) {}

  /** Deliver terminal discovery results after Channel construction finishes. */
  private finishDiscovery(operation: number, ambiguous: boolean): void {
    if (operation !== this.generation) return
    this.state = 'disconnected'
    const report = this.onAmbiguous
    if (!ambiguous || !report) return
    void Promise.resolve().then(() => {
      if (operation === this.generation) return report(() => operation === this.generation)
    }).catch(() => {})
  }

  /** True only while the loopback link is up. */
  get connected(): boolean {
    return this.state === 'connected'
  }

  /** Workspace folders the connected server acked with, or undefined while
   *  not connected (test/introspection seam for the cwd-coverage rule). */
  get workspaceFolders(): string[] | undefined {
    return this.ackedWorkspaceFolders
  }

  /** Latest non-empty selection, or undefined (never consumed-clearing). */
  get selection(): SelectionSnapshot | undefined {
    return this.current
  }

  /**
   * Subscribe to every selection notification, including empty ones.
   * @returns An unsubscribe handle.
   */
  onSelection(listener: SelectionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Discover and connect. All arguments are injectable so callers (and
   * verifiers) can pin the environment, lock directory and session cwd;
   * defaults read the live process values. Resolves without throwing in
   * every outcome — check `connected` afterwards.
   *
   * Only the first attempt is awaited, exactly like the old single-shot
   * discovery: a failure leaves the state at `connecting` and the private
   * retry timer keeps trying for the bounded window. `options` is a test seam
   * — production callers pass nothing and get the real
   * cadence; verifiers use it to exhaust the window in milliseconds.
   */
  async start(
    env: NodeJS.ProcessEnv = process.env,
    lockDir: string = ideLockDir(),
    cwd: string = process.cwd(),
    options: IdeChannelStartOptions = {},
  ): Promise<void> {
    if (this.state !== 'idle') return
    this.generation++
    // Operation token for the WHOLE connect phase (maintainer review round
    // 3): stop()/rebind() bump the generation; dials in flight check it in
    // `finish`, and attempt() checks it before every dial and retry — a stop
    // mid-connect cancels the whole start, not just the one dial it
    // interrupted (later candidates used to still connect after a stop).
    const operation = this.generation
    this.startEnv = env
    this.startLockDir = lockDir
    this.startCwd = cwd
    this.retryDelays = options.retryDelaysMs ?? CONNECT_RETRY_DELAYS_MS
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? CONNECT_BUDGET_MS
    this.retryStep = 0
    this.state = 'connecting'
    await this.attempt(operation)
  }

  /** Drop the link (if any) and mark the channel disconnected. Cancels the
   *  pending retry timer and any dial still pending: the generation bump
   *  invalidates its finish, and the pending socket is aborted so a late
   *  onopen/ack can never re-connect. Cached selection state goes with the
   *  link — a stopped channel must not keep serving the old window's
   *  snapshot to anyone who reads `selection` / `workspaceFolders`
   *  (degradeToDisconnected already does this; stop() used to leave both
   *  behind, contradicting rebind()'s own contract). */
  stop(): void {
    this.generation++
    this.clearRetryTimer()
    this.teardown()
    this.state = 'disconnected'
    this.current = undefined
    this.ackedWorkspaceFolders = undefined
  }

  /**
   * Re-target the channel after the session cwd changed (/workspace, /resume
   * adopting another session, ...). The old link belongs to the old
   * workspace — a selection pushed there must never attach into the new one
   * — so drop it (stop() clears the cached selection and the acked folders)
   * and rediscover against the new cwd with the env/lockDir start() was last
   * given (maintainer review
   * round 3: clearing the cached selection used to keep the stale link, and
   * the terminal-on-disconnect design meant a plain stop() could never
   * reconnect; rebind() is the one sanctioned way back to idle).
   */
  async rebind(cwd: string): Promise<void> {
    this.stop()
    this.state = 'idle'
    await this.start(this.startEnv, this.startLockDir, cwd)
  }

  /**
   * One discovery attempt: re-read the candidates, dial them under this
   * attempt's budget, and schedule the next retry when all fail. The first
   * attempt is awaited inline by start(); later ones run from the retry
   * timer. The entry guard is what makes the private entry viable — a timer
   * callback into the public start() would silently no-op on its
   * `state !== 'idle'` check while we stay `connecting`, and the retry would
   * never happen. Returns without touching the state
   * when the generation moved (stop()/rebind()) or a different owner already
   * connected.
   */
  private async attempt(operation: number): Promise<void> {
    if (operation !== this.generation || this.state !== 'connecting') return
    // Discovery is re-run on EVERY attempt: the extension may write its lock
    // file only after this process started (env-direct is the other path),
    // and a candidate that went stale must not be dialed forever.
    const { targets, ambiguous } = discoverTargets(this.startEnv, this.startLockDir, this.startCwd)
    const deadline = Date.now() + this.attemptTimeoutMs
    let failure: AttemptFailure = targets.length === 0 ? 'no-candidates' : 'budget-exhausted'
    for (const target of targets) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      if (operation !== this.generation || this.state !== 'connecting') return
      const outcome = await this.tryConnect(target, remaining, operation)
      if (outcome === 'connected') {
        // A selection listener may rebind before this continuation resumes.
        if (operation !== this.generation) return
        this.clearRetryTimer()
        return
      }
      // 'cancelled' means stop()/rebind() took the generation; the guard below
      // returns without logging, so it must not masquerade as a reason.
      if (outcome !== 'cancelled') failure = outcome
    }
    if (operation !== this.generation || this.state !== 'connecting') return
    // A tie is a terminal refusal, including when a background retry first
    // observes it after the initial start() promise has already resolved.
    if (ambiguous) {
      this.finishDiscovery(operation, true)
      return
    }
    logForDebugging(`ide-channel: attempt ${this.attemptNumber} failed (${failure})`)
    this.scheduleRetry(operation)
  }

  /**
   * Chain the next attempt AFTER the current failure (never from a fixed
   * start-time schedule): a stalled loop delays one attempt instead of firing
   * several dials in the same tick, and each attempt gets a fresh budget.
   * Exhausting the delays is the only path from `connecting` to
   * `disconnected` here; a successful connect clears the timer in attempt().
   */
  private scheduleRetry(operation: number): void {
    if (this.retryStep >= this.retryDelays.length) {
      logForDebugging(`ide-channel: giving up after ${this.attemptNumber} attempts`)
      this.state = 'disconnected'
      return
    }
    const delay = this.retryDelays[this.retryStep]
    this.retryStep++
    logForDebugging(`ide-channel: retry scheduled in ${delay}ms`)
    const timer = setTimeout(() => {
      if (this.retryTimer === timer) this.retryTimer = null
      void this.attempt(operation)
    }, delay)
    // A background retry must never keep the process (or a test run) alive.
    timer.unref()
    this.retryTimer = timer
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return
    clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private teardown(): void {
    const socket = this.socket
    this.socket = null
    const pending = this.pendingSocket
    this.pendingSocket = null
    if (socket !== null) {
      this.detach(socket)
      this.abort(socket)
    }
    if (pending !== null && pending !== socket) {
      this.detach(pending)
      this.abort(pending)
    }
    // End the dial in flight here: the detach above removed the handlers that
    // would otherwise resolve it, so dropping the budget timer alone would
    // leave start() unresolved instead of converging on stop().
    const dial = this.dial
    this.dial = null
    if (dial !== null) {
      clearTimeout(dial.timer)
      dial.settle()
    }
  }

  private detach(socket: WebSocket): void {
    socket.onopen = null
    socket.onmessage = null
    socket.onerror = null
    socket.onclose = null
  }

  /** Close without waiting; closing a CONNECTING socket cancels the dial. */
  private abort(socket: WebSocket): void {
    try {
      socket.close()
    } catch {
      // Already closed or half-open — degradation must never throw.
    }
  }

  /**
   * Dial one candidate and complete the token handshake. Resolves `connected`
   * only when the server answered `ide/hello_ack` with a matching protocol
   * version — an OPEN socket alone proves nothing: a wrong-token server
   * accepts the WS upgrade and then closes, and treating open as connected
   * used to strand the client on a rejected candidate (maintainer review
   * round 3). Anything slower than `timeoutMs`, any error, or any first
   * frame that is not a valid v2 ack resolves its failure category instead.
   */
  private tryConnect(target: IdeChannelConfig, timeoutMs: number, operation: number): Promise<DialOutcome> {
    return new Promise(resolve => {
      let settled = false
      let helloSent = false
      const gen = operation
      let socket: WebSocket
      try {
        socket = new WebSocket(`ws://127.0.0.1:${target.port}`)
      } catch {
        resolve('error')
        return
      }
      // Track the in-flight dial so stop() can abort it directly (not just
      // via the generation guard) — cancel the CONNECTING socket to unblock
      // the promise instead of letting it spin until the budget ends.
      this.pendingSocket = socket
      const finish = (outcome: DialOutcome) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.dial !== null && this.dial.timer === timer) this.dial = null
        this.detach(socket)
        // A stop() between dial and ack bumped the generation: this dial
        // belongs to a cancelled session — drop it, never become connected.
        if (gen !== this.generation) {
          this.abort(socket)
          resolve('cancelled')
          return
        }
        if (this.pendingSocket === socket) this.pendingSocket = null
        if (outcome !== 'connected') {
          this.abort(socket)
          resolve(outcome)
          return
        }
        this.socket = socket
        this.state = 'connected'
        this.attachMessageHandler(socket)
        resolve('connected')
      }
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      // Registered after the timer exists so teardown() can end the dial at
      // once — a stop() must not wait out the budget it just cancelled.
      this.dial = { timer, settle: () => finish('cancelled') }
      socket.onopen = () => {
        try {
          socket.send(JSON.stringify({
            method: HELLO_METHOD,
            params: { token: target.token, protocolVersion: IDE_PROTOCOL_VERSION },
          }))
          helloSent = true
        } catch {
          finish('error')
        }
      }
      socket.onmessage = event => {
        if (!helloSent || settled) return
        let parsed: unknown
        try {
          parsed = JSON.parse(String(event.data))
        } catch {
          finish('rejected')
          return
        }
        const ack = parseHelloAck(parsed)
        // Both ends ship together: a first frame that is not a valid v2 ack
        // (wrong version, wrong method, garbage) fails this candidate.
        if (ack === undefined) {
          finish('rejected')
          return
        }
        this.ackedWorkspaceFolders = ack.workspaceFolders
        finish('connected')
      }
      socket.onerror = () => finish('error')
      socket.onclose = () => finish('closed')
    })
  }

  private attachMessageHandler(socket: WebSocket): void {
    socket.onmessage = event => {
      let parsed: unknown
      try {
        parsed = JSON.parse(String(event.data))
      } catch {
        return
      }
      const snapshot = parseSelectionChanged(parsed)
      if (snapshot === undefined) return
      this.current = snapshot.isEmpty ? undefined : snapshot
      for (const listener of [...this.listeners]) listener(snapshot)
    }
    socket.onclose = () => this.degradeToDisconnected(socket)
    socket.onerror = () => this.degradeToDisconnected(socket)
  }

  private degradeToDisconnected(socket: WebSocket): void {
    if (this.socket !== socket) return
    this.socket = null
    this.detach(socket)
    this.state = 'disconnected'
    this.ackedWorkspaceFolders = undefined
    // A dead connection's selection is stale: clear the cached snapshot and
    // tell subscribers — the badge and submit auto-attach must not keep
    // using whatever was selected before the disconnect.
    const stale = this.current
    this.current = undefined
    if (stale !== undefined) {
      for (const listener of [...this.listeners]) listener({ ...stale, isEmpty: true })
    }
  }
}
