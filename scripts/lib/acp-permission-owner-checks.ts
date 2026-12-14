import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const fs = require('node:fs')
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const owners = ['another-session', undefined, null, 17, 'owned-session']
const replies = []
let promptId
let index = 0
function ask() {
  if (index === owners.length) {
    fs.writeFileSync(process.env.ACP_OWNER_TRACE, JSON.stringify(replies))
    send({ id: promptId, result: { stopReason: 'end_turn' } })
    return
  }
  send({ id: 1000 + index, method: 'session/request_permission', params: {
    ...(owners[index] === undefined ? {} : { sessionId: owners[index] }),
    toolCall: { toolCallId: 'same-tool', title: 'Update a file', kind: 'edit' },
    options: [
      { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny', name: 'Reject once', kind: 'reject_once' },
    ],
  } })
}
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send({ id: message.id, result: {
    protocolVersion: 1, agentCapabilities: { loadSession: true },
  } })
  if (message.method === 'session/new' || message.method === 'session/load') {
    return send({ id: message.id, result: { sessionId: 'owned-session' } })
  }
  if (message.method === 'session/prompt') {
    promptId = message.id
    return ask()
  }
  if (message.id === 1000 + index && message.method === undefined) {
    replies.push(message.result)
    index += 1
    ask()
  }
})
`

function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('permission owner check timed out')), 3000) }),
  ]).finally(() => clearTimeout(timer))
}

/** A connection can display approvals only for the session it opened. */
export async function verifyAcpPermissionOwner(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-permission-owner-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, FAKE_AGENT)
  let checks = 0
  try {
    for (const target of ['create', 'resume'] as const) {
      for (const decision of ['allow-once', 'reject'] as const) {
        const trace = join(dir, `${target}-${decision}.json`)
        let session: AgentSession | undefined
        try {
          session = await createAcpBackend({ key: 'owner', label: 'Owner', command: process.execPath, args: [script], env: { ACP_OWNER_TRACE: trace } }).open(
            target === 'create' ? { kind: 'create', cwd: dir } : { kind: 'resume', sessionId: 'owned-session', cwd: dir },
            { cwd: dir, locale: () => 'en', debug() {}, warn() {} },
          )
          await session.history()
          const events: AgentEvent[] = []
          let finished!: () => void
          const done = new Promise<void>(resolve => { finished = resolve })
          session.subscribe(batch => {
            events.push(...batch)
            for (const event of batch) {
              if (event.type === 'permission.request') {
                queueMicrotask(() => session!.capabilities.permissions!.respond(event.request.requestId, { kind: decision }))
              }
              if (event.type === 'turn.end') finished()
            }
          })
          assert.ok((await session.submit({ text: 'check approval ownership', clientMessageId: 'owner-check' }, 'turn')).accepted)
          await bounded(done)
          const replies = JSON.parse(readFileSync(trace, 'utf8'))
          assert.deepEqual(replies.slice(0, 4), Array.from({ length: 4 }, () => ({ outcome: { outcome: 'cancelled' } })), 'foreign, missing, null and non-string session owners cannot be approved')
          checks += 1
          assert.deepEqual(replies[4], { outcome: { outcome: 'selected', optionId: decision === 'allow-once' ? 'allow' : 'deny' } }, 'the matching session still receives the actual user decision')
          checks += 1
          const requests = events.filter(event => event.type === 'permission.request')
          assert.equal(requests.length, 1, 'only the owned request reaches the approval UI')
          checks += 1
          assert.equal(events.filter(event => event.type === 'permission.settled').length, 1, 'foreign requests create no approval settlement in this session')
          checks += 1
          assert.equal(events.filter(event => event.type === 'session.status' && event.status === 'requires-action').length, 1, 'foreign approvals do not change the displayed session status')
          checks += 1
          assert.deepEqual(session.capabilities.permissions!.pending(), [], 'no foreign request remains pending')
          checks += 1
          assert.equal(session.status, 'idle', 'the legitimate turn completes normally')
          checks += 1
        } finally {
          await session?.dispose()
        }
      }
    }
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
