/**
 * Minimal leading+trailing throttle with cancellation for Ink's frame scheduler.
 *
 * Replaces `lodash-es/throttle` (which pulled 43+ modules at boot) while keeping
 * `{ leading: true, trailing: true }` + `.cancel()` semantics. The cooldown timer
 * is armed before invoking `fn` on both leading and trailing edges so a re-entrant
 * call inside a trailing callback coalesces into the next window instead of firing
 * an immediate second leading frame.
 */
export type ThrottledCallback = (() => void) & {
  cancel: () => void
}

export function createLeadingTrailingThrottle(fn: () => void, waitMs: number): ThrottledCallback {
  let timer: ReturnType<typeof setTimeout> | null = null
  let trailingPending = false
  let lastInvokeTime: number | undefined

  const onTimer = (): void => {
    if (lastInvokeTime !== undefined) {
      const elapsed = Date.now() - lastInvokeTime
      if (elapsed >= 0 && elapsed < waitMs) {
        timer = setTimeout(onTimer, waitMs - elapsed)
        return
      }
    }
    if (trailingPending) {
      trailingPending = false
      lastInvokeTime = Date.now()
      timer = setTimeout(onTimer, waitMs)
      fn()
      return
    }
    timer = null
  }

  const throttled = (): void => {
    const now = Date.now()
    const ready =
      lastInvokeTime === undefined ||
      now - lastInvokeTime >= waitMs ||
      now < lastInvokeTime
    if (timer === null || ready) {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      trailingPending = false
      lastInvokeTime = now
      timer = setTimeout(onTimer, waitMs)
      fn()
      return
    }
    trailingPending = true
  }

  throttled.cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    trailingPending = false
    lastInvokeTime = undefined
  }

  return throttled
}
