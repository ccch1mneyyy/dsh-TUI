/** Startup failures over real Node fake processes. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const mode = process.env.ACP_STARTUP_MODE
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  require('node:fs').appendFileSync(process.env.ACP_STARTUP_TRACE, m.method + '\n')
  if (m.method !== 'initialize') return send({ id: m.id, result: { sessionId: 4 } })
  if (mode === 'version') return send({ id: m.id, result: { protocolVersion: 99 } })
  if (mode === 'exit') return process.stderr.write('configuration file missing', () => process.exit(7))
  send({ id: m.id, result: { protocolVersion: 1 } })
})
`

export async function verifyAcpStartup(): Promise<number> {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-startup-'))
  const script = join(dir, 'agent.cjs')
  const traceFile = join(dir, 'trace.txt')
  writeFileSync(script, FAKE_AGENT)
  const logs: string[] = []
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {}, stderr: line => { logs.push(line) } }
  const open = (mode: string) => createAcpBackend({
    key: 'startup', label: 'Startup', command: process.execPath, args: [script],
    env: { ACP_STARTUP_MODE: mode, ACP_STARTUP_TRACE: traceFile },
  }).open({ kind: 'create', cwd: dir }, host)
  try {
    writeFileSync(traceFile, '')
    await assert.rejects(open('version'), /protocol version 99; this client supports 1/u)
    assert.equal(readFileSync(traceFile, 'utf8'), 'initialize\n', 'an unsupported protocol version never reaches session/new')
    checks += 2
    await assert.rejects(open('bad-id'), /returned no session id/u, 'a non-string session id fails setup')
    checks += 1
    await assert.rejects(open('exit'), /exited/u)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(logs.includes('configuration file missing'), 'a last stderr line without a newline still reaches the host')
    checks += 2
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
