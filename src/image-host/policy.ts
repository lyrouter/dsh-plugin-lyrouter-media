import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { inspectMediaFile } from '../media-inspection.js'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageHostConfig } from '../config.js'
import { checkHostConfigCompleteness, loadEffectiveImageHostState, redactSensitiveUrls, resolveImageHostSecret } from './config.js'
import { createHostAdapter, getHostDisplayName } from './registry.js'
import { validateOfficialAsset } from './providers/lyrouter-assets.js'
import type { HostId, MediaKind } from './types.js'

export interface PlannedUploadFile {
  slotIndex: number
  role: string
  absPath: string
  fileName: string
  mediaKind: MediaKind
  mimeType: string
  byteSize: number
  sha256: string
  bytes: Uint8Array | undefined
}

export class ImageHostRequiredError extends Error {
  readonly code = 'IMAGE_HOST_REQUIRED' as const
  readonly model: string
  readonly localPaths: string[]
  readonly upstreamMessage: string

  constructor(options: { model: string; localPaths: string[]; upstreamMessage: string }) {
    const fileNames = options.localPaths.map(p => basename(p)).join(', ')
    const guidance = [
      `当前模型 (${options.model}) 提交本次参考素材时需要公网可访问的 HTTPS 链接（无法直接提交本地数据或体积超限）。`,
      `涉及文件：${fileNames}`,
      `原因说明：${redactSensitiveUrls(options.upstreamMessage)}`,
      ``,
      '请切换到 LYRouter 官方素材库、自有存储，或提供 HTTPS 链接。',
    ].join('\n')
    super(guidance)
    this.name = 'ImageHostRequiredError'
    this.model = options.model
    this.localPaths = options.localPaths
    this.upstreamMessage = options.upstreamMessage
  }
}

export async function executePlannedHostUploads(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  workspaceDir: string
  model: string
  purpose?: string
  forceUploadAllLocals?: boolean
  slotSummaryHash?: string
  taskKind?: 'image' | 'video'
  taskInputSignature?: string
  expectedInputCount?: number
  extraReferenceAudioUrl?: string
  nodeId?: string
  configVersion?: string
  lyrouterApiKey?: string
  items: PlannedUploadFile[]
  beforeUpload?: () => Promise<void>
  onUploadProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}): Promise<{ urlByAbsPath: Map<string, string>; provider: HostId }> {
  const { ctx, baseConfig, model, items, signal } = options
  const loaded = await loadEffectiveImageHostState(baseConfig)
  const cfg = loaded.config
  if (options.configVersion && options.configVersion !== loaded.configVersion) throw new Error('托管配置已变化，请重新提交。')
  const secret = cfg.provider === 'lyrouter-assets' && options.lyrouterApiKey ? options.lyrouterApiKey : await resolveImageHostSecret(ctx, cfg)
  const completeness = checkHostConfigCompleteness(cfg, Boolean(secret))
  if (cfg.provider === 'none' || cfg.uploadMode === 'data-uri-only' || !completeness.ready) {
    throw new ImageHostRequiredError({
      model, localPaths: items.map(item => item.absPath),
      upstreamMessage: loaded.migrationNotice || completeness.missingReason || '尚未配置可用的参考素材托管服务。',
    })
  }
  const adapter = createHostAdapter(cfg, secret)
  const targetProvider = cfg.provider
  const unique = new Map<string, PlannedUploadFile>()
  for (const item of items) {
    if (!adapter.capabilities.media.includes(item.mediaKind) ||
        (adapter.capabilities.maxBytes && item.byteSize > adapter.capabilities.maxBytes)) {
      throw new Error(`文件「${item.fileName}」超出 ${getHostDisplayName(targetProvider)} 的格式或大小限制。`)
    }
    if (targetProvider === 'lyrouter-assets') {
      try { validateOfficialAsset(item.mediaKind, item.mimeType, item.byteSize) }
      catch (err) { throw new Error(`文件「${item.fileName}」：${err instanceof Error ? err.message : String(err)}`) }
    }
    const inspected = item.bytes ? { size: item.bytes.byteLength, sha256: createHash('sha256').update(item.bytes).digest('hex') } : await inspectMediaFile(item.absPath)
    if (inspected.size !== item.byteSize || inspected.sha256 !== item.sha256) {
      throw new Error(`文件「${item.fileName}」已变化，请重新提交。`)
    }
    unique.set(item.mimeType + ':' + item.sha256, item)
  }
  await options.beforeUpload?.()
  const urlByContent = new Map<string, string>()
  const ttlSeconds = cfg.signedUrlTtlSeconds ?? 3600
  const expirations: number[] = []
  for (const [content, item] of unique) {
    try {
      signal?.throwIfAborted()
      if (urlByContent.size) await options.beforeUpload?.()
      options.onUploadProgress?.(urlByContent.size + 1, unique.size)
      const bytes = item.bytes ?? await readFile(item.absPath)
      if (bytes.length !== item.byteSize || createHash('sha256').update(bytes).digest('hex') !== item.sha256) throw new Error('素材已变化，请重试。')
      const obj = await adapter.upload({ bytes, mime: item.mimeType, kind: item.mediaKind }, signal)
      const readInfo = await adapter.getReadUrl(obj, ttlSeconds, signal)
      const url = new URL(readInfo.url)
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('托管服务必须返回 HTTPS 链接。')
      urlByContent.set(content, readInfo.url)
      if (readInfo.expiresAt) expirations.push(readInfo.expiresAt)
    } catch (err) {
      signal?.throwIfAborted()
      const cleanMsg = redactSensitiveUrls(err instanceof Error ? err.message : String(err))
      throw new Error(`参考素材上传失败（已完成 ${urlByContent.size}/${unique.size}，${item.fileName}）：${cleanMsg}`)
    }
  }
  signal?.throwIfAborted()
  if (targetProvider === 'lyrouter-assets' && expirations.some(time => time <= Date.now() + 5 * 60_000)) throw new Error('参考素材链接剩余有效期不足，请重新提交。')
  if ((await loadEffectiveImageHostState(baseConfig)).configVersion !== loaded.configVersion) throw new Error('托管配置已变化，请重新提交。')
  const urlByAbsPath = new Map(items.map(item => [item.absPath, urlByContent.get(item.mimeType + ':' + item.sha256)!]))
  return { urlByAbsPath, provider: targetProvider }
}
