// Image format detection and decoders for the local pixel tools.
//
// Formats are detected from magic bytes, never from the file extension, so
// content-addressed attachment files (which have no extension) and renamed
// files both work. PNG, GIF and BMP are decoded by the bundled pure-JS
// decoders; JPEG and WebP are decoded through the optional `sharp` peer
// dependency when it is installed.

const MEDIA_TYPES = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
}

const EXTENSION_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const EXTENSION_FORMATS = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
}

/** Detect the image format from magic bytes; "unknown" when undecidable. */
export function sniffFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return 'unknown'
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return 'png'
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg'
  const ascii = buffer.subarray(0, 12).toString('ascii')
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'gif'
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'webp'
  if (ascii.startsWith('BM')) return 'bmp'
  return 'unknown'
}

/** MIME type for a buffer, or undefined when the bytes are not a known image. */
export function mediaTypeOfBytes(buffer) {
  return MEDIA_TYPES[sniffFormat(buffer)]
}

/** MIME type from a file extension; only a fallback when sniffing fails. */
export function mediaTypeOfPath(value) {
  const match = String(value || '').toLowerCase().match(/\.[a-z0-9]+$/)
  return match ? EXTENSION_TYPES[match[0]] : undefined
}

export function formatOfMediaType(mediaType) {
  return EXTENSION_FORMATS[String(mediaType || '').toLowerCase()]
}

async function loadSharp() {
  try {
    const module = await import('sharp')
    return module.default ?? module
  } catch {
    return null
  }
}

let sharpProbe

/** True when the optional `sharp` peer dependency can decode JPEG/WebP. */
export async function hasSharp() {
  if (sharpProbe === undefined) sharpProbe = (await loadSharp()) !== null
  return sharpProbe
}

async function decodeWithSharp(buffer) {
  const sharp = await loadSharp()
  if (!sharp) {
    throw new Error(
      'this image format needs the optional "sharp" dependency for local pixel operations; install sharp (npm i sharp) or convert the file to PNG/GIF/BMP first',
    )
  }
  const { data, info } = await sharp(buffer, { failOn: 'none' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, data }
}

/** Decode a BMP file (uncompressed 24/32-bit and 8-bit palette). */
export function decodeBmp(buffer) {
  if (buffer.subarray(0, 2).toString('ascii') !== 'BM') throw new Error('not a BMP file')
  const dataOffset = buffer.readUInt32LE(10)
  const headerSize = buffer.readUInt32LE(14)
  const width = buffer.readInt32LE(18)
  const rawHeight = buffer.readInt32LE(22)
  const topDown = rawHeight < 0
  const height = Math.abs(rawHeight)
  const bpp = buffer.readUInt16LE(28)
  const compression = buffer.readUInt32LE(30)
  if (compression !== 0 && compression !== 3) throw new Error('compressed BMP files are not supported; re-save as PNG')
  if (![1, 4, 8, 24, 32].includes(bpp)) throw new Error(`unsupported BMP bit depth ${bpp}`)
  const rowSize = Math.floor((bpp * width + 31) / 32) * 4
  const palette = bpp <= 8 ? buffer.subarray(14 + headerSize, 14 + headerSize + (1 << bpp) * 4) : null
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const sourceRow = dataOffset + (topDown ? y : height - 1 - y) * rowSize
    for (let x = 0; x < width; x += 1) {
      const target = (y * width + x) * 4
      if (bpp === 24 || bpp === 32) {
        const offset = sourceRow + x * (bpp / 8)
        data[target] = buffer[offset + 2]
        data[target + 1] = buffer[offset + 1]
        data[target + 2] = buffer[offset]
        data[target + 3] = bpp === 32 ? buffer[offset + 3] : 255
      } else {
        const bitOffset = x * bpp
        const index = (buffer[sourceRow + (bitOffset >> 3)] >> (8 - bpp - (bitOffset & 7))) & ((1 << bpp) - 1)
        data[target] = palette[index * 4 + 2]
        data[target + 1] = palette[index * 4 + 1]
        data[target + 2] = palette[index * 4]
        data[target + 3] = 255
      }
    }
  }
  return { width, height, data }
}

/** Decode the first frame of a GIF file. */
export function decodeGif(buffer) {
  if (!/^GIF8[79]a/.test(buffer.subarray(0, 6).toString('ascii'))) throw new Error('not a GIF file')
  const width = buffer.readUInt16LE(6)
  const height = buffer.readUInt16LE(8)
  const flags = buffer[10]
  let offset = 13
  let globalPalette = null
  if (flags & 0x80) {
    const size = 1 << ((flags & 0x07) + 1)
    globalPalette = buffer.subarray(offset, offset + size * 3)
    offset += size * 3
  }
  const canvas = Buffer.alloc(width * height * 4)
  while (offset < buffer.length) {
    const block = buffer[offset]
    offset += 1
    if (block === 0x3b) break
    if (block === 0x21) {
      offset += 1
      while (offset < buffer.length) {
        const size = buffer[offset]
        offset += 1
        if (size === 0) break
        offset += size
      }
      continue
    }
    if (block !== 0x2c) break
    const frameX = buffer.readUInt16LE(offset)
    const frameY = buffer.readUInt16LE(offset + 2)
    const frameWidth = buffer.readUInt16LE(offset + 4)
    const frameHeight = buffer.readUInt16LE(offset + 6)
    const frameFlags = buffer[offset + 8]
    offset += 9
    let palette = globalPalette
    if (frameFlags & 0x80) {
      const size = 1 << ((frameFlags & 0x07) + 1)
      palette = buffer.subarray(offset, offset + size * 3)
      offset += size * 3
    }
    const minimumCodeSize = buffer[offset]
    offset += 1
    const chunks = []
    while (offset < buffer.length) {
      const size = buffer[offset]
      offset += 1
      if (size === 0) break
      chunks.push(buffer.subarray(offset, offset + size))
      offset += size
    }
    const pixels = lzwDecode(Buffer.concat(chunks), minimumCodeSize, frameWidth * frameHeight)
    const interlaced = Boolean(frameFlags & 0x40)
    for (let row = 0; row < frameHeight; row += 1) {
      const y = frameY + (interlaced ? interlaceRow(row, frameHeight) : row)
      if (y >= height) continue
      for (let x = 0; x < frameWidth; x += 1) {
        const px = frameX + x
        if (px >= width) continue
        const index = pixels[row * frameWidth + x]
        const target = (y * width + px) * 4
        if (!palette) continue
        canvas[target] = palette[index * 3]
        canvas[target + 1] = palette[index * 3 + 1]
        canvas[target + 2] = palette[index * 3 + 2]
        canvas[target + 3] = index * 3 + 2 < palette.length ? 255 : 0
      }
    }
    // Only the first frame is decoded; later frames are ignored.
    break
  }
  return { width, height, data: canvas }
}

function interlaceRow(row, height) {
  const passes = [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ]
  let seen = 0
  for (const [start, step] of passes) {
    for (let y = start; y < height; y += step) {
      if (seen === row) return y
      seen += 1
    }
  }
  return row
}

function lzwDecode(data, minimumCodeSize, pixelCount) {
  const clear = 1 << minimumCodeSize
  const end = clear + 1
  let codeSize = minimumCodeSize + 1
  let dictionary = []
  const reset = () => {
    dictionary = []
    for (let i = 0; i < clear; i += 1) dictionary.push([i])
    dictionary.push(null, null)
    codeSize = minimumCodeSize + 1
  }
  reset()
  const output = new Uint8Array(pixelCount)
  let written = 0
  let bitBuffer = 0
  let bitCount = 0
  let previous = null
  for (let index = 0; index < data.length && written < pixelCount; index += 1) {
    bitBuffer |= data[index] << bitCount
    bitCount += 8
    while (bitCount >= codeSize && written < pixelCount) {
      const code = bitBuffer & ((1 << codeSize) - 1)
      bitBuffer >>= codeSize
      bitCount -= codeSize
      if (code === clear) {
        reset()
        previous = null
        continue
      }
      if (code === end) return output
      let entry
      if (code < dictionary.length && dictionary[code]) entry = dictionary[code]
      else if (previous) entry = [...previous, previous[0]]
      else return output
      for (const value of entry) {
        if (written < pixelCount) output[written++] = value
      }
      if (previous) {
        dictionary.push([...previous, entry[0]])
        if (dictionary.length === 1 << codeSize && codeSize < 12) codeSize += 1
      }
      previous = entry
    }
  }
  return output
}

/** Decode any supported image into 8-bit RGBA. */
export async function decodeImage(buffer) {
  const format = sniffFormat(buffer)
  if (format === 'png') {
    const { decodePng } = await import('./png.mjs')
    return decodePng(buffer)
  }
  if (format === 'gif') return decodeGif(buffer)
  if (format === 'bmp') return decodeBmp(buffer)
  if (format === 'jpeg' || format === 'webp') return decodeWithSharp(buffer)
  throw new Error('unsupported image format (png/jpeg/webp/gif/bmp only); the file may be corrupt or not an image')
}
