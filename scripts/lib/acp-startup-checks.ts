/** Startup failures over real Node fake processes. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'
import { AcpConnection } from '../../src/backends/acp/rpc.js'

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

// Answers with the path it was started as, so the caller sees which copy ran.
const LOOKUP_AGENT = String.raw`
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
if (process.argv.includes('--version')) {
  if (process.env.ACP_LOOKUP === 'configured') console.log('6.7.8')
} else require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  send({ id: m.id, result: m.method === 'initialize' ? { protocolVersion: 1 } : { sessionId: process.argv0 } })
})
`

// Answers every request with the arguments it was started with.
const ARGV_AGENT = String.raw`
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { argv: process.argv.slice(2) } }) + '\n')
})
`

export async function verifyAcpStartup(): Promise<number> {
  let checks = 0
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-startup-'))
  const script = join(dir, 'agent.cjs')
  const traceFile = join(dir, 'trace.txt')
  writeFileSync(script, FAKE_AGENT)
  const logs: string[] = []
  const debugLogs: string[] = []
  const fallbackHost: BackendHost = { cwd: dir, locale: () => 'en', debug: line => { debugLogs.push(line) }, warn() {} }
  const host: BackendHost = { ...fallbackHost, stderr: line => { logs.push(line) } }
  const open = (mode: string, sessionHost = host) => createAcpBackend({
    key: 'startup', label: 'Startup', command: process.execPath, args: [script],
    env: { NODE_NO_WARNINGS: '1', ACP_STARTUP_MODE: mode, ACP_STARTUP_TRACE: traceFile },
  }).open({ kind: 'create', cwd: dir }, sessionHost)
  try {
    writeFileSync(traceFile, '')
    await assert.rejects(open('version'), /protocol version 99; this client supports 1/u)
    assert.equal(readFileSync(traceFile, 'utf8'), 'initialize\n', 'an unsupported protocol version never reaches session/new')
    checks += 2
    await assert.rejects(open('bad-id'), /returned no session id/u, 'a non-string session id fails setup')
    checks += 1
    await assert.rejects(open('exit'), /exited/u)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual({ stderr: logs, debug: debugLogs }, { stderr: ['configuration file missing'], debug: [] }, 'a void stderr hook receives the final line once without a debug duplicate')
    checks += 2
    logs.length = 0
    debugLogs.length = 0
    await assert.rejects(open('exit', fallbackHost), /exited/u)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.deepEqual({ stderr: logs, debug: debugLogs }, { stderr: [], debug: ['acp:startup: configuration file missing'] }, 'without a stderr hook, debug receives the final line once with the backend prefix')
    checks += 2

    // POSIX lookup follows the launch's own PATH and cwd and needs no `which`;
    // Windows keeps `where`, which this fixture (a symlinked node) cannot use.
    if (process.platform !== 'win32') {
      const lookup = join(dir, 'lookup.cjs')
      writeFileSync(lookup, LOOKUP_AGENT)
      for (const project of ['first', 'second']) {
        mkdirSync(join(dir, project, 'bin'), { recursive: true })
        symlinkSync(process.execPath, join(dir, project, 'bin', 'acp-lookup-fixture'))
      }
      const backend = createAcpBackend({
        key: 'lookup', label: 'Lookup', command: 'acp-lookup-fixture', args: [lookup], versionArgs: [lookup, '--version'],
        env: { PATH: 'bin', ACP_LOOKUP: 'configured' },
      })
      const detected = await backend.detect({ ...host, cwd: join(dir, 'first') })
      assert.ok(detected.installed && detected.version === '6.7.8', 'a command on the configured PATH is found, and its version probe runs with that environment')
      const session = await backend.open({ kind: 'create', cwd: join(dir, 'second') }, { ...host, cwd: join(dir, 'first') })
      assert.equal(session.ref.sessionId, join(dir, 'second', 'bin', 'acp-lookup-fixture'), 'a session opened elsewhere resolves the command from its own cwd')
      await session.dispose()
      checks += 2

      // A timed-out version probe must stop even when it ignores SIGTERM.
      const hungVersion = join(dir, 'hung-version.cjs')
      const versionPid = join(dir, 'version.pid')
      writeFileSync(hungVersion, String.raw`
process.on('SIGTERM', () => {})
require('node:fs').writeFileSync(process.argv[2], String(process.pid))
process.stdout.write('7.8.9\n')
setTimeout(() => process.exit(97), 20_000)
`)
      const detecting = createAcpBackend({
        key: 'hung-version', label: 'Hung version', command: process.execPath, args: [], versionArgs: [hungVersion, versionPid],
      }).detect(host)
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        const detected = await Promise.race([
          detecting,
          new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error('ACP version probe exceeded its timeout')), 13_000) }),
        ])
        assert.ok(
          detected.installed === false && detected.cliFound === true && detected.status === 'broken'
            && detected.version === undefined && typeof detected.diagnostic === 'string',
          'a timed-out probe reports broken with diagnostic and discards its partial version output',
        )
        assert.throws(() => process.kill(Number(readFileSync(versionPid, 'utf8')), 0), { code: 'ESRCH' }, 'the timed-out version process has exited')
        checks += 2
      } finally {
        clearTimeout(deadline)
        if (existsSync(versionPid)) {
          try { process.kill(Number(readFileSync(versionPid, 'utf8')), 'SIGKILL') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
        }
        await detecting
      }
    }

    // A Windows .cmd/.bat agent starts through cmd.exe and must still get each argument unchanged.
    if (process.platform === 'win32') {
      const args = ['two words', '中文参数', '', 'a"b c', 'C:\\目录 with space\\tail\\']
      for (const [folder, shim] of [['中文 path with spaces', '代理 shim.cmd'], ['batch 中文 path', '代理 shim.bat'], [join('node_modules', '.bin'), 'fake-acp.cmd']] as const) {
        const cwd = join(dir, folder)
        mkdirSync(cwd, { recursive: true })
        writeFileSync(join(cwd, 'argv.cjs'), ARGV_AGENT)
        writeFileSync(join(cwd, shim), '@echo off\r\n"%ACP_LAUNCH_NODE%" "%~dp0argv.cjs" %*\r\n')
        const connection = new AcpConnection({ command: join(cwd, shim), args, cwd, env: { ACP_LAUNCH_NODE: process.execPath } },
          { notification() {}, request: async () => null, stderr() {}, exit() {} })
        try {
          const { argv } = await connection.request<{ argv: string[] }>('initialize', {})
          assert.deepEqual(argv, args, `${join(folder, shim)} passes every argument through unchanged`)
        } finally {
          await connection.close()
        }
        checks += 1
      }

      const cwd = join(dir, '中文 version path')
      const shim = join(cwd, 'version shim.cmd')
      mkdirSync(cwd, { recursive: true })
      writeFileSync(join(cwd, 'version.cjs'), LOOKUP_AGENT)
      writeFileSync(shim, '@echo off\r\n"%ACP_LAUNCH_NODE%" "%~dp0version.cjs" %*\r\n')
      const detected = await createAcpBackend({
        key: 'version-shim', label: 'Version shim', command: shim, args: [], versionArgs: ['--version'],
        env: { ACP_LAUNCH_NODE: process.execPath, ACP_LOOKUP: 'configured' },
      }).detect({ ...host, cwd })
      assert.ok(detected.installed && detected.version === '6.7.8', 'a Windows shim with a Unicode path and spaces supports the version probe')
      checks += 1
    }
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
