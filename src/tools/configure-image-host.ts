import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CanvasStore } from '../canvas-store.js'
import type {
  ImageHostProviderType,
  LyRouterMediaConfig,
  ObjectReadAccessMode,
  ReferenceUploadMode,
  S3AddressingStyle,
} from '../config.js'
import {
  defaultHostConsentManager,
  describeImageHostStatus,
  saveImageHostConfig,
} from '../image-host.js'

export function createConfigureImageHostTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store?: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_configure_image_host',
    description:
      'Inspect or save reference asset hosting configuration for uploading local reference media when LYRouter upstream models require HTTPS URLs. ' +
      'Supports none (direct submit), oss (Alibaba Cloud OSS), cos (Tencent Cloud COS), s3 (AWS S3 / S3-compatible), r2 (Cloudflare R2), webhook (custom multipart), or free-temp (tmpfiles.org preference only). ' +
      'IMPORTANT: Saving provider="free-temp" ONLY stores user preference and NEVER authorizes uploading files; every tmpfiles.org upload still requires interactive per-file consent in LYRouter Studio. ' +
      'Secrets/tokens are stored securely in ctx.credentials, never in plaintext config.',
    timeoutMs: 15_000,
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'configure'],
        required: true,
        description: '"status" to inspect current hosting configuration; "configure" to save settings.',
      },
      provider: {
        type: 'string',
        enum: ['none', 'oss', 'cos', 's3', 'r2', 'webhook', 'free-temp'],
        description:
          'Hosting adapter. Prefer own storage (oss / cos / s3 / r2 / webhook). Setting "free-temp" only records preference for tmpfiles.org and does not authorize uploads.',
      },
      uploadMode: {
        type: 'string',
        enum: ['auto', 'always-host', 'data-uri-only'],
        description: 'When to host local files ("auto" recommended; "data-uri-only" disables all hosting).',
      },
      accessMode: {
        type: 'string',
        enum: ['signed-get', 'public'],
        description: 'Object read access mode for oss / cos / s3 / r2 ("signed-get" recommended for private buckets).',
      },
      signedUrlTtlSeconds: {
        type: 'number',
        description: 'Presigned GET URL lifetime in seconds (default 3600, range 60..86400).',
      },
      bucket: { type: 'string', description: 'Bucket name (for COS, include APPID suffix e.g. demo-1250000000).' },
      region: { type: 'string', description: 'Region ID (e.g. OSS "cn-hangzhou", COS "ap-guangzhou", S3 "us-east-1", R2 "auto").' },
      accessKeyId: { type: 'string', description: 'AccessKey ID / SecretId for oss / cos / s3 / r2.' },
      customDomain: { type: 'string', description: 'Bound HTTPS custom domain (for OSS CNAME or R2/S3 public access).' },
      addressingStyle: {
        type: 'string',
        enum: ['virtual-hosted', 'path'],
        description: 'Addressing style for S3-compatible storage (default "virtual-hosted").',
      },
      endpoint: {
        type: 'string',
        description: 'Endpoint URL (required for s3, r2, webhook).',
      },
      secretToken: {
        type: 'string',
        description: 'Secret Access Key / AccessKey Secret / SecretKey / Webhook token (stored securely in ctx.credentials).',
      },
      fileFieldName: {
        type: 'string',
        description: 'Optional multipart form field name for custom webhook (default: "file").',
      },
      responseUrlPath: {
        type: 'string',
        description: 'Optional JSON dot-path to extract download URL for webhook (e.g. "data.url").',
      },
      allowedDownloadHosts: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit allowed download hostnames for custom webhook responses.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string', required: true },
          uploadMode: { type: 'string', required: true },
          configured: { type: 'boolean', required: true },
          requiresPerUseConsent: { type: 'boolean', required: true },
          hasSecret: { type: 'boolean', required: true },
          bucket: { type: 'string' },
          region: { type: 'string' },
          accessMode: { type: 'string' },
          endpoint: { type: 'string' },
          migrationNotice: { type: 'string' },
        },
      },
      render(_args, value) {
        return [
          {
            type: 'text',
            text:
              `Reference Asset Hosting Status:\n` +
              `- provider: ${value.provider}\n` +
              `- uploadMode: ${value.uploadMode}\n` +
              `- configured: ${value.configured}\n` +
              `- requiresPerUseConsent: ${value.requiresPerUseConsent}\n` +
              (value.bucket ? `- bucket: ${value.bucket}\n` : '') +
              (value.region ? `- region: ${value.region}\n` : '') +
              (value.accessMode ? `- accessMode: ${value.accessMode}\n` : '') +
              (value.endpoint ? `- endpoint: ${value.endpoint}\n` : '') +
              (value.migrationNotice ? `- notice: ${value.migrationNotice}` : ''),
          },
        ]
      },
    },
    async execute(args) {
      if (args.action === 'configure') {
        await saveImageHostConfig(
          ctx,
          {
            ...(args.provider ? { provider: args.provider as ImageHostProviderType } : {}),
            ...(args.uploadMode ? { uploadMode: args.uploadMode as ReferenceUploadMode } : {}),
            ...(args.accessMode ? { accessMode: args.accessMode as ObjectReadAccessMode } : {}),
            ...(typeof args.signedUrlTtlSeconds === 'number'
              ? { signedUrlTtlSeconds: args.signedUrlTtlSeconds }
              : {}),
            ...(args.bucket !== undefined ? { bucket: args.bucket } : {}),
            ...(args.region !== undefined ? { region: args.region } : {}),
            ...(args.accessKeyId !== undefined ? { accessKeyId: args.accessKeyId } : {}),
            ...(args.customDomain !== undefined ? { customDomain: args.customDomain } : {}),
            ...(args.addressingStyle
              ? { addressingStyle: args.addressingStyle as S3AddressingStyle }
              : {}),
            ...(args.endpoint !== undefined ? { endpoint: args.endpoint } : {}),
            ...(args.fileFieldName !== undefined ? { fileFieldName: args.fileFieldName } : {}),
            ...(args.responseUrlPath !== undefined ? { responseUrlPath: args.responseUrlPath } : {}),
            ...(args.allowedDownloadHosts !== undefined
              ? { allowedDownloadHosts: args.allowedDownloadHosts }
              : {}),
          },
          args.secretToken,
          config.imageHost,
        )
        defaultHostConsentManager.invalidateAll()
        store?.notifyImageHostUpdated()
      }

      const status = await describeImageHostStatus(ctx, config.imageHost)
      return {
        provider: status.provider,
        uploadMode: status.uploadMode,
        configured: status.configured,
        requiresPerUseConsent: status.requiresPerUseConsent,
        hasSecret: status.hasSecret,
        ...(status.bucket ? { bucket: status.bucket } : {}),
        ...(status.region ? { region: status.region } : {}),
        ...(status.accessMode ? { accessMode: status.accessMode } : {}),
        ...(status.endpoint ? { endpoint: status.endpoint } : {}),
        ...(status.migrationNotice ? { migrationNotice: status.migrationNotice } : {}),
      }
    },
  })
}
