/**
 * L4-4e structural proof: the channel composes distinct owners, not a
 * replacement monolith.
 *
 * Phase 4a (docs/agent-backend-design.md §3.5) split the one composition root
 * into the backend-neutral core (`channel/core/compose.ts`) and the DSH
 * extensions (`channel/extensions.ts`), with `channel.ts` as the entry that
 * attaches the latter only to a DSH session. The structural regexes below
 * follow that layout: state construction and the feed live in the core, the
 * binding-events owner is composed by the DSH extension, and the one
 * session-batch writer (subscription + projector) is `core/binding-feed.ts`.
 */
import home from './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import type { ChannelRowFacts } from '../src/runtime/channelLaunch.js'
import { compositionSource } from './lib/channel-composition.mjs'

process.on('exit', () => rmSync(home, { recursive: true, force: true }))
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/')) throw new Error(`channel launch loaded ${specifier} from ${context.parentURL}`)
  return next(specifier, context)
} })
const { createChannelLaunch } = await import('../src/runtime/channelLaunch.js')
const { createInitialChannelView } = await import('../src/dsh-adapter/channel/state.js')
const { writeActivityFrames } = await import('../src/activityPrefs.js')

// The first frame uses the launch defaults. The profile can replace its
// entire set of pins after paint, including clearing an individual key.
const rowFacts: ChannelRowFacts = {}
const base = { route: { provider: 'local', model: 'display' }, rowFacts, cwd: home }
assert.equal(createChannelLaunch({ ...base, config: {} }).activityFrames, 'moon8')
assert.ok(writeActivityFrames('dots'))
assert.equal(createChannelLaunch({ ...base, config: {} }).activityFrames, 'dots')
const clearActivity = () => undefined
const launch = createChannelLaunch({
  ...base, settingsNs: 'custom-tui', clearActivity,
  config: { model: 'pin', provider: 'original', preset: 'base', effort: 'low', activityFrames: 'comet', lang: 'en', diffLayout: 'split' },
})
const view = createInitialChannelView(launch, { sessionId: 'first', agentId: 'local', cwdDescription: home, mode: { id: 'default' } })
assert.equal(launch.settingsNs, 'custom-tui')
assert.equal(launch.clearActivity, clearActivity)
assert.deepEqual([view.provider, view.model, view.configuredModel], ['local', 'display', 'pin'])
assert.deepEqual([view.activityFrames, view.configuredActivityFrames, view.configuredLang, view.diffLayout], ['comet', 'comet', 'en', 'split'])
rowFacts.route = { provider: 'late', model: 'adopted' }
rowFacts.config = { provider: 'new-pin', modes: [{ id: 'plan' }], upstreamRetry: false, effort: 'high' }
assert.deepEqual([launch.provider, launch.model], ['late', 'adopted'])
assert.deepEqual([launch.configuredProvider, launch.configuredModel, launch.configuredPreset], ['new-pin', undefined, undefined])
assert.deepEqual([launch.effort, launch.modes, launch.upstreamRetry], ['high', [{ id: 'plan' }], false])
rowFacts.config = { preset: 'reattached' }
assert.deepEqual([launch.configuredPreset, launch.effort, launch.configuredProvider], ['reattached', undefined, undefined])

const read = (path: string): string => readFileSync(new URL(`../src/dsh-adapter/${path}`, import.meta.url), 'utf8')
const entry = read('channel.ts')
const core = read('channel/core/compose.ts')
const extensions = read('channel/extensions.ts')
const root = compositionSource()

// The entry: core + DSH extensions, attached by capability only.
assert.match(entry, /createCoreChannel\(cordisChannelHost\(ctx, [^)]*\), session, options, owner\)/u, 'the entry builds the core against the Cordis host')
assert.match(entry, /attachDshExtensions\(core, ctx, native, options\)/u, 'DSH specialists attach to the core')
assert.match(entry, /session\.capabilities\.native\.dsh/u, 'the DSH extension is chosen by capability')
assert.match(entry, /return core\.start\(\)/u, 'the core starts the composed channel')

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
