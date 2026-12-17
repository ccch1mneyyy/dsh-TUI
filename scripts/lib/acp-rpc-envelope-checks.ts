/** Lines from the agent that are JSON but not usable messages never take the connection down. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpConnection } from '../../src/backends/acp/rpc.js'

const FAKE_AGENT = String.raw`
const send = value => process.stdout.write((typeof value === 'string' ? value : JSON.stringify({ jsonrpc: '2.0', ...value })) + '\n')
let go
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'go') {
    go = m.id
    send('null'); send('[1]'); send('42')
    return send({ id: 'ask', method: 'throws', params: null })
  }
  // The reply to the throwing handler; some peers also send error: null on success.
  if (m.id === 'ask') send({ id: go, result: { reply: m.error }, error: null })
})
`

export async function verifyAcpRpcEnvelopes(): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-rpc-'))
  const agent = join(dir, 'agent.cjs')
  writeFileSync(agent, FAKE_AGENT)
  const stderr: string[] = []
  const connection = new AcpConnection({ command: process.execPath, args: [agent], cwd: dir, env: { NODE_NO_WARNINGS: '1' } }, {
    notification() {},
    request() { throw new Error('malformed params') },
    stderr: line => { stderr.push(line) },
    exit() {},
  })
  try {
    const result = await connection.request<{ reply: { code: number; message: string } }>('go', {})
    assert.deepEqual(stderr, ['null', '[1]', '42'], 'JSON lines that are not messages go to stderr')
    assert.deepEqual(result.reply, { code: -32603, message: 'malformed params' }, 'a handler that throws synchronously still answers with an error')
    return 2
  } finally {
    await connection.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
