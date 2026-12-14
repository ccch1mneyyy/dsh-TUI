/** Real Linux environment lookup, isolated from the verifier's PATH and cwd. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Also supplies the production dependency closure to the standalone runner.
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const AGENT = String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const version = process.argv[2] === '--version'
const fixture = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))
const tag = path.basename(path.dirname(__filename)).startsWith('wrong') ? 'wrong' : 'expected'
fs.appendFileSync(fixture.trace, JSON.stringify({ version, tag,
  environment: [process.cwd() === fixture.cwd, os.homedir() === fixture.home, os.tmpdir() === fixture.tmp, process.env.PATH === fixture.path],
  args: process.argv.slice(4),
}) + '\n')
if (version) process.stdout.write('6.7.8\n')
else {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-fixture-'))
  fs.rmSync(temporary, { recursive: true })
  const rl = require('node:readline').createInterface({ input: process.stdin })
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  rl.on('line', line => {
    const message = JSON.parse(line)
    if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } })
    if (message.method === 'session/list') return send({ id: message.id, result: { sessions: [] } })
    if (message.method === 'session/new') return send({ id: message.id, result: { sessionId: tag } })
    if (message.method === 'session/prompt') {
      send({ method: 'session/update', params: { sessionId: tag, update: { sessionUpdate: 'agent_message_chunk', content: message.params.prompt[0] } } })
      send({ id: message.id, result: { stopReason: 'end_turn' } })
    }
  })
  rl.on('close', () => process.exit(0))
  setTimeout(() => process.exit(9), 10000).unref()
}
`

const DRIVER = String.raw`
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [backendUrl, root, name] = process.argv.slice(2)
const { createAcpBackend } = await import(backendUrl)
const bin = join(root, 'expected bin 中文')
const wrong = join(root, 'wrong bin 中文')
const cwd = join(root, 'project 空格')
const relative = join(cwd, 'bin 相对')
const home = join(root, 'home 用户')
const tmp = join(root, 'tmp 临时')
const executable = 'acp-linux-fixture'
const source = readFileSync(join(root, 'agent.cjs'), 'utf8')
for (const dir of [bin, wrong, cwd, relative, home, tmp]) mkdirSync(dir, { recursive: true })
for (const dir of [bin, wrong, cwd, relative]) {
  symlinkSync(process.execPath, join(dir, 'node'))
  writeFileSync(join(dir, executable), source)
  chmodSync(join(dir, executable), 0o755)
}
// A native executable isolates the kernel's symlink/.. lookup from Node's
// separate resolution of a shebang script entry.
const outside = join(root, 'outside')
const outsideBin = join(outside, 'bin')
mkdirSync(join(outside, 'child'), { recursive: true })
mkdirSync(outsideBin)
symlinkSync(join(outside, 'child'), join(cwd, 'link'))
symlinkSync(process.execPath, join(outsideBin, executable))
const script = join(outsideBin, 'payload.cjs')
writeFileSync(script, source)
if (name === 'inherited') process.env.PATH = bin
if (name === 'shadow') process.env.PATH = wrong + ':' + (process.env.PATH ?? '/usr/bin:/bin')
if (name === 'skip-entry') chmodSync(join(wrong, executable), 0o644)
const command = name === 'absolute' ? join(bin, executable) : name === 'relative' || name === 'changed-cwd' ? './' + executable : executable
const launchPath = name === 'relative-path' ? 'bin 相对' : name === 'empty-path' ? '' : name === 'skip-entry' ? wrong + ':' + bin : name === 'symlink-parent' ? 'link/../bin' : bin
const env = { HOME: home, TMPDIR: tmp, ...(name === 'inherited' ? {} : { PATH: launchPath }) }
const detectCwd = name === 'changed-cwd' ? wrong : cwd
const trace = join(root, 'trace.jsonl')
const fixtureFile = join(root, 'fixture.json')
const fixture = { cwd: detectCwd, home, tmp, path: launchPath, trace }
writeFileSync(fixtureFile, JSON.stringify(fixture))
writeFileSync(trace, '')
const args = ['', '中文 and spaces', '$HOME;literal', 'quote"inside', 'trailing\\']
const entry = name === 'symlink-parent' ? [script] : []
const host = { cwd: detectCwd, locale: () => 'en', debug() {}, warn() {} }
const backend = createAcpBackend({ key: 'linux-launch', label: 'Linux launch', command, args: [...entry, '--fixture', fixtureFile, ...args], versionArgs: [...entry, '--version', fixtureFile], env })
let session
try {
  const detection = await backend.detect(host)
  assert.equal(detection.installed, true, 'effective command is detected')
  assert.equal(detection.version, '6.7.8', 'version uses the effective environment')
  assert.ok(backend.catalog, 'capability discovery uses the effective command')
  assert.deepEqual(await backend.catalog.list(), [])
  writeFileSync(fixtureFile, JSON.stringify({ ...fixture, cwd }))
  session = await backend.open({ kind: 'create', cwd }, host)
  assert.equal(session.ref.sessionId, 'expected', 'open resolves its own cwd and configured PATH')
  await session.history()
  const events = []
  let finish
  const finished = new Promise(resolve => { finish = resolve })
  session.subscribe(batch => { events.push(...batch); if (batch.some(event => event.type === 'turn.end')) finish() })
  assert.equal((await session.submit({ text: 'Linux roundtrip 中文', clientMessageId: 'linux' }, 'turn')).accepted, true)
  let timer
  await Promise.race([finished, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('roundtrip timed out')), 5000) })]).finally(() => clearTimeout(timer))
  assert.deepEqual(events.filter(event => event.type === 'assistant.delta').map(event => event.delta.text), ['Linux roundtrip 中文'])
  assert.equal(session.status, 'idle')
  const launches = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.equal(launches.length, 4, 'version, discovery, catalog and live connection each start once')
  assert.ok(launches.every(row => row.environment.every(Boolean)), 'all launches preserve cwd, HOME, TMPDIR and PATH')
  assert.deepEqual(launches.map(row => row.tag), name === 'changed-cwd' ? ['wrong', 'wrong', 'wrong', 'expected'] : Array(4).fill('expected'))
  assert.ok(launches.filter(row => !row.version).every(row => JSON.stringify(row.args) === JSON.stringify(args)), 'argv remains literal')
} finally { await session?.dispose() }
`

/** Each counted check is a complete isolated launch scenario. */
export function verifyAcpLinuxLaunch(): number {
  if (process.platform !== 'linux') {
    console.log('verify:acp-linux-launch NOT_RUN (non-Linux host)')
    return 0
  }
  assert.equal(typeof createAcpBackend, 'function')
  const root = mkdtempSync(join(tmpdir(), 'verify-acp-linux-'))
  const cases = ['absolute', 'configured', 'inherited', 'shadow', 'relative', 'relative-path', 'empty-path', 'skip-entry', 'changed-cwd', 'symlink-parent']
  try {
    const driver = join(root, 'driver.mjs')
    writeFileSync(driver, DRIVER)
    for (const name of cases) {
      const directory = join(root, name)
      mkdirSync(directory)
      writeFileSync(join(directory, 'agent.cjs'), AGENT)
      const result = spawnSync(process.execPath, [...process.execArgv, driver, import.meta.resolve('../../src/backends/acp/backend.js'), directory, name], { encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024 })
      assert.equal(result.status, 0, `${name}: ${result.error?.message ?? result.stderr}`)
    }
    return cases.length
  } finally { rmSync(root, { recursive: true, force: true }) }
}
