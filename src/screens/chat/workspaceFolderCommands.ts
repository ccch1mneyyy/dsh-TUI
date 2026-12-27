/**
 * `/workspace dirs|add-dir|remove-dir` handlers.
 *
 * Kept outside `Chat.tsx` so the command rules (representative first-match
 * workspace, main-folder protection, next-turn semantics, unsupported-host
 * degradation) are directly testable without mounting the full chat tree.
 */
import { t } from '../../i18n.js'
import { normalizeWorkspaceCwd } from '../../sessions/view.js'
import { resolveDirectoryInput } from '../../utils/paths.js'
import type { TuiWorkspaceEntry } from '../../workspaces.js'

/** The guarded ChannelUi slice these commands read and call. */
export interface WorkspaceFolderCommandHost {
  readonly cwd: string
  listWorkspaceRegistry(): Promise<readonly TuiWorkspaceEntry[]>
  setWorkspaceDirectories?(cwdOrWorkspaceId: string, directories: readonly string[]): Promise<readonly string[]>
  pushLocal(title: string, lines: readonly string[]): void
  notify(text: string, options?: { color?: 'error' | 'warning' | 'success'; timeoutMs?: number }): unknown
}

/**
 * The current session's workspace: the first registry row whose main folder
 * matches `cwd`, else the first row whose additional folders contain it. The
 * first-match rule mirrors `resolveByPath` and the `/resume` merged row.
 */
export function workspaceEntryForCwd(entries: readonly TuiWorkspaceEntry[], cwd: string): TuiWorkspaceEntry | undefined {
  const key = normalizeWorkspaceCwd(cwd)
  return entries.find(entry => normalizeWorkspaceCwd(entry.path) === key)
    ?? entries.find(entry => (entry.directories ?? []).some(directory => normalizeWorkspaceCwd(directory) === key))
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `/workspace dirs`: print the current workspace's ordered folders and availability. */
export async function showWorkspaceDirectories(host: WorkspaceFolderCommandHost): Promise<void> {
  if (typeof host.setWorkspaceDirectories !== 'function') {
    host.notify(t('workspace-dirs-unsupported'), { color: 'warning', timeoutMs: 8000 })
    return
  }
  let entries: readonly TuiWorkspaceEntry[]
  try {
    entries = await host.listWorkspaceRegistry()
  } catch (error) {
    host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
    return
  }
  const entry = workspaceEntryForCwd(entries, host.cwd)
  if (entry === undefined) {
    host.notify(t('workspace-dirs-not-found', { target: host.cwd }), { color: 'warning', timeoutMs: 8000 })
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
  try {
    const entry = workspaceEntryForCwd(await host.listWorkspaceRegistry(), host.cwd)
    if (entry === undefined) {
      host.notify(t('workspace-dirs-not-found', { target: host.cwd }), { color: 'warning', timeoutMs: 8000 })
      return
    }
    const directories = entry.directories ?? [entry.path]
    const base = directories[0] ?? entry.path
    const resolved = resolveDirectoryInput(value, base)
    await setter.call(host, entry.id, [...directories, resolved])
    host.notify(t('workspace-dirs-add-done', { dir: resolved }), { color: 'success' })
  } catch (error) {
    host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
  }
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
  try {
    const entry = workspaceEntryForCwd(await host.listWorkspaceRegistry(), host.cwd)
    if (entry === undefined) {
      host.notify(t('workspace-dirs-not-found', { target: host.cwd }), { color: 'warning', timeoutMs: 8000 })
      return
    }
    const directories = entry.directories ?? [entry.path]
    const base = directories[0] ?? entry.path
    const resolved = resolveDirectoryInput(value, base)
    const index = directories.findIndex(directory => normalizeWorkspaceCwd(directory) === normalizeWorkspaceCwd(resolved))
    if (index < 0) {
      host.notify(t('workspace-dirs-remove-not-found', { dir: value }), { color: 'warning', timeoutMs: 8000 })
      return
    }
    if (index === 0) {
      host.notify(t('workspace-dirs-remove-main'), { color: 'warning', timeoutMs: 8000 })
      return
    }
    await setter.call(host, entry.id, directories.filter((_, at) => at !== index))
    host.notify(t('workspace-dirs-remove-done', { dir: directories[index]! }), { color: 'success' })
  } catch (error) {
    host.notify(t('workspace-dirs-failed', { err: failureText(error) }), { color: 'error', timeoutMs: 8000 })
  }
}
