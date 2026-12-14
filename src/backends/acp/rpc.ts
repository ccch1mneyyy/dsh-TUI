/**
 * JSON-RPC 2.0 over newline-delimited JSON on a child's stdio: the ACP
 * transport. One connection per agent process; requests in both directions
 * (the agent asks for permissions), notifications for `session/update`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { win32 } from 'node:path'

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

// Decoded UTF-16 code units per physical line, before trimming; not UTF-8 bytes.
const MAX_LINE = 32 * 1024 * 1024

/** Windows runs a `.cmd`/`.bat` shim through `cmd.exe` (Node refuses to spawn one directly). */
function command(file: string, args: readonly string[]): { file: string; args: string[]; verbatim: boolean } {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/iu.test(file)) {
    // cross-spawn@7's escaping (MIT, André Cruz and contributors): backslashes and quotes for the
    // agent's own argv parsing, then carets for cmd.exe, twice for an npm `.bin` shim that re-parses `%*`.
    const meta = /([()\][%!^"`<>&|;, *?])/g
    const shim = win32.normalize(file)
    const twice = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/iu.test(shim)
    const quote = (value: string): string => {
      const quoted = `"${value.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"').replace(/(?=(\\+?)?)\1$/, '$1$1')}"`.replace(meta, '^$1')
      return twice ? quoted.replace(meta, '^$1') : quoted
    }
    const line = [shim.replace(meta, '^$1'), ...args.map(quote)].join(' ')
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
  }
  return { file, args: [...args], verbatim: false }
}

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
  private nextId = 1
  private closed = false
  private processClosed = false
  private closing: Promise<void> | undefined

  constructor(launch: AcpLaunch, private readonly handlers: AcpConnectionHandlers) {
    const { file, args, verbatim } = command(launch.command, launch.args)
    try {
      this.child = spawn(file, args, {
        cwd: launch.cwd,
        env: { ...process.env, ...launch.env },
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

  get alive(): boolean { return !this.closed }

  /** `receive`/`receiveError` apply the agent's reply synchronously, in wire
   * order with notifications. A closed process is not a reply: it reaches
   * `handlers.exit` first and only rejects the promise. */
  request<T>(method: string, params: unknown, receive?: (result: T) => void, receiveError?: (error: AcpRpcError) => void): Promise<T> {
    if (this.closed) return Promise.reject(new AcpClosedError(`${method}: agent process is not running`))
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: value => {
          try {
            receive?.(value as T)
            resolve(value as T)
          } catch (error) {
            reject(error)
          }
        },
        reject: error => {
          try {
            if (error instanceof AcpRpcError) receiveError?.(error)
            reject(error)
          } catch (consumerError) {
            reject(consumerError)
          }
        },
      })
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
      const onClose = (): void => {
        clearTimeout(terminate)
        clearTimeout(deadline)
        resolve()
      }
      const terminate = setTimeout(() => { child.kill('SIGKILL') }, 2000)
      const deadline = setTimeout(() => {
        child.off('close', onClose)
        reject(new AcpClosedError('agent process did not close after termination was requested'))
      }, 4000)
      child.once('close', onClose)
      child.stdin?.end()
      child.kill()
    })
    return this.closing
  }

  private write(message: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify(message)}\n`)
  }

  private receive(line: string): void {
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
    let answer: Promise<unknown>
    try {
      answer = this.handlers.request(message.method, message.params)
    } catch (error) {
      // A handler that throws before returning its promise (malformed params) still gets a reply.
      answer = Promise.reject(error)
    }
    answer.then(
      result => this.write({ jsonrpc: '2.0', id, result: result ?? null }),
      (error: unknown) => this.write({ jsonrpc: '2.0', id, error: { code: error instanceof AcpRpcError ? error.code : -32603, message: error instanceof Error ? error.message : String(error) } }),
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
