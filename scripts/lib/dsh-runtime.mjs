/**
 * The in-process DSH pieces the composition gates mount, read from the
 * installed dev tree. From 0.2.3 (published as 0.3.0-alpha.1)
 * `@deepseek-ai/dsh-session` is a library: the `ctx.sessions` plugin and the
 * `Session` class live in `@deepseek-ai/dsh-session-store`, AgentLoop needs a
 * `ctx.sessionData` provider, the native tool executor became the native root
 * tool registry, and AgentLoop rejects an `agents` key. Older trees load their
 * own names, so a gate reads one set of bindings on either line.
 */
const library = await import('@deepseek-ai/dsh-session')

/** Whether the installed `dsh-session` is still the 0.2.2 plugin package. */
export const LEGACY_SESSION_PACKAGE = typeof library.default === 'function'

const store = LEGACY_SESSION_PACKAGE ? library : await import('@deepseek-ai/dsh-session-store')

/** The `ctx.sessions` plugin. */
export const SessionStore = store.default
/** The Session class (`Session.create` up to 0.2.2, `Session.fromData` after). */
export const Session = store.Session
export const { SessionId } = library

/**
 * The `ctx.sessionData` provider to mount right after {@link SessionStore}; it
 * stores through `ctx.sessionPersistence` when one is mounted. Absent (and not
 * needed) on 0.2.2.
 */
export const SessionData = LEGACY_SESSION_PACKAGE
  ? undefined
  : (await import('@deepseek-ai/dsh-session-data-persisted')).default

/** The native tool root: `dsh-tool-registry-native`, `dsh-tool-executor-native` up to 0.2.2. */
export const NativeTools = LEGACY_SESSION_PACKAGE
  ? await import('@deepseek-ai/dsh-tool-executor-native')
  : await import('@deepseek-ai/dsh-tool-registry-native')

/** AgentLoop's config: 0.2.3-alpha.4 rejects any `agents` key, even an empty one. */
export const AGENT_LOOP_CONFIG = LEGACY_SESSION_PACKAGE ? { agents: [] } : {}

/**
 * The session layer in mount order: the store, then its data provider.
 * @returns plugins to pass to `ctx.plugin` one by one.
 */
export function sessionLayer() {
  return SessionData === undefined ? [SessionStore] : [SessionStore, SessionData]
}

const dataLibrary = LEGACY_SESSION_PACKAGE ? undefined : await import('@deepseek-ai/dsh-session-data')
const ArraySessionData = dataLibrary?.ArraySessionData

/**
 * The `sessionData` service detached fixtures bind: the real state registry
 * (`requestHeader()` and friends fold through it), in-memory creation, no
 * stored Session to open.
 */
const detachedService = dataLibrary === undefined ? undefined : await (async () => {
  const { Context } = await import('@deepseek-ai/cordis')
  class DetachedSessionDataService extends dataLibrary.SessionDataService {
    async createData(header, options) {
      const log = library.checkSessionLog(header.id, header, options.seed ?? [], options.inheritedEventCount, 'snapshot')
      return new ArraySessionData(log, this)
    }

    async open(id) {
      throw new Error(`detached Session data cannot open the stored Session "${id}"`)
    }
  }
  return new DetachedSessionDataService(new Context())
})()

/**
 * A detached Session over array data (no provider, no storage), as
 * `Session.create(id, seed, header, inheritedEventCount)` built it up to 0.2.2.
 * From 0.2.3 construction appends what the store appended there: the
 * `session/end-seed` marker after a non-empty unseeded seed, the inherited
 * marker at a fork's cut.
 * @param {import('@deepseek-ai/dsh-session').SessionId} id
 * @param {readonly import('@deepseek-ai/dsh-session').SessionEvent[]} [seed]
 * @param {import('@deepseek-ai/dsh-session').SessionHeader} [header]
 * @param {number} [inheritedEventCount]
 * @param {object} [service] - the `sessionData` service to bind (0.2.3+), e.g. a composition's, so its registered
 *   projections fold over this Session; the detached in-memory service otherwise.
 * @returns {import('@deepseek-ai/dsh-session').Session}
 */
export function createSession(id, seed, header, inheritedEventCount, service) {
  if (ArraySessionData === undefined) return Session.create(id, seed, header, inheritedEventCount)
  const log = library.checkSessionLog(id, header ?? library.buildSessionHeader(id), seed ?? [], inheritedEventCount, 'snapshot')
  return Session.fromData(new ArraySessionData(log, service ?? detachedService), { mode: 'create' })
}

/**
 * A detached Session restored from a stored log, as `Session.fromRestore`
 * built it up to 0.2.2. From 0.2.3 a restore appends the resume marker unless
 * the log already ends in one.
 * @param {import('@deepseek-ai/dsh-session').SessionId} id
 * @param {readonly import('@deepseek-ai/dsh-session').SessionEvent[]} events
 * @param {import('@deepseek-ai/dsh-session').SessionHeader} header
 * @param {number} inheritedEventCount
 * @param {'owned' | 'shared-frozen'} eventState
 * @returns {import('@deepseek-ai/dsh-session').Session}
 */
export function restoreSession(id, events, header, inheritedEventCount, eventState) {
  if (ArraySessionData === undefined) return Session.fromRestore(id, events, header, inheritedEventCount, eventState)
  const log = library.checkSessionLog(id, header, events, inheritedEventCount, eventState)
  return Session.fromData(new ArraySessionData(log, detachedService), { mode: 'restore' })
}

/** The header `Session.create(id)` gave a fresh Session, for fixtures that spread it. */
export function freshHeader(id) {
  return createSession(id).header
}
