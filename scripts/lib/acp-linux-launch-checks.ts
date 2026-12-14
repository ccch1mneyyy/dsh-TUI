import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// Keep the production dependency closure available to the standalone runner.
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
#!/usr/bin/env node
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const version = process.argv[2] === '--version'
const fixture = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))
const trace = value => fs.appendFileSync(fixture.trace, JSON.stringify(value) + '\n')
const tag = path.basename(path.dirname(__filename)).startsWith('wrong') ? 'wrong' : 'expected'
trace({ kind: version ? 'version' : 'start', tag,
  cwd: process.cwd() === fixture.cwd,
  home: os.homedir() === fixture.home,
  tmp: os.tmpdir() === fixture.tmp,
  path: process.env.PATH === fixture.path,
  args: process.argv.slice(4),
})
if (version) {
  process.stdout.write('6.7.8\n')
} else {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-agent-'))
  fs.writeFileSync(path.join(temporary, 'roundtrip'), '中文')
  fs.rmSync(temporary, { recursive: true })
  const rl = require('node:readline').createInterface({ input: process.stdin })
  const wire = value => Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  let outbound = Promise.resolve()
  const send = value => {
    outbound = outbound.then(async () => {
      const bytes = wire(value)
      // Separate writes include UTF-8 characters and a large protocol frame.
      // The OS may coalesce writes; no test assumes a particular read chunk size.
      const width = fixture.large ? 4093 : 17
      for (let at = 0; at < bytes.length; at += width) {
        if (!process.stdout.write(bytes.subarray(at, at + width))) await once(process.stdout, 'drain')
        await new Promise(resolve => setImmediate(resolve))
      }
    })
    return outbound
  }
  const update = value => send({ method: 'session/update', params: { sessionId: tag, update: value } })
  let promptId
  rl.on('line', line => {
    const message = JSON.parse(line)
    trace({ kind: 'wire', method: message.method, id: message.id, result: message.result,
      ...(message.method === 'session/new' ? { cwd: message.params.cwd === fixture.cwd } : {}),
      ...(message.method === 'session/prompt' ? { input: message.params.prompt[0].text === fixture.input } : {}),
    })
    if (message.method === 'initialize') return send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } })
    if (message.method === 'session/list') return send({ id: message.id, result: { sessions: [] } })
    if (message.method === 'session/new') return send({ id: message.id, result: { sessionId: tag } })
    if (message.method === 'session/prompt') {
      promptId = message.id
      process.stderr.write('fake diagnostic 中文\n')
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fixture.output } })
      return send({ id: 700, method: 'session/request_permission', params: { sessionId: tag,
        toolCall: { toolCallId: 'fake-tool', title: 'Fake operation' },
        options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
      } })
    }
    if (message.id === 700 && message.method === undefined) return send({ id: promptId, result: { stopReason: 'end_turn' } })
  })
  rl.on('close', () => process.exit(0))
  setTimeout(() => process.exit(9), 10000).unref()
}
`.trimStart()

const DRIVER = String.raw`
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [backendUrl, root, name] = process.argv.slice(2)
const { createAcpBackend } = await import(backendUrl)
const bin = join(root, 'expected bin 中文')
const wrong = join(root, 'wrong bin 中文')
const cwd = join(root, 'project 空格')
const home = join(root, 'home 用户')
const tmp = join(root, 'tmp 临时')
for (const path of [bin, wrong, cwd, home, tmp]) mkdirSync(path, { recursive: true })
const executable = 'acp-s21-fixture'
const source = readFileSync(join(root, 'agent-source.cjs'), 'utf8')
for (const dir of [bin, wrong, cwd]) {
  symlinkSync(process.execPath, join(dir, 'node'))
  writeFileSync(join(dir, executable), source)
  chmodSync(join(dir, executable), 0o755)
}
const relativeBin = join(cwd, 'bin 相对')
mkdirSync(relativeBin)
symlinkSync(process.execPath, join(relativeBin, 'node'))
writeFileSync(join(relativeBin, executable), source)
chmodSync(join(relativeBin, executable), 0o755)
const external = join(root, 'outside tree')
const externalBin = join(external, 'expected bin 中文')
mkdirSync(join(external, 'child'), { recursive: true })
mkdirSync(externalBin)
symlinkSync(join(external, 'child'), join(cwd, 'link'))
symlinkSync(process.execPath, join(externalBin, 'node'))
const externalScript = join(externalBin, 'payload.cjs')
writeFileSync(externalScript, source)
// Use a native executable for this kernel-path case: Node resolves a script
// entry path itself, so a shebang would additionally exercise Node's loader.
symlinkSync(process.execPath, join(externalBin, executable))
const fixturePath = join(root, 'fixture.json')
const tracePath = join(root, 'wire.jsonl')
writeFileSync(tracePath, '')
const large = name === 'absolute-unicode'
const input = '输入 中文 😀' + (large ? 'i'.repeat(131072) : '')
const output = '回复 中文 😀' + (large ? 'o'.repeat(131072) : '')
const command = name === 'absolute-unicode' ? join(bin, executable) : name === 'relative-command' || name === 'changed-cwd' ? './' + executable : executable
const launchPath = name === 'relative-path' ? 'bin 相对' : name === 'symlink-parent-path' ? 'link/../expected bin 中文' : name === 'empty-path' ? '' : name === 'skip-nonexecutable' ? wrong + ':' + bin : bin
if (name === 'skip-nonexecutable') chmodSync(join(wrong, executable), 0o644)
if (name === 'inherited-path') process.env.PATH = bin
if (name === 'shadowed-path') process.env.PATH = wrong + ':' + (process.env.PATH ?? '/usr/bin:/bin')
const env = { HOME: home, TMPDIR: tmp, ...(name === 'inherited-path' ? {} : { PATH: launchPath }) }
const args = ['', 'argument with spaces', '中文参数', '$HOME;literal', 'quote"inside', 'trailing\\']
const entry = name === 'symlink-parent-path' ? [externalScript] : []
const detectCwd = name === 'changed-cwd' ? wrong : cwd
const fixture = { cwd: detectCwd, home, tmp, path: launchPath, trace: tracePath, input, output, large }
writeFileSync(fixturePath, JSON.stringify(fixture))
const failures = []
let checks = 0
const check = (condition, label) => { checks++; if (!condition) failures.push(label) }
const stderr = []
const host = { cwd: detectCwd, locale: () => 'en', debug() {}, warn() {}, stderr: line => stderr.push(line) }
const backend = createAcpBackend({ key: 'linux-launch', label: 'Linux launch', command, args: [...entry, '--fixture', fixturePath, ...args], versionArgs: [...entry, '--version', fixturePath], env })
let session
try {
  const detected = await backend.detect(host)
  check(detected.installed === true, 'command is detected in the effective launch environment')
  check(detected.version === '6.7.8', 'version probe executes in the effective environment')
  check(backend.catalog !== undefined, 'capability discovery completes')
  if (backend.catalog !== undefined) check((await backend.catalog.list()).length === 0, 'catalog roundtrip completes')
  writeFileSync(fixturePath, JSON.stringify({ ...fixture, cwd }))
  session = await backend.open({ kind: 'create', cwd }, host)
  check(session.ref.sessionId === 'expected', 'the configured executable wins over the parent PATH')
  await session.history()
  const events = []
  let finish
  const done = new Promise(resolve => { finish = resolve })
  session.subscribe(batch => {
    events.push(...batch)
    for (const event of batch) {
      if (event.type === 'permission.request') queueMicrotask(() => session.capabilities.permissions.respond(event.request.requestId, { kind: 'allow-once' }))
      if (event.type === 'turn.end') finish()
    }
  })
  check((await session.submit({ text: input, clientMessageId: 'linux-launch' }, 'turn')).accepted === true, 'prompt accepted')
  let timer
  await Promise.race([done, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('prompt deadline')), 5000) })]).finally(() => clearTimeout(timer))
  const trace = readFileSync(tracePath, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  const starts = trace.filter(row => row.kind === 'start' || row.kind === 'version')
  check(name === 'changed-cwd'
    ? starts.slice(0, -1).every(row => row.tag === 'wrong') && starts.at(-1)?.tag === 'expected'
    : starts.every(row => row.tag === 'expected'), 'each operation resolves the command for its own environment and cwd')
  check(starts.every(row => row.cwd && row.home && row.tmp && row.path), 'all launches preserve cwd, HOME, TMPDIR and PATH')
  check(starts.filter(row => row.kind === 'start').every(row => JSON.stringify(row.args) === JSON.stringify(args)), 'empty, Unicode, spaces and shell punctuation remain literal argv')
  check(trace.some(row => row.kind === 'wire' && row.method === 'session/new' && row.cwd), 'new carries the requested project cwd')
  check(trace.some(row => row.kind === 'wire' && row.method === 'session/prompt' && row.input), 'stdin carries the complete prompt')
  check(events.filter(event => event.type === 'assistant.delta' && event.delta.kind === 'text').map(event => event.delta.text).join('') === output, 'fragmented UTF-8 stdout is complete and ordered')
  check(stderr.includes('fake diagnostic 中文'), 'stderr diagnostics stay separate from protocol stdout')
  check(trace.some(row => row.id === 700 && row.result?.outcome?.optionId === 'yes'), 'reverse permission request receives the actual response')
  check(events.filter(event => event.type === 'turn.end').length === 1 && session.status === 'idle', 'roundtrip ends exactly once and returns idle')
} catch (error) {
  failures.push('unexpected error: ' + (error instanceof Error ? error.message : String(error)))
} finally {
  await session?.dispose()
}
console.log(JSON.stringify({ case: name, checks, failures }))
if (failures.length) process.exitCode = 1
`

/** Real Linux children only; other platforms explicitly leave this scope unmeasured. */
export function verifyAcpLinuxLaunch(): number {
  if (process.platform !== 'linux') {
    console.log('verify:acp-linux-launch NOT_RUN (non-Linux host)')
    return 0
  }
  assert.equal(typeof createAcpBackend, 'function')
  const root = mkdtempSync(join(tmpdir(), 'verify-acp-linux-'))
  let checks = 0
  const failures: string[] = []
  try {
    const driver = join(root, 'driver.mjs')
    writeFileSync(driver, DRIVER)
    for (const name of ['absolute-unicode', 'configured-path', 'inherited-path', 'shadowed-path', 'relative-command', 'relative-path', 'symlink-parent-path', 'empty-path', 'skip-nonexecutable', 'changed-cwd']) {
      const directory = join(root, name)
      mkdirSync(directory)
      writeFileSync(join(directory, 'agent-source.cjs'), FAKE_AGENT)
      const run = spawnSync(process.execPath, [...process.execArgv, driver, import.meta.resolve('../../src/backends/acp/backend.js'), directory, name], {
        encoding: 'utf8', timeout: 15_000, maxBuffer: 1024 * 1024,
      })
      const line = run.stdout.trim().split('\n').at(-1)
      let result: { checks: number; failures: string[] } | undefined
      try { result = JSON.parse(line ?? '') as typeof result } catch { /* reported below */ }
      if (run.status !== 0 || result === undefined || result.failures.length) {
        failures.push(`${name}: ${result?.failures.join('; ') ?? run.error?.message ?? run.stderr.trim()}`)
      } else {
        checks += result.checks
      }
    }
    assert.deepEqual(failures, [], 'native Linux launch checks failed')
    return checks
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
