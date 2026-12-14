/**
 * JSON-RPC 2.0 over newline-delimited JSON on a child's stdio: the ACP
 * transport. One connection per agent process; requests in both directions
 * (the agent asks for permissions), notifications for `session/update`.
 */
import { spawn, type ChildProcess } from 'node:child_process'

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
  readonly env?: Readonly<Record<string, string>>
}

export interface AcpConnectionHandlers {
  /** A notification from the agent. */
  notification(method: string, params: unknown): void
  /** A request from the agent; the resolved value is the result, a throw an error reply. */
  request(method: string, params: unknown): Promise<unknown>
  /** One stderr line (never parsed). */
  stderr(line: string): void
  /** The process exited; `error` when it could not be spawned at all. */
  exit(info: { readonly code: number | null; readonly signal: string | null; readonly error?: Error }): void
}

const MAX_LINE = 32 * 1024 * 1024
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const requestId = (value: unknown): value is string | number | null => value === null || typeof value === 'string' || typeof value === 'number' && Number.isInteger(value)

/** Windows runs a `.cmd`/`.bat` shim through `cmd.exe` (Node refuses to spawn one directly). */
function command(file: string, args: readonly string[]): { file: string; args: string[] } {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(file)) {
    const quote = (value: string): string => /[\s"&|<>^]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value
    return { file: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', [file, ...args].map(quote).join(' ')] }
  }
  return { file, args: [...args] }
}

function lines(onLine: (line: string) => void): (chunk: string) => void {
  let partial = ''
  return chunk => {
    partial += chunk
    let at = partial.indexOf('\n')
    while (at >= 0) {
      const line = partial.slice(0, at).trim()
      partial = partial.slice(at + 1)
      if (line !== '') onLine(line)
      at = partial.indexOf('\n')
    }
    if (partial.length > MAX_LINE) partial = ''
  }
}

export class AcpConnection {
  private readonly child: ChildProcess | undefined
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()
  private nextId = 1
  private closed = false

  constructor(launch: AcpLaunch, private readonly handlers: AcpConnectionHandlers) {
    const { file, args } = command(launch.command, launch.args)
    try {
      this.child = spawn(file, args, {
        cwd: launch.cwd,
        env: { ...process.env, ...launch.env },
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      queueMicrotask(() => this.finish({ code: null, signal: null, error: error instanceof Error ? error : new Error(String(error)) }))
      return
    }
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', lines(line => this.receive(line)))
    this.child.stderr?.setEncoding('utf8')
    this.child.stderr?.on('data', lines(line => handlers.stderr(line)))
    this.child.stdin?.on('error', () => undefined)
    this.child.on('error', error => this.finish({ code: null, signal: null, error }))
    this.child.on('exit', (code, signal) => this.finish({ code, signal }))
  }

  get alive(): boolean { return !this.closed }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.closed) return Promise.reject(new AcpClosedError(`${method}: agent process is not running`))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: value => resolve(value as T), reject })
      this.write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: '2.0', method, params })
  }

  /** Stop the agent process; outstanding requests reject. */
  close(): Promise<void> {
    if (this.closed || this.child === undefined) return Promise.resolve()
    const child = this.child
    return new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 2000)
      child.once('exit', () => { clearTimeout(timer); resolve() })
      child.stdin?.end()
      child.kill()
    })
  }

  private write(message: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private receive(line: string): void {
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      this.handlers.stderr(line)
      return
    }
    if (!record(message)) {
      this.handlers.stderr('Invalid ACP JSON-RPC message envelope')
      return
    }
    const hasMethod = Object.hasOwn(message, 'method')
    const hasResult = Object.hasOwn(message, 'result')
    const hasError = Object.hasOwn(message, 'error')
    if (!hasMethod || hasResult || hasError) {
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
      if (waiter === undefined) return
      this.pending.delete(message.id as number)
      const invalid = (): void => waiter.reject(new Error('Invalid ACP JSON-RPC response'))
      if (message.jsonrpc !== '2.0' || hasMethod || hasResult === hasError) invalid()
      else if (hasError) {
        const error = message.error
        if (!record(error) || typeof error.code !== 'number' || !Number.isInteger(error.code) || typeof error.message !== 'string') invalid()
        else waiter.reject(new AcpRpcError(error.code, error.message, error.data))
      } else waiter.resolve(message.result)
      return
    }
    const hasId = Object.hasOwn(message, 'id')
    // ACP's outer envelope also permits omitted or null params.
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || hasId && !requestId(message.id) || message.params !== undefined && typeof message.params !== 'object') {
      if (hasId) this.write({ jsonrpc: '2.0', id: requestId(message.id) ? message.id : null, error: { code: -32600, message: 'Invalid Request' } })
      else this.handlers.stderr('Invalid ACP JSON-RPC notification envelope')
      return
    }
    if (!hasId) {
      this.handlers.notification(message.method, message.params)
      return
    }
    const id = message.id
    const failed = (error: unknown): void => this.write({ jsonrpc: '2.0', id, error: {
      code: error instanceof AcpRpcError ? error.code : -32603,
      message: error instanceof Error ? error.message : String(error),
      ...(error instanceof AcpRpcError && error.data !== undefined ? { data: error.data } : {}),
    } })
    let result: Promise<unknown>
    try {
      result = this.handlers.request(message.method, message.params)
    } catch (error) {
      failed(error)
      return
    }
    result.then(
      result => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
      failed,
    )
  }

  private finish(info: { readonly code: number | null; readonly signal: string | null; readonly error?: Error }): void {
    if (this.closed) return
    this.closed = true
    const reason = new AcpClosedError(info.error?.message ?? `agent process exited (${info.signal ?? info.code ?? 'unknown'})`)
    for (const waiter of this.pending.values()) waiter.reject(reason)
    this.pending.clear()
    this.handlers.exit(info)
  }
}
