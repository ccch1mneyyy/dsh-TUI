/** Terminal ownership and shutdown, independent of the application host. */
import type { Instance } from '../ui.js'
import { ownsAltScreenExit } from '../handoffAck.js'
import { removeClipboardImageDir } from '../utils/clipboard.js'
import { serializeCrashDetail, unserializableCrashDetail, type CrashDetail } from '../utils/crashDetail.js'
import instances from '../ink/instances.js'
import { getShutdownInput, type ShutdownInput } from '../ink/shutdown-input.js'
import { cursorMove, DISABLE_KITTY_KEYBOARD, DISABLE_MODIFY_OTHER_KEYS, DISABLE_WIN32_INPUT_MODE } from '../ink/termio/csi.js'
import { DBP, DFE, DISABLE_MOUSE_TRACKING, ESU, EXIT_ALT_SCREEN, SHOW_CURSOR } from '../ink/termio/dec.js'
import { CLEAR_ITERM2_PROGRESS, CLEAR_TAB_STATUS, supportsTabStatus, wrapForMultiplexer } from '../ink/termio/osc.js'

/**
 * Distinguish a user-driven exit from a host teardown (issue #12).
 *
 * Both paths settle the Ink instance's exit promise, but only a user exit
 * (`/exit`, double Ctrl+C, render crash) may leave the process. A teardown —
 * the DSH launcher's boot-time recompose disposes every entry once — must
 * only unmount the UI: the recomposed tree re-runs `apply` and mounts a
 * fresh instance, so exiting here would kill the process mid-recompose
 * (the "flash back to bash with no error" symptom).
 *
 * `markTeardown` must run before the unmount that settles the exit promise
 * (the settle reaches `handleExit` through a microtask, so a same-tick flag
 * is always observed). Exported for scripts/verify-teardown-exit.tsx.
 */
export function createExitFunnel(deps: { onUserExit: (error?: unknown) => void }): {
  /**
   * Settle the exit once.
   * @returns true when this call ran the user-exit path (the funnel now owns
   *  the process), false when it was already settled or the tree is being
   *  torn down. A process-level crash backstop must fall back to Node's
   *  default crash on false instead of swallowing the error.
   */
  handleExit: (error?: unknown) => boolean
  markTeardown: () => void
} {
  let closed = false
  return {
    markTeardown: () => {
      closed = true
    },
    handleExit: (error?: unknown) => {
      if (closed) return false
      closed = true
      deps.onUserExit(error)
      return true
    },
  }
}

/**
 * The exit funnel's crash tail, separate so scripts/verify-shutdown-fallback
 * can drive it with failing sinks:
 *
 *  - Diagnostics (serialization and every log sink) may fail: a throwing
 *    getter or Proxy trap on the error, or a sink that throws, falls back to
 *    unserializableCrashDetail and one more logging attempt. The funnel latch
 *    is already set here, so an exception escaping would skip the rest.
 *  - The resume markers (and the last-run record, via writeResumeMarkers)
 *    and the terminal cleanup and process exit always
 *    run, whatever happened to the diagnostics.
 */
export interface CrashExitDeps {
  /** The crash value itself (may be hostile: throwing getters, Proxy traps). */
  readonly error: unknown
  /** Serializer override (verify fault injection); default serializeCrashDetail. */
  readonly serialize?: (error: unknown) => CrashDetail
  /** One-line error log. */
  readonly logError: (message: string) => void
  /** crash.log append (appendCrashLog). */
  readonly appendLog: (detail: CrashDetail) => void
  /** restart.log one-line event (logRestartEvent). */
  readonly logRestart: (event: string, data?: Record<string, unknown>) => void
  /** Debug log (logForDebugging). */
  readonly logDebug: (message: string, data?: Record<string, unknown>) => void
  /** Resume markers; best effort, isolated from the diagnostics' fate. */
  readonly writeResumeMarkers: () => void
  /** MUST-RUN terminal cleanup + exit(1) handoff (finishExit + dispose). */
  readonly finish: (crashLine: string) => void
}

export function runCrashExit(deps: CrashExitDeps): void {
  let detail: CrashDetail
  try {
    detail = (deps.serialize ?? serializeCrashDetail)(deps.error)
    deps.logError(`dsh-tui: exit after error: ${detail.summary}`)
    deps.appendLog(detail)
    deps.logRestart('crash', { summary: detail.summary, ...(detail.digest === undefined ? {} : { digest: detail.digest }) })
    deps.logDebug('dsh-tui: crash detail', { crash: detail.text })
  } catch {
    // Ultimate degradation: fixed literals only — never re-read the throwable,
    // never re-run the sink chain beyond one best-effort attempt.
    detail = unserializableCrashDetail()
    try {
      deps.logError(`dsh-tui: exit after error: ${detail.summary}`)
      deps.appendLog(detail)
      deps.logRestart('crash', { summary: detail.summary })
    } catch {
      // Nothing left to try — the cleanup below still must run.
    }
  }
  try {
    deps.writeResumeMarkers()
  } catch {
    // Resume persistence is best effort and must never block the exit.
  }
  deps.finish(`dsh-tui crashed: ${detail.message}`)
}

type InkShutdownState = {
  detachForShutdown?: () => void | Promise<void>
  /**
   * Full stdin detach for the /update child handoff (issues #284/#307):
   * removes the readable/data listeners and pauses the pump so the
   * lingering parent stops racing the restarted TUI for keypresses.
   */
  detachStdinForHandoff?: () => void
  /** Drain pending stdin bytes; the exit funnel re-drains after cleanup. */
  drainStdin?: () => void
  frontFrame?: { cursor?: { x: number; y: number } }
  displayCursor?: { x: number; y: number } | null
}

/**
 * Finish terminal I/O before handing control to a process-level exit action.
 * Exported for scripts/verify-shutdown-fallback.
 */
export async function finishExit(
  debug: (message: string) => void,
  instance: Instance | undefined,
  fullscreen: boolean,
  notice: string | undefined,
  stderrNotice: string | undefined,
  done: () => void,
  options: {
    keepAltScreen?: boolean
    /** Explicit renderer lease for legacy wrappers that replace unmount(). */
    shutdownInput?: ShutdownInput
  } = {},
): Promise<void> {
  const input = options.shutdownInput ?? getShutdownInput(instance)
  try {
    // Resolve the Ink runtime twice: the instances map is keyed by stdout
    // identity, so a replaced/overridden stdout misses it; the render()
    // handle is the caller's own instance and always matches (issue #522 —
    // a missed lookup skipped detachForShutdown, leaving the stdin pump,
    // TTY handlers and querier alive so the self-heal probe re-wrote
    // ENABLE_MOUSE_TRACKING after DISABLE_MOUSE_TRACKING had been sent).
    const mapped = instances.get(input?.stdout ?? process.stdout)
    const fromMap = input === undefined || mapped?.shutdownInput === input
      ? readInkShutdownState(mapped)
      : undefined
    const fromHandle = instance === undefined ? undefined : readInkShutdownState(instance)
    // A handle that exposes neither detach hook is not an Ink runtime we can
    // latch (e.g. the fake render handles in shutdown regressions) — treat it
    // as a lookup miss so the full-unmount fallback below can still run.
    const runtime = fromMap ?? (
      fromHandle?.detachForShutdown === undefined && fromHandle?.detachStdinForHandoff === undefined
        ? undefined
        : fromHandle
    )
    if (runtime === undefined) {
      debug('dsh-tui: Ink runtime unavailable during shutdown; using generic terminal cleanup')
      if (instance !== undefined) {
        debug('dsh-tui: Ink shutdown using full unmount as the terminal-restore fallback')
        // Lookup-miss (custom stdout embedders / detach-less handles): the
        // registry cannot hand us the detach hooks, so run the full Ink
        // unmount first. It restores raw mode, alt screen and listeners
        // synchronously before the notice below is written — the process
        // must never hand a broken terminal back to the shell.
        try {
          instance.unmount()
        } catch {
          debug('dsh-tui: Ink shutdown unmount fallback failed; continuing with generic terminal cleanup')
        }
      }
    } else if (fromMap === undefined) {
      debug('dsh-tui: Ink runtime resolved from the render handle (instances map missed); detaching')
    }
    const cursor = fullscreen ? '' : cursorMoveToFrameEnd(runtime)

    try {
      await runtime?.detachForShutdown?.()
      // The /update continuation spawns children that inherit this stdin;
      // strip the readable pump so the parent cannot swallow their input
      // (issues #284/#307). Harmless on plain exits — the process exits
      // right after this cleanup anyway.
      runtime?.detachStdinForHandoff?.()
    } catch {
      debug('dsh-tui: Ink shutdown detach failed; continuing with generic terminal cleanup')
    }
    // Kernel-switch handoff (see handoffAck.ts):
    //  - keepAltScreen: the old process stays in the alternate screen across
    //    the spawn; it clears it and writes the switch notice there.
    //  - ownsAltScreenExit() false: this is a replacement exiting before its
    //    first frame, and the old process will close the alternate screen.
    const exitAlt = fullscreen && !(options.keepAltScreen === true) && ownsAltScreenExit() ? EXIT_ALT_SCREEN : ''
    const cleanup = [
      ESU,
      exitAlt,
      cursor,
      DISABLE_MOUSE_TRACKING,
      DISABLE_MODIFY_OTHER_KEYS,
      DISABLE_KITTY_KEYBOARD,
      DISABLE_WIN32_INPUT_MODE,
      DFE,
      DBP,
      SHOW_CURSOR,
      CLEAR_ITERM2_PROGRESS,
      supportsTabStatus() ? wrapForMultiplexer(CLEAR_TAB_STATUS) : '',
    ].join('')
    const suffix = notice === undefined ? '' : `${notice}\n`
    const restoreFrame = options.keepAltScreen === true ? '\x1b[2J\x1b[H' : ''
    // A replacement may already own the terminal. Its modes and frame must
    // survive old-root disposal; a stale exit notice also belongs to that root.
    if (input?.ownsInput() !== false) {
      await writeStream(input?.stdout ?? process.stdout, `${restoreFrame}${cleanup}\r\n${suffix}`)
    }
    // Re-drain AFTER the cleanup sequences have landed (#507): terminal
    // replies and mouse packets already in flight when the exit started
    // keep arriving while cleanup is being written — the detach-time drain
    // cannot see them. Unconsumed at process exit they land in the shell's
    // input queue (DECRPM/DA1/XTVERSION garbage pasted into the prompt).
    // 150ms settle covers reply RTT on slow links (ssh/ghostty is #522's
    // environment; 50ms proved too tight there) while staying well inside
    // the exit window the user already waits through.
    await new Promise<void>(resolve => setTimeout(resolve, 150))
    if (input !== undefined) input.drain()
    else runtime?.drainStdin?.()
    if (stderrNotice !== undefined && input?.ownsInput() !== false) {
      await writeStream(process.stderr, `\n${stderrNotice}\n`)
    }
  } catch {
    try {
      debug('dsh-tui: terminal cleanup failed; continuing with process shutdown')
    } catch { /* a failed diagnostic must not swallow the exit action */ }
  }
  input?.release()
  // Filesystem-only: the exported clipboard images live in a per-process
  // temp directory that nothing else removes.
  removeClipboardImageDir()
  done()
}

function readInkShutdownState(value: unknown): InkShutdownState | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Record<string, unknown>
  if (candidate.detachForShutdown !== undefined && typeof candidate.detachForShutdown !== 'function') return undefined
  if (candidate.detachStdinForHandoff !== undefined && typeof candidate.detachStdinForHandoff !== 'function') return undefined
  if (candidate.drainStdin !== undefined && typeof candidate.drainStdin !== 'function') return undefined
  if (candidate.frontFrame !== undefined && !isFrameState(candidate.frontFrame)) return undefined
  if (candidate.displayCursor !== undefined && candidate.displayCursor !== null && !isCursorState(candidate.displayCursor)) return undefined
  return value as InkShutdownState
}

function isFrameState(value: unknown): value is { cursor?: { x: number; y: number } } {
  if (value === null || typeof value !== 'object') return false
  const cursor = (value as Record<string, unknown>).cursor
  return cursor === undefined || isCursorState(cursor)
}

function isCursorState(value: unknown): value is { x: number; y: number } {
  if (value === null || typeof value !== 'object') return false
  const cursor = value as Record<string, unknown>
  return typeof cursor.x === 'number' && typeof cursor.y === 'number'
}

function cursorMoveToFrameEnd(runtime: InkShutdownState | undefined): string {
  const frame = runtime?.frontFrame?.cursor
  if (frame === undefined) return ''
  const parked = runtime?.displayCursor ?? frame
  return cursorMove(frame.x - parked.x, frame.y - parked.y)
}

function writeStream(stream: NodeJS.WriteStream, data: string): Promise<void> {
  if (data.length === 0) return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    timer.unref()
    try {
      stream.write(data, () => {
        clearTimeout(timer)
        finish()
      })
    } catch {
      clearTimeout(timer)
      finish()
    }
  })
}
