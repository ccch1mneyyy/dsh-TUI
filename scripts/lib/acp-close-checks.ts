/** ACP close lifecycle regression; every successful spawn is a local Node fake. */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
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

// A descendant keeps stdio open, but only writes after the parent's exit
// callback releases it. The order does not depend on a sleep duration.
// Detached, so Windows does not end it together with the exiting agent.
const DRAINING_AGENT = String.raw`
require('node:readline').createInterface({ input: process.stdin }).on('line', () => process.exit(7))
const child = require('node:child_process').spawn(process.execPath, process.argv.slice(2), { stdio: ['ignore', process.stdout, process.stderr, 'ipc'], detached: true, windowsHide: true })
child.once('message', () => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'before' }) + '\n'))
child.on('error', () => process.exit(8))
`
const TAIL_WRITER = String.raw`
const fs = require('node:fs')
const gate = process.argv[2]
const watcher = fs.watch(process.argv[3], () => {
  if (!fs.existsSync(gate)) return
  watcher.close()
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'late' }) + '\n')
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'late-request', method: 'late' }) + '\n', () => {
    process.stderr.write('drained', () => process.exit(0))
  })
})
process.send('ready')
`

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
    const gate = join(dir, 'release')
    const drainingFile = join(dir, 'draining.cjs')
    const writerFile = join(dir, 'writer.cjs')
    writeFileSync(drainingFile, DRAINING_AGENT)
    writeFileSync(writerFile, TAIL_WRITER)
    const frames: string[] = []
    const stderr: string[] = []
    let onExit: () => void = () => undefined
    const exited = new Promise<void>(resolve => { onExit = resolve })
    const draining = new AcpConnection({ command: process.execPath, args: [drainingFile, writerFile, gate, dir], cwd: dir, env: { NODE_NO_WARNINGS: '1' } }, {
      notification: method => { frames.push(`notification:${method}`); if (method === 'before') draining.notify('exit', {}) },
      request: async method => { frames.push(`request:${method}`); return null },
      stderr: line => { stderr.push(line) },
      exit() { frames.push('exit'); writeFileSync(gate, 'go'); onExit() },
    })
    connections.push(draining)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([exited, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('draining agent did not exit')), 5000)
      })])
      await draining.close()
      assert.deepEqual(frames, ['notification:before', 'exit'], 'an exited connection cannot dispatch late notifications or requests')
      assert.deepEqual(stderr, ['drained'], 'stderr still drains its final line after the process exits')
      checks += 2
    } finally {
      clearTimeout(timer)
      writeFileSync(gate, 'go')
    }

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
    // Node >= 26 bans closing fds 0-2 (libuv asserts in uv__close), so a child
    // can no longer close its stdin read-end and the parent's write no longer
    // errors — the stdin 'error' path is unobservable there. Run only where the
    // closed-input signal is exercisable.
    const closedInputObservable = process.platform !== 'win32' && Number(process.versions.node.split('.')[0]) < 26
    if (closedInputObservable) {
      const deaf = connect()
      const closedInput = await deaf.connection.request<{ pid: number }>('close-input', {})
      const stuck = new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('a request to an agent with closed input never settled')), 5000).unref() })
      await Promise.race([assert.rejects(deaf.connection.request('pending', {}), AcpClosedError), stuck])
      await deaf.connection.close()
      assert.ok(gone(closedInput.pid) && deaf.exitCount() === 1, 'an agent that closes its input is stopped and its requests rejected')
      checks += 1
    } else {
      console.log('verify:acp-close closed-input NOT_RUN (stdin close unobservable on this runtime)')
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

    if (process.platform === 'win32') {
      // A .cmd wrapper spawning a real ACP agent and worker child must be torn
      // down as a tree via taskkill, even when SystemRoot is absent from env.
      const sentinel = join(dir, 'tree.sentinel')
      const pidFile = join(dir, 'tree.pids')
      const treeAgent = join(dir, 'tree-agent.cjs')
      const treeCmd = join(dir, 'tree-agent.cmd')
      writeFileSync(sentinel, 'run')
      writeFileSync(treeAgent, String.raw`
const fs = require('node:fs')
const sentinel = process.argv[2]
const pidFile = process.argv[3]
const hold = 'setInterval(() => { if (!require("node:fs").existsSync(process.argv[1])) process.exit() }, 50)'
const worker = require('node:child_process').spawn(process.execPath, ['-e', hold, sentinel], { stdio: 'ignore', windowsHide: true })
fs.writeFileSync(pidFile, JSON.stringify([process.pid, worker.pid]))
setInterval(() => { if (!fs.existsSync(sentinel)) process.exit() }, 50)
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { ok: true } }) + '\n')
})
`)
      writeFileSync(treeCmd, '@echo off\r\n"%ACP_TREE_NODE%" "%~dp0tree-agent.cjs" "%~dp0tree.sentinel" "%~dp0tree.pids"\r\n')
      const savedSystemRoot = process.env.SystemRoot
      try {
        const tree = connect({ command: treeCmd, args: [], cwd: dir, env: { ACP_TREE_NODE: process.execPath } })
        await tree.connection.request('ready', {})
        const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[]
        assert.equal(pids.length, 2, 'tree fixture recorded agent and worker pids')
        assert.ok(pids.every(pid => !gone(pid)), 'agent and worker are both running before close')
        delete process.env.SystemRoot
        try {
          await tree.connection.close()
        } finally {
          if (savedSystemRoot !== undefined) process.env.SystemRoot = savedSystemRoot
        }
        const deadline = Date.now() + 3000
        while (pids.some(pid => !gone(pid)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
        assert.ok(pids.every(gone), 'closing a Windows .cmd connection terminates both the agent and its worker without SystemRoot')
        checks += 1
      } finally {
        if (savedSystemRoot !== undefined) process.env.SystemRoot = savedSystemRoot
        rmSync(sentinel, { force: true })
      }

      // If the child has already exited while an orphaned descendant keeps
      // stdout/stderr open, close() settles cleanly instead of hanging 4s.
      const orphanSentinel = join(dir, 'orphan.sentinel')
      const orphanPidFile = join(dir, 'orphan.pid')
      const orphanAgent = join(dir, 'orphan-agent.cjs')
      const orphanHolder = join(dir, 'orphan-holder.cjs')
      writeFileSync(orphanSentinel, 'hold')
      writeFileSync(orphanHolder, String.raw`
const fs = require('node:fs')
fs.writeFileSync(process.argv[3], String(process.pid))
process.send('ready')
setInterval(() => { if (!fs.existsSync(process.argv[2])) process.exit(0) }, 50)
`)
      writeFileSync(orphanAgent, String.raw`
const child = require('node:child_process').spawn(process.execPath, process.argv.slice(2), { stdio: ['ignore', process.stdout, process.stderr, 'ipc'], detached: true, windowsHide: true })
child.once('message', () => process.exit(0))
`)
      try {
        const orphan = connect({ command: process.execPath, args: [orphanAgent, orphanHolder, orphanSentinel, orphanPidFile], cwd: dir })
        await orphan.exited
        const startedAt = Date.now()
        await orphan.connection.close()
        assert.ok(Date.now() - startedAt < 3000, 'close after child exit with open pipes settles before the 4s deadline')
        checks += 1
      } finally {
        rmSync(orphanSentinel, { force: true })
        if (existsSync(orphanPidFile)) {
          const orphanPid = Number(readFileSync(orphanPidFile, 'utf8'))
          try { process.kill(orphanPid) } catch {}
          const deadline = Date.now() + 3000
          while (!gone(orphanPid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25))
        }
      }
    }
    return checks
  } finally {
    await Promise.all(connections.map(connection => connection.close()))
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
