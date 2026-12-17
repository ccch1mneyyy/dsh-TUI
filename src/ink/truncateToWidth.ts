import { codePointSimpleWidth, isSegmentationTrigger, stringWidth } from './stringWidth.js'

/**
 * Slice a string to at most `maxWidth` terminal cells, walking by code
 * point so CJK wide characters never split mid-glyph. Assumes no ANSI in
 * the input (callers pass plain text).
 */
export function truncateToWidth(text: string, maxWidth: number): string {
  const len = text.length
  if (len === 0 || maxWidth < 0) return ''
  let width = 0
  let end = 0
  for (let i = 0; i < len; ) {
    const cu = text.charCodeAt(i)
    let charWidth: number
    let step: number
    if (cu >= 0x20 && cu < 0x7f) {
      charWidth = 1
      step = 1
    } else if (cu >= 0x4e00 && cu <= 0x9fff) {
      charWidth = 2
      step = 1
    } else {
      let cp: number
      if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < len) {
        const next = text.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = ((cu - 0xd800) << 10) + (next - 0xdc00) + 0x10000
          step = 2
        } else {
          cp = cu
          step = 1
        }
      } else {
        cp = cu
        step = 1
      }
      charWidth = isSegmentationTrigger(cp)
        ? stringWidth(text.slice(i, i + step))
        : codePointSimpleWidth(cp)
    }
    if (width + charWidth > maxWidth) break
    width += charWidth
    i += step
    end = i
  }
  return end === len ? text : text.slice(0, end)
}
