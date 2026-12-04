/**
 * Workspace-ledger integration shared by every TUI session entry path.
 *
 * A Session header's cwd is only a membership prerequisite. Web grouping is
 * owned by the durable WorkspaceRegistry account, so a newly created Session
 * must be attached after `agents.create()` succeeds. Resuming also attaches
 * idempotently, which migrates sessions written by older TUI versions.
 *
 * @module @deepseek-harness-tui/dsh-tui/workspace
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import { deferFreshWorkspace } from './fresh-agent.js'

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
  const workspace = await registry.resolveByPath(cwd) ?? await registry.create(cwd)
  await workspace.attachSession(sessionId)
}

/** Seeded forks own their workspace immediately. A fresh cut first earns
 * ownership when its JSONL writer successfully hands off the first suffix. */
export async function attachForkToWorkspace(ctx: Context, cwd: string, session: Session): Promise<void> {
  const deferred = deferFreshWorkspace(session, () => {
    const offered = ctx.get('workspaceRegistry')
    if (offered === undefined) return undefined
    // Cordis makes strict service lookups inactive before cleanup. Keep the
    // actual injected provider and its storage dependencies alive across the
    // first JSONL append and the ensuing durable registration.
    let registry = offered
    const done = Promise.withResolvers<void>()
    const ready = (async () => {
      try {
        const hold = ctx.inject(['workspaceRegistry'], scope => {
          registry = scope.workspaceRegistry
          scope.effect(() => () => done.promise, 'dsh-tui first fork write')
        })
        void done.promise.then(() => hold.dispose()).catch(error => ctx.logger.warn(String(error)))
        await hold
      } catch (error) {
        ctx.logger.warn(`dsh-tui: could not retain the workspace registry: ${String(error)}`)
      }
    })()
    return {
      ready,
      release: done.resolve,
      async attach() {
        await ready
        try { await attachToRegistry(registry, cwd, session.id) }
        catch (error) { ctx.logger.warn(`dsh-tui: fresh session "${session.id}" workspace registration failed: ${String(error)}`) }
      },
    }
  })
  if (!deferred) await attachSessionToWorkspace(ctx, cwd, session.id)
}
