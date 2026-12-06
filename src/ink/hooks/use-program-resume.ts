import { useContext, useEffect, useRef } from 'react'
import { TerminalWriteContext } from '../useTerminalNotification.js'
import {
  programResumeCommand,
  setProgramResumeWriter,
  syncProgramResume,
  type ProgramResumeTarget,
} from '../../programResume.js'

/**
 * What the screen knows about the active session, reduced to what the resume
 * protocol needs. The caller decides `resumable` from the backend's own
 * durable-transcript signal; this hook only keeps the terminal's record in
 * step with it.
 */
export type ProgramResumeInput = {
  /** Opt-out, the TTY requirement, the token and a safe resume command. */
  enabled: boolean
  /** The backend's own session id (`--resume` takes this). */
  sessionId: string
  /** `dsh`, `claude`, `codex`, or an installed plugin backend id. */
  backendId: string
  /**
   * The session has a durable transcript, so `--resume` can reopen it. A fresh
   * session that has not saved anything yet is NOT resumable — reporting it
   * would send the terminal to a session that does not exist.
   */
  resumable: boolean
  /** Working directory the resumed process should start in. */
  cwd: string
}

/**
 * Report this TUI's resume command to the terminal via OSC 7577 (Program
 * Resume Protocol), re-reporting whenever the command changes.
 *
 * Deliberate behaviours, all from the spec:
 *
 * - No report without a claimed `OSC7577_TOKEN` and a safe launch command
 *   (see `programResumeEnabled`); the sequence is sent blind otherwise, since
 *   terminals that do not implement the protocol ignore it.
 * - A `clear=1` when the active session stops being resumable, so a record
 *   from the previous session cannot bring the wrong one back.
 * - A re-report on SIGCONT: after a stop, another program may have replaced
 *   this pane's record (last-write-wins terminals), and the spec asks a
 *   program that gets the terminal back to report again.
 * - NO clear on unmount: at that point the exit funnel decides whether the
 *   user ended the TUI (clear) or the terminal/signal did (keep — the record
 *   is exactly what is needed then). See `clearProgramResumeOnExit`.
 *
 * @param input - the active session plus the enable/resumability gates.
 */
export function useProgramResume(input: ProgramResumeInput): void {
  const writeRaw = useContext(TerminalWriteContext)
  const { enabled, sessionId, backendId, resumable, cwd } = input
  const targetRef = useRef<ProgramResumeTarget | null>(null)

  const target = resolveTarget(enabled, sessionId, backendId, resumable, cwd)
  targetRef.current = target

  // Install the writer before the sync effect below runs on the same commit.
  useEffect(() => {
    if (writeRaw !== null) setProgramResumeWriter(writeRaw)
  }, [writeRaw])

  useEffect(() => {
    // Disabled or unsupported: remove any record this process left behind.
    if (!enabled) {
      syncProgramResume(null)
      return
    }
    syncProgramResume(target)
  }, [enabled, sessionId, backendId, resumable, cwd, writeRaw])

  useEffect(() => {
    if (!enabled || process.platform === 'win32') return
    const onContinue = (): void => {
      syncProgramResume(targetRef.current, { force: true })
    }
    process.on('SIGCONT', onContinue)
    return () => {
      process.off('SIGCONT', onContinue)
    }
  }, [enabled])
}

function resolveTarget(
  enabled: boolean,
  sessionId: string,
  backendId: string,
  resumable: boolean,
  cwd: string,
): ProgramResumeTarget | null {
  if (!enabled || !resumable || sessionId === '') return null
  const argv = programResumeCommand(backendId, sessionId)
  // A channel that has not resolved a workspace yet reports no `cwd` rather
  // than an empty one (which would be a relative path the spec rejects).
  return argv === undefined ? null : { argv, ...(cwd === '' ? {} : { cwd }) }
}
