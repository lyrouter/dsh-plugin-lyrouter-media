import { randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, extname, isAbsolute, normalize, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { normalizeAudioMime } from './audio-inspection.js'

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
}

const EXT_BY_MIME: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
}

/**
 * Resolves the active session's working directory via `ctx.workingDirectory`,
 * falling back cleanly to `process.cwd()` in standalone/CLI contexts.
 */
export async function resolveWorkspaceDir(
  ctx: Context,
  exec?: Pick<ToolRunContext, 'agent' | 'signal'>,
): Promise<string> {
  const wd = ctx.get('workingDirectory')
  if (wd && exec?.agent) {
    try {
      return await wd.ensure(exec.agent, exec.signal)
    } catch {
      // Fall back to defaultDirectory or process.cwd() if session working dir is unavailable.
      if (typeof wd.defaultDirectory === 'string' && wd.defaultDirectory.length > 0) {
        return wd.defaultDirectory
      }
    }
  }
  return process.cwd()
}

function formatTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('')
}

export function inferExtensionFromMime(contentType?: string | null, fallback = 'png'): string {
  if (!contentType) return fallback
  const clean = contentType.split(';')[0]?.trim().toLowerCase() ?? ''
  return EXT_BY_MIME[normalizeAudioMime(clean) ?? clean] ?? fallback
}

const KNOWN_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])

/**
 * Sniffs the true image format from the leading magic bytes of a buffer.
 * Prevents saving JPEG/WebP bytes with a mismatched `.png` extension (e.g. Nano Banana 3 b64_json).
 */
export function sniffImageExtension(buf: Buffer): string | undefined {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg'
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png'
  }
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  if (buf.length >= 6) {
    const sig = buf.toString('ascii', 0, 6)
    if (sig === 'GIF87a' || sig === 'GIF89a') return 'gif'
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'bmp'
  }
  return undefined
}

function looksLikeTextErrorPayload(head: Buffer): string | undefined {
  const sample = head.toString('utf8', 0, Math.min(head.length, 256)).trimStart()
  if (/^<!doctype\s+html/i.test(sample) || /^<html\b/i.test(sample)) {
    return '响应内容为 HTML 网页而非媒体文件'
  }
  if (/^<\?xml\b/i.test(sample) || /^<error\b/i.test(sample)) {
    return '响应内容为 XML 错误体而非媒体文件'
  }
  if (sample.startsWith('{') || sample.startsWith('[')) {
    return '响应内容为 JSON 文本而非媒体文件'
  }
  return undefined
}

/**
 * Validates that a downloaded/decoded image buffer is a non-empty, structurally intact
 * PNG/JPEG/WebP/GIF/BMP rather than an HTTP 200 HTML/JSON error page or truncated stub.
 */
export function validateImageBuffer(
  buf: Buffer,
  contentType?: string | null,
): { ext: string; mime: string } {
  if (!buf || buf.byteLength === 0) {
    throw new Error('图像内容为空（0 字节）。')
  }
  const ctLower = (contentType || '').split(';')[0]?.trim().toLowerCase() ?? ''
  const textErr = looksLikeTextErrorPayload(buf)
  if (textErr) {
    throw new Error(`图像校验失败：${textErr}。`)
  }
  if (ctLower === 'text/html' || ctLower === 'application/json' || ctLower === 'application/xml' || ctLower === 'text/plain') {
    throw new Error(`图像校验失败：响应 Content-Type 为 ${ctLower}，不是有效图片。`)
  }

  const ext = sniffImageExtension(buf)
  if (!ext) {
    throw new Error(`图像校验失败：无法识别有效的图片文件头（共 ${buf.byteLength} 字节）。`)
  }

  if (ext === 'png') {
    if (buf.byteLength < 45 || buf.toString('ascii', 12, 16) !== 'IHDR') {
      throw new Error('图像校验失败：PNG 文件结构不完整或被截断（缺少有效的 IHDR）。')
    }
    const ihdrLen = buf.readUInt32BE(8)
    if (ihdrLen !== 13 || buf.readUInt32BE(16) === 0 || buf.readUInt32BE(20) === 0) {
      throw new Error('图像校验失败：PNG 文件 IHDR 尺寸信息非法。')
    }
    let offset = 8
    let hasIdat = false
    let hasIend = false
    let chunkCount = 0
    while (offset + 12 <= buf.byteLength && chunkCount < 4096) {
      const chunkLen = buf.readUInt32BE(offset)
      const chunkType = buf.toString('ascii', offset + 4, offset + 8)
      const nextOffset = offset + 12 + chunkLen
      if (!/^[A-Za-z]{4}$/.test(chunkType) || nextOffset > buf.byteLength) {
        throw new Error(`图像校验失败：PNG 数据块 (${chunkType}) 被截断或长度越界。`)
      }
      if (chunkType === 'IDAT' && chunkLen > 0) {
        hasIdat = true
      } else if (chunkType === 'IEND') {
        if (chunkLen !== 0) {
          throw new Error('图像校验失败：PNG IEND 块长度非法。')
        }
        hasIend = true
        break
      }
      offset = nextOffset
      chunkCount++
    }
    if (!hasIdat || !hasIend) {
      throw new Error(
        `图像校验失败：PNG 文件结构不完整（IDAT=${hasIdat}, IEND=${hasIend}，缺少有效图像数据或被截断）。`,
      )
    }
    return { ext: 'png', mime: 'image/png' }
  }

  if (ext === 'jpg') {
    if (buf.byteLength < 32 || !buf.includes(Buffer.from([0xff, 0xd9]))) {
      throw new Error('图像校验失败：JPEG 文件结构不完整或被截断（缺少 EOI 结束标记）。')
    }
    return { ext: 'jpg', mime: 'image/jpeg' }
  }

  if (ext === 'webp') {
    if (buf.byteLength < 20) {
      throw new Error('图像校验失败：WebP 文件被截断。')
    }
    const riffSize = buf.readUInt32LE(4)
    const chunkTag = buf.toString('ascii', 12, 16)
    if (
      riffSize < 12 ||
      riffSize + 8 > buf.byteLength ||
      (chunkTag !== 'VP8 ' && chunkTag !== 'VP8L' && chunkTag !== 'VP8X')
    ) {
      throw new Error('图像校验失败：WebP 容器结构不完整或被截断。')
    }
    return { ext: 'webp', mime: 'image/webp' }
  }

  if (ext === 'gif') {
    if (buf.byteLength < 14 || buf.readUInt16LE(6) === 0 || buf.readUInt16LE(8) === 0) {
      throw new Error('图像校验失败：GIF 文件结构不完整。')
    }
    return { ext: 'gif', mime: 'image/gif' }
  }

  // bmp
  if (buf.byteLength < 26 || buf.readInt32LE(18) === 0 || buf.readInt32LE(22) === 0) {
    throw new Error('图像校验失败：BMP 文件结构不完整。')
  }
  return { ext: 'bmp', mime: 'image/bmp' }
}

type VideoExtension = 'mp4' | 'mov' | 'webm'

/**
 * Validates a streamed video file on disk (MP4/MOV ISO BMFF or WebM/Matroska) without loading it into RAM.
 * - Rejects HTML/JSON/XML error pages, empty files, 12-byte `ftyp` stubs, and truncated boxes.
 * - Supports MP4 files whose `moov` atom appears either at the beginning OR at the tail after `mdat`.
 */
export async function validateVideoFile(
  filePath: string,
  contentType?: string | null,
): Promise<{ ext: VideoExtension; byteSize: number }> {
  const info = await stat(filePath)
  const totalSize = info.size
  if (totalSize < 64) {
    throw new Error(`视频文件校验失败：文件过小（${totalSize} 字节），内容无效或被截断。`)
  }

  const ctLower = (contentType || '').split(';')[0]?.trim().toLowerCase() ?? ''
  if (ctLower === 'text/html' || ctLower === 'application/json' || ctLower === 'application/xml' || ctLower === 'text/plain') {
    throw new Error(`视频文件校验失败：响应 Content-Type 为 ${ctLower}，不是有效视频流。`)
  }

  const fh = await open(filePath, 'r')
  try {
    const headLen = Math.min(totalSize, 4096)
    const head = Buffer.alloc(headLen)
    await fh.read(head, 0, headLen, 0)

    const textErr = looksLikeTextErrorPayload(head)
    if (textErr) {
      throw new Error(`视频文件校验失败：${textErr}。`)
    }

    // 1. WebM / Matroska EBML header (1A 45 DF A3)
    if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) {
      const hasDocType = head.includes(Buffer.from('webm')) || head.includes(Buffer.from('matroska'))
      const hasSegment = head.includes(Buffer.from([0x18, 0x53, 0x80, 0x67]))
      if (!hasDocType || !hasSegment) {
        throw new Error('视频文件校验失败：WebM 容器头不完整（缺少 DocType 或 Segment）。')
      }
      return { ext: 'webm', byteSize: totalSize }
    }

    // 2. MP4 / MOV (ISO BMFF): walk top-level boxes verifying `ftyp` + `moov` (head or tail) + non-empty `mdat` & no truncated box
    let offset = 0
    let hasFtyp = false
    let ext: VideoExtension = 'mp4'
    let hasMoov = false
    let hasMdat = false
    let boxCount = 0
    const headerBuf = Buffer.alloc(16)

    while (offset + 8 <= totalSize && boxCount < 256) {
      const readLen = Math.min(16, totalSize - offset)
      await fh.read(headerBuf, 0, readLen, offset)
      const size32 = headerBuf.readUInt32BE(0)
      const boxType = headerBuf.toString('ascii', 4, 8)
      if (!/^[\x20-\x7e]{4}$/.test(boxType)) {
        break
      }

      let boxSize: number
      let headerSize = 8
      if (size32 === 0) {
        boxSize = totalSize - offset
      } else if (size32 === 1) {
        headerSize = 16
        if (readLen < 16) {
          throw new Error('视频文件校验失败：MP4 64-bit 扩展 box 头被截断。')
        }
        const bigSize = headerBuf.readBigUInt64BE(8)
        if (bigSize < 16n || bigSize > BigInt(totalSize - offset)) {
          throw new Error(`视频文件校验失败：MP4 box (${boxType}) 大小越界或下载被截断。`)
        }
        boxSize = Number(bigSize)
      } else {
        if (size32 < 8) {
          throw new Error(`视频文件校验失败：MP4 box (${boxType}) 长度非法 (${size32})。`)
        }
        if (offset + size32 > totalSize) {
          throw new Error(`视频文件校验失败：MP4 box (${boxType}) 声明 ${size32} 字节，超出文件实际大小（下载被截断）。`)
        }
        boxSize = size32
      }

      if (offset === 0 && boxType === 'ftyp' && boxSize >= 16) {
        hasFtyp = true
        // Only the major brand identifies QuickTime. Compatible brands can include qt too.
        if (boxSize >= headerSize + 8 && head.toString('latin1', headerSize, headerSize + 4) === 'qt  ') {
          ext = 'mov'
        }
      }
      if (boxType === 'moov' && boxSize >= 16) {
        hasMoov = true
      }
      if (boxType === 'mdat' && boxSize > headerSize) {
        hasMdat = true
      }

      offset += boxSize
      boxCount++
    }

    if (!hasFtyp || !hasMoov || !hasMdat) {
      throw new Error(
        `视频文件校验失败：不是结构完整的 MP4 容器（ftyp=${hasFtyp}, moov=${hasMoov}, mdat=${hasMdat}，缺少有效媒体数据或文件被截断）。`,
      )
    }

    return { ext, byteSize: totalSize }
  } finally {
    await fh.close()
  }
}

function isEquivalentExt(existingDotExt: string, cleanDetectedExt: string): boolean {
  const a = existingDotExt.toLowerCase().replace(/^\.+/, '')
  const b = cleanDetectedExt.toLowerCase().replace(/^\.+/, '')
  if (a === b) return true
  if ((a === 'jpg' || a === 'jpeg') && (b === 'jpg' || b === 'jpeg')) return true
  return false
}

/**
 * Computes a safe target file path for saving generated media and ensures parent directories exist.
 */
export async function prepareOutputFilePath(options: {
  workspaceDir: string
  defaultOutputDir: string
  requestedPath?: string
  prefix: string
  ext: string
  /** If provided and requestedPath has a mismatched image extension, rewrite it to match real magic bytes. */
  enforceDetectedImageExt?: string
}): Promise<string> {
  const { workspaceDir, defaultOutputDir, requestedPath, prefix, enforceDetectedImageExt } = options
  const cleanExt = (enforceDetectedImageExt || options.ext).replace(/^\.+/, '') || 'bin'

  let targetPath: string
  if (requestedPath && requestedPath.trim().length > 0) {
    const raw = requestedPath.trim()
    if (raw.includes('\0')) {
      throw new Error('输出文件路径包含非法空字符。')
    }
    targetPath = isAbsolute(raw) ? normalize(raw) : resolve(workspaceDir, raw)
    const existingExt = extname(targetPath).toLowerCase()
    if (!existingExt) {
      targetPath = `${targetPath}.${cleanExt}`
    } else if (
      enforceDetectedImageExt &&
      KNOWN_IMAGE_EXTS.has(existingExt) &&
      !isEquivalentExt(existingExt, enforceDetectedImageExt)
    ) {
      targetPath = `${targetPath.slice(0, -existingExt.length)}.${enforceDetectedImageExt}`
    }
  } else {
    const suffix = randomBytes(2).toString('hex')
    const fileName = `${prefix}-${formatTimestamp()}-${suffix}.${cleanExt}`
    targetPath = resolve(workspaceDir, defaultOutputDir, fileName)
  }

  await mkdir(dirname(targetPath), { recursive: true })
  return targetPath
}

export async function saveBufferToFile(filePath: string, data: Buffer): Promise<number> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${randomBytes(4).toString('hex')}`
  try {
    await writeFile(tmpPath, data)
    await rename(tmpPath, filePath)
    return data.byteLength
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

export async function streamBodyToFile(
  filePath: string,
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp-${randomBytes(4).toString('hex')}`
  try {
    const nodeReadable = Readable.fromWeb(body as unknown as WebReadableStream)
    const fileStream = createWriteStream(tmpPath)
    await pipeline(nodeReadable, fileStream, { signal })
    await rename(tmpPath, filePath)
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

/**
 * Streams a video HTTP response to an isolated sibling temp file, validates container structure
 * (`ftyp` + `moov` or WebM EBML), and atomically moves it to the final path (protecting existing files on failure).
 */
export async function streamBodyToValidatedVideoFile(options: {
  finalPath: string
  body: ReadableStream<Uint8Array>
  contentType?: string | null
  signal?: AbortSignal
}): Promise<{ filePath: string; byteSize: number; ext: VideoExtension }> {
  const { finalPath, body, contentType, signal } = options
  await mkdir(dirname(finalPath), { recursive: true })
  const tmpPath = `${finalPath}.tmp-${randomBytes(4).toString('hex')}`
  try {
    const nodeReadable = Readable.fromWeb(body as unknown as WebReadableStream)
    const fileStream = createWriteStream(tmpPath)
    await pipeline(nodeReadable, fileStream, { signal })
    const validated = await validateVideoFile(tmpPath, contentType)

    // Align final extension if detected container differs (e.g. webm saved under .mp4 default)
    let resolvedFinalPath = finalPath
    const currentExt = extname(finalPath).toLowerCase()
    if (
      (currentExt === '.mp4' || currentExt === '.mov' || currentExt === '.webm') &&
      currentExt !== `.${validated.ext}`
    ) {
      resolvedFinalPath = `${finalPath.slice(0, -currentExt.length)}.${validated.ext}`
    }

    await rename(tmpPath, resolvedFinalPath)
    return {
      filePath: resolvedFinalPath,
      byteSize: validated.byteSize,
      ext: validated.ext,
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    throw err
  }
}

/**
 * Converts a local image path (relative to workspaceDir or absolute) into a Base64 Data URI,
 * while passing existing `http://`, `https://`, or `data:` URIs straight through.
 */
export async function resolveImageReference(
  workspaceDir: string,
  pathOrUrl: string,
): Promise<string> {
  const trimmed = pathOrUrl.trim()
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('data:')
  ) {
    return trimmed
  }
  const absPath = isAbsolute(trimmed) ? normalize(trimmed) : resolve(workspaceDir, trimmed)
  const buf = await readFile(absPath)
  const sniffed = sniffImageExtension(buf)
  const ext = sniffed ? `.${sniffed}` : extname(absPath).toLowerCase()
  const mime = MIME_BY_EXT[ext] ?? 'image/png'
  return `data:${mime};base64,${buf.toString('base64')}`
}
