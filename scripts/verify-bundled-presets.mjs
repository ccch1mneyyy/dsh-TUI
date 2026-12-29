/** Registry bridge regression, including real Loader/AgentPresetRegistry registration. Run after build. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { settled } from './lib/term-test.mjs'
import { registerBundledPresets } from '../lib/types/dsh-adapter/bundled-presets.js'
import { NativeTools, SessionData } from './lib/dsh-runtime.mjs'
import { agentCapabilityEvidence, resolveAgentCapabilities } from '../lib/types/dsh-adapter/channel/capabilities.js'
import { filterMinimalPresetTools } from '../lib/types/dsh-adapter/presets.js'

const BUNDLED = ['standard', 'chat', 'ptc', 'minimal', 'cordis']

function harness(declared = []) {
  const registrations = []
  const effects = []
  const disposed = []
  const makeContext = baseUrl => ({
    baseUrl,
    get(name) {
      if (name === 'loader') return { entries: () => declared }
      if (name === 'agentPresets') return {
        async register(definition) {
          registrations.push({ definition, baseUrl })
          return async () => { disposed.push(definition.id) }
        },
      }
    },
    extend({ baseUrl: next }) { return makeContext(next) },
    effect(effect) { effects.push(effect()) },
  })
  return { ctx: makeContext(new URL('../cordis.patch.yml', import.meta.url).href), registrations, effects, disposed }
}

assert.equal(await registerBundledPresets({ get: () => ({ list() {} }) }), false,
  'legacy directory discovery remains on its existing path')
const fresh = harness()
assert.equal(await registerBundledPresets(fresh.ctx), true)
assert.deepEqual(fresh.registrations.map(row => row.definition.id), BUNDLED)
const chat = fresh.registrations.find(row => row.definition.id === 'chat')
const config = chat.definition.plugins.find(row => row.id === 'tool-registry-native').config
const entries = ['web_search', 'web_fetch', 'ask_user_question', 'session_search', 'create_worktree'].map(name => ({ name }))
let tools
NativeTools.apply({ tools: { setRoot(root) { tools = root } } }, config)
tools.include({ get: name => entries.find(tool => tool.name === name), getAll: () => entries })
const agent = { session: { header: { agentPreset: 'chat' }, events: [] } }
assert.deepEqual(tools.getAll(agent).map(tool => tool.name), ['web_search', 'web_fetch'])
const evidence = agentCapabilityEvidence({ get: key => key === 'tools' ? tools : undefined }, agent)
assert.equal(resolveAgentCapabilities(evidence).questionTool, false, 'Chat does not advertise the host questionnaire')
const prompt = { sections: [{ name: 'tool:session-query' }, { name: 'persona' }] }
assert.deepEqual(filterMinimalPresetTools(prompt, 'chat', !evidence.toolPresent('session_search')).sections, [{ name: 'persona' }])
assert.equal(filterMinimalPresetTools(prompt, 'chat', false), prompt, 'a custom root may offer session search')
for (const id of ['minimal', 'chat']) {
  const group = fresh.registrations.find(row => row.definition.id === id).definition.plugins.find(row => row.id === 'compaction')
  assert.ok(group.config.some(row => row.id === 'compaction-basic'), id)
  assert.ok(group.config.some(row => row.id === 'command-compact'), id)
}
const standard = fresh.registrations[0]
assert.match(standard.baseUrl, /standard\.patch\.yml$/u)
assert.equal(typeof standard.definition.plugins.find(row => row.id === 'tool-bash').disabled.__jsExpr, 'string',
  'platform expressions must remain unevaluated for the upstream Loader')
for (const dispose of fresh.effects) await dispose()
assert.deepEqual(fresh.disposed, BUNDLED)

const mixed = harness(BUNDLED.map(id => ({
  disabled: false, options: { name: '@deepseek-ai/dsh-agent-preset', config: { id } },
})))
assert.equal(await registerBundledPresets(mixed.ctx), true)
assert.deepEqual(mixed.registrations, [], 'profile declarations own their seats before activation completes')
// An older web-app need not export Chat. The other four seats are owned
// by this profile, so discovering the missing declaration is the only I/O.
const oldRoot = mkdtempSync(join(tmpdir(), 'dsh-tui-old-presets-'))
try {
  const web = join(oldRoot, 'node_modules', '@deepseek-ai', 'dsh-web-app')
  mkdirSync(web, { recursive: true })
  writeFileSync(join(web, 'package.json'), JSON.stringify({ exports: {} }))
  const older = harness(BUNDLED.filter(id => id !== 'chat').map(id => ({
    disabled: false, options: { name: '@deepseek-ai/dsh-agent-preset', config: { id } },
  })))
  older.ctx.baseUrl = pathToFileURL(join(oldRoot, 'cordis.patch.yml')).href
  assert.equal(await registerBundledPresets(older.ctx, { priorityId: 'chat', deferRest: true }), true)
  assert.deepEqual(older.registrations, [], 'a missing optional preset must not block legacy startup')
} finally {
  rmSync(oldRoot, { recursive: true, force: true })
}

const disabled = harness([{ disabled: true, options: { name: '@deepseek-ai/dsh-agent-preset', config: { id: 'standard' } } }])
await registerBundledPresets(disabled.ctx)
assert.equal(disabled.registrations.length, BUNDLED.length)
// Agent Teams leaves the presets alone: per-agent restrictions (or the legacy
// assembly filter) choose one delegation surface, including for joined sessions
// when the bundle is toggled at run time.
const team = harness([{ disabled: false, options: { name: '@deepseek-ai/dsh-experimental-tool-agent-team' } }])
await registerBundledPresets(team.ctx)
assert.deepEqual(team.registrations.map(row => row.definition), fresh.registrations.map(row => row.definition),
  'an enabled team tool row must not rewrite the registered presets')
// A real Cordis dependency appears after the TUI's registration attempt.
const delayed = new Context()
const delayedRegistrations = []
const delayedDisposals = []
try {
  delayed.baseUrl = new URL('../cordis.patch.yml', import.meta.url).href
  await registerBundledPresets(delayed)
  assert.equal(delayedRegistrations.length, 0)
  await delayed.plugin(ctx => {
    ctx.provide('agentPresets', {
      async register(definition) {
        delayedRegistrations.push(definition.id)
        return async () => { delayedDisposals.push(definition.id) }
      },
    })
  })
  assert.ok(await settled(() => delayedRegistrations.length === BUNDLED.length), 'late registry must receive all bundled presets')
} finally {
  await delayed.fiber.dispose()
}
assert.deepEqual(delayedDisposals.sort(), [...BUNDLED].sort())

// Register the real upstream preset patches into a real Loader +
// AgentPresetRegistry instance, verify readable documents, and confirm child
// fiber disposal unregisters every bundled preset cleanly.
const runtime = new Context()
try {
  runtime.baseUrl = new URL('../cordis.patch.yml', import.meta.url).href
  await runtime.plugin(Loader)
  if (SessionData !== undefined) await runtime.plugin(SessionData)
  await runtime.plugin(SessionProjectionRegistry)
  await runtime.plugin(AgentRegistry)
  await runtime.plugin(AgentPresetRegistry, { default: 'standard' })
  const fiber = runtime.plugin(async child => {
    assert.equal(await registerBundledPresets(child), true)
  })
  await fiber
  const listed = await runtime.agentPresets.list()
  assert.deepEqual(listed.map(preset => preset.id), BUNDLED)
  for (const id of BUNDLED) {
    const doc = await runtime.agentPresets.readDocument(id)
    assert.equal(doc.agentPreset, id)
    assert.ok(typeof doc.content === 'string' && doc.content.length > 0, `${id} document is readable`)
  }
  await fiber.dispose()
  assert.deepEqual(await runtime.agentPresets.list(), [], 'disposing the registering fiber unregisters all bundled presets')
} finally {
  await runtime.fiber.dispose()
}
console.log('bundled presets OK (official definitions, expressions, ownership, late registry, real registry, disposal)')
