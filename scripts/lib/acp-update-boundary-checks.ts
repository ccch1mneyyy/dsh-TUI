/** Isolated drivers keep a malformed agent notification from killing this test runner. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const timer = setTimeout(() => process.exit(71), 10000)
rl.on('close', () => { clearTimeout(timer); process.exit(0) })
const send = values => process.stdout.write(values.map(value => JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n').join(''))
const update = update => ({ method: 'session/update', params: { sessionId: 'boundary', update } })
const plan = [{ content: 'known plan', status: 'in_progress', priority: 'high' }]
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send([{ id: m.id, result: { protocolVersion: 1 } }])
  if (m.method === 'session/new') return send([{ id: m.id, result: { sessionId: 'boundary' } }])
  if (m.method !== 'session/prompt') return
  const mode = process.env.ACP_UPDATE_BOUNDARY_CASE
  let bad
  if (mode === 'null-params') bad = { method: 'session/update', params: null }
  if (mode === 'null-update') bad = update(null)
  if (mode === 'missing-update') bad = { method: 'session/update', params: { sessionId: 'boundary' } }
  if (mode === 'null-entries') bad = update({ sessionUpdate: 'plan', entries: null })
  if (mode === 'object-entries') bad = update({ sessionUpdate: 'plan', entries: {} })
  if (mode === 'string-entries') bad = update({ sessionUpdate: 'plan', entries: 'bad plan' })
  if (mode === 'null-entry') bad = update({ sessionUpdate: 'plan', entries: [null] })
  if (mode === 'non-text-entry') bad = update({ sessionUpdate: 'plan', entries: [{ content: 42, status: 'pending' }] })
  if (mode === 'non-string-status') bad = update({ sessionUpdate: 'plan', entries: [{ content: 'bad state', status: {} }] })
  if (mode === 'foreign-session') bad = { method: 'session/update', params: { sessionId: 'other', update: null } }
  if (mode === 'future-update') bad = update({ sessionUpdate: 'future_extension', entries: null })
  if (mode === 'empty-plan') bad = update({ sessionUpdate: 'plan', entries: [] })
  send([
    update({ sessionUpdate: 'plan', entries: plan }),
    ...(bad ? [bad] : []),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'still running' } }),
    { id: m.id, result: { stopReason: 'end_turn' } },
  ])
})
`

const DRIVER = String.raw`
import assert from 'node:assert/strict'
const [backendUrl, agent, mode, cwd] = process.argv.slice(2)
const { createAcpBackend } = await import(backendUrl)
const backend = createAcpBackend({ key: 'boundary', label: 'Boundary', command: process.execPath, args: [agent], env: { ACP_UPDATE_BOUNDARY_CASE: mode } })
const session = await backend.open({ kind: 'create', cwd }, { cwd, locale: () => 'en', debug() {}, warn() {} })
let timeout
try {
  await session.history()
  const events = []
  const ended = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('missing prompt completion')), 4000)
    session.subscribe(batch => {
      if (mode === 'listener-throws' && batch.some(event => event.type === 'assistant.delta')) throw new Error('review listener failure')
      events.push(...batch)
      if (batch.some(event => event.type === 'turn.end')) { clearTimeout(timeout); resolve() }
    })
  })
  assert.equal((await session.submit({ text: 'boundary check', clientMessageId: 'boundary-check' }, 'turn')).accepted, true)
  await ended
  const plans = events.filter(event => event.type === 'todo.write').map(event => event.items)
  const expected = [[{ content: 'known plan', status: 'in_progress' }]]
  if (mode === 'empty-plan') expected.push([])
  assert.deepEqual(plans, expected, 'only valid complete plan snapshots replace the observed plan')
  assert.equal(events.filter(event => event.type === 'turn.end').length, 1)
  assert.ok(events.some(event => event.type === 'assistant.message' && event.blocks.some(block => block.text === 'still running')))
  assert.equal(session.status, 'idle')
} finally {
  clearTimeout(timeout)
  await session.dispose()
}
`

export function verifyAcpUpdateBoundaries(): number {
  const directory = mkdtempSync(join(tmpdir(), 'verify-acp-update-boundary-'))
  const agent = join(directory, 'agent.cjs')
  const driver = join(directory, 'driver.mjs')
  writeFileSync(agent, FAKE_AGENT)
  writeFileSync(driver, DRIVER)
  const failures: { name: string; status: number | null; error: string }[] = []
  const cases = ['null-params', 'null-update', 'missing-update', 'null-entries', 'object-entries', 'string-entries', 'null-entry', 'non-text-entry', 'non-string-status', 'foreign-session', 'future-update', 'empty-plan', 'listener-throws']
  try {
    for (const name of cases) {
      const child = spawnSync(process.execPath, [...process.execArgv, driver, import.meta.resolve('../../src/backends/acp/backend.js'), agent, name, directory], {
        encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024, windowsHide: true,
      })
      const passed = child.error === undefined && (name === 'listener-throws'
        ? child.status !== 0 && child.stderr.includes('review listener failure')
        : child.status === 0)
      if (!passed) failures.push({ name, status: child.status, error: child.error?.message ?? child.stderr.slice(-2000) })
    }
    assert.deepEqual(failures, [], 'ACP update boundary failures')
    return cases.length
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
