import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { ImageHostConfig } from '../../config.js'
import { inferExtensionFromMime } from '../../storage.js'
import {
  HostAdapterError,
  type HostAdapter,
  type HostObject,
  type HostUploadPayload,
} from '../types.js'

const S3_UPLOAD_TIMEOUT_MS = 45_000

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

function encodeKeyPath(key: string): string {
  return key
    .split('/')
    .map(seg => encodeURIComponent(seg))
    .join('/')
}

function withTimeout(callerSignal?: AbortSignal, ms = S3_UPLOAD_TIMEOUT_MS): AbortSignal {
  const t = AbortSignal.timeout(ms)
  return callerSignal ? AbortSignal.any([callerSignal, t]) : t
}

/**
 * Zero-dependency AWS S3 & Cloudflare R2 adapter using standard AWS Signature Version 4 (`AWS4-HMAC-SHA256`).
 * - Supports both `virtual-hosted` (default for AWS S3) and `path` (default for Cloudflare R2) addressing styles.
 * - Supports private bucket `signed-get` (SigV4 query presigned GET URL) and explicit `public` custom domain mode.
 */
export function createS3OrR2Adapter(
  providerId: 's3' | 'r2',
  cfg: ImageHostConfig,
  secretKey?: string,
): HostAdapter {
  const bucket = cfg.bucket?.trim()
  const region = cfg.region?.trim() || (providerId === 'r2' ? 'auto' : '')
  const accessKeyId = cfg.accessKeyId?.trim()
  const rawEndpoint = cfg.endpoint?.trim()
  const accessMode = cfg.accessMode === 'public' ? 'public' : 'signed-get'
  const addressingStyle =
    providerId === 'r2' ? 'path' : cfg.addressingStyle === 'path' ? 'path' : 'virtual-hosted'

  if (!rawEndpoint || !bucket || !region || !accessKeyId || !secretKey) {
    throw new HostAdapterError({
      provider: providerId,
      stage: 'config',
      errorCode: 'S3_CONFIG_INCOMPLETE',
      message: `${providerId === 'r2' ? 'Cloudflare R2' : 'S3 兼容存储'} 配置不完整：请填写 Endpoint、Bucket、Region、Access Key ID 与 Secret Access Key。`,
    })
  }

  let parsedEndpoint: URL
  try {
    parsedEndpoint = new URL(/^https?:\/\//i.test(rawEndpoint) ? rawEndpoint : `https://${rawEndpoint}`)
  } catch {
    throw new HostAdapterError({
      provider: providerId,
      stage: 'config',
      errorCode: 'S3_INVALID_ENDPOINT',
      message: 'Endpoint URL 格式无效，请填写以 https:// 开头的有效地址。',
    })
  }

  const basePathPrefix = parsedEndpoint.pathname.replace(/\/+$/, '')

  const buildObjectTarget = (objectKey: string): { host: string; pathname: string; originUrl: string } => {
    const encodedKey = encodeKeyPath(objectKey)
    if (addressingStyle === 'virtual-hosted') {
      const host = parsedEndpoint.host.toLowerCase().startsWith(`${bucket.toLowerCase()}.`)
        ? parsedEndpoint.host
        : `${bucket}.${parsedEndpoint.host}`
      const pathname = `${basePathPrefix}/${encodedKey}`
      return {
        host,
        pathname,
        originUrl: `${parsedEndpoint.protocol}//${host}${pathname}`,
      }
    }
    const pathname = `${basePathPrefix}/${encodeURIComponent(bucket)}/${encodedKey}`
    return {
      host: parsedEndpoint.host,
      pathname,
      originUrl: `${parsedEndpoint.protocol}//${parsedEndpoint.host}${pathname}`,
    }
  }

  const deriveSigningKey = (dateStamp: string): Buffer => {
    const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp)
    const kRegion = hmacSha256(kDate, region)
    const kService = hmacSha256(kRegion, 's3')
    return hmacSha256(kService, 'aws4_request')
  }

  const signHeaderRequest = (
    method: 'PUT' | 'DELETE',
    objectKey: string,
    payloadHash: string,
    contentType?: string,
  ): { url: string; headers: Record<string, string> } => {
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const target = buildObjectTarget(objectKey)

    const headerMap: Array<[string, string]> = []
    if (contentType) headerMap.push(['content-type', contentType])
    headerMap.push(['host', target.host])
    headerMap.push(['x-amz-content-sha256', payloadHash])
    headerMap.push(['x-amz-date', amzDate])
    headerMap.sort((a, b) => a[0].localeCompare(b[0]))

    const canonicalHeaders = `${headerMap.map(([k, v]) => `${k}:${v}`).join('\n')}\n`
    const signedHeaders = headerMap.map(([k]) => k).join(';')
    const canonicalRequest = [
      method,
      target.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n')

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n')

    const signature = hmacSha256(deriveSigningKey(dateStamp), stringToSign).toString('hex')
    const headers: Record<string, string> = {
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    }
    if (contentType) headers['Content-Type'] = contentType
    return { url: target.originUrl, headers }
  }

  const buildPresignedGetUrl = (objectKey: string, ttlSeconds: number): { url: string; expiresAt: number; host: string } => {
    const clampedTtl = Math.min(86_400, Math.max(60, Math.round(ttlSeconds)))
    const now = new Date()
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    const target = buildObjectTarget(objectKey)
    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`

    const queryPairs: Array<[string, string]> = [
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${accessKeyId}/${credentialScope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(clampedTtl)],
      ['X-Amz-SignedHeaders', 'host'],
    ]
    queryPairs.sort((a, b) => a[0].localeCompare(b[0]))

    const canonicalQuery = queryPairs
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&')
    const canonicalHeaders = `host:${target.host}\n`
    const canonicalRequest = [
      'GET',
      target.pathname,
      canonicalQuery,
      canonicalHeaders,
      'host',
      'UNSIGNED-PAYLOAD',
    ].join('\n')

    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n')

    const signature = hmacSha256(deriveSigningKey(dateStamp), stringToSign).toString('hex')
    return {
      url: `${target.originUrl}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      expiresAt: now.getTime() + clampedTtl * 1000,
      host: target.host.toLowerCase(),
    }
  }

  return {
    id: providerId,
    capabilities: {
      media: ['image', 'audio', 'video'],
      read: ['signed-get', 'public'],
      canDelete: true,
    },
    async upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject> {
      const ext = inferExtensionFromMime(file.mime, file.kind === 'video' ? 'mp4' : file.kind === 'audio' ? 'mp3' : 'png')
      const prefix = (file.keyPrefix || 'lyrouter-ref/v2').replace(/^\/+|\/+$/g, '')
      const key = `${prefix}/${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`
      const payloadHash = sha256Hex(file.bytes)
      const { url, headers } = signHeaderRequest('PUT', key, payloadHash, file.mime)
      const res = await fetch(url, {
        method: 'PUT',
        headers,
        body: new Uint8Array(file.bytes),
        redirect: 'manual',
        signal: withTimeout(signal),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new HostAdapterError({
          provider: providerId,
          stage: 'upload',
          errorCode: `HTTP_${res.status}`,
          httpStatus: res.status,
          message: `${providerId === 'r2' ? 'Cloudflare R2' : 'S3'} 上传失败 (HTTP ${res.status}): ${text.slice(0, 200)}`,
        })
      }
      return { kind: 'object', key }
    },
    async getReadUrl(item: HostObject, ttlSeconds: number) {
      if (item.kind !== 'object') {
        return { url: item.url }
      }
      if (accessMode === 'public') {
        if (cfg.customDomain?.trim()) {
          const pubBase = cfg.customDomain.trim().replace(/\/+$/, '')
          const pubUrl = `${pubBase}/${encodeKeyPath(item.key)}`
          let allowedHost: string | undefined
          try {
            allowedHost = new URL(pubUrl).host.toLowerCase()
          } catch {
            allowedHost = undefined
          }
          return {
            url: pubUrl,
            allowedReadHosts: allowedHost ? [allowedHost] : undefined,
          }
        }
        const target = buildObjectTarget(item.key)
        return {
          url: target.originUrl,
          allowedReadHosts: [target.host.toLowerCase()],
        }
      }
      const signed = buildPresignedGetUrl(item.key, ttlSeconds)
      return {
        url: signed.url,
        expiresAt: signed.expiresAt,
        allowedReadHosts: [signed.host],
      }
    },
    async remove(item: HostObject, signal?: AbortSignal): Promise<void> {
      if (item.kind !== 'object') return
      const emptyHash = sha256Hex('')
      const { url, headers } = signHeaderRequest('DELETE', item.key, emptyHash)
      const res = await fetch(url, {
        method: 'DELETE',
        headers,
        redirect: 'manual',
        signal: withTimeout(signal, 15_000),
      })
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '')
        throw new HostAdapterError({
          provider: providerId,
          stage: 'cleanup',
          errorCode: `HTTP_${res.status}`,
          httpStatus: res.status,
          message: `${providerId === 'r2' ? 'Cloudflare R2' : 'S3'} 清理测试对象失败 (HTTP ${res.status}): ${text.slice(0, 160)}`,
        })
      }
    },
  }
}
