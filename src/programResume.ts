/**
 * OSC 7577 Program Resume: which command brings this TUI back, and when to
 * tell the terminal about it.
 *
 * The terminal exports a per-pane `OSC7577_TOKEN`; a report proves it knows
 * the token with a `mac` (see ./ink/termio/osc7577.ts). Two things follow:
 *
 * - The token is claimed and removed from this process's environment before it
 *   can spawn any child. Subprocesses (tools, MCP servers, installers) must not
 *   be able to register a command the terminal would later run as the user.
 * - A replacement handed the terminal by `/restart` or `/update` reports for
 *   the same pane, so {@link restoreProgramResumeToken} puts the token back
 *   into that one child's environment (see src/update.ts).
 *
 * Reports follow the spec: no report without a token, a re-report whenever the
 * resume command changes, a `clear=1` when this TUI switches to a session that
 * cannot be resumed or when the user ends it, and NO clear on SIGHUP/SIGTERM
 * (those arrive because the terminal itself is going away — exactly when the
 * record is needed).
 */
import {
  encodeProgramResume,
  encodeProgramResumeClear,
  isAbsoluteProgramPath,
  isValidOsc7577Token,
} from './ink/termio/osc7577.js'
import { isEnvTruthy } from './utils/envUtils.js'

/** The terminal-supplied token. Feature detection is its presence. */
export const PROGRAM_RESUME_TOKEN_ENV = 'OSC7577_TOKEN'

/** `DSH_TUI_PROGRAM_RESUME=0` turns reporting off (on by default). */
export const PROGRAM_RESUME_OPT_OUT_ENV = 'DSH_TUI_PROGRAM_RESUME'

/** Set by the launcher to the bin the user actually invoked. */
const LAUNCHER_PATH_ENV = 'DSH_TUI_LAUNCHER_PATH'
/** Set by the standalone entry: the binary that must be resumed instead. */
const STANDALONE_BINARY_ENV = 'DSH_TUI_STANDALONE_BINARY'
/** Set by the entry to the profile a `dsh --profile` boot must reuse. */
const PROFILE_ENV = 'DSH_TUI_PROFILE'

/** A raw terminal writer: the TUI's own coordinated stdout write (Ink's). */
export type ProgramResumeWriter = (sequence: string) => void

/** One report to keep in step: the command plus the directory it runs in. */
export interface ProgramResumeTarget {
  readonly argv: readonly string[]
  readonly cwd?: string
}

interface ResumeState {
  /** Validated token, or undefined when the pane did not supply one. */
  token: string | undefined
  /** Command prefix for a re-launch, or undefined when no safe way back is known. */
  prefix: readonly string[] | undefined
  /** Owning process id captured when the token was claimed. */
  pid: number
  /** Installed by the React hook; absent on a host that never paints a TUI. */
  writer: ProgramResumeWriter | undefined
  /** Whether the terminal currently holds a record this process reported. */
  reported: boolean
  /** Dedupe key of the last reported target (`argv` + `cwd`). */
  targetKey: string | undefined
  /** Epoch-seconds clock (test seam). */
  now: () => number
  /** The environment was claimed; claiming is idempotent. */
  claimed: boolean
}

function freshState(now?: number | (() => number)): ResumeState {
  return {
    token: undefined,
    prefix: undefined,
    pid: process.pid,
    writer: undefined,
    reported: false,
    targetKey: undefined,
    now: typeof now === 'function' ? now : () => now ?? Math.floor(Date.now() / 1000),
    claimed: false,
  }
}

let state: ResumeState = freshState()

/**
 * The launcher command a fresh shell should run to bring this TUI back.
 *
 * - A standalone binary or the global launcher's own bin is the program the
 *   user invoked, so it is the command to run.
 * - A `dsh --profile` boot has no launcher bin; the app command goes behind
 *   DSH's own `--` separator.
 * - A bare composition has no way back, so it reports nothing.
 * @param input - environment, process argv and platform overrides (tests).
 * @returns the command prefix, or undefined when none is safe to report.
 */
export function resumeCommandPrefix(input: {
  readonly env: NodeJS.ProcessEnv
  readonly argv?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
}): readonly string[] | undefined {
  const { env } = input
  const platform = input.platform ?? process.platform
  const argv = input.argv ?? process.argv
  const profileFromCli = profileFromArgv(argv)
  const profile = env[PROFILE_ENV]?.trim() || profileFromCli

  const standalone = env[STANDALONE_BINARY_ENV]?.trim()
  if (standalone !== undefined && standalone !== '') {
    return withProfile([standalone], profile)
  }

  const launcher = env[LAUNCHER_PATH_ENV]?.trim()
  if (launcher !== undefined && launcher !== '') {
    // A JS bin cannot be exec'd directly on Windows; node runs it, and the
    // launcher then delegates exactly as it did for this launch.
    if (!isAbsoluteProgramPath(launcher, platform)) return withProfile(['dsh-tui'], profile)
    if (platform === 'win32') return withProfile([input.execPath ?? process.execPath, launcher], profile)
    return withProfile([launcher], profile)
  }

  if (profileFromCli !== undefined && profileFromCli !== '') {
    return ['dsh', '--profile', profileFromCli, '--']
  }
  if (profile !== undefined && profile !== '') return ['dsh', '--profile', profile, '--']
  return undefined
}

/**
 * Keep a non-default profile on the launcher path. `dsh-tui` is the launcher's
 * own default and stays implicit; any other profile must ride along or the
 * resume would open a different composition.
 */
function withProfile(prefix: readonly string[], profile: string | undefined): string[] {
  if (profile === undefined || profile === '' || profile === 'dsh-tui') return [...prefix]
  return [...prefix, '--profile', profile]
}

/** `--profile <name>` / `--profile=<name>` in the process argv, through `--`. */
function profileFromArgv(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') break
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
 * Whether a session id can ride an argument. A leading `-` would be read as an
 * option by the app's own parser, and a control character cannot be reported.
 */
function isReportableSessionId(sessionId: string): boolean {
  return sessionId !== '' && !sessionId.startsWith('-') && !/[\x00-\x1f\x7f-\x9f]/.test(sessionId)
}

/**
 * The full resume command for a session: the launch prefix, the backend when
 * it is not DSH, and the session id.
 * @param backendId - the session's backend (`dsh` adds no flag).
 * @param sessionId - the backend's own session id.
 * @returns the argv to report, or undefined when no command can be built.
 */
export function programResumeCommand(backendId: string, sessionId: string): string[] | undefined {
  const prefix = state.prefix
  if (prefix === undefined || !isReportableSessionId(sessionId)) return undefined
  // A direct `dsh --profile` / `node <dsh-script> --profile` boot forwards app
  // args verbatim, and the plugin reads `--resume` from them but not
  // `--backend` (that is the launcher's flag). A non-DSH backend would then
  // resume on the remembered kernel — the wrong one — so report nothing rather
  // than a command that is known to be wrong.
  if (backendId !== 'dsh' && prefix[0] === 'dsh' && prefix[1] === '--profile') return undefined
  const argv = [...prefix]
  if (backendId !== '' && backendId !== 'dsh') argv.push('--backend', backendId)
  argv.push('--resume', sessionId)
  return argv
}

/**
 * Claim the pane's token and work out the launch command, once per process.
 *
 * The token is removed from the environment even when malformed: it is a
 * secret that grants record registration, so no child gets a copy. A pane
 * with no usable token or no safe resume command reports nothing.
 * @param options - environment/argv/platform/owner overrides (tests).
 */
export function consumeProgramResumeEnv(options: {
  readonly env?: NodeJS.ProcessEnv
  readonly argv?: readonly string[]
  readonly platform?: NodeJS.Platform
  readonly execPath?: string
  readonly pid?: number
} = {}): void {
  if (state.claimed) return
  state.claimed = true
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const raw = env[PROGRAM_RESUME_TOKEN_ENV]
  delete env[PROGRAM_RESUME_TOKEN_ENV]
  if (raw === undefined || !isValidOsc7577Token(raw)) return
  state.token = raw
  state.pid = options.pid ?? process.pid
  // A direct `dsh --profile` host is a `node <dsh-script>` process. Terminals
  // that require "the process must be the program the command starts" (Rex)
  // read argv0, which still says `node`; name it after the program the user
  // launched. The report then starts `dsh` exactly like the original command,
  // so a restore also sees the same program files. Only a pane that reports
  // is renamed, so ordinary launches keep their inherited process name.
  const launcher = env[LAUNCHER_PATH_ENV]?.trim()
  const standalone = env[STANDALONE_BINARY_ENV]?.trim()
  if ((launcher === undefined || launcher === '') && (standalone === undefined || standalone === '') && profileFromArgv(argv) !== undefined) {
    process.title = 'dsh'
  }
  state.prefix = resumeCommandPrefix({
    env,
    argv,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.execPath === undefined ? {} : { execPath: options.execPath }),
  })
}

/** The claimed token, for handing to a replacement that reports for this pane. */
export function programResumeToken(): string | undefined {
  return state.token
}

/**
 * Put a claimed token back into a child's environment. Only the replacement
 * process may receive it (see src/update.ts); ordinary children must not.
 * @param env - the environment to add the token to (defaults to `process.env`).
 */
export function restoreProgramResumeToken(env: NodeJS.ProcessEnv = process.env): void {
  if (state.token !== undefined) env[PROGRAM_RESUME_TOKEN_ENV] = state.token
}

/**
 * Whether this process should report resume state right now: an interactive
 * stdout, a claimed token and a safe resume command, plus the opt-out.
 * @param stdoutIsTTY - whether stdout is an interactive terminal.
 * @param env - environment to read the opt-out from.
 * @returns true when reports may be emitted.
 */
export function programResumeEnabled(stdoutIsTTY: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!stdoutIsTTY || state.token === undefined || state.prefix === undefined) return false
  const flag = env[PROGRAM_RESUME_OPT_OUT_ENV]
  if (flag === undefined || flag === '') return true
  return isEnvTruthy(flag)
}

/** Install the TUI's coordinated raw writer (the React hook owns this). */
export function setProgramResumeWriter(writer: ProgramResumeWriter): void {
  state.writer = writer
}

function targetKey(target: ProgramResumeTarget): string {
  return `${target.cwd ?? ''}\u0000${target.argv.join('\u0000')}`
}

function write(sequenceText: string): boolean {
  const writer = state.writer
  if (writer === undefined) return false
  try {
    writer(sequenceText)
    return true
  } catch {
    return false
  }
}

/**
 * Report or update this pane's resume command. An unchanged target is a no-op
 * (a re-render must not spam the terminal); `force` re-reports it, which is
 * what SIGCONT asks for because another program may have replaced the record.
 *
 * A target that cannot be encoded clears any previous record instead: keeping
 * the stale command would resume the wrong session.
 * @param target - the command to keep in the terminal, or null to clear it.
 * @param options - `force` re-sends an unchanged target.
 * @returns true when a sequence was written.
 */
export function syncProgramResume(
  target: ProgramResumeTarget | null,
  options: { readonly force?: boolean } = {},
): boolean {
  if (state.token === undefined || state.prefix === undefined || state.writer === undefined) return false
  if (target === null) return clearProgramResume()

  const key = targetKey(target)
  if (options.force !== true && state.reported && state.targetKey === key) return false

  const sequenceText = encodeProgramResume(target.argv, {
    token: state.token,
    pid: state.pid,
    now: state.now(),
    ...(target.cwd === undefined ? {} : { cwd: target.cwd }),
  })
  if (sequenceText === null) {
    if (state.reported) clearProgramResume()
    state.targetKey = undefined
    return false
  }
  if (!write(sequenceText)) return false
  state.reported = true
  state.targetKey = key
  return true
}

/**
 * Remove this owner's record. Used when the active session stops being
 * resumable (a fresh unsaved session) or reporting turns off.
 * @returns true when a clear sequence was written.
 */
export function clearProgramResume(): boolean {
  if (!state.reported || state.token === undefined) return false
  const sequenceText = encodeProgramResumeClear({ token: state.token, pid: state.pid, now: state.now() })
  if (sequenceText === null || !write(sequenceText)) return false
  state.reported = false
  state.targetKey = undefined
  return true
}

/**
 * Clear on the way out of a user exit. Never throws: terminal state is already
 * being torn down, and an unwritable stdout must not turn a clean exit into a
 * crash. Signals that mean "the terminal is going away" must NOT call this.
 * @returns true when a clear sequence was written.
 */
export function clearProgramResumeOnExit(): boolean {
  if (!state.reported || state.token === undefined) return false
  const sequenceText = encodeProgramResumeClear({ token: state.token, pid: state.pid, now: state.now() })
  if (sequenceText === null) return false
  const writer = state.writer
  try {
    if (writer === undefined) process.stdout.write(sequenceText)
    else writer(sequenceText)
  } catch {
    return false
  }
  state.reported = false
  state.targetKey = undefined
  return true
}

/** Whether the terminal currently holds a record this process reported. */
export function programResumeReported(): boolean {
  return state.reported
}

/** Reset all module state (regressions only). */
export function resetProgramResumeForTests(now?: number | (() => number)): void {
  state = freshState(now)
}
