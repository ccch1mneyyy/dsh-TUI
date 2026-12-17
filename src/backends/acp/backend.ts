/**
 * A generic Agent Client Protocol backend: any agent that serves ACP over
 * stdio (`agy acp`, `opencode acp`, `gemini --experimental-acp`, …) becomes
 * an `AgentBackend` with the id `acp:<agent>` (the TUI registers presets as
 * `acp-<agent>`). Detection resolves the command via the unified cross-platform
 * discovery engine and reads its version; capabilities wait until use, and
 * sign-in stays the agent's own.
 */
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import {
  discoverExecutables,
  mergeEnvOverrides,
  normalizeEnv,
  probeExecutableVersion,
  readPackageVersion,
  type LocatedExecutable,
} from '../shared/cli-discovery.js'
import { createAcpCatalog, type AcpCatalogContext, type AcpDiscovery } from './catalog.js'
import { openAcpSession } from './session.js'
import { acpSessionPrefs } from './prefs.js'
import { openAgyAuthenticationProcess, type AgyAuthentication } from './agy-auth.js'

export { ACP_PRESETS } from './manifest.js'

export interface AcpAgentSpec {
  /** The agent key: the backend id is `acp:<key>`. */
  readonly key: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  /** Arguments that print the version (`--version`); absent = not probed. */
  readonly versionArgs?: readonly string[]
  /** How to install or sign in (shown when not installed). */
  readonly hint?: string
}

function mergeAcpEnv(host: BackendHost, spec: AcpAgentSpec): Record<string, string> {
  const withHost = host.env === undefined ? normalizeEnv(process.env) : normalizeEnv(process.env, host.env)
  return spec.env === undefined ? withHost : normalizeEnv(withHost, spec.env)
}

function launchEnvFor(host: BackendHost, spec: AcpAgentSpec): Readonly<Record<string, string | undefined>> | undefined {
  if (host.env === undefined) return spec.env
  return mergeEnvOverrides(host.env, spec.env)
}

function cleanOverride(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  const cleaned = process.platform === 'win32' ? trimmed.replace(/^"+|"+$/gu, '').trim() : trimmed
  return cleaned === '' ? undefined : cleaned
}

/** Resolve the executable spawn would start with this cwd, env, and optional override. */
function resolveAcpExecutable(
  command: string,
  cwd: string,
  env: Record<string, string>,
  executableOverride?: string,
): LocatedExecutable | undefined {
  const override = cleanOverride(executableOverride)
  const candidates = discoverExecutables(command, {
    cwd,
    env,
    ...(override === undefined ? {} : { executableOverride: override }),
  })
  if (override !== undefined) return candidates[0]
  if (process.platform === 'win32') {
    // Windows CreateProcess cannot execute raw JS scripts directly; require a
    // spawnable .exe / .cmd / .bat / .ps1 (or an unwrapped .exe target).
    return candidates.find(candidate => !candidate.isScript)
  }
  return candidates[0]
}

function fastPackageVersion(located: LocatedExecutable, versionArgs: readonly string[]): string | undefined {
  if (versionArgs.length !== 1) return undefined
  const isPackagedLauncher = /\.(?:cmd|bat|ps1)$/iu.test(located.executablePath)
    || located.realPath !== located.executablePath
    || located.source === 'volta'
  if (!isPackagedLauncher) return undefined
  return located.packageVersion ?? readPackageVersion(located.executablePath)
}

/** Headless Antigravity login before session/new can demand authentication. */
export async function openAgyAuthentication(spec: AcpAgentSpec, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  if (spec.key !== 'agy') throw new Error('This authentication entry is for the agy ACP agent')
  const env = mergeAcpEnv(host, spec)
  const command = resolveAcpExecutable(spec.command, host.cwd, env, host.executableOverride)?.executablePath ?? spec.command
  const launchEnv = launchEnvFor(host, spec)
  return openAgyAuthenticationProcess({ command, args: spec.args, cwd: host.cwd, ...(launchEnv ? { env: launchEnv } : {}) }, host, signal)
}

/** A registered host id enables TUI startup; the headless factory keeps its
 *  existing `acp:<key>` identity. ACP session ids are unchanged in either case. */
export function createAcpBackend(spec: AcpAgentSpec, hostId?: string): AgentBackend {
  const id = hostId ?? `acp:${spec.key}`
  let context: AcpCatalogContext | undefined
  const catalog = createAcpCatalog(id, () => context)
  let selection = 0
  let detected: { command: string; version: string | undefined } | undefined
  const discoveries = new Map<string, AcpDiscovery>()
  const discovery = (command: string, version: string | undefined): AcpDiscovery => {
    const key = JSON.stringify([command, version])
    let cached = discoveries.get(key)
    if (cached === undefined) {
      cached = {}
      discoveries.set(key, cached)
    }
    return cached
  }
  return {
    id,
    descriptor: { label: spec.label },
    get catalog() { return context === undefined ? undefined : catalog },
    ...(hostId === undefined ? {} : {
      launch: {
        sessionPrefs: acpSessionPrefs,
        resumeCommand: (sessionId: string) => {
          // The Windows installer opens cmd.exe, where single quotes are
          // literal. Keep embedded quotes and trailing backslashes in argv.
          const quoted = process.platform === 'win32'
            ? `"${sessionId.replace(/(\\*)"/gu, '$1$1""').replace(/(\\+)$/u, '$1$1')}"`
            : `'${sessionId.replace(/'/gu, "'\\''")}'`
          return `dsh-tui --backend ${id} --resume=${quoted}`
        },
      },
    }),
    async detect(host: BackendHost): Promise<BackendDetection> {
      const current = ++selection
      context = undefined
      detected = undefined
      // Yield once so callers observing the catalog while `detect()` is
      // pending always see `context === undefined`, matching async lookup.
      await Promise.resolve()
      const env = mergeAcpEnv(host, spec)
      const override = cleanOverride(host.executableOverride)
      const located = resolveAcpExecutable(spec.command, host.cwd, env, override)
      if (located === undefined) {
        if (override !== undefined) {
          return {
            installed: false,
            cliFound: false,
            status: 'broken',
            executablePath: override,
            source: 'override',
            offPath: false,
            diagnostic: `Configured executable not found: ${override}`,
            ...(spec.hint ? { hint: spec.hint } : {}),
          }
        }
        return {
          installed: false,
          cliFound: false,
          status: 'not-installed',
          ...(spec.hint ? { hint: spec.hint } : {}),
        }
      }

      const resolved = located.executablePath
      let version: string | undefined
      let timedOutDiagnostic: string | undefined

      if (spec.versionArgs !== undefined) {
        const fastVersion = fastPackageVersion(located, spec.versionArgs)
        if (fastVersion !== undefined) {
          version = fastVersion
        } else {
          const probe = await probeExecutableVersion(resolved, spec.versionArgs, {
            cwd: host.cwd,
            env,
            timeoutMs: 10_000,
            parse: stdout => /\d+\.\d+[\w.+-]*/u.exec(stdout)?.[0],
          })
          const spawnError = probe.errorCode === 'ENOENT' || probe.errorCode === 'EACCES' || probe.errorCode === 'ENOEXEC'
          const failedExit = probe.exitCode !== undefined && probe.exitCode !== null && probe.exitCode !== 0 && probe.timedOut !== true
          if (spawnError || failedExit) {
            return {
              installed: false,
              cliFound: true,
              status: 'broken',
              executablePath: resolved,
              source: located.source,
              offPath: located.offPath,
              ...(probe.diagnostic === undefined ? {} : { diagnostic: probe.diagnostic }),
              ...(spec.hint ? { hint: spec.hint } : {}),
            }
          }
          version = probe.version
          if (probe.timedOut === true && probe.diagnostic !== undefined) {
            timedOutDiagnostic = probe.diagnostic
          }
        }
      }

      const launchEnv = launchEnvFor(host, spec)
      const launch = { command: resolved, args: spec.args, cwd: host.cwd, ...(launchEnv ? { env: launchEnv } : {}) }
      if (current === selection) {
        detected = { command: resolved, version }
        context = { launch, host, discovery: discovery(resolved, version) }
      }
      return {
        installed: true,
        cliFound: true,
        status: 'ready',
        executablePath: resolved,
        source: located.source,
        offPath: located.offPath,
        auth: 'unknown',
        loginInSession: true,
        ...(version === undefined ? {} : { version }),
        ...(timedOutDiagnostic === undefined ? {} : { diagnostic: timedOutDiagnostic }),
      }
    },
    async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
      const current = ++selection
      const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
      const env = mergeAcpEnv(host, spec)
      // A target can use a different cwd than detect; relative commands and
      // PATH entries must be resolved again for the process being opened.
      const located = resolveAcpExecutable(spec.command, cwd, env, host.executableOverride)
      const command = located?.executablePath ?? cleanOverride(host.executableOverride) ?? spec.command
      let version = detected?.command === command ? detected.version : undefined
      if (detected?.command !== command && spec.versionArgs !== undefined) {
        const fastVersion = located === undefined ? undefined : fastPackageVersion(located, spec.versionArgs)
        if (fastVersion !== undefined) {
          version = fastVersion
        } else {
          version = (await probeExecutableVersion(command, spec.versionArgs, {
            cwd,
            env,
            timeoutMs: 10_000,
            parse: stdout => /\d+\.\d+[\w.+-]*/u.exec(stdout)?.[0],
          })).version
        }
      }
      const launchEnv = launchEnvFor(host, spec)
      const launch = { command, args: spec.args, cwd, ...(launchEnv ? { env: launchEnv } : {}) }
      const shared = discovery(command, version)
      const session = await openAcpSession(id, launch, target, host, spec.key, shared)
      // Startup consumers may already hold the catalog. A newer detect/open
      // owns its context even when this earlier open takes longer to finish.
      if (current === selection) context = { launch, host, discovery: shared }
      return session
    },
  }
}
