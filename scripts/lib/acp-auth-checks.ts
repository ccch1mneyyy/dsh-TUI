/** ACP authentication over fake agents; no credentials or external sign-in. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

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
    return checks
  } finally {
    await Promise.all(sessions.map(session => session.dispose()))
    rmSync(dir, { recursive: true, force: true })
  }
}
