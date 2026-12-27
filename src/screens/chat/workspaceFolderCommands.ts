/**
 * `/workspace dirs|add-dir|remove-dir` handlers.
 *
 * Kept outside `Chat.tsx` so the command rules (representative first-match
 * workspace, main-folder protection, next-turn semantics, unsupported-host
 * degradation) are directly testable without mounting the full chat tree.
 */
import { realpathSync } from 'node:fs'
import { t } from '../../i18n.js'
import { normalizeWorkspaceCwd } from '../../sessions/view.js'
import { resolveDirectoryInput } from '../../utils/paths.js'
import type { TuiWorkspaceEntry } from '../../workspaces.js'

/** The guarded ChannelUi slice these commands read and call. */
export interface WorkspaceFolderCommandHost {
  readonly cwd: string
  /** Binding generation of the current session, fenced across async waits. */
  readonly agentBindingGeneration?: number
  listWorkspaceRegistry(): Promise<readonly TuiWorkspaceEntry[]>
  setWorkspaceDirectories?(cwdOrWorkspaceId: string, directories: readonly string[]): Promise<readonly string[]>
  pushLocal(title: string, lines: readonly string[]): void
  notify(text: string, options?: { color?: 'error' | 'warning' | 'success'; timeoutMs?: number }): unknown
}

/** Lexical and physical spellings of one folder path. */
function folderKeys(path: string): string[] {
  const lexical = normalizeWorkspaceCwd(path)
  const keys = [lexical]
  try {
    const physical = normalizeWorkspaceCwd(realpathSync(path))
    if (!keys.includes(physical)) keys.push(physical)
  } catch {
    // A missing/stale folder keeps its lexical key so it can still be removed.
  }
  return keys
}

/** Whether two paths name the same folder, through symlinks too. */
function sameFolder(left: string, right: string): boolean {
  const leftKeys = new Set(folderKeys(left))
  return folderKeys(right).some(key => leftKeys.has(key))
}

/**
 * The current session's workspace: the first registry row whose main folder
 * matches `cwd`, else the first row whose additional folders contain it. The
 * first-match rule mirrors `resolveByPath` and the `/resume` merged row.
 */
export function workspaceEntryForCwd(entries: readonly TuiWorkspaceEntry[], cwd: string): TuiWorkspaceEntry | undefined {
  return entries.find(entry => sameFolder(entry.path, cwd))
    ?? entries.find(entry => (entry.directories ?? []).some(directory => sameFolder(directory, cwd)))
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

interface OriginSnapshot {
  readonly cwd: string
  readonly bindingGeneration: number | undefined
}

function snapshotOrigin(host: WorkspaceFolderCommandHost): OriginSnapshot {
  return { cwd: host.cwd, bindingGeneration: host.agentBindingGeneration }
}

function originChanged(host: WorkspaceFolderCommandHost, origin: OriginSnapshot): boolean {
  return host.cwd !== origin.cwd || host.agentBindingGeneration !== origin.bindingGeneration
}

// Folder writes are read-modify-write over the whole environment resource
// list, so two fire-and-forget slash commands on the same host would otherwise
// overwrite each other from stale snapshots. Serialize them per host.
const writeTails = new WeakMap<WorkspaceFolderCommandHost, Promise<void>>()

function serializeWorkspaceWrite<T>(host: WorkspaceFolderCommandHost, task: () => Promise<T>): Promise<T> {
  const previous = writeTails.get(host) ?? Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  writeTails.set(host, tail)
  void tail.then(() => {
    if (writeTails.get(host) === tail) writeTails.delete(host)
  })
  return run
}

/** `/workspace dirs`: print the current workspace's ordered folders and availability. */
export async function showWorkspaceDirectories(host: WorkspaceFolderCommandHost): Promise<void> {
  if (typeof host.setWorkspaceDirectories !== 'function') {
    host.notify(t('workspace-dirs-unsupported'), { color: 'warning', timeoutMs: 8000 })
    return
  }
  const origin = snapshotOrigin(host)
  let entries: readonly TuiWorkspaceEntry[]
  try {
    entries = await host.listWorkspaceRegistry()
  } catch (error) {
    if (!originChanged(host, origin)) {
      host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
    }
    return
  }
  if (originChanged(host, origin)) return
  const entry = workspaceEntryForCwd(entries, origin.cwd)
  if (entry === undefined) {
    host.notify(t('workspace-dirs-not-found', { target: origin.cwd }), { color: 'warning', timeoutMs: 8000 })
    return
  }
  const directories = entry.directories ?? [entry.path]
  const unavailable = new Set(entry.unavailableDirectories ?? [])
  const lines = [t('workspace-dirs-report-workspace', { title: entry.title, path: entry.path })]
  directories.forEach((directory, index) => {
    const tags: string[] = []
    if (index === 0) tags.push(`[${t('home-dirs-main-tag')}]`)
    if (unavailable.has(directory)) tags.push(`[${t('home-dirs-unavailable-tag')}]`)
    lines.push(`  ${tags.length > 0 ? `${tags.join(' ')} ` : ''}${directory}`)
  })
  host.pushLocal('/workspace dirs', lines)
}

/** `/workspace add-dir <path>`: append one folder (takes effect next turn). */
export async function addWorkspaceDirectory(host: WorkspaceFolderCommandHost, input: string): Promise<void> {
  const setter = host.setWorkspaceDirectories
  if (typeof setter !== 'function') {
    host.notify(t('workspace-dirs-unsupported'), { color: 'warning', timeoutMs: 8000 })
    return
  }
  const value = input.trim()
  if (value === '') {
    host.notify(t('workspace-dirs-add-usage'))
    return
  }
  const origin = snapshotOrigin(host)
  await serializeWorkspaceWrite(host, async () => {
    if (originChanged(host, origin)) return
    try {
      const entries = await host.listWorkspaceRegistry()
      if (originChanged(host, origin)) return
      const entry = workspaceEntryForCwd(entries, origin.cwd)
      if (entry === undefined) {
        host.notify(t('workspace-dirs-not-found', { target: origin.cwd }), { color: 'warning', timeoutMs: 8000 })
        return
      }
      const directories = entry.directories ?? [entry.path]
      const base = directories[0] ?? entry.path
      const resolved = resolveDirectoryInput(value, base)
      const updated = await setter.call(host, entry.id, [...directories, resolved])
      if (originChanged(host, origin)) return
      const added = updated.at(-1) ?? resolved
      host.notify(t('workspace-dirs-add-done', { dir: added }), { color: 'success' })
    } catch (error) {
      if (!originChanged(host, origin)) {
        host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
      }
    }
  })
}

/**
 * `/workspace remove-dir <path>`: remove an additional folder; the main folder
 * (and therefore the last remaining folder) is refused with a set-main hint.
 */
export async function removeWorkspaceDirectory(host: WorkspaceFolderCommandHost, input: string): Promise<void> {
  const setter = host.setWorkspaceDirectories
  if (typeof setter !== 'function') {
    host.notify(t('workspace-dirs-unsupported'), { color: 'warning', timeoutMs: 8000 })
    return
  }
  const value = input.trim()
  if (value === '') {
    host.notify(t('workspace-dirs-remove-usage'))
    return
  }
  const origin = snapshotOrigin(host)
  await serializeWorkspaceWrite(host, async () => {
    if (originChanged(host, origin)) return
    try {
      const entries = await host.listWorkspaceRegistry()
      if (originChanged(host, origin)) return
      const entry = workspaceEntryForCwd(entries, origin.cwd)
      if (entry === undefined) {
        host.notify(t('workspace-dirs-not-found', { target: origin.cwd }), { color: 'warning', timeoutMs: 8000 })
        return
      }
      const directories = entry.directories ?? [entry.path]
      const base = directories[0] ?? entry.path
      const resolved = resolveDirectoryInput(value, base)
      const index = directories.findIndex(directory => sameFolder(directory, resolved))
      if (index < 0) {
        host.notify(t('workspace-dirs-remove-not-found', { dir: value }), { color: 'warning', timeoutMs: 8000 })
        return
      }
      if (index === 0) {
        host.notify(t('workspace-dirs-remove-main'), { color: 'warning', timeoutMs: 8000 })
        return
      }
      await setter.call(host, entry.id, directories.filter((_, at) => at !== index))
      if (originChanged(host, origin)) return
      host.notify(t('workspace-dirs-remove-done', { dir: directories[index]! }), { color: 'success' })
    } catch (error) {
      if (!originChanged(host, origin)) {
        host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
      }
    }
  })
}
