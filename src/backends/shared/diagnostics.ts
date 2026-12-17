/**
 * Backend-neutral diagnostic line sanitization and bounded stderr capture.
 * Pure Node builtins: strips terminal escape sequences and redacts common
 * credentials and local home paths before stderr enters logs or `/doctor`.
 */
import { homedir } from 'node:os'

// Hard upper bound before running sanitization regexes so multi-megabyte stderr
// lines can never stall the main thread (ring buffers truncate to <=16 KiB anyway).
const MAX_DIAGNOSTIC_LINE_CHARS = 4096

// OSC (`ESC ] ... BEL/ST`), CSI (`ESC [ ... final`), DCS/APC/PM/SOS, and 2-byte ESC sequences.
const ANSI_ESCAPE = /(?:\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[PX^_][\s\S]*?\x1b\\|\x1b[@-Z\\-_])/gu
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/gu

const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/giu
const KNOWN_SECRET_TOKEN = /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/gu
const LABELED_SECRET = /((?<![A-Za-z0-9_-])(?:(?:[A-Za-z0-9_-]{0,64}[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|password|passwd|secret)|(?:^|(?<=[\s{,(\["']))(?:token|x-api-key))\s*[:=]\s*["']?)([^\s"',;}\]]+)/giu

export interface DiagnosticSanitizeOptions {
  /** Override home directory path (defaults to `os.homedir()`). */
  readonly home?: string
  /** Explicit literal secret values (such as an injected API key) to redact. */
  readonly secrets?: readonly string[]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function redactHome(text: string, home: string | undefined): string {
  if (home === undefined) return text
  const trimmed = home.replace(/[\\/]+$/u, '')
  // Never redact bare roots such as `/` or `C:`.
  if (trimmed === '' || /^[A-Za-z]:$/u.test(trimmed)) return text
  const variants = new Set<string>([trimmed])
  const forward = trimmed.replace(/\\/gu, '/')
  const backward = trimmed.replace(/\//gu, '\\')
  variants.add(forward)
  variants.add(backward)
  const flags = process.platform === 'win32' || /^[A-Za-z]:/u.test(trimmed) ? 'giu' : 'gu'
  let out = text
  for (const variant of variants) {
    const pattern = new RegExp(`${escapeRegExp(variant)}(?=$|[\\\\/:"'\\s,;\\)\\]}])`, flags)
    out = out.replace(pattern, '~')
  }
  return out
}

function capDiagnosticInput(line: string): string {
  if (line.length <= MAX_DIAGNOSTIC_LINE_CHARS) return line
  let end = MAX_DIAGNOSTIC_LINE_CHARS
  const code = line.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return line.slice(0, end)
}

/** Strip ANSI/OSC escapes and redact tokens, API keys, and local home paths. */
export function cleanAgentDiagnostic(line: string, options: DiagnosticSanitizeOptions = {}): string {
  let out = capDiagnosticInput(line).replace(ANSI_ESCAPE, '').replace(CONTROL_CHARS, '').trim()
  if (out === '') return ''
  for (const secret of options.secrets ?? []) {
    if (secret !== '') out = out.split(secret).join('[redacted]')
  }
  out = out.replace(BEARER_TOKEN, '$1[redacted]')
  out = out.replace(KNOWN_SECRET_TOKEN, '[redacted]')
  out = out.replace(LABELED_SECRET, (_match, prefix: string, value: string) =>
    value === '[redacted]' ? `${prefix}[redacted]` : `${prefix}[redacted]`,
  )
  const home = options.home !== undefined ? options.home : homedir()
  return redactHome(out, home)
}

export interface StderrRingBuffer {
  push(line: string): void
  lines(): readonly string[]
  clear(): void
  readonly byteLength: number
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const ellipsis = maxBytes >= 3 ? '…' : ''
  const budget = maxBytes - Buffer.byteLength(ellipsis, 'utf8')
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) low = mid
    else high = mid - 1
  }
  // Avoid cutting inside a surrogate pair.
  let end = low
  if (end > 0) {
    const code = text.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1
  }
  return text.slice(0, end) + ellipsis
}

/** Bounded FIFO ring buffer capped by both line count and UTF-8 byte budget. */
export function createStderrRingBuffer(maxLines = 40, maxBytes = 16_384): StderrRingBuffer {
  const lineCap = Math.max(0, Math.floor(maxLines))
  const byteCap = Math.max(0, Math.floor(maxBytes))
  const entries: { readonly text: string; readonly bytes: number }[] = []
  let totalBytes = 0

  return {
    push(line: string): void {
      if (line === '' || lineCap === 0 || byteCap === 0) return
      const text = truncateUtf8(line, byteCap)
      if (text === '') return
      const bytes = Buffer.byteLength(text, 'utf8')
      entries.push({ text, bytes })
      totalBytes += bytes
      while (entries.length > lineCap || totalBytes > byteCap) {
        const dropped = entries.shift()
        if (dropped === undefined) break
        totalBytes -= dropped.bytes
      }
    },
    lines(): readonly string[] {
      return entries.map(entry => entry.text)
    },
    clear(): void {
      entries.length = 0
      totalBytes = 0
    },
    get byteLength(): number {
      return totalBytes
    },
  }
}
