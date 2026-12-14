/** Channel model labels follow the opened connection, with live same-route edits. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentSession } from '../../src/agent/session.js'
import { claudeBackend } from '../../src/backends/claude/backend.js'
import { fileClaudeChannels } from '../../src/backends/claude/channels.js'
import { useClaudeSdkModule } from '../../src/backends/claude/sdk.js'
import { fakeClaudeSdk } from './claude-fake-sdk.js'

/** Run last: this fixture installs its fake through the host SDK module seam. */
export async function verifyClaudeChannelRoute(): Promise<number> {
  let checks = 0
  const equal = (actual: unknown, expected: unknown, label: string): void => { assert.deepEqual(actual, expected, label); checks += 1 }
  const root = mkdtempSync(join(tmpdir(), 'verify-claude-route-'))
  const dataDir = join(root, 'data')
  const configDir = join(root, 'config')
  mkdirSync(dataDir)
  mkdirSync(configDir)
  const model = 'claude-opus-route-fixture'
  const rows = [{ value: model, resolvedModel: model, displayName: 'Fixture Opus', description: '' }]
  const fake = fakeClaudeSdk(() => ({ capabilities: [], model, models: rows }), {
    supportedModels: () => rows,
    setModel: () => undefined,
  })
  let afterCapture: (() => void) | undefined
  const fixtureKey = Symbol.for('dsh-tui.verify-claude-channel-route.sdk')
  Reflect.set(globalThis, fixtureKey, {
    query: fake.sdk.query,
    resolveSettings: async () => { afterCapture?.(); return { effective: {} } },
  })
  useClaudeSdkModule(`data:text/javascript,${encodeURIComponent(`
    const fixture = globalThis[Symbol.for('dsh-tui.verify-claude-channel-route.sdk')]
    export const query = fixture.query
    export const resolveSettings = fixture.resolveSettings
    export const filterEscalatingDefaultMode = result => result.effective
  `)}`, '0.0.0-fixture')
  const savedEnv = new Map(['CLAUDE_CODE_EXECUTABLE', 'CLAUDE_CONFIG_DIR', 'DSH_HOME', 'DSH_TUI_CLAUDE_PERMISSION_MODE'].map(key => [key, process.env[key]]))
  process.env.CLAUDE_CODE_EXECUTABLE = process.execPath
  process.env.CLAUDE_CONFIG_DIR = configDir
  process.env.DSH_HOME = join(root, 'credentials')
  process.env.DSH_TUI_CLAUDE_PERMISSION_MODE = 'default'
  const store = fileClaudeChannels(dataDir)
  const a = { id: 'a', name: 'A', baseUrl: 'https://a.example/api', env: { ANTHROPIC_AUTH_TOKEN: 'synthetic-a-token' }, models: { [model]: 'model-at-a' } }
  const b = { id: 'b', name: 'B', baseUrl: 'https://b.example/api', env: { ANTHROPIC_AUTH_TOKEN: 'synthetic-b-token' }, models: { [model]: 'model-at-b' } }
  store.save(a)
  store.save(b)
  store.setActive('a')
  writeFileSync(join(dataDir, 'prefs.json'), JSON.stringify({ model }))
  const sessions: AgentSession[] = []
  const open = async (): Promise<AgentSession> => {
    const session = await claudeBackend.open({ kind: 'create', cwd: root }, { cwd: root, dataDir, locale: () => 'en', debug() {}, warn() {} })
    sessions.push(session)
    return session
  }
  const label = async (session: AgentSession): Promise<string | undefined> => (await session.capabilities.models!.list())[0]?.label
  try {
    const session = await open()
    equal(fake.queries[0]!.options.env?.ANTHROPIC_BASE_URL, a.baseUrl, 'open pins the A endpoint')
    equal(fake.queries[0]!.options.model, model, 'open passes the requested SDK model, not the display mapping')
    equal(session.capabilities.models!.display!(), 'model-at-a', 'open displays A metadata')
    store.save({ ...a, models: { [model]: 'a-edited' } })
    equal([session.capabilities.models!.display!(), await label(session)], ['a-edited', 'a-edited'], 'same-connection edits refresh the footer and picker')
    store.setActive('b')
    equal([session.capabilities.models!.display!(), await label(session)], ['a-edited', 'a-edited'], 'a different active connection cannot relabel the A session')
    await session.capabilities.models!.set({ model })
    equal(fake.queries[0]!.calls.filter(call => call.method === 'setModel').map(call => call.args[0]), [model], 'model selection still sends the SDK row value')
    equal(session.capabilities.models!.current(), { model }, 'current remains the SDK model identity')
    await session.capabilities.auth!.reconnect!()
    equal([fake.queries.at(-1)!.options.env?.ANTHROPIC_BASE_URL, session.capabilities.models!.display!()], [a.baseUrl, 'a-edited'], 'reconnect keeps the route and its model metadata together')

    store.save({ ...a, models: { [model]: 'a-edited-while-inactive' } })
    equal(session.capabilities.models!.display!(), 'a-edited-while-inactive', 'the original same-connection profile stays editable while another route is active')
    const alias = { ...a, id: 'a-alias', name: 'A mapping', models: { [model]: 'a-alias-label' } }
    store.save(alias)
    store.setActive(alias.id)
    equal([session.capabilities.models!.display!(), await label(session)], ['a-alias-label', 'a-alias-label'], 'another profile on the same connection still refreshes immediately')
    store.setActive('b')
    store.save({ ...alias, baseUrl: 'https://changed.example/api', models: { [model]: 'wrong-route-label' } })
    equal(session.capabilities.models!.display!(), 'a-alias-label', 'editing the selected metadata source into another route keeps the last compatible mapping')
    store.remove(alias.id)
    equal(session.capabilities.models!.display!(), 'a-alias-label', 'removing that profile cannot relabel the still-open route')

    const next = await open()
    equal([fake.queries.at(-1)!.options.env?.ANTHROPIC_BASE_URL, next.capabilities.models!.display!()], [b.baseUrl, 'model-at-b'], 'a new session uses the newly active B connection and mapping')
    store.setActive('a')
    afterCapture = () => { afterCapture = undefined; store.setActive('b') }
    const raced = await open()
    equal([fake.queries.at(-1)!.options.env?.ANTHROPIC_BASE_URL, raced.capabilities.models!.display!()], [a.baseUrl, 'a-edited-while-inactive'], 'a settings await cannot pair the captured A route with later B metadata')

    store.save({ id: 'map-a', name: 'Map A', models: { [model]: 'map-a-label' } })
    store.save({ id: 'map-b', name: 'Map B', tiers: { opus: 'map-b-label' } })
    store.setActive('map-a')
    const account = await open()
    store.setActive('map-b')
    equal([account.capabilities.models!.display!(), await label(account)], ['map-b-label', 'map-b-label'], 'mapping-only profiles still switch in place without a channel connection')
    store.save({ id: 'map-b', name: 'Map B', tiers: { opus: 'map-b-edited' } })
    equal(account.capabilities.models!.display!(), 'map-b-edited', 'mapping-only tier edits remain live')
    return checks
  } finally {
    for (const session of sessions) await session.dispose()
    Reflect.deleteProperty(globalThis, fixtureKey)
    for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    rmSync(root, { recursive: true, force: true })
  }
}
