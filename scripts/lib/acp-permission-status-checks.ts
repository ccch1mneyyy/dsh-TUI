/** Permission response reentrancy through a real Node fake; no external agent. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { PermissionDecision } from '../../src/agent/capabilities.js'
import type { AgentEvent } from '../../src/agent/events.js'
import { openAcpSession } from '../../src/backends/acp/session.js'

const AGENT = String.raw`
const fs = require('node:fs')
const [trace, release, count] = process.argv.slice(2)
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
let prompt
let replies = 0
const watchdog = setTimeout(() => process.exit(71), 10000)
const timer = setInterval(() => {
  if (prompt !== undefined && replies === Number(count) && fs.existsSync(release)) {
    send({ id: prompt, result: { stopReason: 'end_turn' } })
    prompt = undefined
  }
}, 5)
rl.on('close', () => { clearInterval(timer); clearTimeout(watchdog); process.exit(0) })
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === undefined) {
    fs.appendFileSync(trace, JSON.stringify(message) + '\n')
    replies += 1
    return send({ method: 'session/update', params: { sessionId: 'permission-session', update: {
      sessionUpdate: 'session_info_update', title: 'reply-' + replies,
    } } })
  }
  if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1 } })
  if (message.method === 'session/new') return send({ id: message.id, result: { sessionId: 'permission-session' } })
  if (message.method === 'session/prompt') {
    prompt = message.id
    for (let index = 0; index < Number(count); index += 1) send({ id: 100 + index, method: 'session/request_permission', params: {
      sessionId: 'permission-session', toolCall: { toolCallId: 'tool-' + index, title: 'Read', kind: 'read', status: 'pending' },
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    } })
  }
})
`

export async function verifyAcpPermissionStatus(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-permission-status-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, AGENT)
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  const cases: readonly { name: string; decision: PermissionDecision; sync: boolean; pair?: true; option: string }[] = [
    { name: 'sync-allow-once', decision: { kind: 'allow-once' }, sync: true, option: 'once' },
    { name: 'sync-allow-always', decision: { kind: 'allow-always', optionId: 'always' }, sync: true, option: 'always' },
    { name: 'sync-reject', decision: { kind: 'reject' }, sync: true, option: 'reject' },
    { name: 'async-allow-once', decision: { kind: 'allow-once' }, sync: false, option: 'once' },
    { name: 'async-reject', decision: { kind: 'reject' }, sync: false, option: 'reject' },
    { name: 'one-still-pending', decision: { kind: 'allow-once' }, sync: true, pair: true, option: 'once' },
  ]
  let checks = 0
  const failures: string[] = []
  try {
    for (const item of cases) {
      const trace = join(dir, `${item.name}.jsonl`)
      const release = join(dir, `${item.name}.release`)
      writeFileSync(trace, '')
      const session = await openAcpSession('acp:permission-status', {
        command: process.execPath, args: [script, trace, release, item.pair ? '2' : '1'], cwd: dir,
      }, { kind: 'create', cwd: dir }, host)
      const events: AgentEvent[] = []
      const waiting = new Set<() => void>()
      const capability = session.capabilities.permissions!
      const requests = () => events.filter((event): event is Extract<AgentEvent, { type: 'permission.request' }> => event.type === 'permission.request')
      const replied = (count: number) => events.some(event => event.type === 'session.title' && event.title === `reply-${count}`)
      const until = (check: () => boolean): Promise<void> => {
        if (check()) return Promise.resolve()
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => { waiting.delete(poll); reject(new Error(`${item.name}: event timed out`)) }, 3000)
          const poll = () => { if (check()) { clearTimeout(timer); waiting.delete(poll); resolve() } }
          waiting.add(poll)
        })
      }
      await session.history()
      session.subscribe(batch => {
        events.push(...batch)
        for (const event of batch) {
          if (event.type === 'permission.request' && item.sync && (!item.pair || event.request.callId === 'tool-1')) {
            capability.respond(event.request.requestId, item.decision)
          }
        }
        for (const poll of waiting) poll()
      })
      try {
        assert.equal((await session.submit({ text: item.name, clientMessageId: item.name }, 'turn')).accepted, true)
        checks += 1
        if (!item.sync || item.pair) {
          await until(() => item.pair ? replied(1) : requests().length === 1)
          assert.equal(capability.pending().length, 1, 'one unanswered request remains parked')
          assert.equal(session.status, 'requires-action', 'a real pending approval still requires action')
          checks += 2
          capability.respond(capability.pending()[0]!.requestId, item.decision)
        }
        await until(() => replied(item.pair ? 2 : 1))
        // The fake acknowledges the wire replies but holds the prompt open until
        // release, so a quick prompt result cannot hide a stale approval status.
        const observed = {
          pending: capability.pending().length,
          status: session.status,
          statuses: events.flatMap(event => event.type === 'session.status' ? [event.status] : []),
          settled: events.flatMap(event => event.type === 'permission.settled' ? [event.outcome] : []),
          wire: (readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)) as { result: unknown }[]).map(message => message.result),
          turnEnds: events.filter(event => event.type === 'turn.end').length,
        }
        const count = item.pair ? 2 : 1
        try {
          assert.deepEqual(observed, {
            pending: 0,
            status: 'running',
            statuses: !item.sync || item.pair ? ['running', 'requires-action', 'running'] : ['running'],
            settled: Array.from({ length: count }, () => item.decision.kind === 'reject' ? 'rejected' : item.decision.kind),
            wire: Array.from({ length: count }, () => ({ outcome: { outcome: 'selected', optionId: item.option } })),
            turnEnds: 0,
          }, `${item.name}: settled approvals must not leave the active prompt waiting for action`)
          checks += 1
        } catch (error) {
          failures.push(`${item.name}: ${JSON.stringify(observed)}; ${error instanceof Error ? error.message : String(error)}`)
        }
        writeFileSync(release, '1')
        await until(() => events.some(event => event.type === 'turn.end'))
        assert.equal(session.status, 'idle', 'normal prompt completion still becomes idle')
        assert.equal(events.filter(event => event.type === 'turn.end').length, 1, 'each prompt ends exactly once')
        checks += 2
      } finally {
        await session.dispose()
      }
    }
    assert.deepEqual(failures, [], 'permission status disagreed with the actual pending requests')
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
