/**
 * Interactive terminal handoff for external CLI flows (such as ACP `/login`
 * terminal authentication): safely suspends Ink's renderer, alternate screen,
 * extended key reporting and raw stdin, spawns the interactive child with
 * inherited stdio, and unconditionally restores Ink and raw stdin on exit.
 *
 * Follows the exact Ink handoff lifecycle established in
 * `src/utils/externalEditor.ts`, plus:
 * - A serialized concurrency mutex so two overlapping handoffs can never
 *   double-suspend or race terminal restoration.
 * - Windows `.cmd`/`.bat` shim resolution and cross-spawn `cmd.exe /d /s /c`
 *   quoting with `windowsVerbatimArguments: true`.
 * - Non-TTY / headless safety: when no live Ink instance exists, screen
 *   escapes are skipped (only suspending raw stdin if stdin is currently a raw
 *   TTY) and spawn/restore errors degrade cleanly without throwing.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import type { TerminalCommandRequest, TerminalCommandResult } from '../agent/backend.js'
import instances from '../ink/instances.js'
import { logForDebugging } from './debug.js'
import { buildCmdExeSpawn, resolveWindowsShim } from './externalEditor.js'

/** Serializes terminal handoffs so two commands never double-suspend Ink/stdin. */
let handoffTail: Promise<void> = Promise.resolve()

function withHandoffLock<T>(task: () => Promise<T>): Promise<T> {
  const run = handoffTail.then(task, task)
  handoffTail = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

/** Merge `request.env` onto `baseEnv`, honoring `undefined` values as unsets. */
export function buildTerminalHandoffEnv(
  overrides?: Readonly<Record<string, string | undefined>>,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (overrides === undefined) return baseEnv
  const merged: NodeJS.ProcessEnv = { ...baseEnv }
  const win32 = platform === 'win32'
  for (const [key, value] of Object.entries(overrides)) {
    if (win32) {
      const upper = key.toUpperCase()
      for (const existing of Object.keys(merged)) {
        if (existing.toUpperCase() === upper && existing !== key) {
          delete merged[existing]
        }
      }
    }
    if (value === undefined) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return merged
}

export interface TerminalHandoffSpawnSpec {
  readonly file: string
  readonly args: readonly string[]
  readonly verbatim: boolean
}

function resolveWindowsExplicitOrShim(
  command: string,
  env: NodeJS.ProcessEnv,
): { readonly command: string; readonly viaCmd: boolean } {
  if (/[\\/]/u.test(command) && !/\.[a-z0-9]+$/iu.test(command)) {
    const extensions = (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map(ext => ext.trim())
      .filter(ext => ext !== '')
    for (const ext of extensions) {
      for (const casing of [ext, ext.toLowerCase()]) {
        const candidate = command + casing
        if (existsSync(candidate)) {
          return { command: candidate, viaCmd: /\.(cmd|bat)$/iu.test(candidate) }
        }
      }
    }
  }
  return resolveWindowsShim(command, env)
}

/**
 * Pure spawn descriptor builder for a terminal handoff command.
 * On Windows, `.cmd`/`.bat` shims go through `$comspec /d /s /c` with
 * cross-spawn quoting and `windowsVerbatimArguments: true`.
 */
export function resolveTerminalHandoffSpawn(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): TerminalHandoffSpawnSpec {
  if (platform === 'win32') {
    const shim = resolveWindowsExplicitOrShim(command, env)
    if (shim.viaCmd) {
      const cmd = buildCmdExeSpawn(shim.command, args, env)
      return { file: cmd.file, args: cmd.args, verbatim: cmd.verbatim }
    }
    return { file: shim.command, args: [...args], verbatim: false }
  }
  return { file: command, args: [...args], verbatim: false }
}

function hasNullByte(value: string): boolean {
  return value.includes('\0')
}

function spawnInherited(
  request: TerminalCommandRequest,
  env: NodeJS.ProcessEnv,
): Promise<TerminalCommandResult> {
  if (
    typeof request.command !== 'string'
    || request.command.trim() === ''
    || hasNullByte(request.command)
    || request.args.some(arg => typeof arg !== 'string' || hasNullByte(arg))
    || (request.cwd !== undefined && hasNullByte(request.cwd))
  ) {
    logForDebugging(`dsh-tui: terminal handoff rejected invalid command request (${JSON.stringify(request.command)})`)
    return Promise.resolve({ code: null, signal: null })
  }

  return new Promise(resolve => {
    let settled = false
    const finish = (result: TerminalCommandResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }

    const spec = resolveTerminalHandoffSpawn(request.command, request.args, env)
    let child
    try {
      child = spawn(spec.file, [...spec.args], {
        stdio: 'inherit',
        env,
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        ...(spec.verbatim ? { windowsVerbatimArguments: true } : {}),
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logForDebugging(`dsh-tui: terminal handoff spawn threw for "${request.command}" (${detail})`)
      finish({ code: null, signal: null })
      return
    }

    child.once('error', error => {
      const detail = error instanceof Error ? error.message : String(error)
      logForDebugging(`dsh-tui: terminal handoff error for "${request.command}" (${detail})`)
      finish({ code: null, signal: null })
    })
    child.once('close', (code, signal) => {
      finish({ code: code ?? null, signal: signal ?? null })
    })
  })
}

/**
 * Suspend the live Ink TUI (if present) / raw stdin, run an interactive CLI
 * command with inherited stdio, and unconditionally restore Ink and raw mode.
 *
 * Concurrent callers are serialized through a process-wide mutex so two
 * handoffs never double-suspend or race restoration. Never throws.
 */
export function runTerminalHandoff(request: TerminalCommandRequest): Promise<TerminalCommandResult> {
  return withHandoffLock(async (): Promise<TerminalCommandResult> => {
    const ink =
      instances.get(process.stdout) ??
      (instances.size === 1 ? [...instances.values()][0] : undefined)

    let handedToInk = false
    let rawModeSuspended = false
    // Ctrl+C during an interactive terminal handoff reaches the whole console
    // process group while raw mode is suspended; absorb SIGINT in the parent
    // TUI until the child finishes so only the child handles the interrupt.
    const ignoreInterrupt = (): void => {}
    process.on('SIGINT', ignoreInterrupt)
    try {
      if (ink !== undefined) {
        // Mark before calling enter so a partial failure still gets an exit pass.
        handedToInk = true
        ink.enterAlternateScreen()
      } else if (
        process.stdin.isTTY === true
        && process.stdin.isRaw === true
        && typeof process.stdin.setRawMode === 'function'
      ) {
        try {
          process.stdin.setRawMode(false)
          rawModeSuspended = true
        } catch {
          // Best effort: non-interactive or revoked TTY still runs safely.
        }
      }

      const childEnv = buildTerminalHandoffEnv(request.env)
      return await spawnInherited(request, childEnv)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logForDebugging(`dsh-tui: terminal handoff failed (${detail})`)
      return { code: null, signal: null }
    } finally {
      process.off('SIGINT', ignoreInterrupt)
      if (handedToInk) {
        try {
          ink?.exitAlternateScreen()
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          logForDebugging(`dsh-tui: terminal handoff restore failed (${detail})`)
        }
      } else if (
        rawModeSuspended
        && process.stdin.isTTY === true
        && typeof process.stdin.setRawMode === 'function'
      ) {
        try {
          process.stdin.setRawMode(true)
        } catch {
          // Best effort restore.
        }
      }
    }
  })
}
