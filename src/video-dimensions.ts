import {
  SEEDANCE_26_FLASH,
  isSeedanceVideoModel,
  findPixelPreset,
  savedPixelPreset,
  isWanVideo,
  resolveDimensionApiPatch,
  resolveModelDimensionConfig,
  videoReferenceProfile,
} from './param-profiles.js'

type Params = Record<string, unknown>

function isMiniMax(model: string) {
  return /^(?:minimax\/)?minimax-h3(?:-max)?$/i.test(model)
}

export function hasVideoDimensionContract(model: string) {
  return !!videoReferenceProfile(model)
}

export function videoTaskType(model: string, params?: Params) {
  const key = videoReferenceProfile(model)?.taskKey
  return key ? params?.[key] : undefined
}

function hasFrame(params: Params, role: 'first_frame' | 'last_frame'): boolean {
  const nonempty = (v: unknown) => typeof v === 'string' && v.trim().length > 0
  const frame = params[role]
  const refs = params._agentUnlinkedVideoRefs
  // The canvas uses true when a connected edge provides the frame.
  return frame === true || nonempty(frame) || (Array.isArray(frame) && frame.some(nonempty)) ||
    nonempty(params[role === 'first_frame' ? '_firstFramePath' : '_lastFramePath']) ||
    (Array.isArray(refs) && refs.some(ref => ref?.role === role && (ref.path === undefined || nonempty(ref.path))))
}

export function hasFirstFrame(params: Params) {
  return hasFrame(params, 'first_frame')
}

export function hasLastFrame(params: Params) {
  return hasFrame(params, 'last_frame')
}

/** A reference image is not a first frame. Neither is an ordinary reference video an edit. */
export function videoSourceMode(model: string, params: Params): 'frame' | 'last' | 'edit' | 'extend' | undefined {
  const seedance = isSeedanceVideoModel(model)
  // Only 2.5/2.6 and HappyWan expose explicit edit/extend tasks in the profile.
  if ((seedance && !model.includes('2.0')) || (isWanVideo(model) && model.toLowerCase().includes('happywan'))) {
    const task = videoTaskType(model, params)
    if (task === 'edit' || task === 'extend') return task
  }
  if ((seedance || isMiniMax(model)) && hasFirstFrame(params)) return 'frame'
  if (isMiniMax(model) && videoReferenceProfile(model)?.allowLastOnly && hasLastFrame(params)) return 'last'
}

/** Read submitted specs and older cards without asserting dimensions of the output file. */
export function resolveCanvasVideoRatio(model: string, params: Params): string {
  if (videoSourceMode(model, params)) return 'adaptive'
  const config = resolveModelDimensionConfig(model, true)
  const size = params.size ?? params.resolution
  const preset = typeof size === 'string' && savedPixelPreset(config, size)
  if (preset) return preset.ratio
  const requested = params.ratio ?? params.aspect_ratio ?? (size ? undefined : params._uiRatio)
  const ratio = typeof requested === 'string' ? requested.trim() : undefined
  return config.ratios.find(r => r.value === ratio)?.value ?? 'adaptive'
}

function readSpec(value: unknown, key: string) {
  if (value == null) return
  if (typeof value !== 'string') throw new Error('视频 ' + key + ' 必须是字符串。')
  return value.trim() || undefined
}

/** Validate requests separately from the tolerant lookup used for saved cards. */
export function resolveVideoDimensions(model: string, params: Params): { size?: string; ratio?: string } {
  const config = resolveModelDimensionConfig(model, true)
  const primary = readSpec(params.size, 'size')
  const resolution = readSpec(params.resolution, 'resolution')
  const rawSize = primary ?? resolution
  const explicitRatio = readSpec(params.ratio, 'ratio')
  if (!hasVideoDimensionContract(model)) {
    // Keep the existing passthrough for HappyHorse, Wan previews and future models.
    const size = rawSize && /happyhorse|wan3\.0|wan-3|happywan/i.test(model) && /^(\d+p|2k)$/i.test(rawSize)
      ? rawSize.toUpperCase() : rawSize
    if (explicitRatio && (config.mode === 'size-pixels-or-tier' || config.mode === 'size-pixels-only')) {
      return size && /^\d+x\d+$/i.test(size) ? { size } : resolveDimensionApiPatch(config, explicitRatio, size)
    }
    return { size, ratio: explicitRatio }
  }

  // Legacy H3 clients used a generic HD tier. H3 and H3 Max both call it 768P.
  const normalizeTier = (size: string) => isMiniMax(model) && /^(720|1080)p$/i.test(size) ? '768P' : size
  const size = rawSize && normalizeTier(rawSize)
  const source = videoSourceMode(model, params)
  const preset = size ? (source ? savedPixelPreset : findPixelPreset)(config, size) : undefined
  const requestedTier = preset?.tier ?? size ?? config.defaultTier
  const tier = config.tiers.find(t => t.value.toLowerCase() === requestedTier?.toLowerCase())?.value
  if (!tier) {
    const choices = config.tiers.map(t => t.value).join('、')
    throw new Error('当前模型不支持所选分辨率或像素尺寸，请选择 ' + choices + '。')
  }
  if (primary && resolution && normalizeTier(resolution).toLowerCase() !== tier.toLowerCase()) {
    throw new Error('视频 size 与 resolution 档位冲突，请只指定尺寸或选择匹配的档位。')
  }
  // Flash used to store a fixed canvas even for first frames. Its ratio and any
  // obsolete picker aliases no longer apply once a source controls framing.
  if (source && model === SEEDANCE_26_FLASH) return { size: tier }
  const alias = readSpec(params.aspect_ratio, 'aspect_ratio')
  if (explicitRatio && alias && explicitRatio !== alias) {
    throw new Error('视频 ratio 与 aspect_ratio 冲突，请只保留一处设置。')
  }
  const rawRatio = explicitRatio ?? alias
  const ratio = rawRatio ?? preset?.ratio ?? config.defaultRatio
  if (!(source && ratio === 'adaptive') && !config.ratios.some(r => r.value === ratio)) {
    throw new Error('当前模型不支持所选视频比例，请重新选择画幅。')
  }
  if (preset && ratio !== preset.ratio && !(source && ratio === 'adaptive')) {
    throw new Error('视频像素尺寸与比例冲突，请只指定尺寸或选择匹配的比例。')
  }
  if (source) {
    return model.toLowerCase().includes('happywan') ? { size: tier, ratio: 'adaptive' } : { size: tier }
  }
  return resolveDimensionApiPatch(config, ratio, tier)
}
