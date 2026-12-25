import { audioSlots, audioSlotValue } from './audio-references.js'
import type { LyRouterModelItem } from './client.js'
import { safeDraftParams } from './draft-storage.js'

export const SEEDANCE_26 = 'bytedance/doubao-seedance-2.6'
export const SEEDANCE_26_FLASH = 'bytedance/doubao-seedance-2.6-flash'
export const QWEN_IMAGE_3 = 'qwen/qwen-image-3.0'

// Keep the 2.6-specific tiers and transport options scoped to exact catalog IDs.
const seedance26Models = {
  [SEEDANCE_26]: {
    name: 'Seedance 2.6', tiers: ['720p', '1080p', '4k'],
    maxImages: 30, maxVideos: 10, maxAudios: 10,
  },
  [SEEDANCE_26_FLASH]: {
    name: 'Seedance 2.6 Flash', tiers: ['480p', '720p', '1080p'],
    maxImages: 10, maxVideos: 5, maxAudios: 5,
  },
} as const

export function seedance26Profile(id?: string) {
  if (id === SEEDANCE_26 || id === SEEDANCE_26_FLASH) return seedance26Models[id]
}

export interface VideoReferenceProfile {
  name: string
  maxImages: number
  maxVideos: number
  maxAudios: number
  maxTotal?: number
  allowLastOnly?: boolean
  audioNeedsVisual?: boolean
  taskKey?: 'reference_task_type' | 'omni_reference_task_type'
}

const seedanceTask = 'omni_reference_task_type'
const videoProfiles = {
  'doubao-seedance-2.0': { name: 'Seedance 2.0', maxImages: 9, maxVideos: 3, maxAudios: 3, audioNeedsVisual: true },
  'doubao-seedance-2.5': { name: 'Seedance 2.5', maxImages: 30, maxVideos: 10, maxAudios: 10, taskKey: seedanceTask },
  'doubao-seedance-2.5-flash': { name: 'Seedance 2.5 Flash', maxImages: 10, maxVideos: 5, maxAudios: 5, taskKey: seedanceTask },
  [SEEDANCE_26]: { ...seedance26Models[SEEDANCE_26], taskKey: seedanceTask },
  [SEEDANCE_26_FLASH]: { ...seedance26Models[SEEDANCE_26_FLASH], taskKey: seedanceTask },
  'happywan': { name: 'HappyWan', maxImages: 50, maxVideos: 10, maxAudios: 10, allowLastOnly: true, taskKey: 'reference_task_type' },
  'wan3.0-video': { name: 'Wan 3.0', maxImages: 10, maxVideos: 5, maxAudios: 5 },
  'magi-2': { name: 'Magi-2', maxImages: 10, maxVideos: 5, maxAudios: 5, taskKey: 'omni_reference_task_type' },
  'minimax-h3': { name: 'MiniMax H3', maxImages: 9, maxVideos: 3, maxAudios: 3, maxTotal: 12, allowLastOnly: true },
  // H3 Max channels advertise tail frames and general references separately.
  // Neither capability is guaranteed by the public model ID.
  'minimax-h3-max': { name: 'MiniMax H3 Max', maxImages: 0, maxVideos: 0, maxAudios: 0 },
} as const satisfies Record<string, VideoReferenceProfile>

// Match catalog names and supported short aliases only. A similarly named
// preview, different publisher, or image variant must not inherit these rules.
export function videoReferenceProfile(model: string): VideoReferenceProfile | undefined {
  if (model === SEEDANCE_26 || model === SEEDANCE_26_FLASH) return videoProfiles[model]
  const key = model.toLowerCase()
  if (/^(?:bytedance\/)?doubao-seedance-2\.0(?:-fast|-mini)?$/.test(key)) return videoProfiles['doubao-seedance-2.0']
  if (/^(?:bytedance\/)?doubao-seedance-2\.5(?:-flash)?$/.test(key)) {
    return key.endsWith('-flash') ? videoProfiles['doubao-seedance-2.5-flash'] : videoProfiles['doubao-seedance-2.5']
  }
  if (isWanVideo(key)) return key.includes('happywan') ? videoProfiles.happywan : videoProfiles['wan3.0-video']
  if (/^(?:sandai\/)?magi-2$/.test(key)) return videoProfiles['magi-2']
  if (/^(?:minimax\/)?minimax-h3(?:-max)?$/.test(key)) {
    return key.endsWith('-max') ? videoProfiles['minimax-h3-max'] : videoProfiles['minimax-h3']
  }
}

export function isSeedanceVideoModel(model: string) {
  return model.toLowerCase().includes('seedance-') && !!videoReferenceProfile(model)
}

export const SEEDANCE_FRAME_IMAGE_CONFLICT =
  '首尾帧模式不能与普通参考图混用。请移除普通参考图，或把所有图片都设为「参考图」。'

export interface VideoReferenceCounts {
  first: number
  last: number
  images: number
  videos: number
  audios: number
}

/** Shared by the dock, retry, chat and pre-upload validation. Only count
 * reference slots, never generated audio or the return-last-frame option. */
export function videoReferenceError(model: string, counts: VideoReferenceCounts, task?: unknown): string | undefined {
  const profile = videoReferenceProfile(model)
  if (!profile) return
  const { first, last, images, videos, audios } = counts
  const { name, maxImages, maxVideos, maxAudios, maxTotal, taskKey } = profile
  const frames = first + last
  const refs = images + videos + audios
  if (first > 1 || last > 1) return '首帧和尾帧各只能使用一张图片。'
  if (profile === videoProfiles['minimax-h3-max'] && (last || refs)) {
    return '当前 MiniMax H3 Max 仅支持纯文生视频或单张首帧。请移除其他素材或改用 MiniMax H3。'
  }
  if (last && !first && !profile.allowLastOnly) return images
    ? '尾帧需要搭配首帧。要使用多张参考图，请把尾帧也改为「参考图」。'
    : '使用尾帧时请同时添加首帧。'
  if (frames && (videos || audios)) {
    return '首尾帧不能与参考视频或参考音频混用。请移除视频和音频，或取消首尾帧。'
  }
  if (frames && images) return SEEDANCE_FRAME_IMAGE_CONFLICT
  if (taskKey && task != null) {
    const types = videoTaskOptions(model).map(option => option.value)
    if (typeof task !== 'string' || !types.includes(task)) return name + ' 任务类型仅支持 ' + types.join('、') + '。'
    if (frames && task !== 'auto') return '首尾帧模式请将视频任务设为「自动识别」，或取消首尾帧。'
    if ((task === 'edit' || task === 'extend') && !videos) return '视频编辑和延长需要参考视频，请连接视频卡片。'
    if (profile === videoProfiles.happywan) {
      if (task === 'extend' && (images || audios)) return 'HappyWan 延长视频时仅支持参考视频，请移除参考图和音频。'
      if (task === 'reference' && !refs) return '通用参考任务需要参考素材。文生视频请使用「自动识别」。'
    }
  }
  if (images > maxImages || videos > maxVideos || audios > maxAudios) {
    return name + ' 最多支持 ' + maxImages + ' 张参考图、' + maxVideos + ' 段视频和 ' + maxAudios + ' 段音频。'
  }
  if (maxTotal && refs > maxTotal) return name + ' 参考素材合计最多 ' + maxTotal + ' 份，当前为 ' + refs + ' 份。'
  if (profile.audioNeedsVisual && audios && !images && !videos) {
    return name + ' 使用参考音频时，请同时添加至少一张参考图或一段参考视频。'
  }
}

export function seedanceReferenceError(model: string, counts: VideoReferenceCounts, task?: unknown) {
  if (isSeedanceVideoModel(model)) return videoReferenceError(model, counts, task)
}

export type MediaCategory = 'image' | 'edit' | 'video'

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
  /** Exact upstream API parameter key sent in request JSON (snake_case). */
  key: string
  /** UI display label (Chinese + concise keyword). */
  label: string
  /** Primary dock bar vs expandable model-specific advanced drawer vs reference slot. */
  tier: 'primary' | 'advanced' | 'reference'
  control: ParamControlKind
  options?: Array<{ value: string | number; label: string }>
  min?: number
  max?: number
  step?: number
  /** When true, UI renders quick options plus a custom numeric input bounded by [min, max]. */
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
  | 'optional-pixels'
  | 'aspect-ratio-and-size'
  | 'aspect-ratio-and-area'
  | 'ratio-and-size'
  | 'size-tier-only'

export interface ModelDimensionConfig {
  modelId: string
  isVideo: boolean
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
  /** Unified visual aspect-ratio + resolution/size configuration backed by official LYRouter OpenAPI contracts. */
  dimensionConfig: ModelDimensionConfig
  /** Fields shown directly in the compact primary bar (quality, seconds, n — ratio/size handled by dimensionConfig). */
  primaryFields: ParamFieldSpec[]
  /** Reference asset slots (first_frame, last_frame, reference_image, mask, reference_audio, etc.). */
  referenceFields: ParamFieldSpec[]
  /** Model-specific personalized controls shown in the expandable Advanced Drawer. */
  advancedFields: ParamFieldSpec[]
  /** Whether the model is known or suspected to prefer public HTTP(S) URLs over Base64 Data URIs. */
  prefersPublicUrl: boolean
}

const STANDARD_IMAGE_RATIOS: RatioOptionSpec[] = [
  { value: 'auto', label: '自动', hint: '默认' },
  { value: '1:1', label: '1:1', hint: '方图', w: 1, h: 1 },
  { value: '16:9', label: '16:9', hint: '横屏', w: 16, h: 9 },
  { value: '9:16', label: '9:16', hint: '竖屏', w: 9, h: 16 },
  { value: '4:3', label: '4:3', hint: '经典', w: 4, h: 3 },
  { value: '3:4', label: '3:4', hint: '海报', w: 3, h: 4 },
  { value: '3:2', label: '3:2', hint: '摄影', w: 3, h: 2 },
  { value: '2:3', label: '2:3', hint: '人像', w: 2, h: 3 },
  { value: '21:9', label: '21:9', hint: '电影', w: 21, h: 9 },
]

const GEMINI_IMAGE_RATIOS: RatioOptionSpec[] = [
  { value: 'auto', label: '自动', hint: '默认' },
  { value: '1:1', label: '1:1', hint: '方图', w: 1, h: 1 },
  { value: '16:9', label: '16:9', hint: '横屏', w: 16, h: 9 },
  { value: '9:16', label: '9:16', hint: '竖屏', w: 9, h: 16 },
  { value: '4:3', label: '4:3', hint: '经典', w: 4, h: 3 },
  { value: '3:4', label: '3:4', hint: '海报', w: 3, h: 4 },
  { value: '3:2', label: '3:2', hint: '摄影', w: 3, h: 2 },
  { value: '2:3', label: '2:3', hint: '人像', w: 2, h: 3 },
  { value: '4:5', label: '4:5', hint: '社媒', w: 4, h: 5 },
  { value: '5:4', label: '5:4', hint: '横幅', w: 5, h: 4 },
  { value: '21:9', label: '21:9', hint: '电影', w: 21, h: 9 },
]

const VIDEO_ADAPTIVE_RATIOS: RatioOptionSpec[] = [
  { value: 'adaptive', label: '自适应', hint: '跟随素材' },
  { value: '16:9', label: '16:9', hint: '横屏', w: 16, h: 9 },
  { value: '9:16', label: '9:16', hint: '竖屏', w: 9, h: 16 },
  { value: '1:1', label: '1:1', hint: '方图', w: 1, h: 1 },
  { value: '4:3', label: '4:3', hint: '经典', w: 4, h: 3 },
  { value: '3:4', label: '3:4', hint: '竖版', w: 3, h: 4 },
  { value: '21:9', label: '21:9', hint: '电影', w: 21, h: 9 },
]

const FIXED_VIDEO_RATIOS = VIDEO_ADAPTIVE_RATIOS.filter(ratio => ratio.value !== 'adaptive')

const SEEDREAM_PIXEL_MAP: Record<string, Record<string, string>> = {
  '1K': {
    '1:1': '1024x1024',
    '16:9': '1280x720',
    '9:16': '720x1280',
    '4:3': '1152x864',
    '3:4': '864x1152',
    '3:2': '1248x832',
    '2:3': '832x1248',
    '21:9': '1536x640',
  },
  '1.5K': {
    '1:1': '1536x1536',
    '16:9': '1920x1080',
    '9:16': '1080x1920',
    '4:3': '1728x1296',
    '3:4': '1296x1728',
    '3:2': '1872x1248',
    '2:3': '1248x1872',
    '21:9': '2240x960',
  },
  '2K': {
    '1:1': '2048x2048',
    '16:9': '2560x1440',
    '9:16': '1440x2560',
    '4:3': '2304x1728',
    '3:4': '1728x2304',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3024x1296',
  },
}

const GEMINI_PIXEL_MAP: Record<string, Record<string, string>> = {
  '1K': {
    '1:1': '1024x1024',
    '16:9': '1376x768',
    '9:16': '768x1376',
    '4:3': '1200x896',
    '3:4': '896x1200',
    '3:2': '1264x848',
    '2:3': '848x1264',
    '4:5': '928x1152',
    '5:4': '1152x928',
    '21:9': '1344x576',
  },
  '2K': {
    '1:1': '2048x2048',
    '16:9': '2752x1536',
    '9:16': '1536x2752',
    '4:3': '2400x1792',
    '3:4': '1792x2400',
    '3:2': '2528x1696',
    '2:3': '1696x2528',
    '4:5': '1856x2304',
    '5:4': '2304x1856',
    '21:9': '2688x1152',
  },
  '4K': {
    '1:1': '4096x4096',
    '16:9': '5504x3072',
    '9:16': '3072x5504',
    '4:3': '4800x3584',
    '3:4': '3584x4800',
    '3:2': '5056x3392',
    '2:3': '3392x5056',
    '4:5': '3712x4608',
    '5:4': '4608x3712',
    '21:9': '6336x2688',
  },
}

// GPT-Image official constraints: both width & height divisible by 16, max side <= 3840, total pixels 1MP..8.3MP.
const GPT_IMAGE_PIXEL_MAP: Record<string, Record<string, string>> = {
  standard: {
    '1:1': '1024x1024',
    '16:9': '1824x1024',
    '9:16': '1024x1824',
    '4:3': '1408x1056',
    '3:4': '1056x1408',
    '3:2': '1536x1024',
    '2:3': '1024x1536',
    '21:9': '2016x864',
  },
  hd: {
    '1:1': '2048x2048',
    '16:9': '2752x1536',
    '9:16': '1536x2752',
    '4:3': '2304x1728',
    '3:4': '1728x2304',
    '3:2': '2496x1664',
    '2:3': '1664x2496',
    '21:9': '3136x1344',
  },
}

const SEEDANCE_VIDEO_PIXEL_MAP: Record<string, Record<string, string>> = {
  '480p': {
    '16:9': '854x480',
    '9:16': '480x854',
    '1:1': '480x480',
    '4:3': '640x480',
    '3:4': '480x640',
    '21:9': '1120x480',
  },
  '720p': {
    '16:9': '1280x720',
    '9:16': '720x1280',
    '1:1': '720x720',
    '4:3': '960x720',
    '3:4': '720x960',
    '21:9': '1680x720',
  },
  '1080p': {
    '16:9': '1920x1080',
    '9:16': '1080x1920',
    '1:1': '1080x1080',
    '4:3': '1440x1080',
    '3:4': '1080x1440',
    '21:9': '2520x1080',
  },
}

const VIDEO_1080P_PRESETS = {
  '16:9': '1920x1080', '9:16': '1080x1920', '1:1': '1440x1440',
  '4:3': '1664x1248', '3:4': '1248x1664', '21:9': '2206x946',
}

// Pixel aliases are accepted on input. Both 2.6 models submit a tier and an optional ratio.
const SEEDANCE_26_PIXEL_MAP = {
  '480p': {
    '16:9': '854x480', '9:16': '480x854', '1:1': '640x640',
    '4:3': '752x560', '3:4': '560x752', '21:9': '992x432',
  },
  '720p': {
    '16:9': '1280x720', '9:16': '720x1280', '1:1': '960x960',
    '4:3': '1112x834', '3:4': '834x1112', '21:9': '1470x630',
  },
  '1080p': VIDEO_1080P_PRESETS,
  '4k': {
    '16:9': '3840x2160', '9:16': '2160x3840', '1:1': '2880x2880',
    '4:3': '3326x2494', '3:4': '2494x3326', '21:9': '4398x1886',
  },
}

export function normalizeLegacyGemini21x9Size(
  modelId: string,
  size: string | undefined,
  extraParams?: Record<string, unknown>,
): string | undefined {
  if (!size || !extraParams) return size
  const lower = modelId.toLowerCase()
  const isAffectedGemini =
    lower.includes('gemini-3.1-flash-image') ||
    lower.includes('gemini-3-1-flash-image') ||
    lower.includes('gemini-3-pro-image') ||
    lower.includes('gemini-nano-banana-2.1') ||
    lower.includes('nano-banana-2.1')
  if (!isAffectedGemini) return size

  const uiRatio = typeof extraParams._uiRatio === 'string' ? extraParams._uiRatio.trim() : undefined
  const uiTier =
    typeof extraParams._uiTier === 'string' ? extraParams._uiTier.trim().toUpperCase() : undefined
  if (uiRatio !== '21:9') return size

  const cleanSize = size.trim().toLowerCase()
  if (uiTier === '1K' && cleanSize === '1584x672') {
    return GEMINI_PIXEL_MAP['1K']!['21:9']
  }
  if (uiTier === '2K' && cleanSize === '3168x1344') {
    return GEMINI_PIXEL_MAP['2K']!['21:9']
  }
  return size
}

export function hasImageDimensionContract(model: string): boolean {
  return model === QWEN_IMAGE_3 ||
    /^(?:bytedance\/)?doubao-seedream-5\.(?:0-pro|5)$/i.test(model) ||
    /^(?:openai\/)?gpt-image-2(?:\.[56]-(?:sunburst|flare))?$/i.test(model) ||
    /^(?:minimax\/)?minimax-h3-image(?:-highspeed)?$/i.test(model) ||
    /^(?:google\/)?gemini-(?:3(?:-pro|[.-]1-flash)-image|nano-banana-(?:2\.1|3))$/i.test(model)
}

/** Only the actual operation can restrict an image's dimensions. A reference alone cannot. */
export function imageDimensionMode(
  model: string, params: Record<string, unknown>, hasMask = false,
): 'mask' | 'upscale' | 'layers' | undefined {
  if (!hasImageDimensionContract(model)) return
  const id = model.toLowerCase()
  if (id.includes('nano-banana-3')) {
    if (hasMask) return 'mask'
    if (typeof params.task === 'string' && params.task.trim() === 'UPSCALE') return 'upscale'
  }
  const layers = params.layer_decomposition
  if (id.includes('seedream') && (layers === true || layers === 'true' || layers === 1 || layers === '1')) {
    return 'layers'
  }
}

export function isWanVideo(modelId: string): boolean {
  return /^(?:qwen\/)?(?:wan3\.0-video|happywan)(?:-prime)?$/i.test(modelId)
}

export function resolveModelDimensionConfig(modelId: string, isVideo: boolean): ModelDimensionConfig {
  return { modelId, isVideo, ...dimensionOptions(modelId, isVideo) }
}

function dimensionOptions(modelId: string, isVideo: boolean): Omit<ModelDimensionConfig, 'modelId' | 'isVideo'> {
  const lower = modelId.toLowerCase()

  if (isVideo) {
    if (lower.includes('minimax-h3')) {
      const max = lower.includes('minimax-h3-max')
      return {
        mode: 'ratio-and-size',
        ratios: FIXED_VIDEO_RATIOS,
        tiers: [
          { value: '480P', label: max ? '480P 极速' : '480P 兼容档' },
          { value: '768P', label: '768P 高清' },
          ...(max ? [] : [{ value: '2K', label: '2K 超清' }]),
        ],
        defaultRatio: '16:9',
        defaultTier: '768P',
        note: max ? '文生视频可选固定比例，使用首帧时跟随首帧。'
          : '使用帧图时按原图比例生成，首尾帧同时提供时跟随首帧。480P 仅部分渠道支持。',
      }
    }
    if (lower.includes('magi-2')) {
      return {
        mode: 'size-pixels-only',
        ratios: FIXED_VIDEO_RATIOS,
        tiers: [{ value: '1080p', label: '1080p 原生' }],
        defaultRatio: '16:9',
        defaultTier: '1080p',
        pixelMap: { '1080p': VIDEO_1080P_PRESETS },
        note: '原生 1080p 画质，可选 6 种比例。',
      }
    }
    if (lower.includes('happywan') || lower.includes('wan3.0') || lower.includes('wan-3') || lower.includes('happyhorse')) {
      return {
        mode: 'ratio-and-size',
        ratios: VIDEO_ADAPTIVE_RATIOS,
        tiers: [
          { value: '480P', label: '480P 极速' },
          { value: '720P', label: '720P 高清' },
          { value: '1080P', label: '1080P 超清' },
        ],
        defaultRatio: 'adaptive',
        defaultTier: '720P',
        // Wan accepts short-edge pixel aliases. Reopen them as a tier and a fixed ratio.
        ...(isWanVideo(modelId) ? { pixelMap: {
          '480P': SEEDANCE_VIDEO_PIXEL_MAP['480p'],
          '720P': SEEDANCE_VIDEO_PIXEL_MAP['720p'],
          '1080P': SEEDANCE_VIDEO_PIXEL_MAP['1080p'],
        } } : {}),
        note: '可选固定比例或自适应比例，清晰度可单独设置。',
      }
    }
    const seedance = seedance26Profile(modelId)
    if (seedance) {
      const labels = { '480p': '480p 极速', '720p': '720p 高清', '1080p': '1080p 超清', '4k': '4K 超高清' }
      return {
        mode: 'ratio-and-size',
        ratios: VIDEO_ADAPTIVE_RATIOS,
        tiers: seedance.tiers.map(value => ({ value, label: labels[value] })),
        defaultRatio: 'adaptive',
        defaultTier: '720p',
        pixelMap: Object.fromEntries(seedance.tiers.map(tier => [tier, SEEDANCE_26_PIXEL_MAP[tier]])),
        note: '首帧、首尾帧、编辑和延长跟随素材比例。',
      }
    }
    // Doubao Seedance 2.0 / 2.5 series & generic video models
    const limited = /^(?:bytedance\/)?doubao-seedance-(?:2\.0-(?:fast|mini)|2\.5-flash)$/.test(lower)
    return {
      mode: 'size-pixels-or-tier',
      ratios: VIDEO_ADAPTIVE_RATIOS,
      tiers: [
        { value: '480p', label: '480p 极速' },
        { value: '720p', label: '720p 高清' },
        ...(limited ? [] : [{ value: '1080p', label: '1080p 超清' }]),
      ],
      defaultRatio: 'adaptive',
      defaultTier: '720p',
      // Keep 1080p for reverse lookup of older cards. Only tiers listed above may be sent.
      pixelMap: SEEDANCE_VIDEO_PIXEL_MAP,
      note: '自适应时只指定清晰度。选定比例后自动换算像素尺寸。',
    }
  }

  // --- Image Models ---
  if (lower.includes('seedream')) {
    return {
      mode: 'size-pixels-or-tier',
      ratios: STANDARD_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '1.5K', label: '1.5K 均衡' },
        { value: '2K', label: '2K 高清' },
      ],
      defaultRatio: 'auto',
      defaultTier: '2K',
      pixelMap: SEEDREAM_PIXEL_MAP,
      note: '最高支持 2K。选定比例后自动换算尺寸，总像素不少于 921,600。',
    }
  }
  if (lower.includes('gemini-nano-banana-3')) {
    return {
      mode: 'aspect-ratio-and-size',
      ratios: GEMINI_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '2K', label: '2K 高清' },
        { value: '4K', label: '4K 超清' },
        { value: '8K', label: '8K 极清' },
      ],
      defaultRatio: 'auto',
      defaultTier: '1K',
      note: '直接超分至 8K 需要至少 210 万像素的原图。1K 原图请先超分至 2K，再用新图超分至 8K。',
    }
  }
  if (lower.includes('gemini')) {
    return {
      mode: 'size-pixels-or-tier',
      ratios: GEMINI_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '2K', label: '2K 高清' },
        { value: '4K', label: '4K 超清' },
      ],
      defaultRatio: 'auto',
      defaultTier: '1K',
      pixelMap: GEMINI_PIXEL_MAP,
      note: '像素尺寸将转换为 Gemini 支持的比例和清晰度档位。',
    }
  }
  if (lower.includes('gpt-image')) {
    return {
      mode: 'size-pixels-only',
      ratios: STANDARD_IMAGE_RATIOS.filter(r => r.value !== 'auto'),
      tiers: [
        { value: 'standard', label: '标准 (~1.5MP)' },
        { value: 'hd', label: '高清 (~4MP)' },
      ],
      defaultRatio: '1:1',
      defaultTier: 'standard',
      pixelMap: GPT_IMAGE_PIXEL_MAP,
      note: '指定尺寸时，宽和高均需为 16 的倍数。历史卡片可保留自动尺寸。',
    }
  }
  if (lower.includes('minimax-h3-image')) {
    return {
      mode: 'aspect-ratio-and-area',
      ratios: STANDARD_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '2K', label: '2K 高清' },
        { value: '4K', label: '4K 超清' },
      ],
      defaultRatio: 'auto',
      defaultTier: '4K',
      note: '可选比例和清晰度，或单独指定像素宽高。使用原提示词时需固定比例或宽高。',
    }
  }
  if (modelId === QWEN_IMAGE_3) {
    return {
      mode: 'optional-pixels',
      ratios: STANDARD_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '2K', label: '2K 高清' },
      ],
      defaultRatio: 'auto',
      pixelMap: { '1K': SEEDREAM_PIXEL_MAP['1K'], '2K': SEEDREAM_PIXEL_MAP['2K'] },
      note: '单选清晰度时比例默认为 1:1，单选比例时清晰度默认为 1K。',
    }
  }
  if (lower.includes('qwen-image')) {
    return {
      mode: 'size-pixels-or-tier',
      ratios: STANDARD_IMAGE_RATIOS,
      tiers: [
        { value: '1K', label: '1K 标准' },
        { value: '2K', label: '2K 高清' },
      ],
      defaultRatio: 'auto',
      defaultTier: '1K',
      pixelMap: SEEDREAM_PIXEL_MAP,
      note: '可选 1K 或 2K，也可指定像素宽高。',
    }
  }
  return {
    mode: 'size-pixels-or-tier',
    ratios: STANDARD_IMAGE_RATIOS,
    tiers: [
      { value: '1K', label: '1K 标准' },
      { value: '2K', label: '2K 高清' },
    ],
    defaultRatio: 'auto',
    defaultTier: '1K',
    pixelMap: SEEDREAM_PIXEL_MAP,
  }
}

export function normalizePixels(size: string): string | undefined {
  const pixels = /^(\d+)[x*×](\d+)$/i.exec(size.trim())
  if (!pixels) return
  const width = Number(pixels[1]), height = Number(pixels[2])
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) return
  return `${width}x${height}`
}

export function findPixelPreset(config: Pick<ModelDimensionConfig, 'pixelMap'>, size: string) {
  const sizeKey = normalizePixels(size)
  if (!sizeKey) return
  // Presets have nominal ratios: Qwen's 1536x640 is 21:9 and Gemini's 1376x768 is 16:9.
  for (const [tier, map] of Object.entries(config.pixelMap ?? {})) {
    const preset = Object.entries(map).find(([, px]) => px === sizeKey)
    if (preset) return { tier, ratio: preset[0] }
  }
}

/** Earlier Flash drafts used the generic short-edge table. Never advertise or submit those aliases. */
export function legacyFlashPreset(model: string, size: string) {
  if (model !== SEEDANCE_26_FLASH) return
  const old = findPixelPreset({ pixelMap: SEEDANCE_VIDEO_PIXEL_MAP }, size)
  if (old && !findPixelPreset({ pixelMap: SEEDANCE_26_PIXEL_MAP }, size)) return old
}

export function savedPixelPreset(config: ModelDimensionConfig, size: string) {
  return findPixelPreset(config, size) ?? legacyFlashPreset(config.modelId, size)
}

export function ratioFromPixels(size: string, pixelMap: ModelDimensionConfig['pixelMap']): string | undefined {
  const key = normalizePixels(size)
  if (!key) return
  const preset = findPixelPreset({ pixelMap }, key)
  if (preset) return preset.ratio
  const [width, height] = key.split('x').map(Number)
  let a = width, b = height
  while (b) [a, b] = [b, a % b]
  return `${width / a}:${height / a}`
}

/** Recover the requested canvas ratio without adding metadata to the model payload. */
export function resolveCanvasImageRatio(
  model: string, params: Record<string, unknown>, useModelDefault = false,
): string | undefined {
  const config = resolveModelDimensionConfig(model, false)
  const rawSize = params.size ?? params.resolution
  const size = typeof rawSize === 'string' ? rawSize.trim() : ''
  const normalized = normalizeLegacyGemini21x9Size(model, normalizePixels(size) ?? size, params) ?? size
  const pixelRatio = ratioFromPixels(normalized, config.pixelMap)
  if (imageDimensionMode(model, params)) return 'auto'
  // Pixel-based models submit the exact size, even when a UI hint is stale.
  if (config.mode !== 'aspect-ratio-and-area' && pixelRatio) return pixelRatio
  // Legacy MiniMax requests with area used that field instead of size.
  if (config.mode === 'aspect-ratio-and-area' && typeof params.area === 'string' && params.area.trim()) {
    const ratio = typeof params.aspect_ratio === 'string' ? params.aspect_ratio.trim() : ''
    return ratio || config.defaultRatio
  }
  if (config.mode === 'aspect-ratio-and-area' && pixelRatio) return pixelRatio
  if (size.toLowerCase() === 'auto' && config.mode === 'size-pixels-only') return 'auto'
  const squareTier = config.mode === 'optional-pixels' && config.tiers.some(t => t.value === size.toUpperCase())
  for (const raw of [params.aspect_ratio, params.ratio, !size && params._uiRatio]) {
    if (typeof raw !== 'string') continue
    const ratio = raw.trim()
    if (/^[1-9]\d*:[1-9]\d*$/.test(ratio)) return ratio
    if (ratio === 'auto') return squareTier ? '1:1' : 'auto'
  }
  if (config.mode === 'optional-pixels') return squareTier ? '1:1' : 'auto'
  if (!size && params._uiModelDefault === true) return 'auto'
  return pixelRatio ?? (size || useModelDefault ? config.defaultRatio : undefined)
}

/**
 * Translates a (ratio, tier) UI selection into the exact official LYRouter API parameter patch.
 */
export function resolveDimensionApiPatch(
  config: ModelDimensionConfig,
  ratio: string | undefined,
  tier: string | undefined,
): { size?: string; aspect_ratio?: string; area?: string; ratio?: string } {
  const effRatio = ratio || config.defaultRatio
  const namedTier = config.isVideo && tier
    ? config.tiers.find(t => t.value.toLowerCase() === tier.trim().toLowerCase())?.value : undefined
  const effTier = namedTier || tier || config.defaultTier
  const isAutoRatio = !effRatio || effRatio === 'auto' || effRatio === 'adaptive'

  switch (config.mode) {
    case 'optional-pixels': {
      if (isAutoRatio && !effTier) return {}
      return { size: config.pixelMap?.[effTier || '1K']?.[isAutoRatio ? '1:1' : effRatio!] }
    }
    case 'size-tier-only':
      return { size: effTier }
    case 'size-pixels-only': {
      const targetRatio = isAutoRatio ? config.defaultRatio || '1:1' : effRatio
      const targetTier = effTier || config.defaultTier || Object.keys(config.pixelMap ?? {})[0] || ''
      const mapped = config.pixelMap?.[targetTier]?.[targetRatio]
      return { size: mapped || targetTier }
    }
    case 'size-pixels-or-tier': {
      if (isAutoRatio) {
        return { size: effTier }
      }
      const targetTier = effTier || config.defaultTier || Object.keys(config.pixelMap ?? {})[0] || ''
      const mapped = config.pixelMap?.[targetTier]?.[effRatio!]
      return { size: mapped || effTier }
    }
    case 'aspect-ratio-and-size':
      return {
        ...(isAutoRatio ? {} : { aspect_ratio: effRatio }),
        ...(effTier ? { size: effTier } : {}),
      }
    case 'aspect-ratio-and-area':
      return {
        aspect_ratio: effRatio || 'auto',
        area: effTier || '4K',
      }
    case 'ratio-and-size':
      return {
        ratio: effRatio || 'adaptive',
        ...(effTier ? { size: effTier } : {}),
      }
  }
}

function getVideoDurationSpec(modelId: string): ParamFieldSpec {
  const lower = modelId.toLowerCase()
  if (lower.includes('happywan')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 2,
      max: 45,
      options: [
        { value: -1, label: '自动 (-1)' },
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 30, label: '30 秒' },
        { value: 45, label: '45 秒' },
      ],
      description: 'HappyWan 支持 2~45 整秒或自动时长 (-1)',
    }
  }
  if (lower.includes('wan3.0') || lower.includes('wan-3')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 2,
      max: 30,
      options: [
        { value: -1, label: '智能 (-1)' },
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 30, label: '30 秒' },
      ],
      description: 'Wan 3.0 支持 2~30 整秒或智能时长 (-1)',
    }
  }
  if (lower.includes('magi-2')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 4,
      max: 30,
      defaultValue: 5,
      options: [
        { value: 4, label: '4 秒' },
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 30, label: '30 秒' },
      ],
      description: 'Magi-2 必填 4~30 整秒（未选时默认 5 秒）',
    }
  }
  if (lower.includes('minimax-h3-max')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 5,
      max: 15,
      defaultValue: 5,
      options: [
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
      ],
      description: 'MiniMax H3 Max 必填 5~15 整秒（不支持 4 秒，未选默认 5 秒）',
    }
  }
  if (lower.includes('minimax-h3')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 4,
      max: 15,
      defaultValue: 5,
      options: [
        { value: 4, label: '4 秒' },
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
      ],
      description: 'MiniMax H3 必填 4~15 整秒（未选默认 5 秒）',
    }
  }
  if (lower.includes('seedance-2.0') || lower.includes('seedance-2-0')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 4,
      max: 15,
      options: [
        { value: 4, label: '4 秒' },
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
      ],
      description: 'Seedance 2.0 系列支持 4~15 整秒（视频编辑任务自动跟随源视频时长）',
    }
  }
  if (lower.includes('seedance')) {
    const seedance = seedance26Profile(modelId)
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 4,
      max: 30,
      options: [
        ...(seedance ? [{ value: -1, label: '自动 (-1)' }] : []),
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 20, label: '20 秒' },
        { value: 30, label: '30 秒' },
      ],
      description: seedance
        ? seedance.name + ' 支持 4–30 整秒或自动，编辑跟随源视频时长'
        : 'Seedance 2.5 系列支持 4~30 整秒（视频编辑任务自动跟随源视频时长）',
    }
  }
  if (lower.includes('happyhorse')) {
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 3,
      max: 15,
      options: [
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
      ],
      description: 'HappyHorse 1.1 支持 3~15 整秒',
    }
  }
  return {
    key: 'seconds',
    label: '视频时长',
    tier: 'primary',
    control: 'select',
    allowCustom: true,
    min: 4,
    max: 15,
    options: [
      { value: 5, label: '5 秒' },
      { value: 8, label: '8 秒' },
      { value: 10, label: '10 秒' },
    ],
    description: '视频持续秒数',
  }
}

// Use the same scalar fields for submission and replay. The canvas stores the
// prompt and ordered sources separately, never the temporary upload URLs here.
const SEEDANCE_26_OPTIONS = [
  'seconds', 'size', 'ratio', 'generate_audio', 'omni_reference_task_type',
  'watermark', 'return_last_frame', 'seed', 'output_format',
]
const QWEN_IMAGE_3_OPTIONS = [
  'size', 'n', 'negative_prompt', 'prompt_extend', 'prompt_extend_mode',
  'enable_thinking', 'watermark', 'seed', 'response_format',
]

export type CanvasOptions = Record<string, string | number | boolean>
export function canvasOptions(payload: Record<string, unknown>, catalogFields?: readonly string[]): CanvasOptions {
  // Only replayable scalar generation options. Media slots are rebuilt from the
  // graph and local reference paths, never copied from an encoded API request.
  const result: CanvasOptions = {}
  for (const [key, value] of Object.entries(payload)) {
    if (!CANVAS_OPTIONS.has(key)) {
      // Models outside the built-in profiles can advertise their own scalar
      // controls. Keep those settings, never request metadata or media slots.
      if (!catalogFields?.includes(key) || /^_|^(?:model|prompt|content|mask|first_frame|last_frame|input_reference)$|(?:image|audio|video|url|path|base64|reference)/i.test(key)) continue
      if (typeof value === 'string' && /^\s*(?:https?:|data:)/i.test(value)) continue
    }
    if (typeof value === 'boolean' || typeof value === 'number' ||
        (typeof value === 'string' && !/^\s*data:/i.test(value))) result[key] = value
  }
  return catalogFields ? safeDraftParams(result) as CanvasOptions : result
}

const CANVAS_OPTIONS = new Set([
  ...SEEDANCE_26_OPTIONS, ...QWEN_IMAGE_3_OPTIONS,
  'aspect_ratio', 'area', 'quality', 'background', 'output_compression', 'moderation',
  'disable_prompt_enhanced', 'aigc_watermark', 'task', 'layer_decomposition',
  'reference_task_type', 'enhance_prompt',
])

/** Official LYRouter gateway contract params per model family (correcting missing/legacy `/v1/models` entries). */
function getOfficialGatewayParams(model: LyRouterModelItem, isVideo: boolean): string[] {
  const lower = model.id.toLowerCase()

  if (isVideo) {
    // Family defaults can also match previews and other publishers. Audio
    // input is advertised only for IDs with explicit reference limits.
    const audioFields = videoReferenceProfile(model.id)?.maxAudios ? ['reference_audio'] : []
    if (lower.includes('minimax-h3-max')) {
      return [
        'prompt',
        'seconds',
        'size',
        'ratio',
        'first_frame',
        'watermark',
      ]
    }
    if (lower.includes('minimax-h3')) {
      return [
        'prompt',
        'seconds',
        'size',
        'ratio',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        ...audioFields,
        'watermark',
      ]
    }
    if (lower.includes('magi-2')) {
      return [
        'prompt',
        'seconds',
        'size',
        'seed',
        'enhance_prompt',
        'watermark',
        'generate_audio',
        'omni_reference_task_type',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        ...audioFields,
      ]
    }
    if (lower.includes('happywan')) {
      return [
        'prompt',
        'seconds',
        'size',
        'ratio',
        'first_frame',
        'last_frame',
        'input_reference',
        'reference_image',
        ...audioFields,
        'reference_task_type',
        'generate_audio',
        'watermark',
        'return_last_frame',
      ]
    }
    if (lower.includes('wan3.0') || lower.includes('wan-3')) {
      return [
        'prompt',
        'seconds',
        'size',
        'ratio',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        ...audioFields,
        'generate_audio',
        'prompt_extend',
        'seed',
        'watermark',
        'return_last_frame',
      ]
    }
    if (seedance26Profile(model.id)) {
      return [
        'prompt', 'first_frame', 'last_frame', 'reference_image', 'input_reference', ...audioFields,
        ...SEEDANCE_26_OPTIONS,
      ]
    }
    if (lower.includes('seedance-2.5')) {
      return [
        'prompt',
        'seconds',
        'size',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        ...audioFields,
        'generate_audio',
        'watermark',
        'output_format',
        'omni_reference_task_type',
        'return_last_frame',
      ]
    }
    if (lower.includes('seedance')) {
      return [
        'prompt',
        'seconds',
        'size',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        ...audioFields,
        'generate_audio',
        'watermark',
        'return_last_frame',
      ]
    }
    if (lower.includes('happyhorse')) {
      if (/(?:^|[-_./])t2v(?:$|[-_./])/i.test(lower)) {
        return ['prompt', 'seconds', 'size', 'ratio', 'seed', 'watermark']
      }
      if (/(?:^|[-_./])i2v(?:$|[-_./])/i.test(lower)) {
        return ['prompt', 'seconds', 'size', 'ratio', 'first_frame', 'seed', 'watermark']
      }
      if (/(?:^|[-_./])r2v(?:$|[-_./])/i.test(lower)) {
        return ['prompt', 'seconds', 'size', 'ratio', 'reference_image', 'seed', 'watermark']
      }
      return [
        'prompt',
        'seconds',
        'size',
        'ratio',
        'first_frame',
        'reference_image',
        'seed',
        'watermark',
      ]
    }
  } else {
    if (lower.includes('seedream-5.5')) {
      return [
        'prompt',
        'size',
        'image',
        'background',
        'output_format',
        'response_format',
        'watermark',
        'layer_decomposition',
      ]
    }
    if (lower.includes('seedream')) {
      return [
        'prompt',
        'size',
        'image',
        'background',
        'output_format',
        'response_format',
        'watermark',
        'layer_decomposition',
      ]
    }
    if (lower.includes('gemini-nano-banana-3')) {
      return [
        'prompt',
        'size',
        'aspect_ratio',
        'image',
        'mask',
        'background',
        'output_format',
        'task',
      ]
    }
    if (lower.includes('gemini')) {
      return ['prompt', 'size', 'image']
    }
    if (lower.includes('gpt-image-2.6') || lower.includes('gpt-image-2.5')) {
      return ['prompt', 'size', 'quality', 'n', 'mask', 'background', 'output_format', 'moderation']
    }
    if (lower.includes('gpt-image-2')) {
      return ['prompt', 'size', 'quality', 'n', 'mask', 'background', 'output_format', 'moderation']
    }
    if (lower.includes('minimax-h3-image')) {
      return [
        'prompt',
        'images',
        'size',
        'aspect_ratio',
        'area',
        'n',
        'output_format',
        'output_compression',
        'response_format',
        'disable_prompt_enhanced',
        'aigc_watermark',
      ]
    }
    if (model.id === QWEN_IMAGE_3) {
      return ['prompt', 'image', ...QWEN_IMAGE_3_OPTIONS]
    }
    if (lower.includes('qwen-image')) {
      return [
        'prompt',
        'image',
        'size',
        'n',
        'negative_prompt',
        'prompt_extend',
        'watermark',
        'seed',
      ]
    }
  }

  const raw = Array.isArray(model.supported_params) ? [...model.supported_params] : []
  if (raw.length > 0) return raw
  return isVideo
    ? ['prompt', 'seconds', 'size', 'ratio', 'first_frame', 'last_frame', 'reference_image']
    : ['prompt', 'size', 'n']
}

/** Resolve the current model contract's one optional watermark field. */
export function applyWatermark(
  payload: Record<string, unknown>, model: string, isVideo: boolean,
  explicit: unknown, extra?: Record<string, unknown>, supported?: readonly string[],
): void {
  const params = getOfficialGatewayParams({ id: model, supported_params: supported ? [...supported] : undefined }, isVideo)
  const field = params.includes('aigc_watermark') ? 'aigc_watermark' : params.includes('watermark') ? 'watermark' : undefined
  const choice = typeof explicit === 'boolean' ? explicit : field ? extra?.[field] : undefined
  delete payload.watermark
  delete payload.aigc_watermark
  if (field) payload[field] = typeof choice === 'boolean' ? choice : false
}

export function videoTaskOptions(modelId: string) {
  const automatic = { value: 'auto', label: '自动识别' }
  if (modelId.toLowerCase().includes('magi-2')) return [automatic]
  return [
    automatic,
    { value: 'reference', label: '通用参考' },
    { value: 'edit', label: '视频编辑（沿用源时长）' },
    { value: 'extend', label: '视频延长' },
  ]
}

/** Known field definitions keyed by LYRouter official gateway parameter name. */
function buildKnownFieldSpec(paramKey: string, model: LyRouterModelItem, isVideo: boolean): ParamFieldSpec {
  const idLower = model.id.toLowerCase()

  switch (paramKey) {
    case 'quality': {
      const isGpt26 = idLower.includes('gpt-image-2.6')
      const isGpt2Strict = idLower === 'openai/gpt-image-2'
      return {
        key: 'quality',
        label: '图像质量',
        tier: 'primary',
        control: 'select',
        defaultValue: isGpt2Strict ? 'medium' : undefined,
        options: isGpt26
          ? [
              { value: 'auto', label: 'Auto (自动)' },
              { value: 'low', label: 'Low (快速)' },
              { value: 'medium', label: 'Medium (均衡)' },
              { value: 'high', label: 'High (精绘)' },
              { value: 'xhigh', label: 'XHigh (极精)' },
              { value: 'max', label: 'Max (极致)' },
            ]
          : [
              { value: 'auto', label: 'Auto (自动)' },
              { value: 'low', label: 'Low (快速)' },
              { value: 'medium', label: 'Medium (均衡)' },
              { value: 'high', label: 'High (精绘)' },
            ],
        description: isGpt2Strict
          ? 'GPT-Image 2 必填图像质量档位（未选时默认 medium）'
          : '控制生图精细度与 Token 消耗',
      }
    }
    case 'seconds':
      return getVideoDurationSpec(model.id)
    case 'n': {
      const maxN = idLower.includes('qwen-image') ? 6 : 10
      const opts = [
        { value: 1, label: '1 张' },
        { value: 2, label: '2 张' },
        { value: 4, label: '4 张' },
      ]
      return {
        key: 'n',
        label: '生成张数',
        tier: 'primary',
        control: 'select',
        min: 1,
        max: maxN,
        options: model.id === QWEN_IMAGE_3
          ? Array.from({ length: maxN }, (_, i) => ({ value: i + 1, label: `${i + 1} 张` }))
          : opts,
        description: `单次并发生成数量（该模型支持 1~${maxN} 张）`,
      }
    }

    // --- Reference asset slots ---
    case 'first_frame':
      return {
        key: 'first_frame',
        label: '首帧图 (First Frame)',
        tier: 'reference',
        control: 'file-image',
        description: '视频开场关键帧图片（支持画布点选/本地拖拽/URL）',
      }
    case 'last_frame':
      return {
        key: 'last_frame',
        label: '尾帧图 (Last Frame)',
        tier: 'reference',
        control: 'file-image',
        description: videoReferenceProfile(model.id)?.allowLastOnly
          ? '可单独指定尾帧，也可与首帧配对。' : '指定尾帧时请同时提供首帧。',
      }
    case 'reference_image':
      return {
        key: 'reference_image',
        label: '主体参考图',
        tier: 'reference',
        control: 'file-image',
        description: '角色一致性或画面风格参考图',
      }
    case 'input_reference':
      return {
        key: 'input_reference',
        label: '参考视频',
        tier: 'reference',
        control: 'file-image',
        description: '参考视频公网 HTTPS URL（视频生视频 / 风格运镜参考）',
      }
    case 'mask':
      return {
        key: 'mask',
        label: '重绘蒙版',
        tier: 'reference',
        control: 'file-image',
        description: '与底图同尺寸的二值 PNG 蒙版',
      }
    case 'reference_audio':
      return {
        key: 'reference_audio',
        label: '参考音频 (Audio)',
        tier: 'reference',
        control: 'file-audio',
        description: '音画驱动或配乐参考音频公网 URL',
      }

    // --- Model-specific personalized controls (Advanced Drawer) ---
    case 'generate_audio':
      return {
        key: 'generate_audio',
        label: '视频声音',
        tier: 'primary',
        control: 'boolean',
        description: '为视频生成同步环境音或配音',
      }
    case 'return_last_frame':
      return {
        key: 'return_last_frame',
        label: '同时返回尾帧图',
        tier: 'advanced',
        control: 'boolean',
        description: '生成完成后附带高清尾帧，便于续拍下一镜',
      }
    case 'seed':
      return {
        key: 'seed',
        label: '随机种子',
        tier: 'advanced',
        control: 'number',
        min: seedance26Profile(model.id) || idLower.includes('wan3.0') || idLower.includes('wan-3') ? -1 : 0,
        max: seedance26Profile(model.id) ? 4294967295 : 2147483647,
        placeholder: '留空随机，填整数可复现',
        description: '固定随机种子以复现画面构图与动态',
      }
    case 'enhance_prompt':
    case 'prompt_extend':
      return {
        key: paramKey,
        label: '提示词智能扩写',
        tier: 'advanced',
        control: 'boolean',
        description: '由上游模型自动丰富画面细节与镜头描述',
      }
    case 'disable_prompt_enhanced':
      return {
        key: 'disable_prompt_enhanced',
        label: '使用原提示词',
        tier: 'advanced',
        control: 'boolean',
        description: '开启后需指定固定比例或像素宽高。',
      }
    case 'negative_prompt':
      return {
        key: 'negative_prompt',
        label: '反向提示词',
        tier: 'advanced',
        control: 'text',
        placeholder: '输入希望画面中避免出现的元素...',
        description: '指定画面中要避免的内容',
      }
    case 'layer_decomposition':
      return {
        key: 'layer_decomposition',
        label: '图层分解输出',
        tier: 'advanced',
        control: 'boolean',
        description: '将一张底图拆分为透明前景图层和背景底图。',
      }
    case 'background':
      return {
        key: 'background',
        label: '背景模式',
        tier: 'advanced',
        control: 'select',
        options: [
          { value: 'auto', label: 'Auto (自动)' },
          { value: 'transparent', label: 'Transparent (透明底 PNG)' },
          { value: 'opaque', label: 'Opaque (不透明)' },
        ],
        description: '支持生成透明背景素材（适合贴图与设计）',
      }
    case 'output_format': {
      let opts: Array<{ value: string; label: string }>
      if (isVideo) {
        opts = [
          { value: 'mp4', label: 'MP4' },
          { value: 'mov', label: 'MOV' },
        ]
      } else if (idLower.includes('seedream') || idLower === 'openai/gpt-image-2') {
        opts = [
          { value: 'png', label: 'PNG' },
          { value: 'jpeg', label: 'JPEG' },
        ]
      } else if (idLower.includes('gemini-nano-banana-3')) {
        opts = [
          { value: 'png', label: 'PNG' },
          { value: 'jpeg', label: 'JPEG' },
          { value: 'webp', label: 'WebP' },
          { value: 'svg', label: 'SVG' },
        ]
      } else {
        opts = [
          { value: 'png', label: 'PNG' },
          { value: 'jpeg', label: 'JPEG' },
          { value: 'webp', label: 'WebP' },
        ]
      }
      return {
        key: 'output_format',
        label: '输出格式',
        tier: 'advanced',
        control: 'select',
        options: opts,
        description: '指定生成文件编码格式',
      }
    }
    case 'output_compression':
      return {
        key: 'output_compression',
        label: '输出压缩率 (%)',
        tier: 'advanced',
        control: 'slider',
        min: 0,
        max: 100,
        step: 1,
        defaultValue: 95,
        description: 'JPEG 或 WebP 的压缩质量为 0～100，默认 95。',
      }
    case 'moderation':
      return {
        key: 'moderation',
        label: '内容审核档位',
        tier: 'advanced',
        control: 'select',
        options: [
          { value: 'auto', label: 'Auto (默认)' },
          { value: 'low', label: 'Low (宽松)' },
        ],
        description: 'GPT-Image 专属内容审核宽松度设置',
      }
    case 'task':
      return {
        key: 'task',
        label: '常规生成',
        tier: 'primary',
        control: 'select',
        options: [
          { value: 'UPSCALE', label: '高清超分' },
          { value: 'SVG_LAYERING', label: '矢量分层 (SVG)' },
        ],
        description: '选择任务模式。高清超分需要参考图，沿用原图比例，无需填写提示词。',
      }
    case 'enable_thinking':
      return { key: paramKey, label: '开启思考', tier: 'advanced', control: 'boolean' }
    case 'prompt_extend_mode':
      return {
        key: paramKey, label: '提示词扩展模式', tier: 'advanced', control: 'select',
        options: [{ value: 'direct', label: '直接扩展' }, { value: 'agent', label: 'Agent（仅文生图）' }],
      }
    case 'omni_reference_task_type':
    case 'reference_task_type':
      return {
        key: paramKey, label: '视频任务', tier: 'advanced', control: 'select',
        options: videoTaskOptions(model.id),
        description: idLower.includes('magi-2') ? 'Magi-2 仅支持自动识别任务。'
          : idLower.includes('happywan') ? '编辑需要参考视频，延长时仅可使用视频。帧图任务请选择自动识别。'
          : '编辑和延长都需要参考视频。首尾帧不能与其他素材混用。',
      }
    case 'watermark':
    case 'aigc_watermark':
      return {
        key: paramKey,
        label: '添加 AI 水印',
        tier: 'advanced',
        control: 'boolean',
        description: '是否在输出媒体中添加 AIGC 水印标识',
      }
    case 'response_format':
      return {
        key: 'response_format',
        label: '响应载荷格式',
        tier: 'advanced',
        control: 'select',
        options: [
          { value: 'url', label: 'URL (链接)' },
          { value: 'b64_json', label: 'Base64 JSON' },
        ],
        description: '网关返回图片数据的传输方式',
      }
    default:
      return {
        key: paramKey,
        label: paramKey,
        tier: 'advanced',
        control: 'text',
        placeholder: `自定义参数 ${paramKey}`,
        description: `模型专属扩展参数 (${paramKey})`,
      }
  }
}

// Dimension keys (size, aspect_ratio, ratio, area) are rendered via the unified visual AspectResolutionPicker.
// Legacy invalid gateway fields (resolution, duration, content) are excluded from UI and stripped at request time.
const SKIP_AUTO_FIELDS = new Set([
  'prompt',
  'model',
  'image',
  'images',
  'stream',
  'content',
  'size',
  'aspect_ratio',
  'ratio',
  'area',
  'resolution',
  'duration',
])

export function resolveModelParamProfile(model: LyRouterModelItem): ModelParamProfile {
  const apis = model.api_types ?? []
  const outputs = model.output_modalities ?? []
  const inputs = model.input_modalities ?? []

  const categories: MediaCategory[] = []
  const hasExplicitApis = apis.length > 0
  const outputsMedia = outputs.includes('image') || outputs.includes('video')
  const isImageGen =
    outputs.includes('image') &&
    (hasExplicitApis ? apis.includes('images_generations') || apis.includes('images') : true)
  const isVideoGen =
    outputs.includes('video') && (hasExplicitApis ? apis.includes('videos') : true)
  const isImageEdit =
    outputs.includes('image') &&
    (apis.includes('images_edits') ||
      (isImageGen && (inputs.includes('image') || (model.supported_params ?? []).includes('image'))))

  if (outputsMedia) {
    if (isImageGen) categories.push('image')
    if (isImageEdit) categories.push('edit')
    if (isVideoGen) categories.push('video')
  }

  const isVideo = categories.includes('video')
  const officialParams = getOfficialGatewayParams(model, isVideo)
  const dimensionConfig = resolveModelDimensionConfig(model.id, isVideo)

  const primaryFields: ParamFieldSpec[] = []
  const referenceFields: ParamFieldSpec[] = []
  const advancedFields: ParamFieldSpec[] = []
  const seen = new Set<string>()

  for (const key of officialParams) {
    if (SKIP_AUTO_FIELDS.has(key) || seen.has(key)) continue
    seen.add(key)

    const spec = buildKnownFieldSpec(key, model, isVideo)
    if (spec.tier === 'primary') primaryFields.push(spec)
    else if (spec.tier === 'reference') referenceFields.push(spec)
    else advancedFields.push(spec)
  }

  const idLower = model.id.toLowerCase()
  const prefersPublicUrl =
    idLower.includes('wan') ||
    idLower.includes('magi') ||
    idLower.includes('minimax-h3') ||
    officialParams.includes('reference_audio')

  return {
    id: model.id,
    displayName: model.id === SEEDANCE_26_FLASH && !/flash/i.test(model.display_name ?? '')
      ? seedance26Models[SEEDANCE_26_FLASH].name : model.display_name || model.id,
    categories,
    apiTypes: apis,
    inputModalities: inputs,
    outputModalities: outputs,
    supportedParams: officialParams,
    dimensionConfig,
    primaryFields,
    referenceFields,
    advancedFields,
    prefersPublicUrl,
  }
}

// Keep the public role fields intact until preflight, even for unsupported
// combinations. Advanced JSON must not overwrite paths restored from a draft.
export function canvasExtraParams(model: string, extra: Record<string, unknown>) {
  if (!videoReferenceProfile(model)) return extra
  if (model !== SEEDANCE_26_FLASH) {
    // Older boards accepted duration as an alias. Expose it to the same
    // picker and conflict checks as seconds before either side merges JSON.
    const { duration, ...fields } = extra
    if (duration != null && !Object.hasOwn(fields, 'seconds')) fields.seconds = duration
    return Object.fromEntries(Object.entries(fields).filter(([key]) => !key.startsWith('_')))
  }
  // Flash uses flat slots. Do not promote legacy aliases such as duration.
  const allowed = new Set([...getOfficialGatewayParams({ id: model }, true), 'resolution', 'aspect_ratio', 'mode'])
  allowed.delete('prompt')
  return Object.fromEntries(Object.entries(extra).filter(([key]) => allowed.has(key)))
}

// Advanced JSON may fill empty slots, but must never replace a chosen task or reorder its inputs.
export function videoOverrideError(model: string, params: Record<string, unknown>, extra?: Record<string, unknown>) {
  if (!extra) return
  const profile = videoReferenceProfile(model)
  if (!profile) return
  if (model === SEEDANCE_26_FLASH) {
    for (const key of ['watermark', 'return_last_frame', 'seed', 'output_format']) {
      if (params[key] != null && Object.hasOwn(extra, key) && params[key] !== extra[key]) {
        return `扩展 JSON 中的 ${key} 与当前选择冲突，请只保留一处设置。`
      }
    }
  }
  const { taskKey } = profile
  if (Object.hasOwn(extra, 'reference_audio') && Array.isArray(params._audioSlots) && params._audioSlots.length) {
    const original = audioSlots(params).map(audioSlotValue)
    const raw = extra.reference_audio
    const supplied = (Array.isArray(raw) ? raw : [raw]).map(v => typeof v === 'string' ? v.trim() : v)
    if (original.some(v => !v) || JSON.stringify(original) !== JSON.stringify(supplied)) {
      return '扩展 JSON 中的 reference_audio 与当前选择冲突，请只保留一处设置。'
    }
  }
  for (const key of [taskKey, 'first_frame', 'last_frame', 'reference_image', 'input_reference', 'reference_audio']) {
    if (!key || params[key] == null || !Object.hasOwn(extra, key)) continue
    const list = (value: unknown) => (Array.isArray(value) ? value : [value]).map(v => typeof v === 'string' ? v.trim() : v)
    const same = key === taskKey ? params[key] === extra[key]
      : JSON.stringify(list(params[key])) === JSON.stringify(list(extra[key]))
    if (!same) {
      return `扩展 JSON 中的 ${key} 与当前选择冲突，请只保留一处设置。`
    }
  }
}

const RESERVED_TOP_LEVEL_KEYS = new Set(['model'])

/**
 * Safely merges model-specific `extraParams` into a request payload while:
 * 1. Never allowing `extraParams` to overwrite `model` or leak internal UI keys (`_*`).
 * 2. Filtering out stale/non-contract keys when `knownSupportedParams` is non-empty.
 */
export function buildMergedPayload(options: {
  basePayload: Record<string, unknown>
  knownSupportedParams?: readonly string[]
  extraParams?: Record<string, unknown>
  /** Explicit keys to strip even if present in extraParams (e.g. legacy `resolution`, `duration`, or mutually exclusive keys). */
  forbiddenKeys?: ReadonlySet<string>
}): Record<string, unknown> {
  const { basePayload, knownSupportedParams, extraParams, forbiddenKeys } = options
  const out: Record<string, unknown> = {}

  const allowSet =
    knownSupportedParams && knownSupportedParams.length > 0
      ? new Set(['model', 'prompt', 'image', 'images', ...knownSupportedParams])
      : undefined

  for (const [k, v] of Object.entries(basePayload)) {
    if (k.startsWith('_')) continue
    if (forbiddenKeys?.has(k)) continue
    if (v === undefined || v === null || v === '') continue
    if (allowSet && !allowSet.has(k)) continue
    out[k] = v
  }

  if (extraParams && typeof extraParams === 'object' && !Array.isArray(extraParams)) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (k.startsWith('_')) continue
      if (RESERVED_TOP_LEVEL_KEYS.has(k)) continue
      if (forbiddenKeys?.has(k)) continue
      if (v === undefined || v === null || v === '') continue
      if (allowSet && !allowSet.has(k)) continue
      out[k] = v
    }
  }

  return out
}
