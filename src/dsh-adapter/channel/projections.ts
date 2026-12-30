/** Host projections live across channel rebinds; each store owns its feed. */
import type { Context } from '@deepseek-ai/cordis'
import { createActivityStore } from '../activity-store.js'
import { createContextOccupancyStore } from '../context-occupancy.js'
import { createExecutionHostStore } from '../execution-host.js'
import { createTeamRosterStore } from '../team-roster.js'
import { createTimelineStore } from '../timeline.js'
import type { ChannelLaunchOptions } from './state.js'

export function createChannelProjections(ctx: Context, config: Pick<ChannelLaunchOptions, 'activity'>) {
  // Only the working line opts out of its feed and tick. The meter also
  // supplies the footer and context warnings when the bar is hidden.
  const activityStore = createActivityStore(ctx, config.activity !== false)
  const contextPressure = createContextOccupancyStore(ctx)
  const team = createTeamRosterStore(ctx)
  // A resumed session needs a baseline before the next projection change.
  // Backend-authored lines and the DSH feed share Chat's one read side.
  const ports = {
    seedActivity: session => activityStore.seed(session),
    publishActivity: (sessionId, view) => activityStore.update(sessionId, view),
    clearActivity: sessionId => activityStore.clear(sessionId),
    contextPressure,
    seedContextOccupancy: session => contextPressure.seed(session),
    team,
    seedTeam: session => team.seed(session),
    timeline: createTimelineStore(ctx),
    executionHost: createExecutionHostStore(ctx),
  } satisfies Partial<ChannelLaunchOptions>
  return { activityStore, ports }
}
