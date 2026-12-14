/** Exit/dispose closes input admission before exposing final events. */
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
const wire = value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'
const send = values => process.stdout.write(values.map(wire).join(''))
const update = update => ({ method: 'session/update', params: { sessionId: 'exit-admission', update } })
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  fs.appendFileSync(process.env.ACP_EXIT_TRACE, JSON.stringify({ method: m.method, pid: process.pid }) + '\n')
  if (m.id === 700 && m.method === undefined) {
    const after = [
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background output' } }),
      update({ sessionUpdate: 'tool_call', toolCallId: 'background-tool', title: 'Pending tool', status: 'in_progress' }),
    ]
    if (process.env.ACP_EXIT_MODE === 'permission') after.push({ id: 702, method: 'session/request_permission', params: { sessionId: 'exit-admission', toolCall: { toolCallId: 'background-tool' }, options: [{ optionId: 'no', name: 'Reject', kind: 'reject_once' }] } })
    after.push({ id: 701, method: '_barrier', params: {} })
    return send(after)
  }
  if (m.id === 701 && m.method === undefined) return process.exit(7)
  if (m.method === 'initialize') return send([{ id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }])
  if (m.method === 'session/new') return send([{ id: m.id, result: { sessionId: 'exit-admission' } }])
  if (m.method === 'session/prompt' && process.env.ACP_EXIT_MODE === 'dispose-on-permission') return send([710, 711].map(id => ({ id, method: 'session/request_permission', params: {
    sessionId: 'exit-admission', toolCall: { toolCallId: 'permission-' + id }, options: [{ optionId: 'no', name: 'Reject', kind: 'reject_once' }],
  } })))
  if (m.method === 'session/prompt') return send([{ id: m.id, result: { stopReason: 'end_turn' } }, { id: 700, method: '_barrier', params: {} }])
})
`

function untilDisposed(session: AgentSession): Promise<void> {
  if (session.status === 'disposed') return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error('missing disposed event')) }, 5000)
    const unsubscribe = session.subscribe(batch => {
      if (!batch.some(event => event.type === 'session.status' && event.status === 'disposed')) return
      clearTimeout(timer)
      unsubscribe()
      resolve()
    })
  })
}

export async function verifyAcpExitAdmission(): Promise<number> {
  let checks = 0
  const failures: string[] = []
  const check = (value: unknown, message: string): void => { checks += 1; if (!value) failures.push(message) }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-exit-'))
  const agent = join(dir, 'agent.cjs')
  writeFileSync(agent, FAKE_AGENT)
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  let sequence = 0
  async function open(mode: string) {
    const traceFile = join(dir, `${sequence++}.jsonl`)
    writeFileSync(traceFile, '')
    const backend = createAcpBackend({ key: 'exit', label: 'Exit', command: process.execPath, args: [agent], env: { ACP_EXIT_MODE: mode, ACP_EXIT_TRACE: traceFile } })
    const session = await backend.open({ kind: 'create', cwd: dir }, host)
    await session.history()
    const trace = (): { method?: string; pid: number }[] => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { method?: string; pid: number })
    return { session, trace }
  }
  try {
    for (const mode of ['idle', 'permission']) {
      const { session } = await open(mode)
      try {
        const batches: (readonly AgentEvent[])[] = []
        const attempts: Promise<{ accepted: boolean; reason?: string }>[] = []
        const atBoundary: string[] = []
        const unsubscribe = session.subscribe(batch => {
          batches.push(batch)
          for (const event of batch) {
            if (event.type === 'permission.settled' || event.type === 'turn.end' && event.reason.kind === 'error') {
              atBoundary.push(session.status)
              attempts.push(session.submit({ text: 'reentrant', clientMessageId: `reentrant-${attempts.length}` }, 'turn'))
              if (event.type === 'permission.settled') check(session.capabilities.permissions!.pending().length === 0, 'permission entries are cleared before their settlement is delivered')
            }
            if (event.type === 'session.status' && event.status === 'disposed') unsubscribe()
          }
        })
        const disposed = untilDisposed(session)
        await session.submit({ text: 'first', clientMessageId: 'first' }, 'turn')
        await disposed
        const receipts = await Promise.all(attempts)
        check(receipts.length > 0 && receipts.every(receipt => !receipt.accepted && receipt.reason === 'disposed'), `${mode}: final-event callbacks cannot submit to an exited process`)
        check(atBoundary.every(status => status === 'disposed'), `${mode}: internal state is disposed at every final callback`)
        const final = batches.find(batch => batch.some(event => event.type === 'session.status' && event.status === 'disposed')) ?? []
        const tool = final.findIndex(event => event.type === 'tool.result' && event.callId === 'background-tool')
        const end = final.findIndex(event => event.type === 'turn.end' && event.reason.kind === 'error')
        const terminal = final.findIndex(event => event.type === 'session.status' && event.status === 'disposed')
        check(tool >= 0 && end > tool && terminal > end, `${mode}: tool result and turn end precede disposed within one final batch`)
        check(batches.flat().filter(event => event.type === 'tool.result' && event.callId === 'background-tool').length === 1, `${mode}: the pending tool settles exactly once before teardown`)
        if (mode === 'permission') check(final.some(event => event.type === 'permission.settled' && event.outcome === 'cancelled'), 'pending permission settlement is included in the final batch')
      } finally { await session.dispose() }
    }

    for (const action of ['exit', 'dispose']) {
      const { session, trace } = await open('hold-image')
      let release!: (bytes: Uint8Array) => void
      let entered!: () => void
      const image = new Promise<Uint8Array>(resolve => { release = resolve })
      const reading = new Promise<void>(resolve => { entered = resolve })
      const events: AgentEvent[] = []
      session.subscribe(batch => events.push(...batch))
      try {
        const submit = session.submit({ text: 'deferred image', clientMessageId: 'image', images: [{ id: 'image', width: 1, height: 1, read() { entered(); return image } }] }, 'turn')
        await reading
        if (action === 'dispose') await session.dispose()
        else {
          const disposed = untilDisposed(session)
          process.kill(trace()[0]!.pid, 'SIGTERM')
          await disposed
        }
        release(new Uint8Array([1, 2, 3]))
        const receipt = await submit
        check(!receipt.accepted && receipt.reason === 'disposed' && receipt.dropped === true, `${action}: input prepared after closure is refused as never sent`)
        check(!trace().some(row => row.method === 'session/prompt'), `${action}: deferred image completion sends no prompt`)
        check(!events.some(event => event.type === 'user.message' || event.type === 'turn.start'), `${action}: deferred image completion invents no conversation event`)
      } finally {
        release(new Uint8Array())
        await session.dispose()
      }
    }

    const reentrant = await open('dispose-on-user')
    let disposing: Promise<void> | undefined
    try {
      reentrant.session.subscribe(batch => {
        if (batch.some(event => event.type === 'user.message')) disposing = reentrant.session.dispose()
      })
      const receipt = await reentrant.session.submit({ text: 'dispose synchronously', clientMessageId: 'dispose-on-user' }, 'turn')
      await disposing
      check(!receipt.accepted && receipt.reason === 'disposed', 'synchronous disposal during the input event prevents the subsequent wire request')
      check(!reentrant.trace().some(row => row.method === 'session/prompt'), 'synchronous disposal never sends the prepared prompt')
    } finally { await reentrant.session.dispose() }

    const permission = await open('dispose-on-permission')
    try {
      const requests: AgentEvent[] = []
      let first!: () => void
      const requested = new Promise<void>(resolve => { first = resolve })
      let observed!: () => void
      const afterRequest = new Promise<void>(resolve => { observed = resolve })
      let disposing: Promise<void> | undefined
      permission.session.subscribe(batch => {
        for (const event of batch) {
          if (event.type !== 'permission.request') continue
          requests.push(event)
          disposing ??= permission.session.dispose()
          queueMicrotask(() => {
            check(permission.session.status === 'disposed', 'the permission handler cannot revive status after its listener disposes')
            check(permission.session.capabilities.permissions!.pending().length === 0, 'a same-batch permission after disposal is not parked until process exit')
            observed()
          })
          first()
        }
      })
      await permission.session.submit({ text: 'dispose during permission', clientMessageId: 'dispose-on-permission' }, 'turn')
      await requested
      await afterRequest
      await disposing
      check(permission.session.status === 'disposed', 'synchronous disposal during permission.request cannot revive the session status')
      check(permission.session.capabilities.permissions!.pending().length === 0, 'a permission received after synchronous disposal cannot remain pending')
      check(requests.length === 1, 'only the request before disposal is presented')
    } finally { await permission.session.dispose() }

    assert.deepEqual(failures, [], 'ACP exit admission failures')
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
