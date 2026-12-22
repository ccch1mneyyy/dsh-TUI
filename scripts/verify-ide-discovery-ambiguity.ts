/** Verify window selection and refusal using private fixture locks and an in-memory transport. */
import fakeHome from './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { settled, sleep } from './lib/term-test.mjs'
import { IdeChannel, ideLockDir } from '../src/dsh-adapter/ide-channel.js'
import { createChannel, type ChannelLaunchOptions } from '../src/dsh-adapter/channel.js'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'
import { createStartingSession } from '../src/agent/starting-session.js'
import { setLang, t } from '../src/i18n.js'

const cwd = join(fakeHome, 'workspace', 'project')
const broad = join(fakeHome, 'workspace')
const restored = join(fakeHome, 'restored')
const first = 41001, second = 41002, specific = 41003
const dials: number[] = []
const accepted = new Map([[first, 'first'], [second, 'second'], [specific, 'specific']])
const savedSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!
const directPort = process.env.DSH_TUI_IDE_PORT, directToken = process.env.DSH_TUI_IDE_TOKEN
delete process.env.DSH_TUI_IDE_PORT
delete process.env.DSH_TUI_IDE_TOKEN
class MemorySocket {
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  readonly port: number
  constructor(url: string) {
    this.port = Number(new URL(url).port)
    dials.push(this.port)
    queueMicrotask(() => this.onopen?.())
  }
  send(text: string): void {
    const hello = JSON.parse(text)
    queueMicrotask(() => {
      if (hello.method !== 'ide/hello' || hello.params.token !== accepted.get(this.port)) this.onclose?.()
      else this.onmessage?.({ data: JSON.stringify({ method: 'ide/hello_ack', params: { protocolVersion: 2, workspaceFolders: this.port === specific ? [cwd, restored] : [cwd] } }) })
    })
  }
  close(): void {}
}
const lock = (dir: string, name: string, port: number, root: string, token = accepted.get(port)): void => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.lock`), JSON.stringify({ port, token, workspaceFolders: [root], pid: process.pid }))
}
const count = (text: string): void => { console.log(`PASS ${text}`) }
const ctx = { on: () => () => {}, get: () => undefined, logger: { warn() {}, info() {}, debug() {} } } as never
const launch = { model: 'fixture', provider: '', cwd, activity: false }
const makeChannel = () => {
  const agent = { id: 'window-fixture', status: 'idle', session: { id: 'fixture', seq: 0, events: [] }, ctx, inbox: { remove: () => true } }
  return createChannel(ctx, agent as never, launch)
}
const sessionAt = (dir: string): AgentSession => ({
  ...createStartingSession('fixture', dir), ref: { backendId: 'fixture', sessionId: 'settled' }, status: 'idle',
})
const message = (text: string): AgentEvent => ({
  type: 'user.message', id: text, anchor: text, seq: 1, turn: 1, time: 1, source: 'user', text,
  blocks: [{ type: 'text', text }],
})
try {
  Object.defineProperty(globalThis, 'WebSocket', { ...savedSocket, value: MemorySocket })
  const tied = ideLockDir()
  lock(tied, 'a', first, cwd); lock(tied, 'b', second, cwd)
  const unique = join(fakeHome, 'unique')
  lock(unique, 'a', first, broad); lock(unique, 'b', second, broad); lock(unique, 'c', specific, cwd)
  const duplicate = join(fakeHome, 'duplicate')
  lock(duplicate, 'a', first, cwd); lock(duplicate, 'b', first, cwd)
  const differentToken = join(fakeHome, 'different-token')
  lock(differentToken, 'a', first, cwd); lock(differentToken, 'b', first, cwd, 'other')
  const failedSpecific = join(fakeHome, 'failed-specific')
  lock(failedSpecific, 'a', first, broad); lock(failedSpecific, 'b', second, broad); lock(failedSpecific, 'c', specific, cwd, 'expired')
  async function scenario(name: string, dir: string, env: NodeJS.ProcessEnv, expected: number[], reports: number, connected: boolean): Promise<void> {
    let notices = 0
    const channel = new IdeChannel(() => { notices++ })
    dials.length = 0
    try {
      await channel.start(env, dir, cwd)
      assert.deepEqual(dials, expected, name)
      assert.equal(notices, reports, name)
      assert.equal(channel.connected, connected, name)
      count(name)
    } finally { channel.stop() }
  }
  await scenario('missing lock directory stays quiet', join(fakeHome, 'absent'), {}, [], 0, false)
  await scenario('same-tier distinct windows stop discovery', tied, {}, [], 1, false)
  await scenario('same port with different tokens is ambiguous', differentToken, {}, [], 1, false)
  await scenario('identical advertisements count once', duplicate, {}, [first], 0, true)
  await scenario('unique specific match wins before broader ambiguity', unique, {}, [specific], 0, true)
  await scenario('failed specific match stops at broader ambiguity', failedSpecific, {}, [specific], 1, false)
  await scenario('successful explicit target wins over ties', tied, { DSH_TUI_IDE_PORT: String(second), DSH_TUI_IDE_TOKEN: 'second' }, [second], 0, true)
  await scenario('failed explicit target cannot enter a tied tier', tied, { DSH_TUI_IDE_PORT: String(second), DSH_TUI_IDE_TOKEN: 'expired' }, [second], 1, false)
  let notices = 0
  const channel = new IdeChannel(() => { notices++ })
  try {
    const old = channel.start({}, tied, cwd)
    await channel.rebind(join(fakeHome, 'unrelated'))
    await old
    assert.equal(notices, 0)
    count('same-turn rebind invalidates the earlier refusal')
  } finally { channel.stop() }
  for (const lang of ['zh', 'en'] as const) {
    setLang(lang)
    const live = makeChannel()
    try {
      await nextTurn()
      assert.equal(live.notifications.filter(n => n.text === t('ide-discovery-ambiguous')).length, 1)
      assert.deepEqual(live.rows.filter(r => r.kind === 'local-output').map(r => r.text), [t('ide-discovery-ambiguous-reason'), t('ide-discovery-ambiguous-recovery')])
      count(`${lang}: one warning and actionable local output`)
    } finally { live.releaseContributions() }
  }
  const disposed = makeChannel()
  disposed.releaseContributions(); await nextTurn()
  assert.equal(disposed.notifications.length, 0)
  assert.equal(disposed.rows.length, 0)
  count('released channel has no late output')
  // A new tie can appear on a background attempt, after start() resolved.
  const lateDir = join(fakeHome, 'late')
  let lateReports = 0
  const late = new IdeChannel(() => { lateReports++ })
  dials.length = 0
  try {
    await late.start({}, lateDir, cwd, { retryDelaysMs: [10, 15, 15] })
    lock(lateDir, 'a', first, cwd); lock(lateDir, 'b', second, cwd)
    assert.ok(await settled(() => lateReports === 1))
    assert.deepEqual(dials, [])
    rmSync(join(lateDir, 'b.lock'))
    await sleep(80) // 固定窗:探针 已拒绝的一轮在剩余重试窗口内不得重新拨号
    assert.deepEqual(dials, [])
    assert.equal(lateReports, 1)
    await late.rebind(cwd)
    assert.equal(late.connected, true)
    assert.deepEqual(dials, [first])
    count('background tie refuses once, stops retries, and allows an explicit rebind')
  } finally { late.stop() }
  // The real session's cwd is unknown until a resume has opened. An embedder
  // can also pass a settled session without first reading its history.
  lock(tied, 'restored', specific, restored)
  const failures: string[] = []
  const check = (name: string, pass: boolean): void => {
    if (pass) count(name)
    else failures.push(name)
  }
  const warnings = (state: ReturnType<typeof createChannel>) =>
    state.notifications.filter(n => n.text === t('ide-discovery-ambiguous')).length
  for (const dir of [restored, cwd]) {
    const open = Promise.withResolvers<Awaited<NonNullable<ChannelLaunchOptions['startup']>>>()
    dials.length = 0
    const live = createChannel(ctx, createStartingSession('fixture', cwd), { ...launch, startup: open.promise })
    try {
      await nextTurn()
      const quiet = warnings(live) === 0 && live.rows.length === 0 && dials.length === 0
      open.resolve({ session: sessionAt(dir), history: [] })
      await nextTurn()
      if (dir === restored) {
        check('restored cwd gets its unique link without a placeholder warning', quiet && live.ready && live.cwd === dir
          && warnings(live) === 0 && live.rows.length === 0 && dials.join() === String(specific))
      } else {
        check('same-cwd startup reports the tie only after adoption', quiet && live.ready && warnings(live) === 1
          && live.rows.filter(row => row.kind === 'local-output').length === 2 && dials.length === 0)
      }
    } finally { live.releaseContributions() }
  }
  for (const outcome of ['history', 'live', 'unavailable', 'release', 'rebind'] as const) {
    const history = Promise.withResolvers<readonly AgentEvent[]>()
    let deliver: Parameters<AgentSession['subscribe']>[0] | undefined
    const session: AgentSession = { ...sessionAt(cwd), history: () => history.promise,
      subscribe(listener) { deliver = listener; return () => { deliver = undefined } },
    }
    const live = createChannel(ctx, session, { ...launch, openSession: async () => sessionAt(restored) })
    try {
      await nextTurn()
      if (outcome === 'live') deliver!([message('live input')], { replay: false })
      if (outcome === 'release') live.releaseContributions()
      if (outcome === 'rebind') assert.ok(await live.newSession())
      const rowCount = live.rows.length
      if (outcome === 'unavailable') history.reject(new Error('fixture history unavailable'))
      else history.resolve([message('recorded input')])
      await nextTurn()
      const rows = live.rows.map(row => row.text)
      if (outcome === 'history' || outcome === 'live') {
        check(outcome === 'history' ? 'fallback history paints before local guidance' : 'live input still takes precedence over late history',
          rows[0] === (outcome === 'history' ? 'recorded input' : 'live input')
          && !rows.includes(outcome === 'history' ? 'live input' : 'recorded input')
          && warnings(live) === 1 && rows.at(-1) === t('ide-discovery-ambiguous-recovery'))
      } else if (outcome === 'unavailable') {
        check('an unavailable history still permits actionable guidance', warnings(live) === 1
          && rows.at(-1) === t('ide-discovery-ambiguous-recovery'))
      } else {
        check(`late history cannot append old guidance after ${outcome}`, rows.length === rowCount && !rows.includes('recorded input'))
      }
    } finally { live.releaseContributions() }
  }
  assert.deepEqual(failures, [])
  rmSync(tied, { recursive: true })
  const lateCore = makeChannel()
  try {
    await nextTurn()
    lock(tied, 'a', first, cwd); lock(tied, 'b', second, cwd)
    assert.ok(await settled(() => lateCore.notifications.some(n => n.text === t('ide-discovery-ambiguous'))))
    assert.equal(lateCore.rows.filter(row => row.kind === 'local-output').length, 2)
    count('the actual Channel reports a tie first discovered on a retry')
  } finally { lateCore.releaseContributions() }
} finally {
  Object.defineProperty(globalThis, 'WebSocket', savedSocket)
  if (directPort !== undefined) process.env.DSH_TUI_IDE_PORT = directPort
  if (directToken !== undefined) process.env.DSH_TUI_IDE_TOKEN = directToken
  rmSync(fakeHome, { recursive: true, force: true })
}
