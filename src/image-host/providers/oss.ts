import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { ImageHostConfig } from '../../config.js'
import { inferExtensionFromMime } from '../../storage.js'
import { normalizeOssRegion } from '../config.js'
import {
  HostAdapterError,
  type HostAdapter,
  type HostObject,
  type HostUploadPayload,
} from '../types.js'

const OSS_UPLOAD_TIMEOUT_MS = 45_000

function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex')
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest()
}

/** RFC 3986 URI encoding required by Alibaba Cloud OSS V4 signature spec. */
export function ossUriEncode(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

export function encodeOssObjectKey(key: string): string {
  return key
    .split('/')
    .map(seg => ossUriEncode(seg))
    .join('/')
}

function asciiCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function formatUtcAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate, dateStamp: amzDate.slice(0, 8) }
}

function deriveOssV4SigningKey(secretKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmacSha256(`aliyun_v4${secretKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, 'oss')
  return hmacSha256(kService, 'aliyun_v4_request')
}

/**
 * Shared OSS V4 CanonicalRequest builder for both Header Auth (PUT/DELETE) and Presigned URL (GET).
 * Ensures the 5th section (`AdditionalHeaders`) and outgoing `AdditionalHeaders` / `x-oss-additional-headers`
 * always come from the exact same header set (`['host']`).
 */
export function buildOssV4CanonicalRequest(options: {
  method: 'PUT' | 'GET' | 'DELETE'
  bucket: string
  objectKey: string
  queryPairs?: Array<[string, string]>
  canonicalHeaders: Array<[string, string]>
  additionalHeaders: readonly string[]
}): {
  canonicalRequest: string
  canonicalQuery: string
  additionalHeadersValue: string
  encodedKey: string
} {
  const encodedKey = encodeOssObjectKey(options.objectKey)
  const canonicalUri = `/${ossUriEncode(options.bucket)}/${encodedKey}`

  const encodedQueryPairs = (options.queryPairs ?? [])
    .map(([k, v]): [string, string] => [ossUriEncode(k), ossUriEncode(v)])
    .sort((a, b) => asciiCompare(a[0], b[0]) || asciiCompare(a[1], b[1]))
  const canonicalQuery = encodedQueryPairs.map(([k, v]) => `${k}=${v}`).join('&')

  const sortedHeaders = options.canonicalHeaders
    .map(([k, v]): [string, string] => [k.trim().toLowerCase(), v.trim()])
    .sort((a, b) => asciiCompare(a[0], b[0]))
  const canonicalHeadersBlock = `${sortedHeaders.map(([k, v]) => `${k}:${v}`).join('\n')}\n`

  const additionalHeadersValue = Array.from(
    new Set(options.additionalHeaders.map(h => h.trim().toLowerCase()).filter(Boolean)),
  )
    .sort(asciiCompare)
    .join(';')

  // 6 parts joined by `\n`; canonicalHeadersBlock ends with `\n`, producing the required blank line before part 5.
  const canonicalRequest = [
    options.method,
    canonicalUri,
    canonicalQuery,
    canonicalHeadersBlock,
    additionalHeadersValue,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  return {
    canonicalRequest,
    canonicalQuery,
    additionalHeadersValue,
    encodedKey,
  }
}

/**
 * Pure OSS V4 Header-Auth signer (PUT / DELETE) with explicit `AdditionalHeaders=host`.
 */
export function signOssV4HeaderRequest(options: {
  method: 'PUT' | 'DELETE'
  bucket: string
  region: string
  targetHost: string
  objectKey: string
  accessKeyId: string
  secretKey: string
  contentType?: string
  now?: Date
}): {
  url: string
  headers: Record<string, string>
  signature: string
  canonicalRequest: string
} {
  const now = options.now ?? new Date()
  const { amzDate, dateStamp } = formatUtcAmzDate(now)
  const scope = `${dateStamp}/${options.region}/oss/aliyun_v4_request`
  const additionalHeaders = ['host'] as const

  const canonicalHeaders: Array<[string, string]> = [
    ['host', options.targetHost],
    ['x-oss-content-sha256', 'UNSIGNED-PAYLOAD'],
    ['x-oss-date', amzDate],
  ]
  if (options.contentType) {
    canonicalHeaders.push(['content-type', options.contentType])
  }

  const { canonicalRequest, additionalHeadersValue, encodedKey } = buildOssV4CanonicalRequest({
    method: options.method,
    bucket: options.bucket,
    objectKey: options.objectKey,
    canonicalHeaders,
    additionalHeaders,
  })

  const stringToSign = [
    'OSS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveOssV4SigningKey(options.secretKey, dateStamp, options.region)
  const signature = hmacSha256(signingKey, stringToSign).toString('hex')

  const headers: Record<string, string> = {
    'x-oss-date': amzDate,
    'x-oss-content-sha256': 'UNSIGNED-PAYLOAD',
    Authorization: `OSS4-HMAC-SHA256 Credential=${options.accessKeyId}/${scope},AdditionalHeaders=${additionalHeadersValue},Signature=${signature}`,
  }
  if (options.contentType) {
    headers['Content-Type'] = options.contentType
  }

  return {
    url: `https://${options.targetHost}/${encodedKey}`,
    headers,
    signature,
    canonicalRequest,
  }
}

/**
 * Pure OSS V4 Query Presigned GET URL signer with explicit `x-oss-additional-headers=host`.
 */
export function signOssV4PresignedGetUrl(options: {
  bucket: string
  region: string
  targetHost: string
  objectKey: string
  accessKeyId: string
  secretKey: string
  ttlSeconds: number
  now?: Date
}): {
  url: string
  expiresAt: number
  signature: string
  canonicalRequest: string
} {
  const clampedTtl = Math.min(86_400, Math.max(60, Math.round(options.ttlSeconds)))
  const now = options.now ?? new Date()
  const { amzDate, dateStamp } = formatUtcAmzDate(now)
  const scope = `${dateStamp}/${options.region}/oss/aliyun_v4_request`
  const additionalHeaders = ['host'] as const

  const queryPairs: Array<[string, string]> = [
    ['x-oss-additional-headers', 'host'],
    ['x-oss-credential', `${options.accessKeyId}/${scope}`],
    ['x-oss-date', amzDate],
    ['x-oss-expires', String(clampedTtl)],
    ['x-oss-signature-version', 'OSS4-HMAC-SHA256'],
  ]

  const { canonicalRequest, canonicalQuery, encodedKey } = buildOssV4CanonicalRequest({
    method: 'GET',
    bucket: options.bucket,
    objectKey: options.objectKey,
    queryPairs,
    canonicalHeaders: [['host', options.targetHost]],
    additionalHeaders,
  })

  const stringToSign = [
    'OSS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n')

  const signingKey = deriveOssV4SigningKey(options.secretKey, dateStamp, options.region)
  const signature = hmacSha256(signingKey, stringToSign).toString('hex')

  return {
    url: `https://${options.targetHost}/${encodedKey}?${canonicalQuery}&x-oss-signature=${signature}`,
    expiresAt: now.getTime() + clampedTtl * 1000,
    signature,
    canonicalRequest,
  }
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml)
  return m?.[1]?.trim() || undefined
}

function withTimeout(callerSignal?: AbortSignal, ms = OSS_UPLOAD_TIMEOUT_MS): AbortSignal {
  const t = AbortSignal.timeout(ms)
  return callerSignal ? AbortSignal.any([callerSignal, t]) : t
}

/**
 * Zero-dependency Alibaba Cloud OSS adapter using official OSS V4 Signature (`OSS4-HMAC-SHA256`).
 * - Default mode: virtual-hosted `https://<bucket>.oss-<region>.aliyuncs.com/<key>`
 * - CNAME mode: `https://<customDomain>/<key>` (NEVER prepends bucket to host or path, while OSS V4 CanonicalURI still uses `/<bucket>/<key>`)
 * - Explicitly declares `AdditionalHeaders=host` / `x-oss-additional-headers=host` matching `CanonicalHeaders`.
 */
export function createOssAdapter(cfg: ImageHostConfig, secretKey?: string): HostAdapter {
  const bucket = cfg.bucket?.trim()
  const region = normalizeOssRegion(cfg.region)
  const accessKeyId = cfg.accessKeyId?.trim()
  const accessMode = cfg.accessMode === 'public' ? 'public' : 'signed-get'

  if (!bucket || !region || !accessKeyId || !secretKey) {
    throw new HostAdapterError({
      provider: 'oss',
      stage: 'config',
      errorCode: 'OSS_CONFIG_INCOMPLETE',
      message: '阿里云 OSS 配置不完整：请填写 Bucket、地域 ID（如 cn-hangzhou）、AccessKey ID 与 AccessKey Secret。',
    })
  }

  let customHost: string | undefined
  if (cfg.customDomain?.trim()) {
    let parsed: URL
    try {
      parsed = new URL(
        /^https?:\/\//i.test(cfg.customDomain.trim())
          ? cfg.customDomain.trim()
          : `https://${cfg.customDomain.trim()}`,
      )
    } catch {
      throw new HostAdapterError({
        provider: 'oss',
        stage: 'config',
        errorCode: 'OSS_INVALID_CNAME',
        message: '阿里云 OSS 自定义域名格式无效，请填写有效的 HTTPS 域名（如 https://media.example.com）。',
      })
    }
    if (parsed.protocol !== 'https:') {
      throw new HostAdapterError({
        provider: 'oss',
        stage: 'config',
        errorCode: 'OSS_CNAME_HTTPS_REQUIRED',
        message: '阿里云 OSS 自定义域名必须使用 https:// 协议。',
      })
    }
    customHost = parsed.host
  }

  const targetHost = customHost ?? `${bucket}.oss-${region}.aliyuncs.com`

  const mapOssError = (
    stage: 'upload' | 'cleanup',
    status: number,
    bodyText: string,
    requestId?: string,
  ): HostAdapterError => {
    const code = extractXmlTag(bodyText, 'Code') || `HTTP_${status}`
    const rawMsg = extractXmlTag(bodyText, 'Message') || bodyText.slice(0, 200)
    const reqId = requestId || extractXmlTag(bodyText, 'RequestId')

    if (code === 'PublicEndpointForbidden' || /PublicEndpointForbidden/i.test(bodyText)) {
      return new HostAdapterError({
        provider: 'oss',
        stage,
        errorCode: 'PublicEndpointForbidden',
        httpStatus: status,
        requestId: reqId,
        message:
          '当前阿里云 OSS 桶受默认公网域名访问限制 (PublicEndpointForbidden，2025-03-20 后新开账号内地默认域名受限)。请在配置中填写已绑定该桶且证书有效的 HTTPS 自定义域名（CNAME），无需更换密钥。',
      })
    }
    if (code === 'SignatureDoesNotMatch') {
      return new HostAdapterError({
        provider: 'oss',
        stage,
        errorCode: 'SignatureDoesNotMatch',
        httpStatus: status,
        requestId: reqId,
        message: '阿里云 OSS 签名不匹配：请检查地域 ID、AccessKey Secret、系统时间及自定义域名是否已正确绑定该桶。',
      })
    }
    if (code === 'NoSuchBucket') {
      return new HostAdapterError({
        provider: 'oss',
        stage,
        errorCode: 'NoSuchBucket',
        httpStatus: status,
        requestId: reqId,
        message: `阿里云 OSS 未找到 Bucket「${bucket}」，请检查桶名与地域 ID（${region}）是否一致。`,
      })
    }
    return new HostAdapterError({
      provider: 'oss',
      stage,
      errorCode: code,
      httpStatus: status,
      requestId: reqId,
      message: `阿里云 OSS ${stage === 'upload' ? '上传' : '清理'}失败 (HTTP ${status}, ${code}): ${rawMsg}`,
    })
  }

  return {
    id: 'oss',
    capabilities: {
      media: ['image', 'audio', 'video'],
      read: ['signed-get', 'public'],
      canDelete: true,
    },
    async upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject> {
      const ext = inferExtensionFromMime(file.mime, file.kind === 'video' ? 'mp4' : file.kind === 'audio' ? 'mp3' : 'png')
      const prefix = (file.keyPrefix || 'lyrouter-ref/v2').replace(/^\/+|\/+$/g, '')
      const key = `${prefix}/${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`
      const { url, headers } = signOssV4HeaderRequest({
        method: 'PUT',
        bucket,
        region,
        targetHost,
        objectKey: key,
        accessKeyId,
        secretKey,
        contentType: file.mime,
      })
      const res = await fetch(url, {
        method: 'PUT',
        headers,
        body: new Uint8Array(file.bytes),
        redirect: 'manual',
        signal: withTimeout(signal),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw mapOssError('upload', res.status, text, res.headers.get('x-oss-request-id') ?? undefined)
      }
      return { kind: 'object', key }
    },
    async getReadUrl(item: HostObject, ttlSeconds: number) {
      if (item.kind !== 'object') {
        return { url: item.url, allowedReadHosts: [targetHost.toLowerCase()] }
      }
      if (accessMode === 'public') {
        return {
          url: `https://${targetHost}/${encodeOssObjectKey(item.key)}`,
          allowedReadHosts: [targetHost.toLowerCase()],
        }
      }
      const signed = signOssV4PresignedGetUrl({
        bucket,
        region,
        targetHost,
        objectKey: item.key,
        accessKeyId,
        secretKey,
        ttlSeconds,
      })
      return {
        url: signed.url,
        expiresAt: signed.expiresAt,
        allowedReadHosts: [targetHost.toLowerCase()],
      }
    },
    async remove(item: HostObject, signal?: AbortSignal): Promise<void> {
      if (item.kind !== 'object') return
      const { url, headers } = signOssV4HeaderRequest({
        method: 'DELETE',
        bucket,
        region,
        targetHost,
        objectKey: item.key,
        accessKeyId,
        secretKey,
      })
      const res = await fetch(url, {
        method: 'DELETE',
        headers,
        redirect: 'manual',
        signal: withTimeout(signal, 15_000),
      })
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '')
        throw mapOssError('cleanup', res.status, text, res.headers.get('x-oss-request-id') ?? undefined)
      }
    },
  }
}
