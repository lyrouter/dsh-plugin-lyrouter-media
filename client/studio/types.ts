export type MediaCategory = 'image' | 'edit' | 'video'

export type CanvasEdgeRole =
  | 'edit_source'
  | 'edit_extra'
  | 'mask'
  | 'first_frame'
  | 'last_frame'
  | 'reference_image'
  | 'input_reference'
  | 'video_reference'

export interface ChatModelItem {
  id: string
  displayName: string
  supportsVision: boolean
}

export type ParamControlKind =
  | 'ratio'
  | 'select'
  | 'number'
  | 'slider'
  | 'boolean'
  | 'text'
  | 'file-image'
  | 'file-audio'
  | 'json'

export interface ParamFieldSpec {
  key: string
  label: string
  tier: 'primary' | 'advanced' | 'reference'
  control: ParamControlKind
  options?: Array<{ value: string | number; label: string }>
  min?: number
  max?: number
  step?: number
  allowCustom?: boolean
  placeholder?: string
  description?: string
  defaultValue?: string | number | boolean
}

export interface RatioOptionSpec {
  value: string
  label: string
  hint?: string
  w?: number
  h?: number
}

export interface ResolutionTierSpec {
  value: string
  label: string
}

export type DimensionEncodingMode =
  | 'size-pixels-or-tier'
  | 'size-pixels-only'
  | 'aspect-ratio-and-size'
  | 'aspect-ratio-and-area'
  | 'ratio-and-size'
  | 'size-tier-only'

export interface ModelDimensionConfig {
  mode: DimensionEncodingMode
  ratios: RatioOptionSpec[]
  tiers: ResolutionTierSpec[]
  defaultRatio?: string
  defaultTier?: string
  pixelMap?: Record<string, Record<string, string>>
  note?: string
}

export interface ModelParamProfile {
  id: string
  displayName: string
  categories: MediaCategory[]
  apiTypes: string[]
  inputModalities: string[]
  outputModalities: string[]
  supportedParams: string[]
  dimensionConfig?: ModelDimensionConfig
  primaryFields: ParamFieldSpec[]
  referenceFields: ParamFieldSpec[]
  advancedFields: ParamFieldSpec[]
  prefersPublicUrl: boolean
}

export interface CanvasNodeData {
  id: string
  kind: 'image' | 'video'
  status: 'draft' | 'pending' | 'running' | 'completed' | 'failed'
  prompt: string
  model: string
  params: Record<string, unknown>
  filePath?: string
  relativePath?: string
  filePaths?: string[]
  relativePaths?: string[]
  selectedIndex?: number
  requestedCount?: number
  byteSize?: number
  taskId?: string
  progress?: number
  error?: string
  errorCode?:
    | 'IMAGE_HOST_REQUIRED'
    | 'IMAGE_HOST_CONSENT_REQUIRED'
    | 'VIDEO_POLL_FAILED'
    | 'VIDEO_DOWNLOAD_FAILED'
    | 'GENERIC'
  missingHostLocalPaths?: string[]
  pendingHostPlanId?: string
  source: 'canvas' | 'agent' | 'upload' | 'frame-capture'
  position: { x: number; y: number }
  aspectRatio?: string
  createdAt: number
  elapsedMs?: number
}

export interface CanvasEdgeData {
  id: string
  source: string
  target: string
  label: string
  role?: CanvasEdgeRole
  sourceIndex?: number
}

export interface CanvasBoardSnapshot {
  version: 1
  workspaceDir: string
  outputDir: string
  nodes: CanvasNodeData[]
  edges: CanvasEdgeData[]
  updatedAt: number
}

export interface StoragePresetItem {
  id: string
  label: string
  path: string
}

export interface StorageStatusSnapshot {
  mode: 'workspace' | 'custom'
  customDir?: string
  workspaceSubDir: string
  separateByType: boolean
  effectiveDir: string
  platform: string
  presets: StoragePresetItem[]
}

export interface ProbeStageResult {
  ok: boolean
  skipped?: boolean
  message: string
  httpStatus?: number
  errorCode?: string
}

export interface HostProbeResult {
  provider: 'oss' | 'cos' | 's3' | 'r2' | 'webhook' | 'free-temp'
  ok: boolean
  upload: ProbeStageResult
  read: ProbeStageResult
  verify: ProbeStageResult
  cleanup: ProbeStageResult
  elapsedMs: number
  errorCode?: string
  errorMessage?: string
  summary: string
}

export interface ConsentPlanFileSummary {
  slotIndex: number
  role: string
  fileName: string
  mediaKind: 'image' | 'audio' | 'video'
  mimeType: string
  byteSize: number
  sha256Short: string
}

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

export interface StudioStatusResponse {
  pluginVersion?: string
  credential: {
    configured: boolean
    baseUrl: string
    apiKeyRef?: string
    discoverySource?: string
    preferredChatModel?: string
    reason?: string
  }
  imageHost: {
    schemaVersion?: 2
    provider: 'none' | 'oss' | 'cos' | 's3' | 'r2' | 'webhook' | 'free-temp'
    uploadMode: 'auto' | 'always-host' | 'data-uri-only'
    configured: boolean
    requiresPerUseConsent: boolean
    hasSecret: boolean
    hasAccessKeyId?: boolean
    accessKeyIdMasked?: string
    accessMode?: 'signed-get' | 'public'
    signedUrlTtlSeconds?: number
    bucket?: string
    region?: string
    customDomain?: string
    endpoint?: string
    addressingStyle?: 'virtual-hosted' | 'path'
    fileFieldName?: string
    responseUrlPath?: string
    allowedDownloadHosts?: string[]
    apiKeyRef?: string
    configVersion?: string
    migrationNotice?: string
    migrationSuggestion?: {
      targetProvider: 'oss' | 'cos'
      bucket?: string
      region?: string
      note: string
    }
  }
  storage?: StorageStatusSnapshot
  defaults: {
    defaultImageModel: string
    defaultEditModel: string
    defaultVideoModel: string
    outputDir: string
  }
  workspaceDir: string
}

export interface ConnectedReferenceItem {
  edgeId: string
  sourceNode: CanvasNodeData
  role: CanvasEdgeRole
  label: string
  previewFilePath?: string
  indexNumber: number
}
