import type { TuiSettingsSection, TuiSettingsGroup, TuiSettingsField, TuiSettingsFieldKind, TuiSettingsFieldOption, TuiSettingsFieldWrite } from '../adapter/ports/channel-settings.js'
export type { TuiSettingsSection, TuiSettingsPage, TuiSettingsGroup, TuiSettingsField, TuiSettingsFieldKind, TuiSettingsFieldOption, TuiSettingsFieldWrite } from '../adapter/ports/channel-settings.js'
/**
 * Plugin settings-section extension seam for terminal front doors.
 *
 * The TUI owns the settings screen: rendering, staged editing, and the
 * revision-fenced `settings.mutate` writes. Optional plugins declare WHAT is
 * editable — a section over their settings namespace — without coupling the
 * TUI to them, mirroring the web front door's `settings.plugin.item` slot
 * (plugins ship cards; the host ships the chrome). Storage, validation and
 * layering stay with the dsh settings service; this registry is display
 * metadata only.
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { LocalizedDescriptions } from '../commands.js'
import { activationFiber, bindCallerEffect, compositionRoot, concreteService, requirePluginCaller } from './host-access.js'
import { vetSectionSecretRefs } from './credentialRefGuard.js'
import {
  assertCapabilityShadowPolicy,
  defaultAdapterRuntime,
  type AdapterRuntimeOptions,
} from '../adapter/kernel/runtime.js'
import { adapterRuntimeFor } from '../adapter/kernel/runtime-context.js'

/** Host-only settings-section controls used by the TUI bootstrap/channel. */
export interface TuiSettingsSectionsHost {
  register(section: TuiSettingsSection): () => void
  list(): readonly TuiSettingsSection[]
  section(ns: string): TuiSettingsSection | undefined
  subscribe(listener: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tuiSettingsSections: TuiSettingsSectionsRuntime
  }
}

export const name = 'dsh-tui-settings-sections'

/**
 * Small host-only registry; settings storage and validation remain owned by
 * the dsh settings service (`ctx.settings`).
 */
export class TuiSettingsSectionsRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tuiSettingsSections')
    compositionRoot(ctx)
    const runtime = this
    const state: SettingsSectionState = { sections: new Map(), owners: new Map(), listeners: new Set(), host: undefined, runtime: adapterRuntimeFor(ctx) }
    state.host = Object.freeze({
      register(section: TuiSettingsSection) {
        return registerSection(runtime, section)
      },
      list() {
        return [...settingsSectionStateFor(runtime).sections.values()]
      },
      section(ns: string) {
        return settingsSectionStateFor(runtime).sections.get(ns)
      },
      subscribe(listener: () => void) {
        return subscribeSections(runtime, listener)
      },
    })
    settingsSectionStates.set(this, state)
  }

  register(section: TuiSettingsSection): () => void {
    assertCapabilityShadowPolicy('host.settings.register', settingsSectionStateFor(this).runtime.mode, settingsSectionStateFor(this).runtime.slices)
    const caller = requirePluginCaller(this.ctx, 'tuiSettingsSections.register', this)
    const owner = activationFiber(caller)
    if (owner === undefined) throw new Error('dsh-tui: tuiSettingsSections.register requires a live activation')
    // The service path is plugin-land. A plugin's secret field names its own
    // credential ref, but nothing stopped it from naming a host-owned ref
    // (DEEPSEEK_API_KEY / DEEPSEEK_* / DSH_*) and overwriting the user's
    // shared credentials through a card that looks like plugin config.
    // Reserved refs are rejected here; host-identity registrations (the
    // owner-less host objects below) never pass through this method.
    const vetted = vetSectionSecretRefs(section)
    for (const rejection of vetted.rejected) {
      this.ctx.logger.warn(
        `dsh-tui: settings section "${section.ns}" field "${rejection.path.join('.')}" was rejected: ` +
          `credential ref "${rejection.ref}" is reserved by the host`,
      )
    }
    const dispose = registerSection(this, vetted.section, owner)
    bindCallerEffect(caller, dispose)
    return dispose
  }

  /** Registered sections in registration order. */
  list(): readonly TuiSettingsSection[] {
    assertCapabilityShadowPolicy('host.settings.list', settingsSectionStateFor(this).runtime.mode, settingsSectionStateFor(this).runtime.slices)
    const caller = requirePluginCaller(this.ctx, 'tuiSettingsSections.list', this)
    const owner = activationFiber(caller)
    return owner === undefined ? [] : [...settingsSectionStateFor(this).sections.entries()]
      .filter(([ns]) => settingsSectionStateFor(this).owners.get(ns) === owner)
      .map(([, section]) => section)
  }

  /** The section registered for a namespace, if any. */
  section(ns: string): TuiSettingsSection | undefined {
    assertCapabilityShadowPolicy('host.settings.section', settingsSectionStateFor(this).runtime.mode, settingsSectionStateFor(this).runtime.slices)
    const caller = requirePluginCaller(this.ctx, 'tuiSettingsSections.section', this)
    const owner = activationFiber(caller)
    const state = settingsSectionStateFor(this)
    const normalized = ns.trim()
    return owner !== undefined && state.owners.get(normalized) === owner ? state.sections.get(normalized) : undefined
  }

  /**
   * Subscribe to register/unregister events so an open settings screen can
   * re-read the section list (a plugin (un)loading mid-session changes it).
   */
  subscribe(listener: () => void): () => void {
    assertCapabilityShadowPolicy('host.settings.subscribe', settingsSectionStateFor(this).runtime.mode, settingsSectionStateFor(this).runtime.slices)
    const caller = requirePluginCaller(this.ctx, 'tuiSettingsSections.subscribe', this)
    const owner = activationFiber(caller)
    if (owner === undefined) return () => {}
    const dispose = subscribeSections(this, listener, owner)
    bindCallerEffect(caller, dispose)
    return dispose
  }

}

interface SettingsSectionState {
  readonly runtime: AdapterRuntimeOptions
  readonly sections: Map<string, TuiSettingsSection>
  readonly owners: Map<string, object>
  readonly listeners: Set<{ owner: object | undefined; listener: () => void }>
  host: TuiSettingsSectionsHost | undefined
}

const settingsSectionStates = new WeakMap<TuiSettingsSectionsRuntime, SettingsSectionState>()

function settingsSectionStateFor(runtime: TuiSettingsSectionsRuntime): SettingsSectionState {
  const state = settingsSectionStates.get(concreteService(runtime))
  if (state === undefined) throw new Error('tuiSettingsSections host state is unavailable')
  return state
}

function registerSection(runtime: TuiSettingsSectionsRuntime | SettingsSectionState, section: TuiSettingsSection, owner?: object): () => void {
  const state = isSectionState(runtime) ? runtime : settingsSectionStateFor(runtime)
  // Host sections use opaque Loader IDs; rewriting them breaks settings.mutate.
  // Plugin-owned sections retain their existing namespace validation.
  const ns = owner === undefined ? section.ns : section.ns.trim()
  if (!ns || (owner !== undefined && !/^[a-z][a-z0-9_-]*$/u.test(ns))) {
    throw new TypeError(`invalid TUI settings-section namespace: ${section.ns}`)
  }
  // The public registry keeps one active section per namespace (matching the
  // tui.settings-section contract). `id` identifies host-assembled cards in
  // /settings and must not collide with another registered card key.
  if (state.sections.has(ns)) throw new Error(`TUI settings section "${ns}" is already registered`)
  const id = section.id === undefined ? undefined : section.id.trim()
  if (id === '') throw new TypeError(`invalid TUI settings-section id: ${section.id ?? ''}`)
  const key = id ?? ns
  if ([...state.sections.values()].some(existing => (existing.id ?? existing.ns) === key)) {
    throw new Error(`TUI settings section "${key}" is already registered`)
  }

  const groupIds = new Set<string>()
  // Pages are display-only grouping keys: validate the id so a tab can never
  // collide with the screen's own sentinel/page keys, and keep the title the
  // tab strip renders.
  const page = section.page === undefined
    ? undefined
    : (() => {
      const id = section.page.id.trim()
      if (!/^[a-z][a-z0-9_-]*$/u.test(id)) throw new TypeError(`invalid TUI settings page id: ${section.page.id}`)
      const title = section.page.title.trim()
      if (title === '') throw new TypeError(`TUI settings page "${id}" needs a title`)
      return Object.freeze({
        id,
        title,
        descriptions: section.page.descriptions === undefined ? undefined : Object.freeze({ ...section.page.descriptions }),
      })
    })()
  const groups = section.groups === undefined
    ? undefined
    : Object.freeze(section.groups.map(group => {
      const id = group.id.trim()
      if (!/^[a-z][a-z0-9_-]*$/u.test(id)) throw new TypeError(`invalid TUI settings group id: ${group.id}`)
      if (groupIds.has(id)) throw new Error(`TUI settings group "${id}" is already declared in section "${ns}"`)
      groupIds.add(id)
      return Object.freeze({
        ...group,
        id,
        descriptions: group.descriptions === undefined ? undefined : Object.freeze({ ...group.descriptions }),
      })
    }))
  const fields = Object.freeze(section.fields.map(field => {
    const group = field.group?.trim()
    if (group !== undefined && !groupIds.has(group)) {
      throw new TypeError(`TUI settings field "${field.path.join('.')}" references unknown group "${field.group}" in section "${ns}"`)
    }
    return Object.freeze({
      ...field,
      group,
      path: Object.freeze([...field.path]),
      descriptions: field.descriptions === undefined ? undefined : Object.freeze({ ...field.descriptions }),
      hintDescriptions: field.hintDescriptions === undefined ? undefined : Object.freeze({ ...field.hintDescriptions }),
      options: field.options === undefined
        ? undefined
        : Object.freeze(field.options.map(option => Object.freeze({ ...option, descriptions: option.descriptions === undefined ? undefined : Object.freeze({ ...option.descriptions }) }))),
      secret: field.secret === undefined ? undefined : Object.freeze({ ...field.secret }),
    })
  }))
  const normalized = Object.freeze({
    ...section,
    ...(id === undefined ? {} : { id }),
    ns,
    descriptions: section.descriptions === undefined ? undefined : Object.freeze({ ...section.descriptions }),
    page,
    groups,
    fields,
  })
  state.sections.set(ns, normalized)
  if (owner !== undefined) state.owners.set(ns, owner)
  emitSections(state, owner)
  return () => {
    if (state.sections.get(ns) !== normalized) return
    state.sections.delete(ns)
    state.owners.delete(ns)
    emitSections(state, owner)
  }
}

function subscribeSections(runtime: TuiSettingsSectionsRuntime | SettingsSectionState, listener: () => void, owner?: object): () => void {
  const state = isSectionState(runtime) ? runtime : settingsSectionStateFor(runtime)
  const entry = { owner, listener }
  state.listeners.add(entry)
  return () => {
    state.listeners.delete(entry)
  }
}

function emitSections(state: SettingsSectionState, changedOwner?: object): void {
  for (const entry of state.listeners) {
    if (entry.owner !== undefined && entry.owner !== changedOwner) continue
    entry.listener()
  }
}

export function getHostSettingsSections(runtime: TuiSettingsSectionsRuntime | undefined): TuiSettingsSectionsHost | undefined {
  if (runtime === undefined) return undefined
  try {
    return settingsSectionStateFor(runtime).host ?? undefined
  } catch {
    return undefined
  }
}

function isSectionState(value: object): value is SettingsSectionState {
  return value instanceof Map === false && 'sections' in value && 'listeners' in value
}

/**
 * In-package fallback registry: some real compositions dispose the
 * `dsh-tui-settings-sections` service row right after it loads (the whole
 * dsh-tui-* host-seam insert list is affected — see the issue-#183 skew
 * family), leaving `ctx.get('tuiSettingsSections')` permanently undefined.
 * The TUI's own section must not depend on that: plugin.ts registers into —
 * and channel.ts reads from — this local host whenever the composition
 * service is unavailable. Third-party sections still require the service
 * row; the local host only carries the TUI's own section.
 */
let defaultLocalSectionsState: SettingsSectionState | undefined

const localSectionsStates = new WeakMap<object, SettingsSectionState>()

function localSectionsStateFor(ctx?: Context): SettingsSectionState {
  if (ctx === undefined) {
    // The no-context fallback is captured lazily on first use so importing
    // this module never freezes an env-dependent policy before the embedding
    // process has a chance to configure adapter mode.
    defaultLocalSectionsState ??= {
      runtime: defaultAdapterRuntime(),
      sections: new Map(),
      owners: new Map(),
      listeners: new Set(),
      host: undefined,
    }
    return defaultLocalSectionsState
  }
  const root = compositionRoot(ctx) as unknown as object
  let state = localSectionsStates.get(root)
  if (state === undefined) {
    state = {
      runtime: adapterRuntimeFor(ctx),
      sections: new Map(),
      owners: new Map(),
      listeners: new Set(),
      host: undefined,
    }
    localSectionsStates.set(root, state)
  }
  return state
}

export function getLocalSettingsSectionsHost(ctx?: Context): TuiSettingsSectionsHost {
  const state = localSectionsStateFor(ctx)
  state.host ??= Object.freeze({
    register(section: TuiSettingsSection) {
      return registerSection(state, section)
    },
    list() {
      return [...state.sections.values()]
    },
    section(ns: string) {
      return state.sections.get(ns)
    },
    subscribe(listener: () => void) {
      return subscribeSections(state, listener)
    },
  })
  return state.host
}

/** The registry `/settings` reads right now: the composition's service, else
 *  the in-package fallback (the channel resolves the same pair). */
function currentSettingsSectionsHost(ctx: Context): TuiSettingsSectionsHost {
  return getHostSettingsSections(ctx.get('tuiSettingsSections') as TuiSettingsSectionsRuntime | undefined)
    ?? getLocalSettingsSectionsHost(ctx)
}

/**
 * Register a host-owned section in whichever registry `/settings` reads, and
 * keep it there while the composition's `tuiSettingsSections` service comes
 * and goes.
 *
 * The channel prefers the service whenever it exists, while a registration
 * made before the service row activated lands in the in-package fallback —
 * profile rows activate concurrently (`EntryGroup.update` awaits all of
 * them), so "the service exists" is not a boot-order guarantee. A reloaded
 * service row also starts from an empty registry, stranding sections
 * registered in the previous instance. Either transition would leave the
 * section in the registry the screen no longer reads: it disappears from
 * /settings while other sections keep rendering. Both announce themselves
 * through `internal/service`; the replacement registration is taken before
 * the old one is released, so a failed move leaves the section where it was.
 */
export function trackHostSettingsSection(ctx: Context, section: TuiSettingsSection): () => void {
  let host = currentSettingsSectionsHost(ctx)
  let unregister = host.register(section)
  let disposed = false
  const off: () => void = ctx.on('internal/service' as never, ((name: unknown) => {
    if (name !== 'tuiSettingsSections' || disposed) return
    const target = currentSettingsSectionsHost(ctx)
    if (target === host) return
    let dispose: () => void
    try {
      dispose = target.register(section)
    } catch (error) {
      // A registry that already holds this namespace (a reload that kept the
      // row's state) must not take the section down with the move.
      ctx.logger.warn(`dsh-tui: keeping settings section "${section.ns}" in its current registry: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    unregister()
    host = target
    unregister = dispose
  }) as never)
  return () => {
    if (disposed) return
    disposed = true
    off()
    unregister()
  }
}

export default TuiSettingsSectionsRuntime
