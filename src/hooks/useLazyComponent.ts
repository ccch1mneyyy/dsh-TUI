import React from 'react'

/**
 * Lightweight local lazy-loading primitive for non-initial UI surfaces
 * (overlays, pickers, full-screen scenes).
 *
 * Deliberately avoids `<Suspense>`: suspending inside the terminal renderer
 * unmounts sibling subtrees, drops focus/scroll state, and flashes fallback
 * frames. Instead, each lazy surface stays `null` until `active` becomes true,
 * triggers its dynamic `import()` once (single-flight), caches the resolved
 * component at module scope so subsequent opens render synchronously on frame
 * 0, and re-renders only its local subscriber at Default lane (avoiding
 * SyncLane nested-update pressure).
 */
export interface LazyComponentHandle<P> {
  /** Synchronous read of the resolved component, or `null` before load. */
  readonly get: () => React.ComponentType<P> | null
  /** Trigger (or join) the single-flight dynamic import. Safe to call repeatedly. */
  readonly preload: () => Promise<React.ComponentType<P> | null>
  /** Subscribe to resolution; fires once when the component first lands. */
  readonly subscribe: (listener: () => void) => () => void
}

export function createLazyComponent<P>(
  loader: () => Promise<React.ComponentType<P>>,
): LazyComponentHandle<P> {
  let loaded: React.ComponentType<P> | null = null
  let pending: Promise<React.ComponentType<P> | null> | null = null
  const listeners = new Set<() => void>()

  const preload = (): Promise<React.ComponentType<P> | null> => {
    if (loaded !== null) return Promise.resolve(loaded)
    if (pending !== null) return pending
    pending = loader().then(
      (component) => {
        loaded = component
        pending = null
        if (listeners.size > 0) {
          const snapshot = [...listeners]
          listeners.clear()
          for (const listener of snapshot) listener()
        }
        return component
      },
      () => {
        // Clear in-flight state on failure so a later attempt can retry cleanly.
        pending = null
        return null
      },
    )
    return pending
  }

  return {
    get: () => loaded,
    preload,
    subscribe: (listener: () => void) => {
      if (loaded !== null) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}

/**
 * Load a lazy component only when `active` is true, without `<Suspense>`.
 * Returns `null` while inactive or during the first async import, and returns
 * the cached component synchronously on every subsequent activation.
 */
export function useLazyComponent<P>(
  handle: LazyComponentHandle<P>,
  active: boolean,
): React.ComponentType<P> | null {
  const loaded = handle.get()
  const [, setTick] = React.useState(0)
  React.useEffect(() => {
    if (!active || handle.get() !== null) return
    let alive = true
    const unsubscribe = handle.subscribe(() => {
      if (alive) setTick(tick => tick + 1)
    })
    void handle.preload()
    if (handle.get() !== null && alive) {
      setTick(tick => tick + 1)
    }
    return () => {
      alive = false
      unsubscribe()
    }
  }, [handle, active, loaded])
  return active ? loaded : null
}

/**
 * Create a zero-overhead conditional slot component backed by a
 * `LazyComponentHandle`. Mounting `<Slot {...props} />` inside a conditional
 * branch keeps inactive surfaces completely out of the parent's hook table
 * (zero per-frame hooks when closed) and scopes the post-import re-render to
 * the slot itself rather than the entire host screen.
 */
export function createLazyView<P extends object>(
  loader: () => Promise<React.ComponentType<P>>,
): React.ComponentType<P> & { readonly handle: LazyComponentHandle<P> } {
  const handle = createLazyComponent(loader)
  function LazyView(props: P): React.ReactNode {
    const Component = useLazyComponent(handle, true)
    if (Component === null) return null
    return React.createElement(Component, props)
  }
  LazyView.handle = handle
  return LazyView
}

/**
 * Optional idle prewarm scheduler: staggers `.preload()` calls on `.unref()`ed
 * timers so background warmup never delays exit or bursts the event loop.
 */
export function scheduleLazyPreload(
  handles: ReadonlyArray<{ readonly preload: () => Promise<unknown> }>,
  initialDelayMs = 1500,
  stepMs = 50,
): () => void {
  if (handles.length === 0) return () => {}
  let cancelled = false
  let index = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  const scheduleNext = (delayMs: number): void => {
    timer = setTimeout(() => {
      timer = null
      if (cancelled) return
      const next = handles[index++]
      if (next === undefined) return
      void next.preload().finally(() => {
        if (!cancelled && index < handles.length) scheduleNext(stepMs)
      })
    }, delayMs)
    timer.unref?.()
  }

  scheduleNext(initialDelayMs)
  return () => {
    cancelled = true
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
}
