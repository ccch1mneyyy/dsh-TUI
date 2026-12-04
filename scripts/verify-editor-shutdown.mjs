// Run after compile. The child waits like a GUI editor and never changes screens.
// Capture Ink's stream and synchronous unmount writes on the same file descriptor.
import assert from 'node:assert/strict'
import {
  closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable, PassThrough } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const self = fileURLToPath(import.meta.url)
async function waitFor(test) {
  const deadline = Date.now() + 10000
  while (!test()) {
    assert.ok(Date.now() < deadline, 'timed out')
    await sleep(5)
  }
}

if (process.argv[2] === 'child') {
  writeFileSync(process.env.EDITOR_READY, '')
  await waitFor(() => existsSync(process.env.EDITOR_FINISH))
} else {
  const { default: React } = await import('react')
  const { default: xterm } = await import('@xterm/headless')
  const { render, renderSync, Text, AlternateScreen, useInput } = await import('../lib/types/ui.js')
  const { editInExternalEditor } = await import('../lib/types/utils/externalEditor.js')
  const { finishExit } = await import('../lib/types/dsh-adapter/plugin.js')

  const cases = [
    'unmount-on-frame', 'replace-on-frame',
    'unmount', 'finishExit', 'replace-inline', 'replace-alt', 'replace-new-input',
    'close-while-preparing', 'replace-while-preparing', 'return-before-unmount',
  ]
  for (const mode of cases) {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-editor-exit-'))
    const path = join(dir, 'tty')
    const fd = openSync(path, 'w')
    const stdout = new Writable({
      write(chunk, _, done) {
        writeSync(fd, chunk)
        done()
      },
    })
    Object.assign(stdout, { isTTY: true, columns: 80, rows: 15, fd })
    let rawCalls = 0
    function makeInput() {
      return Object.assign(new PassThrough(), {
        isTTY: true,
        setRawMode(raw) {
          this.isRaw = raw
          rawCalls++
          return this
        },
        ref() { return this },
        unref() { return this },
      })
    }
    const stdin = makeInput()
    const term = new xterm.Terminal({ cols: 80, rows: 15, allowProposedApi: true })
    let offset = 0
    const flush = async () => {
      const data = readFileSync(path).subarray(offset)
      offset += data.length
      if (data.length) await new Promise(done => term.write(data, done))
    }

    const options = { stdout, stdin, patchConsole: false, exitOnCtrlC: false }
    let handle, replacement, editing, shutdown
    let input = ''
    function Reader() {
      useInput(text => { input += text })
      return React.createElement(Text, null, 'replacement')
    }
    try {
      process.env.EDITOR_READY = join(dir, 'ready')
      process.env.EDITOR_FINISH = join(dir, 'finish')
      process.env.VISUAL = '"' + process.execPath + '" "' + self + '" child'
      if (mode.endsWith('-on-frame')) {
        let armed = false
        let triggered = false
        const listener = () => {}
        const read = stdin._read
        stdin._handle = { reading: true, readStop() { return 0 } }
        handle = await render(React.createElement(Text, null, 'inline'), {
          ...options,
          onFrame() {
            if (!armed) return
            armed = false
            triggered = true
            if (mode === 'unmount-on-frame') handle.unmount()
            else {
              handle.cleanup()
              replacement = renderSync(React.createElement(Reader), options)
            }
            stdin.on('readable', listener)
          },
        })
        await flush()
        armed = true
        writeFileSync(process.env.EDITOR_FINISH, '')
        editing = editInExternalEditor('draft')
        assert.equal((await editing).kind, 'unchanged')
        assert.ok(triggered, 'handoff must flush a frame')
        const outcome = {
          startedChild: existsSync(process.env.EDITOR_READY),
          keptRead: stdin._read === read,
          keptListener: stdin.listeners('readable').includes(listener),
        }
        assert.deepEqual(outcome, { startedChild: false, keptRead: true, keptListener: true })
        await flush()
        assert.equal(term.buffer.active.type, 'normal')
        if (replacement) {
          stdin.write('k')
          await waitFor(() => input === 'k')
        }
        console.log('PASS', mode)
        continue
      }
      handle = await render(React.createElement(Text, null, 'inline'), options)
      await flush()
      assert.equal(term.buffer.active.type, 'normal')
      editing = editInExternalEditor('draft')
      const duringPrep = mode.endsWith('while-preparing')
      const expectedAlt = mode === 'replace-alt' || mode === 'replace-new-input'
      let currentInput = stdin
      if (!duringPrep) {
        await waitFor(() => existsSync(process.env.EDITOR_READY))
        await flush()
        assert.equal(term.buffer.active.type, 'alternate')
      }
      if (mode === 'return-before-unmount') {
        writeFileSync(process.env.EDITOR_FINISH, '')
        assert.equal((await editing).kind, 'unchanged')
        await flush()
        assert.equal(term.buffer.active.type, 'normal')
        const before = offset
        handle.unmount()
        assert.ok(!readFileSync(path).subarray(before).includes('\x1b[?1049l'), 'duplicate screen exit')
      } else if (mode === 'unmount' || mode === 'close-while-preparing') {
        handle.unmount()
      } else if (mode === 'finishExit') {
        shutdown = finishExit({ logger: { debug() {} } }, handle, false, 'inline exit', undefined, () => {})
        await waitFor(() => readFileSync(path, 'utf8').includes('inline exit'))
      } else {
        handle.cleanup()
        if (mode === 'replace-new-input') currentInput = makeInput()
        const reader = React.createElement(Reader)
        const tree = expectedAlt ? React.createElement(AlternateScreen, null, reader) : reader
        replacement = await render(tree, { ...options, stdin: currentInput })
        await waitFor(() => readFileSync(path, 'utf8').includes('replacement'))
      }
      await flush()
      const screen = expectedAlt ? 'alternate' : 'normal'
      assert.equal(term.buffer.active.type, screen, mode + ' before editor exits')
      const rawBefore = rawCalls
      const bytesBefore = offset
      writeFileSync(process.env.EDITOR_FINISH, '')
      assert.equal((await editing).kind, 'unchanged')
      await shutdown
      await flush()
      if (duringPrep) assert.ok(!existsSync(process.env.EDITOR_READY), 'stale root started an editor')
      assert.equal(term.buffer.active.type, screen, mode + ' after editor exits')
      assert.equal(rawCalls, rawBefore, mode + ' late raw-mode change')
      const late = readFileSync(path).subarray(bytesBefore).toString()
      assert.ok(!/\x1b\[\?1049[hl]|\x1b\[2J/.test(late), mode + ' late screen change')
      if (replacement !== undefined) {
        currentInput.write('k')
        await waitFor(() => input === 'k')
      }
      console.log('PASS', mode)
    } catch (error) {
      console.error('FAIL', mode, error.message)
      process.exitCode = 1
    } finally {
      writeFileSync(process.env.EDITOR_FINISH, '')
      await editing
      await shutdown
      replacement?.unmount()
      handle?.unmount()
      term.dispose()
      closeSync(fd)
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
