import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { ImageHostConfig } from '../../config.js'
import { inferExtensionFromMime } from '../../storage.js'
import {
  HostAdapterError,
  type HostAdapter,
  type HostObject,
  type HostUploadPayload,
} from '../types.js'

const COS_UPLOAD_TIMEOUT_MS = 45_000

function sha1Hex(data: string): string {
  return createHash('sha1').update(data).digest('hex')
}

function hmacSha1Hex(key: string, data: string): string {
  return createHmac('sha1', key).update(data).digest('hex')
}

function cosCamSafeUrlEncode(str: string): string {
  return encodeURIComponent(str)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
}

function encodeCosKey(key: string): string {
  return key
    .split('/')
    .map(seg => cosCamSafeUrlEncode(seg))
    .join('/')
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'i').exec(xml)
  return m?.[1]?.trim() || undefined
}

function withTimeout(callerSignal?: AbortSignal, ms = COS_UPLOAD_TIMEOUT_MS): AbortSignal {
  const t = AbortSignal.timeout(ms)
  return callerSignal ? AbortSignal.any([callerSignal, t]) : t
}

/**
 * Zero-dependency Tencent Cloud COS adapter using official COS XML API Signature (`q-sign-algorithm=sha1`).
 * - Strictly Virtual-Hosted addressing: `https://<BucketName-APPID>.cos.<region>.myqcloud.com/<key>`
 *   (Bucket appears ONLY once in hostname, NEVER in path; fully compatible with post-2024 COS buckets).
 * - Supports private bucket `signed-get` (query presigned GET URL) and explicit `public` mode.
 */
export function createCosAdapter(cfg: ImageHostConfig, secretKey?: string): HostAdapter {
  const bucket = cfg.bucket?.trim()
  const region = cfg.region?.trim().toLowerCase()
  const secretId = cfg.accessKeyId?.trim()
  const accessMode = cfg.accessMode === 'public' ? 'public' : 'signed-get'

  if (!bucket || !region || !secretId || !secretKey) {
    throw new HostAdapterError({
      provider: 'cos',
      stage: 'config',
      errorCode: 'COS_CONFIG_INCOMPLETE',
      message: '腾讯云 COS 配置不完整：请填写完整桶名（BucketName-APPID）、地域（如 ap-guangzhou）、SecretId 与 SecretKey。',
    })
  }

  if (!/^.+-\d+$/.test(bucket)) {
    throw new HostAdapterError({
      provider: 'cos',
      stage: 'config',
      errorCode: 'COS_BUCKET_MISSING_APPID',
      message: `腾讯云 COS 桶名「${bucket}」缺少 APPID 后缀，请填写包含 APPID 的完整桶名（例如 demo-1250000000）。`,
    })
  }

  const host = `${bucket}.cos.${region}.myqcloud.com`

  const buildCosSignatureParams = (
    method: 'PUT' | 'GET' | 'DELETE',
    objectKey: string,
    ttlSeconds: number,
  ): {
    authString: string
    queryPairs: Array<[string, string]>
    expiresAt: number
  } => {
    const nowSec = Math.floor(Date.now() / 1000)
    const clampedTtl = Math.min(86_400, Math.max(60, Math.round(ttlSeconds)))
    const endSec = nowSec + clampedTtl
    const keyTime = `${nowSec};${endSec}`
    const signKey = hmacSha1Hex(secretKey, keyTime)

    // COS Canonical Path starts with `/` and uses decoded/path-form URI (for safe random ASCII keys, encoded == decoded)
    const httpString = `${method.toLowerCase()}\n/${objectKey}\n\nhost=${cosCamSafeUrlEncode(host)}\n`
    const stringToSign = `sha1\n${keyTime}\n${sha1Hex(httpString)}\n`
    const signature = hmacSha1Hex(signKey, stringToSign)

    const queryPairs: Array<[string, string]> = [
      ['q-sign-algorithm', 'sha1'],
      ['q-ak', secretId],
      ['q-sign-time', keyTime],
      ['q-key-time', keyTime],
      ['q-header-list', 'host'],
      ['q-url-param-list', ''],
      ['q-signature', signature],
    ]
    const authString = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')
    return {
      authString,
      queryPairs,
      expiresAt: endSec * 1000,
    }
  }

  const mapCosError = (
    stage: 'upload' | 'cleanup',
    status: number,
    bodyText: string,
    requestId?: string,
  ): HostAdapterError => {
    const code = extractXmlTag(bodyText, 'Code') || `HTTP_${status}`
    const rawMsg = extractXmlTag(bodyText, 'Message') || bodyText.slice(0, 200)
    const reqId = requestId || extractXmlTag(bodyText, 'RequestId')

    if (code === 'NoSuchBucket') {
      return new HostAdapterError({
        provider: 'cos',
        stage,
        errorCode: 'NoSuchBucket',
        httpStatus: status,
        requestId: reqId,
        message: `腾讯云 COS 未找到桶「${bucket}」或所属地域「${region}」不匹配，请使用包含 APPID 的完整桶名并核对地域。`,
      })
    }
    if (code === 'SignatureDoesNotMatch') {
      return new HostAdapterError({
        provider: 'cos',
        stage,
        errorCode: 'SignatureDoesNotMatch',
        httpStatus: status,
        requestId: reqId,
        message: '腾讯云 COS 签名不匹配：请检查 SecretId、SecretKey、桶名、地域及本机系统时间。',
      })
    }
    if (code === 'AccessDenied') {
      return new HostAdapterError({
        provider: 'cos',
        stage,
        errorCode: 'AccessDenied',
        httpStatus: status,
        requestId: reqId,
        message: `腾讯云 COS 权限不足 (AccessDenied)：请确认该密钥对桶「${bucket}」专用前缀具备写入/读取${stage === 'cleanup' ? '/删除' : ''}权限。`,
      })
    }
    return new HostAdapterError({
      provider: 'cos',
      stage,
      errorCode: code,
      httpStatus: status,
      requestId: reqId,
      message: `腾讯云 COS ${stage === 'upload' ? '上传' : '清理'}失败 (HTTP ${status}, ${code}): ${rawMsg}`,
    })
  }

  return {
    id: 'cos',
    capabilities: {
      media: ['image', 'audio', 'video'],
      read: ['signed-get', 'public'],
      canDelete: true,
    },
    async upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject> {
      const ext = inferExtensionFromMime(file.mime, file.kind === 'video' ? 'mp4' : file.kind === 'audio' ? 'mp3' : 'png')
      const prefix = (file.keyPrefix || 'lyrouter-ref/v2').replace(/^\/+|\/+$/g, '')
      const key = `${prefix}/${Date.now()}-${randomBytes(6).toString('hex')}.${ext}`
      const { authString } = buildCosSignatureParams('PUT', key, 600)
      const url = `https://${host}/${encodeCosKey(key)}`
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          'Content-Type': file.mime,
          Authorization: authString,
        },
        body: new Uint8Array(file.bytes),
        redirect: 'manual',
        signal: withTimeout(signal),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw mapCosError('upload', res.status, text, res.headers.get('x-cos-request-id') ?? undefined)
      }
      return { kind: 'object', key }
    },
    async getReadUrl(item: HostObject, ttlSeconds: number) {
      if (item.kind !== 'object') {
        return { url: item.url, allowedReadHosts: [host.toLowerCase()] }
      }
      if (accessMode === 'public') {
        return {
          url: `https://${host}/${encodeCosKey(item.key)}`,
          allowedReadHosts: [host.toLowerCase()],
        }
      }
      const { queryPairs, expiresAt } = buildCosSignatureParams('GET', item.key, ttlSeconds)
      const qs = queryPairs
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join('&')
      return {
        url: `https://${host}/${encodeCosKey(item.key)}?${qs}`,
        expiresAt,
        allowedReadHosts: [host.toLowerCase()],
      }
    },
    async remove(item: HostObject, signal?: AbortSignal): Promise<void> {
      if (item.kind !== 'object') return
      const { authString } = buildCosSignatureParams('DELETE', item.key, 300)
      const url = `https://${host}/${encodeCosKey(item.key)}`
      const res = await fetch(url, {
        method: 'DELETE',
        headers: { Authorization: authString },
        redirect: 'manual',
        signal: withTimeout(signal, 15_000),
      })
      if (!res.ok && res.status !== 404) {
        const text = await res.text().catch(() => '')
        throw mapCosError('cleanup', res.status, text, res.headers.get('x-cos-request-id') ?? undefined)
      }
    },
  }
}
