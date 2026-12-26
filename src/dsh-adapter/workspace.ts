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
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { deferFreshWorkspace, type WorkspaceLease } from './fresh-agent.js'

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
