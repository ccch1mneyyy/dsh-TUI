/**
 * Workspace-ledger integration shared by every TUI session entry path.
 *
 * A Session header's cwd is a fallback for an unowned Session. Web grouping is
 * owned by the durable WorkspaceRegistry account, so a newly created Session
 * must be attached after `agents.create()` succeeds. Resuming also attaches
 * idempotently, which migrates sessions written by older TUI versions.
 *
 * @module @deepseek-harness-tui/dsh-tui/workspace
 */
import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { resolveDirectoryInput } from '../utils/paths.js'
import { deferFreshWorkspace, type WorkspaceLease } from './fresh-agent.js'

/** Launch-time env carrying additional workspace folders as a JSON string array. */
export const WORKSPACE_EXTRA_DIRECTORIES_ENV = 'DSH_TUI_EXTRA_WORKSPACES'

/**
 * Parse `DSH_TUI_EXTRA_WORKSPACES`: a JSON array of folder paths. Empty or
 * absent means no explicit additional folders; malformed input is reported
 * instead of silently ignored.
 */
export function parseWorkspaceExtraDirectories(raw: string | undefined): { readonly values: readonly string[]; readonly error?: string } {
  if (raw === undefined || raw.trim() === '') return { values: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { values: [], error: error instanceof Error ? error.message : String(error) }
  }
  if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) {
    return { values: [], error: 'expected a JSON array of folder paths' }
  }
  const values: string[] = []
  for (const item of parsed) {
    const trimmed = item.trim()
    if (trimmed === '') return { values: [], error: 'folder paths must not be empty' }
    values.push(trimmed)
  }
  return { values }
}

/**
 * Resolve and validate launch-time additional workspace folders.
 *
 * Every entry must name an existing directory after `~`/relative expansion.
 * Explicit invalid paths fail loudly (the CLI rejects them before launch as
 * well); this also covers callers that set `DSH_TUI_EXTRA_WORKSPACES`
 * directly.
 */
export function validateWorkspaceExtraDirectories(entries: readonly string[], base: string = process.cwd()): readonly string[] {
  return entries.map((entry) => {
    const path = resolveDirectoryInput(entry, base)
    if (path === '') throw new Error('workspace folder path must not be empty')
    try {
      if (!statSync(path).isDirectory()) {
        throw new Error(`workspace folder is not a directory: ${entry}`)
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('workspace folder')) throw error
      throw new Error(`workspace folder does not resolve to a directory: ${entry}`, { cause: error })
    }
    return path
  })
}

/** Physical identity of a folder for launch-time de-duplication. */
function directoryIdentity(path: string): string {
  let physical: string
  try {
    physical = realpathSync(path)
  } catch {
    physical = resolve(path)
  }
  return process.platform === 'win32' ? physical.toLowerCase() : physical
}

interface LaunchEnvironmentRegistry {
  resolveByPath(path: string): Promise<{ defaultEnvironmentId: unknown; attachSession(id: SessionId): Promise<void> }>
  create(path: string): Promise<{ defaultEnvironmentId: unknown; attachSession(id: SessionId): Promise<void> }>
  environments?: {
    mainDirectory(id: unknown): string
    setResources?(id: unknown, resources: readonly { kind: 'dir'; path: string }[]): Promise<unknown>
  }
}

/**
 * Sync the launch workspace's environment to exactly `[path1, path2, ...]`
 * before the session is attached.
 *
 * `path1` is the workspace's main directory and stays first; additional
 * folders are resolved, de-duplicated and appended in the given order, and
 * folders not named here are removed (explicit CLI coverage semantics). A
 * single-folder or argument-free launch never calls this at all, so stored
 * additional folders remain untouched. Hosts without 0.4.0+ environments
 * report `unsupported` and keep the main folder working normally.
 */
export async function syncWorkspaceEnvironmentForLaunch(
  ctx: Context,
  launchDirectory: string,
  extraDirectories: readonly string[],
): Promise<'applied' | 'unsupported'> {
  const registry = ctx.get('workspaceRegistry') as LaunchEnvironmentRegistry | undefined
  const environments = registry?.environments
  if (registry === undefined || typeof registry.resolveByPath !== 'function' || typeof registry.create !== 'function'
    || environments === undefined || typeof environments.mainDirectory !== 'function'
    || typeof environments.setResources !== 'function') {
    return 'unsupported'
  }
  const main = resolveDirectoryInput(launchDirectory)
  if (main === '') return 'unsupported'
  const workspace = await registry.resolveByPath(main) ?? await registry.create(main)
  let mainDirectory: string
  try {
    mainDirectory = environments.mainDirectory(workspace.defaultEnvironmentId)
  } catch {
    mainDirectory = main
  }
  const resources = [{ kind: 'dir' as const, path: mainDirectory }]
  const seen = new Set<string>([directoryIdentity(mainDirectory)])
  for (const extra of extraDirectories) {
    const path = resolveDirectoryInput(extra)
    if (path === '') continue
    const identity = directoryIdentity(path)
    if (seen.has(identity)) continue
    seen.add(identity)
    resources.push({ kind: 'dir', path })
  }
  await environments.setResources(workspace.defaultEnvironmentId, resources)
  return 'applied'
}

/** Outcome of syncing launch folders and then accounting the startup session. */
export interface LaunchWorkspaceAttachResult {
  /** Folder sync outcome; `skipped` when this call must not touch launch extras. */
  readonly synced: 'skipped' | 'applied' | 'unsupported' | 'failed'
  /** Upstream write error when `synced === 'failed'`. */
  readonly syncError?: string
  /** True when the session is durably accounted by a workspace. */
  readonly attached: boolean
  /** Upstream attach error when `attached === false` because attach threw. */
  readonly attachError?: string
}

/**
 * Sync launch-time folders for the resolved startup directory, then attach the
 * session to its workspace.
 *
 * The sync runs in its own guarded step: a failed folder write must not skip
 * ownership attachment (the session would silently become Ungrouped) or let a
 * stale launch directory overwrite another workspace's folders. Callers pass
 * the resolved startup directory for the first session; a `/new` session omits
 * it and therefore never replays the one-shot launch extras.
 */
export async function attachLaunchWorkspaceSession(
  ctx: Context,
  launch: {
    readonly sessionId: SessionId
    readonly headerCwd?: string
    readonly fallbackCwd: string
    /** Resolved startup directory; `null`/`undefined` skips launch-folder sync. */
    readonly launchDirectory?: string | null
    readonly launchExtras?: readonly string[]
  },
): Promise<LaunchWorkspaceAttachResult> {
  let synced: LaunchWorkspaceAttachResult['synced'] = 'skipped'
  let syncError: string | undefined
  if (launch.launchExtras !== undefined && launch.launchDirectory != null) {
    try {
      synced = await syncWorkspaceEnvironmentForLaunch(ctx, launch.launchDirectory, launch.launchExtras)
    } catch (error) {
      synced = 'failed'
      syncError = error instanceof Error ? error.message : String(error)
    }
  }
  const ownershipCwd = launch.headerCwd ?? launch.launchDirectory ?? launch.fallbackCwd
  try {
    const attached = await attachSessionToWorkspace(ctx, ownershipCwd, launch.sessionId)
    return {
      synced,
      ...(syncError === undefined ? {} : { syncError }),
      attached,
    }
  } catch (error) {
    return {
      synced,
      ...(syncError === undefined ? {} : { syncError }),
      attached: false,
      attachError: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Find or create the Workspace for `cwd`, then durably account `sessionId`.
 *
 * The service is optional for bare/custom compositions. Returning `false`
 * lets those deployments retain their pre-workspace behavior; the shipped
 * profile mounts the same storage/workspace stack as Web and therefore always
 * takes the durable attach path.
 */
export async function attachSessionToWorkspace(
  ctx: Context,
  cwd: string,
  sessionId: SessionId,
): Promise<boolean> {
  const registry = ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined
  if (registry === undefined) return false

  await attachToRegistry(registry, cwd, sessionId)
  return true
}

async function attachToRegistry(registry: WorkspaceRegistry, cwd: string, sessionId: SessionId): Promise<void> {
  // A v3 workspace can own sessions outside its default environment. Honor
  // the ledger before creating a workspace at a resumed session's header cwd.
  const ledger = registry as { resolveBySession?(id: SessionId): unknown }
  if (ledger.resolveBySession?.(sessionId) !== undefined) return
  const workspace = await registry.resolveByPath(cwd) ?? await registry.create(cwd)
  await workspace.attachSession(sessionId)
}

/** Seeded forks own their workspace immediately. A fresh cut first earns
 * ownership when its JSONL writer successfully hands off the first suffix. */
export async function attachForkToWorkspace(ctx: Context, cwd: string, session: Session): Promise<void> {
  const expectRegistry = ctx.get('workspaceRegistry') !== undefined
  let active: WorkspaceLease | undefined
  const deferred = deferFreshWorkspace(session, () => {
    if (active !== undefined) return active
    const offered = ctx.get('workspaceRegistry')
    if (offered === undefined) return undefined
    // Cordis makes strict service lookups inactive before cleanup. Keep the
    // actual injected provider and its storage dependencies alive across the
    // first JSONL append and the ensuing durable registration.
    let registry = offered
    const done = Promise.withResolvers<void>()
    let persisted = false
    let registered = false
    let retiring = false
    let attempt: Promise<boolean> | undefined
    const release = (): void => {
      if (!registered) active = undefined
      done.resolve()
    }
    const attach = (): Promise<boolean> => {
      if (registered) return Promise.resolve(true)
      persisted = true
      return attempt ??= (async () => {
        await ready
        try {
          await attachToRegistry(registry, cwd, session.id)
          registered = true
          return true
        } catch (error) {
          ctx.logger.warn(`dsh-tui: fresh session "${session.id}" workspace registration failed: ${String(error)}`)
          return false
        } finally {
          attempt = undefined
          if (registered || retiring) release()
        }
      })()
    }
    const ready = (async () => {
      try {
        const hold = ctx.inject(['workspaceRegistry'], scope => {
          registry = scope.workspaceRegistry
          scope.effect(() => () => {
            // Strict lookups are already inactive. Finish a persisted fork on
            // its own provider before the domain closes; a failed final attempt
            // also releases the old provider so a replacement can take over.
            retiring = true
            if (persisted && !registered) void attach()
            return done.promise
          }, 'dsh-tui first fork write')
        })
        void done.promise.then(() => hold.dispose()).catch(error => ctx.logger.warn(String(error)))
        await hold
      } catch (error) {
        ctx.logger.warn(`dsh-tui: could not retain the workspace registry: ${String(error)}`)
      }
    })()
    return active = { ready, release, attach }
  }, expectRegistry)
  if (!deferred) await attachSessionToWorkspace(ctx, cwd, session.id)
}
