/** ACP close lifecycle regression; every successful spawn is a local Node fake. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpClosedError, AcpConnection, type AcpLaunch } from '../../src/backends/acp/rpc.js'

const AGENT = String.raw`
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'exit') return process.exit(0)
  if (message.method === 'pending') return
  if (message.method === 'close-input') {
    process.stdin.destroy()
    try { require('node:fs').closeSync(0) } catch {}
    setInterval(() => {}, 1000)
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { pid: process.pid } }) + '\n')
})
`

const gone = (pid: number): boolean => {
  try { process.kill(pid, 0); return false } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
}

export async function verifyAcpClose(): Promise<number> {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-close-'))
  const agentFile = join(dir, 'agent.cjs')
  writeFileSync(agentFile, AGENT)
  const connections: AcpConnection[] = []
  const connect = (launch: AcpLaunch = { command: process.execPath, args: [agentFile], cwd: dir }) => {
    let exitCount = 0
    let onExit: () => void = () => undefined
    const exited = new Promise<void>(resolve => { onExit = resolve })
    const connection = new AcpConnection(launch, {
      notification() {}, request: () => Promise.resolve(null), stderr() {},
      exit() { exitCount += 1; onExit() },
    })
    connections.push(connection)
    return { connection, exited, exitCount: () => exitCount }
  }
  try {
    const normal = connect()
    const { pid } = await normal.connection.request<{ pid: number }>('ready', {})
    const pending = assert.rejects(normal.connection.request('pending', {}), AcpClosedError)
    await Promise.all([normal.connection.close(), normal.connection.close(), pending])
    assert.ok(gone(pid), 'concurrent close calls both wait until the process is gone')
    assert.equal(normal.exitCount(), 1, 'normal shutdown reports one exit')
    await normal.connection.close()
    await assert.rejects(normal.connection.request('after-close', {}), AcpClosedError)
    checks += 3

    const natural = connect()
    const ready = await natural.connection.request<{ pid: number }>('ready', {})
    natural.connection.notify('exit', {})
    await natural.exited
    await natural.connection.close()
    assert.ok(gone(ready.pid), 'close after a natural exit also finishes')
    assert.equal(natural.exitCount(), 1)
    checks += 1

    // The agent stays alive with its input closed: the next write fails, and nothing could ever answer.
    // Windows keeps the child's pipe handle open, so the write never fails there.
    if (process.platform !== 'win32') {
      const deaf = connect()
      const closedInput = await deaf.connection.request<{ pid: number }>('close-input', {})
      const stuck = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('a request to an agent with closed input never settled')), 5000).unref() })
      await Promise.race([assert.rejects(deaf.connection.request('pending', {}), AcpClosedError), stuck])
      await deaf.connection.close()
      assert.ok(gone(closedInput.pid) && deaf.exitCount() === 1, 'an agent that closes its input is stopped and its requests rejected')
      checks += 1
    }

    for (const [name, launch] of [
      ['missing executable', { command: join(dir, 'missing-agent'), args: [], cwd: dir }],
      ['invalid spawn argument', { command: process.execPath, args: ['\0'], cwd: dir }],
    ] as const) {
      const failed = connect(launch)
      const rejected = assert.rejects(failed.connection.request('ready', {}), AcpClosedError)
      await Promise.all([failed.connection.close(), failed.connection.close(), rejected])
      assert.equal(failed.exitCount(), 1, `${name} rejects requests and closes without waiting for an impossible exit`)
      assert.equal(failed.connection.alive, false)
      checks += 1
    }
    return checks
  } finally {
    await Promise.all(connections.map(connection => connection.close()))
    rmSync(dir, { recursive: true, force: true })
  }
}
