export type ImageHostProviderType =
  | 'none'
  | 'oss'
  | 'cos'
  | 's3'
  | 'r2'
  | 'webhook'
  | 'lyrouter-assets'

export type ReferenceUploadMode = 'auto' | 'always-host' | 'data-uri-only'

export type ObjectReadAccessMode = 'signed-get' | 'public'

export type S3AddressingStyle = 'virtual-hosted' | 'path'

export interface ImageHostConfig {
  /** Schema version for idempotent migration (v2 separates OSS/COS/R2/S3 & removes ImgBB/SM.MS/LskyPro). */
  schemaVersion?: 2
  /** Selected reference asset hosting adapter. Defaults to the official LYRouter asset service. */
  provider: ImageHostProviderType
  /** Strategy when local reference files are passed to edit/video endpoints. */
  uploadMode: ReferenceUploadMode
  /** Object read mode for cloud object storage ('signed-get' default for private buckets). */
  accessMode?: ObjectReadAccessMode
  /** Presigned GET URL lifetime in seconds (default 3600). */
  signedUrlTtlSeconds?: number
  /** Endpoint URL (required for s3 / r2 / webhook). */
  endpoint?: string
  /** Bound HTTPS custom domain (for OSS CNAME mode or S3/R2 public access). */
  customDomain?: string
  /** Bucket name (for OSS, COS `BucketName-APPID`, S3, R2). */
  bucket?: string
  /** Region ID (e.g. OSS `cn-hangzhou`, COS `ap-guangzhou`, S3 `us-east-1`, R2 `auto`). */
  region?: string
  /** AccessKey ID / SecretId (for OSS, COS, S3, R2). */
  accessKeyId?: string
  /** Addressing style for S3-compatible endpoints ('virtual-hosted' default for S3, 'path' for R2). */
  addressingStyle?: S3AddressingStyle
  /** CredentialRef name storing the secret key or webhook token in ctx.credentials. */
  apiKeyRef?: string
  /** Multipart form field name for custom webhook upload (default: 'file'). */
  fileFieldName?: string
  /** Optional dot-path to extract public URL from webhook JSON response (e.g. 'data.url'). */
  responseUrlPath?: string
  /** Optional explicit allowed download hostnames for custom webhook responses. */
  allowedDownloadHosts?: string[]
  /** Optional custom HTTP header name for webhook auth (e.g. 'Authorization'). */
  authHeaderName?: string
  /** Optional auth header prefix for webhook auth (e.g. 'Bearer '). */
  authHeaderPrefix?: string
  /** Legacy S3 fields kept optional solely for reading older plugin configs cleanly. */
  s3Bucket?: string
  s3Region?: string
  s3AccessKeyId?: string
  s3PublicBaseUrl?: string
}

export interface LyRouterMediaConfig {
  /** Default text-to-image model ID on LYRouter. */
  defaultImageModel: string
  /** Default image-to-image / editing model ID on LYRouter. */
  defaultEditModel: string
  /** Default video generation model ID on LYRouter. */
  defaultVideoModel: string
  /** Relative output directory inside the active session workspace. */
  outputDir: string
  /** Per-request timeout for image generation/editing in milliseconds. */
  imageTimeoutMs: number
  /** Polling interval for async video tasks in milliseconds. */
  videoPollIntervalMs: number
  /** Total wait timeout for async video tasks in milliseconds. */
  videoTimeoutMs: number
  /** Optional reference asset hosting configuration. */
  imageHost: ImageHostConfig
}

export const DEFAULT_IMAGE_HOST_CONFIG: ImageHostConfig = {
  schemaVersion: 2,
  provider: 'lyrouter-assets',
  uploadMode: 'auto',
  accessMode: 'signed-get',
  signedUrlTtlSeconds: 3600,
}

export const DEFAULT_CONFIG: LyRouterMediaConfig = {
  defaultImageModel: 'bytedance/doubao-seedream-5.5',
  defaultEditModel: 'bytedance/doubao-seedream-5.5',
  defaultVideoModel: 'qwen/happywan',
  outputDir: 'outputs/lyrouter',
  imageTimeoutMs: 240_000,
  videoPollIntervalMs: 5_000,
  videoTimeoutMs: 900_000,
  imageHost: { ...DEFAULT_IMAGE_HOST_CONFIG },
}

export function resolveConfig(raw?: Partial<LyRouterMediaConfig>): LyRouterMediaConfig {
  const rawHost = raw?.imageHost as Record<string, unknown> | undefined
  const legacyTemp = rawHost?.provider === 'free-temp'
  const rawProvider = legacyTemp ? 'lyrouter-assets' : typeof rawHost?.provider === 'string' ? rawHost.provider.trim() : rawHost ? 'none' : 'lyrouter-assets'
  const validProviders = new Set<string>(['none', 'oss', 'cos', 's3', 'r2', 'webhook', 'lyrouter-assets'])
  const provider: ImageHostProviderType = validProviders.has(rawProvider)
    ? (rawProvider as ImageHostProviderType)
    : 'none'
  const rawMode = typeof rawHost?.uploadMode === 'string' ? rawHost.uploadMode.trim() : 'auto'
  const uploadMode: ReferenceUploadMode =
    rawMode === 'data-uri-only' || (rawMode === 'always-host' && !legacyTemp) ? rawMode : 'auto'

  return {
    defaultImageModel: raw?.defaultImageModel?.trim() || DEFAULT_CONFIG.defaultImageModel,
    defaultEditModel: raw?.defaultEditModel?.trim() || DEFAULT_CONFIG.defaultEditModel,
    defaultVideoModel: raw?.defaultVideoModel?.trim() || DEFAULT_CONFIG.defaultVideoModel,
    outputDir: raw?.outputDir?.trim() || DEFAULT_CONFIG.outputDir,
    imageTimeoutMs:
      typeof raw?.imageTimeoutMs === 'number' && raw.imageTimeoutMs > 0
        ? raw.imageTimeoutMs
        : DEFAULT_CONFIG.imageTimeoutMs,
    videoPollIntervalMs:
      typeof raw?.videoPollIntervalMs === 'number' && raw.videoPollIntervalMs >= 1_000
        ? raw.videoPollIntervalMs
        : DEFAULT_CONFIG.videoPollIntervalMs,
    videoTimeoutMs:
      typeof raw?.videoTimeoutMs === 'number' && raw.videoTimeoutMs > 0
        ? raw.videoTimeoutMs
        : DEFAULT_CONFIG.videoTimeoutMs,
    imageHost: {
      schemaVersion: 2,
      provider,
      uploadMode,
      accessMode: rawHost?.accessMode === 'public' ? 'public' : 'signed-get',
      signedUrlTtlSeconds:
        typeof rawHost?.signedUrlTtlSeconds === 'number' && rawHost.signedUrlTtlSeconds >= 60
          ? Math.min(86_400, Math.round(rawHost.signedUrlTtlSeconds))
          : 3600,
      endpoint: typeof rawHost?.endpoint === 'string' ? rawHost.endpoint.trim() || undefined : undefined,
      customDomain:
        typeof rawHost?.customDomain === 'string'
          ? rawHost.customDomain.trim() || undefined
          : typeof rawHost?.s3PublicBaseUrl === 'string'
            ? rawHost.s3PublicBaseUrl.trim() || undefined
            : undefined,
      bucket:
        typeof rawHost?.bucket === 'string'
          ? rawHost.bucket.trim() || undefined
          : typeof rawHost?.s3Bucket === 'string'
            ? rawHost.s3Bucket.trim() || undefined
            : undefined,
      region:
        typeof rawHost?.region === 'string'
          ? rawHost.region.trim() || undefined
          : typeof rawHost?.s3Region === 'string'
            ? rawHost.s3Region.trim() || undefined
            : undefined,
      accessKeyId:
        typeof rawHost?.accessKeyId === 'string'
          ? rawHost.accessKeyId.trim() || undefined
          : typeof rawHost?.s3AccessKeyId === 'string'
            ? rawHost.s3AccessKeyId.trim() || undefined
            : undefined,
      addressingStyle: rawHost?.addressingStyle === 'path' ? 'path' : 'virtual-hosted',
      apiKeyRef: typeof rawHost?.apiKeyRef === 'string' ? rawHost.apiKeyRef.trim() || undefined : undefined,
      fileFieldName:
        typeof rawHost?.fileFieldName === 'string' ? rawHost.fileFieldName.trim() || undefined : undefined,
      responseUrlPath:
        typeof rawHost?.responseUrlPath === 'string'
          ? rawHost.responseUrlPath.trim() || undefined
          : undefined,
      allowedDownloadHosts: Array.isArray(rawHost?.allowedDownloadHosts)
        ? rawHost.allowedDownloadHosts
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map(x => x.trim().toLowerCase())
        : undefined,
      authHeaderName:
        typeof rawHost?.authHeaderName === 'string'
          ? rawHost.authHeaderName.trim() || undefined
          : undefined,
      authHeaderPrefix:
        typeof rawHost?.authHeaderPrefix === 'string' ? rawHost.authHeaderPrefix : undefined,
    },
  }
}

/** Canonical LYRouter gateway origin (hard-pinned for security). */
export const LYROUTER_ALLOWED_HOST = 'api.lyrouter.com'
export const LYROUTER_ALLOWED_ORIGIN = 'https://api.lyrouter.com'
export const LYROUTER_API_BASE_URL = 'https://api.lyrouter.com/v1'

/**
 * Validates that a provider baseURL strictly points to `https://api.lyrouter.com`
 * (either root `https://api.lyrouter.com` or `https://api.lyrouter.com/v1`).
 */
export function isStrictLyRouterBaseUrl(rawUrl?: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === LYROUTER_ALLOWED_HOST &&
      (parsed.port === '' || parsed.port === '443')
    )
  } catch {
    return false
  }
}

/**
 * Normalizes a strictly validated LYRouter base URL to `https://api.lyrouter.com/v1`.
 * Rejects any non-`api.lyrouter.com` URL.
 */
export function normalizeLyRouterBaseUrl(rawUrl?: string): string {
  if (!rawUrl || !rawUrl.trim()) {
    return LYROUTER_API_BASE_URL
  }
  if (!isStrictLyRouterBaseUrl(rawUrl)) {
    throw new Error(
      `安全限制：本插件仅允许连接 ${LYROUTER_ALLOWED_ORIGIN}，已拒绝非 LYRouter 域名 "${rawUrl}"。`,
    )
  }
  const parsed = new URL(rawUrl.trim().replace(/\/+$/, ''))
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/v1'
  }
  return parsed.toString().replace(/\/+$/, '')
}
