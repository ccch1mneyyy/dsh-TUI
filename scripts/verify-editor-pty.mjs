/**
 * A real child and Ink share one TTY. Type while the external editor is
 * starting, then type the first prompt key after the reply quarantine.
 * Run after compile: node scripts/verify-editor-pty.mjs
 * Windows/macOS: set DSH_TUI_NODE_PTY to a built node-pty directory.
 * Linux also supports util-linux script.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const self = fileURLToPath(import.meta.url)
const repo = process.cwd()
const require = createRequire(join(repo, 'package.json'))
const trace = process.env.DSH_EDITOR_TEST_TRACE
const mark = line => appendFileSync(trace, line + '\n')
const load = path => import(pathToFileURL(join(repo, 'lib/types', path)))

if (process.argv[2] === 'editor') {
  process.stdin.setRawMode(true)
  // A keystroke arriving during editor initialization belongs to the child.
  // Wait for injection before issuing a read, making the parent's head start
  // observable even when the OS would otherwise select the child by chance.
  mark('editor-ready')
  while (!readFileSync(trace, 'utf8').includes('key-injected\n')) await sleep(10)
  await sleep(150)
  process.stdin.on('readable', () => {
    const key = process.stdin.read()?.toString()
    if (key !== 'i') return
    mark('editor-read-i')
    writeFileSync(process.argv[3], 'edited')
    process.exit(0)
  })
  setTimeout(() => process.exit(3), 1500)
} else if (process.argv[2] === 'parent') {
  const React = require('react')
  const { render, Text, useInput } = await load('ui.js')
  const { editInExternalEditor } = await load('utils/externalEditor.js')
  const { isInputSuppressed } = await load('ink/input-suppression.js')
  process.env.VISUAL = '"' + process.execPath + '" "' + self + '" editor'
  const app = await render(React.createElement(function EditorProbe() {
    useInput((input, key) => {
      if (key.ctrl && input === 'g') {
        void editInExternalEditor('draft').then(async result => {
          mark('result-' + JSON.stringify(result))
          while (isInputSuppressed()) await sleep(5)
          mark('prompt-resumed')
        })
      } else if (input === 'k') {
        mark('prompt-read-k')
        setImmediate(() => { app.unmount(); process.exit(0) })
      }
    })
    return React.createElement(Text, null, 'editor ownership probe')
  }), { patchConsole: false, exitOnCtrlC: false })
  mark('prompt-ready')
  // Exercise pending stream work after the child has taken the terminal.
  // A later read(0) can rearm even a stdin that Node just paused.
  while (!readFileSync(trace, 'utf8').includes('editor-ready\n')) await sleep(10)
  process.stdin.pause()
  await new Promise(resolve => setImmediate(resolve))
  process.stdin.read(0)
  mark('refill-ran')
} else {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-editor-pty-'))
  const log = join(tmp, 'trace')
  writeFileSync(log, '')
  const env = { ...process.env, DSH_EDITOR_TEST_TRACE: log }
  let terminal
  try {
    let pty
    try { pty = require(process.env.DSH_TUI_NODE_PTY ?? 'node-pty') } catch (error) {
      if (process.platform !== 'linux' || process.env.DSH_TUI_NODE_PTY) throw error
    }
    if (pty) {
      const child = pty.spawn(process.execPath, [self, 'parent'], { cols: 100, rows: 30, env, cwd: repo })
      child.onData(() => {})
      terminal = {
        write: key => child.write(key),
        kill: () => child.kill(),
        done: new Promise(resolve => child.onExit(({ exitCode }) => resolve(exitCode))),
      }
    } else {
      const quote = value => "'" + value.replaceAll("'", "'\\''") + "'"
      const cmd = [process.execPath, self, 'parent'].map(quote).join(' ')
      const child = spawn('script', ['-qefc', cmd, '/dev/null'], { env, stdio: ['pipe', 'ignore', 'inherit'] })
      child.stdin.on('error', () => {})
      terminal = {
        write: key => child.stdin.write(key),
        kill: () => child.kill(),
        done: new Promise(resolve => { child.once('error', () => resolve(-1)); child.once('exit', resolve) }),
      }
    }
    const waitFor = async line => {
      const deadline = Date.now() + 20000
      while (!readFileSync(log, 'utf8').split('\n').includes(line)) {
        assert.ok(Date.now() < deadline, 'timeout waiting for ' + line + '\n' + readFileSync(log, 'utf8'))
        await sleep(10)
      }
    }
    await waitFor('prompt-ready')
    terminal.write('\x07')
    await waitFor('refill-ran')
    terminal.write('i')
    appendFileSync(log, 'key-injected\n')
    await waitFor('prompt-resumed')
    terminal.write('k')
    await waitFor('prompt-read-k')
    assert.equal(await Promise.race([terminal.done, sleep(5000, -1, { ref: false })]), 0)
    terminal = undefined
    const events = readFileSync(log, 'utf8').trim().split('\n')
    console.log(events.join('\n'))
    assert.ok(events.includes('editor-read-i'))
    assert.ok(events.includes('result-{"kind":"edited","text":"edited"}'))
  } finally {
    terminal?.kill()
    rmSync(tmp, { recursive: true, force: true })
  }
}
