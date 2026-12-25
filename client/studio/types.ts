export type { PromptEnhancePreset } from '../../src/prompt-enhance.js'
export type MediaCategory = 'image' | 'edit' | 'video'

import type { CanvasEdgeRole } from '../../src/canvas-roles.js'
export type { CanvasEdgeRole } from '../../src/canvas-roles.js'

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

import type { ModelDimensionConfig } from '../../src/param-profiles.js'
export type { ModelDimensionConfig, DimensionEncodingMode, RatioOptionSpec, ResolutionTierSpec } from '../../src/param-profiles.js'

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
  kind: 'image' | 'video' | 'audio'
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
  durationMs?: number
  sha256?: string
  taskId?: string
  taskStage?: 'submitting' | 'queued' | 'rendering' | 'downloading'
  progress?: number
  uploadProgress?: string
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
  dimensionSource?: import('../../src/canvas-dimensions.js').DimensionSource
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
  version: 1 | 2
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
  workspaceFallback?: boolean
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
  provider: 'oss' | 'cos' | 's3' | 'r2' | 'webhook' | 'lyrouter-assets'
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
    provider: 'none' | 'oss' | 'cos' | 's3' | 'r2' | 'webhook' | 'lyrouter-assets'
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
