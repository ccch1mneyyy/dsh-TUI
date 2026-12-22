/**
 * Lightweight boot & restart metadata helpers split out of `src/update.ts`.
 *
 * Kept strictly free of third-party dependencies (`semver`, `i18n`, `termio`,
 * installer helpers) so `host-entry.ts` and early boot paths can log restart
 * breadcrumbs or read runtime/profile metadata without pulling the full
 * updater graph. `src/update.ts` re-exports everything from here.
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { parseBackendId, type KernelBackendId } from './kernelPrefs.js'
import { DATA_DIR } from './utils/paths.js'

/**
 * env marker on every replacement (/restart, /update, kernel switch): it is
 * started with the original app arguments, so a command-line prompt in them
 * was already sent by the first process and must not be sent again.
 */
export const LAUNCH_PROMPT_SENT_ENV = 'DSH_TUI_LAUNCH_PROMPT_SENT'

/**
 * Field-diagnosis log for the /restart terminal handoff, appended by BOTH
 * processes: the exiting TUI logs the funnel path, the spawned replacement
 * logs its boot progress, and every line carries pid + timestamp — so a
 * handoff that dies at any stage (loader entry, TTY gate, session resume,
 * even after the parent's survival window) leaves breadcrumbs on disk even
 * when nothing reaches the already-confused terminal. Diagnosis only: every
 * write is best effort and must never break the handoff itself.
 */
const RESTART_LOG = join(DATA_DIR, 'restart.log')
/** Cap so a long debugging streak cannot grow the log unbounded. */
const RESTART_LOG_MAX_BYTES = 256 * 1024

function writeRestartLine(line: string): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    appendFileSync(RESTART_LOG, `${new Date().toISOString()} pid=${process.pid} ${line}\n`)
  } catch {
    // Diagnosis only.
  }
}

/**
 * Append a /restart handoff event to ~/.dsh-tui/restart.log.
 * @param event - Short stable event name.
 * @param data - Small JSON-safe detail (never credentials or session text).
 */
export function logRestartEvent(event: string, data?: Record<string, unknown>): void {
  writeRestartLine(`${event}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`)
}

/**
 * `~/.dsh-tui/last-run.json`: which kernel and session the most recent TUI
 * instance ran, written at boot (plugin.ts) and refreshed by the exit funnel.
 * The launcher's safe-mode retry reads it. After a kernel switch the
 * launcher's own env still names the original backend, so retrying from that
 * env would reopen the old kernel, or hand a DSH session id to a Claude boot.
 * kernel.json has the backend but not the session or when it was written.
 */
export interface LastRunRecord {
  /** The kernel THIS instance ran on (Config domain: KernelBackendId). */
  readonly backendId: KernelBackendId
  /** The resumable session id on that backend; '' = nothing resumable (the
   *  retry cold-starts the backend instead of resuming across domains). */
  readonly sessionId: string
  /** The session's working directory (diagnostics; the retry keeps the
   *  launch cwd, it does not chdir from this field). */
  readonly cwd: string
  /** Which boot wrote this record (pid+clock id; diagnostics and
   *  generation comparisons). */
  readonly attemptId: string
  /** epoch-ms stamp (added by writeLastRunRecord): the launcher compares it
   *  against its own start to tell this-chain records from a previous
   *  launch's leftovers. */
  readonly updatedAt: number
  /** Writer pid (diagnostics). */
  readonly pid?: number
}

const LAST_RUN_FILE = join(DATA_DIR, 'last-run.json')

/** Windows rename retry cell (kernelPrefs writeKernelPrefs precedent). */
const lastRunWaitCell = new Int32Array(new SharedArrayBuffer(4))

/**
 * Stamp the last-run record atomically (tmp + rename, so the launcher's read
 * never sees half a file). Best effort, never throws: a failed stamp only
 * degrades the launcher's retry to its legacy sniffing path.
 * @param record - Identity without updatedAt (stamped here, one clock).
 * @param file - Path override (verify scripts point at a temp dir).
 */
export function writeLastRunRecord(
  record: Omit<LastRunRecord, 'updatedAt'>,
  file: string = LAST_RUN_FILE,
): void {
  const temporary = join(dirname(file), `.last-run.${process.pid}.${Date.now()}.tmp`)
  try {
    mkdirSync(dirname(file), { recursive: true })
    const updatedAt = Date.now()
    writeFileSync(temporary, `${JSON.stringify({ ...record, updatedAt }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temporary, file)
        return
      } catch (error) {
        const code = typeof error === 'object' && error !== null ? String((error as NodeJS.ErrnoException).code) : ''
        if (process.platform !== 'win32' || attempt >= 7 || (code !== 'EPERM' && code !== 'EBUSY')) throw error
        Atomics.wait(lastRunWaitCell, 0, 0, 2 ** attempt)
      }
    }
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // The previous record stays; no safe remedy.
    }
    writeRestartLine(`last-run record write failed (${error instanceof Error ? error.message : String(error)})`)
  }
}

/**
 * Read the last-run record; unreadable/invalid/missing yields undefined (the
 * caller falls back to its legacy behavior). Never throws.
 * @param file - Path override (verify scripts point at a temp dir).
 */
export function readLastRunRecord(file: string = LAST_RUN_FILE): LastRunRecord | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    // The syntax gate only: this module is also loaded by the launcher's retry
    // path, which must not pull the registry (and cannot, without compiled
    // modules). A record naming an uninstalled plugin reads back fine — the boot
    // then falls back to dsh with a warning, like any unknown value (P0 D1).
    const backendId = parseBackendId(record.backendId)
    if (backendId === undefined) return undefined
    if (typeof record.sessionId !== 'string' || typeof record.cwd !== 'string' || typeof record.attemptId !== 'string') return undefined
    if (typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) return undefined
    return {
      backendId,
      sessionId: record.sessionId,
      cwd: record.cwd,
      attemptId: record.attemptId,
      updatedAt: record.updatedAt,
      ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
    }
  } catch {
    return undefined
  }
}

/** Start a fresh, clearly delimited /restart attempt block in the log. */
export function beginRestartAttempt(sessionId: string): void {
  try {
    mkdirSync(DATA_DIR, { recursive: true })
    let size = 0
    try {
      size = statSync(RESTART_LOG).size
    } catch {
      size = 0
    }
    if (size > RESTART_LOG_MAX_BYTES) writeFileSync(RESTART_LOG, '')
  } catch {
    // Diagnosis only.
  }
  writeRestartLine(`--- /restart attempt session=${sessionId} ---`)
}

/**
 * The profile this TUI was booted with (`dsh --profile <name>`), read from
 * the launcher argv the process inherited. dsh sets no profile env var, and
 * its launcher parses its own flags first, so the first `--profile` token in
 * argv is the launcher's. Undefined for non-profile launches (source
 * checkouts, `--config` overlays) — there is no profile installation for
 * `/update` to act on, so the command must stay disabled there.
 */
export function resolveDshProfileName(argv: readonly string[] = process.argv): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--profile') {
      const value = argv[i + 1]
      return value !== undefined && value !== '' && !value.startsWith('-') ? value : undefined
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      return value !== '' ? value : undefined
    }
  }
  return undefined
}

/**
 * Detect whether the current process is running in standalone / portable package mode.
 *
 * @returns `true` when running inside a standalone binary distribution, `false` otherwise.
 */
export function isStandaloneRuntime(): boolean {
  return (
    process.env.DSH_TUI_STANDALONE === '1' ||
    process.env.DSH_TUI_STANDALONE_BINARY !== undefined ||
    (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.includes('dsh-tui-standalone'))
  )
}

/** The profile's pnpm-workspace.yaml (`$DSH_HOME ?? ~/.dsh` layout). */
export function profileWorkspaceYamlPath(profile: string): string {
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(dshHome, 'profiles', profile, 'pnpm-workspace.yaml')
}
