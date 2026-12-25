import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { hasMp3Frames, mp3FrameStart } from './audio-inspection.js'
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
  if (hasMp3Frames(header)) return 'audio/mpeg'
  if (header.subarray(0, 4).toString() === 'OggS') return 'audio/ogg'
  return undefined
}

export async function inspectMediaFile(path: string): Promise<{ size: number; sha256: string; mime?: string }> {
  const hash = createHash('sha256')
  let size = 0
  let header = Buffer.alloc(0)
  let start = 0
  // Two Layer III frames fit in 3072 bytes. Skip ID3 in the stream so that
  // inspecting a file never needs to buffer an embedded picture or a video.
  const headerLimit = 3072
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk)
    if (header.length < headerLimit) {
      const offset = Math.max(0, start - size)
      if (offset < chunk.length) {
        header = Buffer.concat([header, chunk.subarray(offset, offset + headerLimit - header.length)])
        if (!start && header.length >= 10) {
          const skip = mp3FrameStart(header)
          if (skip > 0) {
            start = skip
            header = skip >= size
              ? Buffer.from(chunk.subarray(skip - size, skip - size + headerLimit))
              : header.subarray(skip)
          }
        }
      }
    }
    size += chunk.length
  }
  const mime = start ? (hasMp3Frames(header) ? 'audio/mpeg' : undefined) : sniffMediaMime(header)
  return { size, sha256: hash.digest('hex'), mime }
}
