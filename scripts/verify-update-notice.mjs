/** Run after compile: node scripts/verify-update-notice.mjs
 * Exercise the real exit notices, held-input files and signal ownership in a
 * child that exits immediately. No installer or replacement is launched.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mode = process.argv[2]
if (mode) {
  const { runProcessHandoff } = await import('../lib/types/runtime/processHandoff.js')
  const { superviseReplacement } = await import('../lib/types/dsh-adapter/process-exit.js')
  const { HELD_INPUTS_ENV } = await import('../lib/types/heldInputs.js')
  const { t } = await import('../lib/types/i18n.js')
  const seam = {}
  const plan = {
    tui: { kind: 'update', current: '0.0.0', latest: '0.0.1' },
    host: { kind: 'none', reason: 'newest' },
    launcher: { kind: 'none', reason: 'absent' },
  }
  const fullscreen = mode !== 'switch-inline'
  const request = mode.startsWith('switch') ? { kind: 'switch', backend: 'claude', name: 'Claude' }
    : mode.startsWith('restart') ? { kind: 'restart' }
    : { kind: 'update', plan, profile: mode === 'no-profile' ? undefined : 'dsh-tui' }
  const step = name => writeSync(1, name + ' ')
  function follow(options) {
    const signals = []
    options.onSpawn({ kill(signal) { signals.push(signal); return true } })
    for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM']) {
      assert.equal(seam.request({ kind: 'signal', signal }), 'supervising')
    }
    assert.deepEqual(signals, ['SIGTERM'])
  }
  const image = Buffer.from('89504e470d0a1a0a01', 'hex')
  let read = false
  const channel = {
    agentId: 'saved-session', working: true,
    pending: [{ text: 'held text', images: [{ token: '[Image #1]', stageId: 'staged' }] }],
    stagedImage(id) {
      assert.equal(id, 'staged')
      assert.equal(channel.agentId, 'saved-session')
      return { read: () => new Promise(resolve => setImmediate(() => { read = true; resolve(image) })) }
    },
  }
  runProcessHandoff(request, {
    channel, kernel: 'codex', fullscreen,
    persist(reason) {
      assert.equal(reason, request.kind)
      step('persist')
      return reason === 'switch' || mode === 'restart-empty' ? '' : channel.agentId
    },
    hint: id => `dsh-tui --resume ${id}`,
    async finishExit(notice, _error, done, flags) {
      if (request.kind === 'switch') {
        assert.equal(flags.keepAltScreen, fullscreen)
        assert.match(notice, /Claude/)
      } else if (request.kind === 'restart') assert.equal(notice, t('restart-during-turn'))
      // The live UI cannot be used once terminal cleanup has completed.
      channel.agentId = 'stale'
      channel.pending = []
      await Promise.resolve()
      step('terminal')
      done()
    },
    dispose(done, stalled) {
      assert.equal(read, request.kind === 'restart', 'only restart waits for staged images before disposal')
      step('dispose')
      if (mode === 'restart-stall' || mode === 'restart-empty') stalled()
      else setImmediate(done)
    },
    supervise: cancel => superviseReplacement(seam, () => {}, cancel),
    async restartTui(id, options) {
      step('spawn')
      if (request.kind === 'switch') {
        assert.equal(id, '')
        assert.equal(options.backend, 'claude')
        assert.equal(options.backendName, 'Claude')
        assert.equal(options.handoffScreen, fullscreen ? 'alt' : undefined)
        assert.equal(options.env, undefined)
      } else {
        assert.equal(id, 'saved-session')
        assert.equal(options.kernel, 'codex')
        assert.equal(options.handoffScreen, undefined)
        const held = JSON.parse(readFileSync(options.env[HELD_INPUTS_ENV], 'utf8'))
        assert.deepEqual(held.texts, ['held text'])
        assert.equal(held.inputs[0].images[0].data, image.toString('base64'))
      }
      follow(options)
      return mode.endsWith('-failed') ? 7 : 0
    },
    async updateTuiAndRestart(id, profile, received, kernel, options, signal) {
      step('install')
      assert.equal(id, 'saved-session')
      assert.equal(profile, 'dsh-tui')
      assert.equal(received, plan)
      assert.equal(kernel, 'codex')
      if (mode === 'reject') throw new Error('fixture rejected')
      if (mode === 'cancel') {
        assert.equal(seam.request({ kind: 'signal', signal: 'SIGINT' }), 'supervising')
        assert.equal(signal.aborted, true)
        return { updateCode: 130, restartCode: 130 }
      }
      if (mode === 'success') {
        follow(options)
        assert.equal(signal.aborted, false)
        return { updateCode: 0, restartCode: 0 }
      }
      return { updateCode: 124, restartCode: 124 }
    },
  })
} else {
  const root = mkdtempSync(join(tmpdir(), 'handoff-notice-'))
  try {
    for (const [scenario, expected] of Object.entries({
      timeout: 124, reject: 1, cancel: 130, 'no-profile': 1, success: 0,
      restart: 0, 'restart-stall': 1, 'restart-empty': 1, 'restart-failed': 7,
      'switch-inline': 0, 'switch-fullscreen': 0, 'switch-failed': 7,
    })) {
      const home = join(root, scenario)
      const result = spawnSync(process.execPath, [import.meta.filename, scenario], {
        env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf8', timeout: 10000,
      })
      assert.equal(result.error, undefined)
      assert.equal(result.status, expected, result.stderr)
      const stalled = scenario === 'restart-stall' || scenario === 'restart-empty'
      const update = !scenario.startsWith('restart') && !scenario.startsWith('switch')
      const operation = stalled || scenario === 'no-profile' ? '' : update ? 'install ' : 'spawn '
      assert.equal(result.stdout, `persist terminal dispose ${operation}`, scenario)
      const hints = result.stderr.match(/dsh-tui --resume saved-session/g) ?? []
      if (update) {
        assert.match(result.stderr, /installation starts/)
        assert.match(result.stderr, /Check\/repair/)
        assert.equal(hints.length, expected === 0 ? 1 : 2, scenario)
        if (scenario === 'reject') assert.match(result.stderr, /fixture rejected/)
      } else {
        if (stalled) assert.match(result.stderr, /restart timed out/)
        if (scenario === 'switch-failed') assert.doesNotMatch(result.stderr, /restart failed to spawn/)
        const keep = scenario === 'restart-stall' || scenario === 'restart-failed'
        const files = readdirSync(join(home, '.dsh-tui')).filter(f => f.startsWith('held-inputs-'))
        assert.equal(files.length, keep ? 1 : 0, scenario)
        if (keep) {
          assert.ok(result.stderr.includes(files[0]))
          assert.ok(hints.length > 0)
        } else assert.doesNotMatch(result.stderr, /resume with/)
      }
      console.log(`PASS: ${scenario} — ${result.stdout.trim()}; exit ${expected}`)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
}
