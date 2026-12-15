import type {
  ImageHostProviderType,
  ObjectReadAccessMode,
  ReferenceUploadMode,
  S3AddressingStyle,
} from '../config.js'

export type HostId = Exclude<ImageHostProviderType, 'none'>

export type MediaKind = 'image' | 'audio' | 'video'

export type HostObject =
  | { kind: 'object'; key: string }
  | { kind: 'link'; url: string }

export interface HostUploadPayload {
  bytes: Uint8Array
  mime: string
  kind: MediaKind
  /** Optional custom object key prefix (e.g. `lyrouter-ref/probe` for connectivity test). */
  keyPrefix?: string
}

export interface HostAdapter {
  readonly id: HostId
  readonly capabilities: {
    readonly media: readonly MediaKind[]
    readonly read: readonly ObjectReadAccessMode[]
    readonly canDelete: boolean
    readonly maxBytes?: number
    /** When true, the adapter MUST ONLY be invoked after explicit per-operation user consent. */
    readonly requiresPerUseConsent?: boolean
  }
  upload(file: HostUploadPayload, signal?: AbortSignal): Promise<HostObject>
  getReadUrl(
    item: HostObject,
    ttlSeconds: number,
    signal?: AbortSignal,
  ): Promise<{ url: string; expiresAt?: number; allowedReadHosts?: string[] }>
  remove?(item: HostObject, signal?: AbortSignal): Promise<void>
}

export class HostAdapterError extends Error {
  readonly provider: HostId
  readonly stage: 'config' | 'upload' | 'sign' | 'read' | 'verify' | 'cleanup'
  readonly errorCode: string
  readonly httpStatus?: number
  readonly requestId?: string

  constructor(options: {
    provider: HostId
    stage: 'config' | 'upload' | 'sign' | 'read' | 'verify' | 'cleanup'
    errorCode: string
    message: string
    httpStatus?: number
    requestId?: string
  }) {
    super(options.message)
    this.name = 'HostAdapterError'
    this.provider = options.provider
    this.stage = options.stage
    this.errorCode = options.errorCode
    this.httpStatus = options.httpStatus
    this.requestId = options.requestId
  }
}

export interface MigrationSuggestion {
  targetProvider: 'oss' | 'cos'
  bucket?: string
  region?: string
  note: string
}

export interface ImageHostStatus {
  schemaVersion: 2
  provider: ImageHostProviderType
  uploadMode: ReferenceUploadMode
  /** Strictly true ONLY for complete, ready-to-use own storage (NEVER true for `none` or `free-temp`!). */
  configured: boolean
  /** True when user selected `free-temp` (preference saved, still requires per-upload consent every time). */
  requiresPerUseConsent: boolean
  hasSecret: boolean
  hasAccessKeyId: boolean
  accessKeyIdMasked?: string
  accessMode: ObjectReadAccessMode
  signedUrlTtlSeconds: number
  bucket?: string
  region?: string
  customDomain?: string
  endpoint?: string
  addressingStyle?: S3AddressingStyle
  fileFieldName?: string
  responseUrlPath?: string
  allowedDownloadHosts?: string[]
  apiKeyRef?: string
  configVersion: string
  /** Non-empty when a removed (`imgbb`, `smms`, `lsky`) or corrupted legacy config was detected. */
  migrationNotice?: string
  /** Non-empty when a legacy `s3` config appears to point at OSS or COS. */
  migrationSuggestion?: MigrationSuggestion
}

export interface ProbeStageResult {
  ok: boolean
  skipped?: boolean
  message: string
  httpStatus?: number
  errorCode?: string
}

export interface HostProbeResult {
  provider: HostId
  ok: boolean
  upload: ProbeStageResult
  read: ProbeStageResult
  verify: ProbeStageResult
  cleanup: ProbeStageResult
  elapsedMs: number
  errorCode?: string
  errorMessage?: string
  /** Explicitly reminds user that local readback passed, while upstream model network reachability is separate. */
  summary: string
}

/** Sanitized file summary sent to Studio UI for per-upload consent (NEVER includes absolute host paths). */
export interface ConsentPlanFileSummary {
  slotIndex: number
  role: string
  fileName: string
  mediaKind: MediaKind
  mimeType: string
  byteSize: number
  sha256Short: string
}

/** Sanitized consent plan returned by `GET /nodes/:id/host-plan` (safe for UI & SSE). */
export interface HostConsentPlanSummary {
  planId: string
  nodeId: string
  targetProvider: 'free-temp'
  targetDisplayName: string
  purpose: 'image-edit' | 'video-generate' | 'retry-after-direct-rejection'
  willSubmitModelTask: boolean
  model: string
  fileCount: number
  totalBytes: number
  files: ConsentPlanFileSummary[]
  createdAt: number
  expiresAt: number
  note?: string
}
