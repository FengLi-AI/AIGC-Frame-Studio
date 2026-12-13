export type Extent = { width: number; height: number }
export type ImageView = { x: number; y: number; zoom: number }
export const homeView: ImageView = { x: 0, y: 0, zoom: 1 }
export function fitted(box: Extent, image: Extent, inset: number): Extent {
  const maxW = Math.max(1, box.width - inset * 2)
  const maxH = Math.max(1, box.height - inset * 2)
  if (!(image.width > 0 && image.height > 0)) return { width: maxW, height: maxH }
  const scale = Math.min(maxW / image.width, maxH / image.height)
  return { width: image.width * scale, height: image.height * scale }
}
// A pan is limited against actual contained pixels, independently in each pane.
// Never use the outer dialog's width to calculate the edge of a portrait photo.
export function constrain(view: ImageView, pane: Extent, fit: Extent): ImageView {
  const offset = (shift: number, pixels: number, windowSize: number) => {
    const max = Math.max(0, (pixels * view.zoom - windowSize) / 2)
    return max ? Math.max(-max, Math.min(max, shift)) : 0
  }
  return {
    zoom: view.zoom,
    x: offset(view.x, fit.width, pane.width),
    y: offset(view.y, fit.height, pane.height),
  }
}
export function cropBox(image: Extent, ratio: number) {
  if (!Number.isFinite(ratio) || ratio <= 0 || !image.width || !image.height) return
  const r = image.width / image.height
  // Rounding a generated dimension to a whole pixel is not a change of composition.
  if (Math.abs(image.height * ratio - image.width) <= Math.max(1, ratio)) return
  return { width: Math.min(1, ratio / r), height: Math.min(1, r / ratio) }
}
export function alphaChannel(bytes: Uint8Array) {
  // Check the encoded channel declaration. This doesn't assert that any pixel has zero opacity.
  const name = (offset: number) => String.fromCharCode(...bytes.slice(offset, offset + 4))
  if (bytes.length >= 33 && name(12) === 'IHDR') {
    if (bytes[25] === 4 || bytes[25] === 6) return true
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    for (let pos = 8; pos + 12 <= bytes.length; pos += 12 + data.getUint32(pos)) {
      const chunk = name(pos + 4)
      if (chunk === 'tRNS') return true
      if (chunk === 'IDAT') return false
    }
  }
  if (bytes.length >= 26 && name(8) === 'WEBP') {
    if (name(12) === 'VP8X') return !!(bytes[20] & 16)
    if (name(12) === 'VP8L') return !!(bytes[24] & 16)
    if (name(12) === 'VP8 ') return false
  }
  if (bytes[0] === 255 && bytes[1] === 216) return false
  return null
}
