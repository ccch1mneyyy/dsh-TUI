/**
 * The `claude` child process as this backend starts it:
 * which executable, with which environment, and where its stderr goes.
 *
 * - Executable: `executableOverride` → `CLAUDE_CODE_EXECUTABLE` → launchable
 *   PATH hit → cross-platform fallback user bin directories (npm/pnpm/yarn/bun/
 *   volta/fnm/nvm/mise/asdf/scoop/winget/choco/cargo/deno/`~/.local/bin`/native)
 *   → SDK bundle. Unspawnable npm/pnpm shims are followed to their binary or
 *   script entry; GUI apps (Claude Desktop) and WindowsApps stubs are skipped;
 *   the winning probe's version is reused.
 * - Environment: the SDK's `env` option replaces the child environment, so it
 *   is built from normalized `process.env` (+ optional host overrides), tagged
 *   with the client app and the session state events this backend reads, and
 *   scrubbed of the variables a parent Claude Code terminal exports (dsh-tui
 *   may itself run inside one; the child must not believe it is a nested
 *   entrypoint or join that session).
 * - stderr: never inherited (it would tear the alternate screen); every line
 *   goes to the debug log and to the host's deduplicated notice reporter.
 */
import { existsSync, realpathSync, statSync } from 'node:fs'
import { normalize } from 'node:path'
import type { ExecutableSource } from '../../agent/backend.js'
import {
  discoverExecutables,
  getEnvValue,
  getPathValue,
  hasPathKey,
  inferExecutableSource,
  isScriptFile,
  locateExecutable,
  normalizeEnv,
  parseShimTarget,
  probeExecutableVersion,
  type ProbeVersionResult,
} from '../shared/cli-discovery.js'

/** Where the executable came from (`/doctor`). */
export type ClaudeExecutableSource = 'env' | 'path' | 'bundled'

export interface ClaudeExecutable {
  /** Absolute path, or undefined to let the SDK use its bundled binary. */
  readonly path: string | undefined
  readonly source: ClaudeExecutableSource
  /** Winning probe's version; absent for an unprobed env path or SDK bundle. */
  readonly version?: string
  /** Granular discovery provenance (override, env, npm, fnm, local-bin, etc.). */
  readonly installSource?: ExecutableSource
  /** True when discovered in a fallback directory outside PATH. */
  readonly offPath?: boolean
  /** Diagnostic reason when an explicit override or discovered CLI failed to run. */
  readonly diagnostic?: string
  /** Path of a failing override or discovered candidate when no working CLI won. */
  readonly candidatePath?: string
}

export interface ResolveClaudeExecutableOptions {
  readonly executableOverride?: string
  readonly cwd?: string
  readonly appVersion?: string
}

/**
 * Variables a parent Claude Code session exports that must not leak. The CLI
 * reads several of them at start: `CLAUDE_CODE_CHILD_SESSION` and
 * `CLAUDE_CODE_SESSION_ATTENDED` would make our child run as the parent's
 * child session; the pid, exec path, effort, invoked skills, agent marker
 * and trace parent would attribute it to the parent's process and trace.
 */
const SCRUBBED_EXACT = [
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_PID', 'AI_AGENT',
  'TRACEPARENT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT', 'CLAUDE_CODE_INVOKED_SKILLS',
] as const
const SCRUBBED_PREFIX = 'CLAUDE_CODE_MESSAGING_'

/** Match symlinks, Windows short paths and case variants of the same file. */
function candidateKey(path: string): string {
  let real = path
  try {
    real = realpathSync.native(path)
  } catch {
    // The candidate may have disappeared since lookup; keep its original path.
  }
  const normalized = normalize(real)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function effectiveClaudeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  if (hasPathKey(env)) return normalizeEnv(env)
  const processPath = getPathValue(process.env)
  return processPath === undefined ? normalizeEnv(env) : normalizeEnv(env, { PATH: processPath })
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim()
  return process.platform === 'win32' ? trimmed.replace(/^"+|"+$/gu, '').trim() : trimmed
}

function isFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function probeEnvFor(env: NodeJS.ProcessEnv): Record<string, string> {
  return env === process.env ? normalizeEnv(process.env) : normalizeEnv(process.env, env)
}

/** Resolve the executable (never throws; the SDK binary is the fallback). */
export async function resolveClaudeExecutable(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveClaudeExecutableOptions = {},
): Promise<ClaudeExecutable> {
  const effective = effectiveClaudeEnv(env)
  const spawnEnv = probeEnvFor(env)

  // 1. Explicit user override from host settings takes exclusive precedence.
  const rawOverride = options.executableOverride?.trim()
  if (rawOverride !== undefined && rawOverride !== '') {
    const cleanedOverride = stripQuotes(rawOverride)
    const located = locateExecutable('claude', {
      env: effective,
      executableOverride: cleanedOverride,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      skipGui: false,
    })
    if (located === undefined) {
      return {
        path: undefined,
        source: 'bundled',
        installSource: 'override',
        offPath: false,
        candidatePath: cleanedOverride,
        diagnostic: `Configured executable not found: ${cleanedOverride}`,
      }
    }
    const target = process.platform === 'win32' && located.shimTarget !== undefined
      ? located.shimTarget
      : located.executablePath
    const probe = await probeClaudeVersion(target, options.appVersion, spawnEnv)
    return {
      path: target,
      source: 'env',
      installSource: 'override',
      offPath: false,
      ...(probe.version === undefined ? {} : { version: probe.version }),
      ...(probe.version === undefined && probe.diagnostic !== undefined ? { diagnostic: probe.diagnostic } : {}),
    }
  }

  // 2. Explicit `CLAUDE_CODE_EXECUTABLE` stays unvalidated on purpose: a typo
  //    or dead path the user set in env should fail loudly, not silently fall back.
  const rawConfigured = getEnvValue(effective, 'CLAUDE_CODE_EXECUTABLE')
  if (rawConfigured !== undefined && rawConfigured.trim() !== '') {
    const configured = stripQuotes(rawConfigured)
    if (isFile(configured)) {
      return { path: configured, source: 'env', installSource: 'env', offPath: false }
    }
  }

  // 3. Auto-discovery across PATH + cross-platform fallback user bin dirs.
  //    A candidate that cannot report its version cannot be spawned either (a
  //    hung one is cut off by the probe's SIGKILL timeout), so a dead shim never
  //    shadows a working copy further down PATH or in user bin dirs.
  const discovered = discoverExecutables('claude', {
    env: effective,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  const probedKeys = new Set<string>()
  let firstFailed: { readonly path: string; readonly source: ExecutableSource; readonly offPath: boolean; readonly diagnostic: string } | undefined

  for (const located of discovered) {
    const targets: string[] = []
    if (process.platform === 'win32') {
      if (located.shimTarget !== undefined) {
        targets.push(located.shimTarget)
      } else if (/\.(?:cmd|bat|ps1)$/iu.test(located.executablePath)) {
        const directTarget = parseShimTarget(located.executablePath)
        if (directTarget !== undefined) targets.push(directTarget)
        else {
          firstFailed ??= {
            path: located.executablePath,
            source: located.source,
            offPath: located.offPath,
            diagnostic: 'Shim script does not reference an existing Claude CLI entry',
          }
          continue
        }
      } else {
        targets.push(located.executablePath)
      }
    } else {
      targets.push(located.executablePath)
      if (located.shimTarget !== undefined) targets.push(located.shimTarget)
    }

    for (const target of targets) {
      const key = candidateKey(target)
      if (probedKeys.has(key)) continue
      probedKeys.add(key)
      const probe = await probeClaudeVersion(target, options.appVersion, spawnEnv)
      if (probe.version !== undefined) {
        return {
          path: target,
          source: 'path',
          version: probe.version,
          installSource: located.source,
          offPath: located.offPath,
        }
      }
      firstFailed ??= {
        path: target,
        source: located.source,
        offPath: located.offPath,
        diagnostic: probe.diagnostic ?? 'Claude CLI did not report a recognizable version',
      }
    }
  }

  return {
    path: undefined,
    source: 'bundled',
    ...(firstFailed === undefined ? {} : {
      candidatePath: firstFailed.path,
      installSource: firstFailed.source,
      offPath: firstFailed.offPath,
      diagnostic: firstFailed.diagnostic,
    }),
  }
}

/**
 * The child environment.
 *
 * `appVersion` is the running TUI's version as the host reports it
 * (`BackendHost.appVersion`) — the backend does not read the host's own
 * `package.json` (B-3). Absent (a host that cannot tell, an uninstalled
 * checkout) keeps the long-standing `dev` tag.
 */
export function buildClaudeEnv(options: { readonly appVersion?: string; readonly base?: NodeJS.ProcessEnv } = {}): Record<string, string> {
  const normalized = normalizeEnv(options.base ?? process.env)
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(normalized)) {
    const upper = process.platform === 'win32' ? key.toUpperCase() : key
    if ((SCRUBBED_EXACT as readonly string[]).includes(upper) || upper.startsWith(SCRUBBED_PREFIX)) continue
    env[key] = value
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `dsh-tui/${options.appVersion ?? 'dev'}`
  // `system/session_state_changed` is the authoritative idle signal; the CLI
  // only emits it when asked.
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1'
  return env
}

/** Probe `--version` with structured diagnostics; runs script entries through `process.execPath`. */
export function probeClaudeVersion(
  executable: string,
  appVersion?: string,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<ProbeVersionResult> {
  const script = isScriptFile(executable)
  return probeExecutableVersion(executable, ['--version'], {
    timeoutMs: 10_000,
    env: buildClaudeEnv({ ...(appVersion === undefined ? {} : { appVersion }), ...(baseEnv === undefined ? {} : { base: baseEnv }) }),
    useNodeForScripts: script,
    parse: stdout => /\d+\.\d+\.\d+(?:[-+][\w.]+)?/u.exec(stdout)?.[0],
  })
}

/** Read `--version`, starting script entries through `process.execPath` so bundled-Node hosts need no global `node`. */
export async function readClaudeVersion(
  executable: string,
  appVersion?: string,
  baseEnv?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const probe = await probeClaudeVersion(executable, appVersion, baseEnv)
  return probe.version
}

/** Infer install source for a resolved env path when not already tagged. */
export function inferClaudeInstallSource(filePath: string, env: NodeJS.ProcessEnv = process.env): ExecutableSource {
  return inferExecutableSource(filePath, env, { fallback: 'path' })
}

/**
 * The SDK `stderr` callback: chunks are split into lines; each non-empty line
 * goes to `line` (the host's debug log + deduplicating notice reporter).
 */
export function createStderrSink(line: (text: string) => void): (data: string) => void {
  let partial = ''
  return data => {
    const lines = (partial + data).split(/\r?\n/u)
    partial = lines.pop() ?? ''
    for (const text of lines) if (text.trim() !== '') line(text)
  }
}
