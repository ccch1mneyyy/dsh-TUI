/**
 * A generic Agent Client Protocol backend: any agent that serves ACP over
 * stdio (`agy acp`, `opencode acp`, `gemini --experimental-acp`, …) becomes
 * an `AgentBackend` with the id `acp:<agent>` (the TUI registers presets as
 * `acp-<agent>`). Detection resolves the command via the unified cross-platform
 * discovery engine and reads its version; capabilities wait until use, and
 * sign-in stays the agent's own.
 */
import { execFile } from 'node:child_process'
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import {
  discoverExecutables,
  mergeEnvOverrides,
  probeExecutableVersion,
  readPackageVersion,
  type LocatedExecutable,
} from '../shared/cli-discovery.js'
import { spawnCommand } from '../shared/spawn-command.js'
import { createAcpCatalog, type AcpCatalogContext, type AcpDiscovery } from './catalog.js'
import { openAcpSession } from './session.js'
import { acpSessionPrefs } from './prefs.js'
import { openAgyAuthenticationProcess, type AgyAuthentication } from './agy-auth.js'
import { detectAcpAuth } from './oauth-detect.js'
import { resolveAcpEnv, type AcpLaunch } from './rpc.js'
import { acpText } from './text.js'

export { ACP_PRESETS } from './manifest.js'

export interface AcpAgentSpec {
  /** The agent key: the backend id is `acp:<key>`. */
  readonly key: string
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Arguments that print the version (`--version`); absent = not probed. */
  readonly versionArgs?: readonly string[]
  /** How to install or sign in (shown when not installed). */
  readonly hint?: string
}

type AcpCliFlag = '--acp' | '--experimental-acp'

function findAcpFlag(args: readonly string[]): AcpCliFlag | undefined {
  if (args.includes('--acp')) return '--acp'
  if (args.includes('--experimental-acp')) return '--experimental-acp'
  return undefined
}

function applyAcpFlag(args: readonly string[], flag: AcpCliFlag | undefined): readonly string[] {
  if (flag === undefined) return [...args]
  return args.map(arg => arg === '--acp' || arg === '--experimental-acp' ? flag : arg)
}

function isUnsupportedAcpFlagError(error: unknown, startupStderr: readonly string[]): boolean {
  const combined = [error instanceof Error ? error.message : String(error), ...startupStderr].join('\n')
  return /(?:unknown|unrecognized|unexpected|invalid|unsupported)\s+(?:argument|option|flag)s?/iu.test(combined)
    && /(?:--(?:experimental-)?acp|experimental-acp)/iu.test(combined)
}

function launchEnvFor(host: BackendHost, spec: AcpAgentSpec): Readonly<Record<string, string | undefined>> | undefined {
  if (host.env === undefined) return spec.env
  return mergeEnvOverrides(host.env, spec.env)
}

function mergeAcpEnv(host: BackendHost, spec: AcpAgentSpec): Record<string, string> {
  return resolveAcpEnv(spec.key, launchEnvFor(host, spec))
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

function probeAcpFlag(executable: string, cwd: string, env: NodeJS.ProcessEnv): Promise<AcpCliFlag | undefined> {
  return new Promise(resolve => {
    const { file, args: commandArgs, verbatim } = spawnCommand(executable, ['--help'])
    const child = execFile(file, commandArgs, { cwd, env, timeout: 5000, killSignal: 'SIGKILL', windowsHide: true, windowsVerbatimArguments: verbatim }, (_error, stdout, stderr) => {
      const text = `${stdout}\n${stderr}`
      if (/(?:^|[\s,|])--acp(?=$|[\s,|=])/mu.test(text)) return resolve('--acp')
      if (/(?:^|[\s,|])--experimental-acp(?=$|[\s,|=])/mu.test(text)) return resolve('--experimental-acp')
      resolve(undefined)
    })
    child.stdin?.end()
  })
}

/** Headless Antigravity login before session/new can demand authentication. */
export async function openAgyAuthentication(spec: AcpAgentSpec, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  if (spec.key !== 'agy') throw new Error('This authentication entry is for the agy ACP agent')
  const env = mergeAcpEnv(host, spec)
  const command = resolveAcpExecutable(spec.command, host.cwd, env, host.executableOverride)?.executablePath ?? spec.command
  const launchEnv = launchEnvFor(host, spec)
  return openAgyAuthenticationProcess({ command, args: [...spec.args], cwd: host.cwd, ...(launchEnv !== undefined ? { env: launchEnv } : {}) }, host, signal)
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
  const hasAcpFlagFallback = spec.key === 'gemini' || spec.key === 'qwen'
  const buildLaunch = (command: string, cwd: string, shared: AcpDiscovery, host: BackendHost, flagOverride?: AcpCliFlag): AcpLaunch => {
    const liveEnv = launchEnvFor(host, spec)
    const liveArgs = spec.args
    const args = hasAcpFlagFallback ? applyAcpFlag(liveArgs, flagOverride ?? shared.acpFlag) : [...liveArgs]
    return { command, args, cwd, ...(liveEnv !== undefined ? { env: liveEnv } : {}) }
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
        if (spec.key === 'pi') {
          const npx = resolveAcpExecutable('npx', host.cwd, env)
          if (npx !== undefined) {
            return {
              installed: false,
              cliFound: false,
              status: 'not-installed',
              hint: acpText(host.locale(), 'pi-missing-with-npx'),
            }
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
          const failedExit = probe.exitCode !== undefined && probe.exitCode !== null && probe.exitCode !== 0
          if (probe.failed === true || probe.timedOut === true || probe.errorCode !== undefined || failedExit) {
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
        }
      }

      const shared = discovery(resolved, version)
      if (hasAcpFlagFallback && shared.acpFlag === undefined && findAcpFlag(spec.args) !== undefined) {
        const probed = await probeAcpFlag(resolved, host.cwd, env)
        if (probed !== undefined) shared.acpFlag = probed
      }
      const resolveLaunch = () => buildLaunch(resolved, host.cwd, shared, host)
      const launch = resolveLaunch()
      if (current === selection) {
        detected = { command: resolved, version }
        context = { launch, resolveLaunch, agentKey: spec.key, host, discovery: shared }
      }
      const auth = detectAcpAuth(spec.key, env)
      return {
        installed: true,
        cliFound: true,
        status: 'ready',
        executablePath: resolved,
        source: located.source,
        offPath: located.offPath,
        auth,
        ...(auth !== 'ok' ? { loginInSession: true as const } : {}),
        ...(version === undefined ? {} : { version }),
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
      const shared = discovery(command, version)
      const resolveLaunch = () => buildLaunch(command, cwd, shared, host)
      const firstLaunch = resolveLaunch()
      const startupStderr: string[] = []
      let session: AgentSession
      try {
        session = await openAcpSession(id, firstLaunch, target, host, spec.key, shared, {
          resolveLaunch,
          onStartupStderr: line => { startupStderr.push(line) },
        })
        if (hasAcpFlagFallback && shared.acpFlag === undefined) {
          const used = findAcpFlag(firstLaunch.args)
          if (used !== undefined) shared.acpFlag = used
        }
      } catch (error) {
        const attemptedFlag = hasAcpFlagFallback ? findAcpFlag(firstLaunch.args) : undefined
        if (attemptedFlag === undefined || !isUnsupportedAcpFlagError(error, startupStderr)) throw error
        const fallbackFlag: AcpCliFlag = attemptedFlag === '--acp' ? '--experimental-acp' : '--acp'
        const retryLaunch = buildLaunch(command, cwd, shared, host, fallbackFlag)
        session = await openAcpSession(id, retryLaunch, target, host, spec.key, shared, {
          resolveLaunch: () => buildLaunch(command, cwd, shared, host, fallbackFlag),
        })
        shared.acpFlag = fallbackFlag
      }
      // Startup consumers may already hold the catalog. A newer detect/open
      // owns its context even when this earlier open takes longer to finish.
      if (current === selection) {
        context = { launch: resolveLaunch(), resolveLaunch, agentKey: spec.key, host, discovery: shared }
      }
      return session
    },
  }
}
