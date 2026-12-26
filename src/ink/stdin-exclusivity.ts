/**
 * Exclusivity guard for a TTY that the TUI owns.
 *
 * A DSH profile can compose a second stdio application next to the TUI
 * (`@deepseek-ai/dsh-acp-app` is the one seen in the wild). Its ACP bridge
 * calls `Readable.toWeb(process.stdin)`, which attaches a `data` listener and
 * pauses the shared stream whenever its queue fills. Once its reader stops
 * pulling, the TUI's `readable` listener never receives another keystroke:
 * the stream stays paused with `reading: false` for the rest of the process.
 *
 * While the TUI owns raw mode, a `data` listener cannot be a legitimate
 * reader — the renderer only uses its own `readable` listener. Drop foreign
 * `data` listeners as soon as they are registered (and any that were already
 * there when ownership was taken).
 */
export type StdinDataListener = (...args: unknown[]) => void

/** Remove every `data` listener from stdin; returns how many were removed. */
export function removeStdinDataListeners(stdin: NodeJS.ReadStream): number {
  let removed = 0
  for (const listener of stdin.listeners('data')) {
    stdin.removeListener('data', listener as unknown as StdinDataListener)
    removed += 1
  }
  return removed
}

/**
 * Watch for `data` listeners added while the TUI owns stdin and remove them.
 * `newListener` fires before the listener is stored, so the removal runs in a
 * microtask directly after `addListener` returns. The returned function
 * stops the guard.
 */
export function guardStdinDataListeners(
  stdin: NodeJS.ReadStream,
  onRemoved: (removed: number) => void,
): () => void {
  const onNewListener = (event: string | symbol, listener: StdinDataListener): void => {
    if (event !== 'data') return
    queueMicrotask(() => {
      if (!(stdin.listeners('data') as unknown as StdinDataListener[]).includes(listener)) return
      stdin.removeListener('data', listener)
      onRemoved(1)
    })
  }
  stdin.addListener('newListener', onNewListener as unknown as (...args: unknown[]) => void)
  return () => {
    stdin.removeListener('newListener', onNewListener as unknown as (...args: unknown[]) => void)
  }
}
