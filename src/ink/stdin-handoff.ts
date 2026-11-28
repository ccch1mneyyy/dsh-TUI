/**
 * Permanently release input to a replacement process without closing the TTY.
 * Closing it would restore this process's saved termios over the child's raw
 * mode. pause()/unref() alone leave readable-mode prefetch able to steal the
 * child's terminal replies, so cancel the native read and prevent refills.
 * Temporary editor handoffs must keep using suspendStdin()/resumeStdin() —
 * which, on Windows, now pair this module's reversible
 * {@link pauseNativeStdinRead} around the handoff window so the editor's
 * keystrokes are not consumed by the parent's still-pending native read
 * (#2074: the shared console input buffer feeds whichever process holds a
 * pending ReadConsoleInput, and resumeStdin() then drained those bytes).
 */

/** The subset of a TTY stdin stream the reversible pause needs. */
interface NativeReadStdin {
  readonly _read?: unknown
  readonly _handle?: { readonly readStop?: unknown; readonly readStart?: unknown }
}

/**
 * Temporarily cancel the native TTY read so a child process holding the same
 * console input buffer receives every keystroke (#2074). The reversible twin
 * of {@link detachHandoffStdin}: the original `_read` reference is stashed and
 * handed back for restoration, nothing is unref'd and no listeners are
 * touched, so `resumeStdin()` can bring input back exactly as it was.
 *
 * Windows-only by default: POSIX TUI editors open `/dev/tty` themselves and
 * do not compete for the inherited stdin, where the current suspend/resume
 * pair has always worked. `platform` is injectable so regressions can force
 * the Windows branch on any OS.
 *
 * @returns A restore closure (`_read` back, then `readStart()`), or
 *   `undefined` when there is nothing to pause (other platform, redirected
 *   stream without the internal handle, or an already-paused stream — the
 *   caller keeps the closure and must not pause twice).
 */
export function pauseNativeStdinRead(
  stdin: NodeJS.ReadStream,
  platform: NodeJS.Platform = process.platform,
): (() => void) | undefined {
  if (platform !== 'win32') return undefined
  const input = stdin as NodeJS.ReadStream & NativeReadStdin
  if (typeof input._read !== 'function') return undefined
  const handle = input._handle
  if (typeof handle?.readStop !== 'function') return undefined
  const originalRead = input._read as (size: number) => void
  // An already queued refill can run after readStop(): block it the same way
  // detachHandoffStdin does, but keep the original around for restoration.
  input._read = () => {}
  handle.readStop()
  return () => {
    input._read = originalRead
    if (typeof handle.readStart === 'function') handle.readStart()
  }
}

export function detachHandoffStdin(
  stdin: Pick<NodeJS.ReadStream, 'removeAllListeners' | 'pause'> & { unref?: () => unknown } = process.stdin,
): void {
  stdin.removeAllListeners('readable')
  stdin.removeAllListeners('data')
  // Node exposes no public way to stop a native TTY read without destroying
  // the handle. _read also needs blocking: an already queued refill can run
  // after readStop(). Other runtimes/embedded streams may lack the handle.
  const input = stdin as typeof stdin & {
    _read?: (size: number) => void
    _handle?: { readStop?: () => number }
  }
  if (typeof input._read === 'function') input._read = () => {}
  stdin.pause()
  input._handle?.readStop?.()
  stdin.unref?.()
}
