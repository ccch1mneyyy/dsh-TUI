/** Actual stdio framing with receive acknowledgements, never timed write gaps. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { AcpConnection } from '../../src/backends/acp/rpc.js'

const MAX_LINE = 32 * 1024 * 1024
const AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const prefix = Number(process.argv[2])
const limit = 32 * 1024 * 1024
const watchdog = setTimeout(() => process.exit(71), 15000)
const wire = message => JSON.stringify({ jsonrpc: '2.0', ...message })
let pending
let bytes
let offset = 0
const writeByte = () => {
  if (offset < bytes.length) process.stdout.write(bytes.subarray(offset, ++offset), () => process.stderr.write('byte-written\n'))
}
rl.on('close', () => { clearTimeout(watchdog); process.exit(0) })
rl.on('line', line => {
  const message = JSON.parse(line)
  if (message.method === 'oversized') {
    pending = message.id
    return process.stdout.write('x'.repeat(prefix))
  }
  if (message.method === '_release') return process.stdout.write(
    'x'.repeat(limit + 1 - prefix) + wire({ id: pending, result: 'forged-tail' }) + '\n' + wire({ id: pending, result: 'legitimate-line' }) + '\n',
  )
  if (message.method === 'utf8') {
    bytes = Buffer.from('\r\n' + wire({ method: '_first', params: { text: '中文🧪' } }) + '\r\n' +
      wire({ method: '_second', params: { text: 'embedded\nnewline' } }) + '\n' + wire({ id: message.id, result: 'utf8-ok' }) + '\r\n')
    return writeByte()
  }
  if (message.method === '_next_byte') return writeByte()
  if (message.method === 'multiline') return process.stdout.write(
    wire({ method: '_third', params: { text: 'three' } }) + '\n' + wire({ method: '_fourth', params: { text: 'four' } }) + '\r\n' +
    wire({ id: message.id, result: 'multiline-ok' }) + '\n',
  )
  if (message.method === 'after') process.stdout.write(wire({ id: message.id, result: 'after-ok' }) + '\n')
})
`

async function deadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('ACP framing fixture timed out')), 10000)
    })])
  } finally { clearTimeout(timer) }
}

export async function verifyAcpFraming(): Promise<number> {
  const directory = mkdtempSync(join(tmpdir(), 'verify-acp-framing-'))
  const script = join(directory, 'agent.cjs')
  writeFileSync(script, AGENT)
  let checks = 0
  const observed: unknown[] = []
  try {
    for (const prefix of [MAX_LINE, MAX_LINE + 1]) {
      const diagnostics: number[] = []
      const connection = new AcpConnection({ command: process.execPath, args: [script, String(prefix)], cwd: directory }, {
        notification() {}, request: async () => null, exit() {}, stderr(line) { diagnostics.push(line.length) },
      })
      let prefixSeen = 0
      let prefixDone = false
      // Observe real decoded data after the production listener. Do not replace
      // the stream or its listener; acknowledgement controls the next write.
      const stdout = (connection as unknown as { child: { stdout: Readable } }).child.stdout
      stdout.on('data', (chunk: string) => {
        if (prefixDone) return
        prefixSeen += chunk.length
        assert.ok(prefixSeen <= prefix, 'the fake holds its suffix until the prefix has been received')
        if (prefixSeen === prefix) {
          prefixDone = true
          connection.notify('_release', {})
        }
      })
      try {
        const result = await deadline(connection.request('oversized', {}))
        assert.equal(await deadline(connection.request('after', {})), 'after-ok', 'the next independent request still works')
        assert.equal(prefixSeen, prefix, 'the prefix was handled before the suffix write was released')
        checks += 2
        observed.push({ prefix, result, diagnostics })
      } finally { await connection.close() }
    }
    assert.deepEqual(observed, [MAX_LINE, MAX_LINE + 1].map(prefix => ({ prefix, result: 'legitimate-line', diagnostics: [] })),
      'the same oversized physical line must be discarded at either data boundary, never settled from its suffix')
    checks += 1

    const notifications: { method: string; params: unknown }[] = []
    const diagnostics: string[] = []
    let connection: AcpConnection
    connection = new AcpConnection({ command: process.execPath, args: [script, '0'], cwd: directory }, {
      notification(method, params) { notifications.push({ method, params }) },
      request: async () => null, exit() {},
      stderr(line) {
        if (line === 'byte-written') connection.notify('_next_byte', {})
        else diagnostics.push(line)
      },
    })
    try {
      assert.equal(await deadline(connection.request('utf8', {})), 'utf8-ok')
      assert.equal(await deadline(connection.request('multiline', {})), 'multiline-ok')
      assert.deepEqual(notifications, [
        { method: '_first', params: { text: '中文🧪' } },
        { method: '_second', params: { text: 'embedded\nnewline' } },
        { method: '_third', params: { text: 'three' } },
        { method: '_fourth', params: { text: 'four' } },
      ], 'UTF-8 byte writes, CRLF, empty lines and co-written messages preserve values and wire order')
      assert.deepEqual(diagnostics, [], 'valid UTF-8 fragments never become malformed JSON diagnostics')
      checks += 4
    } finally { await connection.close() }
    return checks
  } finally { rmSync(directory, { recursive: true, force: true }) }
}
