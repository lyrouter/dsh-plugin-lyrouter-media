import type { LyRouterModelItem } from './client.js'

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

const MAGI2_VIDEO_RATIOS: RatioOptionSpec[] = [
  { value: '16:9', label: '16:9', hint: '横屏', w: 16, h: 9 },
  { value: '9:16', label: '9:16', hint: '竖屏', w: 9, h: 16 },
  { value: '1:1', label: '1:1', hint: '方图', w: 1, h: 1 },
  { value: '4:3', label: '4:3', hint: '经典', w: 4, h: 3 },
  { value: '3:4', label: '3:4', hint: '竖版', w: 3, h: 4 },
  { value: '21:9', label: '21:9', hint: '电影', w: 21, h: 9 },
]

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

const MAGI2_VIDEO_PIXEL_MAP: Record<string, Record<string, string>> = {
  '1080p': {
    '16:9': '1920x1080',
    '9:16': '1080x1920',
    '1:1': '1440x1440',
    '4:3': '1664x1248',
    '3:4': '1248x1664',
    '21:9': '2206x946',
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

export function resolveModelDimensionConfig(modelId: string, isVideo: boolean): ModelDimensionConfig {
  const lower = modelId.toLowerCase()

  if (isVideo) {
    if (lower.includes('minimax-h3-max')) {
      return {
        mode: 'size-tier-only',
        ratios: [],
        tiers: [
          { value: '480P', label: '480P 极速' },
          { value: '768P', label: '768P 高清' },
        ],
        defaultTier: '768P',
        note: 'MiniMax H3 Max 必填离散清晰度档位 size（480P / 768P），不支持 2K 与比例参数',
      }
    }
    if (lower.includes('minimax-h3')) {
      return {
        mode: 'size-tier-only',
        ratios: [],
        tiers: [
          { value: '480P', label: '480P 极速' },
          { value: '768P', label: '768P 高清' },
          { value: '2K', label: '2K 超清' },
        ],
        defaultTier: '768P',
        note: 'MiniMax H3 必填离散清晰度档位 size（480P / 768P / 2K），不可传 1280x720',
      }
    }
    if (lower.includes('magi-2')) {
      return {
        mode: 'size-pixels-only',
        ratios: MAGI2_VIDEO_RATIOS,
        tiers: [{ value: '1080p', label: '1080p 原生' }],
        defaultRatio: '16:9',
        defaultTier: '1080p',
        pixelMap: MAGI2_VIDEO_PIXEL_MAP,
        note: 'Magi-2 原生 1080p 级画质，自动映射官方 6 组精确像素 size',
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
        note: '原生提交 ratio（含 adaptive 自适应）与 size（480P / 720P / 1080P）',
      }
    }
    // Doubao Seedance 2.0 / 2.5 series & generic video models
    return {
      mode: 'size-pixels-or-tier',
      ratios: VIDEO_ADAPTIVE_RATIOS,
      tiers: [
        { value: '480p', label: '480p 极速' },
        { value: '720p', label: '720p 高清' },
        { value: '1080p', label: '1080p 超清' },
      ],
      defaultRatio: 'adaptive',
      defaultTier: '720p',
      pixelMap: SEEDANCE_VIDEO_PIXEL_MAP,
      note: '自适应比例时直接提交清晰度档位 size；指定比例时自动换算对应短边像素尺寸',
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
      note: 'Seedream 官方支持 1K / 1.5K / 2K（无 4K）；指定比例时自动换算 >= 921,600 像素的合法 size',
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
      note: 'Nano Banana 3 原生支持 1K / 2K / 4K / 8K；直接超分 (UPSCALE) 至 8K 要求源图 ≥ 2.1MP（1K 源图请先超分 2K 再连线超分 8K）',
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
      note: 'LYRouter 网关将精确像素 size 自动转换为 Gemini 原生 aspectRatio + imageSize（1K / 2K / 4K）',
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
      note: 'GPT-Image 仅接受宽高均为 16 倍数的精确像素 size（总像素 1MP~8.3MP）',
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
      note: 'MiniMax H3 Image 使用互斥组合 aspect_ratio + area（1K / 2K / 4K），自动省略冲突的 size',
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
      note: 'Qwen Image 2.0 支持 1K / 2K 或像素宽高 size',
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

/**
 * Translates a (ratio, tier) UI selection into the exact official LYRouter API parameter patch.
 */
export function resolveDimensionApiPatch(
  config: ModelDimensionConfig,
  ratio: string | undefined,
  tier: string | undefined,
): { size?: string; aspect_ratio?: string; area?: string; ratio?: string } {
  const effRatio = ratio || config.defaultRatio
  const effTier = tier || config.defaultTier
  const isAutoRatio = !effRatio || effRatio === 'auto' || effRatio === 'adaptive'

  switch (config.mode) {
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
    return {
      key: 'seconds',
      label: '视频时长',
      tier: 'primary',
      control: 'select',
      allowCustom: true,
      min: 4,
      max: 30,
      options: [
        { value: 5, label: '5 秒' },
        { value: 10, label: '10 秒' },
        { value: 15, label: '15 秒' },
        { value: 20, label: '20 秒' },
        { value: 30, label: '30 秒' },
      ],
      description: 'Seedance 2.5 系列支持 4~30 整秒（视频编辑任务自动跟随源视频时长）',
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

/** Official LYRouter gateway contract params per model family (correcting missing/legacy `/v1/models` entries). */
function getOfficialGatewayParams(model: LyRouterModelItem, isVideo: boolean): string[] {
  const lower = model.id.toLowerCase()

  if (isVideo) {
    if (lower.includes('minimax-h3-max')) {
      return [
        'prompt',
        'seconds',
        'size',
        'first_frame',
        'watermark',
      ]
    }
    if (lower.includes('minimax-h3')) {
      return [
        'prompt',
        'seconds',
        'size',
        'first_frame',
        'last_frame',
        'reference_image',
        'input_reference',
        'reference_audio',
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
        'reference_audio',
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
        'reference_audio',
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
        'reference_audio',
        'generate_audio',
        'prompt_extend',
        'seed',
        'watermark',
        'return_last_frame',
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
        options: opts,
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
        description: '视频结尾关键帧图片（官方要求必须同时提供首帧图）',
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
        label: '参考视频 (Input Reference)',
        tier: 'reference',
        control: 'file-image',
        description: '参考视频公网 HTTPS URL（视频生视频 / 风格运镜参考）',
      }
    case 'mask':
      return {
        key: 'mask',
        label: '重绘遮罩 (Mask)',
        tier: 'reference',
        control: 'file-image',
        description: '与底图同尺寸的二值 PNG 遮罩图',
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
        description: '控制生成视频是否带同步环境音/人声配音 (generate_audio)',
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
        label: '随机种子 (Seed)',
        tier: 'advanced',
        control: 'number',
        min: idLower.includes('wan3.0') || idLower.includes('wan-3') ? -1 : 0,
        max: 2147483647,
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
        label: '关闭提示词改写',
        tier: 'advanced',
        control: 'boolean',
        description: '勾选后严格忠实原提示词，不做自动扩写',
      }
    case 'negative_prompt':
      return {
        key: 'negative_prompt',
        label: '反向提示词 (Negative)',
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
        description: 'Seedream 专属：将单张输入图拆解为透明前景图层与背景底图',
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
        description: 'MiniMax H3 Image 专属：JPEG/WebP 压缩质量（0~100，默认 95）',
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
    case 'omni_reference_task_type':
      return {
        key: 'omni_reference_task_type',
        label: '全模态参考任务类型',
        tier: 'advanced',
        control: 'select',
        options: [
          { value: 'subject', label: 'subject (主体保持)' },
          { value: 'edit', label: 'edit (视频编辑，自动省略时长)' },
          { value: 'extend', label: 'extend (视频续写)' },
        ],
        description: 'Seedance 2.5 / Magi-2 专属：edit / extend 必须连入参考素材',
      }
    case 'reference_task_type':
      return {
        key: 'reference_task_type',
        label: '多参考任务类型',
        tier: 'advanced',
        control: 'text',
        placeholder: '如 subject / style / motion',
        description: 'HappyWan 专属多模态参考控制意图',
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
    displayName: model.display_name || model.id,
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
