/** Isolate malformed agent frames so a transport crash cannot kill the runner. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const FAKE_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const wire = value => JSON.stringify(value) + '\n'
const send = values => process.stdout.write(values.map(wire).join(''))
const response = (id, result) => ({ jsonrpc: '2.0', id, result })
let bad
let roundtrip
rl.on('close', () => process.exit(0))
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === undefined) {
    if (roundtrip === undefined) return
    const id = roundtrip
    roundtrip = undefined
    return send([response(id, m)])
  }
  if (m.method === 'frames') return send([null, [], [response(m.id, 'batch')], true, 42, 'log', response(m.id, 'ok')])
  if (m.method === 'bad') { bad = m; return }
  if (m.method === 'good') {
    const base = { jsonrpc: '2.0', id: bad.id }
    const shapes = {
      'error-null': { ...base, error: null },
      'error-array': { ...base, error: [] },
      'error-string': { ...base, error: 'bad' },
      'error-code': { ...base, error: { code: 'bad', message: 'bad' } },
      'error-fraction': { ...base, error: { code: 1.5, message: 'bad' } },
      'error-message': { ...base, error: { code: -32000, message: null } },
      'error-missing': { ...base, error: {} },
      'both': { ...base, result: true, error: { code: -32000, message: 'bad' } },
      'neither': base,
      'version': { ...base, jsonrpc: '1.0', result: true },
      'no-version': { id: bad.id, result: true },
      'mixed': { ...base, method: '_mixed', result: true },
    }
    return send([
      { jsonrpc: '2.0', id: 999999, error: null },
      { jsonrpc: '2.0', id: String(bad.id), error: null },
      shapes[bad.params.shape],
      response(bad.id, 'late duplicate'),
      response(m.id, 'unrelated'),
    ])
  }
  if (m.method === 'value') return send([response(m.id, m.params.value)])
  if (m.method === 'error') return send([{ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'auth required', data: { method: 'login' } } }])
  if (m.method === 'server') {
    roundtrip = m.id
    const request = { jsonrpc: '2.0', id: m.params.id === 'same-as-client' ? m.id : m.params.id, method: '_handler', params: { kind: m.params.kind } }
    return send([request, { jsonrpc: '2.0', method: '_after_handler', params: {} }])
  }
  if (m.method === 'invalid-server') {
    roundtrip = m.id
    return send([m.params.envelope])
  }
  if (m.method === 'notifications') return send([
    { jsonrpc: '1.0', method: '_ignored' },
    { jsonrpc: '2.0', method: false },
    { jsonrpc: '2.0', method: '_ignored', params: false },
    { jsonrpc: '2.0', method: '_no_params' },
    { jsonrpc: '2.0', method: '_null_params', params: null },
    response(m.id, 'ok'),
  ])
  if (m.method === 'listener') return send([{ jsonrpc: '2.0', method: '_explode', params: {} }])
})
`

const DRIVER = String.raw`
import assert from 'node:assert/strict'
const { AcpConnection, AcpRpcError } = await import(process.argv[2])
const mode = process.argv[4]
let checks = 0
const ok = (condition, message) => { assert.ok(condition, message); checks += 1 }
const seen = []
const diagnostic = []
const connection = new AcpConnection({ command: process.execPath, args: [process.argv[3]], cwd: process.argv[5] }, {
  notification(method) {
    if (mode === 'listener-throw') throw new Error('intentional-ui-listener-failure')
    seen.push(method)
  },
  request(method, params) {
    seen.push(method)
    if (params?.kind === 'sync-rpc') throw new AcpRpcError(-32602, 'handler rejected', { marker: true })
    if (params?.kind === 'sync-error') throw new Error('handler failed')
    if (params?.kind === 'sync-value') throw 'handler value'
    if (params?.kind === 'async-rpc') return Promise.reject(new AcpRpcError(-32602, 'async rejected'))
    return Promise.resolve({ handled: true })
  },
  stderr(line) { diagnostic.push(line) },
  exit() {},
})
let timer
const work = async () => {
  if (mode === 'frames') {
    ok(await connection.request('frames', {}) === 'ok', 'non-object and batch frames cannot settle or crash the request')
    ok(diagnostic.length === 6, 'invalid individual frames have bounded diagnostics')
  } else if (mode.startsWith('shape:')) {
    const bad = connection.request('bad', { shape: mode.slice(6) })
    const good = connection.request('good', {})
    const [failed, passed] = await Promise.allSettled([bad, good])
    ok(failed.status === 'rejected', 'matched malformed response rejects rather than succeeds or hangs')
    ok(failed.reason instanceof Error && !(failed.reason instanceof AcpRpcError), 'invalid envelopes are local protocol failures, not peer RPC errors')
    ok(/invalid.*response/iu.test(failed.reason.message), 'protocol failure is explicit')
    ok(passed.status === 'fulfilled' && passed.value === 'unrelated', 'unknown ids and invalid responses do not reject another pending request')
    ok(await connection.request('value', { value: 0 }) === 0, 'transport remains usable after a rejected envelope and late duplicate')
  } else if (mode === 'values') {
    for (const value of [null, false, 0, '', [], {}]) {
      assert.deepEqual(await connection.request('value', { value }), value)
      checks += 1
    }
    const failure = await connection.request('error', {}).then(() => undefined, error => error)
    ok(failure instanceof AcpRpcError && failure.code === -32000 && failure.message === 'auth required' && failure.data.method === 'login', 'valid peer errors preserve code, message and data')
  } else if (mode.startsWith('handler:')) {
    const kind = mode.slice(8)
    const answer = await connection.request('server', { id: 'server-id', kind })
    const expected = kind.endsWith('rpc') ? -32602 : -32603
    ok(answer.jsonrpc === '2.0' && answer.id === 'server-id' && answer.error.code === expected, 'handler failures become a correlated RPC error reply')
    if (kind === 'sync-rpc') ok(answer.error.data?.marker === true, 'a synchronous AcpRpcError retains its data')
    ok(seen.join() === '_handler,_after_handler', 'request handler runs synchronously before the next wire notification')
    ok(await connection.request('value', { value: true }) === true, 'a handler failure leaves the connection usable')
  } else if (mode === 'ids') {
    for (const id of [0, 'server-id', null, 'same-as-client']) {
      const answer = await connection.request('server', { id, kind: 'success' })
      ok(answer.result?.handled === true, 'valid inbound request reaches its handler')
      ok(id === 'same-as-client' ? typeof answer.id === 'number' : answer.id === id, 'request ids including null are echoed without coercion')
    }
  } else if (mode === 'invalid-requests') {
    for (const envelope of [
      { jsonrpc: '2.0', id: 'bad-method', method: 12 },
      { jsonrpc: '1.0', id: 'bad-version', method: '_handler' },
      { jsonrpc: '2.0', id: [], method: '_handler' },
      { jsonrpc: '2.0', id: 'bad-params', method: '_handler', params: false },
    ]) {
      const answer = await connection.request('invalid-server', { envelope })
      ok(answer.error?.code === -32600, 'invalid request envelopes receive Invalid Request')
      ok(answer.id === (Array.isArray(envelope.id) ? null : envelope.id), 'only valid ids are echoed in invalid-request errors')
    }
    ok(seen.length === 0, 'invalid requests never reach the application handler')
  } else if (mode === 'notifications') {
    ok(await connection.request('notifications', {}) === 'ok', 'invalid notifications do not prevent the next response')
    ok(seen.join() === '_no_params,_null_params', 'invalid notifications are dropped while ACP optional/null params remain accepted')
  } else if (mode === 'listener-throw') {
    await connection.request('listener', {})
  } else throw new Error('unknown driver mode')
}
try {
  await Promise.race([work(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('driver timed out')), 3000) })])
  console.log(JSON.stringify({ checks }))
} finally {
  clearTimeout(timer)
  await connection.close()
}
`

export function verifyAcpRpcEnvelopes(): number {
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-rpc-'))
  const agent = join(dir, 'agent.cjs')
  const driver = join(dir, 'driver.mjs')
  const source = new URL('../../src/backends/acp/rpc.ts', import.meta.url).href
  writeFileSync(agent, FAKE_AGENT)
  writeFileSync(driver, DRIVER)
  let checks = 0
  const failures: string[] = []
  try {
    const modes = [
      'frames', 'values', 'ids', 'invalid-requests', 'notifications',
      ...['error-null', 'error-array', 'error-string', 'error-code', 'error-fraction', 'error-message', 'error-missing', 'both', 'neither', 'version', 'no-version', 'mixed'].map(shape => `shape:${shape}`),
      ...['sync-rpc', 'sync-error', 'sync-value', 'async-rpc'].map(kind => `handler:${kind}`),
      'listener-throw',
    ]
    for (const mode of modes) {
      const result = spawnSync(process.execPath, [...process.execArgv, driver, source, agent, mode, tmpdir()], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 })
      if (mode === 'listener-throw') {
        if (result.status === 0 || !result.stderr.includes('intentional-ui-listener-failure')) failures.push('notification listener exceptions were swallowed')
        else checks += 1
      } else if (result.status !== 0) {
        failures.push(`${mode}: exit=${result.status}, signal=${result.signal}, ${result.error?.message ?? result.stderr.slice(0, 900)}`)
      } else checks += (JSON.parse(result.stdout.trim()) as { checks: number }).checks
    }
    assert.deepEqual(failures, [], 'ACP RPC envelope failures in isolated drivers')
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
