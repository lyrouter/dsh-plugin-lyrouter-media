import {
  QWEN_IMAGE_3, findPixelPreset, hasImageDimensionContract, imageDimensionMode, normalizeLegacyGemini21x9Size,
  normalizePixels, ratioFromPixels, resolveDimensionApiPatch, resolveModelDimensionConfig,
  type ModelDimensionConfig,
} from './param-profiles.js'
import { ReferenceContractError, resolveQwen3Size } from './reference-contract.js'

interface ImageDimensions {
  size?: string
  aspect_ratio?: string
  area?: string
}

function dimensionText(value: unknown, key: string) {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new ReferenceContractError(`${key} 必须是字符串。`)
  return value.trim() || undefined
}

// The picker also understands the video spellings on older drafts and in
// custom JSON. Consume them here before the gateway allowlist drops them.
function imageField(params: Record<string, unknown>, key: string, alias: string) {
  const value = dimensionText(params[key], key)
  const other = dimensionText(params[alias], alias)
  const normalized = (s: string) => normalizePixels(s) ?? s.toLowerCase()
  if (value && other && normalized(value) !== normalized(other)) {
    throw new ReferenceContractError(`图片 ${key} 与 ${alias} 冲突，请只保留一处设置。`)
  }
  return value ?? other
}

function requireTier(config: ModelDimensionConfig, value: string) {
  const tier = config.tiers.find(t => t.value.toUpperCase() === value.toUpperCase())
  if (!tier) {
    throw new ReferenceContractError(`当前模型不支持所选分辨率档位，请选择 ${config.tiers.map(t => t.value).join(' / ')}。`)
  }
  return tier.value
}

function miniMaxDimensions(
  config: ModelDimensionConfig, params: Record<string, unknown>, size?: string, ratio?: string,
): ImageDimensions {
  const area = dimensionText(params.area, 'area')
  if (params.disable_prompt_enhanced != null && typeof params.disable_prompt_enhanced !== 'boolean') {
    throw new ReferenceContractError('关闭提示词增强的参数 disable_prompt_enhanced 必须是布尔值。')
  }
  const pixels = size && normalizePixels(size)
  if (pixels) {
    if (area || ratio) throw new ReferenceContractError('MiniMax H3 Image 的像素 size 与 area、aspect_ratio 互斥，请只设置宽高。')
    const [w, h] = pixels.split('x').map(Number)
    if (w * h < 655360 || w * h > 20000000 || Math.max(w, h) > 3 * Math.min(w, h)) {
      throw new ReferenceContractError('MiniMax H3 Image 总像素需为 655360 至 20000000，长边最多为短边的 3 倍。')
    }
    return { size: pixels }
  }

  // Named size is the chat spelling of area. Both paths send the same pair.
  const tier = size && size.toLowerCase() !== 'auto' ? requireTier(config, size) : undefined
  if (tier && area && tier !== requireTier(config, area)) {
    throw new ReferenceContractError('MiniMax H3 Image 的 size 和 area 档位冲突，请只指定一个档位。')
  }
  if (ratio && ratio !== 'auto') {
    const m = /^(\d{1,3}):(\d{1,3})$/.exec(ratio)
    const w = Number(m?.[1]), h = Number(m?.[2])
    if (!m || !w || !h || Math.max(w, h) > 300 || Math.max(w, h) > 3 * Math.min(w, h)) {
      throw new ReferenceContractError('MiniMax H3 Image 比例应为 1:3 至 3:1 的正整数比，两项均不能超过 300。')
    }
  } else if (params.disable_prompt_enhanced) {
    throw new ReferenceContractError('MiniMax H3 Image 关闭提示词增强时不能使用自动比例，请指定固定比例或像素宽高。')
  }
  return { area: tier ?? (area ? requireTier(config, area) : config.defaultTier), aspect_ratio: ratio ?? 'auto' }
}

/** Resolve explicit request fields once. UI hints are only meaningful for the tagged legacy Gemini presets. */
export function resolveImageDimensions(
  model: string, params: Record<string, unknown>, editing: boolean, hasMask = false,
): ImageDimensions {
  const config = resolveModelDimensionConfig(model, false)
  if (!hasImageDimensionContract(model)) {
    // Retain the original shorthand and pass-through for Qwen 2 and future models.
    const size = normalizeLegacyGemini21x9Size(model, typeof params.size === 'string' ? params.size : undefined, params)
    const ratio = typeof params.aspect_ratio === 'string' ? params.aspect_ratio : undefined
    if (config.mode !== 'size-pixels-or-tier' && config.mode !== 'size-pixels-only') {
      return { size, aspect_ratio: ratio }
    }
    if (ratio && !(size && /^\d+x\d+$/i.test(size))) return resolveDimensionApiPatch(config, ratio, size)
    return { size }
  }
  const mode = imageDimensionMode(model, params, hasMask)
  if (mode === 'mask') return {}

  const raw = imageField(params, 'size', 'resolution')
  const size = normalizeLegacyGemini21x9Size(model, raw && (normalizePixels(raw) ?? raw), params)
  const autoSize = size?.toLowerCase() === 'auto'
  if (mode === 'layers') {
    if (!editing) throw new ReferenceContractError('Seedream 图层拆分需要一张底图。')
    if (!size || autoSize) return { size: 'auto' }
    // Old normal edits can carry a preset pixel size. Keep its tier without imposing a crop.
    return { size: findPixelPreset(config, size)?.tier ?? requireTier(config, size) }
  }
  if (mode === 'upscale') {
    if (!editing) throw new ReferenceContractError('Nano Banana 3 的「高清超分」需要一张参考图。要直接用文字生成 8K 图片，请切回「常规生成」。')
    return { size: size ? requireTier(config, size) : '4K' }
  }

  const ratio = imageField(params, 'aspect_ratio', 'ratio')?.toLowerCase()
  if (config.mode === 'aspect-ratio-and-area') return miniMaxDimensions(config, params, size, ratio)

  const pixels = size && normalizePixels(size)
  if (model === QWEN_IMAGE_3) {
    const resolved = resolveQwen3Size({ ...params, size, aspect_ratio: ratio }, editing)
    if (!pixels) return { size: resolved }
  }

  if (pixels) {
    const nominal = ratioFromPixels(pixels, config.pixelMap)
    if (ratio && ratio !== 'auto' && ratio !== nominal) {
      throw new ReferenceContractError(`像素尺寸 ${pixels} 对应 ${nominal}，与指定的比例冲突。请只传宽高，或使用一致的比例。`)
    }
    return { size: pixels }
  }

  const fixed = ratio && ratio !== 'auto' ? ratio : undefined
  if (fixed && !config.ratios.some(r => r.value === fixed)) {
    throw new ReferenceContractError('当前模型不支持所选比例，请选择其他预设或指定像素宽高。')
  }
  const tier = size && !autoSize ? requireTier(config, size) : undefined
  if (config.mode === 'aspect-ratio-and-size') {
    return { size: tier ?? (autoSize ? config.defaultTier : undefined), aspect_ratio: fixed }
  }
  if (!size && !ratio) return {}
  if (config.mode === 'size-pixels-only' && !fixed && !tier) return { size: 'auto' }
  return resolveDimensionApiPatch(config, fixed, tier)
}
