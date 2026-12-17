/**
 * A generic Agent Client Protocol backend: any agent that serves ACP over
 * stdio (`agy acp`, `opencode acp`, `gemini --experimental-acp`, …) becomes
 * an `AgentBackend` with the id `acp:<agent>` (the TUI registers presets as
 * `acp-<agent>`). Detection resolves the command and reads its version;
 * capabilities wait until use, and sign-in stays the agent's own.
 */
import { execFile } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import { spawnCommand } from '../shared/spawn-command.js'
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

/** Headless Antigravity login before session/new can demand authentication. */
export async function openAgyAuthentication(spec: AcpAgentSpec, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  if (spec.key !== 'agy') throw new Error('This authentication entry is for the agy ACP agent')
  const command = await which(spec.command, host.cwd, { ...process.env, ...spec.env }) ?? spec.command
  return openAgyAuthenticationProcess({ command, args: spec.args, cwd: host.cwd, ...(spec.env ? { env: spec.env } : {}) }, host, signal)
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
  // A custom agent given by path is found where it says it is.
  if (isAbsolute(command)) return Promise.resolve(existsSync(command) ? command : undefined)
  return new Promise(resolve => {
    execFile('where', [command], { cwd, env, timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(undefined)
      const paths = stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
      // `where` lists the extensionless npm shim first; only .exe/.cmd spawn.
      resolve(paths.find(path => /\.(?:exe|cmd|bat)$/iu.test(path)) ?? paths[0])
    })
  })
}

function readVersion(executable: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise(resolve => {
    const { file, args: commandArgs, verbatim } = spawnCommand(executable, args)
    execFile(file, commandArgs, { cwd, env, timeout: 10_000, killSignal: 'SIGKILL', windowsHide: true, windowsVerbatimArguments: verbatim }, (error, stdout) => {
      if (error) return resolve(undefined)
      resolve(/\d+\.\d+[\w.+-]*/u.exec(stdout)?.[0])
    })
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
      const env = { ...process.env, ...spec.env }
      const resolved = await which(spec.command, host.cwd, env)
      if (resolved === undefined) return { installed: false, ...(spec.hint ? { hint: spec.hint } : {}) }
      const version = spec.versionArgs === undefined ? undefined : await readVersion(resolved, spec.versionArgs, host.cwd, env)
      const launch = { command: resolved, args: spec.args, cwd: host.cwd, ...(spec.env ? { env: spec.env } : {}) }
      if (current === selection) {
        detected = { command: resolved, version }
        context = { launch, host, discovery: discovery(resolved, version) }
      }
      return { installed: true, auth: 'unknown', loginInSession: true, ...(version === undefined ? {} : { version }) }
    },
    async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
      const current = ++selection
      const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
      // A target can use a different cwd than detect; relative commands and
      // PATH entries must be resolved again for the process being opened.
      const command = await which(spec.command, cwd, { ...process.env, ...spec.env }) ?? spec.command
      const version = detected?.command === command ? detected.version
        : spec.versionArgs === undefined ? undefined : await readVersion(command, spec.versionArgs, cwd, { ...process.env, ...spec.env })
      const launch = { command, args: spec.args, cwd, ...(spec.env ? { env: spec.env } : {}) }
      const shared = discovery(command, version)
      const session = await openAcpSession(id, launch, target, host, spec.key, shared)
      // Startup consumers may already hold the catalog. A newer detect/open
      // owns its context even when this earlier open takes longer to finish.
      if (current === selection) context = { launch, host, discovery: shared }
      return session
    },
  }
}
