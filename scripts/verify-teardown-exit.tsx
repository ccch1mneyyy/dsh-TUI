/**
 * Teardown vs user-exit funnel (issue #12): the DSH launcher's boot-time
 * recompose disposes every cordis entry once, which unmounts the Ink
 * instance and settles waitUntilExit — the exact sequence a user exit
 * produces. Before the fix both paths ran the full leave sequence
 * (resume marker + disposeRootAndExit), so the process exited 0 with no
 * error mid-recompose: "flash back to bash, no error message".
 *
 * This script drives the exported funnel directly and asserts:
 * 1. teardown → handleExit: onUserExit never runs (process would live on);
 * 2. teardown → handleExit(error): error path is gated too;
 * 3. plain handleExit: onUserExit runs exactly once (exited latch);
 * 4. handleExit(error): the error reaches onUserExit.
 * Then exercise the same contract with real Ink and no host modules.
 */
import { closeSync, openSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { devNull } from 'node:os'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate as nextTurn } from 'node:timers/promises'

process.env.DSH_TUI_THEME = 'dark'
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('@deepseek-ai/') || specifier.includes('/dsh-adapter/')) {
    throw new Error(`screen lifecycle loaded a host dependency: ${specifier}`)
  }
  return next(specifier, context)
} })
const { createTuiScreen } = await import('../src/runtime/screen.js')
const { createExitFunnel } = await import('../src/runtime/terminalExit.js')
const { Text, useApp } = await import('../src/ui.js')
const { ENTER_ALT_SCREEN, EXIT_ALT_SCREEN } = await import('../src/ink/termio/dec.js')
const React = await import('react')

let failed = 0
const check = (name: string, ok: boolean) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}: ${name}`)
  if (!ok) failed++
}

// 1. teardown before settle: the user-exit sequence must never run.
{
  let calls = 0
  const funnel = createExitFunnel({ onUserExit: () => calls++ })
  funnel.markTeardown()
  funnel.handleExit()
  funnel.handleExit()
  check('teardown does not reach the user-exit path', calls === 0)
}

// 2. teardown gates the error path too (a crash during recompose must not
//    exit the process either).
{
  let calls = 0
  const funnel = createExitFunnel({ onUserExit: () => calls++ })
  funnel.markTeardown()
  funnel.handleExit(new Error('render boom'))
  check('teardown swallows error-driven settle', calls === 0)
}

// 3. user exit: runs once, second settle is a no-op.
{
  const seen: unknown[] = []
  const funnel = createExitFunnel({ onUserExit: error => seen.push(error) })
  funnel.handleExit()
  funnel.handleExit()
  check('user exit reaches onUserExit exactly once', seen.length === 1 && seen[0] === undefined)
}

// 4. error exit: the error is forwarded.
{
  const seen: unknown[] = []
  const funnel = createExitFunnel({ onUserExit: error => seen.push(error) })
  const boom = new Error('boom')
  funnel.handleExit(boom)
  check('error exit forwards the error', seen.length === 1 && seen[0] === boom)
}

// The real renderer must distinguish an unmount during recompose from both
// ways Ink can settle. Hold stdout's drain callback to test the first-frame gate.
class Input extends PassThrough {
  isTTY = true
  isRaw = false
  setRawMode(value: boolean): this { this.isRaw = value; return this }
  ref(): this { return this }
  unref(): this { return this }
}
for (const mode of ['teardown', 'exit', 'error', 'handoff'] as const) {
  const fullscreen = mode !== 'exit'
  const events: string[] = []
  const exits: unknown[] = []
  const drain = Promise.withResolvers<() => void>()
  const fd = openSync(devNull, 'w') // Ink restores terminal modes with writeSync on exit.
  let output = ''
  const stdout = Object.assign(new Writable({
    write(chunk, _, done) {
      output += String(chunk)
      if (chunk.length === 0) drain.resolve(done)
      else done()
    },
  }), { fd, isTTY: true, columns: 80, rows: 24 }) as unknown as NodeJS.WriteStream
  let exit: (error?: Error) => void
  function Probe({ label }: { label: string }) {
    exit = useApp().exit
    React.useLayoutEffect(() => { events.push(label) }, [label])
    React.useLayoutEffect(() => () => { events.push('unmount') }, [])
    return React.createElement(Text, null, label)
  }
  const screen = createTuiScreen({
    fullscreen, terminalImages: false, debug: () => {}, onUserExit: error => { exits.push(error) },
  })
  let label = 'mounted'
  const mounted = await screen.mount({
    buildContent: () => React.createElement(Probe, { label }),
    waitForFirstFrame: true,
    io: { stdout, stdin: new Input() as unknown as NodeJS.ReadStream, patchConsole: false },
  })
  let flushed = false
  const ready = mounted.firstFrameFlushed().then(() => { flushed = true })
  const release = await drain.promise
  check(`${mode}: frame written before drain; composition is still waiting`, !flushed && output.includes('mounted'))
  release()
  await ready
  label = 'refreshed'
  mounted.refresh()
  await nextTurn()
  check(`${mode}: refresh keeps the same tree and screen mode`, events.join() === 'mounted,refreshed'
    && output.split(ENTER_ALT_SCREEN).length === (fullscreen ? 2 : 1))
  if (mode === 'teardown') {
    mounted.teardown(() => {
      events.push('release')
      check('teardown closes the exit funnel before releasing services', !screen.handleExit())
    })
    await nextTurn()
    check('recompose unmounts after release without a user exit', events.join() === 'mounted,refreshed,release,unmount'
      && exits.length === 0 && output.includes(EXIT_ALT_SCREEN))
  } else if (mode === 'handoff') {
    check('handoff: command takes the exit once', screen.handleExit() && !screen.handleExit())
    await screen.finishExit('switching kernels', undefined, () => { events.push('done') }, { keepAltScreen: true })
    check('handoff: React cleanup precedes continuation and the replacement keeps the screen',
      events.join() === 'mounted,refreshed,unmount,done' && exits.length === 1
      && output.includes('switching kernels') && !output.includes(EXIT_ALT_SCREEN))
  } else {
    const error = mode === 'error' ? new Error('render failed') : undefined
    exit!(error)
    await nextTurn()
    check(`${mode}: Ink settles the user exit once`, exits.length === 1 && exits[0] === error && !screen.handleExit())
  }
  closeSync(fd)
}

process.exit(failed)
