/** Session discovery borrows a live connection or initializes a temporary agent. */
import { basename } from 'node:path'
import type { BackendHost, SessionCatalog, SessionListScope } from '../../agent/backend.js'
import type { SessionSummary } from '../../agent/index.js'
import { ACP_PROTOCOL_VERSION, type AcpInitializeResult } from './protocol.js'
import { AcpConnection, AcpRpcError, resolveAcpEnv, type AcpLaunch } from './rpc.js'

const QUERY_TIMEOUT_MS = 10_000

/** Negotiation and current session connections for one executable version. */
export interface AcpDiscovery {
  init?: AcpInitializeResult
  /** Cached working ACP CLI flag for presets that transitioned `--experimental-acp` -> `--acp`. */
  acpFlag?: '--acp' | '--experimental-acp'
  connections?: Map<AcpConnection, { readonly init: AcpInitializeResult; readonly host: BackendHost; readonly env: Readonly<Record<string, string | undefined>> }>
}

/** One explicit detect/open selection, captured once by each listing. */
export interface AcpCatalogContext {
  readonly launch: AcpLaunch
  /** Dynamic launch resolver so `spec.env` / `spec.args` getters stay live on every query. */
  readonly resolveLaunch?: () => AcpLaunch
  readonly agentKey?: string
  readonly host: BackendHost
  readonly discovery: AcpDiscovery
}

/** Capability objects advertise support; omitted, null, and malformed values do not. */
const advertised = (value: unknown): boolean => typeof value === 'object' && value !== null && !Array.isArray(value)
export const supportsAcpList = (init: AcpInitializeResult): boolean => advertised(init.agentCapabilities?.sessionCapabilities?.list)
export const supportsAcpResume = (init: AcpInitializeResult): boolean => advertised(init.agentCapabilities?.sessionCapabilities?.resume)
export const supportsAcpFork = (init: AcpInitializeResult): boolean => advertised(init.agentCapabilities?.sessionCapabilities?.fork)

/** The deadline covers every page; only a process created here is closed here. */
export async function withAcpAgent<T>(
  launch: AcpLaunch,
  host: BackendHost,
  use: (connection: AcpConnection, init: AcpInitializeResult, signal: AbortSignal) => Promise<T>,
  borrowed?: { connection: AcpConnection; init: AcpInitializeResult },
): Promise<T> {
  const connection = borrowed?.connection ?? new AcpConnection(launch, {
    notification() {},
    request(method) { return Promise.reject(new AcpRpcError(-32601, `${method} is not supported by this client`)) },
    stderr(line) {
      if (host.stderr !== undefined) host.stderr(line)
      else host.debug(line)
    },
    exit() {},
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  let active = true
  const controller = new AbortController()
  try {
    return await Promise.race([
      (async () => {
        const init = borrowed?.init ?? await connection.request<AcpInitializeResult>('initialize', {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'dsh-agent-backends', version: host.appVersion ?? '0' },
        }, undefined, undefined, controller.signal)
        if (!active) throw new Error('ACP session discovery timed out')
        if (init.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error(`Unsupported ACP protocol version: ${init.protocolVersion}`)
        return use(connection, init, controller.signal)
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          active = false
          const error = new Error('ACP session discovery timed out')
          controller.abort(error)
          reject(error)
        }, QUERY_TIMEOUT_MS)
      }),
    ])
  } finally {
    active = false
    clearTimeout(timer)
    controller.abort()
    if (borrowed === undefined) await connection.close()
  }
}

function sessionSummary(value: unknown, backendId: string): SessionSummary | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row = value as Record<string, unknown>
  if (typeof row.sessionId !== 'string' || row.sessionId === '' || typeof row.cwd !== 'string') return undefined
  const title = typeof row.title === 'string' ? row.title.trim() : ''
  const updatedAt = typeof row.updatedAt === 'string' ? Date.parse(row.updatedAt) : NaN
  return {
    id: row.sessionId,
    backendId,
    // ACP lists conversations without lineage or creation-time metadata.
    kind: { kind: 'root' },
    title: title === '' ? { text: basename(row.cwd) || row.sessionId, source: 'fallback' } : { text: title, source: 'auto' },
    cwd: row.cwd,
    createdAt: 0,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0,
    bytes: undefined,
    // An uninspected transcript is not evidence of an empty conversation.
    hasPrompt: true,
    agentPreset: undefined,
    model: undefined,
    label: undefined,
    branch: undefined,
    childCount: 0,
  }
}

export function createAcpCatalog(backendId: string, getContext: () => AcpCatalogContext | undefined): SessionCatalog {
  return {
    async list(scope: SessionListScope = {}, onPartial?: (rows: readonly SessionSummary[]) => void) {
      const context = getContext()
      if (context === undefined) return Promise.reject(new Error(`${backendId}: session catalog is unavailable`))
      const { host, discovery } = context
      // Resolve host getters once for this query, including a temporary fallback.
      const launch = context.resolveLaunch ? context.resolveLaunch() : context.launch
      const env = resolveAcpEnv(context.agentKey ?? '', launch.env)
      let borrowed: { connection: AcpConnection; init: AcpInitializeResult } | undefined
      let live = false
      for (const [connection, { init, host: owner, env: started }] of discovery.connections ?? []) {
        if (owner !== host || !connection.alive || Object.keys(env).length !== Object.keys(started).length
          || Object.entries(env).some(([name, value]) => started[name] !== value)) continue
        live = true
        if (supportsAcpList(init)) borrowed = { connection, init }
      }
      if (borrowed === undefined && (live || (discovery.init !== undefined && !supportsAcpList(discovery.init)))) return Promise.resolve([])
      return withAcpAgent({ ...launch, resolvedEnv: env }, host, async (connection, init, signal) => {
        discovery.init = init
        if (!supportsAcpList(init)) return []
        const cwd = scope.allProjects === true ? undefined : scope.cwd ?? host.cwd
        const rows = new Map<string, SessionSummary>()
        const cursors = new Set<string>()
        let cursor: string | undefined
        const snapshot = (): SessionSummary[] => [...rows.values()].sort((a, b) => b.updatedAt - a.updatedAt)
        const current = (): void => {
          signal.throwIfAborted()
          if (borrowed !== undefined && (!connection.alive || discovery.connections?.get(connection)?.init !== init)) {
            throw new Error('ACP session discovery connection is no longer current')
          }
        }
        for (;;) {
          current()
          const result = await connection.request<unknown>('session/list', {
            ...(cwd === undefined ? {} : { cwd }),
            ...(cursor === undefined ? {} : { cursor }),
          }, undefined, undefined, signal)
          current()
          if (typeof result !== 'object' || result === null || !Array.isArray((result as Record<string, unknown>).sessions)) {
            throw new Error(`${backendId}: session/list returned no sessions array`)
          }
          const page = result as { sessions: unknown[]; nextCursor?: unknown }
          for (const value of page.sessions) {
            const row = sessionSummary(value, backendId)
            if (row !== undefined) rows.set(row.id, row)
          }
          onPartial?.(snapshot())
          if (page.nextCursor == null) return snapshot()
          if (typeof page.nextCursor !== 'string' || cursors.has(page.nextCursor)) {
            throw new Error(`${backendId}: session/list returned an invalid or repeated cursor`)
          }
          cursor = page.nextCursor
          cursors.add(cursor)
        }
      }, borrowed)
    },
  }
}
