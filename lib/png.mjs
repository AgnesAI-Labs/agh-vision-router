import { deflateSync, inflateSync } from 'node:zlib'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export function isPng(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 8 && buffer.subarray(0, 8).equals(SIGNATURE)
}

export function sniffFormat(buffer) {
  if (isPng(buffer)) return 'png'
  if (Buffer.isBuffer(buffer) && buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'jpeg'
  if (Buffer.isBuffer(buffer) && buffer.length > 12 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'gif'
  if (Buffer.isBuffer(buffer) && buffer.length > 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  if (Buffer.isBuffer(buffer) && buffer.length > 2 && buffer.subarray(0, 2).toString('ascii') === 'BM') return 'bmp'
  return 'unknown'
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

// Minimal PNG reader: non-interlaced, 8-bit and 16-bit, colour types 0/2/4/6.
// Everything is returned as 8-bit RGBA so later stages share one pixel format.
export function decodePng(buffer) {
  if (!isPng(buffer)) throw new Error('not a PNG file')
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  let interlace = 0
  const idat = []
  let palette = null
  let transparency = null
  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.subarray(offset + 4, offset + 8).toString('ascii')
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    offset += length + 12
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'PLTE') {
      palette = Buffer.from(data)
    } else if (type === 'tRNS') {
      transparency = Buffer.from(data)
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (!width || !height) throw new Error('PNG header is missing')
  if (interlace !== 0) throw new Error('interlaced PNG is not supported')
  if (![8, 16].includes(bitDepth)) throw new Error(`unsupported PNG bit depth ${bitDepth}`)
  if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`unsupported PNG colour type ${colorType}`)
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType]
  const sampleBytes = bitDepth === 16 ? 2 : 1
  const bpp = channels * sampleBytes
  const stride = width * bpp
  const raw = inflateSync(Buffer.concat(idat))
  const pixels = Buffer.alloc(width * height * 4)
  let previous = Buffer.alloc(stride)
  let position = 0
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position]
    position += 1
    const line = Buffer.from(raw.subarray(position, position + stride))
    position += stride
    for (let i = 0; i < stride; i += 1) {
      const left = i >= bpp ? line[i - bpp] : 0
      const up = previous[i]
      const upLeft = i >= bpp ? previous[i - bpp] : 0
      let value = line[i]
      if (filter === 1) value += left
      else if (filter === 2) value += up
      else if (filter === 3) value += (left + up) >> 1
      else if (filter === 4) value += paeth(left, up, upLeft)
      else if (filter !== 0) throw new Error(`unsupported PNG row filter ${filter}`)
      line[i] = value & 0xff
    }
    const rowStart = y * width * 4
    for (let x = 0; x < width; x += 1) {
      const src = x * bpp
      const dst = rowStart + x * 4
      const read = (channel) => (bitDepth === 16 ? line[src + channel * 2] : line[src + channel])
      if (colorType === 0) {
        const v = read(0)
        pixels[dst] = v
        pixels[dst + 1] = v
        pixels[dst + 2] = v
        pixels[dst + 3] = 255
      } else if (colorType === 2) {
        pixels[dst] = read(0)
        pixels[dst + 1] = read(1)
        pixels[dst + 2] = read(2)
        pixels[dst + 3] = 255
      } else if (colorType === 3) {
        const index = read(0)
        if (!palette) throw new Error('indexed PNG is missing its palette')
        pixels[dst] = palette[index * 3] ?? 0
        pixels[dst + 1] = palette[index * 3 + 1] ?? 0
        pixels[dst + 2] = palette[index * 3 + 2] ?? 0
        pixels[dst + 3] = transparency && index < transparency.length ? transparency[index] : 255
      } else if (colorType === 4) {
        const v = read(0)
        pixels[dst] = v
        pixels[dst + 1] = v
        pixels[dst + 2] = v
        pixels[dst + 3] = read(1)
      } else {
        pixels[dst] = read(0)
        pixels[dst + 1] = read(1)
        pixels[dst + 2] = read(2)
        pixels[dst + 3] = read(3)
      }
    }
    previous = line
  }
  return { width, height, data: pixels }
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuffer = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])) >>> 0, 0)
  return Buffer.concat([length, typeBuffer, data, crc])
}

let crcTable = null
function crc32(buffer) {
  if (!crcTable) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n += 1) {
      let c = n
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
  }
  let crc = -1
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ -1) >>> 0
}

export function encodePng({ width, height, data }) {
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
