/**
 * OSC 7577 — Program Resume Protocol
 *
 * A terminal escape sequence that lets a program tell the terminal how to
 * bring it back after the terminal restarts. The terminal stores an
 * authenticated *record*; after a restart it may run the record's command.
 * Resumption is always a hint, never a guarantee.
 *
 * Spec: https://www.superlogical.com/rex/docs/build/program-resume
 *
 * Wire format (the body is `:`-separated `key=value` pairs, `mac` LAST):
 *
 *   ESC ] 7577 ; pid=<pid>:time=<unix>:argv=<b64,...>[:cwd=<b64>]:mac=<sha256> ESC \
 *   ESC ] 7577 ; pid=<pid>:time=<unix>:clear=1:mac=<sha256>              ESC \
 *
 * `mac` is the SHA-256 of every byte of the body before the final `:mac=` plus
 * `:` plus the token the terminal exported as `OSC7577_TOKEN`. The token never
 * goes on the wire, so captured output cannot be replayed to create records.
 *
 * This module is pure encoding/validation: no I/O, no React, no env reads. The
 * caller owns the token (see src/programResume.ts) and decides when to report.
 * Reports are NOT wrapped for tmux/screen passthrough on purpose: the protocol
 * is per-terminal and the outer terminal cannot tell panes apart or see the
 * owning process exit.
 */

import { Buffer } from 'buffer'
import { createHash } from 'node:crypto'
import { ESC, ESC_TYPE } from './ansi.js'
import { OSC } from './osc.js'

/** The OSC command number for the Program Resume Protocol. */
const PROGRAM_RESUME = OSC.PROGRAM_RESUME

/** `ESC ]` — the OSC introducer. */
const OSC_PREFIX = ESC + String.fromCharCode(ESC_TYPE.OSC)

/** `ESC \` — the String Terminator (BEL would be legal, ST avoids its side effects). */
const ST = ESC + '\\'

/**
 * Protocol caps. A terminal MUST accept a report within these limits and MAY
 * accept larger ones; a report past a terminal's parser limit is ignored
 * whole, so the encoder refuses instead of truncating into a half-applied
 * record.
 */
const PROGRAM_RESUME_LIMITS = {
  /** Whole sequence, OSC through ST (spec minimum a terminal must accept). */
  sequenceBytes: 2048,
  /** Elements in `argv`. */
  argvElements: 64,
} as const

/** Token charset: URL-safe base64 alphabet, so it survives any env transport. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,64}$/

/** Characters the protocol forbids in decoded `argv`/`cwd` text (C0, DEL, C1). */
const CONTROL_PATTERN = /[\x00-\x1f\x7f-\x9f]/

/** A Windows drive with a separator — the only absolute drive-letter form. */
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/

/**
 * A bare command name contains no `/`, no `\`, and no drive letter; the
 * protocol additionally forbids a leading `-` (option-looking names are
 * ambiguous to a shell's own parsing).
 */
function isBareCommandName(command: string): boolean {
  if (command === '' || command.startsWith('-')) return false
  if (command.includes('/') || command.includes('\\')) return false
  return !/^[A-Za-z]:/.test(command)
}

/**
 * Whether a path is absolute on the given platform, per the spec exactly:
 * POSIX root, a drive letter WITH a separator, or a UNC share. A leading
 * `\foo` / `/foo` is rooted on the current drive, and `C:foo` is relative to
 * the current directory of drive `C` — neither is absolute.
 * @param path - the path to test.
 * @param platform - the platform whose path rules apply.
 * @returns true when the path is absolute.
 */
export function isAbsoluteProgramPath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  if (path === '' || CONTROL_PATTERN.test(path)) return false
  if (platform !== 'win32') return path.startsWith('/')
  if (WINDOWS_DRIVE_ABSOLUTE.test(path)) return true
  // UNC: `\\server\share` (Windows also accepts forward slashes after the
  // leading pair, as `//server/share`).
  if (path.startsWith('\\\\')) return /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
  if (path.startsWith('//')) return /^\/\/[^\\/]+[\\/][^\\/]+/.test(path)
  return false
}

/**
 * Whether a token matches the protocol's shape. The terminal's token is the
 * only thing separating "this program reported" from "some text reached the
 * pty", so an absent or malformed token means no report at all.
 * @param token - the candidate token.
 * @returns true when it is 22-64 characters of `[A-Za-z0-9_-]`.
 */
export function isValidOsc7577Token(token: string): boolean {
  return TOKEN_PATTERN.test(token)
}

/** Standard base64 of UTF-8 text, after the protocol's control-character check. */
function encodeArgument(text: string): string | null {
  if (CONTROL_PATTERN.test(text)) return null
  return Buffer.from(text, 'utf8').toString('base64')
}

export interface ProgramResumeOptions {
  /** Validated `OSC7577_TOKEN` value; it is hashed, never emitted. */
  readonly token: string
  /** Epoch seconds of the report. Defaults to the current clock. */
  readonly now?: number
  /** Owning process id. Defaults to this process. */
  readonly pid?: number
  /** Working directory to resume in; must be absolute. */
  readonly cwd?: string
  /** Platform whose path rules apply. Defaults to this one. */
  readonly platform?: NodeJS.Platform
}

/**
 * The body and `mac` for one report. `mac` covers the body exactly as sent,
 * which is why the caller must not reorder or re-encode the pairs afterwards.
 */
function sealBody(pairs: readonly string[], token: string): string {
  const body = pairs.join(':')
  const mac = createHash('sha256').update(`${body}:${token}`, 'utf8').digest('hex')
  return `${body}:mac=${mac}`
}

/** Wrap a sealed body into the complete OSC sequence. */
function sequence(body: string): string {
  return `${OSC_PREFIX}${PROGRAM_RESUME};${body}${ST}`
}

/** Refuse sequences a terminal is not required to accept. */
function withinLimit(sequenceText: string): boolean {
  return Buffer.byteLength(sequenceText, 'utf8') <= PROGRAM_RESUME_LIMITS.sequenceBytes
}

/**
 * Build one program-resume report.
 *
 * Returns `null` when the report cannot be encoded legally: an invalid token
 * or pid/time, an `argv` of the wrong shape or size, a relative `cwd`, a
 * control character in decoded text, or a whole sequence past the 2048-byte
 * cap. A caller that already reported must then send {@link encodeProgramResumeClear}
 * so the terminal does not keep a record of a command that is no longer right.
 * @param argv - the resume command; element 0 is the program to execute.
 * @param options - token, clock, owner pid, working directory, platform.
 * @returns the complete sequence, or `null` when it cannot be encoded.
 */
export function encodeProgramResume(argv: readonly string[], options: ProgramResumeOptions): string | null {
  const { token } = options
  if (!isValidOsc7577Token(token)) return null
  if (argv.length === 0 || argv.length > PROGRAM_RESUME_LIMITS.argvElements) return null

  const pid = options.pid ?? process.pid
  const now = options.now ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (!Number.isSafeInteger(now) || now <= 0) return null

  const platform = options.platform ?? process.platform
  const first = argv[0]
  if (!isBareCommandName(first) && !isAbsoluteProgramPath(first, platform)) return null

  const encoded: string[] = []
  for (const element of argv) {
    const value = encodeArgument(element)
    if (value === null) return null
    encoded.push(value)
  }

  const pairs = [`pid=${pid}`, `time=${now}`, `argv=${encoded.join(',')}`]
  if (options.cwd !== undefined) {
    if (!isAbsoluteProgramPath(options.cwd, platform)) return null
    const cwd = encodeArgument(options.cwd)
    if (cwd === null) return null
    pairs.push(`cwd=${cwd}`)
  }

  const text = sequence(sealBody(pairs, token))
  return withinLimit(text) ? text : null
}

/**
 * Build the `clear=1` report that removes this owner's record.
 * @param options - token, clock, owner pid.
 * @returns the complete sequence, or `null` for an invalid token/pid/time.
 */
export function encodeProgramResumeClear(options: Omit<ProgramResumeOptions, 'cwd' | 'platform'>): string | null {
  const { token } = options
  if (!isValidOsc7577Token(token)) return null
  const pid = options.pid ?? process.pid
  const now = options.now ?? Math.floor(Date.now() / 1000)
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (!Number.isSafeInteger(now) || now <= 0) return null
  const text = sequence(sealBody([`pid=${pid}`, `time=${now}`, 'clear=1'], token))
  return withinLimit(text) ? text : null
}
