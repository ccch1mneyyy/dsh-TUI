/**
 * L4-4e structural proof: the channel composes distinct owners, not a
 * replacement monolith.
 *
 * Phase 4a (docs/agent-backend-design.md §3.5) split the one composition root
 * into the backend-neutral core (`channel/core/compose.ts`) and the DSH
 * extensions (`channel/extensions.ts`). Both entry paths now use the same
 * runtime transaction: state construction and the feed live in the core, the
 * binding-events owner is composed by the DSH extension, and the one
 * session-batch writer (subscription + projector) is `core/binding-feed.ts`.
 */
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { ChannelHost } from '../src/dsh-adapter/channel/channel-host.js'
import type { ChannelStartup } from '../src/dsh-adapter/channel/state.js'
import home from './lib/fake-home.mjs'
import { compositionSource } from './lib/channel-composition.mjs'

process.on('exit', () => rmSync(home, { recursive: true, force: true }))
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/') || /\/(?:cordis-host|extensions)\.js$/u.test(specifier)) {
    throw new Error(`channel core loaded a host dependency: ${specifier} from ${context.parentURL}`)
  }
  return next(specifier, context)
} })
// No Cordis, SDK, profile or real CLI: exercise the actual channel, including
// the input pipeline and release of a session delivered after first paint.
const { createSessionChannel } = await import('../src/runtime/channel.js')
const { createStartingSession } = await import('../src/agent/starting-session.js')
const session = createStartingSession('local', home)
const startup = Promise.withResolvers<ChannelStartup>()
const steps: string[] = []
const host = {
  get: () => undefined,
  logger: { warn: (message: string) => { throw new Error(message) } },
  resolveServices: () => ({ workspaceService: { describe: () => ({}) }, currentGrantStore: () => ({}) }),
  createSettingsHosts: () => ({}),
  createUserMessage: ({ content }: { content: unknown }) => ({ id: 'local-id', content }),
  dispatchDecision: async () => undefined,
  installDecisionGuard: () => { steps.push('guard') },
  markDecisionDispatchTopology: () => () => { steps.push('release') },
} as unknown as ChannelHost
const channel = createSessionChannel(host, session, {
  model: 'local', provider: 'local', cwd: home, startup: startup.promise,
  publishActivity: () => undefined,
  clearActivity: id => { steps.push(`clear:${id}`) },
})
try {
  assert.equal(channel.ready, false)
  startup.resolve({ session: {
    ...session, status: 'idle', ref: { backendId: 'local', sessionId: 'first' },
    capabilities: { native: {}, workingActivity: { subscribe() {
      steps.push('subscribe')
      return () => { steps.push('unsubscribe') }
    } } },
    async submit(input) { steps.push(`${input.clientMessageId}:${input.text}`); return { accepted: true } },
    async dispose() { steps.push('dispose') },
  }, history: [] })
  await nextTurn()
  assert.ok(channel.ready)
  channel.submit('hello')
  await nextTurn()
  assert.deepEqual(steps, ['guard', 'subscribe', 'local-id:hello'])
} finally {
  channel.releaseContributions()
}
await nextTurn()
assert.deepEqual(steps.slice(3).sort(), ['clear:first', 'dispose', 'release', 'unsubscribe'])

const read = (path: string): string => readFileSync(new URL(`../src/dsh-adapter/${path}`, import.meta.url), 'utf8')
const entry = read('channel/entry.ts')
const runtime = read('../runtime/channel.ts')
const core = read('channel/core/compose.ts')
const extensions = read('channel/extensions.ts')
const root = compositionSource()

// Both paths share the same transaction; the plugin must not import the eager facade.
const plugin = read('plugin.ts')
assert.match(plugin, /createChannelEntry\(\)/u)
assert.match(read('channel.ts'), /createChannelEntry\(attachDshExtensions\)/u)
assert.doesNotMatch(plugin + read('channel.ts'), /createCoreChannel\(|createChannelOwner\(/u)
assert.doesNotMatch(plugin, /from '\.\/channel(?:\/extensions)?\.js'/u)
assert.match(entry, /createSessionChannel\(host, /u)
assert.match(entry, /session\.capabilities\.native\.dsh/u)
assert.match(runtime, /createCoreChannel\(host, /u)
assert.match(runtime, /return core\.start\(\)/u)

// The core: state construction and the feed are delegated owners.
assert.match(core, /from '\.\.\/state\.js'/u, 'the core composes ../state.js')
assert.match(core, /createInitialChannelView\(options/u, 'state construction is delegated')
assert.match(core, /createBindingFeed\(ctx, \{/u, 'the feed owns subscription routing')
assert.match(core, /releaseContributions\(\)[\s\S]*?owner\.dispose\(\)/u, 'explicit release revokes the channel owner')

// The DSH extension composes the binding-events owner and installs its hooks.
assert.match(extensions, /from '\.\/binding-events\.js'/u, 'the DSH extension composes ./binding-events.js')
assert.match(extensions, /createBindingEvents\(ctx, \{/u, 'binding events own the DSH listeners')
assert.match(extensions, /bindingEvents\.hooks/u, 'the DSH listeners run inside the core bind')

// Across every composition root: no activity sidecar, no direct routing.
assert.doesNotMatch(root, /new ActivityTracker\(/u, 'root does not own an activity tracker')
assert.doesNotMatch(root, /setInterval\(/u, 'root does not own activity ticks')
assert.doesNotMatch(root, /on\('session\/event'/u, 'root does not directly route session events')
// The activity line is the plugin's business now (see verify-activity-ownership):
// no sidecar module, no event forwarding, no per-channel tracker to clean up.
assert.doesNotMatch(root, /createChannelActivity/u, 'root does not mount an activity sidecar')

// The one session-batch writer path.
const feed = read('channel/core/binding-feed.ts')
const events = read('channel/binding-events.ts')
assert.match(feed, /binding\.subscribe/u, 'binding owns incremental subscription teardown')
assert.match(feed, /binding\.isCurrent\(capture\)/u, 'retained callbacks are generation/owner-revocation safe')
// Phase 1 (agent-backend): the binding holds an AgentSession, and the router
// subscribes to that captured session instead of filtering raw DSH events.
assert.match(feed, /const session = capture\.session/u, 'retained callbacks capture their original session identity')
assert.doesNotMatch(feed + events, /disposeClaimed|disposeDiscarded|disposeStart|disposeEnd/u, 'router registers every disposer exactly once')
assert.match(feed, /session\.subscribe\(/u, 'the router follows the bound session')
assert.match(feed, /projector\.apply\(/u, 'only router sends main events to projector')
assert.doesNotMatch(events, /projector\.apply\(/u, 'the DSH listeners never write the transcript')

console.log('verify-channel-composition: OK')
