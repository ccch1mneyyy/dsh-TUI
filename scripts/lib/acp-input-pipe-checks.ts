import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpClosedError, AcpConnection } from '../../src/backends/acp/rpc.js'

const FAKE_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
setInterval(() => {}, 10000)
if (process.env.ACP_IGNORE_TERM === '1') process.on('SIGTERM', () => {})
process.stdin.on('close', () => {
  let fdClosed = false
  try { require('node:fs').fstatSync(0) } catch (error) { fdClosed = error.code === 'EBADF' }
  send({ method: 'input-closed', params: { fdClosed } })
})
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'initialize') return send({ id: message.id, result: { pid: process.pid } })
  if (message.method === 'echo') return send({ id: message.id, result: message.params })
  if (message.method === 'held') return send({ method: 'held-received', params: {} })
  if (message.method === 'close-input') {
    process.stdin.destroy()
    require('node:fs').closeSync(0)
  }
})
`

function bounded<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), 5000) }),
  ]).finally(() => clearTimeout(timer))
}

function observed(promise: Promise<unknown>): Promise<{ ok: true } | { ok: false; error: unknown }> {
  return promise.then(() => ({ ok: true }), error => ({ ok: false, error }))
}

/** Closing the child's read side makes further client writes unusable. */
export async function verifyAcpInputPipe(): Promise<number> {
  if (process.platform === 'win32') {
    console.log('verify:acp-input-pipe POSIX descriptor closure NOT_RUN (Windows host)')
    return 0
  }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-input-pipe-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, FAKE_AGENT)
  let checks = 0
  const ok = (value: unknown, message: string) => { assert.ok(value, message); checks += 1 }
  try {
    for (const ignoreTerm of [false, true]) {
      let heldReceived!: () => void
      let inputClosed!: () => void
      let descriptorClosed = false
      const heldBarrier = new Promise<void>(resolve => { heldReceived = resolve })
      const closeBarrier = new Promise<void>(resolve => { inputClosed = resolve })
      const exits: unknown[] = []
      const diagnostics: string[] = []
      const connection = new AcpConnection({ command: process.execPath, args: [script], cwd: dir, env: { ACP_IGNORE_TERM: ignoreTerm ? '1' : '0' } }, {
        notification(method, params) {
          if (method === 'held-received') heldReceived()
          if (method === 'input-closed') {
            descriptorClosed = (params as { fdClosed: boolean }).fdClosed
            inputClosed()
          }
        },
        request: async () => null,
        stderr(line) { diagnostics.push(line) },
        exit(info) { exits.push(info) },
      })
      try {
        const { pid } = await bounded(connection.request<{ pid: number }>('initialize', {}), 'fixture initialization timed out')
        assert.deepEqual(await connection.request('echo', { text: 'healthy 中文' }), { text: 'healthy 中文' })
        checks += 1
        ok(connection.alive && exits.length === 0, 'a working input pipe does not close the connection')
        const held = observed(connection.request('held', {}))
        await bounded(heldBarrier, 'the first request did not reach the fixture')
        connection.notify('close-input', {})
        await bounded(closeBarrier, 'the fixture did not close its input handle')
        ok(descriptorClosed, 'the fixture closes the OS descriptor, not only the Node stream')
        const unsendable = observed(connection.request('after-input-closed', {}))
        const results = await bounded(Promise.all([held, unsendable]), 'failed input pipe left requests pending')
        for (const result of results) ok(!result.ok && result.error instanceof AcpClosedError, 'input failure settles every outstanding request as closed')
        ok(!connection.alive, 'input failure cannot leave the connection available for another submission')
        await bounded(connection.close(), 'input failure cleanup did not close the child')
        ok(exits.length === 1, 'input failure and the later process close report one terminal event')
        let running = true
        try { process.kill(pid, 0) } catch { running = false }
        ok(!running, 'the owned child is reaped even when it keeps stdout open or ignores SIGTERM')
        await assert.rejects(connection.request('after-close', {}), AcpClosedError)
        checks += 1
        ok(diagnostics.length === 1 && diagnostics[0]!.length > 0, 'the input pipe error remains available as a diagnostic')
      } finally {
        await connection.close()
      }
    }
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
