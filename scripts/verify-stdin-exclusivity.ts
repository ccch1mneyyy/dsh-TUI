/**
 * verify-stdin-exclusivity — while the TUI owns stdin, a second stdio app in
 * the same DSH profile (dsh-acp-app's Readable.toWeb(process.stdin)) must not
 * be able to steal `data` and pause the shared stream.
 *
 * Usage: node --import tsx/esm scripts/verify-stdin-exclusivity.ts
 */
import { PassThrough } from 'node:stream'
import { Readable } from 'node:stream'

import {
  guardStdinDataListeners,
  removeStdinDataListeners,
} from '../src/ink/stdin-exclusivity.js'

let failures = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failures++
}

// A readable listener is the TUI's only consumer: it drains every chunk.
function tuiReader(stream: PassThrough): number[] {
  const sizes: number[] = []
  stream.on('readable', () => {
    let chunk: Buffer | string | null
    while ((chunk = stream.read()) !== null) sizes.push(chunk.length)
  })
  return sizes
}

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

// 1. The guard removes a Readable.toWeb() data listener added after takeover.
{
  const stream = new PassThrough({ highWaterMark: 0 })
  const sizes = tuiReader(stream)
  let removed = 0
  const unguard = guardStdinDataListeners(stream as unknown as NodeJS.ReadStream, n => { removed += n })

  // dsh-acp's exact move: Readable.toWeb(stdin) attaches a data listener and pauses.
  const web = Readable.toWeb(stream)
  await tick()
  check('Readable.toWeb data listener is gone after the microtask', stream.listenerCount('data') === 0)
  check('guard reports one removed foreign listener', removed === 1, `removed=${removed}`)

  // Includes a 19-byte win32 record (Uc=100 'd'): the chunk that used to wedge stdin.
  for (const size of [18, 18, 18, 19, 19, 11]) stream.write(Buffer.alloc(size, 0x61))
  await tick()
  check('TUI readable listener still receives every chunk after the guard', sizes.join(',') === '18,18,18,19,19,11', sizes.join(','))
  check('the stream is not left paused', !stream.isPaused() || stream.readableFlowing === null || stream.readableLength === 0)
  check('no data listener returned later', stream.listenerCount('data') === 0)
  unguard()
  await web.cancel().catch(() => {})
  stream.destroy()
}

// 2. A data listener that predates raw-mode takeover is removed too.
{
  const stream = new PassThrough()
  const stale = (): void => {}
  stream.on('data', stale)
  check('pre-existing data listener is counted and removed', removeStdinDataListeners(stream as unknown as NodeJS.ReadStream) === 1 && stream.listenerCount('data') === 0)
  stream.destroy()
}

// 3. After the TUI releases raw mode the guard is gone, so other owners are free.
{
  const stream = new PassThrough()
  const unguard = guardStdinDataListeners(stream as unknown as NodeJS.ReadStream, () => {})
  unguard()
  const later = (): void => {}
  stream.on('data', later)
  await tick()
  check('unguarded stream keeps a data listener added after release', stream.listenerCount('data') === 1)
  stream.destroy()
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`)
process.exit(failures === 0 ? 0 : 1)
