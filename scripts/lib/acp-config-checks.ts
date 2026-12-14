/** Configuration snapshots over a real child-process transport; no real agent. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'
import { AcpConfig } from '../../src/backends/acp/config.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const scenario = process.env.ACP_CONFIG_SCENARIO
const traceFile = process.env.ACP_CONFIG_TRACE
const rl = require('node:readline').createInterface({ input: process.stdin })
const wire = m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'
const send = m => process.stdout.write(wire(m))
const update = value => send({ method: 'session/update', params: { sessionId: 'configured', update: value } })
let nextWire
const ordered = (response, configOptions) => {
  const notification = { method: 'session/update', params: { sessionId: 'configured', update: { sessionUpdate: 'config_option_update', configOptions } } }
  const messages = scenario.endsWith('before') ? [notification, response] : [response, notification]
  const finished = { method: 'session/update', params: { sessionId: 'configured', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'order-done' }] } } }
  if (scenario.includes('-split-')) {
    // Wait for a client response: the first segment was processed before the next is sent.
    nextWire = wire(messages[1]) + wire(finished)
    process.stdout.write(wire(messages[0]) + wire({ id: 1000, method: '_config_order_barrier', params: {} }))
  } else {
    // One write batches both complete NDJSON messages, without a scheduling gap.
    process.stdout.write(messages.map(wire).join('') + wire(finished))
  }
}
const choice = (value, name = value) => ({ value, name })
const select = (id, category, currentValue, options) => ({ id, name: id, type: 'select', category, currentValue, options })
const initial = () => [
  select('policy/opaque', 'mode', 'review', [{ value: 'review', name: 'Review', description: 'Read first' }, choice('edit', 'Edit')]),
  select('budget/opaque', 'thought_level', 'small', [
    { group: 'normal', name: 'Normal', options: [choice('small', 'Small')] },
    { group: 'extra', name: 'Extra', options: [choice('deep', 'Deep')] },
  ]),
  select('engine/opaque', 'model', 'one', [{ group: 'available', name: 'Available', options: [choice('one', 'First'), choice('two', 'Second')] }]),
  select('second-budget', 'thought_level', 'ignored', [choice('ignored')]),
]
const legacy = {
  modes: { currentModeId: 'legacy', availableModes: [{ id: 'legacy', name: 'Legacy' }, { id: 'legacy-next', name: 'Next' }] },
  models: { currentModelId: 'legacy-model', availableModels: [{ modelId: 'legacy-model', name: 'Old model' }] },
}
let options = initial()
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) {
    if (m.id !== 1000 || m.error?.code !== -32601) process.exit(1)
    process.stdout.write(nextWire)
    nextWire = undefined
    return
  }
  const p = m.params
  fs.appendFileSync(traceFile, JSON.stringify({ method: m.method, params: p }) + '\n')
  const reply = result => send({ id: m.id, result })
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
    case 'session/new': {
      const config = scenario === 'late' ? {} : scenario === 'null' ? { configOptions: null } : { configOptions: scenario === 'empty' ? [] : options }
      if (scenario.startsWith('order-new')) {
        const notified = scenario.endsWith('remove') ? [] : initial().map(option => option.category === 'mode' ? { ...option, currentValue: 'edit' } : option)
        return ordered({ id: m.id, result: { sessionId: 'configured', ...legacy, ...config } }, notified)
      }
      return reply({ sessionId: 'configured', ...legacy, ...config })
    }
    case 'session/load': {
      if (scenario.startsWith('order-load')) {
        const notified = initial().map(option => option.category === 'mode' ? { ...option, currentValue: 'edit' } : option)
        return ordered({ id: m.id, result: { ...legacy, configOptions: options } }, notified)
      }
      const old = initial().map(option => option.category === 'mode' ? { ...option, currentValue: 'edit' } : option)
      update({ sessionUpdate: 'config_option_update', configOptions: old })
      return reply({ ...legacy, configOptions: options })
    }
    case 'session/set_mode': return reply({})
    case 'session/set_model': return reply({})
    case 'session/set_config_option': {
      if (scenario === 'error') return send({ id: m.id, error: { code: -32602, message: 'configuration denied' } })
      if (scenario === 'malformed-response') return reply({})
      options = options.map(option => option.id === p.configId ? { ...option, currentValue: p.value } : option)
      if (p.configId === 'engine/opaque') options = options.filter(option => option.category !== 'thought_level').concat([
        select('new-budget', 'thought_level', 'medium-new', [choice('medium-new', 'Medium new'), choice('large-new', 'Large new')]),
      ])
      if (scenario.startsWith('order-set')) return ordered({ id: m.id, result: { configOptions: options } }, scenario.endsWith('remove') ? [] : initial())
      return reply({ configOptions: options })
    }
    case 'session/prompt': {
      const text = p.prompt[0].text
      if (text === 'legacy') update({ sessionUpdate: 'current_mode_update', currentModeId: 'legacy-next' })
      else {
        if (text === 'restore') options = initial()
        else if (text === 'remove') options = []
        else if (text === 'unknown') options = [
          select('mode', undefined, 'guess', [choice('guess')]),
          select('custom', '_vendor', 'custom', [choice('custom')]),
          { id: 'toggle', type: 'boolean', category: 'mode', currentValue: true },
          { id: 'broken', type: 'select', category: 'thought_level', currentValue: null, options: [] },
        ]
        else if (text === 'labels') options = options.map(option => option.category === 'mode' ? { ...option, options: [choice('review', 'Renamed review'), choice('edit', 'Renamed edit')] } : option)
        update({ sessionUpdate: 'config_option_update', configOptions: text === 'malformed' ? null : options })
      }
      return reply({ stopReason: 'end_turn' })
    }
    default: return send({ id: m.id, error: { code: -32601, message: 'unexpected method' } })
  }
})
`

interface Trace {
  readonly method: string
  readonly params: { readonly sessionId?: string; readonly configId?: string; readonly value?: string }
}

export async function verifyAcpConfig(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-config-'))
  const agentFile = join(dir, 'agent.cjs')
  writeFileSync(agentFile, FAKE_AGENT)
  const sessions: AgentSession[] = []
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  const open = async (scenario: string, resume = false) => {
    const traceFile = join(dir, `${scenario}.jsonl`)
    writeFileSync(traceFile, '')
    const backend = createAcpBackend({ key: 'config-test', label: 'Config', command: process.execPath, args: [agentFile], env: { ACP_CONFIG_SCENARIO: scenario, ACP_CONFIG_TRACE: traceFile } })
    const session = await backend.open(resume ? { kind: 'resume', sessionId: 'configured', cwd: dir } : { kind: 'create', cwd: dir }, host)
    sessions.push(session)
    const seed = await session.history()
    const events: AgentEvent[] = []
    session.subscribe(batch => events.push(...batch))
    return { session, seed, events, trace: (): Trace[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  }
  const prompt = async (session: AgentSession, text: string): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: () => void = () => undefined
    const done = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out waiting for config turn')), 10_000)
      unsubscribe = session.subscribe(batch => { if (batch.some(event => event.type === 'turn.end')) resolve() })
    })
    try {
      assert.ok((await session.submit({ text, clientMessageId: text }, 'turn')).accepted)
      await done
    } finally {
      clearTimeout(timer)
      unsubscribe()
    }
  }
  const orderedDone = async (opened: Awaited<ReturnType<typeof open>>): Promise<void> => {
    const done = (event: AgentEvent): boolean => event.type === 'commands.changed' && event.commands.some(command => command.name === 'order-done')
    if ([...opened.seed, ...opened.events].some(done)) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let unsubscribe: () => void = () => undefined
    try {
      await new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out waiting for ordered config messages')), 10_000)
        unsubscribe = opened.session.subscribe(batch => { if (batch.some(done)) resolve() })
      })
    } finally {
      clearTimeout(timer)
      unsubscribe()
    }
  }
  try {
    // A later setup response may omit fields already observed while loading.
    const seeded = new AcpConfig(async () => { throw new Error('unexpected request') }, () => undefined)
    seeded.seed({
      modes: { currentModeId: 'loaded', availableModes: [{ id: 'loaded', name: 'Loaded' }, { id: 'late-load', name: 'Late load' }] },
      models: { currentModelId: 'loaded-model', availableModels: [{ modelId: 'loaded-model', name: 'Loaded model' }] },
    })
    seeded.update({ sessionUpdate: 'current_mode_update', currentModeId: 'late-load' })
    seeded.seed({})
    ok(seeded.modes?.current() === 'late-load' && seeded.modes.list().length === 2, 'omitted setup modes retain the selector and later observed current mode')
    ok(seeded.models?.current().model === 'loaded-model' && (await seeded.models.list()).length === 1, 'omitted setup models retain the loaded model and catalog')
    seeded.seed({ modes: null })
    ok(seeded.modes === undefined && seeded.models?.current().model === 'loaded-model', 'explicit null modes withdraw that selector without clearing omitted models')
    seeded.seed({ modes: { currentModeId: 'resumed', availableModes: [{ id: 'resumed', name: 'Resumed' }] } })
    ok(seeded.modes?.current() === 'resumed' && seeded.models?.current().model === 'loaded-model', 'a newly supplied mode snapshot replaces the prior observation')
    seeded.seed({ models: null })
    ok(seeded.models === undefined && seeded.model === 'loaded-model' && seeded.modes?.current() === 'resumed', 'explicit null models withdraw the selector while the observed model identity remains known')
    seeded.seed({ models: { currentModelId: 'resumed-model', availableModels: [{ modelId: 'resumed-model', name: 'Resumed model' }] } })
    ok(seeded.models?.current().model === 'resumed-model' && seeded.modes?.current() === 'resumed', 'a new model snapshot replaces the model without clearing omitted modes')
    seeded.seed({ configOptions: [{ id: 'policy', name: 'Policy', type: 'select', category: 'mode', currentValue: 'configured', options: [{ value: 'configured', name: 'Configured' }] }] })
    seeded.seed({})
    ok(seeded.modes?.current() === 'configured' && seeded.models === undefined, 'omitted fields do not leave the preferred config path')
    seeded.seed({ configOptions: [] })
    seeded.seed({})
    ok(seeded.modes === undefined && seeded.models === undefined, 'an empty config snapshot is not undone by a later omitted snapshot')

    const current = await open('configured')
    const caps = current.session.capabilities
    ok(caps.modes?.current() === 'review' && caps.modes.list()[0]?.description === 'Read first', 'config modes supersede legacy modes and keep descriptions')
    ok(caps.effort?.levels().map(option => option.id).join() === 'small,deep', 'grouped effort values flatten in wire order; the first category wins')
    ok(caps.effort?.levelsAvailable === true && caps.effort.current() === 'small', 'effort reports only the supplied current value and ladder')
    ok((await caps.models?.list())?.map(option => option.label).join() === 'First,Second', 'grouped model options preserve names and order')
    ok(current.seed[0]?.type === 'session.ready' && current.seed[0].model === 'one', 'session.ready uses the config-selected model')
    ok(current.seed.some(event => event.type === 'effort.changed' && event.effort === 'small'), 'initial effort is seeded from agent state')
    await caps.modes!.set('edit')
    ok(caps.modes?.current() === 'edit', 'a successful set replaces the current snapshot')
    const setMode = current.trace().find(row => row.method === 'session/set_config_option')
    ok(setMode?.params.sessionId === 'configured' && setMode.params.configId === 'policy/opaque' && setMode.params.value === 'edit', 'set uses the advertised opaque configId and value')
    await caps.effort!.set('deep')
    ok(caps.effort?.current() === 'deep' && current.trace().at(-1)?.params.configId === 'budget/opaque', 'effort uses its own advertised selector id')
    const beforeRefusals = current.trace().length
    await assert.rejects(caps.effort!.set(null), /does not define a default/u)
    await assert.rejects(caps.effort!.set('auto'), /Unsupported/u)
    ok(current.trace().length === beforeRefusals && caps.effort?.current() === 'deep', 'null and unadvertised defaults are refused without a wire request or state change')
    const staleEffort = caps.effort!
    ok((await caps.models!.set({ model: 'two' })).kind === 'switched', 'model selection uses config options')
    ok(caps.models?.current().model === 'two' && caps.effort?.levels().map(option => option.id).join() === 'medium-new,large-new', 'model response replaces dependent effort options instead of merging stale entries')
    ok(staleEffort.current() === 'medium-new' && staleEffort.levels()[0]?.id === 'medium-new', 'previously held capability references read the current snapshot')
    await staleEffort.set('large-new')
    ok(current.trace().at(-1)?.params.configId === 'new-budget', 'a held capability uses the replacement selector id')
    await prompt(current.session, 'legacy')
    ok(caps.modes?.current() === 'edit' && !current.events.some(event => event.type === 'mode.changed' && event.modeId === 'legacy-next'), 'legacy mode updates cannot overwrite config modes')
    await prompt(current.session, 'labels')
    ok(caps.modes?.list()[0]?.label === 'Renamed review', 'a snapshot refreshes labels even when the current value stays unchanged')
    await prompt(current.session, 'malformed')
    ok(caps.modes?.current() === 'edit', 'a malformed notification does not erase the last valid snapshot')
    const staleModes = caps.modes!
    const staleModels = caps.models!
    await prompt(current.session, 'remove')
    ok(caps.modes === undefined && caps.models === undefined && caps.effort === undefined, 'an empty full snapshot removes capabilities without reviving legacy selectors')
    ok(staleEffort.current() === undefined && staleEffort.levels().length === 0 && staleModes.current() === '', 'held references do not retain removed choices')
    const removedTrace = current.trace().length
    await assert.rejects(staleEffort.set('large-new'), /unavailable/u)
    await assert.rejects(staleModes.set('edit'), /unavailable/u)
    ok((await staleModels.set({ model: 'two' })).kind === 'refused' && current.trace().length === removedTrace, 'removed selectors cannot send stale configuration requests')
    await prompt(current.session, 'unknown')
    ok(caps.modes === undefined && caps.models === undefined && caps.effort === undefined, 'uncategorized, custom, unsupported, and malformed options do not invent capabilities')
    await prompt(current.session, 'restore')
    ok(caps.modes?.current() === 'review' && caps.effort?.current() === 'small', 'later snapshots can restore capabilities')
    ok(!current.trace().some(row => row.method === 'session/set_mode' || row.method === 'session/set_model'), 'config sessions never use legacy setters as a fallback')

    const late = await open('late')
    ok(late.session.capabilities.effort === undefined && late.session.capabilities.modes?.current() === 'legacy', 'absent config options preserve the legacy mode path')
    await prompt(late.session, 'legacy')
    ok(late.session.capabilities.modes?.current() === 'legacy-next', 'legacy mode notifications keep current() synchronized')
    const legacyHandle = late.session.capabilities.modes!
    await prompt(late.session, 'restore')
    ok(late.session.capabilities.effort?.current() === 'small' && late.session.capabilities.models?.current().model === 'one', 'a late snapshot exposes newly available capabilities')
    await legacyHandle.set('edit')
    ok(late.trace().at(-1)?.method === 'session/set_config_option', 'an old legacy handle follows the newly advertised config path')
    const nullable = await open('null')
    ok(nullable.session.capabilities.modes?.current() === 'legacy' && nullable.session.capabilities.effort === undefined, 'null initial config options preserve legacy support')
    const empty = await open('empty')
    ok(empty.session.capabilities.modes === undefined && empty.session.capabilities.models === undefined, 'an initial empty config list declares no mapped selector')
    const restored = await open('replay', true)
    const modeEvents = restored.seed.filter(event => event.type === 'mode.changed')
    ok(modeEvents.at(-1)?.modeId === 'review' && restored.session.capabilities.modes?.current() === 'review', 'the setup snapshot follows old replay configuration in history order')

    const denied = await open('error')
    await assert.rejects(denied.session.capabilities.modes!.set('edit'), /configuration denied/u)
    ok(denied.session.capabilities.modes?.current() === 'review', 'failed configuration requests do not optimistically change state')
    ok((await denied.session.capabilities.models!.set({ model: 'two' })).kind === 'refused', 'model RPC failures use the model refusal contract')
    ok(denied.trace().filter(row => row.method.startsWith('session/set')).every(row => row.method === 'session/set_config_option'), 'configuration failures do not retry through legacy methods')
    const malformed = await open('malformed-response')
    await assert.rejects(malformed.session.capabilities.effort!.set('deep'), /no configuration snapshot/u)
    ok(malformed.session.capabilities.effort?.current() === 'small', 'a response without the required full state cannot report success')

    for (const [scenario, expected, changes] of [
      ['order-new-after', 'edit', 'review,edit'],
      ['order-new-before', 'review', 'edit,review'],
      ['order-new-remove', undefined, 'review'],
      ['order-set-after', 'review', 'edit,review'],
      ['order-set-before', 'edit', 'review,edit'],
      ['order-set-remove', undefined, 'edit'],
      ['order-new-split-after', 'edit', 'review,edit'],
      ['order-new-split-before', 'review', 'edit,review'],
      ['order-set-split-after', 'review', 'edit,review'],
      ['order-set-split-before', 'edit', 'review,edit'],
      ['order-load-after', 'edit', 'review,edit'],
      ['order-load-before', 'review', 'edit,review'],
    ] as const) {
      const ordered = await open(scenario, scenario.startsWith('order-load'))
      if (scenario.startsWith('order-set')) await ordered.session.capabilities.modes!.set('edit')
      await orderedDone(ordered)
      ok(ordered.session.capabilities.modes?.current() === expected, `wire order selects the latest configuration (${scenario})`)
      const events = scenario.startsWith('order-set') ? ordered.events : [...ordered.seed, ...ordered.events]
      ok(events.filter(event => event.type === 'mode.changed').map(event => event.modeId).join() === changes, `configuration events preserve wire order (${scenario})`)
    }
    return checks
  } finally {
    await Promise.all(sessions.map(session => session.dispose()))
    rmSync(dir, { recursive: true, force: true })
  }
}
