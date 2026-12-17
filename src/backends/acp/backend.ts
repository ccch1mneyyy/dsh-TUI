/**
 * A generic Agent Client Protocol backend: any agent that serves ACP over
 * stdio (`agy acp`, `opencode acp`, `gemini --experimental-acp`, …) becomes
 * an `AgentBackend` with the id `acp:<agent>` (the TUI registers presets as
 * `acp-<agent>`). Detection resolves the command and reads its version;
 * capabilities wait until use, and sign-in stays the agent's own.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute, win32 } from 'node:path'
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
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

const isFile = (path: string): boolean => {
  try { return statSync(path).isFile() } catch { return false }
}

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

/** Headless Antigravity login before session/new can demand authentication. */
export async function openAgyAuthentication(spec: AcpAgentSpec, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  if (spec.key !== 'agy') throw new Error('This authentication entry is for the agy ACP agent')
  const rawEnv = spec.env
  const env = resolveAcpEnv(spec.key, rawEnv)
  const command = await which(spec.command, host.cwd, env) ?? spec.command
  return openAgyAuthenticationProcess({ command, args: [...spec.args], cwd: host.cwd, ...(rawEnv !== undefined ? { env: rawEnv } : {}) }, host, signal)
}

/** The executable spawn would start with this cwd and env, or undefined. */
function which(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (process.platform !== 'win32') {
    // Walk PATH as the child's exec would: minimal installs may have no `which`,
    // and relative or empty entries belong to the child's cwd. Plain joins leave
    // symlink/.. components to the kernel, as exec does.
    const base = isAbsolute(cwd) ? cwd : `${process.cwd()}/${cwd}`
    const absolute = (path: string): string => isAbsolute(path) ? path : `${base}/${path}`
    const candidates = command.includes('/') ? [absolute(command)]
      : (env.PATH ?? '/usr/bin:/bin').split(':').map(directory => absolute(directory === '' ? command : `${directory}/${command}`))
    return Promise.resolve(candidates.find(candidate => {
      try {
        accessSync(candidate, constants.X_OK)
        return statSync(candidate).isFile()
      } catch {
        return false
      }
    }))
  }
  // A custom agent given by absolute or path-qualified location must be a real file.
  if (isAbsolute(command) || command.includes('\\') || command.includes('/')) {
    const candidate = isAbsolute(command) ? command : win32.resolve(cwd, command)
    return Promise.resolve(isFile(candidate) ? candidate : undefined)
  }
  return new Promise(resolve => {
    const systemRoot = env.SystemRoot || process.env.SystemRoot || 'C:\\Windows'
    const whereExe = win32.join(systemRoot, 'System32', 'where.exe')
    const child = execFile(whereExe, [command], { cwd, env, timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(undefined)
      const paths = stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '' && isFile(line))
      // `where` lists the extensionless npm shim first; only .exe/.cmd/.bat/.com spawn.
      resolve(paths.find(path => /\.(?:exe|cmd|bat|com)$/iu.test(path)) ?? paths[0])
    })
    child.stdin?.end()
  })
}

function readVersion(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise(resolve => {
    const { file, args: commandArgs, verbatim } = spawnCommand(executable, args)
    const child = execFile(file, commandArgs, { cwd, env, timeout: 10_000, killSignal: 'SIGKILL', windowsHide: true, windowsVerbatimArguments: verbatim }, (error, stdout) => {
      if (error) return resolve(undefined)
      resolve(/\d+\.\d+[\w.+-]*/u.exec(stdout)?.[0])
    })
    child.stdin?.end()
  })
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
  const buildLaunch = (command: string, cwd: string, shared: AcpDiscovery, flagOverride?: AcpCliFlag): AcpLaunch => {
    const liveEnv = spec.env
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
      const rawEnv = spec.env
      const env = resolveAcpEnv(spec.key, rawEnv)
      const resolved = await which(spec.command, host.cwd, env)
      if (resolved === undefined) {
        if (spec.key === 'pi') {
          const npx = await which('npx', host.cwd, env)
          if (npx !== undefined) return { installed: false, hint: acpText(host.locale(), 'pi-missing-with-npx') }
        }
        return { installed: false, ...(spec.hint ? { hint: spec.hint } : {}) }
      }
      const version = spec.versionArgs === undefined ? undefined : await readVersion(resolved, spec.versionArgs, host.cwd, env)
      const shared = discovery(resolved, version)
      if (hasAcpFlagFallback && shared.acpFlag === undefined && findAcpFlag(spec.args) !== undefined) {
        const probed = await probeAcpFlag(resolved, host.cwd, env)
        if (probed !== undefined) shared.acpFlag = probed
      }
      const resolveLaunch = () => buildLaunch(resolved, host.cwd, shared)
      const launch = resolveLaunch()
      if (current === selection) {
        detected = { command: resolved, version }
        context = { launch, resolveLaunch, agentKey: spec.key, host, discovery: shared }
      }
      const auth = detectAcpAuth(spec.key, env)
      return {
        installed: true,
        auth,
        ...(auth !== 'ok' ? { loginInSession: true as const } : {}),
        ...(version === undefined ? {} : { version }),
      }
    },
    async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
      const current = ++selection
      const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
      // A target can use a different cwd than detect; relative commands and
      // PATH entries must be resolved again for the process being opened.
      const env = resolveAcpEnv(spec.key, spec.env)
      const command = await which(spec.command, cwd, env) ?? spec.command
      const version = detected?.command === command ? detected.version
        : spec.versionArgs === undefined ? undefined : await readVersion(command, spec.versionArgs, cwd, env)
      const shared = discovery(command, version)
      const resolveLaunch = () => buildLaunch(command, cwd, shared)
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
        const retryLaunch = buildLaunch(command, cwd, shared, fallbackFlag)
        session = await openAcpSession(id, retryLaunch, target, host, spec.key, shared, {
          resolveLaunch: () => buildLaunch(command, cwd, shared, fallbackFlag),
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
