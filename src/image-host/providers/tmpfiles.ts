import { randomBytes } from 'node:crypto'
import { inferExtensionFromMime } from '../../storage.js'
import {
  HostAdapterError,
  type HostAdapter,
  type HostObject,
  type HostUploadPayload,
} from '../types.js'

const TMPFILES_UPLOAD_URL = 'https://tmpfiles.org/api/v1/upload'
const TMPFILES_TIMEOUT_MS = 45_000
const TMPFILES_MAX_BYTES = 50 * 1024 * 1024
const TMPFILES_USER_AGENT = 'LYRouter-DSH-Studio/0.2.1'

function validateTmpfilesBaseUrl(rawUrl: unknown): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_MISSING_URL',
      message: 'tmpfiles.org 返回数据中缺少有效的 data.url 字段，已停止提交模型。',
    })
  }
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_INVALID_URL',
      message: 'tmpfiles.org 返回了无法解析的链接，已停止提交模型。',
    })
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_INVALID_SCHEME',
      message: 'tmpfiles.org 返回了非 HTTP(S) 协议链接，已拒绝使用。',
    })
  }
  if (parsed.username || parsed.password) {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_AUTH_IN_URL',
      message: 'tmpfiles.org 返回链接包含异常账号信息，已拒绝使用。',
    })
  }
  if (parsed.hostname.toLowerCase() !== 'tmpfiles.org') {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_HOST_MISMATCH',
      message: `tmpfiles.org 返回了跨站域名（${parsed.hostname}），已拒绝使用。`,
    })
  }
  if (parsed.port !== '' && parsed.port !== '443' && parsed.port !== '80') {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_NON_STANDARD_PORT',
      message: 'tmpfiles.org 返回链接包含非标准端口，已拒绝使用。',
    })
  }
  if (
    !parsed.pathname ||
    parsed.pathname === '/' ||
    parsed.pathname.includes('..') ||
    parsed.pathname.includes('\\')
  ) {
    throw new HostAdapterError({
      provider: 'free-temp',
      stage: 'upload',
      errorCode: 'TMPFILES_INVALID_PATH',
      message: 'tmpfiles.org 返回了异常下载路径，已拒绝使用。',
    })
  }

  return parsed
}

/**
 * Strictly validates and normalizes `data.url` returned by `tmpfiles.org`.
 * - Hostname MUST be exactly `tmpfiles.org` (no subdomains, no credentials, standard port only).
 * - Upgrades to `https:` and ensures `/dl/` prefix when normalizing a direct download path.
 * - Rejects traversal, query/hash injection, or cross-site URLs.
 */
export function validateAndNormalizeTmpfilesUrl(rawUrl: unknown): string {
  const parsed = validateTmpfilesBaseUrl(rawUrl)
  const normalizedPath = parsed.pathname.startsWith('/dl/')
    ? parsed.pathname
    : `/dl${parsed.pathname.startsWith('/') ? '' : '/'}${parsed.pathname}`

  return `https://tmpfiles.org${normalizedPath}`
}

/**
 * Extracts the real time-signed direct download link (`https://tmpfiles.org/dl/<token>/<id>/<name>`)
 * from a `tmpfiles.org` viewer page HTML.
 * Since tmpfiles.org redirects unsigned `/dl/<id>/<name>` requests (HTTP 302) back to the HTML viewer,
 * resolving the same-origin signed `/dl/<token>/...` link is required for clean HTTP 200 binary reads.
 */
export function extractTmpfilesSignedDownloadUrl(viewerHtml: string, viewerUrl: string): string {
  const viewer = validateTmpfilesBaseUrl(viewerUrl)
  const escapedPath = viewer.pathname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  // 1. Absolute same-origin link: https://tmpfiles.org/dl/<token><exactPathname>
  const absRe = new RegExp(
    `https?:\\/\\/tmpfiles\\.org\\/dl\\/([A-Za-z0-9._-]{4,128})${escapedPath}(?=[\\s"'<>]|$)`,
    'i',
  )
  const absMatch = absRe.exec(viewerHtml)
  if (absMatch?.[0]) {
    return validateAndNormalizeTmpfilesUrl(absMatch[0])
  }

  // 2. Relative same-origin link: href="/dl/<token><exactPathname>"
  const relRe = new RegExp(
    `["'](\\/dl\\/[A-Za-z0-9._-]{4,128}${escapedPath})["']`,
    'i',
  )
  const relMatch = relRe.exec(viewerHtml)
  if (relMatch?.[1]) {
    return validateAndNormalizeTmpfilesUrl(`https://tmpfiles.org${relMatch[1]}`)
  }

  throw new HostAdapterError({
    provider: 'free-temp',
    stage: 'upload',
    errorCode: 'TMPFILES_SIGNED_URL_MISSING',
    message:
      'tmpfiles.org 预览页未包含有效的签名直链 (/dl/<token>/...)，无法确保上游模型直接读取文件。已停止，请改用自有对象存储（OSS / COS / S3 / R2）。',
  })
}

/**
 * Single fixed free temporary hosting adapter (`tmpfiles.org` ONLY).
 * - No multi-site failover, no retention promises, no redirects, no LYRouter credentials or cookies.
 * - Supports image, audio, and video (up to 50 MB), strictly gated by per-upload user consent.
 */
export function createTmpfilesAdapter(): HostAdapter {
  return {
    id: 'free-temp',
    capabilities: {
      media: ['image', 'audio', 'video'],
      read: ['public'],
      canDelete: false,
      maxBytes: TMPFILES_MAX_BYTES,
      requiresPerUseConsent: true,
    },
    async upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject> {
      if (file.bytes.byteLength > TMPFILES_MAX_BYTES) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_FILE_TOO_LARGE',
          message: `文件体积超过 tmpfiles.org 单文件限制（50 MB），请改用自有对象存储。`,
        })
      }

      const fallbackExt = file.kind === 'video' ? 'mp4' : file.kind === 'audio' ? 'mp3' : 'png'
      const ext = inferExtensionFromMime(file.mime, fallbackExt)
      const randomFileName = `ref-${randomBytes(8).toString('hex')}.${ext}`
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), randomFileName)

      const timeoutSig = AbortSignal.timeout(TMPFILES_TIMEOUT_MS)
      const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig

      let res: Response
      try {
        res = await fetch(TMPFILES_UPLOAD_URL, {
          method: 'POST',
          headers: { 'User-Agent': TMPFILES_USER_AGENT },
          body: form,
          redirect: 'manual',
          signal: combinedSig,
        })
      } catch (err) {
        if (signal?.aborted) {
          throw new HostAdapterError({
            provider: 'free-temp',
            stage: 'upload',
            errorCode: 'UPLOAD_ABORTED',
            message: '用户已取消上传。',
          })
        }
        const isTimeout =
          (err instanceof Error && (err.name === 'TimeoutError' || /timeout|timed out/i.test(err.message))) ||
          timeoutSig.aborted
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: isTimeout ? 'TMPFILES_TIMEOUT' : 'TMPFILES_NETWORK_ERROR',
          message: isTimeout
            ? 'tmpfiles.org 响应超时：本次上传结果未知，第三方可能已接收文件。已停止，未自动切换其他服务。'
            : `tmpfiles.org 网络请求失败（${err instanceof Error ? err.message : String(err)}）。已停止，未自动切换其他服务。`,
        })
      }

      if (res.status >= 300 && res.status < 400) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_REDIRECT_REJECTED',
          httpStatus: res.status,
          message: `tmpfiles.org 返回了重定向 (HTTP ${res.status})，为防止跨站转发已拒绝并停止上传。`,
        })
      }

      const ct = (res.headers.get('content-type') || '').toLowerCase()
      const text = await res.text().catch(() => '')

      if (!res.ok) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: `HTTP_${res.status}`,
          httpStatus: res.status,
          message: `tmpfiles.org 上传失败 (HTTP ${res.status})。已停止，未自动切换其他服务。`,
        })
      }

      if (ct.includes('text/html') || /^\s*<!doctype\s+html|^\s*<html/i.test(text)) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_HTML_RESPONSE',
          httpStatus: res.status,
          message: 'tmpfiles.org 返回了网页内容而非预期 JSON 响应，已停止提交模型。',
        })
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_INVALID_JSON',
          httpStatus: res.status,
          message: 'tmpfiles.org 返回了异常 JSON 格式，已停止提交模型。',
        })
      }

      const dataObj =
        parsed && typeof parsed === 'object' && 'data' in parsed
          ? (parsed as { data?: { url?: unknown } }).data
          : undefined
      const validatedReturnedUrl = validateTmpfilesBaseUrl(dataObj?.url)

      // If tmpfiles.org already returned a direct `/dl/...` link, use it directly.
      if (validatedReturnedUrl.pathname.startsWith('/dl/')) {
        return { kind: 'link', url: `https://tmpfiles.org${validatedReturnedUrl.pathname}` }
      }

      // Otherwise resolve the same-origin signed download URL (`https://tmpfiles.org/dl/<token>/<id>/<name>`)
      // from the viewer page (zero redirects, zero cookies, zero LYRouter credentials).
      const viewerUrl = `https://tmpfiles.org${validatedReturnedUrl.pathname}`
      let viewerRes: Response
      try {
        viewerRes = await fetch(viewerUrl, {
          method: 'GET',
          headers: { 'User-Agent': TMPFILES_USER_AGENT },
          redirect: 'manual',
          signal: combinedSig,
        })
      } catch (err) {
        if (signal?.aborted) {
          throw new HostAdapterError({
            provider: 'free-temp',
            stage: 'upload',
            errorCode: 'UPLOAD_ABORTED',
            message: '用户已取消上传。',
          })
        }
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_VIEWER_NETWORK_ERROR',
          message: `文件已上传到 tmpfiles.org，但获取签名直链失败（${err instanceof Error ? err.message : String(err)}）。已停止，未自动切换其他服务。`,
        })
      }

      if (viewerRes.status >= 300 && viewerRes.status < 400) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: 'TMPFILES_REDIRECT_REJECTED',
          httpStatus: viewerRes.status,
          message: `tmpfiles.org 预览页返回了重定向 (HTTP ${viewerRes.status})，为防止跨站转发已拒绝并停止提交。`,
        })
      }
      if (!viewerRes.ok) {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'upload',
          errorCode: `TMPFILES_VIEWER_HTTP_${viewerRes.status}`,
          httpStatus: viewerRes.status,
          message: `tmpfiles.org 获取签名直链失败 (HTTP ${viewerRes.status})。已停止，未自动切换其他服务。`,
        })
      }

      const viewerHtml = await viewerRes.text().catch(() => '')
      const signedDirectUrl = extractTmpfilesSignedDownloadUrl(viewerHtml, viewerUrl)
      return { kind: 'link', url: signedDirectUrl }
    },
    async getReadUrl(item: HostObject) {
      if (item.kind !== 'link') {
        throw new HostAdapterError({
          provider: 'free-temp',
          stage: 'sign',
          errorCode: 'TMPFILES_UNEXPECTED_OBJECT',
          message: 'tmpfiles.org 对象类型异常。',
        })
      }
      return {
        url: item.url,
        allowedReadHosts: ['tmpfiles.org'],
      }
    },
  }
}
