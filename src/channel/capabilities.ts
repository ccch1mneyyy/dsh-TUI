/**
 * The UI's capability snapshot of a bound session (`ChannelUi.backendCapabilities`):
 * plain readonly data derived once per binding from the session's typed
 * capabilities. The composition root says whether the session is a DSH
 * session (only the DSH directory may look at `native.dsh`); a DSH session
 * supports everything the TUI offers today, any other session exactly what
 * its capabilities declare.
 */
import type { ChannelCapabilities } from '../adapter/ports/channel-view.js'
import type { SessionCapabilities } from '../agent/capabilities.js'
import { supportedLocalCommandNames } from '../commands.js'

/** Build the snapshot for one bound session. */
export function channelCapabilities(input: {
  readonly backendId: string
  readonly backendLabel: string
  readonly capabilities: SessionCapabilities
  /** The session carries the DSH specialists' escape hatch. */
  readonly dsh: boolean
  /** The channel can reopen this backend's persisted sessions (its catalog
   *  and `open` are wired); DSH sessions always can. */
  readonly resume?: boolean
  /** The backend catalog's optional, non-destructive removal semantics. */
  readonly deleteAction?: 'archive'
  /** Input concurrency reported by the bound session (`'serial'` disables
   *  mid-turn steer and enables synchronous channel-side pending retraction). */
  readonly inputConcurrency?: 'concurrent' | 'serial'
}): ChannelCapabilities {
  const caps = input.capabilities
  const flags = {
    permissions: input.dsh || caps.permissions !== undefined,
    models: input.dsh || caps.models !== undefined,
    effort: input.dsh || caps.effort !== undefined,
    modes: input.dsh || caps.modes !== undefined,
    compact: input.dsh || caps.compact !== undefined,
    init: input.dsh || caps.init !== undefined,
    rewind: input.dsh || caps.rewind !== undefined,
    fork: input.dsh || caps.fork !== undefined,
    // Resume is a backend-level act (re-open a persisted session): the
    // channel offers it when the backend's catalog and `open` are wired.
    resume: input.dsh || input.resume === true,
    subagents: input.dsh || caps.subagents !== undefined,
    tasks: input.dsh || caps.tasks !== undefined,
    mcp: input.dsh || caps.mcp !== undefined,
    context: input.dsh || caps.context !== undefined,
    login: input.dsh || caps.auth !== undefined,
    sideQuery: input.dsh || caps.sideQuery !== undefined,
    rename: input.dsh || caps.rename !== undefined,
    color: input.dsh || caps.color !== undefined,
    // The only flag without the dsh shortcut: /channel manages the Claude
    // backend's own channels.json, which a DSH session does not have, so the
    // command must not appear there even though dsh sessions list every
    // built-in.
    channels: caps.channels !== undefined,
    // DSH serves /goal through its registry row; another backend through
    // the typed `goals` capability (BACKEND_GOAL_COMMAND below).
    goals: input.dsh || caps.goals !== undefined,
  }
  return Object.freeze({
    backendId: input.backendId,
    backendLabel: input.backendLabel,
    modelRoutes: input.dsh ? 'providers' : 'backend',
    ...(input.dsh || input.deleteAction === undefined ? {} : { deleteAction: input.deleteAction }),
    commands: Object.freeze([
      ...supportedLocalCommandNames({ dsh: input.dsh, has: capability => flags[capability] }),
      // The typed `modes` capability is its own permission roster: a
      // non-DSH session that declares it serves /permission through the
      // channel's backendModes host. DSH keeps its registry-row
      // command (dsh sessions take the every-builtin branch above).
      ...(input.dsh || caps.modes === undefined ? [] : ['permission']),
      // The typed `channels` capability rides the same way: /channel is
      // the backend's own profile manager (BACKEND_CHANNEL_COMMAND), never
      // offered on a session that does not declare it (DSH included).
      ...(input.dsh || caps.channels === undefined ? [] : ['channel']),
      // The typed `goals` capability serves /goal the same way
      // (BACKEND_GOAL_COMMAND); DSH keeps its registry-row command.
      ...(input.dsh || caps.goals === undefined ? [] : ['goal']),
    ]),
    retractPending: caps.pendingRetraction !== undefined || (!input.dsh && input.inputConcurrency === 'serial'),
    steer: input.dsh || input.inputConcurrency !== 'serial',
    ...flags,
  })
}
