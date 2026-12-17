import { createHash } from 'node:crypto'
import type { ImageRef } from '../../agent/events.js'
import { probeImageSize, sniffImageMediaType } from '../shared/image-size.js'
import type { AcpContentBlock } from './protocol.js'

const PROBE_CHARS = 16_384

/** Inline ACP images never fetch their optional URI or read a local file. */
export function acpImage(block: AcpContentBlock): ImageRef | undefined {
  if (block.type !== 'image' || typeof block.data !== 'string' || typeof block.mimeType !== 'string') return undefined
  const data = block.data.replace(/[\t\r\n ]/gu, '')
  if (data === '' || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 === 1 || (data.includes('=') && data.length % 4 !== 0)) return undefined
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  let size: { width: number; height: number } | null | undefined
  let mediaType: string | undefined
  const measure = (): void => {
    if (size !== undefined) return
    const head = Buffer.from(data.slice(0, PROBE_CHARS), 'base64')
    mediaType = sniffImageMediaType(head) ?? block.mimeType as string
    size = probeImageSize(head) ?? (data.length > PROBE_CHARS ? probeImageSize(Buffer.from(data, 'base64')) : null)
  }
  return {
    id: `acp-image:${createHash('sha256').update(data).digest('hex')}`,
    bytes: Math.floor(data.length * 3 / 4) - padding,
    get width() { measure(); return size?.width ?? 0 },
    get height() { measure(); return size?.height ?? 0 },
    get mediaType() { measure(); return mediaType },
    async read(signal) {
      signal?.throwIfAborted()
      return Buffer.from(data, 'base64')
    },
  }
}
