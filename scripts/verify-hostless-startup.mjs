#!/usr/bin/env node
/** Run after bundling: node scripts/verify-hostless-startup.mjs.
 * Real launcher, bundle, React screen and /kernel, with a fake terminal and
 * no access to dev-installed framework peers, CLI credentials or real HOME. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

const repo = resolve(import.meta.dirname, '..')
const home = mkdtempSync(join(tmpdir(), 'hostless-tui-'))
const profile = join(home, '.dsh', 'profiles', 'dsh-tui')
const data = join(home, '.dsh-tui')
const bin = join(home, 'bin')
const preload = join(home, 'tty.mjs')
const path = process.platform === 'win32' ? `${bin};${join(process.env.SystemRoot, 'System32')}` : bin
mkdirSync(bin)
mkdirSync(data)
writeFileSync(join(data, 'resume.txt'), 'previous-dsh')
writeFileSync(join(data, 'last-run.json'), 'previous-run')
writeFileSync(preload, `
import { createRequire, registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { basename } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
// Use the compiled, unbundled entry for the profile fixtures: replace
// just its host boundary, not the application, renderer or backend.
const fakeHost = process.env.MOCK_PROFILE
registerHooks({ resolve(spec, ctx, next) {
  if (fakeHost && spec === './host-dsh.js' && ctx.parentURL?.endsWith('/dsh-adapter/host-entry.js')) {
    return { url: new URL('fake-host.mjs', import.meta.url).href, shortCircuit: true }
  }
  if (!fakeHost && spec.startsWith('@deepseek-ai/')) throw new Error('unexpected host peer: ' + spec)
  return next(spec, ctx)
} })
const input = new PassThrough()
input.isTTY = true
input.setRawMode = () => input
input.ref = input.unref = () => input
// The ACP fixture is itself a Node child and needs its real stdio pipes.
if (basename(process.argv[1]) !== 'opencode') Object.defineProperty(process, 'stdin', { value: input })
Object.assign(process.stdout, { isTTY: true, columns: 115, rows: 42 })
if (process.argv[1].endsWith('host-entry.js')) {
  const restarted = process.env.DSH_TUI_RESTART_CHILD === '1'
  const handoff = process.env.MOCK_HANDOFF
  if (restarted && handoff) assert.equal(process.env.DSH_TUI_LOCAL_REASON, 'disabled', handoff + ' lost --no-dsh')
  const write = process.stdout.write.bind(process.stdout)
  // Streamed replies are incremental cursor updates, not a contiguous string.
  const terminal = process.env.MOCK_ACP_LOG
    ? new (createRequire(${JSON.stringify(import.meta.url)})('@xterm/headless').Terminal)({ cols: 115, rows: 42, allowProposedApi: true })
    : undefined
  let screen = '', picker = false, sent = false
  const submit = text => {
    if (sent) return
    sent = true
    setImmediate(() => input.write(text + '\\r'))
  }
  setTimeout(() => process.exit(9), 15000)
  process.stdout.write = (...args) => {
    const result = write(...args)
    if (terminal) {
      terminal.write(args[0], () => {
        const buf = terminal.buffer.active
        const view = Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true)).join(' ')
        if (handoff === 'kernel' && !restarted) {
          if (view.includes('/kernel to switch')) submit('/kernel acp-opencode')
        } else if (handoff === 'kernel' && !sent) {
          if (view.includes('OpenCode') && view.includes('Default')) submit('after-switch')
        } else if (handoff === 'restart' && !restarted) {
          if (view.includes('Localanswerverified')) submit('/restart')
        } else if (view.includes(handoff === 'restart' ? 'Localhistoryverified' : 'Localanswerverified') && (fakeHost !== 'late' || view.includes('session retained'))) {
          write('', () => process.exit(0))
        }
      })
      return result
    }
    screen += stripVTControlCharacters(String(args[0]))
    if (!picker && screen.replaceAll(' ', '').includes('/kerneltoswitch')) {
      picker = true
      screen = ''
      setImmediate(() => input.write('/kernel\\r'))
    } else if (picker && screen.includes('Claude') && screen.includes('Codex')) {
      // Exit only after the picker frame drains; the real terminal cleanup
      // contract is exercised separately by the PTY suite.
      write('', () => process.exit(0))
    }
    return result
  }
}
`)

function run(args, overrides = {}) {
  const target = overrides.MOCK_PROFILE ? 'lib/types/dsh-adapter/host-entry.js' : 'bin/dsh-tui.js'
  const result = spawnSync(process.execPath, [join(repo, target), ...args], {
    cwd: repo, timeout: 25000, encoding: 'utf8',
    env: {
      HOME: home, USERPROFILE: home, DSH_HOME: join(home, '.dsh'), PATH: path,
      DSH_TUI_LANG: 'en', DSH_TUI_NO_LAUNCHPAD: '1', TERM: 'xterm-256color',
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, ...overrides,
    },
  })
  const output = stripVTControlCharacters(`${result.stdout}\n${result.stderr}`)
  assert.ifError(result.error)
  assert.doesNotMatch(output, /unexpected host peer|ERR_MODULE_NOT_FOUND/)
  return { status: result.status, output }
}

function screen(args, expected, env) {
  const { status, output } = run(args, env)
  assert.equal(status, 0, output)
  assert.match(output.replaceAll(' ', ''), expected)
  assert.match(output, /Claude/)
  assert.match(output, /Codex/)
  return output.replaceAll(' ', '')
}

try {
  // A compatible profile predating the private peers still owns normal startup.
  const legacyHome = join(home, 'legacy')
  const legacy = join(legacyHome, 'profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui')
  mkdirSync(join(legacy, 'bin'), { recursive: true })
  const [major, minor] = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version.split('.')
  writeFileSync(join(legacy, 'package.json'), JSON.stringify({ version: `${major}.${minor}.0-0` }))
  writeFileSync(join(legacy, 'bin/dsh-tui.js'), `console.log('delegated to compatible profile')`)
  // cmd.exe starts successfully even when its dsh command is absent.
  const missingHost = process.platform === 'win32'
    ? /DSHsessionfailedtoopen:dsh--versionfailed/ : /DSHsessionfailedtoopen:nodshonPATH/
  screen(['private-prompt'], missingHost, { DSH_HOME: legacyHome })
  const legacyBin = join(legacyHome, 'bin')
  mkdirSync(legacyBin)
  if (process.platform === 'win32') writeFileSync(join(legacyBin, 'dsh.cmd'), '@exit /b 0\r\n')
  else writeFileSync(join(legacyBin, 'dsh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const delegated = run([], { DSH_HOME: legacyHome, PATH: legacyBin + delimiter + path })
  assert.equal(delegated.status, 0, delegated.output)
  assert.match(delegated.output, /delegated to compatible profile/)

  screen(['--', 'private-prompt', '--backend', 'codex', '--no-dsh'], missingHost)
  // A replacement may have selected a plugin right before its host failed.
  // Neither the one-shot handoff nor the remembered backend can open it here.
  const orphaned = { DSH_TUI_BACKEND_HANDOFF: 'plugin-demo', DSH_TUI_BACKEND: 'plugin-demo' }
  screen(['private-prompt'], /DSHsessionfailedtoopen:dsh-tuiprofileunavailable/, orphaned)
  assert.equal(run(['--resume', 'previous-dsh'], orphaned).status, 1)
  assert.equal(readFileSync(join(data, 'resume.txt'), 'utf8'), 'previous-dsh')
  assert.equal(readFileSync(join(data, 'last-run.json'), 'utf8'), 'previous-run')
  assert.ok(!existsSync(join(data, 'kernel.json')))
  const history = join(data, 'history.jsonl')
  if (existsSync(history)) assert.doesNotMatch(readFileSync(history, 'utf8'), /private-prompt/)
  assert.equal(run(['--resume', 'previous-dsh']).status, 1)
  assert.equal(run(['--dump-config']).status, 1)
  assert.equal(run([], { NODE_OPTIONS: '' }).status, 1)
  assert.equal(run([], { DSH_TUI_HOST_ENTRY: '0' }).status, 1)
  assert.equal(run(['--no-dsh'], { NODE_OPTIONS: '' }).status, 2)
  assert.equal(run(['--no-dsh'], { DSH_TUI_HOST_ENTRY: '0' }).status, 2)
  assert.equal(run(['--no-dsh', '--dump-config']).status, 2)
  assert.equal(run(['--no-dsh', '--backend=dsh']).status, 2)
  assert.equal(run(['--no-dsh', '--resume', 'previous-dsh']).status, 1)
  {
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'dsh.cmd'), '@echo called >> "%USERPROFILE%\\probes"\r\n@exit /b 4\r\n')
    } else writeFileSync(join(bin, 'dsh'), '#!/bin/sh\necho called >> "$HOME/probes"\nexit 4\n', { mode: 0o755 })
    screen(['--backend', 'codex'], /Codexsessionfailedtoopen:codexwasnotfound/)
    assert.ok(!existsSync(join(home, 'probes')), 'cold Codex boot must not start dsh')
    const pkg = join(profile, 'node_modules/@deepseek-harness-tui/dsh-tui')
    mkdirSync(pkg, { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version: '0.0.1' }))
    screen([], /incompatibledsh-tuiprofileversion/)
    writeFileSync(join(pkg, 'package.json'), readFileSync(join(repo, 'package.json')))
    const env = { DSH_TUI_NO_DELEGATE: '1' }
    screen([], /DSHsessionfailedtoopen:.*launcherscript/s, env)
    writeFileSync(join(profile, 'cordis.patch.yml'), '- id: dsh-tui\n  config:\n    backend: !!js "claude"\n')
    screen(['--backend=codex'], /DSHsessionfailedtoopen:/, env)
    assert.ok(!existsSync(join(home, 'probes')), 'do not delegate a failed probe or dynamic pin')

    // A visible picker alone does not prove that a backend can actually run.
    // Use an isolated ACP executable, not a developer's CLI or credentials.
    const log = join(home, 'requests')
    writeFileSync(join(bin, 'opencode'), `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0) }
const { appendFileSync } = require('node:fs')
const send = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }))
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } })
  if (method === 'session/new') return send({ id, result: { sessionId: 'local-test' } })
  if (method === 'session/load') {
    if (params.sessionId !== 'local-test') throw new Error('Wrong session')
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Localhistoryverified' },
    } } })
    return send({ id, result: {} })
  }
  if (method === 'session/prompt') {
    appendFileSync(process.env.MOCK_ACP_LOG, JSON.stringify(params.prompt) + '\\n')
    send({ method: 'session/update', params: { sessionId: 'local-test', update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Localanswerverified' },
    } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  send({ id, result: {} })
})
`, { mode: 0o755 })
    if (process.platform === 'win32') {
      writeFileSync(join(bin, 'opencode.cmd'), `@"${process.execPath}" "%~dp0opencode" %*\r\n`)
    }
    const turn = run(['--backend', 'acp-opencode', 'local-message'], {
      DSH_HOME: join(home, 'fresh'), MOCK_ACP_LOG: log,
    })
    assert.equal(turn.status, 0, turn.output)
    assert.deepEqual(JSON.parse(readFileSync(log, 'utf8')), [{ type: 'text', text: 'local-message' }])
    // This profile has an unreadable launcher and a dynamic backend pin.
    // The explicit prefix must skip both, without consuming a literal flag.
    const isolated = run(['--no-dsh', '--backend=acp-opencode', '--', 'literal', '--no-dsh'], {
      MOCK_ACP_LOG: join(home, 'isolated-requests'), MOCK_HANDOFF: 'restart',
    })
    assert.equal(isolated.status, 0, isolated.output)
    assert.doesNotMatch(isolated.output, /cannot host this launch|cannot delegate|launcherscript|DSH session failed/)
    assert.deepEqual(JSON.parse(readFileSync(join(home, 'isolated-requests'), 'utf8')), [{ type: 'text', text: 'literal --no-dsh' }])
    // The prompt that had no destination must not follow a kernel switch.
    const switchLog = join(home, 'switch-requests')
    const switched = run(['--no-dsh', 'never-forward'], { MOCK_ACP_LOG: switchLog, MOCK_HANDOFF: 'kernel' })
    assert.equal(switched.status, 0, switched.output)
    assert.deepEqual(JSON.parse(readFileSync(switchLog, 'utf8')), [{ type: 'text', text: 'after-switch' }])
    assert.equal(readFileSync(join(data, 'resume.txt'), 'utf8'), 'previous-dsh')

    writeFileSync(join(home, 'fake-host.mjs'), `
import { createRequire } from 'node:module'
import { existsSync, watch } from 'node:fs'
import { dirname } from 'node:path'
const { Context } = createRequire(${JSON.stringify(import.meta.url)})('@deepseek-ai/cordis')
export const NO_DSH_ON_PATH = 'missing'
export class HostComposeError extends Error {}
export async function loadHostDsh() { return {} }
export async function prepareHostRoot() {
  return {
    ctx: new Context(), kernelVersion: '0.4.0-rc.2',
    selectKernel() {}, uninstallFailLoud() {},
    async compose() {
      if (process.env.MOCK_PROFILE === 'empty') return
      const log = process.env.MOCK_ACP_LOG
      if (!existsSync(log)) await new Promise(resolve => {
        const done = () => { if (existsSync(log)) { watcher.close(); resolve() } }
        const watcher = watch(dirname(log), done)
        done()
      })
      throw new Error('PRIVATE_PLUGIN_DIAGNOSTIC')
    },
  }
}
`)
    // A valid host with an empty profile has no DSH session to select.
    writeFileSync(join(data, 'onboarding.json'), JSON.stringify({ completed: true, version: 1 }))
    writeFileSync(join(data, 'home.json'), JSON.stringify({ seen: true }))
    const empty = screen([], /profilehasnodsh-tuirow/, {
      MOCK_PROFILE: 'empty', DSH_HOME: join(home, 'empty'), DSH_TUI_BACKEND: 'dsh',
    })
    assert.match(empty, /DeepSeekHarness.*Unavailable/s)
    assert.doesNotMatch(empty, /DeepSeekHarnessReady|✓/)
    // Fail only after the first turn crossed the backend boundary.
    const lateLog = join(home, 'late-requests')
    const late = run(['late-message'], {
      MOCK_PROFILE: 'late', MOCK_ACP_LOG: lateLog, DSH_HOME: join(home, 'late'), DSH_TUI_BACKEND: 'acp-opencode',
    })
    assert.equal(late.status, 0, late.output.slice(-1400))
    assert.doesNotMatch(late.output, /PRIVATE_PLUGIN_DIAGNOSTIC/)
    assert.deepEqual(JSON.parse(readFileSync(lateLog, 'utf8')), [{ type: 'text', text: 'late-message' }])
    assert.ok(!existsSync(join(home, 'probes')), 'ACP should work without invoking dsh')
  }
  console.log('hostless startup: recovery, picker, /kernel, /restart and resume guards OK; direct and late-failure ACP turns OK')
} finally {
  rmSync(home, { recursive: true, force: true })
}
