import { randomBytes } from 'node:crypto'
import type { ImageHostConfig } from '../../config.js'
import { inferExtensionFromMime } from '../../storage.js'
import {
  HostAdapterError,
  type HostAdapter,
  type HostObject,
  type HostUploadPayload,
} from '../types.js'

const WEBHOOK_TIMEOUT_MS = 30_000

function getByDotPath(obj: unknown, dotPath: string): string | undefined {
  let cur: unknown = obj
  for (const part of dotPath.split('.')) {
    if (!cur || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === 'string' && /^https?:\/\//i.test(cur.trim()) ? cur.trim() : undefined
}

function extractExplicitWebhookUrl(parsed: unknown, responseUrlPath?: string): string | undefined {
  if (responseUrlPath) {
    return getByDotPath(parsed, responseUrlPath)
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const rec = parsed as Record<string, unknown>
  for (const k of ['url', 'download_url', 'public_url', 'image_url']) {
    if (typeof rec[k] === 'string' && /^https?:\/\//i.test((rec[k] as string).trim())) {
      return (rec[k] as string).trim()
    }
  }
  if (rec.data && typeof rec.data === 'object') {
    const d = rec.data as Record<string, unknown>
    for (const k of ['url', 'download_url', 'public_url', 'image_url']) {
      if (typeof d[k] === 'string' && /^https?:\/\//i.test((d[k] as string).trim())) {
        return (d[k] as string).trim()
      }
    }
  }
  return undefined
}

/**
 * Explicit custom Multipart Webhook adapter.
 * NEVER accepts unknown/removed provider IDs; validates returned download URL hostname.
 */
export function createWebhookAdapter(cfg: ImageHostConfig, secretToken?: string): HostAdapter {
  const endpoint = cfg.endpoint?.trim()
  if (!endpoint) {
    throw new HostAdapterError({
      provider: 'webhook',
      stage: 'config',
      errorCode: 'WEBHOOK_CONFIG_INCOMPLETE',
      message: '自定义 Webhook 缺少上传接口 URL (endpoint)。',
    })
  }
  let endpointUrl: URL
  try {
    endpointUrl = new URL(endpoint)
  } catch {
    throw new HostAdapterError({
      provider: 'webhook',
      stage: 'config',
      errorCode: 'WEBHOOK_INVALID_ENDPOINT',
      message: '自定义 Webhook 接口 URL 格式无效。',
    })
  }
  if (endpointUrl.protocol !== 'https:' && endpointUrl.protocol !== 'http:') {
    throw new HostAdapterError({
      provider: 'webhook',
      stage: 'config',
      errorCode: 'WEBHOOK_INVALID_SCHEME',
      message: '自定义 Webhook 接口仅支持 http:// 或 https:// 协议。',
    })
  }

  const allowedHosts = new Set<string>([
    endpointUrl.hostname.toLowerCase(),
    ...(cfg.allowedDownloadHosts ?? []).map(h => h.toLowerCase()),
  ])

  return {
    id: 'webhook',
    capabilities: {
      media: ['image', 'audio', 'video'],
      read: ['public'],
      canDelete: false,
    },
    async upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject> {
      const ext = inferExtensionFromMime(file.mime, file.kind === 'video' ? 'mp4' : file.kind === 'audio' ? 'mp3' : 'png')
      const randomName = `asset-${randomBytes(6).toString('hex')}.${ext}`
      const form = new FormData()
      form.append(
        cfg.fileFieldName || 'file',
        new Blob([new Uint8Array(file.bytes)], { type: file.mime }),
        randomName,
      )

      const headers: Record<string, string> = { Accept: 'application/json' }
      if (secretToken) {
        const headerName = cfg.authHeaderName || 'Authorization'
        const prefix = cfg.authHeaderPrefix ?? 'Bearer '
        headers[headerName] = `${prefix}${secretToken}`
      }

      const timeoutSig = AbortSignal.timeout(WEBHOOK_TIMEOUT_MS)
      const combinedSig = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: form,
        redirect: 'manual',
        signal: combinedSig,
      })
      const text = await res.text().catch(() => '')
      if (!res.ok) {
        throw new HostAdapterError({
          provider: 'webhook',
          stage: 'upload',
          errorCode: `HTTP_${res.status}`,
          httpStatus: res.status,
          message: `自定义 Webhook 上传失败 (HTTP ${res.status}): ${text.slice(0, 180)}`,
        })
      }

      let extractedUrl: string | undefined
      if (/^https?:\/\/\S+$/i.test(text.trim())) {
        extractedUrl = text.trim()
      } else {
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          throw new HostAdapterError({
            provider: 'webhook',
            stage: 'upload',
            errorCode: 'WEBHOOK_INVALID_JSON',
            httpStatus: res.status,
            message: '自定义 Webhook 返回内容不是有效的 JSON 或公网 URL。',
          })
        }
        extractedUrl = extractExplicitWebhookUrl(parsed, cfg.responseUrlPath)
      }

      if (!extractedUrl) {
        throw new HostAdapterError({
          provider: 'webhook',
          stage: 'upload',
          errorCode: 'WEBHOOK_MISSING_URL',
          httpStatus: res.status,
          message: '自定义 Webhook 返回 JSON 中未找到公网链接（请检查「响应 JSON URL 路径」配置）。',
        })
      }

      let parsedDownload: URL
      try {
        parsedDownload = new URL(extractedUrl)
      } catch {
        throw new HostAdapterError({
          provider: 'webhook',
          stage: 'upload',
          errorCode: 'WEBHOOK_INVALID_DOWNLOAD_URL',
          message: '自定义 Webhook 返回的下载链接格式无效。',
        })
      }

      const dlHost = parsedDownload.hostname.toLowerCase()
      if (!allowedHosts.has(dlHost)) {
        throw new HostAdapterError({
          provider: 'webhook',
          stage: 'upload',
          errorCode: 'WEBHOOK_DOWNLOAD_HOST_NOT_ALLOWED',
          message: `自定义 Webhook 返回的下载域名（${dlHost}）未在允许列表中。若你的服务使用独立 CDN 域名，请在配置中明确填写「允许的下载域名」。`,
        })
      }

      return { kind: 'link', url: parsedDownload.toString() }
    },
    async getReadUrl(item: HostObject) {
      if (item.kind !== 'link') {
        throw new HostAdapterError({
          provider: 'webhook',
          stage: 'sign',
          errorCode: 'WEBHOOK_UNEXPECTED_OBJECT',
          message: 'Webhook 返回对象类型异常。',
        })
      }
      return {
        url: item.url,
        allowedReadHosts: Array.from(allowedHosts),
      }
    },
  }
}
