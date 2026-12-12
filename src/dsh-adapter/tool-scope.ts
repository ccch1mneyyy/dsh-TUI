/** Per-agent preset/team tool visibility on the registry seam: the 0.2.2
 * scoped definitions and the 0.2.3+ root tool registries (`getAll`).
 * Older hosts retain the final assembly filters in plugin.ts instead.
 */
import type { Context } from '@deepseek-ai/cordis'
import * as scope from '@deepseek-ai/dsh-scope'
import { presetToolDeny, runningPresetOf } from './presets.js'
import { teamReplacedToolDeny } from './team-mode.js'

interface ToolDefinitionLike {
  readonly name: string
}

interface ToolsServiceLike {
  restrict?(filter: { readonly deny?: readonly string[] }): () => void
  /** 0.2.2: the tools a scope declares. */
  definitions?(scope?: object): readonly ToolDefinitionLike[]
  /** 0.2.3+: the entries of the root a scope selects (a PTC root lists only `run_code`). */
  getAll?(scope?: object): readonly ToolDefinitionLike[]
  get?(name: string, scope?: object): unknown
}

interface ToolSourceLike {
  get(name: string, scope?: object): unknown
  getAll(scope?: object): readonly ToolDefinitionLike[]
}

/**
 * The registrations a scope sees on a 0.2.3+ `ctx.tools`: the source
 * `setRoot()` hands every root, which a native root lists and a PTC root binds
 * in programs (its `bindings(scope)`). Neither the PTC registry nor its
 * bindings are reachable from `ctx.tools` (roots sit in a private map; a PTC
 * root lists only `run_code`), so this reads dsh-tools' TS-private
 * `registrations` source by shape. Undefined on 0.2.2 or without that source.
 */
function registrationsOf(service: ToolsServiceLike | undefined): ToolSourceLike | undefined {
  if (typeof service?.definitions === 'function') return undefined
  const source = (service as { registrations?: Partial<ToolSourceLike> } | undefined)?.registrations
  return typeof source?.get === 'function' && typeof source.getAll === 'function' ? source as ToolSourceLike : undefined
}

/**
 * Every tool registered for `scope`, whichever root offers it; undefined when
 * the service has no registration read (0.2.2 or older keep their own reads).
 */
export function registeredTools(service: unknown, scope?: object): readonly ToolDefinitionLike[] | undefined {
  return registrationsOf(service as ToolsServiceLike | undefined)?.getAll(scope)
}

/**
 * The names a scope's tool view offers, on either registry generation; undefined
 * when the service has neither read. 0.2.3+ `restrict({ deny })` accepts names
 * nothing offers, so its callers no longer narrow the mask to inherited names.
 */
function viewNames(service: ToolsServiceLike, scope: object | undefined): ReadonlySet<string> | undefined {
  const read = typeof service.definitions === 'function'
    ? service.definitions(scope)
    : typeof service.getAll === 'function' ? service.getAll(scope) : undefined
  return read === undefined ? undefined : new Set(read.map(tool => tool.name))
}

/** The entry a 0.2.3+ PTC root lists; dsh-tools reserves the name, so no registration takes it. */
const PROGRAM_ENTRY = 'run_code'

/**
 * Whether an agent is offered the tool `name`: its root lists it, or, under a
 * 0.2.3+ program root (one that lists `run_code`), its programs bind it, i.e.
 * the scope's registrations resolve it. Without that registration read a
 * program root offers only what it lists, so callers keep their local
 * fallbacks. 0.2.2 registries list every registration under either executor.
 * A failing read, such as a scope with no selected root, offers nothing.
 */
export function toolOffered(service: unknown, name: string, scope: object | undefined): boolean {
  const tools = service as ToolsServiceLike | undefined
  if (typeof tools?.get !== 'function') return false
  try {
    if (tools.get(name, scope) !== undefined) return true
    if (tools.get(PROGRAM_ENTRY, scope) === undefined) return false
    return registrationsOf(tools)?.get(name, scope) !== undefined
  } catch {
    return false
  }
}

/** Whether the service can carry an agent mask: `restrict` plus a scoped read. */
function restrictable(service: ToolsServiceLike | undefined): service is ToolsServiceLike & { restrict(filter: { readonly deny?: readonly string[] }): () => void } {
  return typeof service?.restrict === 'function' && (typeof service.definitions === 'function' || typeof service.getAll === 'function')
}

/** The agent shape the restriction needs; no driver implementation is owned here. */
export interface ScopedAgentLike {
  readonly ctx: Context
  readonly session: unknown
}

export interface ToolScope {
  /** Track an existing agent and refresh the composition's live scopes. */
  apply(agent: ScopedAgentLike): void
}

// Scope ancestry and definitions arrived after the oldest supported hosts.
// Probe the public export by shape; the legacy assembly path needs neither.
const scopeParentOf = (scope as { readonly scopeParentOf?: (key: object) => object | undefined }).scopeParentOf

/**
 * Keep one exact restriction per live agent, including background/child agents
 * that never bind to the screen. Agent publication awaits agent/created, so its
 * restriction is installed before the factory releases any queued work.
 *
 * @param ctx - Composition context supplying the registry and lifecycle events.
 * @param own - Channel lifetime funnel; releases listeners and every owned mask.
 * @param currentAgent - Initial/borrowed foreground not necessarily in the registry.
 */
export function createToolScope(
  ctx: Context,
  own: (dispose: () => void) => void,
  currentAgent: () => ScopedAgentLike | undefined,
): ToolScope {
  const tools = (ctx as unknown as { get?(key: string): ToolsServiceLike | undefined }).get?.('tools')
  // No registry-side work is needed on legacy hosts (or a rosterless fixture).
  // Their assembly filter is still authoritative, with its original lifecycle.
  if (!restrictable(tools) || scopeParentOf === undefined) return { apply: () => undefined }
  const tracked = new Set<ScopedAgentLike>()
  const retired = new WeakSet<object>()
  const applied = new Map<ScopedAgentLike, { readonly signature: string; readonly dispose: () => void }>()
  const listeners: Array<() => void> = []
  let closed = false
  let refreshing = false
  let refreshQueued = false

  const release = (agent: ScopedAgentLike): void => {
    const previous = applied.get(agent)
    applied.delete(agent)
    previous?.dispose()
  }
  own(() => {
    closed = true
    const failures: unknown[] = []
    for (const dispose of [...listeners.splice(0), ...[...applied.values()].map(entry => entry.dispose)]) {
      try { dispose() } catch (error) { failures.push(error) }
    }
    applied.clear()
    tracked.clear()
    if (failures.length > 0) throw new AggregateError(failures, 'dsh-tui: tool scope cleanup failed')
  })

  const applyOne = (agent: ScopedAgentLike): void => {
    const scoped = agent.ctx as unknown as { get?(key: string): ToolsServiceLike | undefined } | undefined
    const service = scoped?.get?.('tools')
    if (!restrictable(service) || scopeParentOf === undefined) return
    try {
      // The parent view contains inherited/restrictable names before OUR mask.
      // The exact-agent view also contains own-scope Team tools. Using the
      // latter alone would forget already-hidden spawners on the next refresh;
      // using the global view would never see preset or Team registrations.
      const inherited = viewNames(service, scopeParentOf(agent)) ?? new Set<string>()
      const visible = viewNames(service, agent) ?? new Set<string>()
      // 0.2.2 rejects a deny name the scope does not inherit; the root
      // registries accept any name, which also reaches the bindings a PTC
      // root's programs call (its `getAll` lists only `run_code`).
      const narrowToInherited = typeof service.definitions === 'function'
      const deny = [...new Set([
        ...presetToolDeny(runningPresetOf(agent.session)),
        ...teamReplacedToolDeny(new Set([...inherited, ...visible])),
      ])].filter(name => !narrowToInherited || inherited.has(name)).sort()
      const signature = deny.join('\n')
      if (applied.get(agent)?.signature === signature) return
      release(agent)
      // Empty filters are rejected upstream and carry no opinion here.
      if (deny.length > 0) applied.set(agent, { signature, dispose: service.restrict({ deny }) })
    } catch (error) {
      ctx.logger?.warn?.('dsh-tui: could not restrict tools for the agent', error)
    }
  }
  const refresh = (): void => {
    if (closed) return
    // Both install AND disposal synchronously emit tools/change. Finish the
    // atomic refresh first, then coalesce those events into one stable pass.
    refreshQueued = true
    if (refreshing) return
    refreshing = true
    try {
      do {
        refreshQueued = false
        const registry = (ctx as unknown as { get?(key: string): { list?(): readonly ScopedAgentLike[] } | undefined }).get?.('agents')
        const foreground = currentAgent()
        for (const agent of registry?.list?.() ?? []) if (!retired.has(agent)) tracked.add(agent)
        if (foreground !== undefined && !retired.has(foreground)) tracked.add(foreground)
        for (const agent of tracked) applyOne(agent)
      } while (refreshQueued && !closed)
    } finally {
      refreshing = false
    }
  }
  const apply = (agent: ScopedAgentLike): void => {
    if (closed || retired.has(agent)) return
    tracked.add(agent)
    refresh()
  }
  listeners.push(ctx.on('tools/change' as never, refresh as never))
  listeners.push(ctx.on('agent/created', ({ agent }) => {
    apply(agent)
    return undefined
  }))
  listeners.push(ctx.on('agent/disposed', ({ agent }) => {
    retired.add(agent)
    tracked.delete(agent)
    release(agent)
  }))
  listeners.push(ctx.on('session/event', (_session, event) => {
    if ((event as { type: string }).type === 'agent-preset/selected') refresh()
  }))
  refresh()
  return { apply }
}
