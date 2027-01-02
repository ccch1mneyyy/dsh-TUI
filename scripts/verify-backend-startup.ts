/** Generic backend boot against the real mount ledger and a fake backend.
 * Run: node --import tsx/esm scripts/verify-backend-startup.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import { setImmediate as nextTurn } from 'node:timers/promises'
import type { AgentBackend, BackendHost, BackendSessionPrefs, OpenTarget, SessionCatalog } from '../src/agent/backend.js'
import type { AgentSession } from '../src/agent/session.js'
import type { AgentEvent } from '../src/agent/events.js'

const home = mkdtempSync(join(tmpdir(), 'dsh-backend-startup-'))
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.DSH_TUI_RESUME_SESSION
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/') || specifier.includes('/dsh-adapter/')) {
    throw new Error(`session startup loaded a host dependency: ${specifier}`)
  }
  return next(specifier, context)
} })
const { openBackendStartup, prepareBackendStartup } = await import('../src/runtime/backendStartup.js')
const { createSessionStartup } = await import('../src/runtime/sessionStartup.js')
const { ownMounts, publishMounts, readSessionOwners } = await import('../src/sessionMounts.js')
const dir = join(home, '.dsh-tui')
const ledger = join(dir, 'session-mounts.json')
mkdirSync(dir, { recursive: true })
const host: BackendHost = { cwd: home, locale: () => 'en', debug: () => {}, warn: () => {} }
const opened: OpenTarget[] = []
const used: string[] = []
let lastSession: string | undefined = 'remembered'
let disposed = 0
let history: () => Promise<readonly AgentEvent[]> = async () => []
const prefs: BackendSessionPrefs = {
  lastSession: () => lastSession,
  setLastSession: id => { lastSession = id },
  touch: id => { used.push(id) },
  forget: id => { if (lastSession === id) lastSession = undefined },
}
const backend: AgentBackend = {
  id: 'fake',
  descriptor: { label: 'Fake', vendor: 'Test' },
  detect: async () => ({ installed: true }),
  launch: { sessionPrefs: () => prefs, resumeCommand: id => `fake --resume ${id}` },
  async open(target) {
    opened.push(target)
    if (target.kind === 'resume' && target.sessionId === 'unknown') {
      publishMounts([])
      assert.ok(ownMounts().includes(`${this.id}:unknown`), 'reservation survives publication while opening')
      throw new Error('unknown session')
    }
    const session = {
      ref: { backendId: this.id, sessionId: target.kind === 'resume' ? target.sessionId : 'new' },
      cwd: home,
      status: 'idle' as const,
      capabilities: { native: {} },
      history: () => history(),
      subscribe: () => () => undefined,
      submit: async () => ({ accepted: true }),
      removePending: () => false,
      cancel: async () => ({ stillQueued: [], outcome: 'confirmed' as const }),
      dispose: async () => { disposed += 1 },
    }
    return session satisfies AgentSession
  },
}
const start = (argv: readonly string[]) => openBackendStartup(host, backend, { argv })
try {
  let discovered: SessionCatalog | undefined
  const catalog: SessionCatalog = { list: async () => [] }
  let detections = 0
  const discoveryBackend: AgentBackend = {
    ...backend,
    get catalog() { return discovered },
    async detect() {
      detections += 1
      await Promise.resolve()
      discovered = catalog
      return { installed: false }
    },
    launch: {
      ...backend.launch!,
      sessionPrefs() {
        assert.equal(discovered, catalog, 'startup waits for capability discovery before capturing backend surfaces')
        return prefs
      },
    },
  }
  const prepared = await prepareBackendStartup(host, discoveryBackend, { argv: [] })
  assert.equal(prepared.catalog, catalog, 'direct startup exposes the catalog without a kernel-picker probe')
  assert.equal(detections, 1, 'startup detects only its selected backend once')
  assert.equal(opened.length, 0, 'preparing capability discovery does not open a conversation')
  console.log('PASS startup awaits offline capability discovery; detection status does not replace open')

  writeFileSync(ledger, JSON.stringify({ version: 1, owners: [{ pid: process.ppid, startedAt: Date.now(), sessionIds: ['fake:occupied'] }] }))
  await assert.rejects(start(['--resume', 'occupied']), /cannot resume Fake session.*occupied/)
  assert.equal(opened.length, 0, 'occupied resume opens neither resumed nor fresh session')
  console.log('PASS occupied resume refuses before opening')

  await assert.rejects(start(['--resume', 'unknown']), /unknown session.*no fresh session was started/)
  assert.deepEqual(opened.map(target => target.kind), ['resume'])
  assert.ok(!ownMounts().includes('fake:unknown'), 'failed open abandons reservation')
  assert.ok(!readSessionOwners().has('fake:unknown'), 'failed open releases ledger claim')
  console.log('PASS unknown resume abandons reservation without creating')

  writeFileSync(ledger, JSON.stringify({ version: 1, owners: [] }))
  const created = await start([])
  assert.equal(created.session.ref.sessionId, 'new')
  assert.equal(created.resumedSessionId, undefined, 'a fresh session has no resume target')
  assert.equal(opened.at(-1)?.kind, 'create')
  assert.ok(readSessionOwners().has('fake:new'), 'create publishes its fresh session reservation')
  await created.session.dispose()
  console.log('PASS create tolerates unavailable announcement ledger')

  rmSync(ledger)
  const seed: readonly AgentEvent[] = []
  history = async () => {
    publishMounts([])
    assert.ok(ownMounts().includes('fake:remembered'), 'resume reservation lasts through history')
    return seed
  }
  const resumed = await start(['--resume'])
  assert.equal(resumed.initialHistory, seed)
  assert.equal(resumed.resumedSessionId, 'remembered', 'boot observes the backend\'s own bare resume target even with empty history')
  assert.equal(lastSession, 'remembered')
  assert.deepEqual(used, ['remembered'])
  assert.equal(resumed.resumeCommand('remembered'), 'fake --resume remembered')
  await resumed.session.dispose()
  console.log('PASS remembered resume reads history and persists last use')

  history = async () => { throw new Error('history unreadable') }
  const before = disposed
  await assert.rejects(start(['--resume', 'fake:broken']), /history unreadable.*no fresh session was started/)
  assert.equal(disposed, before + 1, 'history failure disposes opened handle')
  assert.ok(!readSessionOwners().has('fake:broken'), 'history failure releases reservation')
  assert.deepEqual(opened.map(target => target.kind), ['resume', 'create', 'resume', 'resume'])
  console.log('PASS history failure disposes session and abandons reservation')
  // Use the real ledger and stop history at a known point: the channel must
  // have a placeholder now, not a second open or an optimistic transcript.
  for (const id of ['claude', 'codex']) {
    const gate = Promise.withResolvers<readonly AgentEvent[]>()
    history = () => gate.promise
    const pending = createSessionStartup(id, home)
    const launched = await openBackendStartup(host, { ...backend, id }, { argv: ['--resume', `${id}:saved`] }, pending)
    assert.equal(launched.session, pending.session)
    assert.equal(launched.session.status, 'starting')
    assert.deepEqual(launched.session.ref, { backendId: id, sessionId: '' })
    assert.deepEqual(launched.initialHistory, [])
    assert.equal(launched.resumedSessionId, 'saved')
    const count = disposed
    if (id === 'claude') pending.handoff()
    pending.dispose()
    gate.resolve(seed)
    const result = await pending.promise
    assert.equal(result.history, seed)
    assert.deepEqual(result.session.ref, { backendId: id, sessionId: 'saved' })
    assert.deepEqual(opened.at(-1), { kind: 'resume', sessionId: 'saved' })
    await nextTurn()
    assert.equal(disposed, count + (id === 'claude' ? 0 : 1), 'only unclaimed sessions are closed by the runtime')
    if (id === 'claude') await result.session.dispose()
  }
  console.log('PASS deferred startup keeps history and transfers cleanup to the channel only after handoff')

  const failed = createSessionStartup('codex', home)
  const startCount = opened.length
  await openBackendStartup(host, { ...backend, id: 'codex' }, { argv: ['--resume', 'unknown'] }, failed)
  await assert.rejects(failed.promise, /unknown session.*no fresh session was started/)
  assert.equal(opened.length, startCount + 1, 'failed deferred resume must not retry as create')
  assert.ok(!ownMounts().includes('codex:unknown'))
  console.log('PASS deferred failure reaches the placeholder without changing backend or replaying startup')

  const row = createSessionStartup('dsh', home)
  row.handoff()
  const error = new Error('composition failed')
  assert.equal(row.reject(error), true)
  const late = await { ...backend, id: 'dsh' }.open({ kind: 'create', cwd: home }, host)
  const beforeLate = disposed
  assert.equal(row.resolve({ session: late, history: [] }), false)
  await assert.rejects(row.promise, reason => reason === error)
  await nextTurn()
  assert.equal(disposed, beforeLate + 1, 'a session completing after failed composition is not leaked')
  console.log('PASS composition failure wins over a late session')

  console.log('ALL PASS backend startup')
} finally {
  publishMounts([])
  rmSync(home, { recursive: true, force: true })
}
