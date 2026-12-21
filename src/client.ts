import { buildEnhancementInstruction, parseEnhancedPromptResponse, PRESET_LABELS, resolvePromptEnhancePreset, type PromptEnhanceContext } from './prompt-enhance.js'
export { parseEnhancedPromptResponse, PRESET_LABELS, resolvePromptEnhancePreset } from './prompt-enhance.js'
export type { PromptEnhancePreset } from './prompt-enhance.js'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { assertLyRouterAuthorizedUrl, type ResolvedLyRouterEndpoint } from './auth.js'
import type { LyRouterMediaConfig } from './config.js'
import {
  buildMergedPayload,
  applyWatermark,
  normalizeLegacyGemini21x9Size,
  resolveDimensionApiPatch,
  resolveModelDimensionConfig,
  resolveModelParamProfile,
  type ModelParamProfile,
} from './param-profiles.js'
import {
  inferImageMimeFromUrlOrDataUri,
  isGemini31FlashImageModel,
  isGeminiUrlCapableEditModel,
  LyRouterApiError,
  ReferenceContractError,
  validateImageEditPreFlight,
  validateVideoReferencePreFlight,
} from './reference-contract.js'
import {
  inferExtensionFromMime,
  prepareOutputFilePath,
  saveBufferToFile,
  streamBodyToValidatedVideoFile,
  validateImageBuffer,
} from './storage.js'
import { redactSensitiveUrls } from './image-host.js'

export interface LyRouterModelItem {
  id: string
  display_name?: string
  input_modalities?: string[]
  output_modalities?: string[]
  api_types?: string[]
  supported_params?: string[]
}

export type LyRouterClientSource = 'canvas' | 'agent'

export interface LyRouterClientOptions {
  clientSource?: LyRouterClientSource
  beforeSubmit?: () => Promise<void>
}

function readPluginVersion(): string {
  for (const relativePath of ['../package.json', './plugin-version.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(relativePath, import.meta.url), 'utf8')) as { version?: string }
      if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+$/.test(parsed.version)) return parsed.version
    } catch {
      // The build metadata is available if the package manifest cannot be resolved.
    }
  }
  return 'unknown'
}

export const LYROUTER_PLUGIN_VERSION = readPluginVersion()

/**
 * Returns LYRouter official client attribution headers sent on every api.lyrouter.com call,
 * allowing gateway analytics to identify LYRouter Studio / DeepSeek Harness instead of generic `node`.
 */
export function buildLyRouterClientHeaders(
  clientSource: LyRouterClientSource = 'canvas',
): Record<string, string> {
  return {
    'User-Agent': `LYRouter-DSH-Studio/${LYROUTER_PLUGIN_VERSION} (DeepSeek-Harness; ${clientSource}; ${process.platform})`,
    'X-Title': 'LYRouter Studio (DeepSeek Harness)',
    'HTTP-Referer': 'https://lyrouter.com',
    'X-Client-Name': 'dsh-plugin-lyrouter-media',
    'X-Client-Version': LYROUTER_PLUGIN_VERSION,
    'X-Client-Source': clientSource,
  }
}

export interface GenerateImageInput {
  prompt: string
  model?: string
  size?: string
  aspectRatio?: string
  quality?: string
  n?: number
  watermark?: boolean
  /** Arbitrary model-specific personalized parameters (e.g. layer_decomposition, background, output_compression, area, seed). */
  extraParams?: Record<string, unknown>
  outputPath?: string
  /** Optional resolved output directory (absolute or workspace-relative) overriding config.outputDir. */
  outputDir?: string
  workspaceDir: string
}

export interface EditImageInput {
  prompt: string
  image: string
  extraImages?: string[]
  /** Optional ordered true MIME types matching `[image, ...(extraImages ?? [])]` (critical for extensionless HTTPS URLs). */
  sourceMimeTypes?: Array<string | undefined>
  mask?: string
  model?: string
  size?: string
  aspectRatio?: string
  extraParams?: Record<string, unknown>
  outputPath?: string
  /** Optional resolved output directory (absolute or workspace-relative) overriding config.outputDir. */
  outputDir?: string
  workspaceDir: string
}

export interface SavedImageResult {
  filePaths: string[]
  model: string
  revisedPrompt?: string
  elapsedMs: number
}

export interface SubmitVideoInput {
  prompt: string
  model?: string
  seconds?: number
  size?: string
  ratio?: string
  resolution?: string
  firstFrame?: string
  lastFrame?: string
  /** Legacy single subject/style reference image (preserved for backwards compatibility). */
  referenceImage?: string
  /** Ordered multiple subject/style reference images (up to 4-10 depending on video model). */
  referenceImages?: string[]
  /** Supports a single reference video/image URL or an array of up to 10 reference videos (e.g. HappyWan). */
  inputReference?: string | string[]
  referenceAudio?: string
  generateAudio?: boolean
  returnLastFrame?: boolean
  seed?: number
  enhancePrompt?: boolean
  watermark?: boolean
  /** Arbitrary model-specific personalized parameters (e.g. omni_reference_task_type, reference_task_type, output_format). */
  extraParams?: Record<string, unknown>
}

export class VideoDownloadError extends Error {
  readonly code = 'VIDEO_DOWNLOAD_FAILED' as const
  readonly taskId: string
  readonly causeMessage: string

  constructor(taskId: string, causeMessage: string) {
    const safeCause = redactSensitiveUrls(causeMessage)
    super(`视频已生成，文件下载失败（${safeCause}）。可重新下载，无需再次生成。`)
    this.name = 'VideoDownloadError'
    this.taskId = taskId
    this.causeMessage = safeCause
  }
}

export interface VideoTaskState {
  id: string
  status: string
  model?: string
  progress?: number
  videoUrl?: string
  lastFrameUrl?: string
  errorMessage?: string
  raw: Record<string, unknown>
}

export function isVideoTerminalFailure(status: string): boolean {
  return ['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status.toLowerCase())
}

export function videoTaskStage(status: string): 'queued' | 'rendering' | 'downloading' {
  const normalized = status.toLowerCase()
  if (['completed', 'succeeded', 'success'].includes(normalized)) return 'downloading'
  if (['queued', 'pending', 'submitted'].includes(normalized)) return 'queued'
  return 'rendering'
}

export function videoTaskProgress(state: VideoTaskState) {
  return {
    taskStage: videoTaskStage(state.status),
    progress: typeof state.progress === 'number' && state.progress > 0 && state.progress < 100
      ? state.progress : undefined,
  }
}

interface CachedModelsEntry {
  expiresAt: number
  models: LyRouterModelItem[]
}

// Only validate named tiers for model families with a known dimension contract.
// Pixel dimensions and future models retain their own API-specific semantics.
function checkResolutionTier(model: string, payload: Record<string, unknown>, config: ModelParamProfile['dimensionConfig']) {
  if (!/seedream|gemini.*(?:banana|image)|gpt-image|minimax-h3|qwen-image|seedance|happywan|wan3\.0|wan-3|magi-2/i.test(model)) return
  const keys = config.mode === 'aspect-ratio-and-area' ? ['size', 'area'] : ['size']
  for (const key of keys) {
    const value = payload[key]
    if (typeof value !== 'string' || !/^\d+(?:\.\d+)?[kp]$/i.test(value.trim())) continue
    if (!config.tiers.some(tier => tier.value.toUpperCase() === value.trim().toUpperCase())) {
      throw new ReferenceContractError('当前模型不支持所选分辨率档位，请重新选择画幅与分辨率。')
    }
  }
}

let catalogGeneration = 0
const MODELS_CACHE = new Map<string, CachedModelsEntry>()
export function invalidateModelCatalog() {
  catalogGeneration++
  MODELS_CACHE.clear()
}
const MODELS_CACHE_TTL_MS = 5 * 60 * 1_000
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

function withTimeoutSignal(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Operation aborted')
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(signal?.reason ?? new Error('Operation aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function formatHttpError(res: Response, action: string): Promise<LyRouterApiError> {
  let code: string | undefined
  let param: string | undefined
  let rawMessage = ''
  try {
    const text = await res.text()
    if (text) {
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>
        const errObj = parsed.error
        if (errObj && typeof errObj === 'object') {
          const e = errObj as Record<string, unknown>
          if (typeof e.code === 'string' && e.code.trim()) code = e.code.trim()
          const rawParam = e.param ?? e.field
          if (typeof rawParam === 'string' && rawParam.trim()) param = rawParam.trim()
          rawMessage = typeof e.message === 'string' && e.message.trim() ? e.message.trim() : text.slice(0, 400)
        } else {
          if (typeof parsed.code === 'string' && parsed.code.trim()) code = parsed.code.trim()
          const rawParam = parsed.param ?? parsed.field
          if (typeof rawParam === 'string' && rawParam.trim()) param = rawParam.trim()
          rawMessage =
            typeof parsed.message === 'string' && parsed.message.trim()
              ? parsed.message.trim()
              : text.slice(0, 400)
        }
      } catch {
        rawMessage = text.slice(0, 400)
      }
    }
  } catch {
    rawMessage = res.statusText
  }
  const codeTag = code ? `[${code}] ` : ''
  const paramTag = param ? ` (field: ${param})` : ''
  const detail = `${codeTag}${rawMessage || res.statusText}${paramTag}`
  return new LyRouterApiError({
    status: res.status,
    code,
    param,
    rawMessage: rawMessage || res.statusText,
    action,
    formattedMessage: `LYRouter ${action} 请求失败 (HTTP ${res.status}): ${detail}`,
  })
}

function extractVideoUrlFromPayload(payload: Record<string, unknown>): string | undefined {
  for (const key of ['url', 'video_url', 'download_url', 'output_url']) {
    if (typeof payload[key] === 'string' && (payload[key] as string).startsWith('http')) {
      return payload[key] as string
    }
  }
  if (payload.output && typeof payload.output === 'object') {
    const out = payload.output as Record<string, unknown>
    if (typeof out.url === 'string') return out.url
    if (typeof out.video_url === 'string') return out.video_url
  }
  if (Array.isArray(payload.data) && payload.data[0] && typeof payload.data[0] === 'object') {
    const first = payload.data[0] as Record<string, unknown>
    if (typeof first.url === 'string') return first.url
  }
  return undefined
}

function parseVideoTaskState(payload: Record<string, unknown>): VideoTaskState {
  const id = typeof payload.id === 'string' ? payload.id : String(payload.task_id ?? '')
  const status = typeof payload.status === 'string' ? payload.status : 'unknown'
  const model = typeof payload.model === 'string' ? payload.model : undefined
  const progress = typeof payload.progress === 'number' ? payload.progress : undefined
  const lastFrameUrl =
    typeof payload.last_frame_url === 'string'
      ? payload.last_frame_url
      : typeof (payload.output as Record<string, unknown> | undefined)?.last_frame_url === 'string'
        ? ((payload.output as Record<string, unknown>).last_frame_url as string)
        : undefined

  let errorMessage: string | undefined
  if (payload.error && typeof payload.error === 'object') {
    const err = payload.error as Record<string, unknown>
    errorMessage = typeof err.message === 'string' ? err.message : JSON.stringify(err)
  } else if (typeof payload.error === 'string') {
    errorMessage = payload.error
  } else if (typeof payload.failure_reason === 'string') {
    errorMessage = payload.failure_reason
  }

  return {
    id,
    status,
    model,
    progress,
    videoUrl: extractVideoUrlFromPayload(payload),
    lastFrameUrl,
    errorMessage,
    raw: payload,
  }
}

const PROTECTED_IMAGE_EDIT_EXTRA_KEYS = new Set(['image', 'images', 'mask'])

function imageExtrasForMerge(
  extra: Record<string, unknown> | undefined,
  resolvedSize: string | undefined,
  stripStructuredAssetKeys = false,
): Record<string, unknown> | undefined {
  if (!extra) return extra
  const dropSize = Boolean(resolvedSize) && Object.hasOwn(extra, 'size')
  const hasProtected =
    stripStructuredAssetKeys &&
    Object.keys(extra).some(k => PROTECTED_IMAGE_EDIT_EXTRA_KEYS.has(k))
  if (!dropSize && !hasProtected) return extra
  const rest = { ...extra }
  if (dropSize) delete rest.size
  if (stripStructuredAssetKeys) {
    for (const k of PROTECTED_IMAGE_EDIT_EXTRA_KEYS) delete rest[k]
  }
  return rest
}

const CONSUMED_VIDEO_EXTRA_KEYS = new Set([
  'seconds',
  'size',
  'ratio',
  'first_frame',
  'last_frame',
  'reference_image',
  'input_reference',
  'reference_audio',
])

function videoExtrasForMerge(
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!extra) return extra
  const hasConsumed = Object.keys(extra).some(k => CONSUMED_VIDEO_EXTRA_KEYS.has(k))
  if (!hasConsumed) return extra
  const rest = { ...extra }
  for (const k of CONSUMED_VIDEO_EXTRA_KEYS) delete rest[k]
  return rest
}

function assertImageGroupTransport(images: string[]): void {
  const allInline = images.every(image => /^data:image\//i.test(image))
  const allHttps = images.every(image => /^https:\/\//i.test(image))
  if (!allInline && !allHttps) throw new ReferenceContractError('参考图必须整组内联或整组 HTTPS。')
}

export class VideoTaskTerminalError extends Error {
  readonly code = 'VIDEO_TASK_TERMINAL_FAILED' as const
  readonly taskId: string
  readonly status: string

  constructor(taskId: string, status: string, detail?: string) {
    super(
      `LYRouter 视频生成任务 ${taskId} 失败 (status=${status})${detail ? `: ${detail}` : ''}`,
    )
    this.name = 'VideoTaskTerminalError'
    this.taskId = taskId
    this.status = status
  }
}

export class LyRouterClient {
  private readonly beforeSubmit?: () => Promise<void>
  private readonly clientSource: LyRouterClientSource

  constructor(
    private readonly endpoint: ResolvedLyRouterEndpoint,
    private readonly config: LyRouterMediaConfig,
    options?: LyRouterClientOptions,
  ) {
    this.beforeSubmit = options?.beforeSubmit
    this.clientSource = options?.clientSource ?? 'canvas'
  }

  /**
   * Builds auth + client attribution headers ONLY after asserting the target URL origin is `https://api.lyrouter.com`.
   */
  private authorizedFetch(
    url: string,
    init: RequestInit & { extraHeaders?: Record<string, string> },
  ): Promise<Response> {
    assertLyRouterAuthorizedUrl(url)
    const { extraHeaders, ...rest } = init
    return fetch(url, {
      ...rest,
      headers: {
        ...buildLyRouterClientHeaders(this.clientSource),
        Authorization: `Bearer ${this.endpoint.apiKey}`,
        ...extraHeaders,
      },
    })
  }

  private async fetchAllModels(signal?: AbortSignal): Promise<LyRouterModelItem[]> {
    const cacheKey = this.endpoint.baseUrl + ':' + createHash('sha256').update(this.endpoint.apiKey).digest('hex')
    const generation = catalogGeneration
    const cached = MODELS_CACHE.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.models
    }
    const res = await this.authorizedFetch(`${this.endpoint.baseUrl}/models`, {
      method: 'GET',
      signal: withTimeoutSignal(signal, 30_000),
    })
    if (!res.ok) {
      throw await formatHttpError(res, 'GET /models')
    }
    const body = (await res.json()) as { data?: LyRouterModelItem[] }
    const allModels = Array.isArray(body.data) ? body.data : []
    if (generation !== catalogGeneration) return allModels
    for (const [key, entry] of MODELS_CACHE) {
      if (entry.expiresAt <= Date.now()) MODELS_CACHE.delete(key)
    }
    MODELS_CACHE.set(cacheKey, {
      expiresAt: Date.now() + MODELS_CACHE_TTL_MS,
      models: allModels,
    })
    return allModels
  }

  async listChatModels(signal?: AbortSignal): Promise<LyRouterModelItem[]> {
    const allModels = await this.fetchAllModels(signal)
    return allModels.filter(m => {
      const apis = m.api_types ?? []
      const isChatApi =
        apis.length > 0
          ? apis.includes('chat_completions')
          : (m.output_modalities ?? []).includes('text')
      if (!isChatApi) return false
      const idLower = m.id.toLowerCase()
      if (idLower.includes('embed') || idLower.includes('rerank')) return false
      // Strictly keep multimodal chat models that support vision (image input)
      return (m.input_modalities ?? []).includes('image')
    })
  }

  async enhancePrompt(
    options: {
      draftPrompt: string
      mode: 'image' | 'edit' | 'video'
      referenceImages?: string[]
      referenceItems?: Array<{
        dataUri: string
        tag?: string
        roleLabel?: string
        kind?: 'image' | 'video-frame'
      }>
      preferredModel?: string
    } & PromptEnhanceContext,
    signal?: AbortSignal,
  ): Promise<{ enhancedPrompt: string; modelUsed: string; usedVision: boolean; intentLabel?: string }> {
    const chatModels = await this.listChatModels(signal).catch(() => [] as LyRouterModelItem[])
    const priorityIds = [
      options.preferredModel,
      'google/gemini-3.5-flash',
      'qwen/qwen3.8-flash',
      'bytedance/doubao-seed-evolving',
      'z-ai/glm-5.3-flash',
      'moonshotai/kimi-k3.1-pro',
      'openai/gpt-5.4-mini',
    ].filter((x): x is string => Boolean(x && x.trim()))

    let chosenModelObj: LyRouterModelItem | undefined
    for (const candidateId of priorityIds) {
      const hit = chatModels.find(m => m.id === candidateId)
      if (hit) {
        chosenModelObj = hit
        break
      }
    }
    if (!chosenModelObj && chatModels.length > 0) {
      chosenModelObj = chatModels[0]
    }
    const modelId = chosenModelObj?.id || options.preferredModel || 'google/gemini-3.5-flash'
    const supportsVision = Boolean(
      chosenModelObj ? (chosenModelObj.input_modalities ?? []).includes('image') : true,
    )

    const cleanDraft = options.draftPrompt.trim()
    const structuredRefs =
      options.referenceItems && options.referenceItems.length > 0
        ? options.referenceItems.slice(0, 6)
        : (options.referenceImages ?? []).slice(0, 6).map((url, idx) => ({
            dataUri: url,
            tag: `@图${idx + 1}`,
            roleLabel: '参考图',
            kind: 'image' as const,
          }))
    let attachVision = supportsVision && structuredRefs.length > 0
    const systemInstruction = buildEnhancementInstruction(options, structuredRefs.length > 0)

    const textInstruction = cleanDraft
      ? `用户原始提示词草稿：${cleanDraft}\n请结合上方参考素材（如有）直接输出润色优化后的最终提示词：`
      : attachVision
        ? structuredRefs.length > 1
          ? '用户暂未输入文字，请仔细观察上方附带的多份参考素材及其角色标签（如首尾帧过渡、多主体融合或参考视频关键帧），直接构思并输出一段极具美感与连贯动态的生成提示词：'
          : '用户暂未输入文字，请仔细观察附带的参考画面，直接为它构思并输出一段极具美感与动态细节的生成提示词：'
        : '请随机构思并直接输出一段符合当前视觉配方的创意提示词：'

    const contentParts: Array<Record<string, unknown>> = []
    if (attachVision) {
      for (const item of structuredRefs) {
        const labelParts = [item.tag, item.roleLabel].filter(Boolean).join(' · ')
        if (labelParts) {
          contentParts.push({
            type: 'text',
            text: `参考素材【${labelParts}】${item.kind === 'video-frame' ? '（自参考视频抽取的代表帧）' : ''}：`,
          })
        }
        contentParts.push({
          type: 'image_url',
          image_url: { url: item.dataUri },
        })
      }
      contentParts.push({ type: 'text', text: textInstruction })
    }

    const textOnlyInstruction = !cleanDraft && structuredRefs.length > 0
      ? '用户尚未输入文字。根据已知参考素材角色构思提示词，不要声称已看见参考画面。'
      : textInstruction
    const textOnly = [structuredRefs.map(item => [item.tag, item.roleLabel].filter(Boolean).join(' · ')).join('；'), textOnlyInstruction].filter(Boolean).join('\n')
    const request = (vision: boolean) => this.authorizedFetch(`${this.endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      extraHeaders: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelId,
        messages: [
          { role: 'system', content: systemInstruction },
          { role: 'user', content: vision ? contentParts : textOnly },
        ],
        temperature: 0.7,
        max_tokens: 400,
      }),
      signal: withTimeoutSignal(signal, 45_000),
    })
    let res = await request(attachVision)
    if (attachVision && [400, 415, 422].includes(res.status)) {
      const failure = await res.clone().text()
      if (/vision|image|multimodal|图像|图片|多模态/i.test(failure)) {
        await res.body?.cancel()
        attachVision = false
        res = await request(false)
      }
    }
    if (!res.ok) throw await formatHttpError(res, `POST /chat/completions (prompt-enhance, model=${modelId})`)
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
    const preset = resolvePromptEnhancePreset(options.preset)
    const parsed = parseEnhancedPromptResponse(body.choices?.[0]?.message?.content ?? '',
      preset === 'auto' ? undefined : PRESET_LABELS[preset])
    if (!parsed.enhancedPrompt) throw new Error('文本模型未返回有效的优化提示词内容。')
    // If the model omitted a user-supplied tag, keep the original instruction containing it.
    const tags = [...new Set(cleanDraft.match(/@(?:图|视频)\d+/gu) ?? [])]
    const returnedTags = new Set<string>(parsed.enhancedPrompt.match(/@(?:图|视频)\d+/gu) ?? [])
    if (tags.some(tag => !returnedTags.has(tag))) {
      parsed.enhancedPrompt = `${cleanDraft}\n${parsed.enhancedPrompt}`
    }
    return { ...parsed, modelUsed: modelId, usedVision: attachVision }
  }

  async listMediaModels(
    category: 'all' | 'image' | 'edit' | 'video' = 'all',
    signal?: AbortSignal,
  ): Promise<LyRouterModelItem[]> {
    const allModels = await this.fetchAllModels(signal)

    return allModels.filter(m => {
      const apis = m.api_types ?? []
      const outputs = m.output_modalities ?? []
      const inputs = m.input_modalities ?? []
      const hasExplicitApis = apis.length > 0
      const isImage =
        outputs.includes('image') &&
        (hasExplicitApis ? apis.includes('images_generations') || apis.includes('images') : true)
      const isEdit =
        outputs.includes('image') &&
        (apis.includes('images_edits') ||
          (isImage && (inputs.includes('image') || (m.supported_params ?? []).includes('image'))))
      const isVideo =
        outputs.includes('video') && (hasExplicitApis ? apis.includes('videos') : true)

      if (category === 'image') return isImage
      if (category === 'edit') return isEdit
      if (category === 'video') return isVideo
      return isImage || isEdit || isVideo
    })
  }

  async listMediaModelProfiles(
    category: 'all' | 'image' | 'edit' | 'video' = 'all',
    signal?: AbortSignal,
  ): Promise<ModelParamProfile[]> {
    const models = await this.listMediaModels(category, signal)
    return models.map(resolveModelParamProfile)
  }

  private async lookupSupportedParams(modelId: string, signal?: AbortSignal): Promise<readonly string[] | undefined> {
    try {
      const models = await this.listMediaModels('all', signal)
      const found = models.find(m => m.id === modelId)
      if (!found) return undefined
      const profile = resolveModelParamProfile(found)
      return profile.supportedParams.length > 0 ? profile.supportedParams : undefined
    } catch {
      return undefined
    }
  }

  private async saveImageResponseItems(options: {
    items: Array<Record<string, unknown>>
    workspaceDir: string
    outputDir?: string
    requestedPath?: string
    prefix: string
    signal?: AbortSignal
  }): Promise<{ filePaths: string[]; revisedPrompt?: string }> {
    const { items, workspaceDir, outputDir, requestedPath, prefix, signal } = options
    const effectiveDefaultOutputDir = outputDir || this.config.outputDir
    if (items.length === 0) {
      throw new Error('LYRouter 图像接口未返回任何图像数据 (data 为空)。')
    }

    const filePaths: string[] = []
    let revisedPrompt: string | undefined

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      if (!revisedPrompt && typeof item.revised_prompt === 'string') {
        revisedPrompt = item.revised_prompt
      }

      const singlePath =
        items.length === 1
          ? requestedPath
          : requestedPath
            ? requestedPath.replace(/(\.[^./\\]+)?$/, `-${i + 1}$1`)
            : undefined

      if (typeof item.b64_json === 'string' && item.b64_json.length > 0) {
        const buf = Buffer.from(item.b64_json, 'base64')
        let validated: { ext: string; mime: string }
        try {
          validated = validateImageBuffer(buf)
        } catch (err) {
          throw new Error(
            `第 ${i + 1} 张图像 (b64_json) 无效：${err instanceof Error ? err.message : String(err)}`,
          )
        }
        const outPath = await prepareOutputFilePath({
          workspaceDir,
          defaultOutputDir: effectiveDefaultOutputDir,
          requestedPath: singlePath,
          prefix,
          ext: validated.ext,
          enforceDetectedImageExt: validated.ext,
        })
        await saveBufferToFile(outPath, buf)
        filePaths.push(outPath)
        continue
      }

      if (typeof item.url === 'string' && item.url.length > 0) {
        if (item.url.startsWith('data:')) {
          const commaIdx = item.url.indexOf(',')
          if (commaIdx === -1) {
            throw new Error(`第 ${i + 1} 张图像返回了格式无效的 data URI。`)
          }
          const header = item.url.slice(5, commaIdx)
          const mime = header.split(';')[0]
          const buf = Buffer.from(item.url.slice(commaIdx + 1), 'base64')
          let validated: { ext: string; mime: string }
          try {
            validated = validateImageBuffer(buf, mime)
          } catch (err) {
            throw new Error(
              `第 ${i + 1} 张图像 (data URI) 无效：${err instanceof Error ? err.message : String(err)}`,
            )
          }
          const outPath = await prepareOutputFilePath({
            workspaceDir,
            defaultOutputDir: effectiveDefaultOutputDir,
            requestedPath: singlePath,
            prefix,
            ext: validated.ext,
            enforceDetectedImageExt: validated.ext,
          })
          await saveBufferToFile(outPath, buf)
          filePaths.push(outPath)
          continue
        }

        // Download external image URL WITHOUT forwarding LYRouter API key.
        const imgRes = await fetch(item.url, {
          method: 'GET',
          signal: withTimeoutSignal(signal, 120_000),
        })
        if (!imgRes.ok) {
          throw await formatHttpError(imgRes, `下载第 ${i + 1} 张生成图片`)
        }
        const buf = Buffer.from(await imgRes.arrayBuffer())
        let validated: { ext: string; mime: string }
        try {
          validated = validateImageBuffer(buf, imgRes.headers.get('content-type'))
        } catch (err) {
          throw new Error(
            `第 ${i + 1} 张生成图片下载内容无效：${redactSensitiveUrls(
              err instanceof Error ? err.message : String(err),
            )}`,
          )
        }
        const outPath = await prepareOutputFilePath({
          workspaceDir,
          defaultOutputDir: effectiveDefaultOutputDir,
          requestedPath: singlePath,
          prefix,
          ext: validated.ext,
          enforceDetectedImageExt: validated.ext,
        })
        await saveBufferToFile(outPath, buf)
        filePaths.push(outPath)
        continue
      }

      throw new Error('LYRouter 返回的图像条目既无 url 也无 b64_json 字段。')
    }

    return { filePaths, revisedPrompt }
  }

  async generateImage(input: GenerateImageInput, signal?: AbortSignal): Promise<SavedImageResult> {
    const startedAt = Date.now()
    const model = input.model?.trim() || this.config.defaultImageModel
    const lower = model.toLowerCase()
    const knownSupportedParams = await this.lookupSupportedParams(model, signal)
    const dimConfig = resolveModelDimensionConfig(model, false)

    // Normalize size / aspect_ratio / area according to official model contract
    let resolvedSize = normalizeLegacyGemini21x9Size(model, input.size, input.extraParams)
    let resolvedAspectRatio = input.aspectRatio
    let resolvedArea =
      typeof input.extraParams?.area === 'string' && input.extraParams.area.trim()
        ? input.extraParams.area.trim()
        : undefined

    // If caller (e.g. chat Agent) passed aspectRatio to a size-encoded model (Seedream / Gemini 3 / GPT-Image),
    // translate it into a compliant pixel `size`.
    if (
      resolvedAspectRatio &&
      (dimConfig.mode === 'size-pixels-or-tier' || dimConfig.mode === 'size-pixels-only')
    ) {
      const isPixel = resolvedSize ? /^\d+x\d+$/i.test(resolvedSize) : false
      if (!isPixel) {
        const patch = resolveDimensionApiPatch(dimConfig, resolvedAspectRatio, resolvedSize)
        if (patch.size) resolvedSize = patch.size
      }
      resolvedAspectRatio = undefined
    }

    if (lower.includes('gemini-nano-banana-3') && input.extraParams?.task === 'UPSCALE') {
      throw new Error(
        'Nano Banana 3 的「高清超分」需要一张参考图。要直接用文字生成 8K 图片，请切回「常规生成」。',
      )
    }

    // Pure text-to-image `/v1/images/generations` must never leak edit-only asset fields from extraParams
    const forbiddenKeys = new Set<string>(['mask', 'image', 'images'])
    if (lower.includes('gpt-image')) {
      // OpenAPI: GPT-Image drops `response_format` on /v1/images/generations (400 in strict mode)
      forbiddenKeys.add('response_format')
      forbiddenKeys.add('aspect_ratio')
      forbiddenKeys.add('watermark')
    }
    if (lower.includes('seedream')) {
      // OpenAPI: Seedream does not support `n` or `aspect_ratio`; max tier is 2K (no 4K)
      forbiddenKeys.add('n')
      forbiddenKeys.add('aspect_ratio')
      if (resolvedSize?.toUpperCase() === '4K') resolvedSize = '2K'
    }
    if (lower.includes('minimax-h3-image')) {
      // OpenAPI: MiniMax H3 Image `size` is mutually exclusive with `aspect_ratio` + `area`
      if (resolvedAspectRatio || resolvedArea) {
        forbiddenKeys.add('size')
        resolvedSize = undefined
        if (!resolvedArea) resolvedArea = '4K'
      }
    }

    const resolvedQuality =
      input.quality ||
      (typeof input.extraParams?.quality === 'string' ? input.extraParams.quality : undefined) ||
      (lower === 'openai/gpt-image-2' ? 'medium' : undefined)

    const payload = buildMergedPayload({
      basePayload: {
        model,
        prompt: input.prompt,
        size: resolvedSize,
        aspect_ratio: resolvedAspectRatio,
        area: resolvedArea,
        quality: resolvedQuality,
        n: typeof input.n === 'number' && input.n > 0 ? input.n : undefined,
        watermark: typeof input.watermark === 'boolean' ? input.watermark : undefined,
      },
      knownSupportedParams,
      extraParams: imageExtrasForMerge(input.extraParams, resolvedSize, true),
      forbiddenKeys,
    })

    applyWatermark(payload, model, false, input.watermark, input.extraParams, knownSupportedParams)
    checkResolutionTier(model, payload, dimConfig)
    await this.beforeSubmit?.()
    signal?.throwIfAborted()
    const res = await this.authorizedFetch(`${this.endpoint.baseUrl}/images/generations`, {
      method: 'POST',
      extraHeaders: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: withTimeoutSignal(signal, this.config.imageTimeoutMs),
    })

    if (!res.ok) {
      throw await formatHttpError(res, `POST /images/generations (model=${model})`)
    }

    const body = (await res.json()) as { data?: Array<Record<string, unknown>> }
    const saved = await this.saveImageResponseItems({
      items: Array.isArray(body.data) ? body.data : [],
      workspaceDir: input.workspaceDir,
      outputDir: input.outputDir,
      requestedPath: input.outputPath,
      prefix: 'img',
      signal,
    })

    return {
      filePaths: saved.filePaths,
      model,
      revisedPrompt: saved.revisedPrompt,
      elapsedMs: Date.now() - startedAt,
    }
  }

  async editImage(input: EditImageInput, signal?: AbortSignal): Promise<SavedImageResult> {
    const startedAt = Date.now()
    const model = input.model?.trim() || this.config.defaultEditModel
    const lower = model.toLowerCase()
    const allModels = await this.listMediaModels('all', signal).catch(() => [] as LyRouterModelItem[])
    const modelMeta = allModels.find(m => m.id === model)
    const profile = modelMeta ? resolveModelParamProfile(modelMeta) : undefined
    const knownSupportedParams =
      profile && profile.supportedParams.length > 0 ? profile.supportedParams : undefined
    const apis = modelMeta?.api_types ?? []
    const dimConfig = resolveModelDimensionConfig(model, false)

    // Volcengine Seedream models accept reference `image` via `POST /v1/images/generations`.
    const useGenerationsEndpoint =
      !apis.includes('images_edits') &&
      (apis.includes('images_generations') ||
        apis.includes('images') ||
        lower.includes('seedream'))

    const targetPath = useGenerationsEndpoint ? '/images/generations' : '/images/edits'
    const allRefImages = [input.image, ...(input.extraImages ?? [])].filter(Boolean)

    // Pre-flight contract validation (role, count, mask rules, Gemini 3.1 Flash URL guard, etc.)
    validateImageEditPreFlight({
      model,
      modelMeta,
      sourceInputs: allRefImages,
      maskInput: input.mask,
      size: input.size,
      extraParams: input.extraParams,
    })

    // LYRouter image field selection (`image` vs `images` are mutually exclusive):
    // 1. Seedream (`/images/generations`), Gemini 3.1 Flash, Qwen Image 2.0 -> top-level `image` (single or string[])
    // 2. Nano Banana 3 / 2.1, Gemini 3 Pro -> inline `data:` MUST use `image` (single or string[]); HTTPS URLs MUST use `images: [{ image_url, mime_type? }]` (never mix!)
    // 3. MiniMax H3 Image & OpenAI GPT-Image JSON -> `images: [{ image_url }]` (strictly NO `mime_type` — OpenAI rejects `images[0].mime_type` with 400 unknown_parameter!)
    let useImagesObjectArray = false
    if (!useGenerationsEndpoint) {
      if (isGemini31FlashImageModel(lower)) {
        useImagesObjectArray = false
      } else if (isGeminiUrlCapableEditModel(lower)) {
        const hasHttps = allRefImages.some(u => /^https:\/\//i.test(u.trim()))
        const hasHttp = allRefImages.some(u => /^http:\/\//i.test(u.trim()))
        const hasInline = allRefImages.some(u => /^data:/i.test(u.trim()))
        if (hasHttp) {
          throw new ReferenceContractError(
            `${model} URL 编辑模式要求所有参考图链接必须为 https:// 加密直链。`,
          )
        }
        if (hasHttps && hasInline) {
          throw new ReferenceContractError(
            `${model} 要求同一请求的参考源图统一为内联 data URI 或统一为 HTTPS 链接，不支持混合提交。`,
          )
        }
        useImagesObjectArray = hasHttps
      } else if (lower.includes('minimax-h3-image') || lower.includes('gpt-image')) {
        useImagesObjectArray = true
      }
    }

    const imageField = useImagesObjectArray
      ? undefined
      : allRefImages.length > 1
        ? allRefImages
        : allRefImages[0]

    const includeMimeTypeInImages = isGeminiUrlCapableEditModel(lower)
    const imagesField = useImagesObjectArray
      ? allRefImages.map((url, idx) => {
          if (includeMimeTypeInImages) {
            const mime = input.sourceMimeTypes?.[idx] || inferImageMimeFromUrlOrDataUri(url)
            if (/^https:\/\//i.test(url) && !mime) {
              throw new ReferenceContractError(
                `${model} 第 ${idx + 1} 张 HTTPS 参考图链接无法推断图片格式且缺少真实 MIME 类型 (mime_type)。`,
              )
            }
            return mime ? { image_url: url, mime_type: mime } : { image_url: url }
          }
          return { image_url: url }
        })
      : undefined

    let resolvedSize = normalizeLegacyGemini21x9Size(model, input.size, input.extraParams)
    let resolvedAspectRatio = input.aspectRatio
    let resolvedArea =
      typeof input.extraParams?.area === 'string' && input.extraParams.area.trim()
        ? input.extraParams.area.trim()
        : undefined
    const taskVal = typeof input.extraParams?.task === 'string' ? input.extraParams.task.trim() : undefined

    if (
      resolvedAspectRatio &&
      (dimConfig.mode === 'size-pixels-or-tier' || dimConfig.mode === 'size-pixels-only')
    ) {
      const isPixel = resolvedSize ? /^\d+x\d+$/i.test(resolvedSize) : false
      if (!isPixel) {
        const patch = resolveDimensionApiPatch(dimConfig, resolvedAspectRatio, resolvedSize)
        if (patch.size) resolvedSize = patch.size
      }
      resolvedAspectRatio = undefined
    }

    const forbiddenKeys = new Set<string>()
    if (useImagesObjectArray) forbiddenKeys.add('image')
    else forbiddenKeys.add('images')

    if (lower.includes('gpt-image')) {
      // OpenAI strict schema on /v1/images/edits rejects response_format, aspect_ratio, and watermark
      forbiddenKeys.add('response_format')
      forbiddenKeys.add('aspect_ratio')
      forbiddenKeys.add('watermark')
    }
    if (lower.includes('seedream')) {
      forbiddenKeys.add('n')
      forbiddenKeys.add('aspect_ratio')
      if (resolvedSize?.toUpperCase() === '4K') resolvedSize = '2K'
    }
    if (lower.includes('minimax-h3-image') && (resolvedAspectRatio || resolvedArea)) {
      forbiddenKeys.add('size')
      resolvedSize = undefined
    }
    if (lower.includes('gemini-nano-banana-3')) {
      if (taskVal === 'UPSCALE') {
        // OpenAPI: UPSCALE must omit `prompt` and `aspect_ratio`
        forbiddenKeys.add('prompt')
        forbiddenKeys.add('aspect_ratio')
        resolvedAspectRatio = undefined
      }
      if (input.mask) {
        // Mask mode ignores aspect_ratio and rejects 4K/8K & task mode
        forbiddenKeys.add('aspect_ratio')
        forbiddenKeys.add('task')
        resolvedAspectRatio = undefined
      }
    }

    const resolvedQuality =
      (typeof input.extraParams?.quality === 'string' ? input.extraParams.quality : undefined) ||
      (lower === 'openai/gpt-image-2' ? 'medium' : undefined)

    // OpenAI JSON `/v1/images/edits` expects `mask` as `{ image_url }`, whereas Gemini expects a plain string.
    const formattedMask =
      input.mask && lower.includes('gpt-image')
        ? { image_url: input.mask }
        : input.mask

    const payload = buildMergedPayload({
      basePayload: {
        model,
        prompt: taskVal === 'UPSCALE' ? undefined : input.prompt,
        image: imageField,
        images: imagesField,
        mask: formattedMask,
        size: resolvedSize,
        aspect_ratio: resolvedAspectRatio,
        area: resolvedArea,
        quality: resolvedQuality,
      },
      knownSupportedParams,
      extraParams: imageExtrasForMerge(input.extraParams, resolvedSize, true),
      forbiddenKeys,
    })

    applyWatermark(payload, model, false, undefined, input.extraParams, knownSupportedParams)
    assertImageGroupTransport(allRefImages)
    const actualImages = Array.isArray(payload.images)
      ? payload.images.map(item => item.image_url)
      : Array.isArray(payload.image) ? payload.image : [payload.image]
    if (JSON.stringify(actualImages) !== JSON.stringify(allRefImages)) throw new ReferenceContractError('参考图字段与已准备的整组素材不一致。')
    checkResolutionTier(model, payload, dimConfig)
    await this.beforeSubmit?.()
    signal?.throwIfAborted()
    const res = await this.authorizedFetch(`${this.endpoint.baseUrl}${targetPath}`, {
      method: 'POST',
      extraHeaders: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: withTimeoutSignal(signal, this.config.imageTimeoutMs),
    })

    if (!res.ok) {
      const baseErr = await formatHttpError(res, `POST ${targetPath} (model=${model})`)
      if (
        lower.includes('gemini-nano-banana-3') &&
        resolvedSize?.toUpperCase() === '8K' &&
        res.status === 400
      ) {
        throw new Error(
          `${baseErr.message}\n💡 官方 8K 提示：Nano Banana 3 直接超分至 8K 要求源图超过约 2.1MP（或长边 ≥ 4096px）。若源图是 1024×1024 (1K)，请先选 2K 超分生成，再将 2K 结果卡片向右连线超分至 8K。`,
        )
      }
      throw baseErr
    }

    const body = (await res.json()) as { data?: Array<Record<string, unknown>> }
    const saved = await this.saveImageResponseItems({
      items: Array.isArray(body.data) ? body.data : [],
      workspaceDir: input.workspaceDir,
      outputDir: input.outputDir,
      requestedPath: input.outputPath,
      prefix: 'edit',
      signal,
    })

    return {
      filePaths: saved.filePaths,
      model,
      revisedPrompt: saved.revisedPrompt,
      elapsedMs: Date.now() - startedAt,
    }
  }

  async submitVideoTask(input: SubmitVideoInput, signal?: AbortSignal): Promise<VideoTaskState> {
    const model = input.model?.trim() || this.config.defaultVideoModel
    const lower = model.toLowerCase()
    const knownSupportedParams = await this.lookupSupportedParams(model, signal)
    const dimConfig = resolveModelDimensionConfig(model, true)

    const extraRefImgRaw = input.extraParams?.reference_image
    const fallbackExtraRefImages =
      typeof extraRefImgRaw === 'string' && extraRefImgRaw.trim()
        ? [extraRefImgRaw.trim()]
        : Array.isArray(extraRefImgRaw)
          ? extraRefImgRaw
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map(x => x.trim())
          : []
    const orderedReferenceImages =
      input.referenceImages && input.referenceImages.length > 0
        ? input.referenceImages.filter(Boolean)
        : input.referenceImage
          ? [input.referenceImage]
          : fallbackExtraRefImages
    const extraInputRefRaw = input.extraParams?.input_reference
    const candidateInputReference: string | string[] | undefined =
      input.inputReference ??
      (typeof extraInputRefRaw === 'string' && extraInputRefRaw.trim()
        ? extraInputRefRaw.trim()
        : Array.isArray(extraInputRefRaw)
          ? extraInputRefRaw.filter(
              (x): x is string => typeof x === 'string' && x.trim().length > 0,
            )
          : undefined)

    const inputRefList = Array.isArray(candidateInputReference)
      ? candidateInputReference.filter(Boolean)
      : candidateInputReference
        ? [candidateInputReference]
        : []

    const candidateFirstFrame =
      input.firstFrame ||
      (typeof input.extraParams?.first_frame === 'string' && input.extraParams.first_frame.trim()
        ? input.extraParams.first_frame.trim()
        : undefined)
    const candidateLastFrame =
      input.lastFrame ||
      (typeof input.extraParams?.last_frame === 'string' && input.extraParams.last_frame.trim()
        ? input.extraParams.last_frame.trim()
        : undefined)
    const candidateRefAudio =
      input.referenceAudio ||
      (typeof input.extraParams?.reference_audio === 'string' &&
      input.extraParams.reference_audio.trim()
        ? input.extraParams.reference_audio.trim()
        : undefined)

    // Pre-flight per-model role, count, mutual-exclusion & Magi-2 HTTPS validation
    validateVideoReferencePreFlight({
      model,
      firstFrameInputs: candidateFirstFrame ? [candidateFirstFrame] : [],
      lastFrameInputs: candidateLastFrame ? [candidateLastFrame] : [],
      referenceImageInputs: orderedReferenceImages,
      inputReferenceInputs: inputRefList,
      referenceAudioInput: candidateRefAudio,
    })

    // OpenAPI: `resolution` & `duration` are NOT valid `/v1/videos` contract fields (always dropped by gateway).
    const forbiddenKeys = new Set<string>(['resolution', 'duration', 'content'])
    if (lower.includes('minimax-h3')) {
      forbiddenKeys.add('ratio')
      forbiddenKeys.add('generate_audio')
      forbiddenKeys.add('omni_reference_task_type')
    }

    const rawTaskType =
      typeof input.extraParams?.omni_reference_task_type === 'string'
        ? input.extraParams.omni_reference_task_type.trim()
        : undefined
    const isSeedanceVideoEdit =
      lower.includes('seedance') && inputRefList.length > 0 && rawTaskType === 'edit'

    // Read unified candidates (explicit top-level wins; fallback to extraParams only when absent)
    const candidateSeconds =
      typeof input.seconds === 'number'
        ? input.seconds
        : typeof input.extraParams?.seconds === 'number'
          ? input.extraParams.seconds
          : undefined

    // Resolve & clamp `seconds` according to official per-model limits
    let resolvedSeconds: number | undefined =
      typeof candidateSeconds === 'number' && (candidateSeconds > 0 || candidateSeconds === -1)
        ? Math.round(candidateSeconds)
        : undefined

    if (isSeedanceVideoEdit) {
      // OpenAPI: Seedance video edit omits seconds (inherits source video duration)
      resolvedSeconds = undefined
      forbiddenKeys.add('seconds')
    } else if (lower.includes('magi-2')) {
      resolvedSeconds = resolvedSeconds ? Math.min(Math.max(resolvedSeconds, 4), 30) : 5
    } else if (lower.includes('minimax-h3-max')) {
      resolvedSeconds = resolvedSeconds ? Math.min(Math.max(resolvedSeconds, 5), 15) : 5
    } else if (lower.includes('minimax-h3')) {
      resolvedSeconds = resolvedSeconds ? Math.min(Math.max(resolvedSeconds, 4), 15) : 5
    } else if (lower.includes('seedance-2.0') || lower.includes('seedance-2-0')) {
      if (resolvedSeconds && resolvedSeconds > 0) {
        resolvedSeconds = Math.min(Math.max(resolvedSeconds, 4), 15)
      }
    } else if (lower.includes('seedance')) {
      if (resolvedSeconds && resolvedSeconds > 0) {
        resolvedSeconds = Math.min(Math.max(resolvedSeconds, 4), 30)
      }
    } else if (lower.includes('happywan')) {
      if (resolvedSeconds && resolvedSeconds > 0) {
        resolvedSeconds = Math.min(Math.max(resolvedSeconds, 2), 45)
      }
    } else if (lower.includes('wan3.0') || lower.includes('wan-3')) {
      if (resolvedSeconds && resolvedSeconds > 0) {
        resolvedSeconds = Math.min(Math.max(resolvedSeconds, 2), 30)
      }
    }

    // Resolve `size` & `ratio` according to official gateway contract
    let resolvedSize =
      input.size ||
      input.resolution ||
      (typeof input.extraParams?.size === 'string' && input.extraParams.size.trim()
        ? input.extraParams.size.trim()
        : undefined)
    let resolvedRatio =
      input.ratio ||
      (typeof input.extraParams?.ratio === 'string' && input.extraParams.ratio.trim()
        ? input.extraParams.ratio.trim()
        : undefined)

    // Normalize tier casing for uppercase-strict models (MiniMax H3, Wan 3.0, HappyWan, HappyHorse)
    const needsUpperTier =
      lower.includes('minimax-h3') ||
      lower.includes('wan3.0') ||
      lower.includes('wan-3') ||
      lower.includes('happywan') ||
      lower.includes('happyhorse')
    if (resolvedSize && needsUpperTier && /^(\d+p|2k)$/i.test(resolvedSize)) {
      resolvedSize = resolvedSize.toUpperCase()
    }

    if (lower.includes('minimax-h3-max')) {
      if (!resolvedSize || resolvedSize === '2K' || resolvedSize === '720P' || resolvedSize === '1080P') {
        resolvedSize = '768P'
      }
      resolvedRatio = undefined
    } else if (lower.includes('minimax-h3')) {
      if (!resolvedSize || resolvedSize === '720P' || resolvedSize === '1080P') {
        resolvedSize = '768P'
      }
      resolvedRatio = undefined
    } else if (lower.includes('happywan') && !resolvedSize) {
      resolvedSize = '720P'
    } else if (
      resolvedRatio &&
      (dimConfig.mode === 'size-pixels-only' || dimConfig.mode === 'size-pixels-or-tier')
    ) {
      const isPixel = resolvedSize ? /^\d+x\d+$/i.test(resolvedSize) : false
      if (!isPixel) {
        const patch = resolveDimensionApiPatch(dimConfig, resolvedRatio, resolvedSize)
        if (patch.size) resolvedSize = patch.size
      }
      resolvedRatio = undefined
      forbiddenKeys.add('ratio')
    }

    // Format `input_reference` (reference video) per model contract:
    // Seedance expects single string URL; MiniMax expects array of URLs; Wan/HappyWan/Magi-2 accept either.
    let formattedInputRef: string | string[] | undefined =
      inputRefList.length === 0
        ? undefined
        : inputRefList.length === 1
          ? inputRefList[0]
          : inputRefList
    if (formattedInputRef) {
      if (lower.includes('seedance')) {
        formattedInputRef = Array.isArray(formattedInputRef)
          ? formattedInputRef[0]
          : formattedInputRef
      } else if (lower.includes('minimax-h3')) {
        formattedInputRef = Array.isArray(formattedInputRef)
          ? formattedInputRef
          : [formattedInputRef]
      }
    }

    const formattedRefImage: string | string[] | undefined =
      orderedReferenceImages.length > 1
        ? orderedReferenceImages
        : orderedReferenceImages[0]

    const payload = buildMergedPayload({
      basePayload: {
        model,
        prompt: input.prompt,
        seconds: resolvedSeconds,
        size: resolvedSize,
        ratio: resolvedRatio,
        first_frame: candidateFirstFrame,
        last_frame: candidateLastFrame,
        reference_image: formattedRefImage,
        input_reference: formattedInputRef,
        reference_audio: candidateRefAudio,
        generate_audio:
          typeof input.generateAudio === 'boolean' ? input.generateAudio : undefined,
        return_last_frame:
          typeof input.returnLastFrame === 'boolean' ? input.returnLastFrame : undefined,
        seed: typeof input.seed === 'number' ? input.seed : undefined,
        enhance_prompt:
          typeof input.enhancePrompt === 'boolean' ? input.enhancePrompt : undefined,
        watermark: typeof input.watermark === 'boolean' ? input.watermark : undefined,
      },
      knownSupportedParams,
      extraParams: videoExtrasForMerge(input.extraParams),
      forbiddenKeys,
    })

    applyWatermark(payload, model, true, input.watermark, input.extraParams, knownSupportedParams)
    assertImageGroupTransport([candidateFirstFrame, candidateLastFrame, ...orderedReferenceImages].filter((x): x is string => Boolean(x)))
    for (const [field, expected] of Object.entries({ first_frame: candidateFirstFrame, last_frame: candidateLastFrame, reference_image: formattedRefImage, input_reference: formattedInputRef, reference_audio: candidateRefAudio })) {
      if (expected !== undefined && JSON.stringify(payload[field]) !== JSON.stringify(expected)) {
        throw new ReferenceContractError(`当前模型不支持所选参考素材字段 ${field}，已停止提交。`)
      }
    }
    checkResolutionTier(model, payload, dimConfig)
    await this.beforeSubmit?.()
    signal?.throwIfAborted()
    const res = await this.authorizedFetch(`${this.endpoint.baseUrl}/videos`, {
      method: 'POST',
      extraHeaders: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: withTimeoutSignal(signal, 60_000),
    })

    if (!res.ok) {
      throw await formatHttpError(res, `POST /videos (model=${model})`)
    }

    const body = (await res.json()) as Record<string, unknown>
    const state = parseVideoTaskState(body)
    if (!state.id) {
      throw new Error(`LYRouter POST /videos 未返回有效的任务 ID: ${JSON.stringify(body).slice(0, 300)}`)
    }
    return state
  }

  async getVideoTask(taskId: string, signal?: AbortSignal): Promise<VideoTaskState> {
    const res = await this.authorizedFetch(
      `${this.endpoint.baseUrl}/videos/${encodeURIComponent(taskId)}`,
      {
        method: 'GET',
        signal: withTimeoutSignal(signal, 30_000),
      },
    )
    if (!res.ok) {
      throw await formatHttpError(res, `GET /videos/${taskId}`)
    }
    const body = (await res.json()) as Record<string, unknown>
    const state = parseVideoTaskState(body)
    if (state.id && state.id !== taskId) throw new Error('视频查询返回了其他任务的结果，已停止下载，请重试查询。')
    return { ...state, id: taskId }
  }

  async downloadVideoContent(options: {
    taskId: string
    workspaceDir: string
    outputDir?: string
    requestedPath?: string
    fallbackDirectUrl?: string
    signal?: AbortSignal
  }): Promise<{ filePath: string; byteSize: number }> {
    const { taskId, workspaceDir, outputDir, requestedPath, fallbackDirectUrl, signal } = options
    const contentUrl = `${this.endpoint.baseUrl}/videos/${encodeURIComponent(taskId)}/content`

    const initialRes = await this.authorizedFetch(contentUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: withTimeoutSignal(signal, 120_000),
    })

    let downloadRes: Response | undefined

    if (REDIRECT_STATUSES.has(initialRes.status)) {
      const location = initialRes.headers.get('location')
      if (!location) {
        throw new Error(`LYRouter GET /videos/${taskId}/content 返回 ${initialRes.status} 但缺少 Location 响应头。`)
      }
      const targetUrl = new URL(location, contentUrl).toString()
      // Never forward LYRouter Bearer key to presigned CDN/OSS redirect targets.
      downloadRes = await fetch(targetUrl, {
        method: 'GET',
        signal: withTimeoutSignal(signal, 300_000),
      })
    } else if (initialRes.ok) {
      const ct = initialRes.headers.get('content-type')?.toLowerCase() ?? ''
      if (ct.includes('application/json')) {
        const body = (await initialRes.json()) as Record<string, unknown>
        const directUrl = extractVideoUrlFromPayload(body) ?? fallbackDirectUrl
        if (!directUrl) {
          throw new Error(`LYRouter /videos/${taskId}/content 返回 JSON 但未找到视频下载链接。`)
        }
        downloadRes = await fetch(directUrl, {
          method: 'GET',
          signal: withTimeoutSignal(signal, 300_000),
        })
      } else {
        downloadRes = initialRes
      }
    } else if (fallbackDirectUrl) {
      downloadRes = await fetch(fallbackDirectUrl, {
        method: 'GET',
        signal: withTimeoutSignal(signal, 300_000),
      })
    } else {
      throw await formatHttpError(initialRes, `GET /videos/${taskId}/content`)
    }

    if (!downloadRes.ok || !downloadRes.body) {
      throw await formatHttpError(downloadRes, `下载视频文件 (${taskId})`)
    }

    const ext = inferExtensionFromMime(downloadRes.headers.get('content-type'), 'mp4')
    const plannedPath = await prepareOutputFilePath({
      workspaceDir,
      defaultOutputDir: outputDir || this.config.outputDir,
      requestedPath,
      prefix: `video-${taskId.slice(-8)}`,
      ext,
    })

    const saved = await streamBodyToValidatedVideoFile({
      finalPath: plannedPath,
      body: downloadRes.body,
      contentType: downloadRes.headers.get('content-type'),
      signal,
    })
    return { filePath: saved.filePath, byteSize: saved.byteSize }
  }

  async waitForVideoAndDownload(options: {
    taskId: string
    initialState?: VideoTaskState
    workspaceDir: string
    outputDir?: string
    requestedPath?: string
    onProgress?: (state: VideoTaskState) => void | Promise<void>
    signal?: AbortSignal
  }): Promise<{
    taskId: string
    status: string
    filePath: string
    byteSize: number
    elapsedMs: number
    lastFrameUrl?: string
  }> {
    const { taskId, workspaceDir, outputDir, requestedPath, onProgress, signal } = options
    const startedAt = Date.now()
    const deadline = startedAt + this.config.videoTimeoutMs

    let current = options.initialState ?? (await this.getVideoTask(taskId, signal))
    await onProgress?.(current)

    while (true) {
      const normalized = current.status.toLowerCase()

      if (normalized === 'completed' || normalized === 'succeeded' || normalized === 'success') {
        try {
          const downloaded = await this.downloadVideoContent({
            taskId,
            workspaceDir,
            outputDir,
            requestedPath,
            fallbackDirectUrl: current.videoUrl,
            signal,
          })
          return {
            taskId,
            status: current.status,
            filePath: downloaded.filePath,
            byteSize: downloaded.byteSize,
            elapsedMs: Date.now() - startedAt,
            lastFrameUrl: current.lastFrameUrl,
          }
        } catch (dlErr) {
          if (signal?.aborted) throw dlErr
          throw new VideoDownloadError(
            taskId,
            dlErr instanceof Error ? dlErr.message : String(dlErr),
          )
        }
      }

      if (isVideoTerminalFailure(current.status)) {
        throw new VideoTaskTerminalError(taskId, current.status, current.errorMessage)
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `LYRouter 视频生成任务 ${taskId} 等待超时（已超过 ${Math.round(
            this.config.videoTimeoutMs / 1_000,
          )} 秒，当前状态: ${current.status}）。可稍后调用 lyrouter_query_video_task 继续查询下载。`,
        )
      }

      await sleep(this.config.videoPollIntervalMs, signal)
      current = await this.getVideoTask(taskId, signal)
      await onProgress?.(current)
    }
  }
}
