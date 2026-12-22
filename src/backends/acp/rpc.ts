/**
 * JSON-RPC 2.0 over newline-delimited JSON on a child's stdio: the ACP
 * transport. One connection per agent process; requests in both directions
 * (the agent asks for permissions), notifications for `session/update`.
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { win32 } from 'node:path'
import { spawnCommand } from '../shared/spawn-command.js'

export type AcpRequestId = number | string

/** Canonical wire-id key preserving JSON-RPC number vs string distinction. */
export const acpWireIdKey = (id: AcpRequestId): string => `${typeof id}:${String(id)}`

/** Copy all own string keys (including non-enumerable properties and Proxy
 *  traps) while preserving explicit `undefined` unset markers. */
export function copyEnv(source: Readonly<Record<string, string | undefined>> | undefined): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {}
  if (source === undefined || source === null) return out
  for (const key of Object.getOwnPropertyNames(source)) {
    const value = source[key]
    if (value === undefined || typeof value === 'string') out[key] = value
  }
  return out
}

/** Merge env layers left-to-right, honoring Proxy / non-enumerable own keys
 *  and treating `undefined` values as explicit unsets (case-insensitive on Win32). */
export function mergeEnv(
  base: Readonly<Record<string, string | undefined>>,
  ...layers: readonly (Readonly<Record<string, string | undefined>> | undefined)[]
): Record<string, string> {
  const result: Record<string, string> = {}
  const lowerToKey = process.platform === 'win32' ? new Map<string, string>() : undefined
  const setKey = (key: string, value: string | undefined): void => {
    if (lowerToKey !== undefined) {
      const lower = key.toLowerCase()
      const previous = lowerToKey.get(lower)
      if (previous !== undefined && previous !== key) delete result[previous]
      if (value === undefined) {
        delete result[key]
        lowerToKey.delete(lower)
      } else {
        result[key] = value
        lowerToKey.set(lower, key)
      }
      return
    }
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  const apply = (source: Readonly<Record<string, string | undefined>> | undefined): void => {
    if (source === undefined || source === null) return
    for (const key of Object.getOwnPropertyNames(source)) {
      const value = source[key]
      if (value === undefined || typeof value === 'string') setKey(key, value)
    }
  }
  apply(base)
  for (const layer of layers) apply(layer)
  return result
}

function getEnvCaseAware(env: Readonly<Record<string, string | undefined>>, key: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, key)) return env[key]
  if (process.platform === 'win32') {
    const lower = key.toLowerCase()
    for (const existing of Object.getOwnPropertyNames(env)) {
      if (existing.toLowerCase() === lower) return env[existing]
    }
  }
  return undefined
}

function hasEnvKeyCaseAware(source: Readonly<Record<string, string | undefined>> | undefined, key: string): boolean {
  if (source === undefined || source === null) return false
  if (process.platform === 'win32') {
    const lower = key.toLowerCase()
    return Object.getOwnPropertyNames(source).some(existing => existing.toLowerCase() === lower)
  }
  return Object.getOwnPropertyNames(source).includes(key)
}

function deleteEnvCaseAware(env: Record<string, string>, key: string): void {
  if (process.platform === 'win32') {
    const lower = key.toLowerCase()
    for (const existing of Object.getOwnPropertyNames(env)) {
      if (existing.toLowerCase() === lower) delete env[existing]
    }
    return
  }
  delete env[key]
}

const isTruthyEnv = (value: string | undefined): boolean =>
  value !== undefined && /^(?:1|true|yes)$/iu.test(value.trim())

/** Resolve the effective child environment for an ACP agent. For `gemini`,
 *  strip an ambient `GOOGLE_API_KEY` only when `GEMINI_API_KEY` is set, Vertex
 *  mode (`GOOGLE_GENAI_USE_VERTEXAI`) is not enabled, and `override` did not
 *  explicitly supply `GOOGLE_API_KEY`. Never strip `GOOGLE_GENAI_USE_VERTEXAI`. */
export function resolveAcpEnv(
  agentKey: string,
  override?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const merged = mergeEnv(process.env, override)
  if (agentKey === 'gemini') {
    const geminiKey = getEnvCaseAware(merged, 'GEMINI_API_KEY')?.trim()
    const useVertex = isTruthyEnv(getEnvCaseAware(merged, 'GOOGLE_GENAI_USE_VERTEXAI'))
    if (geminiKey && !useVertex && !hasEnvKeyCaseAware(override, 'GOOGLE_API_KEY')) {
      deleteEnvCaseAware(merged, 'GOOGLE_API_KEY')
    }
  }
  return merged
}

/** An error the agent answered a request with. */
export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message)
    this.name = 'AcpRpcError'
  }
}

/** The process ended (or never started) while a request was outstanding. */
export class AcpClosedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AcpClosedError'
  }
}

export interface AcpLaunch {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Pre-resolved full environment; when set, bypasses merging `process.env`. */
  readonly resolvedEnv?: Readonly<Record<string, string>>
}

export interface AcpConnectionHandlers {
  /** A notification from the agent. */
  notification(method: string, params: unknown): void
  /** A request from the agent; the resolved value is the result, a throw an error reply. */
  request(method: string, params: unknown, id: AcpRequestId): Promise<unknown>
  /** One stderr line (never parsed). */
  stderr(line: string): void
  /** The process exited; `error` when it could not be spawned at all. */
  exit(info: { readonly code: number | null; readonly signal: string | null; readonly error?: Error }): void
}

// Decoded UTF-16 code units per physical line, before trimming; not UTF-8 bytes.
const MAX_LINE = 32 * 1024 * 1024

function lines(onLine: (line: string) => void): (chunk: string) => void {
  let partial = ''
  let dropping = false
  return chunk => {
    let start = 0
    let at = chunk.indexOf('\n')
    while (at >= 0) {
      const line = !dropping && partial.length + at - start <= MAX_LINE ? (partial + chunk.slice(start, at)).trim() : ''
      partial = ''
      dropping = false
      if (line !== '') onLine(line)
      start = at + 1
      at = chunk.indexOf('\n', start)
    }
    if (!dropping) {
      if (partial.length + chunk.length - start > MAX_LINE) {
        partial = ''
        dropping = true
      } else partial += chunk.slice(start)
    }
  }
}

export class AcpConnection {
  private readonly child: ChildProcess | undefined
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  private readonly activeIncoming = new Set<string>()
  private nextId = 1
  private closed = false
  private processClosed = false
  private closing: Promise<void> | undefined

  constructor(launch: AcpLaunch, private readonly handlers: AcpConnectionHandlers) {
    const { file, args, verbatim } = spawnCommand(launch.command, launch.args)
    try {
      this.child = spawn(file, args, {
        cwd: launch.cwd,
        env: launch.resolvedEnv ?? mergeEnv(process.env, launch.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
      })
    } catch (error) {
      queueMicrotask(() => this.finish({ code: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) }))
      return
    }
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', lines(line => this.receive(line)))
    this.child.stderr?.setEncoding('utf8')
    const stderr = lines(line => handlers.stderr(line))
    this.child.stderr?.on('data', stderr)
    // A last line without a newline (a message just before exiting) still counts.
    this.child.stderr?.on('end', () => stderr('\n'))
    // An agent that closes its input while still running can never be asked anything again.
    this.child.stdin?.on('error', error => {
      this.close().catch((closeError: Error) => this.finish({ code: null, signal: null, error: closeError }))
      handlers.stderr(error.message)
    })
    this.child.on('error', error => this.finish({ code: null, signal: null, error }))
    this.child.on('exit', (code, signal) => this.finish({ code, signal }))
    this.child.once('close', () => { this.processClosed = true })
  }

  get alive(): boolean { return !this.closed && this.closing === undefined }

  /** `receive`/`receiveError` apply the agent's reply synchronously, in wire
   * order with notifications. A closed process is not a reply: it reaches
   * `handlers.exit` first and only rejects the promise. Aborting only drops
   * this local waiter; it neither cancels a session nor closes the process. */
  request<T>(method: string, params: unknown, receive?: (result: T) => void, receiveError?: (error: AcpRpcError) => void, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new AcpClosedError(`${method}: agent process is not running`))
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const abort = (): void => {
        this.pending.delete(id)
        reject(signal?.reason)
      }
      this.pending.set(id, {
        resolve: value => {
          signal?.removeEventListener('abort', abort)
          try {
            receive?.(value as T)
            resolve(value as T)
          } catch (error) {
            reject(error)
          }
        },
        reject: error => {
          signal?.removeEventListener('abort', abort)
          try {
            if (error instanceof AcpRpcError) receiveError?.(error)
            reject(error)
          } catch (consumerError) {
            reject(consumerError)
          }
        },
      })
      signal?.addEventListener('abort', abort, { once: true })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params })
  }

  /** Stop the agent process and await closed stdio; a sent signal is not
   * confirmation of exit. Concurrent callers share the same bounded wait.
   * A process that never spawned (no pid) has nothing to wait for. */
  close(): Promise<void> {
    if (this.processClosed || this.child?.pid === undefined) return Promise.resolve()
    if (this.closing !== undefined) return this.closing
    const child = this.child
    this.closing = new Promise<void>((resolve, reject) => {
      let terminate: ReturnType<typeof setTimeout> | undefined
      const onClose = (): void => {
        clearTimeout(terminate)
        clearTimeout(deadline)
        resolve()
      }
      const deadline = setTimeout(() => {
        clearTimeout(terminate)
        child.off('close', onClose)
        reject(new AcpClosedError('agent process did not close after termination was requested'))
      }, 4000)
      child.once('close', onClose)
      if (process.platform === 'win32') {
        const releasePipes = (): void => {
          child.stdin?.end()
          child.stdin?.destroy()
          child.stdout?.destroy()
          child.stderr?.destroy()
        }
        // Even stdin EOF or killing cmd.exe lets a .cmd wrapper exit before
        // taskkill can enumerate its descendants.
        if (child.exitCode !== null || child.signalCode !== null) {
          // The process already exited so taskkill cannot walk its tree; allow
          // brief final stderr draining, then release pipes held by orphans.
          child.stdin?.end()
          terminate = setTimeout(releasePipes, 500)
          return
        }
        const systemRoot = process.env.SystemRoot || 'C:\\Windows'
        const taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe')
        const env = process.env.SystemRoot ? process.env : { ...process.env, SystemRoot: systemRoot }
        execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { env, windowsHide: true, timeout: 3000 }, error => {
          if (this.processClosed) return
          if (error && child.exitCode === null && child.signalCode === null) {
            this.handlers.stderr(error.message)
            child.kill('SIGKILL')
          }
          releasePipes()
        })
      } else {
        terminate = setTimeout(() => { child.kill('SIGKILL') }, 2000)
        child.stdin?.end()
        child.kill()
      }
    })
    return this.closing
  }

  private write(message: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private receive(line: string): void {
    // A descendant may keep stdout open after the agent has exited.
    if (this.closed) return
    let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      this.handlers.stderr(line)
      return
    }
    // Valid JSON is not yet a message: never read fields off null, a number or a batch.
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      this.handlers.stderr(line)
      return
    }
    if (message.method === undefined) {
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
      if (waiter === undefined) return
      this.pending.delete(message.id as number)
      if (message.error != null) waiter.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data))
      else waiter.resolve(message.result)
      return
    }
    if (message.id === undefined) {
      this.handlers.notification(message.method, message.params)
      return
    }
    const id = message.id
    const idKey = acpWireIdKey(id)
    this.activeIncoming.add(idKey)
    let answer: Promise<unknown>
    try {
      answer = this.handlers.request(message.method, message.params, id)
    } catch (error) {
      // A handler that throws before returning its promise (malformed params) still gets a reply.
      answer = Promise.reject(error)
    }
    answer.then(
      result => {
        if (!this.activeIncoming.delete(idKey) || this.closed) return
        this.write({ jsonrpc: '2.0', id, result: result ?? null })
      },
      (error: unknown) => {
        if (!this.activeIncoming.delete(idKey) || this.closed) return
        this.write({ jsonrpc: '2.0', id, error: { code: error instanceof AcpRpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } })
      },
    )
  }

  /** Force-settle pending requests and notify exit when close() fails to reap the child. */
  finish(info: { readonly code: number | null; readonly signal: string | null; readonly error?: Error }): void {
    if (this.closed) return
    this.closed = true
    this.activeIncoming.clear()
    const reason = new AcpClosedError(info.error?.message ?? `agent process exited (${info.signal ?? info.code ?? 'unknown'})`)
    for (const waiter of this.pending.values()) waiter.reject(reason)
    this.pending.clear()
    this.handlers.exit(info)
  }
}
