/**
 * agy's permission modes over ACP. Measured with agy 1.5.30: every new agy
 * process (session/resume, session/load, the /login handoff) starts on its
 * `default` mode again, and no ACP mode stops all approvals (`auto` still asks
 * before irreversible actions). This client adds a `bypassPermissions` mode
 * that answers allow itself, and puts the picked mode back on a new process.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

// Like agy: four modes, `default` on every new process, and a command asks in every mode.
const FAKE_AGY = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const trace = row => fs.appendFileSync(process.env.AGY_MODE_TRACE, JSON.stringify({ pid: process.pid, ...row }) + '\n')
let mode = 'default'
let model = 'model-a'
let thought = 'low'
let asked = 0
let resumed = false
const configOptions = () => [{ id: 'mode', name: 'Mode', type: 'select', category: 'mode', currentValue: mode, options: [
  { value: 'default', name: 'Default', description: 'Ask before edits and commands.' },
  { value: 'accept-edits', name: 'Accept edits' },
  { value: 'auto', name: 'Auto', description: 'Ask before irreversible actions.' },
  { value: 'plan', name: 'Plan' },
] }, { id: 'model-option', name: 'Model', type: 'select', category: 'model', currentValue: model,
  options: ['model-a', 'model-b', 'model-c'].map(value => ({ value, name: value })) },
{ id: 'thought-option', name: 'Thinking', type: 'select', category: 'thought_level', currentValue: thought,
  options: (model === 'model-b' ? ['low', 'high'] : model === 'model-c' ? ['low', 'medium'] : ['low']).map(value => ({ value, name: value })) }]
const waiting = new Map()
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) { trace({ answer: m.result }); waiting.get(m.id)?.(m.result); return }
  trace({ method: m.method, params: m.params })
  const reply = result => send({ id: m.id, result })
  switch (m.method) {
    case 'initialize': return reply({ protocolVersion: 1, authMethods: [{ id: 'oauth-personal', name: 'Google' }], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } })
    case 'authenticate': return reply({})
    case 'session/new': return reply({ sessionId: 'agy-mode', configOptions: configOptions() })
    case 'session/load': return reply({ configOptions: configOptions() })
    case 'session/resume': resumed = true; return reply({ configOptions: configOptions() })
    case 'session/set_config_option':
      const option = configOptions().find(option => option.id === m.params.configId)
      if (!option?.options.some(choice => choice.value === m.params.value)) return send({ id: m.id, error: { code: -32602, message: 'unavailable choice' } })
      if (option.category === 'mode') mode = m.params.value
      else if (option.category === 'model') { model = m.params.value; thought = 'low' }
      else thought = m.params.value
      if (resumed && option.category === 'mode' && !fs.existsSync(process.env.AGY_MODE_RELEASE)) {
        trace({ held: true })
        const timer = setInterval(() => {
          if (!fs.existsSync(process.env.AGY_MODE_RELEASE)) return
          clearInterval(timer)
          trace({ released: { mode, model, thought } })
          reply({ configOptions: configOptions() })
        }, 10)
        return
      }
      return reply({ configOptions: configOptions() })
    case 'session/prompt': {
      const id = 'ask-' + ++asked
      waiting.set(id, () => send({ id: m.id, result: { stopReason: 'end_turn' } }))
      return send({ id, method: 'session/request_permission', params: { sessionId: 'agy-mode', toolCall: { toolCallId: 'call-' + process.pid + '-' + asked, title: 'echo hi', kind: 'execute' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
    }
    default: return send({ id: m.id, error: { code: -32601, message: 'unknown method' } })
  }
})
`

interface Row { readonly pid: number; readonly method?: string; readonly params?: { readonly configId?: string; readonly value?: string }; readonly answer?: { readonly outcome?: { readonly outcome?: string; readonly optionId?: string } }; readonly held?: boolean; readonly released?: { readonly mode: string; readonly model: string; readonly thought: string } }

export async function verifyAcpAgyModes(): Promise<number> {
  let checks = 0
  const ok = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-agy-modes-'))
  const script = join(dir, 'agy.cjs')
  const traceFile = join(dir, 'trace.jsonl')
  const releaseFile = join(dir, 'release-mode')
  writeFileSync(script, FAKE_AGY)
  writeFileSync(traceFile, '')
  const rows = (): Row[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Row)
  /** The process that last opened or restored the conversation (a resume also starts a short-lived history loader). */
  const opened = (): number => rows().filter(row => row.method === 'session/new' || row.method === 'session/resume').at(-1)!.pid
  const modeSets = (pid: number): string[] => rows().filter(row => row.pid === pid && row.method === 'session/set_config_option' && row.params?.configId === 'mode').map(row => row.params?.value ?? '')
  const answers = (): string[] => rows().filter(row => row.answer !== undefined).map(row => row.answer?.outcome?.optionId ?? row.answer?.outcome?.outcome ?? '')
  const host: BackendHost = { cwd: dir, dataDir: join(dir, 'data'), locale: () => 'en', debug() {}, warn() {} }
  const spec = { key: 'agy', label: 'Antigravity', command: process.execPath, args: [script], env: { AGY_MODE_TRACE: traceFile, AGY_MODE_RELEASE: releaseFile, GEMINI_API_KEY: '' } }
  const sessions: AgentSession[] = []
  let login: Promise<void> | undefined
  const open = async (target: Parameters<ReturnType<typeof createAcpBackend>['open']>[0], key = 'agy') => {
    const session = await createAcpBackend({ ...spec, key }).open(target, host)
    sessions.push(session)
    const events: AgentEvent[] = [...await session.history()]
    session.subscribe(batch => events.push(...batch))
    return { session, events }
  }
  /** One turn that runs a command; a question the agent asks here is answered with [reply]. */
  const turn = async ({ session, events }: { session: AgentSession; events: AgentEvent[] }, reply: 'allow-once' | 'reject' = 'reject') => {
    const from = events.length
    const statuses: string[] = []
    const ended = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('agy mode fixture timed out')), 10_000)
      session.subscribe(batch => {
        for (const event of batch) {
          if (event.type === 'session.status') statuses.push(event.status)
          if (event.type === 'permission.request') session.capabilities.permissions!.respond(event.request.requestId, { kind: reply })
          if (event.type === 'turn.end') { clearTimeout(timer); resolve() }
        }
      })
    })
    assert.ok((await session.submit({ text: 'run echo hi', clientMessageId: `m${Date.now()}${Math.random()}` }, 'turn')).accepted)
    await ended
    return { asked: events.slice(from).some(event => event.type === 'permission.request'), statuses, events: events.slice(from) }
  }
  try {
    const other = await open({ kind: 'create', cwd: dir }, 'other')
    ok(
      other.session.capabilities.modes!.list().some(mode => mode.id === 'bypassPermissions')
      && !other.session.capabilities.modes!.cycle?.().some(mode => mode.id === 'bypassPermissions'),
      'other ACP agents also offer universal synthetic bypassPermissions outside the Shift+Tab cycle',
    )

    const live = await open({ kind: 'create', cwd: dir })
    const modes = live.session.capabilities.modes!
    assert.deepEqual(modes.list().map(mode => mode.id), ['default', 'accept-edits', 'auto', 'plan', 'bypassPermissions'], 'agy offers a bypass mode after its own four')
    checks += 1
    const bypass = modes.list().at(-1)!
    ok(bypass.label === 'Bypass permissions' && (bypass.description ?? '') !== '', 'the bypass mode is named and described')
    ok(!modes.cycle?.().some(mode => mode.id === 'bypassPermissions') && modes.cycle?.().length === 4, 'the Shift+Tab cycle never lands on bypass')
    ok((await turn(live)).asked, 'agy asks before a command in its default mode')

    const before = live.events.length
    await modes.set('bypassPermissions')
    const agyPid = opened()
    ok(modes.current() === 'bypassPermissions', 'the picked bypass mode is current')
    assert.deepEqual(modeSets(agyPid), ['auto'], 'bypass runs agy in its own auto mode')
    checks += 1
    const shown = live.events.slice(before).filter(event => event.type === 'mode.changed').map(event => event.modeId)
    ok(shown.length > 0 && shown.every(id => id === 'bypassPermissions'), 'the switch reports the bypass mode, not the agent mode under it')
    const bypassed = await turn(live)
    ok(!bypassed.asked && !bypassed.statuses.includes('requires-action'), 'in bypass mode the command never waits for an answer')
    ok(answers().at(-1) === 'allow', 'the agent was told allow once')
    ok(bypassed.events.filter(event => event.type === 'mode.changed').every(event => event.modeId === 'bypassPermissions'), "agy's next config snapshot still shows bypass")

    assert.equal((await live.session.capabilities.models!.set({ model: 'model-b' })).kind, 'switched')
    await live.session.capabilities.effort!.set('high')
    login = live.session.capabilities.auth!.login!()
    const deadline = Date.now() + 5000
    while (!rows().some(row => row.held)) {
      if (Date.now() >= deadline) throw new Error('agy mode restore did not reach its gate')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    // The adopted connection accepts a newer choice while mode restoration waits.
    assert.equal((await live.session.capabilities.models!.set({ model: 'model-c' })).kind, 'switched')
    await live.session.capabilities.effort!.set('medium')
    writeFileSync(releaseFile, '')
    await login
    const loginPid = opened()
    ok(loginPid !== agyPid && modeSets(loginPid).at(-1) === 'auto', 'after /login replaces the agy process, its mode is set again')
    ok(modes.current() === 'bypassPermissions' && !(await turn(live)).asked, 'and bypass still answers for it')
    assert.deepEqual({ model: live.session.capabilities.models!.current().model, effort: live.session.capabilities.effort!.current(),
      saved: JSON.parse(readFileSync(join(dir, 'data', 'agy-modes.json'), 'utf8'))['agy-mode'],
      released: rows().find(row => row.released)?.released,
      sets: rows().filter(row => row.pid === loginPid && row.method === 'session/set_config_option').map(row => row.params) },
    { model: 'model-c', effort: 'medium', saved: { mode: 'bypassPermissions', model: 'model-c', effort: 'medium' },
      released: { mode: 'auto', model: 'model-c', thought: 'medium' }, sets: [
        { sessionId: 'agy-mode', configId: 'mode', value: 'auto' },
        { sessionId: 'agy-mode', configId: 'model-option', value: 'model-c' },
        { sessionId: 'agy-mode', configId: 'thought-option', value: 'medium' },
      ] }, 'a newer successful choice survives the older restore, whose held reply contains the latest snapshot')
    checks += 1

    const resumed = await open({ kind: 'resume', sessionId: 'agy-mode', cwd: dir })
    const resumedPid = opened()
    ok(modeSets(resumedPid).at(-1) === 'auto' && resumed.session.capabilities.modes!.current() === 'bypassPermissions'
      && resumed.session.capabilities.models!.current().model === 'model-c' && resumed.session.capabilities.effort!.current() === 'medium', 'a resumed session gets its picked mode, model and thought level back')
    ok(!(await turn(resumed)).asked, 'and does not ask in it')

    await resumed.session.capabilities.modes!.set('plan')
    ok(resumed.session.capabilities.modes!.current() === 'plan' && (await turn(resumed)).asked, 'leaving bypass asks again')
    await resumed.session.dispose()
    // Earlier versions stored just the mode string in the same file.
    writeFileSync(join(dir, 'data', 'agy-modes.json'), JSON.stringify({ 'agy-mode': 'plan' }))
    const planned = await open({ kind: 'resume', sessionId: 'agy-mode', cwd: dir })
    ok(modeSets(opened()).at(-1) === 'plan' && planned.session.capabilities.modes!.current() === 'plan', 'an agent mode picked here is restored too')

    await planned.session.capabilities.modes!.set('default')
    await planned.session.dispose()
    writeFileSync(join(dir, 'data', 'agy-modes.json'), JSON.stringify({ 'agy-mode': { mode: 'default', model: 'removed-model', effort: 'low' } }))
    const plain = await open({ kind: 'resume', sessionId: 'agy-mode', cwd: dir })
    ok(modeSets(opened()).length === 0 && plain.session.capabilities.modes!.current() === 'default'
      && !rows().some(row => row.pid === opened() && row.method === 'session/set_config_option'), 'the default mode and matching effort need nothing sent; an unavailable model is skipped')
    return checks
  } finally {
    writeFileSync(releaseFile, '')
    for (const session of sessions) await session.dispose()
    await login?.catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
}
