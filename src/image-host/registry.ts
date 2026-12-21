import type { ImageHostConfig } from '../config.js'
import { createCosAdapter } from './providers/cos.js'
import { createOssAdapter } from './providers/oss.js'
import { createS3OrR2Adapter } from './providers/s3.js'
import { createLyRouterAssetsAdapter } from './providers/lyrouter-assets.js'
import { createWebhookAdapter } from './providers/webhook.js'
import { HostAdapterError, type HostAdapter, type HostId } from './types.js'

/**
 * Explicit adapter factory. NEVER falls through to `webhook` or `free-temp` for unknown/removed providers.
 */
export function createHostAdapter(
  cfg: ImageHostConfig,
  secret?: string,
  overrideProvider?: HostId,
): HostAdapter {
  const provider = overrideProvider ?? cfg.provider

  switch (provider) {
    case 'oss':
      return createOssAdapter(cfg, secret)
    case 'cos':
      return createCosAdapter(cfg, secret)
    case 's3':
      return createS3OrR2Adapter('s3', cfg, secret)
    case 'r2':
      return createS3OrR2Adapter('r2', cfg, secret)
    case 'webhook':
      return createWebhookAdapter(cfg, secret)
    case 'lyrouter-assets':
      return createLyRouterAssetsAdapter(secret)
    default:
      throw new HostAdapterError({
        provider: 'webhook',
        stage: 'config',
        errorCode: 'UNSUPPORTED_PROVIDER',
        message: `不支持的托管服务商 "${String(provider)}"，已拒绝执行上传。`,
      })
  }
}

export function getHostDisplayName(provider: string): string {
  switch (provider) {
    case 'none':
      return '直接提交给模型（不使用图床）'
    case 'oss':
      return '阿里云 OSS'
    case 'cos':
      return '腾讯云 COS'
    case 's3':
      return 'AWS S3 / S3 兼容存储'
    case 'r2':
      return 'Cloudflare R2'
    case 'webhook':
      return '自定义 Multipart Webhook'
    case 'lyrouter-assets':
      return 'LYRouter 官方素材库'
    default:
      return String(provider)
  }
}
