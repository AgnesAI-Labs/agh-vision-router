import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { encodePng } from './png.mjs'
import { decodeImage, sniffFormat, mediaTypeOfBytes, mediaTypeOfPath } from './formats.mjs'

export const MAX_PIXELS = 40_000_000

/** Read the raw bytes of a local path or data URL (no format decision). */
export function readImageBytes(input) {
  const value = String(input || '').trim()
  if (!value) throw new Error('empty image reference')
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(value)) {
    return Buffer.from(value.slice(value.indexOf(',') + 1), 'base64')
  }
  if (/^https?:\/\//i.test(value)) {
    throw new Error('remote URLs must be loaded through the vision tools, not the local pixel tools; pass a local file path')
  }
  const abs = path.resolve(value)
  if (!existsSync(abs)) throw new Error(`image not found: ${value}`)
  if (!statSync(abs).isFile()) throw new Error(`not a regular file: ${value}`)
  return readFileSync(abs)
}

/**
 * Decode any supported image (png/jpeg/webp/gif/bmp). The format is sniffed
 * from magic bytes, so extensionless content-addressed attachment files work.
 * JPEG and WebP use the optional `sharp` dependency when it is installed.
 */
export async function readImage(input) {
  const buffer = readImageBytes(input)
  const image = await decodeImage(buffer)
  if (image.width * image.height > MAX_PIXELS) throw new Error('image is too large for local pixel operations')
  return image
}

export function writePng(image, target) {
  const abs = path.resolve(target)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, encodePng(image))
  return abs
}

export function parseRegion(region, image) {
  const parts = String(region || '')
    .split(/[,;x\s]+/)
    .map((item) => Number(item))
    .filter((item) => Number.isFinite(item))
  if (parts.length !== 4) throw new Error('region must be "x1,y1,x2,y2" in original pixels')
  const [x1, y1, x2, y2] = parts.map((n) => Math.round(n))
  const left = Math.max(0, Math.min(image.width - 1, Math.min(x1, x2)))
  const top = Math.max(0, Math.min(image.height - 1, Math.min(y1, y2)))
  const right = Math.max(left + 1, Math.min(image.width, Math.max(x1, x2)))
  const bottom = Math.max(top + 1, Math.min(image.height, Math.max(y1, y2)))
  return { x1: left, y1: top, x2: right, y2: bottom, width: right - left, height: bottom - top }
}

export function cropImage(image, box, zoom = 1) {
  const width = box.width
  const height = box.height
  const output = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const sourceRow = ((box.y1 + y) * image.width + box.x1) * 4
    image.data.copy(output, y * width * 4, sourceRow, sourceRow + width * 4)
  }
  const cropped = { width, height, data: output }
  const factor = Math.max(1, Math.min(8, Math.round(Number(zoom) || 1)))
  return factor === 1 ? cropped : resizeNearest(cropped, width * factor, height * factor)
}

export function resizeNearest(image, width, height) {
  const output = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.floor((y * image.height) / height))
    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.floor((x * image.width) / width))
      const from = (sourceY * image.width + sourceX) * 4
      image.data.copy(output, (y * width + x) * 4, from, from + 4)
    }
  }
  return { width, height, data: output }
}

export function dominantColors(image, top = 8) {
  const counts = new Map()
  const total = image.width * image.height
  for (let i = 0; i < total; i += 1) {
    const offset = i * 4
    if (image.data[offset + 3] === 0) continue
    const key =
      ((image.data[offset] >> 3) << 10) | ((image.data[offset + 1] >> 3) << 5) | (image.data[offset + 2] >> 3)
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, Math.max(1, Math.min(32, Number(top) || 8)))
  return sorted.map(([key, count]) => {
    const r = ((key >> 10) & 31) * 8 + 4
    const g = ((key >> 5) & 31) * 8 + 4
    const b = (key & 31) * 8 + 4
    return {
      hex: `#${[r, g, b].map((v) => Math.min(255, v).toString(16).padStart(2, '0')).join('')}`,
      share: count / Math.max(1, total),
    }
  })
}

export function pixelDiff(a, b, threshold = 16) {
  const width = Math.min(a.width, b.width)
  const height = Math.min(a.height, b.height)
  const scaled = b.width === width && b.height === height ? b : resizeNearest(b, a.width, a.height)
  const heat = Buffer.alloc(a.width * a.height * 4)
  for (let i = 0; i < a.width * a.height; i += 1) {
    const offset = i * 4
    const delta =
      a.data[offset + 3] === 0 && scaled.data[offset + 3] === 0
        ? 0
        : Math.max(
            Math.abs(a.data[offset] - scaled.data[offset]),
            Math.abs(a.data[offset + 1] - scaled.data[offset + 1]),
            Math.abs(a.data[offset + 2] - scaled.data[offset + 2]),
            Math.abs(a.data[offset + 3] - scaled.data[offset + 3]),
          )
    const changed = delta > threshold
    heat[offset] = changed ? 255 : a.data[offset]
    heat[offset + 1] = changed ? 0 : a.data[offset + 1]
    heat[offset + 2] = changed ? 0 : a.data[offset + 2]
    heat[offset + 3] = changed ? 255 : 60
  }
  const grid = 8
  const cells = []
  let differing = 0
  const rows = Math.max(1, Math.ceil(height / grid))
  const cols = Math.max(1, Math.ceil(width / grid))
  const cellStats = Array.from({ length: rows * cols }, () => ({ count: 0, sum: 0 }))
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * a.width + x) * 4
      const cell = Math.floor(y / grid) * cols + Math.floor(x / grid)
      const target = cellStats[cell]
      if (!target) continue
      target.count += 1
      const delta = Math.max(
        Math.abs(a.data[offset] - scaled.data[offset]),
        Math.abs(a.data[offset + 1] - scaled.data[offset + 1]),
        Math.abs(a.data[offset + 2] - scaled.data[offset + 2]),
      )
      if (delta > threshold) {
        differing += 1
        target.sum += 1
      }
    }
  }
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      const stats = cellStats[row * cols + col]
      if (!stats.count) continue
      const ratio = stats.sum / stats.count
      if (ratio <= 0) continue
      cells.push({
        x1: col * grid,
        y1: row * grid,
        x2: Math.min(width, (col + 1) * grid),
        y2: Math.min(height, (row + 1) * grid),
        ratio,
      })
    }
  }
  cells.sort((left, right) => right.ratio - left.ratio)
  const compared = width * height
  return {
    width: a.width,
    height: a.height,
    compared,
    differing,
    ratio: compared === 0 ? 0 : differing / compared,
    threshold,
    worst: cells.slice(0, 8),
    heatmap: { width: a.width, height: a.height, data: heat },
  }
}

export function extractForeground(image, tolerance = 24) {
  const corners = [
    [0, 0],
    [image.width - 1, 0],
    [0, image.height - 1],
    [image.width - 1, image.height - 1],
  ].map(([x, y]) => {
    const offset = (y * image.width + x) * 4
    return [image.data[offset], image.data[offset + 1], image.data[offset + 2]]
  })
  const similar = (offset, reference) =>
    Math.abs(image.data[offset] - reference[0]) <= tolerance &&
    Math.abs(image.data[offset + 1] - reference[1]) <= tolerance &&
    Math.abs(image.data[offset + 2] - reference[2]) <= tolerance
  const seen = new Uint8Array(image.width * image.height)
  const stack = []
  for (const [x, y] of corners) stack.push([x, y])
  for (let x = 0; x < image.width; x += 1) {
    stack.push([x, 0], [x, image.height - 1])
  }
  for (let y = 0; y < image.height; y += 1) {
    stack.push([0, y], [image.width - 1, y])
  }
  const output = { width: image.width, height: image.height, data: Buffer.from(image.data) }
  const reference = corners.reduce(
    (acc, corner) => [acc[0] + corner[0] / 4, acc[1] + corner[1] / 4, acc[2] + corner[2] / 4],
    [0, 0, 0],
  )
  let cleared = 0
  while (stack.length > 0) {
    const [x, y] = stack.pop()
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) continue
    const index = y * image.width + x
    if (seen[index]) continue
    const offset = index * 4
    if (!similar(offset, reference)) continue
    seen[index] = 1
    output.data[offset + 3] = 0
    cleared += 1
    stack.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1])
  }
  return { image: output, cleared, ratio: cleared / (image.width * image.height), reference }
}

export function posterizeToSvg(image, steps = 4) {
  const levels = Math.max(2, Math.min(8, Math.round(Number(steps) || 4)))
  const step = 255 / (levels - 1)
  const quantize = (value) => Math.round(Math.round(value / step) * step)
  const runs = []
  for (let y = 0; y < image.height; y += 1) {
    let start = 0
    let current = null
    for (let x = 0; x <= image.width; x += 1) {
      const color =
        x === image.width
          ? null
          : (() => {
              const offset = (y * image.width + x) * 4
              if (image.data[offset + 3] === 0) return null
              return `#${[quantize(image.data[offset]), quantize(image.data[offset + 1]), quantize(image.data[offset + 2])]
                .map((v) => v.toString(16).padStart(2, '0'))
                .join('')}`
            })()
      if (color !== current) {
        if (current && x > start) runs.push({ x: start, y, width: x - start, color: current })
        start = x
        current = color
      }
    }
  }
  runs.sort((a, b) => (a.color < b.color ? -1 : a.color > b.color ? 1 : 0))
  const shapes = []
  let active = null
  for (const run of runs) {
    const last = shapes[shapes.length - 1]
    if (last && last.color === run.color && last.y + last.height === run.y && last.x === run.x && last.width === run.width) {
      last.height += 1
      continue
    }
    shapes.push({ ...run, height: 1 })
  }
  active = shapes.length
  const body = shapes
    .map((shape) => `<rect x="${shape.x}" y="${shape.y}" width="${shape.width}" height="${shape.height}" fill="${shape.color}"/>`)
    .join('')
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${image.width}" height="${image.height}" viewBox="0 0 ${image.width} ${image.height}" shape-rendering="crispEdges">${body}</svg>`, shapes: active, levels }
}

export function imageSize(input) {
  const value = String(input || '').trim()
  if (!value || /^https?:\/\//i.test(value)) return null
  try {
    if (/^data:image\//i.test(value)) return null
    const abs = path.resolve(value)
    if (!existsSync(abs)) return null
    const buffer = readFileSync(abs)
    const format = sniffFormat(buffer)
    if (format === 'png' && buffer.length > 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
    }
    if (format === 'jpeg') {
      let offset = 2
      while (offset + 9 < buffer.length) {
        if (buffer[offset] !== 0xff) {
          offset += 1
          continue
        }
        const marker = buffer[offset + 1]
        const length = buffer.readUInt16BE(offset + 2)
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
        }
        offset += 2 + length
      }
    }
    return null
  } catch {
    return null
  }
}

// The vision model sees the image letterboxed into a 1000x1000 frame. Map a
// normalised frame coordinate back to the source pixel grid.
export function frameToPixels(frame, size) {
  if (!size || !size.width || !size.height) return null
  const scale = Math.min(1000 / size.width, 1000 / size.height)
  const offsetX = (1000 - size.width * scale) / 2
  const offsetY = (1000 - size.height * scale) / 2
  const toX = (value) => Math.round((Number(value) - offsetX) / scale)
  const toY = (value) => Math.round((Number(value) - offsetY) / scale)
  const clampX = (value) => Math.max(0, Math.min(size.width, value))
  const clampY = (value) => Math.max(0, Math.min(size.height, value))
  return {
    x1: clampX(toX(frame[0])),
    y1: clampY(toY(frame[1])),
    x2: clampX(toX(frame[2])),
    y2: clampY(toY(frame[3])),
  }
}
