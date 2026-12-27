import type { TuiWorkspaceTarget, TuiWorkspaceKind, TuiWorkspaceCommand, TuiWorkspaceCommandResult, TuiWorkspaceChoice, TuiWorkspaceEntry } from '../adapter/ports/channel-workspace.js'
export type { TuiWorkspaceTarget, TuiWorkspaceKind, TuiWorkspaceCommand, TuiWorkspaceCommandResult, TuiWorkspaceChoice, TuiWorkspaceEntry } from '../adapter/ports/channel-workspace.js'
/**
 * Workspace-target extension seam for terminal front doors.
 *
 * The TUI owns local URI parsing and session switching. Optional plugins add
 * providers for external schemes without coupling the TUI to them.
 */

import { fileURLToPath, pathToFileURL } from 'node:url'
import { basename, isAbsolute, resolve } from 'node:path'
import { statSync } from 'node:fs'
import { Context, Service } from '@deepseek-ai/cordis'
import { resolveDirectoryInput } from '../utils/paths.js'
import { activationFiber, bindCallerEffect, compositionRoot, concreteService, requirePluginCaller } from './host-access.js'
import {
  assertCapabilityShadowPolicy,
  type AdapterRuntimeOptions,
} from '../adapter/kernel/runtime.js'
import { adapterRuntimeFor } from '../adapter/kernel/runtime-context.js'

export interface TuiCommandShell {
  resolve(request: {
    command: string
    workdir?: string
    timeoutMs?: number
  }): unknown
  run(spec: unknown): Promise<{
    exitCode: number | null
    stdout: { text: string }
    stderr: { text: string }
    timedOut: boolean
  }>
}

export interface TuiWorkspaceProvider {
  /** URI schemes owned by this provider, without the trailing colon. */
  schemes: readonly string[]
  /** Enumerate targets owned by this provider. */
  list(signal?: AbortSignal): Promise<readonly TuiWorkspaceTarget[]> | readonly TuiWorkspaceTarget[]
  /** Resolve a provider URI, or return undefined when its scheme is not owned. */
  resolve(uri: string, signal?: AbortSignal): Promise<TuiWorkspaceTarget | undefined> | TuiWorkspaceTarget | undefined
  /** Resolve a path relative to a cwd already owned by this provider. */
  resolvePath?(path: string, cwd: string, signal?: AbortSignal): Promise<TuiWorkspaceTarget | undefined> | TuiWorkspaceTarget | undefined
  /** Describe an already-recorded cwd without performing I/O. */
  describe(cwd: string): TuiWorkspaceTarget | undefined
  /** Override `!command` execution for a provider-owned cwd. */
  commandShell?(cwd: string): Promise<TuiCommandShell | undefined> | TuiCommandShell | undefined
  /** Rename a provider-owned workspace durably. */
  rename?(cwd: string, title: string): Promise<TuiWorkspaceTarget | undefined> | TuiWorkspaceTarget | undefined
  /** Provider-owned `/workspace <command>` extensions. */
  commands?: readonly TuiWorkspaceCommand[]
}

/** Host-only workspace controls used by the TUI front door.  Plugin-facing
 * service methods below are intentionally scoped to their calling activation;
 * the channel must use this facade to enumerate and route all providers. */
export interface TuiWorkspaceHost {
  list(currentCwd: string, signal?: AbortSignal): Promise<readonly TuiWorkspaceTarget[]>
  resolve(request: string, currentCwd?: string, signal?: AbortSignal): Promise<TuiWorkspaceTarget | undefined>
  describe(cwd: string): TuiWorkspaceTarget
  commandShell(cwd: string): Promise<TuiCommandShell | undefined>
  rename(cwd: string, title: string): Promise<TuiWorkspaceTarget>
  /** Drop a workspace registration (never the directory or its session logs). */
  remove(cwd: string): Promise<boolean>
  /**
   * The durable ledger's own listing, in its own order.
   *
   * Unlike `list`, this merges nothing and appends nothing: it is the set of
   * registrations the sidebar manages, including entries with no sessions and
   * entries whose directory has disappeared.
   */
  listRegistry(): Promise<readonly TuiWorkspaceEntry[]>
  /**
   * Replace the ordered folder list of one workspace (host-only).
   *
   * Absent on ≤0.3.0 hosts and on the local-only fallback, so the UI hides
   * multi-folder controls instead of offering an action that cannot work.
   */
  setWorkspaceDirectories?(cwdOrWorkspaceId: string, directories: readonly string[]): Promise<readonly string[]>
  commands(): readonly Pick<TuiWorkspaceCommand, 'name' | 'aliases' | 'description'>[]
  runCommand(name: string, input: string, cwd: string, signal?: AbortSignal): Promise<TuiWorkspaceCommandResult | undefined>
}

interface WorkspaceRecordLike {
  id: unknown
  /** ≤0.3.0 record shape: the workspace's main directory. */
  path?: string
  /** 0.4.0+ record shape: the environment holding the workspace's directories. */
  defaultEnvironmentId?: unknown
  title: string
  setTitle(title: string): Promise<void>
  /** Whether the recorded directory still exists (`missing-dir` when not); ≤0.3.0 only. */
  status?(): Promise<'ok' | 'missing-dir'>
}

interface DirectoryResourceLike {
  readonly kind: 'dir'
  readonly path: string
}

interface WorkspaceEnvironmentLike {
  readonly resources?: readonly DirectoryResourceLike[]
}

interface WorkspaceEnvironmentStoreLike {
  mainDirectory(id: unknown): string
  get?(id: unknown): WorkspaceEnvironmentLike | undefined
  setResources?(id: unknown, resources: readonly DirectoryResourceLike[]): Promise<WorkspaceEnvironmentLike | undefined>
  unavailable?(resources: readonly { kind: 'dir'; path: string }[]): Promise<readonly unknown[]>
}

interface WorkspaceRegistryLike {
  list(): readonly WorkspaceRecordLike[]
  create(path: string, title?: string): Promise<WorkspaceRecordLike>
  delete(id: never): Promise<boolean>
  resolveByPath?(path: string): Promise<WorkspaceRecordLike | undefined>
  /** 0.4.0+ workspace environments; absent on ≤0.3.0 registries. */
  environments?: WorkspaceEnvironmentStoreLike
}

/**
 * A workspace's main directory across storage generations: the ≤0.3.0 `path`
 * field, or the 0.4.0+ default environment's `mainDirectory`. A broken v3
 * environment record yields `undefined` so callers can skip the entry rather
 * than fabricate a path.
 */
function workspaceMainPath(registry: WorkspaceRegistryLike, workspace: WorkspaceRecordLike): string | undefined {
  if (typeof workspace.path === 'string') return workspace.path
  const environments = registry.environments
  if (environments === undefined || workspace.defaultEnvironmentId === undefined) return undefined
  try {
    const path = environments.mainDirectory(workspace.defaultEnvironmentId)
    return typeof path === 'string' && path.length > 0 ? path : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a workspace's main directory still exists. ≤0.3.0 asks the record's
 * `status()`; 0.4.0+ asks `environments.unavailable([...])` and falls back to a
 * direct directory stat. An unreadable status is not evidence of absence.
 */
async function workspacePathPresent(
  registry: WorkspaceRegistryLike,
  workspace: WorkspaceRecordLike,
  path: string,
): Promise<boolean> {
  if (typeof workspace.status === 'function') {
    try {
      return (await workspace.status()) !== 'missing-dir'
    } catch {
      return true
    }
  }
  const environments = registry.environments
  if (typeof environments?.unavailable === 'function') {
    try {
      return (await environments.unavailable([{ kind: 'dir', path }])).length === 0
    } catch {
      return true
    }
  }
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    // ENOENT/ENOTDIR is affirmative evidence of absence; any other stat
    // failure (permissions, I/O) is unreadable, not missing.
    const code = (error as NodeJS.ErrnoException).code
    return code !== 'ENOENT' && code !== 'ENOTDIR'
  }
}

/**
 * The workspace's stored directory resources, or undefined when the host has
 * no readable 0.4.0+ environment record for it.
 */
function workspaceResources(
  registry: WorkspaceRegistryLike,
  workspace: WorkspaceRecordLike,
): readonly DirectoryResourceLike[] | undefined {
  const environments = registry.environments
  if (environments === undefined || workspace.defaultEnvironmentId === undefined) return undefined
  if (typeof environments.get !== 'function') return undefined
  let environment: WorkspaceEnvironmentLike | undefined
  try {
    environment = environments.get(workspace.defaultEnvironmentId)
  } catch {
    return undefined
  }
  const resources = environment?.resources
  if (!Array.isArray(resources) || resources.length === 0) return undefined
  if (!resources.every(resource => resource !== null && typeof resource === 'object'
    && typeof resource.path === 'string' && resource.path.length > 0)) return undefined
  return resources
}

/** Whether a workspace registry exposes writable 0.4.0+ environments. */
function supportsWorkspaceDirectories(registry: WorkspaceRegistryLike | undefined): boolean {
  const environments = registry?.environments
  return environments !== undefined
    && typeof environments.mainDirectory === 'function'
    && typeof environments.setResources === 'function'
}

/**
 * Which resources of a workspace environment are unavailable now. Uses the
 * host's own `unavailable()` when mounted; otherwise falls back to a direct
 * directory stat. Returns undefined when the availability probe failed so the
 * caller keeps the existing "unreadable is not missing" behavior.
 */
async function workspaceUnavailablePaths(
  registry: WorkspaceRegistryLike,
  resources: readonly DirectoryResourceLike[],
): Promise<readonly string[] | undefined> {
  const environments = registry.environments
  if (typeof environments?.unavailable === 'function') {
    try {
      const missing = await environments.unavailable(resources)
      const missingPaths = new Set<string>()
      for (const item of missing ?? []) {
        if (item !== null && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') {
          missingPaths.add((item as { path: string }).path)
        }
      }
      return resources.filter(resource => missingPaths.has(resource.path)).map(resource => resource.path)
    } catch {
      return undefined
    }
  }
  const missing: string[] = []
  for (const resource of resources) {
    try {
      if (!statSync(resource.path).isDirectory()) missing.push(resource.path)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') missing.push(resource.path)
    }
  }
  return missing
}

/** Registry-backed list surface for the workspace home screen. */
type RegistryWorkspaceEntry = TuiWorkspaceEntry

/**
 * Enumerate the durable workspace registry, in its own display order.
 *
 * The sidebar needs the *registry* (every workspace the user ever registered,
 * including ones with no sessions yet), not the session-derived grouping the
 * `/resume` browser builds. Order, ids and titles come from the ledger;
 * `sessionCount` is filled in by the caller (the adapter holds no session
 * index), and `present` is derived here.
 */
export async function listRegistryWorkspaces(
  runtime: TuiWorkspaceRuntime | undefined,
): Promise<readonly RegistryWorkspaceEntry[]> {
  if (runtime === undefined) return []
  const registry = workspaceRegistry(runtime)
  if (registry === undefined) return []
  const out: RegistryWorkspaceEntry[] = []
  for (const workspace of registry.list()) {
    const path = workspaceMainPath(registry, workspace)
    if (path === undefined) continue
    const resources = workspaceResources(registry, workspace)
    const directories = resources?.map(resource => resource.path)
    const unavailableDirectories = resources === undefined
      ? undefined
      : await workspaceUnavailablePaths(registry, resources)
    const present = unavailableDirectories !== undefined
      ? !unavailableDirectories.includes(path)
      : await workspacePathPresent(registry, workspace, path)
    out.push({
      id: String(workspace.id),
      path,
      title: workspace.title,
      present,
      sessionCount: 0,
      ...(directories === undefined ? {} : { directories }),
      ...(unavailableDirectories === undefined ? {} : { unavailableDirectories }),
    })
  }
  return out
}

/**
 * Replace one workspace's ordered folder list.
 *
 * Host-only (not re-exported from the public `./workspaces` plugin entry, and
 * not a plugin-facing service method): unlike provider-owned workspace
 * controls, this writes the host's durable environment record, so an
 * unauthenticated activation must never reach it. Callers address a workspace
 * either by ledger id or by the first main directory equal to
 * `cwdOrWorkspaceId` (the same first-match rule as `resolveByPath`). Paths are
 * converted to absolute `{ kind: 'dir' }` resources after `~`/relative
 * expansion and handed to the registry, whose validation errors pass through
 * unchanged.
 *
 * @param runtime - The workspace service.
 * @param cwdOrWorkspaceId - Workspace record id or main-directory path.
 * @param directories - Complete folder list; the first item becomes the main directory.
 * @param owner - Optional activation owner for future plugin callers; when
 *   given, the activation's own providers must vouch for the workspace.
 * @returns The final stored folder list in environment order.
 */
export async function setRegistryWorkspaceDirectories(
  runtime: TuiWorkspaceRuntime,
  cwdOrWorkspaceId: string,
  directories: readonly string[],
  owner?: object,
): Promise<readonly string[]> {
  const registry = workspaceRegistry(runtime)
  if (registry === undefined) throw new Error('workspace registry is unavailable')
  if (!supportsWorkspaceDirectories(registry)) throw new Error('workspace folders are not supported by this host')
  const environments = registry.environments
  const setResources = environments?.setResources
  if (environments === undefined || typeof setResources !== 'function') {
    throw new Error('workspace folders are not supported by this host')
  }
  const key = String(cwdOrWorkspaceId)
  const workspaces = registry.list()
  let workspace = workspaces.find(candidate => String(candidate.id) === key)
  if (workspace === undefined) {
    workspace = workspaces.find(candidate => {
      const path = workspaceMainPath(registry, candidate)
      return path !== undefined && sameCwd(path, key)
    })
  }
  if (workspace === undefined && typeof registry.resolveByPath === 'function') {
    try {
      workspace = await registry.resolveByPath(key)
    } catch {
      workspace = undefined
    }
  }
  if (workspace === undefined) throw new Error(`workspace not found: ${key}`)
  if (owner !== undefined && !ownsWorkspace(runtime, owner, workspaceMainPath(registry, workspace) ?? key)) {
    throw new Error('workspace is not owned by the calling activation')
  }
  if (workspace.defaultEnvironmentId === undefined) throw new Error('workspace has no default environment')
  const resources = directories.map((directory) => {
    const path = resolveDirectoryInput(directory)
    if (path === '') throw new Error('workspace directory path must not be empty')
    return { kind: 'dir' as const, path }
  })
  const updated = await setResources.call(environments, workspace.defaultEnvironmentId, resources)
  return updated?.resources?.map(resource => resource.path) ?? resources.map(resource => resource.path)
}

/**
 * Remove a workspace registration by path. Sessions and the directory survive:
 * only the ledger entry goes away, so the sessions reappear as ungrouped.
 *
 * @returns True when a record was removed, false when no record owned `cwd`
 *   (or the ledger is unmounted).
 */
export async function removeRegistryWorkspace(
  runtime: TuiWorkspaceRuntime | undefined,
  cwd: string,
  owner?: object,
): Promise<boolean> {
  if (runtime === undefined) return false
  const registry = workspaceRegistry(runtime)
  if (registry === undefined) return false
  const workspace = registry.list().find(candidate => {
    const path = workspaceMainPath(registry, candidate)
    return path !== undefined && sameCwd(path, cwd)
  })
  if (workspace === undefined) return false
  // The durable ledger is host-owned: a plugin may only drop a registration
  // for a cwd one of ITS OWN providers still vouches for. `owner === undefined`
  // is the host facade's own call (the sidebar's remove action).
  if (owner !== undefined && !ownsWorkspace(runtime, owner, cwd)) {
    throw new Error('workspace is not owned by the calling activation')
  }
  return registry.delete(workspace.id as never)
}

/**
 * Whether a calling activation's own providers still vouch for `cwd`.
 *
 * This is the same evidence `renameWorkspace` accepts, and the only ownership
 * fact the local ledger records 鈥?the registry entry itself carries no creator.
 * A provider `describe()` that returns a target means the cwd belongs to that
 * provider's scheme, so the activation behind it is the one entitled to mutate
 * the registration.
 * @param runtime - The workspace service.
 * @param owner - Live activation fiber of the caller.
 * @param cwd - Directory to test.
 * @returns True when one of the caller's providers owns `cwd`.
 */
function ownsWorkspace(runtime: TuiWorkspaceRuntime, owner: object, cwd: string): boolean {
  for (const provider of providersFor(workspaceStateFor(runtime), owner)) {
    try {
      if (provider.describe(cwd) !== undefined) return true
    } catch {
      // A provider that throws on describe vouches for nothing.
    }
  }
  return false
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tuiWorkspaces: TuiWorkspaceRuntime
  }
}

export const name = 'dsh-tui-workspaces'
/** Bound every provider promise so one plugin cannot park workspace flows. */
export const WORKSPACE_PROVIDER_TIMEOUT_MS = 2000

async function providerWithBudget<T>(
  task: () => T | Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs = WORKSPACE_PROVIDER_TIMEOUT_MS,
): Promise<T | undefined> {
  signal?.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  const work = Promise.resolve().then(task)
  const timeout = new Promise<undefined>(resolveTimeout => {
    timer = setTimeout(() => resolveTimeout(undefined), timeoutMs)
  })
  try {
    return await Promise.race([work, timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** Registry and local fallback shared by the TUI and workspace plugins. */
export class TuiWorkspaceRuntime extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tuiWorkspaces')
    const runtime = this
    const state: WorkspaceState = {
      hostContext: compositionRoot(ctx),
      providers: new Set(),
      providerOwners: new Map(),
      providerWaiters: new Set(),
      host: undefined,
      runtime: adapterRuntimeFor(ctx),
    }
    state.host = Object.freeze({
      list: (currentCwd: string, signal?: AbortSignal) => listWorkspaces(runtime, currentCwd, signal, undefined),
      resolve: (reference: string, currentCwd?: string, signal?: AbortSignal) =>
        resolveWorkspace(runtime, reference, currentCwd ?? process.cwd(), signal, undefined),
      describe: (cwd: string) => describeWorkspace(runtime, cwd, undefined),
      commandShell: (cwd: string) => {
        assertCapabilityShadowPolicy('host.workspaces.commandShell', state.runtime.mode, state.runtime.slices)
        return commandShellFor(runtime, cwd, undefined)
      },
      rename: (cwd: string, title: string) => {
        assertCapabilityShadowPolicy('host.workspaces.rename', state.runtime.mode, state.runtime.slices)
        return renameWorkspace(runtime, cwd, title, undefined)
      },
      remove: (cwd: string) => {
        assertCapabilityShadowPolicy('host.workspaces.remove', state.runtime.mode, state.runtime.slices)
        return removeRegistryWorkspace(runtime, cwd)
      },
      get setWorkspaceDirectories() {
        if (!supportsWorkspaceDirectories(workspaceRegistry(runtime))) return undefined
        return (cwdOrWorkspaceId: string, directories: readonly string[]) => {
          assertCapabilityShadowPolicy('host.workspaces.setDirectories', state.runtime.mode, state.runtime.slices)
          return setRegistryWorkspaceDirectories(runtime, cwdOrWorkspaceId, directories)
        }
      },
      listRegistry: () => listRegistryWorkspaces(runtime),
      commands: () => workspaceCommands(runtime, undefined),
      runCommand: (name: string, input: string, cwd: string, signal?: AbortSignal) => {
        assertCapabilityShadowPolicy('host.workspaces.runCommand', state.runtime.mode, state.runtime.slices)
        return runWorkspaceCommand(runtime, name, input, cwd, signal, undefined)
      },
    })
    workspaceStates.set(this, state)
  }

  register(provider: TuiWorkspaceProvider): () => void {
    assertCapabilityShadowPolicy('host.workspaces.register', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const caller = requirePluginCaller(this.ctx, 'tuiWorkspaces.register', this)
    const state = workspaceStateFor(this)
    state.providers.add(provider)
    const owner = activationFiber(caller)
    if (owner === undefined) {
      state.providers.delete(provider)
      throw new Error('dsh-tui: tuiWorkspaces.register requires a live activation')
    }
    state.providerOwners.set(provider, owner)
    this.notifyProviderWaiters()
    const dispose = () => {
      state.providers.delete(provider)
      state.providerOwners.delete(provider)
      this.notifyProviderWaiters()
    }
    bindCallerEffect(caller, dispose)
    return dispose
  }

  async list(currentCwd: string, signal?: AbortSignal): Promise<readonly TuiWorkspaceTarget[]> {
    assertCapabilityShadowPolicy('host.workspaces.list', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.list')
    return listWorkspaces(this, currentCwd, signal, owner)
  }

  /** Resolve a URI, briefly allowing concurrently mounted providers to register. */
  async resolve(reference: string, currentCwd = process.cwd(), signal?: AbortSignal): Promise<TuiWorkspaceTarget | undefined> {
    assertCapabilityShadowPolicy('host.workspaces.resolve', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.resolve')
    return resolveWorkspace(this, reference, currentCwd, signal, owner)
  }

  describe(cwd: string): TuiWorkspaceTarget {
    assertCapabilityShadowPolicy('host.workspaces.describe', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.describe')
    return describeWorkspace(this, cwd, owner)
  }

  async commandShell(cwd: string): Promise<TuiCommandShell | undefined> {
    assertCapabilityShadowPolicy('host.workspaces.commandShell', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.commandShell')
    return commandShellFor(this, cwd, owner)
  }

  async rename(cwd: string, title: string): Promise<TuiWorkspaceTarget> {
    assertCapabilityShadowPolicy('host.workspaces.rename', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.rename')
    return renameWorkspace(this, cwd, title, owner)
  }

  /**
   * Drop a workspace registration; the directory and session logs survive.
   *
   * Plugin-facing, and therefore bound by the SAME rule as {@link rename}: a
   * live calling activation is required, and the target must be a cwd one of
   * that activation's own providers vouches for. Without both, a plugin that
   * never owned the workspace 鈥?including one whose fiber was already disposed
   * and whose caller context is a retained handle 鈥?could delete a host
   * registration. Shadow policy alone is not caller authentication.
   */
  async remove(cwd: string): Promise<boolean> {
    assertCapabilityShadowPolicy('host.workspaces.remove', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.remove')
    return removeRegistryWorkspace(this, cwd, owner)
  }

  /** The durable ledger's own listing, in its own order. */
  async listRegistry(): Promise<readonly TuiWorkspaceEntry[]> {
    assertCapabilityShadowPolicy('host.workspaces.list', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    workspaceCaller(this, 'tuiWorkspaces.listRegistry')
    return listRegistryWorkspaces(this)
  }

  commands(): readonly Pick<TuiWorkspaceCommand, 'name' | 'aliases' | 'description'>[] {
    assertCapabilityShadowPolicy('host.workspaces.commands', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.commands')
    return workspaceCommands(this, owner)
  }

  async runCommand(name: string, input: string, cwd: string, signal?: AbortSignal): Promise<TuiWorkspaceCommandResult | undefined> {
    assertCapabilityShadowPolicy('host.workspaces.runCommand', workspaceStateFor(this).runtime.mode, workspaceStateFor(this).runtime.slices)
    const owner = workspaceCaller(this, 'tuiWorkspaces.runCommand')
    return runWorkspaceCommand(this, name, input, cwd, signal, owner)
  }

  private notifyProviderWaiters(): void {
    const state = workspaceStateFor(this)
    for (const waiter of state.providerWaiters) waiter()
    state.providerWaiters.clear()
  }

}

interface WorkspaceState {
  readonly runtime: AdapterRuntimeOptions
  readonly hostContext: Context
  readonly providers: Set<TuiWorkspaceProvider>
  readonly providerOwners: Map<TuiWorkspaceProvider, object>
  readonly providerWaiters: Set<() => void>
  host: TuiWorkspaceHost | undefined
}

const workspaceStates = new WeakMap<TuiWorkspaceRuntime, WorkspaceState>()

function workspaceStateFor(runtime: TuiWorkspaceRuntime): WorkspaceState {
  const state = workspaceStates.get(concreteService(runtime))
  if (state === undefined) throw new Error('tuiWorkspaces host state is unavailable')
  return state
}

/** Resolve the host-only facade for channel/plugin bootstrap code. */
export function getHostWorkspaceRuntime(runtime: TuiWorkspaceRuntime | undefined): TuiWorkspaceHost | undefined {
  if (runtime === undefined) return undefined
  try {
    return workspaceStateFor(runtime).host
  } catch {
    return undefined
  }
}

function workspaceCaller(runtime: TuiWorkspaceRuntime, capability: string): object {
  const caller = requirePluginCaller(runtimeContext(runtime), capability, runtime)
  const owner = activationFiber(caller)
  if (owner === undefined) throw new Error(`dsh-tui: ${capability} requires a live activation`)
  return owner
}

function runtimeContext(runtime: TuiWorkspaceRuntime): Context {
  return (runtime as unknown as { ctx: Context }).ctx
}

function providersFor(state: WorkspaceState, owner: object | undefined): readonly TuiWorkspaceProvider[] {
  if (owner === undefined) return [...state.providers]
  return [...state.providers].filter(provider => state.providerOwners.get(provider) === owner)
}

async function listWorkspaces(
  runtime: TuiWorkspaceRuntime,
  currentCwd: string,
  signal: AbortSignal | undefined,
  owner: object | undefined,
): Promise<readonly TuiWorkspaceTarget[]> {
  signal?.throwIfAborted()
  const state = workspaceStateFor(runtime)
  const targets = new Map<string, TuiWorkspaceTarget>()
  for (const provider of providersFor(state, owner)) {
    try {
      const listed = await providerWithBudget(() => provider.list(signal), signal)
      if (listed === undefined) continue
      for (const target of listed) targets.set(target.uri, withStoredTitle(runtime, target))
    } catch (error) {
      runtimeContext(runtime).logger.warn(`dsh-tui: workspace provider list failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const registry = workspaceRegistry(runtime)
  if (registry !== undefined) {
    for (const workspace of registry.list()) {
      const path = workspaceMainPath(registry, workspace)
      if (path === undefined) continue
      if ([...targets.values()].some(target => sameCwd(target.cwd, path))) continue
      targets.set(localWorkspaceUri(path), {
        ...localWorkspaceTarget(path),
        label: workspace.title,
      })
    }
  }
  if (![...targets.values()].some(target => sameCwd(target.cwd, currentCwd))) {
    const local = localWorkspaceTarget(currentCwd)
    targets.set(local.uri, local)
  }
  return [...targets.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === 'local' ? -1 : 1
    return left.label.localeCompare(right.label)
  })
}

async function resolveWorkspace(
  runtime: TuiWorkspaceRuntime,
  reference: string,
  currentCwd: string,
  signal: AbortSignal | undefined,
  owner: object | undefined,
): Promise<TuiWorkspaceTarget | undefined> {
  const state = workspaceStateFor(runtime)
  const providers = () => providersFor(state, owner)
  if (isAbsolute(reference)) return localWorkspaceTarget(reference)
  const deadline = Date.now() + 5000
  const scheme = uriScheme(reference)
  if (scheme === undefined) {
    const provider = providers().find(candidate => {
      try {
        return candidate.describe(currentCwd) !== undefined
      } catch {
        return false
      }
    })
    if (provider !== undefined) {
      return provider.resolvePath === undefined
        ? undefined
        : providerWithBudget(() => provider.resolvePath!(reference, currentCwd, signal), signal)
    }
    return localWorkspaceTarget(resolve(currentCwd, reference))
  }
  const local = parseLocalWorkspaceReference(reference)
  if (local !== undefined) return local
  for (;;) {
    signal?.throwIfAborted()
    const owners = providers().filter(provider =>
      provider.schemes.some(candidate => candidate.toLowerCase() === scheme))
    for (const provider of owners) {
      const target = await providerWithBudget(
        () => provider.resolve(reference, signal),
        signal,
        Math.max(1, deadline - Date.now()),
      )
      if (target !== undefined) return target
    }
    if (owners.length > 0) return undefined
    if (Date.now() >= deadline) return undefined
    await waitForProvider(runtime, Math.min(100, deadline - Date.now()), signal)
  }
}

function describeWorkspace(runtime: TuiWorkspaceRuntime, cwd: string, owner: object | undefined): TuiWorkspaceTarget {
  const state = workspaceStateFor(runtime)
  for (const provider of providersFor(state, owner)) {
    let target: TuiWorkspaceTarget | undefined
    try {
      target = provider.describe(cwd)
    } catch (error) {
      runtimeContext(runtime).logger.warn(`dsh-tui: workspace provider describe failed: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (target !== undefined) return withStoredTitle(runtime, target)
  }
  return withStoredTitle(runtime, localWorkspaceTarget(cwd))
}

async function commandShellFor(runtime: TuiWorkspaceRuntime, cwd: string, owner: object | undefined): Promise<TuiCommandShell | undefined> {
  const state = workspaceStateFor(runtime)
  for (const provider of providersFor(state, owner)) {
    let shell: TuiCommandShell | undefined
    try {
      shell = await providerWithBudget(() => provider.commandShell?.(cwd), undefined)
    } catch (error) {
      runtimeContext(runtime).logger.warn(`dsh-tui: workspace provider commandShell failed: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    if (shell !== undefined) return shell
  }
  return undefined
}

async function renameWorkspace(
  runtime: TuiWorkspaceRuntime,
  cwd: string,
  title: string,
  owner: object | undefined,
): Promise<TuiWorkspaceTarget> {
  const normalizedTitle = title.trim()
  if (normalizedTitle.length === 0) throw new Error('workspace title must not be empty')
  const state = workspaceStateFor(runtime)
  let providerOwned = false
  for (const provider of providersFor(state, owner)) {
    let owned = false
    try {
      owned = provider.describe(cwd) !== undefined
    } catch {
      continue
    }
    if (!owned) continue
    providerOwned = true
    const renamed = await providerWithBudget(() => provider.rename?.(cwd, normalizedTitle), undefined)
    if (renamed !== undefined) return withStoredTitle(runtime, renamed)
    break
  }
  // A plugin may only mutate the durable title ledger for a workspace it
  // owns. Host callers retain the historical local-registry behavior.
  if (owner !== undefined && !providerOwned) {
    throw new Error('workspace is not owned by the calling activation')
  }
  const registry = workspaceRegistry(runtime)
  if (registry === undefined) throw new Error('workspace registry is unavailable')
  const workspace = registry.list().find(candidate => {
    const path = workspaceMainPath(registry, candidate)
    return path !== undefined && sameCwd(path, cwd)
  })
    ?? await registry.create(cwd, normalizedTitle)
  await workspace.setTitle(normalizedTitle)
  return { ...describeWorkspace(runtime, cwd, owner), label: normalizedTitle }
}

function workspaceCommands(runtime: TuiWorkspaceRuntime, owner: object | undefined): readonly Pick<TuiWorkspaceCommand, 'name' | 'aliases' | 'description'>[] {
  return providersFor(workspaceStateFor(runtime), owner).flatMap(provider => provider.commands ?? []).map(command => ({
    name: command.name,
    aliases: command.aliases,
    description: command.description,
  }))
}

async function runWorkspaceCommand(
  runtime: TuiWorkspaceRuntime,
  name: string,
  input: string,
  cwd: string,
  signal: AbortSignal | undefined,
  owner: object | undefined,
): Promise<TuiWorkspaceCommandResult | undefined> {
  const normalized = name.toLowerCase()
  for (const provider of providersFor(workspaceStateFor(runtime), owner)) {
    const command = provider.commands?.find(candidate =>
      candidate.name.toLowerCase() === normalized
      || candidate.aliases?.some(alias => alias.toLowerCase() === normalized))
    if (command !== undefined) return providerWithBudget(() => command.run(input, { cwd }, signal), signal)
  }
  return undefined
}

function workspaceRegistry(runtime: TuiWorkspaceRuntime): WorkspaceRegistryLike | undefined {
  return workspaceStateFor(runtime).hostContext.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
}

function withStoredTitle(runtime: TuiWorkspaceRuntime, target: TuiWorkspaceTarget): TuiWorkspaceTarget {
  const registry = workspaceRegistry(runtime)
  const workspace = registry?.list().find(candidate => {
    const path = workspaceMainPath(registry, candidate)
    return path !== undefined && sameCwd(path, target.cwd)
  })
  return workspace === undefined ? target : { ...target, label: workspace.title }
}

function waitForProvider(runtime: TuiWorkspaceRuntime, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  if (timeoutMs <= 0) return Promise.resolve()
  return new Promise((resolveWait, reject) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      workspaceStateFor(runtime).providerWaiters.delete(finish)
      resolveWait()
    }
    const abort = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      workspaceStateFor(runtime).providerWaiters.delete(finish)
      reject(signal?.reason instanceof Error ? signal.reason : new Error('workspace resolution aborted'))
    }
    const timer = setTimeout(finish, timeoutMs)
    workspaceStateFor(runtime).providerWaiters.add(finish)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** Local-only fallback for direct embedders that call createChannel() without
 * mounting the optional workspace registry/provider service. */
export function createLocalWorkspaceRuntime(): Pick<
  TuiWorkspaceHost,
  'list' | 'resolve' | 'describe' | 'commandShell' | 'rename' | 'remove' | 'listRegistry' | 'setWorkspaceDirectories' | 'commands' | 'runCommand'> {
  return {
    async list(currentCwd) {
      return [localWorkspaceTarget(currentCwd)]
    },
    async resolve(reference, currentCwd = process.cwd()) {
      if (isAbsolute(reference)) return localWorkspaceTarget(reference)
      const local = parseLocalWorkspaceReference(reference)
      if (local !== undefined) return local
      if (uriScheme(reference) !== undefined) return undefined
      return localWorkspaceTarget(resolve(currentCwd, reference))
    },
    describe(cwd) {
      return localWorkspaceTarget(cwd)
    },
    async commandShell() {
      return undefined
    },
    async rename() {
      throw new Error('workspace registry is unavailable')
    },
    async remove() {
      return false
    },
    async listRegistry() {
      return []
    },
    commands() {
      return []
    },
    async runCommand() {
      return undefined
    },
  }
}

export function localWorkspaceUri(path: string): string {
  return pathToFileURL(resolve(path)).href
}

/** Resolve a native absolute path or the standard file URL form. */
export function parseLocalWorkspaceReference(reference: string): TuiWorkspaceTarget | undefined {
  if (isAbsolute(reference)) return localWorkspaceTarget(reference)
  let parsed: URL
  try {
    parsed = new URL(reference)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'file:') return undefined
  const cwd = fileURLToPath(parsed)
  if (!isAbsolute(cwd)) throw new Error(`file workspace URI must resolve to an absolute path: ${reference}`)
  return localWorkspaceTarget(cwd)
}

function localWorkspaceTarget(cwd: string): TuiWorkspaceTarget {
  const absolute = resolve(cwd)
  return {
    uri: localWorkspaceUri(absolute),
    cwd: absolute,
    label: basename(absolute) || absolute,
    description: absolute,
    kind: 'local',
    badge: 'LOCAL',
  }
}

function uriScheme(uri: string): string | undefined {
  return /^([a-z][a-z0-9+.-]*):/iu.exec(uri)?.[1]?.toLowerCase()
}

function sameCwd(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? resolve(left).toLowerCase() === resolve(right).toLowerCase()
    : resolve(left) === resolve(right)
}

export default TuiWorkspaceRuntime
