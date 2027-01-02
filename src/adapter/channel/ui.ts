/** In-process renderer capability, deliberately separate from JSON snapshots.
 * Every returned executable handle captures the same channel lifetime. No
 * handle can resolve a later registration or bypass policy through a factory.
 */

import type { HostEffectClass } from '../ports/owner.js'
import { assertShadowPolicy, type AdapterMode } from '../kernel/runtime.js'
import { completeSlashInput } from '../../commands.js'
import { createChannelReadView } from './read-view.js'
import { CHANNEL_UI_EFFECTS, CHANNEL_UI_PROPERTIES, type ChannelUi } from './ui-policy.js'

export interface ChannelUiLease {
  assertActive(): void
  own(dispose: () => void): () => void
}

function throwCleanupFailures(failures: unknown[], message: string): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, message)
}

/** What every read of an ended Channel UI lifetime throws. */
export const CHANNEL_UI_LIFETIME_ENDED = 'dsh-tui: Channel UI lifetime has ended'

export function createChannelUiLease(isCurrent: () => boolean): ChannelUiLease & { dispose(): void } {
  let active = true
  const disposers = new Set<() => void>()
  return {
    assertActive() {
      if (!active || !isCurrent()) throw new Error(CHANNEL_UI_LIFETIME_ENDED)
    },
    own(dispose) {
      let released = false
      const release = () => {
        if (released) return
        released = true
        disposers.delete(release)
        dispose()
      }
      if (!active || !isCurrent()) release()
      else disposers.add(release)
      return release
    },
    dispose() {
      if (!active) return
      active = false
      const failures: unknown[] = []
      for (const dispose of [...disposers]) {
        try { dispose() } catch (error) { failures.push(error) }
      }
      throwCleanupFailures(failures, 'dsh-tui: Channel UI cleanup failed')
    },
  }
}

/** The same factory is used by the kernel and bare production composition. */
export function createChannelUi(channel: ChannelUi, mode: AdapterMode, lease: ChannelUiLease): ChannelUi {
  const check = (effect: HostEffectClass) => {
    lease.assertActive()
    assertShadowPolicy(effect, mode)
  }
  const read = createChannelReadView(mutation => check(mutation ? 'mutate' : 'read-only'))
  const project = <T>(value: T): T => read(value, channel.version)
  // `agentViewRows()` backs React's useSyncExternalStore and returns a stable
  // array reference whenever the agent roster is unchanged. Caching the
  // projected snapshot by result identity avoids re-copying & re-freezing the
  // roster on every 16ms streaming frame when only `channel.version` ticked.
  const AGENT_VIEW_UNSET = Symbol('agentViewUnset')
  let agentViewRaw: unknown = AGENT_VIEW_UNSET
  let agentViewProjected: unknown
  // Chat reads this handle several times per frame. Reuse it only within
  // this lease, and only while the receiver and both methods are unchanged.
  type JobControl = ChannelUi['jobControl']
  let cachedJob: {
    control: JobControl
    kill: JobControl['kill']
    watch: JobControl['watchOutput']
    value: JobControl
  } | undefined
  const query = <T>(value: T): T => createChannelReadView(mutation => check(mutation ? 'mutate' : 'read-only'))(value, 0)
  const settle = <T>(value: T): T => {
    if (value instanceof Promise) return value.then(result => { check('read-only'); return query(result) }) as T
    return query(value)
  }
  function methods<T extends object>(target: T, effects: Readonly<Record<keyof T, HostEffectClass>>, receiver: object = target): T {
    const result: Record<string, unknown> = {}
    for (const key of Object.keys(effects) as (keyof T & string)[]) {
      const fn = target[key]
      if (typeof fn !== 'function') throw new Error(`dsh-tui: missing Channel handle method ${key}`)
      result[key] = (...args: unknown[]) => {
        check(effects[key])
        return settle(Reflect.apply(fn, receiver, args))
      }
    }
    return Object.freeze(result) as T
  }
  const view: Record<string, unknown> = {}
  for (const key of CHANNEL_UI_PROPERTIES) {
    Object.defineProperty(view, key, {
      enumerable: true,
      get() {
        check('read-only')
        if (key === 'subagentControl') {
          const control = channel.subagentControl
          const projected = methods(control, { interrupt: 'mutate' } as Readonly<Record<keyof typeof control, HostEffectClass>>)
          // Optional read capabilities (transcript history, historical token
          // backfill) are forwarded only when the bound backend serves them:
          // their absence is the signal the views read.
          const history = control.history
          const requestTokens = control.requestTokens
          if (history === undefined && requestTokens === undefined) return projected
          return Object.freeze({
            ...projected,
            ...(history === undefined ? {} : { history: (id: string, window?: import('../../agent/capabilities.js').SubagentTranscriptWindow) => { check('read-only'); return history.call(control, id, window) } }),
            ...(requestTokens === undefined ? {} : { requestTokens: (id: string, scope?: Parameters<NonNullable<typeof requestTokens>>[1]) => { check('read-only'); return requestTokens.call(control, id, scope) } }),
          })
        }
        if (key === 'jobControl') {
          const control = channel.jobControl as JobControl | undefined
          if (control === undefined) {
            cachedJob = undefined
            return undefined
          }
          const { kill, watchOutput: watch } = control
          if (cachedJob?.control === control && cachedJob.kill === kill && cachedJob.watch === watch) return cachedJob.value
          const projected = methods({ kill }, { kill: 'mutate' }, control)
          // A renderer observation of an on-screen card (like `subscribe`):
          // the lease owns the unwatch, so a card unmounting after the
          // channel's release is a no-op.
          const value = watch === undefined ? projected : Object.freeze({
            ...projected,
            watchOutput: (id: string) => { check('read-only'); return lease.own(watch.call(control, id)) },
          })
          cachedJob = { control, kill, watch, value }
          return value
        }
        if (key === 'autoRecapOnOpen' && (mode === 'passive-shadow' || mode === 'replay-shadow')) return false
        if (key === 'pluginScene') {
          const scene = channel.pluginScene
          return scene === undefined ? undefined : project({ id: scene.id, title: scene.title })
        }
        return project(channel[key])
      },
    })
  }
  const wrapMethod = (key: keyof typeof CHANNEL_UI_EFFECTS) => (...args: unknown[]): unknown => {
    // Shadow probes may read the already-observed catalog/tier table, but
    // must not warm service caches or emit query-error notifications.
    if (mode === 'passive-shadow' || mode === 'replay-shadow') {
      if (key === 'commandCompletions') {
        check('read-only')
        const input = String(args[0] ?? '')
        const cursor = typeof args[1] === 'number' ? args[1] : input.length
        return completeSlashInput(input, channel.commandList, undefined, cursor)
      }
      if (key === 'listEfforts') {
        check('read-only')
        const route = args[0] as { provider: string; model: string } | undefined
        const live = route === undefined || (route.provider === channel.provider && route.model === channel.model)
        return Promise.resolve({ efforts: (live ? channel.effortLevels ?? [] : []).map(id => ({ id, name: id })), defaultEffort: undefined })
      }
    }
    // A renderer observes the already-owned Channel emitter, never mounts
    // upstream service listeners. Keep this local observation distinct from
    // Host Port subscribe capabilities, whose shadow policy is unchanged.
    const observation = key === 'subscribe' || key === 'subscribeAgentView' || key === 'subscribeSettingsSections' || key === 'subscribePluginBundles'
    check(observation ? 'read-only' : CHANNEL_UI_EFFECTS[key])
    const method = channel[key]
    if (typeof method !== 'function') throw new Error(`dsh-tui: missing Channel handle method ${key}`)
    const result = Reflect.apply(method, channel, args)
    if (key === 'notify') {
      const timeout = (args[1] as { timeoutMs?: number } | undefined)?.timeoutMs ?? 4000
      let timer: ReturnType<typeof setTimeout> | undefined
      const release = lease.own(() => { if (timer !== undefined) clearTimeout(timer); result() })
      if (timeout > 0) timer = setTimeout(release, timeout)
      return release
    }
    if (observation) return lease.own(result)
    if (key === 'backendChannels' && result !== undefined) {
      return methods(result as NonNullable<ReturnType<ChannelUi['backendChannels']>>, {
        snapshot: 'read-only', peekImport: 'read-only', activate: 'mutate', importFromSettings: 'mutate', save: 'mutate', remove: 'mutate',
      })
    }
    if (key === 'backendAuth' && result !== undefined) {
      const host = result as NonNullable<ReturnType<ChannelUi['backendAuth']>>
      const login = methods<Pick<typeof host, 'login'>>({ login: present => host.login((oauth, provider) => settle(present(query(oauth), provider))) }, { login: 'mutate' })
      if (host.logout === undefined) return login
      return Object.freeze({ ...login, ...methods({ logout: () => host.logout!() }, { logout: 'mutate' }) })
    }
    if (key === 'backendModes' && result !== undefined) {
      return methods(result as NonNullable<ReturnType<ChannelUi['backendModes']>>, { snapshot: 'read-only', set: 'mutate' })
    }
    if (key === 'backendMcp' && result !== undefined) {
      return methods(result as NonNullable<ReturnType<ChannelUi['backendMcp']>>, { reconnect: 'mutate', toggle: 'mutate' })
    }
    if (key === 'backendGoals' && result !== undefined) {
      return methods(result as NonNullable<ReturnType<ChannelUi['backendGoals']>>, { set: 'mutate', pause: 'mutate', resume: 'mutate', clear: 'mutate' })
    }
    if (key === 'settingsHost' && result !== undefined) {
      return methods(result as NonNullable<ReturnType<ChannelUi['settingsHost']>>, {
        listNamespaces: 'read-only', credentialConfigured: 'read-only', write: 'mutate', writeCredential: 'mutate',
      })
    }
    if (key === 'providerSetup' && result !== undefined) {
      const host = result as NonNullable<ReturnType<ChannelUi['providerSetup']>>
      const { oauth, ...base } = host
      return Object.freeze({
        ...methods(base, {
          listCatalogProviders: 'read-only', listConfiguredProviders: 'read-only', listRefUsers: 'read-only',
          routeExists: 'read-only', envShadows: 'read-only', envValue: 'mutate', readCredential: 'mutate',
          discoverModels: 'mutate', writeCredential: 'mutate', removeCredential: 'mutate',
          writeProfile: 'mutate', mutateProfile: 'mutate', removeProfile: 'mutate',
        }),
        ...(oauth === undefined ? {} : { oauth: methods(oauth, { providers: 'read-only', login: 'mutate', logout: 'mutate' }) }),
      })
    }
    // The session event log is an append-only, JSON-safe read whose snapshot
    // array is replaced by the session on every append. Running it through
    // the detached read projection cost O(events) per call, and Chat folds
    // the trajectory from it on EVERY render: a long session (hundreds of
    // thousands of chunks) paid hundreds of milliseconds per frame while
    // streaming or scrolling — measured 322us @2k events, 2.7ms @20k,
    // 65ms @200k. The snapshot array is already frozen by the session, so
    // hand it back as-is; the lease/shadow `check()` above still gates the
    // call itself (same contract as before the Channel UI split).
    if (key === 'traceEvents' || key === 'trajectoryLaneEvents') return result
    if (key === 'agentViewRows') {
      if (result === agentViewRaw) return agentViewProjected
      agentViewRaw = result
      agentViewProjected = project(result)
      return agentViewProjected
    }
    if (key === 'settingsSections') return project(result)
    return settle(result)
  }
  for (const key of Object.keys(CHANNEL_UI_EFFECTS) as (keyof typeof CHANNEL_UI_EFFECTS)[]) {
    // Optional host capabilities are read lazily so a placeholder channel
    // mounted before its real session opens still exposes them through the
    // same UI/facade view once adoption installs them; an unsupported host
    // keeps `undefined` instead of a throwing stub.
    if (key === 'searchSessions' || key === 'setWorkspaceDirectories') {
      let wrapped: ((...args: unknown[]) => unknown) | undefined
      Object.defineProperty(view, key, {
        enumerable: true,
        configurable: true,
        get() {
          if (typeof channel[key] !== 'function') return undefined
          return wrapped ??= wrapMethod(key)
        },
      })
      continue
    }
    view[key] = wrapMethod(key)
  }
  return Object.freeze(view) as unknown as ChannelUi
}
