/** ACP authentication over fake agents; no credentials or external sign-in. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost, BackendTokenStore } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend, openAgyAuthentication as openAuth, type AcpAgentSpec } from '../../src/backends/acp/backend.js'
import type { AgyAuthentication as AgyAuthHandle } from '../../src/backends/acp/agy-auth.js'
import { authenticateAgy } from '../../src/backends/acp/agy-auth.js'
import { createAcpAuth } from '../../src/backends/acp/auth.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const mode = process.env.ACP_AUTH_MODE
let signedIn = false
let heldPrompt
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
rl.on('line', line => {
  const m = JSON.parse(line)
  fs.appendFileSync(process.env.ACP_AUTH_TRACE, JSON.stringify({ pid: process.pid, method: m.method, params: m.params }) + '\n')
  const reply = result => send({ id: m.id, result })
  const required = () => send({ id: m.id, error: { code: -32000, message: 'Authentication required' } })
  if (m.method === 'initialize') {
    const agent = { id: 'browser', name: 'Browser' }
    const terminal = { id: 'terminal', name: 'Terminal login', type: 'terminal', args: ['--login'] }
    const methods = mode === 'none' ? [] : mode === 'terminal' ? [terminal]
      : mode === 'legacy-terminal' ? [{ id: 'terminal', name: 'Terminal login', _meta: { 'terminal-auth': {} } }]
      : mode === 'unknown' ? [{ id: 'future', name: 'Future login', type: 'future' }]
      : mode === 'explicit' ? [{ ...agent, type: 'agent' }]
      : mode === 'mixed' ? [agent, terminal]
      : mode === 'collision' ? [{ id: 'a] [b', name: 'Login' }, { id: 'b', name: 'Login [a]' }]
      : mode.startsWith('multi') ? [{ id: 'first', name: 'Same name' }, { id: 'second', name: 'Same name' }]
      : [agent]
    return reply({ protocolVersion: 1, ...(mode === 'absent' ? {} : { authMethods: methods }) })
  }
  if (m.method === 'session/new') return mode === 'new-required' ? required() : reply({ sessionId: 'auth-session' })
  if (m.method === 'authenticate') {
    if (mode === 'auth-hold') {
      send({ method: 'session/update', params: { sessionId: 'auth-session', update: { sessionUpdate: 'session_info_update', title: 'authentication pending' } } })
      return
    }
    if (mode === 'auth-error') return required()
    signedIn = true
    return reply({})
  }
  if (m.method === 'session/prompt') {
    if (m.params.prompt[0].text === 'hold') { heldPrompt = m.id; return }
    if (!signedIn) return required()
    return reply({ stopReason: 'end_turn' })
  }
  if (m.method === 'session/cancel' && heldPrompt !== undefined) {
    send({ id: heldPrompt, result: { stopReason: 'cancelled' } })
    heldPrompt = undefined
  }
})
`

interface Trace { readonly pid: number; readonly method: string; readonly params?: { readonly methodId?: string } }

function watch(session: AgentSession) {
  const events: AgentEvent[] = []
  const listeners = new Set<() => void>()
  session.subscribe(batch => { events.push(...batch); for (const listener of listeners) listener() })
  return {
    events,
    until(check: () => boolean): Promise<void> {
      if (check()) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { listeners.delete(poll); reject(new Error('auth test event timed out')) }, 5000)
        const poll = () => { if (check()) { clearTimeout(timer); listeners.delete(poll); resolve() } }
        listeners.add(poll)
      })
    },
  }
}

export async function verifyAcpAuth(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-auth-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, FAKE_AGENT)
  const sessions: AgentSession[] = []
  let serial = 0
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  const scenario = async (mode: string) => {
    const traceFile = join(dir, `${++serial}.jsonl`)
    writeFileSync(traceFile, '')
    const backend = createAcpBackend({ key: 'auth', label: 'Auth', command: process.execPath, args: [script], env: { ACP_AUTH_MODE: mode, ACP_AUTH_TRACE: traceFile } })
    const session = await backend.open({ kind: 'create', cwd: dir }, host)
    sessions.push(session)
    await session.history()
    return { session, ...watch(session), trace: (): Trace[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
  }
  try {
    const single = await scenario('single')
    const auth = single.session.capabilities.auth
    ok(auth?.login !== undefined && auth.oauthProvider === undefined, 'advertised agent authentication supplies backend-owned login without an invented OAuth provider')
    ok((await auth!.status()).lines.join(' ').includes('unknown'), 'initial account status remains unknown')
    const first = auth!.login!()
    const repeated = auth!.login!()
    ok(!(await single.session.submit({ text: 'while login', clientMessageId: 'busy' }, 'turn')).accepted, 'login blocks new prompts before its first await')
    await Promise.all([first, repeated])
    ok(single.trace().filter(row => row.method === 'authenticate').length === 1 && single.trace().find(row => row.method === 'authenticate')?.params?.methodId === 'browser', 'concurrent logins send one advertised method id')
    ok((await auth!.status()).lines.join(' ').includes('completed') && !(await auth!.status()).lines.join(' ').includes('signed in as'), 'success reports request completion without inventing an account')
    await assert.rejects(auth!.reconnect(), /reopen|open.*again/iu)
    checks += 1

    for (const mode of ['explicit', 'mixed']) {
      const compatible = await scenario(mode)
      await compatible.session.capabilities.auth!.login!()
      ok(compatible.trace().filter(row => row.method === 'authenticate').length === 1, `one supported agent method is selected directly (${mode})`)
    }
    for (const mode of ['none', 'absent']) {
      const none = await scenario(mode)
      ok(none.session.capabilities.auth === undefined && none.session.capabilities.questions === undefined, `no auth methods means no synthetic capabilities (${mode})`)
      await none.session.submit({ text: 'requires auth', clientMessageId: 'no-method' }, 'turn')
      await none.until(() => none.events.some(e => e.type === 'turn.end'))
      ok(none.events.some(e => e.type === 'notice' && /outside/iu.test(e.text) && !e.text.includes('/login')), 'a methodless agent points to external sign-in rather than an unavailable login action')
    }
    for (const mode of ['terminal', 'legacy-terminal', 'unknown']) {
      const external = await scenario(mode)
      await external.session.capabilities.auth!.login!()
      ok(!external.trace().some(row => row.method === 'authenticate'), `unsupported interactive method never calls no-op authenticate (${mode})`)
      ok(external.events.some(event => event.type === 'notice' && /outside|external|terminal/iu.test(event.text)), 'external login has visible instructions')
    }

    for (const [mode, expectedId] of [['multi', 'second'], ['collision', 'b']] as const) {
      const multi = await scenario(mode)
      const choose = multi.session.capabilities.auth!.login!()
      await multi.until(() => multi.events.some(e => e.type === 'question.request'))
      const question = multi.events.find(e => e.type === 'question.request')!
      assert.equal(question.type, 'question.request')
      const item = question.request.questions[0]!
      ok(item.purpose === 'auth' && item.hideCustomInput === true && item.options[0]?.label !== item.options[1]?.label, `auth selection remains unambiguous (${mode})`)
      multi.session.capabilities.questions!.respond(question.request.requestId, { answers: [{ selected: [item.options[1]!.label] }] })
      await choose
      ok(multi.trace().find(row => row.method === 'authenticate')?.params?.methodId === expectedId, `selection sends the exact advertised method id (${mode})`)
      ok(multi.events.filter(e => e.type === 'question.settled').length === 1, `the selector settles once (${mode})`)
    }

    for (const action of ['cancel', 'invalid', 'dispose', 'exit']) {
      const pending = await scenario('multi')
      const login = pending.session.capabilities.auth!.login!()
      await pending.until(() => pending.events.some(e => e.type === 'question.request'))
      const request = pending.events.find(e => e.type === 'question.request')!
      assert.equal(request.type, 'question.request')
      if (action === 'cancel') pending.session.capabilities.questions!.cancel(request.request.requestId)
      if (action === 'invalid') pending.session.capabilities.questions!.respond(request.request.requestId, { answers: [{ selected: ['unadvertised'] }] })
      if (action === 'dispose') await pending.session.dispose()
      if (action === 'exit') process.kill(pending.trace()[0]!.pid, 'SIGTERM')
      await login
      ok(!pending.trace().some(row => row.method === 'authenticate') && pending.events.filter(e => e.type === 'question.settled').length === 1, `selection ${action} settles without authenticating`)
      if (action === 'dispose' || action === 'exit') {
        pending.session.capabilities.questions!.respond(request.request.requestId, { answers: [{ selected: [request.request.questions[0]!.options[0]!.label] }] })
        await assert.rejects(pending.session.capabilities.auth!.login!(), /closed/iu)
        checks += 1
      }
    }

    const required = await scenario('single')
    await required.session.submit({ text: 'requires auth', clientMessageId: 'first' }, 'turn')
    await required.until(() => required.events.some(e => e.type === 'turn.end'))
    const end = required.events.find(e => e.type === 'turn.end')!
    ok(end.type === 'turn.end' && end.reason.kind === 'error' && end.reason.message.includes('/login'), 'auth_required ends the turn with a clear login instruction')
    ok(required.events.filter(e => e.type === 'turn.end').length === 1 && required.trace().filter(row => row.method === 'session/prompt').length === 1, 'an auth error neither duplicates turn settlement nor retries the input')
    ok((await required.session.capabilities.auth!.status()).lines.join(' ').includes('required'), 'auth_required changes only the known authentication state')
    await required.session.capabilities.auth!.login!()
    ok(required.trace().filter(row => row.method === 'session/prompt').length === 1, 'login does not replay the failed prompt')
    await required.session.submit({ text: 'manual retry', clientMessageId: 'second' }, 'turn')
    await required.until(() => required.events.filter(e => e.type === 'turn.end').length === 2)
    ok(required.events.some(e => e.type === 'turn.end' && e.reason.kind === 'completed'), 'an explicit new submission can continue after authentication')
    await required.session.submit({ text: 'hold', clientMessageId: 'third' }, 'turn')
    await assert.rejects(required.session.capabilities.auth!.login!(), /busy|turn/iu)
    checks += 1
    await required.session.cancel('user')

    const failed = await scenario('auth-error')
    await assert.rejects(failed.session.capabilities.auth!.login!())
    ok(failed.trace().filter(row => row.method === 'authenticate').length === 1 && (await failed.session.capabilities.auth!.status()).lines.join(' ').includes('required'), 'a failed authentication is not retried or reported as successful')
    const immediate = await scenario('single')
    const interrupted = immediate.session.capabilities.auth!.login!()
    await immediate.session.dispose()
    await interrupted
    ok(!immediate.trace().some(row => row.method === 'authenticate'), 'disposing before the login microtask prevents a new request')
    const inflight = await scenario('auth-hold')
    const authenticating = inflight.session.capabilities.auth!.login!()
    await inflight.until(() => inflight.events.some(e => e.type === 'session.title' && e.title === 'authentication pending'))
    await inflight.session.dispose()
    await authenticating
    ok(inflight.trace().filter(row => row.method === 'authenticate').length === 1 && !inflight.events.some(e => e.type === 'notice' && e.text.includes('completed')), 'disposing an in-flight authentication settles without a success notice or a second request')
    await assert.rejects(scenario('new-required'), /sign in.*outside|external.*sign|sign.*agent.*again/iu)
    checks += 1
    return checks + await verifyAgyAuthentication() + await verifyAgyAuthLink()
  } finally {
    await Promise.all(sessions.map(session => session.dispose()))
    rmSync(dir, { recursive: true, force: true })
  }
}

const FAKE_AGY = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const mode = process.env.AGY_AUTH_MODE
const key = process.env.GEMINI_API_KEY
const keyTag = key === 'fixture-key-one' ? 'one' : key === 'fixture-key-two' ? 'two' : key ? 'other' : 'missing'
let authenticated = false
let ownsSession = false
let oldApprovalSent = false
let heldConfig
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = value => send({ method: 'session/update', params: { sessionId: 'agy-session', update: value } })
const config = currentValue => [{ id: 'model', category: 'model', type: 'select', name: 'Model', currentValue,
  options: ['initial', 'stale', 'current'].map(value => ({ value, name: value })),
}]
if (mode === 'config-handoff') process.on('SIGTERM', () => {
  if (heldConfig === undefined) return process.exit(0)
  send({ id: heldConfig, result: { configOptions: config('stale') } })
  heldConfig = undefined
  setInterval(() => { if (fs.existsSync(process.env.AGY_AUTH_TRACE + '.release')) process.exit(0) }, 5)
})
const approval = (id, toolCallId) => send({ id, method: 'session/request_permission', params: {
  sessionId: 'agy-session', toolCall: { toolCallId, title: 'Read fixture', kind: 'read', status: 'pending' },
  options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'no', name: 'Reject', kind: 'reject_once' }],
} })
if (mode.startsWith('handoff-')) fs.watch(require('node:path').dirname(process.env.AGY_AUTH_TRACE), () => {
  if (!ownsSession || oldApprovalSent || !fs.existsSync(process.env.AGY_AUTH_TRACE + '.gate')) return
  oldApprovalSent = true
  if (mode === 'handoff-buffered-user') update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'buffered old input' } })
  else {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old stream output' } })
    update({ sessionUpdate: 'tool_call', toolCallId: 'handoff-old-tool', title: 'Read fixture', kind: 'read', status: 'pending' })
  }
  approval('old-permission', 'handoff-old-tool')
})
rl.on('line', line => {
  const m = JSON.parse(line)
  fs.appendFileSync(process.env.AGY_AUTH_TRACE, JSON.stringify({ pid: process.pid, method: m.method ?? '[response]', id: m.id, result: m.result, params: m.params, keyTag }) + '\n')
  if (m.method === undefined) return
  const reply = result => send({ id: m.id, result })
  const error = (code, message) => send({ id: m.id, error: { code, message } })
  if (mode === 'config-handoff' && m.method === 'session/set_config_option') {
    if (!ownsSession) return reply({ configOptions: config(m.params.value) })
    heldConfig = m.id
    update({ sessionUpdate: 'session_info_update', title: 'configuration pending' })
    return
  }
  if (m.method === 'initialize' && mode === 'hold-init') return
  if (m.method === 'initialize') return reply({ protocolVersion: 1,
    authMethods: mode === 'no-methods' ? [] : [
      { id: 'oauth-personal', name: 'Continue with Google' },
      { id: 'gemini-api-key', name: 'Use an API key' },
      { id: 'agent-platform', name: 'Agent Platform' },
    ],
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} }, ...(mode === 'no-logout' ? {} : { auth: { logout: mode === 'boolean-logout' ? true : {} } }) },
  })
  if (m.method === 'authenticate') {
    if (mode === 'hold-auth' || mode === 'hold-session-auth') return
    if (mode.startsWith('handoff-')) {
      fs.writeFileSync(process.env.AGY_AUTH_TRACE + '.gate', '')
      if (mode === 'handoff-approval-cancel') return
      const waiting = setInterval(() => {
        if (!fs.existsSync(process.env.AGY_AUTH_TRACE + '.ack')) return
        clearInterval(waiting)
        authenticated = true
        reply({})
      }, 5)
      return
    }
    if (m.params.methodId === 'gemini-api-key' && !key) return error(-32000, 'GEMINI_API_KEY is missing')
    if (mode === 'auth-error') {
      process.stderr.write('fixture rejected key: ' + key + '\n')
      return error(-32000, 'fixture rejected key: ' + key)
    }
    if (!['oauth-personal', 'gemini-api-key', 'agent-platform'].includes(m.params.methodId)) return error(-32602, 'unadvertised method')
    authenticated = true
    return reply({})
  }
  if (m.method === 'logout') {
    if (mode === 'no-logout') return error(-32601, 'logout was not advertised')
    authenticated = false
    return reply({})
  }
  if (m.method === 'session/new' || m.method === 'session/resume' || m.method === 'session/load') {
    if (!authenticated && mode !== 'allow-open' && mode !== 'hold-session-auth' && mode !== 'config-handoff' && !mode.startsWith('handoff-')) return error(-32000, 'Authentication required')
    if (m.method === 'session/new') ownsSession = true
    if (mode === 'config-handoff') return reply({ sessionId: 'agy-session', configOptions: config(ownsSession ? 'initial' : 'current') })
    if (m.method !== 'session/new' && (mode === 'resume-error' || mode === 'handoff-approval-fail')) return error(-32002, 'session is unavailable')
    if (m.method !== 'session/new') {
      send({ method: 'session/update', params: { sessionId: 'agy-session', update: { sessionUpdate: 'session_info_update', title: 'auth replay must not duplicate history' } } })
      reply({ sessionId: 'agy-session' })
      send({ method: 'session/update', params: { sessionId: 'agy-session', update: { sessionUpdate: 'session_info_update', title: 'live after authentication' } } })
      if (mode === 'handoff-approval' || mode === 'handoff-approval-new') update({ sessionUpdate: 'tool_call_update', toolCallId: 'handoff-old-tool', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'late duplicate from resumed agent' } }] })
      if (mode === 'handoff-approval-new') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'handoff-new-tool', title: 'New process tool', kind: 'read', status: 'pending' })
        approval('new-permission', 'handoff-new-tool')
      }
      return
    }
    return reply({ sessionId: 'agy-session' })
  }
  if (m.method === 'session/prompt') return authenticated ? reply({ stopReason: 'end_turn' }) : error(-32000, 'Authentication required')
  if (m.method === 'session/list') return authenticated ? reply({ sessions: [{ sessionId: 'agy-session', cwd: process.cwd(), title: keyTag }] }) : error(-32000, 'Authentication required')
  return error(-32601, 'unknown method')
})
`

interface AgyAuthTrace { readonly pid: number; readonly method: string; readonly params?: Record<string, unknown>; readonly keyTag: string; readonly id?: string | number; readonly result?: { readonly outcome?: { readonly outcome?: string; readonly optionId?: string } } }

/** One login keeps its cancellation lifetime when a host-visible link arrives. */
async function verifyAgyAuthLink(): Promise<number> {
  const events: AgentEvent[] = []
  const emit = (batch: readonly AgentEvent[]): void => { events.push(...batch) }
  const host: BackendHost = { cwd: tmpdir(), locale: () => 'en', debug() {}, warn() {} }
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let signal: AbortSignal | undefined
  let offerLink: ((link: string) => void) | undefined
  const auth = createAcpAuth([{ id: 'oauth-personal', name: 'Google' }], {
    locale: () => 'en', idle: () => true, interactive: true, emit,
    authenticate: (id, ask) => authenticateAgy(id, { command: process.execPath, args: [], cwd: host.cwd }, host, ask,
      async (_launch, _method, abort, _confirmed, link) => {
        signal = abort
        offerLink = link
        link?.('https://auth.example.test/authorize')
        reached.resolve()
        await release.promise
      }),
  })!
  const login = auth.login('oauth-personal')
  try {
    await reached.promise
    const requests = events.filter((event): event is Extract<AgentEvent, { type: 'question.request' }> => event.type === 'question.request')
    const old = requests[0]!.request
    const current = requests.at(-1)!.request
    assert.ok(current.requestId !== old.requestId && current.questions[0]?.link === 'https://auth.example.test/authorize'
      && events.some(event => event.type === 'question.settled' && event.requestId === old.requestId), 'a login link replaces the waiting question for stores that ignore duplicate ids')
    auth.questions!.cancel(old.requestId)
    await Promise.resolve()
    assert.equal(signal?.aborted, false, 'a stale question cannot cancel the replacement')
    auth.questions!.cancel(current.requestId)
    await Promise.resolve()
    release.resolve()
    const completed = await login
    const count = events.length
    offerLink?.('https://auth.example.test/late')
    assert.ok(signal?.aborted && !completed && events.length === count, 'the current question cancels the login and a late link cannot reopen it')
    return 3
  } finally {
    auth.dispose()
    release.resolve()
    await login.catch(() => undefined)
  }
}

async function verifyAgyAuthentication(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-agy-auth-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, FAKE_AGY)
  const handles: AgyAuthHandle[] = []
  const sessions: AgentSession[] = []
  let serial = 0
  const scenario = (mode = 'normal', key = '') => {
    const traceFile = join(dir, `${++serial}.jsonl`)
    const data: Record<string, string> = {}
    const storeCalls: string[] = []
    const diagnostics: string[] = []
    writeFileSync(traceFile, '')
    const store: BackendTokenStore = {
      read: ref => { storeCalls.push('read'); return data[ref] }, declared: ref => Object.hasOwn(data, ref),
      write: (ref, value) => { storeCalls.push('write'); data[ref] = value },
      erase: ref => { storeCalls.push('erase'); delete data[ref] },
    }
    const host: BackendHost = { cwd: dir, dataDir: join(dir, `prefs-${serial}`), tokenStore: store, locale: () => 'en', debug: message => { diagnostics.push(message) }, warn: message => { diagnostics.push(message) }, stderr: message => { diagnostics.push(message) } }
    const env: Record<string, string> = { AGY_AUTH_MODE: mode, AGY_AUTH_TRACE: traceFile, GEMINI_API_KEY: key }
    const spec: AcpAgentSpec = { key: 'agy', label: 'Antigravity', command: process.execPath, args: [script], env }
    const trace = (): AgyAuthTrace[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    return { spec, env, host, data, storeCalls, diagnostics, trace }
  }
  const watchAuth = (handle: AgyAuthHandle | AgentSession, method: string) => {
    const events: AgentEvent[] = []
    const listeners = new Set<() => void>()
    handle.subscribe(batch => {
      events.push(...batch)
      for (const event of batch) {
        if (event.type !== 'question.request') continue
        const item = event.request.questions[0]!
        const option = item.options.find(choice => choice.label.includes(`[${method}]`))
        if (option !== undefined) handle.capabilities.questions!.respond(event.request.requestId, { answers: [{ selected: [option.label] }] })
        else if (item.secret) handle.capabilities.questions!.cancel(event.request.requestId)
      }
      for (const listener of listeners) listener()
    })
    return {
      events,
      until(check: () => boolean): Promise<void> {
        if (check()) return Promise.resolve()
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { listeners.delete(poll); reject(new Error('agy auth test timed out')) }, 5000)
          const poll = () => { if (check()) { clearTimeout(timer); listeners.delete(poll); resolve() } }
          listeners.add(poll)
        })
      },
    }
  }
  const called = async (trace: () => readonly AgyAuthTrace[], method: string): Promise<void> => {
    const deadline = Date.now() + 5000
    while (!trace().some(row => row.method === method)) {
      assert.ok(Date.now() < deadline, `agy did not receive ${method}`)
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }
  try {
    const first = scenario('normal', 'fixture-key-one')
    first.data.CHANNEL_DSH_GO_ACP_AGY_FIRST_TOKEN = 'fixture-key-one'
    first.data.CHANNEL_DSH_GO_ACP_AGY_SECOND_TOKEN = 'fixture-key-two'
    const handle = await openAuth(first.spec, first.host)
    handles.push(handle)
    ok(handle.methods.map(method => method.id).join(',') === 'oauth-personal,gemini-api-key,agent-platform', 'the headless login handle exposes the actual advertised methods')
    ok(handle.methods.every(method => method.label === method.name), 'host method labels preserve advertised names')
    ok(handle.methods.map(method => method.requiresKey).join(',') === 'false,true,false' && handle.methods.every(method => method.providesLink === false), 'method flags identify the key route without promising an unobserved OAuth URL')
    const watched = watchAuth(handle, 'gemini-api-key')
    const pendingQuestions = new Set<string>()
    // The answering subscriber is already attached; this observer must still
    // receive each question before a synchronous answer's settlement.
    handle.subscribe(batch => {
      for (const event of batch) {
        if (event.type === 'question.request') pendingQuestions.add(event.request.requestId)
        if (event.type === 'question.settled') pendingQuestions.delete(event.requestId)
      }
    })
    await handle.capabilities.auth!.login!()
    ok(pendingQuestions.size === 0, 'a later subscriber does not retain questions already answered by another subscriber')
    ok(first.storeCalls.length === 0 && !watched.events.some(event => event.type === 'question.request' && event.request.questions.some(question => question.secret)), 'Gemini login uses the injected key without key questions or credential-store access')
    const sent = first.trace().filter(row => row.method === 'authenticate')
    ok(sent.length === 1 && sent[0]?.keyTag === 'one' && sent[0]?.pid !== first.trace()[0]?.pid, 'a fresh process receives the injected key before its actual authenticate request')
    ok(sent[0]?.params?.methodId === 'gemini-api-key' && Object.keys(sent[0]?.params ?? {}).join(',') === 'methodId', 'API-key login uses the advertised method without invented metadata')
    ok(!JSON.stringify(watched.events).includes('fixture-key-one'), 'the key does not enter the event stream')
    ok(!readFileSync(join(first.host.dataDir!, 'agy-auth.json'), 'utf8').includes('fixture-key-one'), 'the persisted method preference contains no credential material')
    ok(!first.trace().some(row => row.method.startsWith('session/')), 'finishing host login still does not invent a conversation')
    await handle.dispose()
    const sessionBackend = createAcpBackend(first.spec)
    const session = await sessionBackend.open({ kind: 'create', cwd: dir }, first.host)
    sessions.push(session)
    await sessionBackend.detect(first.host)
    ok((await sessionBackend.catalog!.list())[0]?.title.text === 'one'
      && first.trace().at(-1)?.pid === first.trace().find(row => row.method === 'session/new')?.pid,
    'the catalog borrows the authenticated session before a key change')
    first.env.GEMINI_API_KEY = 'fixture-key-two'
    const active = watchAuth(session, 'gemini-api-key')
    await session.history()
    await session.capabilities.auth!.login!()
    ok(session.ref.sessionId === 'agy-session' && session.status === 'idle', 'changing the key keeps the real session identity and returns idle')
    const resumed = first.trace().filter(row => row.method === 'session/resume')
    ok(resumed.length === 1 && resumed[0]?.keyTag === 'two', 'the new authenticated process resumes the existing session')
    ok((await sessionBackend.catalog!.list())[0]?.title.text === 'two' && first.trace().at(-1)?.pid === resumed[0]?.pid,
      'after authentication the catalog borrows the adopted process rather than its retired predecessor')
    ok(active.events.some(event => event.type === 'session.title' && event.title === 'live after authentication') && !active.events.some(event => event.type === 'session.title' && event.title.includes('replay')), 'the authentication handoff ignores restore replay and accepts the immediately following live update')
    await session.submit({ text: 'explicit retry', clientMessageId: 'after-login' }, 'turn')
    await active.until(() => active.events.some(event => event.type === 'turn.end'))
    ok(first.trace().filter(row => row.method === 'session/prompt').length === 1 && first.trace().find(row => row.method === 'session/prompt')?.keyTag === 'two', 'only an explicit submission reaches the new process')

    const google = await openAuth(first.spec, first.host)
    handles.push(google)
    watchAuth(google, 'oauth-personal')
    ok(await google.login('oauth-personal'), 'the headless login result confirms the actual request completed')
    ok(first.trace().filter(row => row.method === 'authenticate').at(-1)?.keyTag === 'missing', 'an explicit Google login does not inherit the injected Gemini key')
    await assert.rejects(google.login('not-advertised'), /advertise/iu)
    checks += 1
    const next = await createAcpBackend({ ...first.spec, env: { ...first.spec.env, AGY_AUTH_MODE: 'allow-open', GEMINI_API_KEY: '' } }).open({ kind: 'create', cwd: dir }, first.host)
    sessions.push(next)
    const nextPid = first.trace().at(-1)!.pid
    ok(first.trace().filter(row => row.pid === nextPid).every(row => row.keyTag === 'missing' && row.method !== 'authenticate'), 'opening without a host key after Google selection does not start another browser sign-in')
    first.data.UNRELATED_TOKEN = 'fixture-unrelated'
    await google.capabilities.auth!.logout!()
    ok(Object.keys(first.data).length === 3 && (await google.capabilities.auth!.status()).lines.join(' ').includes('required'), 'agent logout marks authentication required without erasing host keys')
    const selectedKey = await createAcpBackend(first.spec).open({ kind: 'create', cwd: dir }, first.host)
    sessions.push(selectedKey)
    const selectedPid = first.trace().at(-1)!.pid
    ok(first.trace().filter(row => row.pid === selectedPid).every(row => row.keyTag === 'two') && first.trace().some(row => row.pid === selectedPid && row.method === 'authenticate'), 'a host-selected key takes precedence over an earlier logout preference')

    const rejected = scenario('auth-error', 'fixture-key-one')
    const rejectedHandle = await openAuth(rejected.spec, rejected.host)
    handles.push(rejectedHandle)
    const rejectedEvents = watchAuth(rejectedHandle, 'gemini-api-key')
    await assert.rejects(rejectedHandle.capabilities.auth!.login!(), error => error instanceof Error && !error.message.includes('fixture-key-one'))
    checks += 1
    ok(!rejectedEvents.events.some(event => event.type === 'notice' && event.text.includes('completed the authentication')), 'a failed environment-key login does not report success')
    ok(!JSON.stringify([...rejectedEvents.events, ...rejected.diagnostics]).includes('fixture-key-one'), 'an agent that echoes a rejected key cannot expose it in notices or stderr diagnostics')

    const competing = scenario('normal', 'fixture-key-one')
    const captured = await openAuth(competing.spec, competing.host)
    handles.push(captured)
    watchAuth(captured, 'gemini-api-key')
    captured.subscribe(events => {
      if (!events.some(event => event.type === 'question.request')) return
      // The host changes its selection after login starts but before spawn.
      competing.env.GEMINI_API_KEY = 'fixture-key-two'
    })
    await captured.login('gemini-api-key')
    ok(competing.trace().filter(row => row.method === 'authenticate').at(-1)?.keyTag === 'one' && competing.env.GEMINI_API_KEY === 'fixture-key-two', 'authentication captures its environment key before waiting listeners can change the host selection')

    const restore = scenario('normal', 'fixture-key-one')
    const restoredAuth = await openAuth(restore.spec, restore.host)
    handles.push(restoredAuth)
    watchAuth(restoredAuth, 'gemini-api-key')
    await restoredAuth.login('gemini-api-key')
    const restoreEnv = { ...restore.env, AGY_AUTH_MODE: 'resume-error', GEMINI_API_KEY: 'fixture-key-one' }
    const preservedBackend = createAcpBackend({ ...restore.spec, env: restoreEnv })
    const preserved = await preservedBackend.open({ kind: 'create', cwd: dir }, restore.host)
    sessions.push(preserved)
    restoreEnv.GEMINI_API_KEY = 'fixture-key-two'
    const preserveEvents = watchAuth(preserved, 'gemini-api-key')
    await preserved.history()
    await assert.rejects(preserved.capabilities.auth!.login!())
    checks += 1
    ok(preserved.status === 'idle' && preserved.ref.sessionId === 'agy-session' && !restore.trace().some(row => row.method === 'session/prompt'), 'failed restore preserves the previous session without retrying a prompt')
    await preserved.submit({ text: 'old session still usable', clientMessageId: 'preserved' }, 'turn')
    await preserveEvents.until(() => preserveEvents.events.some(event => event.type === 'turn.end'))
    ok(restore.trace().filter(row => row.method === 'session/prompt').at(-1)?.keyTag === 'one' && preserveEvents.events.some(event => event.type === 'turn.end' && event.reason.kind === 'completed'), 'the previous authenticated process remains usable after candidate restore fails')
    restoreEnv.GEMINI_API_KEY = 'fixture-key-one'
    await preservedBackend.detect(restore.host)
    ok((await preservedBackend.catalog!.list())[0]?.title.text === 'one'
      && restore.trace().at(-1)?.pid === restore.trace().find(row => row.method === 'session/new')?.pid,
    'a failed authentication candidate never replaces the connection borrowed by the catalog')

    const originalKey = process.env.GEMINI_API_KEY
    try {
      process.env.GEMINI_API_KEY = 'fixture-key-two'
      const missing = scenario()
      missing.data.CHANNEL_AGY_GEMINI_API_KEY_TOKEN = 'fixture-key-one'
      const noKey = await openAuth(missing.spec, missing.host)
      handles.push(noKey)
      const missingEvents = watchAuth(noKey, 'gemini-api-key')
      await assert.rejects(noKey.login('gemini-api-key'), /GEMINI_API_KEY/u)
      checks += 1
      ok(!missing.trace().some(row => row.method === 'authenticate') && !missingEvents.events.some(event => event.type === 'question.request'), 'an explicitly empty key fails without collecting or reading a legacy stored key')
      const inherited = scenario()
      delete inherited.env.GEMINI_API_KEY
      const ambient = await openAuth(inherited.spec, inherited.host)
      handles.push(ambient)
      watchAuth(ambient, 'gemini-api-key')
      await ambient.login('gemini-api-key')
      ok(inherited.trace().find(row => row.method === 'authenticate')?.keyTag === 'two', 'the host process environment supplies the key when launch env does not override it')
    } finally {
      if (originalKey === undefined) delete process.env.GEMINI_API_KEY
      else process.env.GEMINI_API_KEY = originalKey
    }

    for (const mode of ['normal', 'no-methods', 'no-logout', 'boolean-logout']) {
      const fixture = scenario(mode)
      const logout = await openAuth(fixture.spec, fixture.host)
      handles.push(logout)
      const owned = logout.capabilities.auth?.logout
      if (mode === 'normal') {
        await owned!()
        const calls = fixture.trace().filter(row => row.method === 'logout')
        ok(calls.length === 1 && JSON.stringify(calls[0]?.params) === '{}', 'backend logout sends the v1 wire method with empty parameters')
      } else if (mode === 'no-methods') {
        ok(owned !== undefined && logout.methods.length === 0 && logout.capabilities.auth!.login === undefined, 'advertised logout remains available when no login method is offered')
      } else {
        ok(owned === undefined, `${mode}: an unadvertised logout method is not offered`)
      }
      await logout.dispose()
      ok(!fixture.trace().some(row => row.method === 'auth/logout' || row.method === 'authenticate'), 'logout and disposal do not start a login or an invented method')
    }

    const initializing = scenario('hold-init')
    const controller = new AbortController()
    const opening = openAuth(initializing.spec, initializing.host, controller.signal)
    await called(initializing.trace, 'initialize')
    controller.abort()
    await assert.rejects(opening)
    checks += 1
    ok(initializing.trace().every(row => row.method === 'initialize'), 'cancelling pre-session initialization cannot create a session or send authentication')

    const held = scenario('hold-auth')
    const waiting = await openAuth(held.spec, held.host)
    handles.push(waiting)
    const pendingAuth = watchAuth(waiting, 'oauth-personal')
    const authenticating = waiting.login('oauth-personal')
    await pendingAuth.until(() => pendingAuth.events.some(event => event.type === 'question.request' && event.request.questions[0]?.options.some(option => /cancel/iu.test(option.label))))
    await called(held.trace, 'authenticate')
    await assert.rejects(waiting.login('gemini-api-key'), /busy/iu)
    checks += 1
    const cancelQuestion = pendingAuth.events.findLast(event => event.type === 'question.request')!
    assert.equal(cancelQuestion.type, 'question.request')
    waiting.capabilities.questions!.cancel(cancelQuestion.request.requestId)
    ok(await authenticating === false, 'cancelling a host login returns an explicit non-completion result')
    ok(!pendingAuth.events.some(event => event.type === 'notice' && /completed/iu.test(event.text)), 'cancelling an in-flight host login never announces completion')
    ok(pendingAuth.events.every(event => event.type !== 'question.request' || event.request.questions.every(question => question.link === undefined)), 'no OAuth URL is invented when the agent has not supplied one')
    await assert.rejects(waiting.login('unadvertised'), /advertise/iu)
    checks += 1

    const cancelLive = scenario('hold-session-auth')
    const liveSession = await createAcpBackend(cancelLive.spec).open({ kind: 'create', cwd: dir }, cancelLive.host)
    sessions.push(liveSession)
    const livePending = watchAuth(liveSession, 'oauth-personal')
    await liveSession.history()
    const heldLogin = liveSession.capabilities.auth!.login!()
    await livePending.until(() => livePending.events.some(event => event.type === 'question.request' && event.request.questions[0]?.options.some(option => /cancel/iu.test(option.label))))
    await called(cancelLive.trace, 'authenticate')
    await liveSession.dispose()
    await heldLogin
    ok(liveSession.status === 'disposed' && !cancelLive.trace().some(row => row.method === 'session/resume' || row.method === 'session/prompt'), 'disposing a session cancels candidate authentication without restoring or replaying input')
    for (const observed of [watched, active, rejectedEvents, pendingAuth, livePending]) {
      ok(observed.events.filter(event => event.type === 'question.request').every(event => event.type === 'question.request' && observed.events.filter(settled => settled.type === 'question.settled' && settled.requestId === event.request.requestId).length === 1), 'each observed authentication question settles exactly once')
    }
    for (const mode of ['handoff-approval', 'handoff-buffered-user', 'handoff-approval-new', 'handoff-approval-fail', 'handoff-approval-cancel']) {
      const fixture = scenario(mode)
      const changing = await createAcpBackend(fixture.spec).open({ kind: 'create', cwd: dir }, fixture.host)
      sessions.push(changing)
      await changing.history()
      const observed = watchAuth(changing, 'oauth-personal')
      let oldRequestId: string | undefined
      let reentrant: ReturnType<AgentSession['submit']> | undefined
      changing.subscribe(events => {
        for (const event of events) {
          if (event.type === 'permission.request' && event.request.callId === 'handoff-old-tool') {
            oldRequestId = event.request.requestId
            // The candidate may finish only after this real event was seen.
            writeFileSync(fixture.spec.env!.AGY_AUTH_TRACE! + '.ack', '')
          }
          if (mode === 'handoff-approval' && event.type === 'permission.settled' && event.requestId === oldRequestId) {
            changing.capabilities.permissions!.respond(event.requestId, { kind: 'allow-once' })
            reentrant = changing.submit({ text: 'reentrant submit', clientMessageId: 'reentrant' }, 'turn')
          }
        }
      })
      const authentication = changing.capabilities.auth!.login!().then(() => true, () => false)
      await observed.until(() => oldRequestId !== undefined)
      if (mode === 'handoff-approval-cancel') {
        const waiting = observed.events.findLast(event => event.type === 'question.request')!
        assert.equal(waiting.type, 'question.request')
        changing.capabilities.questions!.cancel(waiting.request.requestId)
      }
      const completed = await authentication
      if (mode === 'handoff-approval-fail' || mode === 'handoff-approval-cancel') {
        ok(completed === (mode === 'handoff-approval-cancel') && changing.status === 'requires-action' && changing.capabilities.permissions!.pending()[0]?.requestId === oldRequestId, `${mode}: failed or cancelled replacement preserves the old approval`)
        if (mode === 'handoff-approval-cancel') continue
        ok(!observed.events.some(event => event.type === 'permission.settled' || event.type === 'tool.result' || event.type === 'turn.end'), `${mode}: old work is not settled before replacement succeeds`)
        changing.capabilities.permissions!.respond(oldRequestId!, { kind: 'reject' })
        await called(fixture.trace, '[response]')
        ok(fixture.trace().some(row => row.id === 'old-permission' && row.result?.outcome?.outcome === 'selected' && row.result.outcome.optionId === 'no'), `${mode}: the preserved approval still answers its original process`)
        continue
      }
      if (mode === 'handoff-approval') {
        ok(completed && changing.status === 'idle' && changing.capabilities.permissions!.pending().length === 0, 'successful handoff clears old approvals and returns idle')
        ok(observed.events.filter(event => event.type === 'permission.settled' && event.requestId === oldRequestId).length === 1 && observed.events.some(event => event.type === 'permission.settled' && event.requestId === oldRequestId && event.outcome === 'cancelled'), 'the old approval settles once even with a synchronous stale answer')
        ok(reentrant !== undefined && !(await reentrant).accepted && !fixture.trace().some(row => row.method === 'session/prompt'), 'settlement callbacks cannot reenter submission')
        ok(observed.events.filter(event => event.type === 'tool.result' && event.callId === 'handoff-old-tool').length === 1 && observed.events.some(event => event.type === 'turn.end' && event.reason.kind === 'interrupted'), 'unfinished old tool and turn settle once before resumed duplicates')
      } else if (mode === 'handoff-buffered-user') {
        ok(observed.events.filter(event => event.type === 'user.message' && event.text === 'buffered old input').length === 1 && observed.events.some(event => event.type === 'turn.end' && event.reason.kind === 'interrupted'), 'buffered user input ends with its old connection')
      }
      if (mode === 'handoff-approval-new') {
        ok(changing.status === 'requires-action' && changing.capabilities.permissions!.pending().length === 1 && changing.capabilities.permissions!.pending()[0]?.callId === 'handoff-new-tool', 'the replacement keeps its own immediately following approval and status')
      } else {
        const receipt = await changing.submit({ text: 'explicit after handoff', clientMessageId: 'after-handoff' }, 'turn')
        assert.ok(receipt.accepted, `${mode}: a later explicit input is accepted`)
        await observed.until(() => observed.events.some(event => event.type === 'turn.end' && event.reason.kind === 'completed'))
        if (mode === 'handoff-approval') ok(fixture.trace().filter(row => row.method === 'session/prompt').length === 1, 'only the later explicit prompt reaches the agent')
        else ok(observed.events.filter(event => event.type === 'user.message' && event.text === 'buffered old input').length === 1, 'the new prompt does not re-emit old buffered input')
      }
    }
    if (process.platform === 'win32') console.log('configuration handoff late reply NOT_RUN (POSIX signal fixture)')
    else {
      const fixture = scenario('config-handoff')
      const changing = await createAcpBackend(fixture.spec).open({ kind: 'create', cwd: dir }, fixture.host)
      sessions.push(changing)
      await changing.history()
      const observed = watchAuth(changing, 'oauth-personal')
      const setting = changing.capabilities.models!.set({ model: 'stale' })
      await observed.until(() => observed.events.some(event => event.type === 'session.title' && event.title === 'configuration pending'))
      const authenticating = changing.capabilities.auth!.login!()
      try {
        const receipt = await setting
        ok(receipt.kind === 'refused' && changing.capabilities.models!.current().model === 'current'
          && observed.events.filter(event => event.type === 'model.changed').map(event => event.model).join(',') === 'current',
        'a retired connection cannot overwrite the adopted configuration or report a successful switch')
      } finally {
        writeFileSync(fixture.spec.env!.AGY_AUTH_TRACE! + '.release', '')
        await authenticating
      }
    }
    return checks
  } finally {
    await Promise.all([...handles.map(handle => handle.dispose()), ...sessions.map(session => session.dispose())])
    rmSync(dir, { recursive: true, force: true })
  }
}
