/**
 * A generic Agent Client Protocol backend: any agent that serves ACP over
 * stdio (`agy acp`, `opencode acp`, `gemini --experimental-acp`, …) becomes
 * an `AgentBackend` with the id `acp:<agent>`. Detection resolves the command
 * and negotiates capabilities in a short-lived process; sign-in stays the
 * agent's own (`auth: 'unknown'`).
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { AgentBackend, BackendDetection, BackendHost, OpenTarget, SessionCatalog } from '../../agent/backend.js'
import type { AgentSession } from '../../agent/session.js'
import { createAcpCatalog, supportsAcpList, withAcpAgent } from './catalog.js'
import { openAcpSession } from './session.js'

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

/** Agents known to serve ACP on stdio. */
export const ACP_PRESETS: readonly AcpAgentSpec[] = [
  { key: 'agy', label: 'Antigravity', command: 'agy', args: ['acp'], versionArgs: ['--version'], hint: 'Install the Antigravity CLI (agy) and run `agy login`.' },
  { key: 'opencode', label: 'OpenCode', command: 'opencode', args: ['acp'], versionArgs: ['--version'], hint: 'Install OpenCode: npm i -g opencode-ai' },
  { key: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'], versionArgs: ['--version'], hint: 'Install Gemini CLI: npm i -g @google/gemini-cli' },
  { key: 'qwen', label: 'Qwen Code', command: 'qwen', args: ['--experimental-acp'], versionArgs: ['--version'], hint: 'Install Qwen Code: npm i -g @qwen-code/qwen-code' },
  { key: 'pi', label: 'Pi', command: 'pi-acp', args: [], hint: 'Install pi and its ACP adapter (pi-acp).' },
]

function which(command: string): Promise<string | undefined> {
  // A custom agent given by path is found where it says it is.
  if (isAbsolute(command)) return Promise.resolve(existsSync(command) ? command : undefined)
  const win = process.platform === 'win32'
  return new Promise(resolve => {
    execFile(win ? 'where' : 'which', [command], { timeout: 5000, windowsHide: true }, (error, stdout) => {
      if (error) return resolve(undefined)
      const paths = stdout.split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
      // `where` lists the extensionless npm shim first; only .exe/.cmd spawn.
      resolve(win ? paths.find(path => /\.(?:exe|cmd|bat)$/iu.test(path)) ?? paths[0] : paths[0])
    })
  })
}

function readVersion(executable: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise(resolve => {
    const shim = process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(executable)
    execFile(executable, [...args], { timeout: 10_000, windowsHide: true, shell: shim }, (error, stdout) => {
      if (error) return resolve(undefined)
      resolve(/\d+\.\d+[\w.+-]*/u.exec(stdout)?.[0])
    })
  })
}

export function createAcpBackend(spec: AcpAgentSpec): AgentBackend {
  const id = `acp:${spec.key}`
  let resolved: string | undefined
  let catalog: SessionCatalog | undefined
  return {
    id,
    descriptor: { label: spec.label },
    get catalog() { return catalog },
    async detect(host: BackendHost): Promise<BackendDetection> {
      catalog = undefined
      resolved = await which(spec.command)
      if (resolved === undefined) return { installed: false, ...(spec.hint ? { hint: spec.hint } : {}) }
      const version = spec.versionArgs === undefined ? undefined : await readVersion(resolved, spec.versionArgs)
      const launch = { command: resolved, args: spec.args, cwd: host.cwd, ...(spec.env ? { env: spec.env } : {}) }
      try {
        const supported = await withAcpAgent(launch, host, async (_connection, init) => supportsAcpList(init))
        if (supported) catalog = createAcpCatalog(id, launch, host)
      } catch (error) {
        host.debug(`${id}: capability discovery failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return { installed: true, auth: 'unknown', loginInSession: true, ...(version === undefined ? {} : { version }) }
    },
    async open(target: OpenTarget, host: BackendHost): Promise<AgentSession> {
      const command = resolved ?? await which(spec.command) ?? spec.command
      const cwd = target.kind === 'create' ? target.cwd : target.cwd ?? host.cwd
      return openAcpSession(id, { command, args: spec.args, cwd, ...(spec.env ? { env: spec.env } : {}) }, target, host)
    },
  }
}
