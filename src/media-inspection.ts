import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { sniffImageExtension } from './storage.js'

export function sniffMediaMime(header: Buffer): string | undefined {
  const image = sniffImageExtension(header)
  if (image) return image === 'jpg' || image === 'jpeg' ? 'image/jpeg' : `image/${image}`
  if (header.subarray(4, 8).toString() === 'ftyp') {
    const brand = header.subarray(8, 12).toString()
    if (brand === 'qt  ') return 'video/quicktime'
    if (/^M4A|^M4B/.test(brand)) return 'audio/mp4'
    return 'video/mp4'
  }
  if (header.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return 'video/webm'
  if (header.subarray(0, 4).toString() === 'RIFF' && header.subarray(8, 12).toString() === 'WAVE') return 'audio/wav'
  if (header.subarray(0, 3).toString() === 'ID3' || (header[0] === 0xff && (header[1] & 0xe0) === 0xe0)) return 'audio/mpeg'
  if (header.subarray(0, 4).toString() === 'OggS') return 'audio/ogg'
  return undefined
}

export async function inspectMediaFile(path: string): Promise<{ size: number; sha256: string; mime?: string }> {
  const hash = createHash('sha256')
  let size = 0
  let header = Buffer.alloc(0)
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
    size += chunk.length
    if (header.length < 64) header = Buffer.concat([header, chunk.subarray(0, 64 - header.length)])
  }
  return { size, sha256: hash.digest('hex'), mime: sniffMediaMime(header) }
}
