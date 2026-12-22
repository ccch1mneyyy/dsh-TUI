/** Run with node --import tsx/esm scripts/verify-question-wait-notice.tsx. */
import './lib/fake-home.mjs'
import '../src/force-production-react.js'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { PassThrough, Writable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import React from 'react'
import xterm from '@xterm/headless'
import { Context } from '@deepseek-ai/cordis'
import { UserQuestionService, type AskUserQuestionRequest } from '@deepseek-ai/dsh-user-questions'
import { mountChannelUi } from '../src/dsh-adapter/channel-ui.js'
import { registerTuiChannel } from '../src/adapter/channel/host-registry.js'
import { createStartingSession } from '../src/agent/starting-session.js'
import { ApprovalStore } from '../src/dsh-adapter/approvals.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { observeQuestionWaits } from '../src/dsh-adapter/question-wait-notice.js'
import { QuestionStore } from '../src/dsh-adapter/questions.js'
import { prepareQuestionAnswerer } from '../src/dsh-adapter/questions-answerer.js'
import { setLang, t } from '../src/i18n.js'
import { Chat } from '../src/screens/Chat.js'
import { applySidePanelOpen, applySidePanelPanels, applySidePanelRatio } from '../src/tuiDisplayPrefs.js'
import { AlternateScreen, render } from '../src/ui.js'
import { settled, sleep, viewportLines } from './lib/term-test.mjs'

// Follow the locked web-app dependencies and public package exports, regardless
// of whether the package manager hoists them. No Web peer or RPC credentials.
const web = createRequire(import.meta.resolve('@deepseek-ai/dsh-web-app/package.json'))
const controller = createRequire(web.resolve('@deepseek-ai/dsh-api-session-controller/package.json'))
const { default: Gateway } = await import(pathToFileURL(controller.resolve('@deepseek-ai/dsh-api-gateway')).href)
const remotes = await import(pathToFileURL(web.resolve('@deepseek-ai/dsh-api-remotes')).href)

setLang('en')
const label = t('question-awaiting-answer')
const root = new Context()
root.provide('connection', { rpc: { intercept: () => () => {} } } as never)
const gateway = new Gateway(root, {})
const service = new UserQuestionService(root)
const agents = new Map<string, NonNullable<AskUserQuestionRequest['agent']>>()
root.provide('agents', { get: (id: string) => agents.get(id) } as never)
for (const id of ['one', 'two']) {
  await root.plugin(ctx => {
    agents.set(id, { id, ctx, session: { id, header: {}, events: [] } } as never)
  })
}
const answer = { answers: [{ id: 'q', selected: ['prior'] }] }
const error = new Error('earlier responder')
let earlier: 'return' | 'throw' | undefined
let calls = 0
root.on('user-questions/request', (request, next) => {
  if (earlier === undefined) return next()
  calls += 1
  if (earlier === 'throw') throw error
  return answer as never
})
await root.plugin(remotes)
const session = (id: string) => ({
  ...createStartingSession('dsh', process.cwd()), ref: { backendId: 'dsh', sessionId: id }, status: 'idle' as const,
})
const channel = createChannel(root, session('one'), {
  cwd: process.cwd(), model: 'test', provider: 'test', activity: false,
  openSession: async () => session(channel.agentId === 'one' ? 'two' : 'one'),
})
const questions = new QuestionStore()
const approvals = new ApprovalStore()
let unregister = registerTuiChannel(root, channel)
let ui = mountChannelUi(root, channel, undefined, 'new')
let failNotify = false
const noticeChannel = new Proxy(channel, {
  get(target, key, receiver) {
    if (key === 'notify' && failNotify) return () => { throw new Error('notice unavailable') }
    return Reflect.get(ui.channel, key)
  },
})
const mount = () => root.plugin(ctx => {
  const responder = prepareQuestionAnswerer(ctx, service, questions)
  assert.equal(responder.kind, 'waterfall')
  responder.register(channel)
  observeQuestionWaits(ctx, {channel: noticeChannel, own: ui.own}, questions, approvals)
})
let row = await mount()
const panel = new xterm.Terminal({ cols: 160, rows: 48, allowProposedApi: true })
const output = Object.assign(new Writable({
  write(bytes, _, done) { panel.write(bytes, done) },
}), { isTTY: true, columns: 160, rows: 48 })
const input = Object.assign(new PassThrough(), {
  isTTY: true, setRawMode() { return this }, ref() { return this }, unref() { return this },
})
applySidePanelRatio(0.6)
applySidePanelPanels('todo,companion')
applySidePanelOpen(true)
const app = await render(<AlternateScreen><Chat fullscreen channel={channel} questionStore={questions} approvalStore={approvals} trajectorySeen /></AlternateScreen>, {
  stdout: output as never, stdin: input as never, stderr: output as never,
  patchConsole: false, exitOnCtrlC: false, terminalImages: false,
})
const items = [{ id: 'q', question: 'Choose fixture', options: [{ label: 'X' }] }]
function ask(id?: string) {
  const ctrl = new AbortController()
  const result = service.ask({ questions: items, signal: ctrl.signal, ...(id ? { agent: agents.get(id) } : {}) })
  const finished = Promise.allSettled([result])
  return { result, abort: () => ctrl.abort(), finished }
}
const notices = () => channel.notifications.filter(n => n.text === label).length
const visible = () => viewportLines(panel).join('\n').includes(label)
const verify = async (expected: boolean) => assert.ok(await settled(() =>
  notices() === Number(expected) && visible() === expected), 'channel and screen show ' + Number(expected) + ' notice')

try {
  assert.equal(gateway.hasLiveClient(), false)
  const a = ask('one')
  const b = ask('one')
  await verify(true)
  assert.equal(gateway.getPendingRemoteEvents().length, 2)
  assert.equal(questions.getSnapshot(), null)
  a.abort()
  await a.finished
  assert.equal(gateway.getPendingRemoteEvents().length, 1)
  await verify(true)

  const local = ask()
  assert.ok(questions.getSnapshot())
  await verify(false)
  questions.answerCurrent({ selected: ['X'] })
  await local.result
  await verify(true)

  const permission = new AbortController()
  const decision = approvals.park({ agent: agents.get('one'), toolName: 'fixture', signal: permission.signal } as never)
  await verify(false)
  permission.abort()
  assert.equal(await decision, 'cancelled')
  await verify(true)
  b.abort()
  await b.finished
  await verify(false)
  console.log('PASS two offline asks share one visible notice; local forms and permissions suppress it')

  input.write('\x02')
  assert.ok(await settled(() => viewportLines(panel).some(line => line.includes('Esc chat'))))
  input.write('2')
  assert.ok(await settled(() => viewportLines(panel).some(line => line.includes('Companion'))), viewportLines(panel).join('\n'))
  const parked = ask('one')
  assert.ok(await settled(() => notices() === 1))
  const marker = 'TRANSIENT-PET'
  const clearMarker = channel.notify(marker, { timeoutMs: 60_000 })
  assert.ok(await settled(() => viewportLines(panel).some(line => line.includes(marker))), viewportLines(panel).join('\n'))
  // Wait for the ordinary pet bubble to expire while the real gateway ask is still parked.
  assert.ok(await settled(() => !viewportLines(panel).some(line => line.includes(marker)), { timeoutMs: 9000 }))
  assert.equal(gateway.getPendingRemoteEvents().length, 1)
  assert.ok(await settled(() => viewportLines(panel).some(line => line.includes(label) && line.indexOf(label) < panel.cols / 2)),
    'the active companion leaves the outstanding question visible in the chat column\n' + JSON.stringify(channel.notifications) + '\n' + viewportLines(panel).join('\n'))
  assert.ok(channel.notifications.some(item => item.text === marker))
  parked.abort()
  await parked.finished
  await verify(false)
  clearMarker()
  input.write('[')
  assert.ok(await settled(() => viewportLines(panel).some(line => line.includes('Todo'))), viewportLines(panel).join('\n'))
  input.write('\x1b')
  console.log('PASS the pending question outlives an ordinary pet bubble and clears on settlement')

  earlier = 'return'
  assert.equal(await ask('one').result, answer)
  earlier = 'throw'
  // From 0.2.3 the service wraps a responder's throw (UserQuestionError PROVIDER_ERROR, cause = it).
  await assert.rejects(ask('one').result, reason => reason === error || (reason as { cause?: unknown }).cause === error)
  assert.equal(calls, 2)
  earlier = undefined
  const foreign = ask('two')
  await sleep(250) // 固定窗:探针 A foreign request must never gain a notice on this screen.
  assert.equal(gateway.getPendingRemoteEvents()[0].agentId, 'two')
  await verify(false)
  foreign.abort()
  await foreign.finished
  console.log('PASS earlier return/error identities and foreign session isolation')

  for (const fault of ['snapshot', 'notification']) {
    const original = gateway.getPendingRemoteEvents
    if (fault === 'snapshot') gateway.getPendingRemoteEvents = () => { throw new Error('snapshot unavailable') }
    failNotify = fault === 'notification'
    const pending = ask('one')
    await sleep(250) // 固定窗:探针 Optional projection failures must leave the real ask unanswered.
    await verify(false)
    pending.abort()
    const [outcome] = await pending.finished
    assert.equal(outcome.status, 'rejected')
    assert.equal(outcome.reason.code, 'ASK_ABORTED')
    gateway.getPendingRemoteEvents = original
    failNotify = false
  }
  console.log('PASS failed optional snapshot or paint leaves original ask and abort intact')

  const beforeSwitch = ask('one')
  await verify(true)
  assert.equal(await channel.newSession(), true)
  assert.equal(channel.agentId, 'two')
  await verify(false)
  assert.equal(await channel.newSession(), true)
  assert.equal(channel.agentId, 'one')
  await verify(false)
  const beforeReload = ask('one')
  await verify(true)
  await row.dispose()
  await verify(false)
  row = await mount()
  const fresh = ask('one')
  await verify(true)
  beforeSwitch.abort()
  beforeReload.abort()
  await Promise.all([beforeSwitch.finished, beforeReload.finished])
  await verify(true)
  fresh.abort()
  await fresh.finished
  await verify(false)
  assert.deepEqual(gateway.getPendingRemoteEvents(), [])
  console.log('PASS A→B→A switch, row replacement and old completions leave the new row intact')

  const duringRegistration = ask('one')
  await verify(true)
  unregister = registerTuiChannel(root, channel)
  await verify(false)
  ui.dispose()
  ui = mountChannelUi(root, channel, undefined, 'new')
  await row.dispose()
  row = await mount()
  const beforeRelease = ask('one')
  channel.releaseContributions()
  await sleep(250) // 固定窗:探针 An already withdrawn screen must not paint when the timer would expire.
  await verify(false)
  assert.equal(gateway.getPendingRemoteEvents().length, 2)
  beforeRelease.abort()
  duringRegistration.abort()
  await Promise.all([beforeRelease.finished, duringRegistration.finished])
  console.log('PASS same-channel registration replacement and raw owner release detach observation')
} finally {
  app.unmount()
  panel.dispose()
  await row.dispose()
  ui.dispose()
  unregister()
  channel.releaseContributions()
  await root.fiber.dispose()
}
