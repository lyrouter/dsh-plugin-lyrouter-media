import { resolveLyRouterEndpoint } from '../auth.js'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, isCredentialRefName } from '@deepseek-ai/dsh-credentials'
import {
  DEFAULT_IMAGE_HOST_CONFIG,
  type ImageHostConfig,
  type ImageHostProviderType,
  type ObjectReadAccessMode,
  type ReferenceUploadMode,
  type S3AddressingStyle,
} from '../config.js'
import type { ImageHostStatus, MigrationSuggestion } from './types.js'

export const SUPPORTED_IMAGE_HOST_PROVIDERS = new Set<ImageHostProviderType>([
  'none',
  'oss',
  'cos',
  's3',
  'r2',
  'webhook',
  'lyrouter-assets',
])

export const REMOVED_LEGACY_PROVIDERS = new Set<string>(['imgbb', 'smms', 'lsky'])

export function getImageHostConfigPath(): string {
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(dshHome, 'lyrouter-image-host.json')
}

export function isSupportedProvider(value: unknown): value is ImageHostProviderType {
  return typeof value === 'string' && SUPPORTED_IMAGE_HOST_PROVIDERS.has(value as ImageHostProviderType)
}

export function normalizeOssRegion(raw?: string): string | undefined {
  if (!raw) return undefined
  const clean = raw.trim().toLowerCase()
  if (!clean) return undefined
  return clean.startsWith('oss-') ? clean.slice(4) : clean
}

export function normalizeHttpsOriginOrHost(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return undefined
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function maskAccessKeyId(ak?: string): string | undefined {
  if (!ak || !ak.trim()) return undefined
  const t = ak.trim()
  if (t.length <= 4) return '****'
  return `****${t.slice(-4)}`
}

/**
 * Redacts signed URL query parameters, tokens, and credentials from error messages/logs/SSE.
 */
export function redactSensitiveUrls(input: string): string {
  return input
    .replace(/https:\/\/storage\.lyrouter\.com\/[^\s"'<>]+/gi, '[官方素材签名链接已脱敏]')
    .replace(
      /(https?:\/\/[^\s"'<>?#]+)\?([^\s"'<>#]+)/gi,
      (_full, base: string, query: string) => {
        if (
          /(signature|credential|x-amz|x-oss|q-sign|q-ak|token|secret|key|auth)/i.test(query)
        ) {
          return `${base}?[已脱敏签名参数]`
        }
        return `${base}?${query}`
      },
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-[已脱敏]')
}

function detectLegacyS3MigrationSuggestion(raw: Record<string, unknown>): MigrationSuggestion | undefined {
  const ep = typeof raw.endpoint === 'string' ? raw.endpoint.trim() : ''
  const bucket =
    (typeof raw.bucket === 'string' && raw.bucket.trim()) ||
    (typeof raw.s3Bucket === 'string' && raw.s3Bucket.trim()) ||
    undefined
  const region =
    (typeof raw.region === 'string' && raw.region.trim()) ||
    (typeof raw.s3Region === 'string' && raw.s3Region.trim()) ||
    undefined

  if (!ep) return undefined
  try {
    const u = new URL(/^https?:\/\//i.test(ep) ? ep : `https://${ep}`)
    const host = u.hostname.toLowerCase()
    if (host.endsWith('.aliyuncs.com') && host.includes('oss-')) {
      const m = /oss-([a-z0-9-]+)/i.exec(host)
      return {
        targetProvider: 'oss',
        bucket,
        region: m?.[1] || normalizeOssRegion(region),
        note: '检测到旧 S3 配置指向阿里云 OSS 域名。建议切换到独立的「阿里云 OSS」选项，使用原生 V4 虚拟托管寻址与私有桶限时签名。',
      }
    }
    if (host.endsWith('.myqcloud.com') && host.includes('cos.')) {
      const m = /cos\.([a-z0-9-]+)\.myqcloud\.com/i.exec(host)
      return {
        targetProvider: 'cos',
        bucket,
        region: m?.[1] || region,
        note: '检测到旧 S3 配置指向腾讯云 COS 域名。建议切换到独立的「腾讯云 COS」选项，避免路径式寻址与重复桶名问题。',
      }
    }
  } catch {
    // Ignore malformed endpoint
  }
  return undefined
}

export interface LoadedImageHostState {
  config: ImageHostConfig
  migrationNotice?: string
  migrationSuggestion?: MigrationSuggestion
  configVersion: string
}

function computeConfigVersion(cfg: ImageHostConfig): string {
  const stable = JSON.stringify({
    v: 2,
    provider: cfg.provider,
    uploadMode: cfg.uploadMode,
    accessMode: cfg.accessMode ?? 'signed-get',
    ttl: cfg.signedUrlTtlSeconds ?? 3600,
    endpoint: cfg.endpoint ?? '',
    customDomain: cfg.customDomain ?? '',
    bucket: cfg.bucket ?? '',
    region: cfg.region ?? '',
    accessKeyId: cfg.accessKeyId ?? '',
    addressingStyle: cfg.addressingStyle ?? 'virtual-hosted',
    apiKeyRef: cfg.apiKeyRef ?? '',
    fileFieldName: cfg.fileFieldName ?? '',
    responseUrlPath: cfg.responseUrlPath ?? '',
    allowedDownloadHosts: cfg.allowedDownloadHosts ?? [],
    authHeaderName: cfg.authHeaderName ?? '',
    authHeaderPrefix: cfg.authHeaderPrefix ?? '',
  })
  return createHash('sha256').update(stable).digest('hex').slice(0, 16)
}

function pickProviderWhitelist(
  provider: ImageHostProviderType,
  raw: Record<string, unknown>,
): ImageHostConfig {
  const rawMode = typeof raw.uploadMode === 'string' ? raw.uploadMode.trim() : 'auto'
  const uploadMode: ReferenceUploadMode =
    rawMode === 'always-host' || rawMode === 'data-uri-only' ? rawMode : 'auto'

  const base: ImageHostConfig = {
    schemaVersion: 2,
    provider,
    uploadMode,
  }

  if (provider === 'none' || provider === 'lyrouter-assets') {
    return base
  }

  const accessMode: ObjectReadAccessMode = raw.accessMode === 'public' ? 'public' : 'signed-get'
  const ttlRaw = typeof raw.signedUrlTtlSeconds === 'number' ? raw.signedUrlTtlSeconds : 3600
  const signedUrlTtlSeconds = Math.min(86_400, Math.max(60, Math.round(ttlRaw)))
  const bucket =
    (typeof raw.bucket === 'string' && raw.bucket.trim()) ||
    (typeof raw.s3Bucket === 'string' && raw.s3Bucket.trim()) ||
    undefined
  const region =
    (typeof raw.region === 'string' && raw.region.trim()) ||
    (typeof raw.s3Region === 'string' && raw.s3Region.trim()) ||
    undefined
  const accessKeyId =
    (typeof raw.accessKeyId === 'string' && raw.accessKeyId.trim()) ||
    (typeof raw.s3AccessKeyId === 'string' && raw.s3AccessKeyId.trim()) ||
    undefined
  const customDomain =
    (typeof raw.customDomain === 'string' && raw.customDomain.trim()) ||
    (typeof raw.s3PublicBaseUrl === 'string' && raw.s3PublicBaseUrl.trim()) ||
    undefined
  const endpoint =
    typeof raw.endpoint === 'string' && raw.endpoint.trim() ? raw.endpoint.trim() : undefined
  const apiKeyRef =
    typeof raw.apiKeyRef === 'string' && raw.apiKeyRef.trim() ? raw.apiKeyRef.trim() : undefined

  if (provider === 'oss') {
    return {
      ...base,
      accessMode,
      signedUrlTtlSeconds,
      bucket,
      region: normalizeOssRegion(region),
      accessKeyId,
      customDomain: normalizeHttpsOriginOrHost(customDomain),
      apiKeyRef,
    }
  }

  if (provider === 'cos') {
    return {
      ...base,
      accessMode,
      signedUrlTtlSeconds,
      bucket,
      region: region?.toLowerCase(),
      accessKeyId,
      apiKeyRef,
    }
  }

  if (provider === 'r2') {
    return {
      ...base,
      accessMode,
      signedUrlTtlSeconds,
      endpoint: normalizeHttpsOriginOrHost(endpoint),
      bucket,
      region: region || 'auto',
      accessKeyId,
      customDomain: normalizeHttpsOriginOrHost(customDomain),
      addressingStyle: 'path',
      apiKeyRef,
    }
  }

  if (provider === 's3') {
    const addressingStyle: S3AddressingStyle =
      raw.addressingStyle === 'path' ? 'path' : 'virtual-hosted'
    return {
      ...base,
      accessMode,
      signedUrlTtlSeconds,
      endpoint: normalizeHttpsOriginOrHost(endpoint),
      bucket,
      region,
      accessKeyId,
      customDomain: normalizeHttpsOriginOrHost(customDomain),
      addressingStyle,
      apiKeyRef,
    }
  }

  // webhook
  const allowedDownloadHosts = Array.isArray(raw.allowedDownloadHosts)
    ? raw.allowedDownloadHosts
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map(x => x.trim().toLowerCase())
    : typeof raw.allowedDownloadHosts === 'string' && raw.allowedDownloadHosts.trim()
      ? raw.allowedDownloadHosts
          .split(/[\s,]+/)
          .map(x => x.trim().toLowerCase())
          .filter(Boolean)
      : undefined

  return {
    ...base,
    endpoint,
    fileFieldName:
      typeof raw.fileFieldName === 'string' && raw.fileFieldName.trim()
        ? raw.fileFieldName.trim()
        : undefined,
    responseUrlPath:
      typeof raw.responseUrlPath === 'string' && raw.responseUrlPath.trim()
        ? raw.responseUrlPath.trim()
        : undefined,
    allowedDownloadHosts: allowedDownloadHosts?.length ? allowedDownloadHosts : undefined,
    authHeaderName:
      typeof raw.authHeaderName === 'string' && raw.authHeaderName.trim()
        ? raw.authHeaderName.trim()
        : undefined,
    authHeaderPrefix:
      typeof raw.authHeaderPrefix === 'string' ? raw.authHeaderPrefix : undefined,
    apiKeyRef,
  }
}

/**
 * Idempotently reads & migrates `$DSH_HOME/lyrouter-image-host.json` WITHOUT mutating user files on read.
 * - Removed providers (`imgbb`, `smms`, `lsky`) or unknown/corrupted values map to `provider: 'none'`,
 *   `configured: false`, preserving `uploadMode: 'data-uri-only'` if set, never falling back to `free-temp` or `webhook`.
 */
export async function loadEffectiveImageHostState(
  baseConfig: ImageHostConfig,
): Promise<LoadedImageHostState> {
  let persistedRaw: Record<string, unknown> | undefined
  let corrupted = false
  try {
    const text = await readFile(getImageHostConfigPath(), 'utf8')
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      persistedRaw = parsed as Record<string, unknown>
    } else {
      corrupted = true
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code !== 'ENOENT') {
      corrupted = true
    }
  }

  if (corrupted) {
    const fallback = pickProviderWhitelist('none', {
      uploadMode: baseConfig.uploadMode,
    })
    return {
      config: fallback,
      migrationNotice: '本地参考素材托管配置文件损坏，已安全停止外部托管，请重新选择配置。',
      configVersion: computeConfigVersion(fallback),
    }
  }

  const sourceRaw: Record<string, unknown> = persistedRaw
    ? persistedRaw
    : (baseConfig as unknown as Record<string, unknown>)

  const legacyTemp = sourceRaw.provider === 'free-temp'
  const rawProvider = legacyTemp ? 'lyrouter-assets' : typeof sourceRaw.provider === 'string' ? sourceRaw.provider.trim() : 'none'

  if (REMOVED_LEGACY_PROVIDERS.has(rawProvider)) {
    const safeMode: ReferenceUploadMode =
      sourceRaw.uploadMode === 'data-uri-only' ? 'data-uri-only' : 'auto'
    const fallback = pickProviderWhitelist('none', { uploadMode: safeMode })
    return {
      config: fallback,
      migrationNotice: `原图床（${rawProvider}）已停止支持，已自动停用托管（旧凭证未删除但不再引用）。请重新选择参考素材托管方式。`,
      configVersion: computeConfigVersion(fallback),
    }
  }

  if (!isSupportedProvider(rawProvider)) {
    const safeMode: ReferenceUploadMode =
      sourceRaw.uploadMode === 'data-uri-only' ? 'data-uri-only' : 'auto'
    const fallback = pickProviderWhitelist('none', { uploadMode: safeMode })
    return {
      config: fallback,
      migrationNotice: `检测到未知的托管服务（${rawProvider || '空'}），已安全停用外部托管，请重新选择。`,
      configVersion: computeConfigVersion(fallback),
    }
  }

  // Merge baseConfig fields ONLY when baseConfig has the exact same provider (prevent cross-provider leakage!)
  const mergedRaw: Record<string, unknown> =
    !persistedRaw
      ? sourceRaw
      : baseConfig.provider === rawProvider
        ? { ...(baseConfig as unknown as Record<string, unknown>), ...persistedRaw }
        : persistedRaw

  const normalized = pickProviderWhitelist(rawProvider, legacyTemp ? { uploadMode: sourceRaw.uploadMode === 'data-uri-only' ? 'data-uri-only' : 'auto' } : mergedRaw)
  const migrationSuggestion =
    rawProvider === 's3' ? detectLegacyS3MigrationSuggestion(mergedRaw) : undefined

  return {
    config: normalized,
    migrationSuggestion,
    configVersion: computeConfigVersion(normalized),
  }
}

export async function loadEffectiveImageHostConfig(
  baseConfig: ImageHostConfig,
): Promise<ImageHostConfig> {
  const state = await loadEffectiveImageHostState(baseConfig)
  return state.config
}

export async function resolveImageHostSecret(
  ctx: Context,
  hostConfig: ImageHostConfig,
): Promise<string | undefined> {
  if (hostConfig.provider === 'lyrouter-assets') {
    return (await resolveLyRouterEndpoint(ctx).catch(() => undefined))?.apiKey
  }
  const refName = hostConfig.apiKeyRef?.trim()
  if (!refName || !isCredentialRefName(refName)) return undefined
  const credentials = ctx.get('credentials')
  if (credentials) {
    const hit = await credentials.resolve(credentialRef(refName))
    if (hit && hit.value.trim().length > 0) return hit.value.trim()
  }
  const envVal = process.env[refName]
  return typeof envVal === 'string' && envVal.trim().length > 0 ? envVal.trim() : undefined
}

function isIdentityChanged(prev: ImageHostConfig, next: ImageHostConfig): boolean {
  if (prev.provider !== next.provider) return true
  if (next.provider === 'oss' || next.provider === 'cos' || next.provider === 's3' || next.provider === 'r2') {
    if ((prev.bucket ?? '') !== (next.bucket ?? '')) return true
    if ((prev.endpoint ?? '') !== (next.endpoint ?? '')) return true
    if (
      next.accessKeyId !== undefined &&
      (prev.accessKeyId ?? '') !== (next.accessKeyId ?? '')
    ) {
      return true
    }
  }
  if (next.provider === 'webhook') {
    if ((prev.endpoint ?? '') !== (next.endpoint ?? '')) return true
  }
  return false
}

/**
 * Shared draft/save config resolver used by BOTH `saveImageHostConfig` AND `testImageHostConnectivity`.
 * - Rejects removed (`imgbb`, `smms`, `lsky`) or unknown providers with an explicit error (HTTP 400).
 * - Applies per-provider field whitelist so switching providers NEVER leaks old endpoints/buckets/apiKeyRefs.
 * - Preserves existing `accessKeyId` / `apiKeyRef` ONLY when the provider & service identity did not change.
 */
export async function resolveDraftImageHostConfig(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  patch: Record<string, unknown>
  secretToken?: string
}): Promise<{ config: ImageHostConfig; secret?: string; identityChanged: boolean }> {
  const { ctx, baseConfig, patch, secretToken } = options
  const currentState = await loadEffectiveImageHostState(baseConfig)
  const current = currentState.config

  const requestedProvider =
    patch.provider !== undefined ? String(patch.provider).trim() : current.provider

  if (REMOVED_LEGACY_PROVIDERS.has(requestedProvider)) {
    throw new Error(
      `不支持已下线的图床服务 "${requestedProvider}"。请选择「不使用图床」、阿里云 OSS、腾讯云 COS、S3 / R2、自定义 Webhook 或LYRouter 官方素材库。`,
    )
  }
  if (!isSupportedProvider(requestedProvider)) {
    throw new Error(`不支持的托管服务商 "${requestedProvider}"。`)
  }

  const sameProvider = requestedProvider === current.provider
  const hasExplicitUploadMode =
    typeof patch.uploadMode === 'string' && patch.uploadMode.trim().length > 0
  const combinedRaw: Record<string, unknown> = sameProvider
    ? { ...(current as unknown as Record<string, unknown>), ...patch, provider: requestedProvider }
    : { ...patch, provider: requestedProvider }

  // Preserve the user's upload policy (`data-uri-only` / `always-host` / `auto`) whenever `uploadMode`
  // is omitted—even when switching providers—while NEVER inheriting provider-specific secrets/buckets/endpoints.
  if (!hasExplicitUploadMode) {
    combinedRaw.uploadMode = current.uploadMode
  }

  // Explicit empty string for optional fields clears them; omitted accessKeyId on same provider keeps existing
  if (sameProvider && patch.accessKeyId === undefined && patch.s3AccessKeyId === undefined) {
    combinedRaw.accessKeyId = current.accessKeyId
  }

  const normalized = pickProviderWhitelist(requestedProvider, combinedRaw)
  const identityChanged = isIdentityChanged(current, normalized)

  // Prevent forwarding old service's credentials to a new provider / bucket / endpoint / account!
  if (identityChanged) {
    normalized.apiKeyRef = undefined
  }

  let effectiveSecret: string | undefined
  if (normalized.provider === 'lyrouter-assets') {
    effectiveSecret = await resolveImageHostSecret(ctx, normalized)
  } else if (secretToken && secretToken.trim().length > 0) {
    effectiveSecret = secretToken.trim()
  } else if (!identityChanged && normalized.apiKeyRef) {
    effectiveSecret = await resolveImageHostSecret(ctx, normalized)
  }

  return {
    config: normalized,
    secret: effectiveSecret,
    identityChanged,
  }
}

export async function saveImageHostConfig(
  ctx: Context,
  patch: Partial<ImageHostConfig> & Record<string, unknown>,
  secretToken?: string,
  baseConfig: ImageHostConfig = DEFAULT_IMAGE_HOST_CONFIG,
): Promise<ImageHostConfig> {
  const resolved = await resolveDraftImageHostConfig({
    ctx,
    baseConfig,
    patch: patch as Record<string, unknown>,
    secretToken,
  })
  const merged = resolved.config

  if (
    merged.provider !== 'none' &&
    merged.provider !== 'lyrouter-assets' &&
    secretToken &&
    secretToken.trim().length > 0
  ) {
    const defaultRef = `LYROUTER_HOST_${merged.provider.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_SECRET`
    const refName =
      merged.apiKeyRef && isCredentialRefName(merged.apiKeyRef) ? merged.apiKeyRef : defaultRef
    merged.apiKeyRef = refName

    const credentials = ctx.get('credentials')
    if (credentials) {
      await credentials.set(credentialRef(refName), secretToken.trim())
    } else {
      process.env[refName] = secretToken.trim()
    }
  }

  const filePath = getImageHostConfigPath()
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
  return merged
}

export function checkHostConfigCompleteness(
  cfg: ImageHostConfig,
  hasSecret: boolean,
): { ready: boolean; missingReason?: string } {
  if (cfg.provider === 'none') {
    return { ready: false }
  }
  if (cfg.provider === 'lyrouter-assets') {
    return { ready: hasSecret, missingReason: hasSecret ? undefined : '请先配置 LYRouter API Key' }
  }
  if (cfg.provider === 'oss') {
    if (!cfg.bucket) return { ready: false, missingReason: '缺少阿里云 OSS Bucket 名称' }
    if (!cfg.region) return { ready: false, missingReason: '缺少阿里云 OSS 地域 ID（如 cn-hangzhou）' }
    if (!cfg.accessKeyId) return { ready: false, missingReason: '缺少阿里云 OSS AccessKey ID' }
    if (!hasSecret) return { ready: false, missingReason: '缺少阿里云 OSS AccessKey Secret' }
    return { ready: true }
  }
  if (cfg.provider === 'cos') {
    if (!cfg.bucket) return { ready: false, missingReason: '缺少腾讯云 COS 完整桶名（BucketName-APPID）' }
    if (!/^.+-\d+$/.test(cfg.bucket)) {
      return { ready: false, missingReason: '腾讯云 COS 桶名必须包含 APPID 后缀（例如 demo-1250000000）' }
    }
    if (!cfg.region) return { ready: false, missingReason: '缺少腾讯云 COS 地域（如 ap-guangzhou）' }
    if (!cfg.accessKeyId) return { ready: false, missingReason: '缺少腾讯云 COS SecretId' }
    if (!hasSecret) return { ready: false, missingReason: '缺少腾讯云 COS SecretKey' }
    return { ready: true }
  }
  if (cfg.provider === 'r2') {
    if (!cfg.endpoint) return { ready: false, missingReason: '缺少 Cloudflare R2 账户 Endpoint' }
    if (!cfg.bucket) return { ready: false, missingReason: '缺少 Cloudflare R2 Bucket 名称' }
    if (!cfg.accessKeyId) return { ready: false, missingReason: '缺少 Cloudflare R2 Access Key ID' }
    if (!hasSecret) return { ready: false, missingReason: '缺少 Cloudflare R2 Secret Access Key' }
    if (cfg.accessMode === 'public' && !cfg.customDomain) {
      return { ready: false, missingReason: 'R2 公开读模式需要配置公开访问域名（如 https://pub-xxx.r2.dev）' }
    }
    return { ready: true }
  }
  if (cfg.provider === 's3') {
    if (!cfg.endpoint) return { ready: false, missingReason: '缺少 S3 Endpoint 地址' }
    if (!cfg.bucket) return { ready: false, missingReason: '缺少 S3 Bucket 名称' }
    if (!cfg.region) return { ready: false, missingReason: '缺少 S3 Region（如 us-east-1）' }
    if (!cfg.accessKeyId) return { ready: false, missingReason: '缺少 S3 Access Key ID' }
    if (!hasSecret) return { ready: false, missingReason: '缺少 S3 Secret Access Key' }
    return { ready: true }
  }
  if (cfg.provider === 'webhook') {
    if (!cfg.endpoint) return { ready: false, missingReason: '缺少自定义 Webhook 上传接口 URL' }
    return { ready: true }
  }
  return { ready: false }
}

export async function describeImageHostStatus(
  ctx: Context,
  baseConfig: ImageHostConfig,
): Promise<ImageHostStatus> {
  const loaded = await loadEffectiveImageHostState(baseConfig)
  const cfg = loaded.config
  const secret = await resolveImageHostSecret(ctx, cfg)
  const hasSecret = Boolean(secret)
  const completeness = checkHostConfigCompleteness(cfg, hasSecret)

  return {
    schemaVersion: 2,
    provider: cfg.provider,
    uploadMode: cfg.uploadMode,
    configured: completeness.ready,
    requiresPerUseConsent: false,
    hasSecret,
    hasAccessKeyId: Boolean(cfg.accessKeyId),
    accessKeyIdMasked: maskAccessKeyId(cfg.accessKeyId),
    accessMode: cfg.accessMode ?? 'signed-get',
    signedUrlTtlSeconds: cfg.signedUrlTtlSeconds ?? 3600,
    bucket: cfg.bucket,
    region: cfg.region,
    customDomain: cfg.customDomain,
    endpoint: cfg.endpoint,
    addressingStyle: cfg.addressingStyle,
    fileFieldName: cfg.fileFieldName,
    responseUrlPath: cfg.responseUrlPath,
    allowedDownloadHosts: cfg.allowedDownloadHosts,
    apiKeyRef: cfg.apiKeyRef,
    configVersion: loaded.configVersion,
    migrationNotice: loaded.migrationNotice,
    migrationSuggestion: loaded.migrationSuggestion,
  }
}
