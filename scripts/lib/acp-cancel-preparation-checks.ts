import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent, ImageRef } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
let active
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === undefined) return
  fs.appendFileSync(process.env.ACP_CANCEL_TRACE, JSON.stringify(message) + '\n')
  if (message.method === 'initialize') return send({ id: message.id, result: {
    protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } },
  } })
  if (message.method === 'session/new') return send({ id: message.id, result: {
    sessionId: 'preparation', models: { currentModelId: 'model', availableModels: [{ modelId: 'model', name: 'Model' }] },
  } })
  if (message.method === 'session/prompt') {
    active = message.id
    return send({ method: 'session/update', params: { sessionId: 'preparation', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'received' },
    } } })
  }
  if (message.method === 'session/cancel') {
    if (active !== undefined) send({ id: active, result: { stopReason: 'cancelled' } })
    active = undefined
    return
  }
  if (message.method === 'session/set_model') {
    if (message.params.modelId === 'finish' && active !== undefined) {
      send({ id: active, result: { stopReason: 'end_turn' } })
      active = undefined
    }
    return send({ id: message.id, result: {} })
  }
  send({ id: message.id, error: { code: -32601, message: 'unsupported' } })
})
`

function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('cancel preparation timed out')), 3000) }),
  ]).finally(() => clearTimeout(timer))
}

function imageRead(id: string, cooperative = false) {
  let resolve!: (bytes: Uint8Array) => void
  let reject!: (error: Error) => void
  let signal: AbortSignal | undefined
  let calls = 0
  const bytes = new Promise<Uint8Array>((yes, no) => { resolve = yes; reject = no })
  const image: ImageRef = {
    id, width: 1, height: 1, mediaType: 'image/png',
    read(abort) {
      calls += 1
      signal = abort
      if (cooperative) abort?.addEventListener('abort', () => reject(new Error('reader aborted')), { once: true })
      return bytes
    },
  }
  return { image, resolve, reject, signal: () => signal, calls: () => calls }
}

/** Cancellation before prompt transmission must withdraw that submission. */
export async function verifyAcpCancelPreparation(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-cancel-preparation-'))
  const agent = join(dir, 'agent.cjs')
  writeFileSync(agent, FAKE_AGENT)
  const sessions: AgentSession[] = []
  const unhandled: unknown[] = []
  const onUnhandled = (error: unknown) => { unhandled.push(error) }
  process.on('unhandledRejection', onUnhandled)
  let checks = 0
  let opens = 0
  const ok = (condition: unknown, message: string) => { assert.ok(condition, message); checks += 1 }
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug: () => undefined, warn: () => undefined }
  async function open() {
    const traceFile = join(dir, `trace-${++opens}.jsonl`)
    writeFileSync(traceFile, '')
    const backend = createAcpBackend({ key: 'cancel-preparation', label: 'Cancel preparation', command: process.execPath, args: [agent], env: { ACP_CANCEL_TRACE: traceFile } })
    const session = await backend.open({ kind: 'create', cwd: dir }, host)
    sessions.push(session)
    await session.history()
    const events: AgentEvent[] = []
    session.subscribe(batch => { events.push(...batch) })
    const trace = (): { method: string; params?: { prompt?: { type: string; text?: string }[] } }[] =>
      readFileSync(traceFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    // This response follows all preceding client messages on the same pipe.
    const barrier = (model = 'barrier') => bounded(session.capabilities.models!.set({ model }))
    const prompts = () => trace().filter(row => row.method === 'session/prompt')
    const cancels = () => trace().filter(row => row.method === 'session/cancel')
    return { session, events, barrier, prompts, cancels }
  }
  try {
    {
      const { session, events, barrier, prompts, cancels } = await open()
      const pending = session.submit({ text: 'same tick', clientMessageId: 'same-tick' }, 'turn')
      const receipt = await session.cancel('user')
      const result = await bounded(pending)
      await barrier()
      ok(!result.accepted && result.dropped === true, 'same-tick cancellation withdraws a text prompt before transmission')
      ok(prompts().length === 0 && cancels().length === 0, 'preparation cancellation sends neither a prompt nor an agent cancellation')
      ok(session.status === 'idle', 'cancelled preparation releases the session')
      ok(!events.some(event => event.type === 'turn.start' || event.type === 'user.message' || event.type === 'turn.end'), 'unsubmitted input creates no transcript turn')
      ok(receipt.outcome === 'confirmed' && receipt.stillQueued.length === 0, 'the receipt describes an empty input queue')
      await session.cancel('interrupt')
      await barrier()
      ok(cancels().length === 0, 'repeating cancellation while idle does not contact the agent')
    }

    {
      const { session, events, barrier, prompts } = await open()
      const reader = imageRead('cooperative', true)
      const pending = session.submit({ text: 'image', clientMessageId: 'cooperative', images: [reader.image] }, 'turn')
      ok(reader.calls() === 1, 'image preparation begins before submit yields')
      await session.cancel('interrupt')
      const result = await bounded(pending)
      await barrier()
      ok(reader.signal()?.aborted === true, 'image reads receive an aborted signal on preparation cancellation')
      ok(!result.accepted && result.dropped === true && session.status === 'idle', 'cooperative read cancellation refuses the input and returns to idle')
      ok(prompts().length === 0 && !events.some(event => event.type === 'user.message'), 'cancelled image input never reaches the agent or transcript')
    }

    for (const late of ['resolve', 'reject'] as const) {
      const { session, events, barrier, prompts, cancels } = await open()
      const old = imageRead(`ignored-${late}`)
      const unread = imageRead(`unread-${late}`)
      const pending = session.submit({ text: `old ${late}`, clientMessageId: `old-${late}`, images: [old.image, unread.image] }, 'turn')
      const cancelling = session.cancel('user')
      const fresh = imageRead(`fresh-${late}`)
      const next = session.submit({ text: `fresh ${late}`, clientMessageId: `fresh-${late}`, images: [fresh.image] }, 'turn')
      await cancelling
      const withdrawn = await bounded(pending)
      ok(!withdrawn.accepted && withdrawn.dropped === true, `cancellation finishes without waiting for an uncooperative read (${late})`)
      ok(fresh.calls() === 1 && session.status === 'running', `a new preparation owns the session (${late})`)
      if (late === 'resolve') old.resolve(Uint8Array.of(1))
      else old.reject(new Error('late stale read failure'))
      await barrier()
      ok(session.status === 'running' && unread.calls() === 0 && prompts().length === 0, `late stale reads cannot clear or continue the new preparation (${late})`)
      const busy = await session.submit({ text: 'third', clientMessageId: `third-${late}` }, 'turn')
      ok(!busy.accepted && busy.dropped === true, `old cleanup cannot admit a third input during new preparation (${late})`)
      fresh.resolve(Uint8Array.of(2))
      ok((await bounded(next)).accepted, `the fresh submission still sends normally (${late})`)
      await barrier()
      ok(prompts().length === 1 && prompts()[0]?.params?.prompt?.[0]?.text === `fresh ${late}`, `only the fresh input is transmitted (${late})`)
      ok(cancels().length === 0, `preparation cancellation is not replayed against the fresh turn (${late})`)
      await barrier('finish')
      ok(session.status === 'idle' && events.filter(event => event.type === 'turn.end').length === 1, `only the fresh turn completes (${late})`)
    }

    for (const replace of [false, true]) {
      const { session, events, barrier, prompts, cancels } = await open()
      const first: AgentEvent[] = []
      const last: AgentEvent[] = []
      let replacement: ReturnType<AgentSession['submit']> | undefined
      session.subscribe(batch => {
        first.push(...batch)
        if (batch.some(event => event.type === 'user.message' && event.id === 'cancel-on-announce')) {
          void session.cancel('user')
          if (replace) replacement = session.submit({ text: 'replacement', clientMessageId: 'replacement' }, 'turn')
        }
      })
      // This observer is deliberately registered after the cancelling one.
      session.subscribe(batch => { last.push(...batch) })
      const result = await bounded(session.submit({ text: 'announced', clientMessageId: 'cancel-on-announce' }, 'turn'))
      ok(!result.accepted && result.dropped === true, `synchronous announcement cancellation withdraws that input (${replace})`)
      if (replace) ok(replacement !== undefined && (await bounded(replacement)).accepted, 'a subscriber can immediately submit a replacement after cancellation')
      await barrier()
      ok(prompts().length === (replace ? 1 : 0) && cancels().length === 0, `only a replacement can reach the wire after announcement cancellation (${replace})`)
      if (replace) {
        ok(prompts()[0]?.params?.prompt?.[0]?.text === 'replacement' && session.status === 'running', 'the replacement retains ownership after the old submission returns')
        await barrier('finish')
      }
      assert.deepEqual(last, first, 'a later observer must receive the same batch order as the cancelling observer')
      checks += 1
      assert.deepEqual(events, first, 'an earlier passive observer receives that same order')
      checks += 1
      const ends = last.filter(event => event.type === 'turn.end')
      ok(ends.length === (replace ? 2 : 1) && ends[0]?.reason.kind === 'interrupted', `each announced turn closes once (${replace})`)
      ok(last.findIndex(event => event.type === 'turn.start') < last.findIndex(event => event.type === 'turn.end'), `every observer sees the start before cancellation (${replace})`)
      const statuses = last.filter(event => event.type === 'session.status')
      ok(statuses.at(-1)?.status === session.status && session.status === 'idle', `observer status agrees with the settled session (${replace})`)
    }

    {
      const { session, events, barrier, prompts, cancels } = await open()
      const bad = imageRead('failure')
      const pending = session.submit({ text: 'bad image', clientMessageId: 'bad', images: [bad.image] }, 'turn')
      bad.reject(new Error('image unavailable'))
      const result = await bounded(pending)
      ok(!result.accepted && result.reason === 'image unavailable' && result.dropped === true && session.status === 'idle', 'an uncancelled read error still refuses and releases preparation')
      ok((await session.submit({ text: 'active', clientMessageId: 'active' }, 'turn')).accepted, 'a later text turn can start after preparation failure')
      await barrier()
      const receipt = await session.cancel('user')
      await barrier()
      ok(prompts().length === 1 && cancels().length === 1, 'an already transmitted prompt retains the normal cancellation path')
      const end = events.find(event => event.type === 'turn.end')
      ok(end?.type === 'turn.end' && end.reason.kind === 'interrupted' && session.status === 'idle', 'the agent cancellation response closes the transmitted turn')
      ok(receipt.outcome === 'confirmed' && receipt.stillQueued.length === 0, 'active cancellation keeps queue confirmation separate from the later turn response')
    }
    ok(unhandled.length === 0, 'late rejected image reads do not become unhandled rejections')
    return checks
  } finally {
    for (const session of sessions) await session.dispose()
    process.removeListener('unhandledRejection', onUnhandled)
    rmSync(dir, { recursive: true, force: true })
  }
}
