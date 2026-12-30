/**
 * The standalone entry's signal/process ownership (src/dsh-adapter/process-exit.ts),
 * each case in a child process that receives a real signal; the root dispose
 * during profile composition (src/dsh-adapter/root-dispose.ts) on a Cordis
 * root whose plugin is still applying; and the `dsh --profile` delegation's
 * signal mirroring.
 *
 * Run: node --import tsx/esm scripts/verify-entry-process-exit.ts
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rootContext } from '../src/dsh-adapter/cordis-root.js'

const here = dirname(fileURLToPath(import.meta.url))
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

if (process.argv[2] !== '--child') {
  // Only a dynamic profile pin may bypass the normal kernel route. Check this
  // on both platforms, independently of the signal delivery mechanism.
  const entry = readFileSync(join(here, '../src/dsh-adapter/host-entry.ts'), 'utf8')
  const resolved = 'entryKernel(process.env, { configured })'
  const routesKernel = (source: string): boolean =>
    source.includes('if (dynamic && !canRecover) await delegateLaunch()')
    && source.includes(`else await runInEntry(dynamic ? DSH_BACKEND_ID : ${resolved})`)
  check('the entry preserves the resolved kernel except for dynamic pins', routesKernel(entry))
  check('the wiring check rejects a forced DSH backend',
    !routesKernel(entry.replace(resolved, 'DSH_BACKEND_ID')))
  check('the wiring check rejects guessing a dynamic pin from the environment',
    !routesKernel(entry.replace('dynamic ? DSH_BACKEND_ID : ', '')))
  check('the entry\'s own dispose closes the backend resources the funnel also closes', /await unloadBackends\(\)/u.test(entry))
}

if (process.argv[2] === '--child') {
  const { installEntrySignals, dieBySignal } = await import('../src/dsh-adapter/process-exit.js')
  const mode = process.argv[3]
  const say = (line: string): void => { process.stdout.write(`${line}\n`) }
  const seam: import('../src/dsh-adapter/process-exit.js').ProcessExitSeam = {}
  if (mode === 'exiting') {
    seam.request = request => {
      say(`request ${request.kind === 'signal' ? request.signal : request.code}`)
      // The funnel's tail: restore, dispose, then die by the signal.
      setTimeout(() => { say('funnel done'); if (request.kind === 'signal') dieBySignal(request.signal) }, 100)
      return 'exiting'
    }
  } else if (mode === 'busy' || mode === 'stalled') {
    seam.request = () => { say('request'); return 'exiting' }
  } else if (mode === 'supervising') {
    seam.request = () => { say('request'); return 'supervising' }
  } else if (mode === 'refused') {
    seam.request = () => 'refused'
  }
  if (mode === 'foreign') process.on('SIGTERM', () => { say('foreign listener') })
  installEntrySignals({
    seam,
    disposeRoot: async () => { say('dispose'); await new Promise(resolve => setTimeout(resolve, 50)) },
    log: event => { say(`log ${event}`) },
  })
  say('ready')
  // Kept alive by a timer, as the real process is by its screen.
  setInterval(() => undefined, 1000)
  if (process.platform === 'win32' && process.argv[4] !== undefined) {
    // Windows cannot send SIGHUP with kill(). Emit the Node event to exercise
    // the actual entry listener and its real self-signal/exit implementation.
    const signal = process.argv[4] as import('../src/dsh-adapter/process-exit.js').TerminationSignal
    process.on('uncaughtException', error => { throw error })
    process.on('exit', code => { say(`exit-hook ${code}`) })
    queueMicrotask(() => {
      process.emit(signal)
      if (mode === 'busy' || mode === 'supervising') {
        setTimeout(() => { process.emit(signal) }, 20) // 固定窗:pacing exercise the second-signal path after the first request
      }
    })
  }
} else if (process.platform === 'win32') {
  // POSIX below verifies actual OS signal delivery. These Windows children
  // exercise Node signal events, real entry disposal and the numeric exit;
  // they do not simulate closing a physical console window.
  const run = (mode: string, signal: string) => new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--child', mode, signal], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${mode}/${signal}: child did not exit`)) }, 15000)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk })
    child.on('error', error => { clearTimeout(killer); reject(error) })
    child.on('close', (code, endedBy) => { clearTimeout(killer); resolve({ code, signal: endedBy, out, err }) })
  })
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) {
    for (const mode of ['none', 'refused', 'exiting']) {
      const result = await run(mode, signal)
      check(`Windows ${mode}/${signal}: exit 1 without a self-signal exception`, result.code === 1 && result.signal === null && result.err === '' && result.out.includes('exit-hook 1'), result)
      check(`Windows ${mode}/${signal}: cleanup precedes exit`, mode === 'exiting'
        ? result.out.includes('funnel done') && !result.out.includes('\ndispose\n')
        : result.out.includes('\ndispose\n'), result)
    }
  }
  for (const mode of ['busy', 'supervising']) {
    const result = await run(mode, 'SIGHUP')
    check(`Windows ${mode}: a second signal forces clean nonzero exit`, result.code === 1 && result.err === '' && result.out.includes('second signal') && result.out.includes('exit-hook 1'), result)
  }
  const stalled = await run('stalled', 'SIGHUP')
  check('Windows: the unchanged backstop exits without ENOSYS', stalled.code === 1 && stalled.err === '' && stalled.out.includes('backstop') && stalled.out.includes('exit-hook 1'), stalled)
  console.log(`\nverify-entry-process-exit: ${passed} Windows checks passed`)
} else {
  type Outcome = { code: number | null; signal: NodeJS.Signals | null; out: string; err?: string; ms: number }
  const runChild = (mode: string, send: (child: ReturnType<typeof spawn>) => void, timeoutMs = 15000): Promise<Outcome> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--child', mode], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    let sentAt = 0
    const killer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${mode}: child did not end; output:\n${out}`)) }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const ready = !out.includes('ready') && (out + chunk).includes('ready')
      out += chunk
      if (ready) { sentAt = Date.now(); send(child) }
    })
    child.on('exit', (code, signal) => { clearTimeout(killer); resolve({ code, signal, out, ms: Date.now() - sentAt }) })
  })

  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT'] as const) {
    const unowned = await runChild('none', child => { child.kill(signal) })
    check(`no owner, ${signal}: the root is disposed, then the process ends by ${signal}`,
      unowned.signal === signal && unowned.code === null && unowned.out.includes('dispose'), unowned)
  }
  const refused = await runChild('refused', child => { child.kill('SIGTERM') })
  check('a refusing owner (tree torn down): the entry disposes the root itself and ends by the signal',
    refused.signal === 'SIGTERM' && refused.out.includes('dispose'), refused)

  const owned = await runChild('exiting', child => { child.kill('SIGINT') })
  check('the funnel takes SIGINT: no fallback dispose, the process ends by SIGINT after the funnel',
    owned.signal === 'SIGINT' && owned.out.includes('request SIGINT') && owned.out.includes('funnel done') && !owned.out.includes('dispose'), owned)

  const second = await runChild('busy', child => { child.kill('SIGTERM'); setTimeout(() => { child.kill('SIGTERM') }, 200) })
  check('a second signal forces the exit at once while the owner is still busy',
    second.signal === 'SIGTERM' && second.out.includes('second signal') && second.ms < 2000, second)

  const stalled = await runChild('stalled', child => { child.kill('SIGHUP') })
  check('an owner that never ends the process: the backstop ends it by the signal (after the dispose bound)',
    stalled.signal === 'SIGHUP' && stalled.out.includes('backstop') && stalled.ms >= 5000, stalled)

  const supervising = await new Promise<{ alive: boolean; out: string }>(resolve => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', fileURLToPath(import.meta.url), '--child', 'supervising'], { stdio: ['ignore', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const ready = !out.includes('ready') && (out + chunk).includes('ready')
      out += chunk
      if (ready) child.kill('SIGTERM')
    })
    setTimeout(() => {
      const alive = child.exitCode === null && child.signalCode === null
      child.kill('SIGTERM') // the second signal ends it
      child.on('exit', () => { resolve({ alive, out }) })
      if (!alive) resolve({ alive, out })
    }, 7500)
  })
  check('a supervising owner arms no backstop (the replacement decides; a second signal still ends it)', supervising.alive && supervising.out.includes('request'), supervising)

  const foreign = await runChild('foreign', child => { child.kill('SIGTERM') })
  check('a foreign SIGTERM listener cannot keep the process alive', foreign.signal === 'SIGTERM' && foreign.out.includes('foreign listener'), foreign)

  // ── a root dispose while the profile composes ─────────────────────────
  // The dispose waits for the tracked composition (a plugin still applying)
  // to settle, then runs; a failed or finished composition no longer holds it.
  {
    const { Context } = await import('@deepseek-ai/cordis')
    const { disposeRootSettled, trackComposition } = await import('../src/dsh-adapter/root-dispose.js')
    const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))
    const ctx = new Context()
    const log: string[] = []
    let open!: () => void
    const gate = new Promise<void>(resolve => { open = resolve })
    const applying = ctx.plugin({
      name: 'slow-composition',
      apply: async (context: import('@deepseek-ai/cordis').Context) => {
        context.effect(() => () => { log.push('plugin disposed') })
        await gate
        log.push('applied')
      },
    } as never)
    const composition = trackComposition(ctx, () => applying)
    const disposed = disposeRootSettled(ctx, () => { log.push('dispose'); return rootContext(ctx).fiber.dispose() })
    await tick()
    check('a dispose waits while the composition applies, and marks it disposing',
      log.length === 0 && composition.disposing, log)
    open()
    await disposed
    check('the dispose runs once the composition settled, and tears the plugin down',
      log.join(',') === 'applied,dispose,plugin disposed', log)
    composition.done()

    const failing = new Context()
    trackComposition(failing, () => Promise.reject(new Error('activation failed')))
    let ran = false
    await disposeRootSettled(failing, async () => { ran = true })
    check('a failed composition does not block the dispose', ran)

    const settledRoot = new Context()
    const stale = trackComposition(settledRoot, () => new Promise(() => undefined))
    const current = trackComposition(settledRoot, () => new Promise(() => undefined))
    stale.done()
    let waited = true
    void disposeRootSettled(settledRoot, async () => { waited = false })
    check('a superseded tracker\'s done() leaves the current one in force', waited && current.disposing)
    current.done()
    let immediate = false
    void disposeRootSettled(settledRoot, async () => { immediate = true })
    check('after done() (or untracked) the dispose runs at once', immediate)
  }

  // ── delegateToDsh (DSH without the in-entry path) ─────────────────────
  // The entry mirrors a fake `dsh`'s exit (by the signal when dsh died by one)
  // and forwards a SIGTERM sent to it alone.
  const sandbox = mkdtempSync(join(tmpdir(), 'verify-entry-delegate-'))
  const bin = join(sandbox, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'dsh'), `#!/bin/sh
case "$FAKE_DSH" in
  sig*) kill -"\${FAKE_DSH#sig}" $$ ; sleep 5 ;;
  wait) trap 'echo dsh-got-term; exit 0' TERM; echo dsh-ready; i=0; while [ "$i" -lt 300 ]; do sleep 0.1; i=$((i + 1)); done; exit 124 ;;
esac
`)
  chmodSync(join(bin, 'dsh'), 0o755)
  // POSIX-only fixture: own the entry AND its fake dsh in one new process
  // group. The original 20s deadline stays; the fake's finite loop is only a
  // last backstop if this test process itself crashes before its finally.
  const runDelegate = async (fake: string, send?: (child: ReturnType<typeof spawn>) => void, timeoutAfterReadyMs?: number): Promise<Outcome> => {
    const child = spawn(process.execPath, ['--import', 'tsx/esm', join(here, '../src/dsh-adapter/host-entry.ts')], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: join(here, '..'),
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: sandbox,
        DSH_HOME: join(sandbox, '.dsh'),
        DSH_TUI_BACKEND: 'dsh',
        FAKE_DSH: fake,
      },
    })
    let out = ''
    let err = ''
    const startedAt = Date.now()
    let readyKiller: ReturnType<typeof setTimeout> | undefined
    let fail!: (error: Error) => void
    const deadline = new Promise<never>((_, reject) => { fail = reject })
    const expire = (): void => { fail(new Error(`delegate ${fake}: did not end; output:\n${out}\nstderr:\n${err}`)) }
    const killer = setTimeout(expire, 20000)
    // `close`, unlike `exit`, waits for both owned output pipes: a surviving
    // fake dsh must not let this promise report successful cleanup early.
    const closed = new Promise<Outcome>(resolve => {
      child.once('close', (code, signal) => { resolve({ code, signal, out, err, ms: Date.now() - startedAt }) })
    })
    child.once('error', fail)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { err += chunk })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      const ready = !out.includes('dsh-ready') && (out + chunk).includes('dsh-ready')
      out += chunk
      if (ready) {
        // Only the new negative case shortens its deadline AFTER the real
        // grandchild is ready; normal cases keep their existing budget.
        if (timeoutAfterReadyMs !== undefined) readyKiller = setTimeout(expire, timeoutAfterReadyMs)
        try { send?.(child) } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
      }
    })
    try {
      return await Promise.race([closed, deadline])
    } finally {
      clearTimeout(killer)
      clearTimeout(readyKiller)
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL') } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
        }
      }
      await closed
    }
  }
  try {
    let timeoutReadyAt = 0
    await assert.rejects(runDelegate('wait', () => { timeoutReadyAt = Date.now() }, 100), /delegate wait: did not end/u)
    check('delegate: timeout closes the ready grandchild output pipes before rejecting',
      timeoutReadyAt > 0 && Date.now() - timeoutReadyAt < 2000)
    let failedReadyAt = 0
    await assert.rejects(runDelegate('wait', () => { failedReadyAt = Date.now(); throw new Error('injected delegate assertion') }), /injected delegate assertion/u)
    check('delegate: a failing ready callback also cleans the owned process group and pipes',
      failedReadyAt > 0 && Date.now() - failedReadyAt < 2000)
    for (const signal of ['INT', 'TERM', 'HUP'] as const) {
      const outcome = await runDelegate(`sig${signal}`)
      check(`delegate: dsh dies by SIG${signal}, the entry dies by it too (not 0)`, outcome.signal === `SIG${signal}` && outcome.code === null, outcome)
    }
    const forwarded = await runDelegate('wait', child => { child.kill('SIGTERM') })
    check('delegate: SIGTERM to the entry alone reaches dsh, whose exit the entry mirrors', forwarded.out.includes('dsh-got-term') && forwarded.code === 0, forwarded)

    // #1831: Linux names a process after its thread group leader, which Node
    // leaves as "MainThread" — the entry renames it and keeps argv, because the
    // process is recognised by cmdline (verify-installed-startup asserts it still
    // names host-entry.js). The exact read catches a newline inside comm, which
    // `ps` would render as "dsh-tui?".
    if (process.platform === 'linux') {
      // 只读 /proc 是产品允许的部署（写失败静默保留原名，见 src/utils/processName.ts）：
      // 先用入口同样的写探测一次，不能写时显式 SKIP，而不是把契约允许的回退判失败。
      let canRename = true
      try {
        writeFileSync('/proc/self/comm', 'dsh-tui')
      } catch {
        canRename = false
      }
      if (canRename) {
        const named: { comm?: string; cmdline?: string } = {}
        const renamed = await runDelegate('wait', child => {
          if (child.pid !== undefined) {
            named.comm = readFileSync(`/proc/${child.pid}/comm`, 'utf8')
            named.cmdline = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8')
          }
          child.kill('SIGTERM')
        })
        check('delegate: the entry shows up as dsh-tui, with argv still naming the entry', renamed.code === 0 && named.comm === 'dsh-tui\n' && named.cmdline?.includes('host-entry.ts') === true, named)
      } else {
        console.log('SKIP delegate: /proc/self/comm is not writable here (read-only /proc)')
      }
    }

  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }

  console.log(`\nverify-entry-process-exit: ${passed} checks passed`)
}
