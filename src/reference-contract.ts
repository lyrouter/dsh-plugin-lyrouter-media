import { audioDurationError } from './audio-references.js'
import { inspectAudioBuffer, MAX_AUDIO_BYTES, normalizeAudioMime } from './audio-inspection.js'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, normalize, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ImageHostConfig } from './config.js'
import {
  describeImageHostStatus,
  executePlannedHostUploads,
  ImageHostRequiredError,
  redactSensitiveUrls,
  type ImageHostStatus,
  type MediaKind,
  type PlannedUploadFile,
} from './image-host.js'
import { validateVideoFile, validateImageBuffer } from './storage.js'
import {
  QWEN_IMAGE_3, resolveModelParamProfile, resolveDimensionApiPatch, resolveModelDimensionConfig,
  videoReferenceError, videoReferenceProfile,
} from './param-profiles.js'
import { inspectMediaFile, sniffMediaMime } from './media-inspection.js'

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
}

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ...IMAGE_MIME_BY_EXT,
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
}

/** Per-file threshold for non-Gemini models in `auto` mode when hosting is active. */
const AUTO_HOST_AUDIO_BYTES = 4 * 1024 * 1024

/** Client-side group raw-bytes threshold for URL-capable Gemini models in `auto` mode. */
export const AUTO_IMAGE_GROUP_BYTES = 12 * 1024 * 1024

export class ReferenceContractError extends Error {
  readonly code = 'REFERENCE_CONTRACT_ERROR' as const

  constructor(message: string) {
    super(message)
    this.name = 'ReferenceContractError'
  }
}

export class LyRouterApiError extends Error {
  readonly phase: 'submission' | 'request'
  readonly status: number
  readonly code?: string
  readonly param?: string
  readonly rawMessage: string
  readonly action: string

  constructor(options: {
    phase?: 'submission' | 'request'
    status: number
    code?: string
    param?: string
    rawMessage: string
    action: string
    formattedMessage: string
  }) {
    super(redactSensitiveUrls(options.formattedMessage))
    this.name = 'LyRouterApiError'
    this.phase = options.phase ?? 'request'
    this.status = options.status
    this.code = options.code
    this.param = options.param
    this.rawMessage = redactSensitiveUrls(options.rawMessage)
    this.action = options.action
  }
}

// The generation has already been accepted. Never include a signed URL, CDN
// response body or other download diagnostics in a persisted canvas error.
export class ImageResultDownloadError extends Error {
  constructor(index: number, status?: number) {
    const detail = status ? ` (HTTP ${status})` : ''
    super(`图片已生成，下载第 ${index} 张生成图片失败${detail}。请检查网络，重新生成可能再次计费。`)
    this.name = 'ImageResultDownloadError'
  }
}

export interface ModelCapabilityHint {
  id: string
  api_types?: string[]
  input_modalities?: string[]
  supported_params?: string[]
}

export function inferImageMimeFromUrlOrDataUri(ref: string): string | undefined {
  const trimmed = ref.trim()
  const dataMatch = /^data:([^;,]+)[;,]/i.exec(trimmed)
  if (dataMatch?.[1]) {
    return dataMatch[1].trim().toLowerCase()
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const ext = extname(u.pathname).toLowerCase()
      return IMAGE_MIME_BY_EXT[ext]
    } catch {
      return undefined
    }
  }
  return undefined
}

async function inspectLocalFile(
  workspaceDir: string,
  rawPath: string,
  fallbackKind: MediaKind,
): Promise<{
  absPath: string
  fileName: string
  buf: Buffer | undefined
  byteSize: number
  sha256: string
  mimeType: string
  mediaKind: MediaKind
}> {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawPath)) throw new ReferenceContractError('无法识别参考素材地址，请先导入本地。')
  const absPath = isAbsolute(rawPath) ? normalize(rawPath) : resolve(workspaceDir, rawPath)
  const inspected = await inspectMediaFile(absPath)
  const mimeType = inspected.mime
  if (!mimeType || !mimeType.startsWith(fallbackKind + '/')) {
    throw new ReferenceContractError(`文件「${basename(absPath)}」不是可识别的${fallbackKind}素材。`)
  }
  if (fallbackKind === 'audio' && inspected.size > MAX_AUDIO_BYTES) throw new ReferenceContractError('参考音频单段不能超过 15 MB。')
  const buf = fallbackKind === 'video' ? undefined : await readFile(absPath)
  if (fallbackKind === 'video') await validateVideoFile(absPath, mimeType)
  if (fallbackKind === 'image' && buf) validateImageBuffer(buf, mimeType)
  if (buf && createHash('sha256').update(buf).digest('hex') !== inspected.sha256) throw new ReferenceContractError('参考素材已变化，请重试。')
  return {
    absPath, fileName: basename(absPath), buf, byteSize: inspected.size,
    sha256: inspected.sha256, mimeType, mediaKind: fallbackKind,
  }

}

function inspectDataUri(raw: string, kind: MediaKind): Awaited<ReturnType<typeof inspectLocalFile>> {
  const match = /^data:([^;,]+);base64,([A-Za-z0-9+/]+={0,2})$/i.exec(raw)
  if (!match || match[2].length % 4 === 1) throw new ReferenceContractError('参考素材 data URI 无效。')
  const buf = Buffer.from(match[2], 'base64')
  const rawType = match[1].toLowerCase()
  const mimeType = kind === 'audio' ? normalizeAudioMime(rawType) ?? rawType : rawType
  if (!mimeType.startsWith(kind + '/') || sniffMediaMime(buf) !== mimeType) {
    throw new ReferenceContractError('参考素材 data URI 的内容与格式不符。')
  }
  if (kind === 'image') validateImageBuffer(buf, mimeType)
  const sha256 = createHash('sha256').update(buf).digest('hex')
  return { absPath: 'data:' + mimeType + ':' + sha256, fileName: '内联参考素材', buf, byteSize: buf.length, sha256, mimeType, mediaKind: kind }
}

function decideImageGroup(options: {
  model: string; status: ImageHostStatus; hasUrl: boolean; bytes: number; localCount: number; force?: boolean
}): boolean {
  const { model, status, hasUrl, bytes, localCount, force } = options
  if (isGemini31FlashImageModel(model)) {
    if (hasUrl) throw new ReferenceContractError('该模型仅支持内联参考图，请先导入外链图片。')
    return false
  }
  const hostingEnabled = status.uploadMode !== 'data-uri-only' && status.provider !== 'none'
  const wantUrl = hasUrl || (hostingEnabled && (force || status.uploadMode === 'always-host' || bytes > AUTO_IMAGE_GROUP_BYTES))
  if (wantUrl && localCount && (!hostingEnabled || !status.configured)) {
    throw new ImageHostRequiredError({ model, localPaths: [], upstreamMessage: '整组参考图需要 HTTPS 链接，请检查托管配置或先将外链导入本地。' })
  }
  return wantUrl
}

function validateHttps(value: string): void {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && url.hostname && !url.username && !url.password) return
  } catch {}
  throw new ReferenceContractError('参考素材必须使用有效 HTTPS 链接。')
}

export function isGemini31FlashImageModel(modelId: string): boolean {
  const lower = modelId.toLowerCase()
  return lower.includes('gemini-3.1-flash-image') || lower.includes('gemini-3-1-flash-image')
}

export function isGeminiUrlCapableEditModel(modelId: string): boolean {
  const lower = modelId.toLowerCase()
  if (isGemini31FlashImageModel(lower)) return false
  return (
    lower.includes('nano-banana-3') ||
    lower.includes('nano-banana-2.1') ||
    lower.includes('nano-banana-2-1') ||
    lower.includes('gemini-3-pro-image') ||
    (lower.includes('gemini') && lower.includes('image'))
  )
}

export function checkModelSupportsImageReferences(
  modelId: string,
  modelMeta?: ModelCapabilityHint,
): boolean {
  const lower = modelId.toLowerCase()
  if (
    lower.includes('nano-banana') ||
    lower.includes('gemini-3-pro-image') ||
    lower.includes('gemini-3.1-flash-image') ||
    lower.includes('gpt-image') ||
    lower.includes('seedream') ||
    lower.includes('qwen-image') ||
    lower.includes('minimax-h3-image')
  ) {
    return true
  }
  if (!modelMeta) return true
  const apis = modelMeta.api_types ?? []
  const inputs = modelMeta.input_modalities ?? []
  const params = modelMeta.supported_params ?? []
  return (
    apis.includes('images_edits') ||
    ((apis.includes('images_generations') || apis.includes('images')) &&
      (inputs.includes('image') || params.includes('image') || params.includes('images')))
  )
}

function isTruthyParam(val: unknown): boolean {
  return val === true || val === 'true' || val === 1 || val === '1'
}

export function resolveQwen3Size(params: Record<string, unknown>, editing: boolean): string | undefined {
  const { n, prompt_extend_mode: mode, size, aspect_ratio: ratio } = params
  if (params.mask != null) throw new ReferenceContractError('Qwen Image 3.0 不支持蒙版 (mask)。')
  if (params.image != null || params.images != null || params.reference_image != null) {
    throw new ReferenceContractError('Qwen Image 3.0 请通过改图工具或画布连线提供参考图。')
  }
  if (n != null && (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 6)) {
    throw new ReferenceContractError('Qwen Image 3.0 单次生成张数 n 必须为 1–6 的整数。')
  }
  if (mode != null && mode !== 'direct' && mode !== 'agent') {
    throw new ReferenceContractError('prompt_extend_mode 仅支持 direct 或 agent。')
  }
  if (editing && mode === 'agent') throw new ReferenceContractError('Qwen Image 3.0 的 agent 模式仅用于纯文生图。')
  for (const key of ['enable_thinking', 'prompt_extend']) {
    if (params[key] != null && typeof params[key] !== 'boolean') throw new ReferenceContractError(key + ' 必须为布尔值。')
  }
  const { seed, negative_prompt, response_format } = params
  if (seed != null && (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 2147483647)) {
    throw new ReferenceContractError('Qwen Image 3.0 的 seed 必须是 0 至 2147483647 的整数。')
  }
  if (negative_prompt != null && typeof negative_prompt !== 'string') {
    throw new ReferenceContractError('Qwen Image 3.0 的 negative_prompt 必须为文本。')
  }
  if (response_format != null && response_format !== 'url' && response_format !== 'b64_json') {
    throw new ReferenceContractError('Qwen Image 3.0 的 response_format 仅支持 url 或 b64_json。')
  }
  const config = resolveModelDimensionConfig(QWEN_IMAGE_3, false)
  if (ratio != null && !config.ratios.some(r => r.value === ratio)) {
    throw new ReferenceContractError('Qwen Image 3.0 不支持该预设比例，请使用具体像素尺寸。')
  }
  const raw = typeof size === 'string' ? size.trim().toUpperCase() : ''
  if (size == null || raw === 'AUTO' || raw === '1K' || raw === '2K') {
    return resolveDimensionApiPatch(config, typeof ratio === 'string' ? ratio : undefined, raw === 'AUTO' ? undefined : raw).size
  }
  const match = /^(\d+)[X*×](\d+)$/.exec(raw)
  const w = Number(match?.[1]), h = Number(match?.[2])
  if (!match || w * h < 512 ** 2 || w * h > 2048 ** 2 || Math.max(w, h) > Math.min(w, h) * 8) {
    throw new ReferenceContractError('Qwen Image 3.0 需要 1K、2K 或具体宽高，总像素在 512²–2048² 之间，长短边比不超过 8:1。')
  }
  return w + 'x' + h
}

export function validateImageEditPreFlight(options: {
  model: string
  modelMeta?: ModelCapabilityHint
  sourceInputs: string[]
  maskInput?: string
  size?: string
  extraParams?: Record<string, unknown>
}): void {
  const { model, modelMeta, sourceInputs, maskInput, size, extraParams } = options
  const lower = model.toLowerCase()

  if (!checkModelSupportsImageReferences(model, modelMeta)) {
    throw new ReferenceContractError(
      `当前所选模型 (${model}) 不支持参考图编辑/参考生图。请切换为支持参考图的模型（如 Gemini Nano Banana 3、Gemini 3 Pro Image、Doubao Seedream 5.5、Qwen Image、MiniMax H3 Image 或 GPT-Image），避免静默更换模型。`,
    )
  }

  if (sourceInputs.length === 0) {
    throw new ReferenceContractError('改图/参考生图至少需要提供 1 张参考源图。')
  }

  const hasMask = Boolean(maskInput && maskInput.trim().length > 0)
  const taskVal =
    typeof extraParams?.task === 'string' && extraParams.task.trim()
      ? extraParams.task.trim()
      : undefined

  if (lower.includes('gemini-nano-banana-3') || lower.includes('nano-banana-3')) {
    const maxCount = hasMask ? 13 : 14
    if (sourceInputs.length > maxCount) {
      throw new ReferenceContractError(
        `Nano Banana 3 ${hasMask ? '带蒙版 (mask) 编辑最多支持 13 张' : '普通编辑最多支持 14 张'}参考源图（当前传入 ${sourceInputs.length} 张）。`,
      )
    }
    if (hasMask) {
      const trimmedMask = maskInput!.trim()
      if (/^https?:\/\//i.test(trimmedMask)) {
        throw new ReferenceContractError(
          'Nano Banana 3 的蒙版 (mask) 必须为与底图同尺寸的本地内联二值 PNG（data:image/png;base64,...），不支持远程 URL 蒙版。',
        )
      }
      if (/^data:/i.test(trimmedMask) && !/^data:image\/png[;,]/i.test(trimmedMask)) {
        throw new ReferenceContractError(
          'Nano Banana 3 的蒙版 (mask) 必须为 PNG 格式 (data:image/png;base64,...)。',
        )
      }
      // The request builder omits both size and aspect_ratio for masks, even
      // when the preceding regular edit used a 4K or 8K preset.
      if (taskVal) {
        throw new ReferenceContractError(
          `Nano Banana 3 带蒙版 (mask) 编辑与任务模式 (task="${taskVal}") 互斥，请关闭任务模式或移除蒙版。`,
        )
      }
    }
  }

  if (isGemini31FlashImageModel(lower)) {
    if (hasMask) {
      throw new ReferenceContractError(
        'Gemini 3.1 Flash Image 不支持蒙版 (mask) 参数，请改用 Gemini Nano Banana 3。',
      )
    }
    if (sourceInputs.length > 14) {
      throw new ReferenceContractError(
        `Gemini 3.1 Flash Image 最多支持 14 张参考图（当前传入 ${sourceInputs.length} 张）。`,
      )
    }
    const remoteIdx = sourceInputs.findIndex(s => /^https?:\/\//i.test(s.trim()))
    if (remoteIdx !== -1) {
      throw new ReferenceContractError(
        `Gemini 3.1 Flash Image 当前网关转换器仅支持内联 (data URI) 参考图，不支持远程 URL（第 ${remoteIdx + 1} 张为远程链接，直接提交会被网关丢弃参考图）。请先将图片保存/上传至画布本地，或切换为 Nano Banana 3 / Gemini 3 Pro Image。`,
      )
    }
  }

  if (
    (lower.includes('gemini-3-pro-image') || lower.includes('nano-banana-2.1')) &&
    sourceInputs.length > 14
  ) {
    throw new ReferenceContractError(
      `${model} 最多支持 14 张参考图（当前传入 ${sourceInputs.length} 张）。`,
    )
  }

  if (lower.includes('qwen-image')) {
    const name = model === QWEN_IMAGE_3 ? 'Qwen Image 3.0' : 'Qwen Image 2.0'
    if (model === QWEN_IMAGE_3) {
      resolveQwen3Size({ ...extraParams, size: size ?? extraParams?.size }, true)
      if (sourceInputs.some(s => !s?.trim())) throw new ReferenceContractError('Qwen Image 3.0 参考图不能为空。')
    }
    if (hasMask) {
      throw new ReferenceContractError(`${name} 当前网关编辑适配器不支持蒙版 (mask) 参数。`)
    }
    if (sourceInputs.length > 3) {
      throw new ReferenceContractError(
        `${name} 系列最多支持 3 张参考图（当前传入 ${sourceInputs.length} 张）。`,
      )
    }
  }

  if (lower.includes('seedream')) {
    if (hasMask) {
      throw new ReferenceContractError('Doubao Seedream 系列不支持蒙版 (mask) 参数。')
    }
    if (isTruthyParam(extraParams?.layer_decomposition)) {
      if (sourceInputs.length > 1) {
        throw new ReferenceContractError(
          `Doubao Seedream 开启图层拆分 (layer_decomposition) 时仅支持 1 张底图（当前传入 ${sourceInputs.length} 张）。`,
        )
      }
    } else if (sourceInputs.length > 10) {
      throw new ReferenceContractError(
        `Doubao Seedream 参考图生成最多支持 10 张参考图（当前传入 ${sourceInputs.length} 张）。`,
      )
    }
  }

  if (lower.includes('minimax-h3-image')) {
    if (hasMask) {
      throw new ReferenceContractError(
        'MiniMax H3 Image 禁止使用蒙版 (mask) 参数，请移除蒙版或改用 Gemini Nano Banana 3。',
      )
    }
    if (sourceInputs.length > 16) {
      throw new ReferenceContractError(
        `MiniMax H3 Image 最多支持 16 张参考图（当前传入 ${sourceInputs.length} 张）。`,
      )
    }
  }

  if (lower.includes('gpt-image') && sourceInputs.length > 16) {
    throw new ReferenceContractError(
      `GPT-Image 系列最多支持 16 张参考图（当前传入 ${sourceInputs.length} 张）。`,
    )
  }
}

export interface PreparedImageSourceItem {
  value: string
  mimeType?: string
  localAbsPath?: string
  byteSize?: number
  isPublicUrl: boolean
}

export interface PreparedImageEditGroup {
  sources: PreparedImageSourceItem[]
  maskValue?: string
  maskLocalAbsPath?: string
  hostStatus: ImageHostStatus
}

// Local image inputs belong to the submitting session. A global board's current
// directory is not evidence of where a historical relative path came from.
export function bindImagePath(value: string, workspace?: string): string | undefined {
  const path = value.trim()
  if (!path || isAbsolute(path) || /^(?:data:|[a-z][a-z0-9+.-]*:\/\/)/i.test(path)) return path
  return workspace && isAbsolute(workspace) ? resolve(workspace, path) : undefined
}

export function bindImageInputs(params: Record<string, unknown>, workspace?: string): Record<string, unknown> {
  const refs = params._agentUnlinkedImageRefs
  if (!Array.isArray(refs) && typeof params._imagePath !== 'string') return params
  const result = { ...params }
  if (typeof params._imagePath === 'string') {
    const path = bindImagePath(params._imagePath, workspace)
    if (path === undefined) {
      delete result._imagePath
      result._needsSourceImage = true
    } else result._imagePath = path
  }
  if (Array.isArray(refs)) {
    result._agentUnlinkedImageRefs = refs.flatMap(ref => {
      if (typeof ref?.path !== 'string') return [ref]
      const path = bindImagePath(ref.path, workspace)
      if (path !== undefined) return [{ ...ref, path }]
      // Extra sources need their original position, even when unrecoverable.
      if (ref.role === 'edit_extra') return [{ ...ref, path: null }]
      if (ref.role === 'mask') result._needsMask = true
      if (ref.role === 'edit_source') result._needsSourceImage = true
      return []
    })
  }
  return result
}

type RawImageSlot =
  | { kind: 'https'; raw: string; mimeType?: string }
  | { kind: 'http'; raw: string; mimeType?: string }
  | { kind: 'data'; raw: string; mimeType?: string }
  | {
      kind: 'local'
      raw: string
      absPath: string
      fileName: string
      buf: Buffer | undefined
      byteSize: number
      sha256: string
      mimeType: string
      mediaKind: MediaKind
    }

/**
 * Plan → Consent → Execute for image edit references.
 * Calculates the ENTIRE upload list before any network upload occurs!
 */
export async function prepareImageEditGroup(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  workspaceDir: string
  model: string
  modelMeta?: ModelCapabilityHint
  sourceInputs: string[]
  maskInput?: string
  size?: string
  extraParams?: Record<string, unknown>
  forceUploadAllLocals?: boolean
  purpose?: string
  nodeId?: string
  taskKind?: 'image' | 'video'
  taskInputSignature?: string
  expectedInputCount?: number
  lyrouterApiKey?: string
  beforeUpload?: () => Promise<void>
  onUploadProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}): Promise<PreparedImageEditGroup> {
  const {
    ctx,
    baseConfig,
    workspaceDir,
    model,
    modelMeta,
    sourceInputs,
    maskInput,
    size,
    extraParams,
    forceUploadAllLocals,
    purpose = 'image-edit',
    nodeId,
    taskKind,
    taskInputSignature,
    expectedInputCount,
    signal,
  } = options

  validateImageEditPreFlight({
    model,
    modelMeta,
    sourceInputs,
    maskInput,
    size,
    extraParams,
  })

  const hostStatus = await describeImageHostStatus(ctx, baseConfig)
  // Mask is ALWAYS prepared independently as an inline PNG data URI (never uploaded to any host)
  let maskValue: string | undefined
  let maskLocalAbsPath: string | undefined
  if (maskInput && maskInput.trim().length > 0) {
    const trimmedMask = maskInput.trim()
    if (trimmedMask.startsWith('data:')) {
      const mask = inspectDataUri(trimmedMask, 'image')
      if (model.toLowerCase().includes('nano-banana-3') && mask.mimeType !== 'image/png') throw new ReferenceContractError('Nano Banana 3 蒙版必须为 PNG 图片。')
      maskValue = trimmedMask
    } else if (/^https?:\/\//i.test(trimmedMask)) {
      validateHttps(trimmedMask)
      maskValue = trimmedMask
    } else {
      const maskLocal = await inspectLocalFile(workspaceDir, trimmedMask, 'image')
      maskLocalAbsPath = maskLocal.absPath
      if (
        (model.toLowerCase().includes('nano-banana-3') ||
          model.toLowerCase().includes('gemini-nano-banana-3')) &&
        maskLocal.mimeType !== 'image/png'
      ) {
        throw new ReferenceContractError(
          `Nano Banana 3 的蒙版 (mask) 必须为二值 PNG 图片（当前文件实际格式为 ${maskLocal.mimeType}）。`,
        )
      }
      maskValue = `data:${maskLocal.mimeType};base64,${maskLocal.buf!.toString('base64')}`
    }
  }

  // Inspect all source slots locally first (0 network calls)
  const slots: RawImageSlot[] = await Promise.all(
    sourceInputs.map(async (rawInput): Promise<RawImageSlot> => {
      const trimmed = rawInput.trim()
      if (/^https:\/\//i.test(trimmed)) {
        validateHttps(trimmed)
        return { kind: 'https', raw: trimmed, mimeType: inferImageMimeFromUrlOrDataUri(trimmed) }
      }
      if (/^http:\/\//i.test(trimmed)) {
        return { kind: 'http', raw: trimmed, mimeType: inferImageMimeFromUrlOrDataUri(trimmed) }
      }
      if (/^data:/i.test(trimmed)) {
        return { kind: 'local', raw: trimmed, ...inspectDataUri(trimmed, 'image') }
      }
      const local = await inspectLocalFile(workspaceDir, trimmed, 'image')
      return { kind: 'local', raw: trimmed, ...local }
    }),
  )

  // Case A: Gemini 3.1 Flash -> strictly inline `data:` URIs only (0 uploads ever)
  if (isGemini31FlashImageModel(model)) {
    const sources: PreparedImageSourceItem[] = slots.map(slot => {
      if (slot.kind === 'local') {
        return {
          value: `data:${slot.mimeType};base64,${slot.buf!.toString('base64')}`,
          mimeType: slot.mimeType,
          localAbsPath: slot.absPath.startsWith('data:') ? undefined : slot.absPath,
          byteSize: slot.byteSize,
          isPublicUrl: false,
        }
      }
      if (slot.kind === 'data') {
        return { value: slot.raw, mimeType: slot.mimeType, isPublicUrl: false }
      }
      throw new ReferenceContractError(
        `Gemini 3.1 Flash Image 仅支持本地内联参考图，不支持远程 URL。`,
      )
    })
    return { sources, maskValue, maskLocalAbsPath, hostStatus }
  }

  const uploadSlotIndices = new Set<number>()
  if (slots.some(slot => slot.kind === 'http')) throw new ReferenceContractError('参考图必须使用 HTTPS 链接。')
  if (isGeminiUrlCapableEditModel(model) && slots.some(slot => slot.kind === 'https' && !slot.mimeType)) {
    throw new ReferenceContractError('无法识别远程参考图格式，请使用带图片扩展名的 HTTPS 链接或先导入本地。')
  }
  const localSlots = slots.filter(slot => slot.kind === 'local')
  if (decideImageGroup({
    model, status: hostStatus, hasUrl: slots.some(slot => slot.kind === 'https'),
    bytes: localSlots.reduce((total, slot) => total + slot.byteSize, 0),
    localCount: localSlots.length, force: forceUploadAllLocals,
  })) {
    slots.forEach((slot, idx) => { if (slot.kind === 'local') uploadSlotIndices.add(idx) })
  }

  const slotSummaryHash = createHash('sha256')
    .update(
      JSON.stringify({
        model,
        maskSha: maskValue ? createHash('sha256').update(maskValue).digest('hex') : '',
        slots: slots.map((s, idx) => ({
          idx,
          role: idx === 0 ? '源图' : `参考图 #${idx + 1}`,
          disposition: uploadSlotIndices.has(idx)
            ? 'upload'
            : s.kind === 'https' || s.kind === 'http'
              ? 'existing-url'
              : 'direct',
          sig: s.kind === 'local' ? `${s.absPath}:${s.sha256}` : s.raw.slice(0, 128),
        })),
      }),
    )
    .digest('hex')

  // Execute uploads only after whole-batch preflight.
  let urlByAbsPath = new Map<string, string>()
  if (uploadSlotIndices.size > 0) {
    const plannedItems: PlannedUploadFile[] = []
    for (const idx of Array.from(uploadSlotIndices).sort((a, b) => a - b)) {
      const s = slots[idx]!
      if (s.kind !== 'local') continue
      plannedItems.push({
        slotIndex: idx,
        role: idx === 0 ? '源图' : `参考图 #${idx + 1}`,
        absPath: s.absPath,
        fileName: s.fileName,
        mediaKind: s.mediaKind,
        mimeType: s.mimeType,
        byteSize: s.byteSize,
        sha256: s.sha256,
        bytes: s.buf,
      })
    }

    const executed = await executePlannedHostUploads({
      ctx,
      baseConfig,
      workspaceDir,
      model,
      purpose,
      forceUploadAllLocals: Boolean(forceUploadAllLocals),
      slotSummaryHash,
      taskKind: taskKind ?? 'image',
      taskInputSignature,
      expectedInputCount,
      items: plannedItems,
      configVersion: hostStatus.configVersion, lyrouterApiKey: options.lyrouterApiKey,
      beforeUpload: options.beforeUpload, onUploadProgress: options.onUploadProgress,
      nodeId,
      signal,
    })
    urlByAbsPath = executed.urlByAbsPath
  }

  // Fill back into exact slot order
  const sources: PreparedImageSourceItem[] = slots.map((slot, idx) => {
    if (slot.kind === 'https' || slot.kind === 'http') {
      return { value: slot.raw, mimeType: slot.mimeType, isPublicUrl: true }
    }
    if (slot.kind === 'data') {
      return { value: slot.raw, mimeType: slot.mimeType, isPublicUrl: false }
    }
    if (uploadSlotIndices.has(idx)) {
      const url = urlByAbsPath.get(slot.absPath)
      if (!url) {
        throw new ReferenceContractError(`第 ${idx + 1} 张参考图未获取到托管链接。`)
      }
      if (!/^https:\/\//i.test(url)) {
        throw new ReferenceContractError(
          `${model} URL 编辑模式要求托管服务返回 https:// 链接，但当前服务返回了非 HTTPS 地址。请改用 HTTPS 自有存储或切换为直接提交。`,
        )
      }
      return {
        value: url,
        mimeType: slot.mimeType,
        localAbsPath: slot.absPath.startsWith('data:') ? undefined : slot.absPath,
        byteSize: slot.byteSize,
        isPublicUrl: true,
      }
    }
    return {
      value: `data:${slot.mimeType};base64,${slot.buf!.toString('base64')}`,
      mimeType: slot.mimeType,
      localAbsPath: slot.absPath.startsWith('data:') ? undefined : slot.absPath,
      byteSize: slot.byteSize,
      isPublicUrl: false,
    }
  })

  return { sources, maskValue, maskLocalAbsPath, hostStatus }
}

// Never choose one source silently when paths, wires and advanced JSON disagree.
export function orderedReferences(field: string, ...sources: unknown[]): string[] {
  let result: string[] = []
  const explicitClear = field === 'reference_audio' && sources.some(value =>
    value === null || value === '' || (Array.isArray(value) && !value.length))
  for (const source of sources) {
    if (source == null || source === '') continue
    const list = (Array.isArray(source) ? source : [source]).map(value => {
      if (typeof value !== 'string' || !value.trim()) throw new ReferenceContractError(`参考素材字段 ${field} 格式无效。`)
      return value.trim()
    })
    if (!list.length) continue
    if (explicitClear || (result.length && JSON.stringify(result) !== JSON.stringify(list))) {
      throw new ReferenceContractError(`请只用一种方式指定 ${field}，避免遗漏参考素材。`)
    }
    result = list
  }
  return result
}

export function singleOrList(items: string[]): string | string[] | undefined {
  return items.length > 1 ? items : items[0]
}

export function validateVideoReferencePreFlight(options: {
  model: string
  firstFrameInputs: string[]
  lastFrameInputs: string[]
  referenceImageInputs: string[]
  inputReferenceInputs: string[]
  referenceAudioInput?: string | string[]
  taskType?: unknown
}): void {
  const {
    model,
    firstFrameInputs,
    lastFrameInputs,
    referenceImageInputs,
    inputReferenceInputs,
    referenceAudioInput,
  } = options
  const lower = model.toLowerCase()

  const audios = orderedReferences('reference_audio', referenceAudioInput)
  const refImgCount = referenceImageInputs.length
  const inputRefCount = inputReferenceInputs.length
  const hasAudio = audios.length > 0
  const hasFirst = firstFrameInputs.length > 0
  const hasLast = lastFrameInputs.length > 0
  const profile = videoReferenceProfile(model)
  const conflict = videoReferenceError(model, {
    first: firstFrameInputs.length, last: lastFrameInputs.length,
    images: refImgCount, videos: inputRefCount, audios: audios.length,
  }, options.taskType)
  if (conflict) throw new ReferenceContractError(conflict)
  // Unprofiled models keep the single-value transport; never truncate multiple inputs.
  if (!profile) {
    if (firstFrameInputs.length > 1 || lastFrameInputs.length > 1) {
      throw new ReferenceContractError('首帧和尾帧各只能使用一张图片。')
    }
    if (audios.length > 1) throw new ReferenceContractError('当前模型仅支持单段参考音频。')
  }

  if (lower.includes('happyhorse')) {
    const isT2V = /(?:^|[-_./])t2v(?:$|[-_./])/i.test(lower)
    const isI2V = /(?:^|[-_./])i2v(?:$|[-_./])/i.test(lower)
    const isR2V = /(?:^|[-_./])r2v(?:$|[-_./])/i.test(lower)

    if (hasLast || inputRefCount > 0 || hasAudio) {
      throw new ReferenceContractError(
        `${model} 不支持尾帧 (last_frame)、参考视频 (input_reference) 或参考音频 (reference_audio)。`,
      )
    }
    if (isT2V) {
      if (hasFirst || refImgCount > 0) {
        throw new ReferenceContractError(
          `${model} 为纯文生视频 (T2V) 型号，不支持传入首帧或主体参考图。请切换为 I2V / R2V 型号或其他支持参考图的视频模型。`,
        )
      }
    } else if (isI2V) {
      if (refImgCount > 0) {
        throw new ReferenceContractError(
          `${model} 为首帧图生视频 (I2V) 型号，仅支持 1 张「首帧」(first_frame)，不支持「主体参考图」(reference_image)。`,
        )
      }
    } else if (isR2V) {
      if (hasFirst) {
        throw new ReferenceContractError(
          `${model} 为主体参考生视频 (R2V) 型号，仅接收 1–9 张「参考图」(reference_image)，不支持「首帧」(first_frame)。`,
        )
      }
      if (refImgCount > 9) {
        throw new ReferenceContractError(
          `${model} 最多支持 9 张主体参考图（当前传入 ${refImgCount} 张）。`,
        )
      }
    } else {
      if (hasFirst && refImgCount > 0) {
        throw new ReferenceContractError(
          `${model} 的「首帧模式」(I2V) 与「主体参考图模式」(R2V) 互斥，不能同时连接首帧与主体参考图。`,
        )
      }
      if (refImgCount > 9) {
        throw new ReferenceContractError(
          `${model} 最多支持 9 张主体参考图（当前传入 ${refImgCount} 张）。`,
        )
      }
    }
  }

  if (profile && lower.includes('magi-2')) {
    const allMagiRefs = [
      ...firstFrameInputs,
      ...lastFrameInputs,
      ...referenceImageInputs,
      ...inputReferenceInputs,
      ...audios,
    ]
    const nonHttpsUrl = allMagiRefs.find(r => /^http:\/\//i.test(r.trim()))
    if (nonHttpsUrl) {
      throw new ReferenceContractError(
        `Magi-2 要求所有远程参考素材链接必须为 https:// 加密协议。`,
      )
    }
  }
  if (profile || lower.includes('happyhorse')) {
    const known = resolveModelParamProfile({ id: model, output_modalities: ['video'] }).supportedParams
    const roles = [
      [hasFirst, 'first_frame'], [hasLast, 'last_frame'], [refImgCount > 0, 'reference_image'],
      [inputRefCount > 0, 'input_reference'], [hasAudio, 'reference_audio'],
    ] as const
    const unsupported = roles.find(([used, field]) => used && !known.includes(field))
    if (unsupported) throw new ReferenceContractError(`当前模型不支持参考素材字段 ${unsupported[1]}。`)
  }
}

export interface PreparedVideoItem {
  sha256?: string
  durationMs?: number
  value: string
  localAbsPath?: string
  byteSize?: number
  isPublicUrl: boolean
}

export interface PreparedVideoReferences {
  firstFrame?: PreparedVideoItem
  lastFrame?: PreparedVideoItem
  referenceImages: PreparedVideoItem[]
  inputReferences: PreparedVideoItem[]
  referenceAudios: PreparedVideoItem[]
  referenceAudio?: PreparedVideoItem
  hostStatus: ImageHostStatus
}

export function preparedVideoFields(group: PreparedVideoReferences) {
  return {
    firstFrame: group.firstFrame?.value,
    lastFrame: group.lastFrame?.value,
    referenceImages: group.referenceImages.map(item => item.value),
    inputReference: singleOrList(group.inputReferences.map(item => item.value)),
    referenceAudio: singleOrList(group.referenceAudios.map(item => item.value)),
  }
}

interface VideoSlotDescriptor {
  key: 'firstFrame' | 'lastFrame' | 'referenceImage' | 'inputReference' | 'referenceAudio'
  arrayIndex?: number
  roleLabel: string
  requirePublicHttpsUrl: boolean
  fallbackKind: MediaKind
  rawInput: string
}

/**
 * Plan → Consent → Execute for video reference slots (images, videos, audio).
 * Computes the complete upload list across ALL slots BEFORE sending the first byte!
 */
export async function prepareVideoReferences(options: {
  ctx: Context
  baseConfig: ImageHostConfig
  workspaceDir: string
  model: string
  firstFrameInputs: string[]
  lastFrameInputs: string[]
  referenceImageInputs: string[]
  inputReferenceInputs: string[]
  referenceAudioInput?: string | string[]
  taskType?: unknown
  forceUploadAllLocals?: boolean
  purpose?: string
  nodeId?: string
  taskKind?: 'image' | 'video'
  taskInputSignature?: string
  expectedInputCount?: number
  lyrouterApiKey?: string
  beforeUpload?: () => Promise<void>
  onUploadProgress?: (done: number, total: number) => void
  signal?: AbortSignal
}): Promise<PreparedVideoReferences> {
  const {
    ctx,
    baseConfig,
    workspaceDir,
    model,
    firstFrameInputs,
    lastFrameInputs,
    referenceImageInputs,
    inputReferenceInputs,
    referenceAudioInput,
    forceUploadAllLocals,
    purpose = 'video-generate',
    nodeId,
    taskKind,
    taskInputSignature,
    expectedInputCount,
    signal,
  } = options

  validateVideoReferencePreFlight({
    model,
    firstFrameInputs,
    lastFrameInputs,
    referenceImageInputs,
    inputReferenceInputs,
    referenceAudioInput,
    taskType: options.taskType,
  })

  const hostStatus = await describeImageHostStatus(ctx, baseConfig)
  const lower = model.toLowerCase()
  const magiSupportsInlineAudio = lower.includes('magi-2')
  const hasAnyHostOption =
    hostStatus.uploadMode !== 'data-uri-only' &&
    hostStatus.configured

  const descriptors: VideoSlotDescriptor[] = []
  if (firstFrameInputs[0]) {
    descriptors.push({
      key: 'firstFrame',
      roleLabel: '首帧',
      requirePublicHttpsUrl: false,
      fallbackKind: 'image',
      rawInput: firstFrameInputs[0],
    })
  }
  if (lastFrameInputs[0]) {
    descriptors.push({
      key: 'lastFrame',
      roleLabel: '尾帧',
      requirePublicHttpsUrl: false,
      fallbackKind: 'image',
      rawInput: lastFrameInputs[0],
    })
  }
  referenceImageInputs.forEach((raw, idx) => {
    descriptors.push({
      key: 'referenceImage',
      arrayIndex: idx,
      roleLabel: referenceImageInputs.length > 1 ? `主体参考图 #${idx + 1}` : '主体参考图',
      requirePublicHttpsUrl: false,
      fallbackKind: 'image',
      rawInput: raw,
    })
  })
  inputReferenceInputs.forEach((raw, idx) => {
    descriptors.push({
      key: 'inputReference',
      arrayIndex: idx,
      roleLabel: inputReferenceInputs.length > 1 ? `参考视频 #${idx + 1}` : '参考视频',
      requirePublicHttpsUrl: true,
      fallbackKind: 'video',
      rawInput: raw,
    })
  })
  orderedReferences('reference_audio', referenceAudioInput).forEach((rawInput, idx, inputs) => {
    descriptors.push({
      key: 'referenceAudio',
      arrayIndex: idx,
      roleLabel: inputs.length > 1 ? `参考音频 #${idx + 1}` : '参考音频',
      requirePublicHttpsUrl: !magiSupportsInlineAudio,
      fallbackKind: 'audio',
      rawInput,
    })
  })

  type InspectedVideoSlot =
    | { desc: VideoSlotDescriptor; mode: 'existing'; item: PreparedVideoItem }
    | {
        desc: VideoSlotDescriptor
        mode: 'local'
        needUpload: boolean
        local: Awaited<ReturnType<typeof inspectLocalFile>>
      }

  const inspectSlot = async (desc: VideoSlotDescriptor): Promise<InspectedVideoSlot> => {
      const trimmed = desc.rawInput.trim()
      if (/^https?:\/\//i.test(trimmed)) {
        if (!/^https:\/\//i.test(trimmed)) {
          throw new ReferenceContractError(
            `${desc.roleLabel}要求使用 https:// 加密链接。`,
          )
        }
        validateHttps(trimmed)
        return { desc, mode: 'existing', item: { value: trimmed, isPublicUrl: true } }
      }
      if (trimmed.startsWith('asset://')) throw new ReferenceContractError('无法解析参考素材，请先导入本地。')
      const local = /^data:/i.test(trimmed)
        ? inspectDataUri(trimmed, desc.fallbackKind)
        : await inspectLocalFile(workspaceDir, trimmed, desc.fallbackKind)
      if (desc.requirePublicHttpsUrl) {
        if (!hasAnyHostOption) {
          throw new ImageHostRequiredError({
            model,
            localPaths: [local.absPath],
            upstreamMessage:
              hostStatus.uploadMode === 'data-uri-only'
                ? `当前已设为「仅直传，不使用图床」，但${desc.roleLabel}必须使用公网 https:// 链接。请切换到 LYRouter 官方素材库、自有存储或直接提供可用链接。`
                : `${desc.roleLabel}必须使用公网 https:// 链接，不支持本地 Base64 直传。请配置 LYRouter 官方素材库、自有对象存储或提供可用链接。`,
          })
        }
        return { desc, mode: 'local', needUpload: true, local }
      }

      const needUpload =
        hasAnyHostOption &&
        (Boolean(forceUploadAllLocals) ||
          hostStatus.uploadMode === 'always-host' ||
          (hostStatus.uploadMode === 'auto' && local.byteSize >= AUTO_HOST_AUDIO_BYTES))
      return { desc, mode: 'local', needUpload, local }
  }
  const inspected: InspectedVideoSlot[] = []
  for (const desc of descriptors) inspected.push(await inspectSlot(desc))

  const audioDurations = inspected.filter(slot => slot.desc.key === 'referenceAudio').map((slot, i) => {
    if (slot.mode === 'existing') return undefined
    try {
      return inspectAudioBuffer(slot.local.buf!, slot.local.mimeType).durationMs
    } catch (err) {
      throw new ReferenceContractError('音频 ' + (i + 1) + '：' + (err instanceof Error ? err.message : '无法读取文件。'))
    }
  })
  const durationError = audioDurationError(model, audioDurations)
  if (durationError) throw new ReferenceContractError(durationError)

  const pictureSlots = inspected.filter(slot => slot.desc.fallbackKind === 'image')
  const localPictures = pictureSlots.filter(slot => slot.mode === 'local')
  const groupHttps = decideImageGroup({
    model, status: hostStatus, hasUrl: pictureSlots.some(slot => slot.mode === 'existing'),
    bytes: localPictures.reduce((total, slot) => total + slot.local.byteSize, 0),
    localCount: localPictures.length, force: forceUploadAllLocals,
  })
  for (const slot of localPictures) slot.needUpload = groupHttps

  const videoSlotSummaryHash = createHash('sha256')
    .update(
      JSON.stringify({
        model,
        slots: inspected.map((slot, idx) => ({
          idx,
          role: slot.desc.roleLabel,
          disposition:
            slot.mode === 'existing' ? 'existing-url' : slot.needUpload ? 'upload' : 'direct',
          sig:
            slot.mode === 'local'
              ? `${slot.local.absPath}:${slot.local.sha256}`
              : slot.item.value.slice(0, 128),
        })),
      }),
    )
    .digest('hex')

  // Collect ALL upload slots first (0 bytes uploaded yet!)
  const plannedUploads: PlannedUploadFile[] = []
  inspected.forEach((slot, idx) => {
    if (slot.mode === 'local' && slot.needUpload) {
      plannedUploads.push({
        slotIndex: idx,
        role: slot.desc.roleLabel,
        absPath: slot.local.absPath,
        fileName: slot.local.fileName,
        mediaKind: slot.local.mediaKind,
        mimeType: slot.local.mimeType,
        byteSize: slot.local.byteSize,
        sha256: slot.local.sha256,
        bytes: slot.local.buf,
      })
    }
  })

  let urlByAbsPath = new Map<string, string>()
  if (plannedUploads.length > 0) {
    const executed = await executePlannedHostUploads({
      ctx,
      baseConfig,
      workspaceDir,
      model,
      purpose,
      forceUploadAllLocals: Boolean(forceUploadAllLocals),
      slotSummaryHash: videoSlotSummaryHash,
      taskKind: taskKind ?? 'video',
      taskInputSignature,
      expectedInputCount,
      items: plannedUploads,
      configVersion: hostStatus.configVersion, lyrouterApiKey: options.lyrouterApiKey,
      beforeUpload: options.beforeUpload, onUploadProgress: options.onUploadProgress,
      nodeId,
      signal,
    })
    urlByAbsPath = executed.urlByAbsPath
  }

  let firstFrame: PreparedVideoItem | undefined
  let lastFrame: PreparedVideoItem | undefined
  const referenceImages: PreparedVideoItem[] = []
  const inputReferences: PreparedVideoItem[] = []
  const referenceAudios: PreparedVideoItem[] = []

  for (const slot of inspected) {
    let resolvedItem: PreparedVideoItem
    if (slot.mode === 'existing') {
      resolvedItem = slot.item
    } else if (slot.needUpload) {
      const url = urlByAbsPath.get(slot.local.absPath)
      if (!url) {
        throw new ReferenceContractError(`${slot.desc.roleLabel}未获取到托管链接。`)
      }
      resolvedItem = {
        value: url, localAbsPath: slot.local.absPath.startsWith('data:') ? undefined : slot.local.absPath, byteSize: slot.local.byteSize, isPublicUrl: true,
      }
    } else {
      resolvedItem = {
        value: `data:${slot.local.mimeType};base64,${slot.local.buf!.toString('base64')}`,
        localAbsPath: slot.local.absPath.startsWith('data:') ? undefined : slot.local.absPath,
        byteSize: slot.local.byteSize,
        isPublicUrl: false,
      }
    }

    if (slot.desc.key === 'firstFrame') firstFrame = resolvedItem
    else if (slot.desc.key === 'lastFrame') lastFrame = resolvedItem
    else if (slot.desc.key === 'referenceImage') referenceImages.push(resolvedItem)
    else if (slot.desc.key === 'inputReference') inputReferences.push(resolvedItem)
    else if (slot.desc.key === 'referenceAudio') {
      if (slot.mode === 'local') {
        resolvedItem.durationMs = audioDurations[referenceAudios.length]
        resolvedItem.sha256 = slot.local.sha256
      }
      referenceAudios.push(resolvedItem)
    }
  }

  return {
    firstFrame,
    lastFrame,
    referenceImages,
    inputReferences,
    referenceAudios,
    referenceAudio: referenceAudios[0],
    hostStatus,
  }
}

export function enrichUpstreamReferenceError(
  err: unknown,
  context: {
    model: string
    localByteSizes?: number[]
  },
): Error {
  if (!(err instanceof Error)) return new Error(redactSensitiveUrls(String(err)))
  if (err instanceof ImageResultDownloadError) return err
  const apiErr = err instanceof LyRouterApiError ? err : undefined
  const code = apiErr?.code?.toLowerCase() ?? ''
  const raw = (apiErr?.rawMessage ?? err.message).toLowerCase()
  const safeMsg = redactSensitiveUrls(err.message)

  if (code === 'image_url_unsupported' || raw.includes('image_url_unsupported')) {
    return new Error(
      `${safeMsg}\n💡 渠道诊断：当前模型渠道不支持公网 URL 参考图 (image_url_unsupported)。请在顶部「参考素材托管」将策略切换为「智能自动」或「仅直传，不使用图床」。`,
    )
  }

  if (raw.includes('must be an https url') || raw.includes('must be https')) {
    return new Error(
      `${safeMsg}\n💡 协议诊断：该字段要求传入有效的 https:// 加密链接（不支持 http:// 明文链接，也不能在 images[].image_url 中放入 data: Base64）。`,
    )
  }

  if (
    apiErr?.status === 413 ||
    raw.includes('http 413') ||
    raw.includes('payload too large') ||
    raw.includes('entity too large')
  ) {
    const sizes = (context.localByteSizes ?? []).filter(n => n > 0)
    const totalMb = sizes.reduce((a, b) => a + b, 0) / (1024 * 1024)
    const maxSingleMb = sizes.length > 0 ? Math.max(...sizes) / (1024 * 1024) : 0
    const reasonHint =
      sizes.length > 1 && maxSingleMb <= 10 && totalMb > 10
        ? `多张本地参考图内联 Base64 编码后的总请求体过大（共 ${sizes.length} 张，原始总计 ${totalMb.toFixed(1)} MB）`
        : maxSingleMb > 0
          ? `单张参考素材体积过大（最大单文件 ${maxSingleMb.toFixed(1)} MB）或超出网关请求体上限`
          : '请求体总大小超出网关或上游单文件体积上限'
    return new Error(`${safeMsg}\n💡 体积诊断 (HTTP 413)：${reasonHint}。`)
  }

  return new Error(safeMsg)
}

export function shouldRetryWithImageHostOnUpstreamError(
  err: unknown,
  context: {
    model: string
    hostStatus: ImageHostStatus
    hasUnhostedLocals: boolean
  },
): boolean {
  if (!(err instanceof LyRouterApiError) || err.phase !== 'submission' || !context.hasUnhostedLocals) return false
  if (context.hostStatus.uploadMode === 'data-uri-only') return false
  if (isGemini31FlashImageModel(context.model)) return false

  const status = err.status
  const code = (err.code ?? '').toLowerCase()
  const raw = err.rawMessage.toLowerCase()

  // Rehosting an inline image cannot repair a rejected reference video or audio.
  if (videoReferenceProfile(context.model) && /input_reference|reference_(?:video|audio)|(?:video|audio)_url/i.test(
    [err.param, code, raw].join(' '),
  )) return false

  if (
    ['file_too_large', 'image_too_large', 'image_url_unsupported', 'invalid_image_dimensions'].includes(code) ||
    raw.includes('image_url_unsupported') ||
    raw.includes('must be an https url') ||
    raw.includes('unsupported parameter') ||
    raw.includes('unknown field') ||
    raw.includes('unknown parameter') ||
    raw.includes('mime') ||
    raw.includes('mask') ||
    raw.includes('aspect_ratio') ||
    raw.includes('mutually exclusive') ||
    raw.includes('not supported for this model')
  ) {
    return false
  }

  if (
    status === 413 && !/(single.file|individual|pixel|dimension|resolution|file too large|image too large)/i.test(raw)
  ) {
    return true
  }

  if (status === 400 || status === 422) {
    return (
      /base64\s+(?:is\s+)?not\s+(?:supported|allowed)/i.test(raw) ||
      /data[\s_-]*uri\s+(?:is\s+)?not\s+(?:supported|allowed)/i.test(raw) ||
      /only\s+https?(?:\/https)?\s+url/i.test(raw) ||
      /must\s+be\s+a\s+valid\s+https?\s+url/i.test(raw) ||
      /scheme\s+must\s+be\s+https?/i.test(raw)
    )
  }

  return false
}
