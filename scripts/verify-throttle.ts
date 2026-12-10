/**
 * Unit regression for `src/ink/throttle.ts` (`createLeadingTrailingThrottle`).
 *
 * Run: node --import tsx/esm scripts/verify-throttle.ts
 */
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createLeadingTrailingThrottle } from '../src/ink/throttle.js'

let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

// 1. Leading edge fires synchronously, burst coalesces into a single trailing call, then settles.
{
  let count = 0
  const throttled = createLeadingTrailingThrottle(() => {
    count += 1
  }, 30)

  throttled()
  check('leading edge invokes synchronously', count === 1, count)

  throttled()
  throttled()
  throttled()
  check('calls within cooldown do not invoke synchronously', count === 1, count)

  await delay(50)
  check('burst coalesces to exactly one trailing invocation', count === 2, count)

  await delay(50)
  check('idle cooldown expires with no spurious extra invocation', count === 2, count)

  throttled()
  check('after idle cooldown, next call fires leading edge immediately', count === 3, count)

  throttled.cancel()
}

// 2. Re-entrant call inside trailing callback must NOT immediately double-fire leading.
{
  const timestamps: number[] = []
  let reentered = false
  const throttled = createLeadingTrailingThrottle(() => {
    timestamps.push(performance.now())
    if (timestamps.length === 2 && !reentered) {
      reentered = true
      throttled()
    }
  }, 30)

  throttled()
  throttled()
  await delay(45)
  check('re-entrant call inside trailing does not immediately double-fire', timestamps.length === 2, timestamps)

  await delay(45)
  check('re-entrant call fires on the next trailing window instead', timestamps.length === 3, timestamps)
  const gap = timestamps[2]! - timestamps[1]!
  check('re-entrant gap respects the cooldown window', gap >= 20, { gap })

  throttled.cancel()
}

// 3. cancel() drops pending trailing work and resets cooldown for immediate leading call.
{
  let count = 0
  const throttled = createLeadingTrailingThrottle(() => {
    count += 1
  }, 30)

  throttled.cancel()
  check('cancel() when idle is a safe no-op', count === 0)

  throttled()
  throttled()
  throttled.cancel()
  await delay(50)
  check('cancel() suppresses pending trailing invocation', count === 1, count)

  throttled()
  check('after cancel(), next call fires leading immediately', count === 2, count)
  throttled.cancel()
}

// 4. Frozen Date.now() holds trailing edge inside the cooldown window (lodash-es/throttle parity).
{
  const originalNow = Date.now
  const frozen = originalNow()
  let count = 0
  Date.now = () => frozen
  try {
    const throttled = createLeadingTrailingThrottle(() => {
      count += 1
    }, 20)
    throttled()
    throttled()
    await delay(35)
    check('frozen Date.now() keeps trailing call inside throttle window', count === 1, count)
    Date.now = originalNow
    await delay(45)
    check('restoring Date.now() flushes deferred trailing call', count === 2, count)
    throttled.cancel()
  } finally {
    Date.now = originalNow
  }
}

console.log(`\nverify-throttle OK (${passed} checks)`)
