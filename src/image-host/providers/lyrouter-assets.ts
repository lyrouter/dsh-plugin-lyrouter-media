import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { HostAdapterError, type HostAdapter, type HostObject, type HostUploadPayload } from '../types.js'

const API = 'https://assets.lyrouter.com/v1/assets'
const STORAGE = 'https://storage.lyrouter.com'
const TYPES: Record<string, [HostUploadPayload['kind'], string, number]> = {
  'image/jpeg': ['image', 'jpg', 20], 'image/png': ['image', 'png', 20],
  'image/webp': ['image', 'webp', 20],
  'video/mp4': ['video', 'mp4', 100], 'video/quicktime': ['video', 'mov', 100],
  'video/webm': ['video', 'webm', 100],
  'audio/mpeg': ['audio', 'mp3', 50], 'audio/wav': ['audio', 'wav', 50],
  'audio/x-wav': ['audio', 'wav', 50], 'audio/mp4': ['audio', 'm4a', 50],
  'audio/x-m4a': ['audio', 'm4a', 50],
}

export function validateOfficialAsset(kind: string, mime: string, size: number): void {
  const info = TYPES[mime]
  if (!info || info[0] !== kind) throw failure('unsupported_type', '官方素材库暂不支持此文件格式，请转换格式或使用自有存储。')
  if (size <= 0 || size > info[2] * 1024 * 1024) throw failure('file_too_large', `官方素材库单文件上限为 ${info[2]} MiB。`)
}

function failure(code: string, message: string, status?: number): HostAdapterError {
  return new HostAdapterError({ provider: 'lyrouter-assets', stage: 'upload', errorCode: code, message, httpStatus: status })
}

const instructions: Record<string, string> = {
  quota_exceeded: '素材免费额度不足，请等待额度恢复或选择自有存储。',
  invalid_api_key: '请检查 LYRouter API Key。',
  missing_credentials: '请配置 LYRouter API Key。',
  unsupported_type: '请转换素材格式。',
  file_too_large: '请减小素材或选择自有存储。',
  subscription_expired: '请检查 LYRouter 订阅状态。',
}

class AssetApiError extends Error {
  constructor(readonly code: string, readonly retryable: boolean, readonly wait: number, readonly status: number) {
    super(instructions[code] ?? `官方素材库请求失败（HTTP ${status}，${code}）。`)
  }
}

function validStorageUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  try {
    const url = new URL(raw)
    return url.origin === STORAGE && !url.username && !url.password && !url.hash &&
      url.pathname.startsWith('/ready/') && url.search.length > 1
  } catch { return false }
}

function signalWithTimeout(signal: AbortSignal | undefined, timeout: number): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout)
}

export function createLyRouterAssetsAdapter(key?: string): HostAdapter {
  if (!key) throw failure('missing_credentials', '请先配置 LYRouter API Key。')
  const links = new Map<string, number>()

  async function api(path: string, body: string | undefined, idem: string | undefined, signal?: AbortSignal): Promise<any> {
    // Only these fixed POST paths may carry the model credential.
    if (path !== '/presign' && !/^\/asset_[0-9a-f]{32}\/complete$/.test(path)) throw failure('invalid_asset_id', '素材 ID 无效。')
    let response: Response
    try {
      response = await fetch(API + path, {
        method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idem ? { 'Idempotency-Key': idem } : {}) },
        body, signal: signalWithTimeout(signal, 30_000),
      })
    } catch {
      signal?.throwIfAborted()
      throw new AssetApiError('network_error', true, 1000, 0)
    }
    const data = await response.json().catch(() => undefined) as any
    if (!response.ok || !data) {
      const code = typeof data?.error?.code === 'string' && /^[a-z_]{1,64}$/.test(data.error.code) ? data.error.code : 'unexpected_response'
      const header = response.headers.get('retry-after')
      const wait = header ? (Number.isFinite(Number(header)) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : 1000
      throw new AssetApiError(code, data?.error?.retryable === true && code !== 'quota_exceeded', Math.max(0, Number.isFinite(wait) ? wait : 1000), response.status)
    }
    return data
  }

  async function retry<T>(fn: () => Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted()
      try { return await fn() } catch (err) {
        if (!(err instanceof AssetApiError) || !err.retryable || attempt >= 3 || Date.now() + err.wait >= deadline) throw err
        await delay(err.wait, undefined, { signal })
      }
    }
  }

  return {
    id: 'lyrouter-assets',
    capabilities: { media: ['image', 'video', 'audio'], read: ['signed-get'], canDelete: false },
    async upload(file, signal): Promise<HostObject> {
      validateOfficialAsset(file.kind, file.mime, file.bytes.byteLength)
      const filename = `${randomUUID()}.${TYPES[file.mime][1]}`
      const idem = randomUUID()
      const body = JSON.stringify({ filename, content_type: file.mime, size: file.bytes.byteLength, purpose: 'model_input' })
      try {
        const p = await retry(() => api('/presign', body, idem, signal), Date.now() + 120_000, signal)
        const upload = p.upload
        const uploadBy = Date.parse(upload?.expires_at)
        const completeBy = Date.parse(p.complete_by)
        if (p.status !== 'pending' || !/^asset_[0-9a-f]{32}$/.test(p.id) ||
            upload?.method !== 'POST' || upload.url !== STORAGE + '/' ||
            !upload.fields || upload.fields['Content-Type'] !== file.mime ||
            !Object.entries(upload.fields).every(([name, value]) => name.toLowerCase() !== 'file' && typeof value === 'string') ||
            !(Date.now() < uploadBy && uploadBy <= completeBy)) {
          throw failure('invalid_presign', '官方素材库返回无效的上传参数。')
        }
        const confirm = () => api(`/${p.id}/complete`, undefined, undefined, signal)
        const send = async () => {
          const form = new FormData()
          for (const [name, value] of Object.entries(upload.fields)) form.append(name, value as string)
          form.append('file', new Blob([new Uint8Array(file.bytes)], { type: file.mime }), filename)
          try {
            const res = await fetch(upload.url, { method: 'POST', body: form, credentials: 'omit', redirect: 'manual', signal: signalWithTimeout(signal, 600_000) })
            if (!res.ok && res.status !== 409) throw failure('storage_upload_failed', `素材直传失败（HTTP ${res.status}）。`, res.status)
          } catch (err) {
            signal?.throwIfAborted()
            if (err instanceof HostAdapterError) throw err
            // A lost response may follow a successful write. Confirm the original ID first.
          }
        }
        await send()
        let ready
        try {
          ready = await retry(confirm, completeBy, signal)
        } catch (err) {
          if (!(err instanceof AssetApiError) || err.code !== 'upload_not_found' || !err.retryable || Date.now() >= uploadBy) throw err
          await send()
          ready = await retry(confirm, completeBy, signal)
        }
        const expiresAt = Date.parse(ready.download_expires_at)
        if (ready.id !== p.id || ready.status !== 'ready' || ready.type !== file.kind ||
            ready.content_type !== file.mime || ready.size !== file.bytes.byteLength ||
            !validStorageUrl(ready.url) || !(expiresAt > Date.now() + 5 * 60_000) ||
            !(Date.parse(ready.expires_at) >= expiresAt)) {
          throw failure('invalid_ready', '官方素材库返回无效或即将过期的下载链接。')
        }
        links.set(ready.url, expiresAt)
        return { kind: 'link', url: ready.url }
      } catch (err) {
        if (err instanceof AssetApiError) throw failure(err.code, err.message, err.status)
        throw err
      }
    },
    async getReadUrl(item) {
      const expiresAt = item.kind === 'link' ? links.get(item.url) : undefined
      if (item.kind !== 'link' || !expiresAt || expiresAt <= Date.now() + 5 * 60_000) throw failure('download_expired', '素材下载链接已过期或剩余时间不足。')
      return { url: item.url, expiresAt, allowedReadHosts: ['storage.lyrouter.com'] }
    },
  }
}
