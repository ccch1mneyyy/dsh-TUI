import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../src/agent/events.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const argumentsValue = { question: '中文 question', command: 'a tool argument, not a shell command', options: { count: 2 } }
const wrapper = { ServerName: 'dsh', ToolName: 'ask_dsh', Arguments: argumentsValue }
const cases = [
  { id: 'mcp', kind: 'execute', title: 'MCP Tool ask_dsh', input: wrapper, name: 'mcp__dsh__ask_dsh', args: argumentsValue, card: 'generic', label: 'dsh › ask_dsh', failed: false },
  { id: 'mcp-failed', kind: 'execute', title: 'MCP Tool ask_dsh', input: wrapper, name: 'mcp__dsh__ask_dsh', args: argumentsValue, card: 'generic', label: 'dsh › ask_dsh', failed: true },
  { id: 'shell', kind: 'execute', title: 'Run a command', input: { cmd: 'echo control' }, name: 'Bash', args: { cmd: 'echo control', command: 'echo control' }, card: 'terminal', label: 'echo control', failed: false },
  { id: 'other-agent', kind: 'other', title: 'Remote lookup', input: { server: 'remote', tool: 'lookup', arguments: { text: 'query' } }, name: 'other', args: { server: 'remote', tool: 'lookup', arguments: { text: 'query' } }, card: 'generic', label: 'Remote lookup', failed: false },
  { id: 'title-only', kind: 'execute', title: 'MCP Tool ask_dsh', input: { command: 'echo title-only' }, name: 'Bash', args: { command: 'echo title-only' }, card: 'terminal', label: 'echo title-only', failed: false },
  { id: 'wrapper-only', kind: 'execute', title: 'Ordinary wrapper', input: wrapper, name: 'Bash', args: wrapper, card: 'terminal', label: 'Ordinary wrapper', failed: false },
] as const

const FAKE_AGENT = String.raw`
const cases = JSON.parse(process.env.ACP_MCP_CASES)
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId: 'mcp-cards', update } })
const emitCalls = () => {
  for (const sample of cases) {
    update({ sessionUpdate: 'tool_call', toolCallId: sample.id, kind: sample.kind, title: sample.title, status: 'in_progress', rawInput: sample.input })
    update({ sessionUpdate: 'tool_call_update', toolCallId: sample.id, status: sample.failed ? 'failed' : 'completed', content: [{ type: 'content', content: { type: 'text', text: 'output:' + sample.id } }] })
  }
}
rl.on('line', line => {
  const message = JSON.parse(line)
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize') return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } })
  if (message.method === 'session/new') return reply({ sessionId: 'mcp-cards' })
  if (message.method === 'session/load') { emitCalls(); return reply({}) }
  if (message.method === 'session/prompt') { emitCalls(); return reply({ stopReason: 'end_turn' }) }
})
rl.on('close', () => process.exit(0))
`

/** Observed MCP envelopes keep their identity in both live and replay cards. */
export async function verifyAcpMcpPresentation(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-mcp-cards-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, FAKE_AGENT)
  let checks = 0
  try {
    for (const replay of [false, true]) {
      const backend = createAcpBackend({ key: 'mcp-cards', label: 'MCP cards', command: process.execPath, args: [script], env: { ACP_MCP_CASES: JSON.stringify(cases) } })
      const session = await backend.open(replay ? { kind: 'resume', sessionId: 'mcp-cards', cwd: dir } : { kind: 'create', cwd: dir }, { cwd: dir, locale: () => 'en', debug() {}, warn() {} })
      let unsubscribe = () => {}
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const events: AgentEvent[] = [...await session.history()]
        if (!replay) {
          const finished = new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('MCP presentation turn timed out')), 5000)
            unsubscribe = session.subscribe(batch => {
              events.push(...batch)
              if (batch.some(event => event.type === 'turn.end')) resolve()
            })
          })
          assert.ok((await session.submit({ clientMessageId: 'cards', text: 'show synthetic cards' }, 'turn')).accepted)
          await finished
        }
        for (const sample of cases) {
          const calls = events.filter((event): event is Extract<AgentEvent, { type: 'tool.call' }> => event.type === 'tool.call' && event.callId === sample.id)
          const results = events.filter((event): event is Extract<AgentEvent, { type: 'tool.result' }> => event.type === 'tool.result' && event.callId === sample.id)
          assert.equal(calls.length, 1)
          assert.equal(results.length, 1)
          const call = calls[0]!
          const result = results[0]!
          assert.equal(call.name, sample.name, `${sample.id}: stable tool identity (${replay ? 'replay' : 'live'})`)
          assert.deepEqual(JSON.parse(call.argsJson), sample.args)
          assert.equal(call.presentation?.card, sample.card)
          assert.equal(call.presentation !== undefined && 'title' in call.presentation && call.presentation.title, sample.label)
          assert.equal(result.presentation?.card, sample.card)
          assert.equal(result.presentation !== undefined && 'title' in result.presentation && result.presentation.title, sample.label)
          assert.equal(result.isError, sample.failed)
          assert.equal(result.text, 'output:' + sample.id)
          if (sample.name.startsWith('mcp__')) {
            assert.ok(call.presentation !== undefined && 'category' in call.presentation && call.presentation.category === 'other')
            assert.equal(result.presentation?.category, 'other')
            assert.equal(result.presentation?.displayKey, undefined)
          }
          checks += 1
        }
      } finally {
        clearTimeout(timer)
        unsubscribe()
        await session.dispose()
      }
    }
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
