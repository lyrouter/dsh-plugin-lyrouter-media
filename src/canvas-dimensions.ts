import {
  savedPixelPreset, hasImageDimensionContract, imageDimensionMode, normalizeLegacyGemini21x9Size, normalizePixels,
  resolveCanvasImageRatio, resolveDimensionApiPatch, resolveModelDimensionConfig, videoOverrideError, type ModelDimensionConfig,
} from './param-profiles.js'
import { hasVideoDimensionContract, videoSourceMode } from './video-dimensions.js'
import type { CanvasEdgeRole, CanvasNodeKind } from './canvas-store.js'
import { audioSlots, audioUrlIdentity } from './audio-references.js'

type Params = Record<string, unknown>
export type DimensionSource = NonNullable<ReturnType<typeof imageDimensionMode> | ReturnType<typeof videoSourceMode>>
export const SOURCE_LABELS: Record<DimensionSource, string> = {
  mask: '沿用底图尺寸', upscale: '按原图比例', layers: '图层拆分',
  frame: '跟随首帧', last: '跟随尾帧', edit: '跟随源视频', extend: '跟随源视频',
}

// The request builder always treats an incoming video as an input clip.
// An old missing or incorrect edge role must never turn it into a still frame.
export function canvasInputRole(kind: CanvasNodeKind, source: CanvasNodeKind | undefined, role?: CanvasEdgeRole): CanvasEdgeRole {
  if (source === 'audio') return 'reference_audio'
  if (kind === 'video' && source === 'video') return role === 'input_reference' ? role : 'video_reference'
  return role ?? (kind === 'video' ? 'first_frame' : 'edit_source')
}

export function dimensionSource(model: string, kind: CanvasNodeKind, params: Params, roles: (string | undefined)[] = []) {
  if (kind === 'audio') return
  const unlinked = params._agentUnlinkedImageRefs
  const has = (role: string) => roles.includes(role) ||
    (Array.isArray(unlinked) && unlinked.some(ref => ref?.role === role))
  if (kind === 'image') return imageDimensionMode(model, params, has('mask') || params._needsMask === true)
  return videoSourceMode(model, {
    ...params,
    ...((roles.includes('first_frame') || params._needsFirstFrame === true) && { first_frame: true }),
    ...((roles.includes('last_frame') || params._needsLastFrame === true) && { last_frame: true }),
  })
}

interface Selection {
  ratio?: string
  tier?: string
  customSize?: string
  unsupportedTier?: string
  automatic?: boolean
  omitted?: boolean
}

const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''
export const DIMENSION_KEYS = ['size', 'area', 'aspect_ratio', 'ratio', 'resolution']
export const BILLING_KEYS = ['seconds', 'generate_audio', 'n']

/** Check chargeable options before merging either canvas or Agent parameters. */
export function billingOverrideError(model: string, params: Params, extra: Params = {}) {
  for (const key of BILLING_KEYS) {
    if (!Object.hasOwn(extra, key)) continue
    // Editing a video always inherits the duration of the original clip.
    if (key === 'seconds' && videoSourceMode(model, { ...params, ...extra }) === 'edit') continue
    const selected = key === 'seconds' ? params.seconds ?? params.duration : params[key]
    if (selected != null && selected !== extra[key]) {
      const label = key === 'seconds' ? '视频时长' : key === 'n' ? '生成张数' : '声音设置'
      return `扩展 JSON 中的 ${key} 与当前${label}冲突，请只保留一处设置。`
    }
    if (extra[key] == null) continue
    if (key === 'generate_audio' && typeof extra[key] !== 'boolean') return '扩展 JSON 中的 generate_audio 请填写 true 或 false。'
    if (key !== 'generate_audio' && typeof extra[key] !== 'number') return `扩展 JSON 中的 ${key} 请填写数字。`
  }
}

export function canvasOverrideError(model: string, params: Params, extra: Params) {
  return billingOverrideError(model, params, extra) ??
    videoOverrideError(model, params, extra) ?? dimensionOverrideError(model, params, extra)
}

// The server has already merged these fields into the accepted node. Reapplying
// the original JSON after normalization would turn e.g. "hd" into a competing
// override of the saved pixel size. Leave unsubmitted draft text untouched.
export function remainingExtraJson(extra?: Params, video = false): string {
  if (!extra) return ''
  // The accepted card already contains the original media with bound paths.
  // A stale relative JSON copy could override it in another workspace.
  const media = ['first_frame', 'last_frame', 'reference_image', 'input_reference', 'reference_audio']
  const entries = Object.entries(extra).filter(([key]) =>
    !DIMENSION_KEYS.includes(key) && !BILLING_KEYS.includes(key) && !(video && media.includes(key)))
  return entries.length ? JSON.stringify(Object.fromEntries(entries), null, 2) : ''
}

export function runningRequestKey(
  config: ModelDimensionConfig | undefined, params: Params, roles: string[], audioSource?: (edgeId: string) => string | undefined,
) {
  let options = params
  if (config) {
    const source = dimensionSource(config.modelId, config.isVideo ? 'video' : 'image', params, roles)
    options = resolveDockDimensions(config, params, source)
  }
  if ('_audioSlots' in options || 'reference_audio' in options) {
    const slots = audioSlots(options)
    options = { ...options }
    delete options._audioSlots
    delete options.reference_audio
    // Local UI identity and duration metadata are not generation inputs.
    if (slots.length) options.reference_audio = slots.map(slot => {
      if (slot.kind === 'wired') return audioSource?.(slot.edgeId) ?? slot.edgeId
      if (slot.kind === 'local') return slot.sha256 ?? slot.path
      if (slot.kind === 'url') return audioUrlIdentity(slot.url)
      return null
    })
  }
  // The transport adds disabled watermarks by default. Returning to a model
  // clears those controls, which must not unlock a duplicate submission.
  const entries = Object.entries(options)
    .filter(([k, v]) => v !== undefined && !(v === false && (k === 'watermark' || k === 'aigc_watermark')))
    .sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify(Object.fromEntries(entries))
}

export function dimensionOverrideError(model: string, params: Params, extra: Params) {
  if (!hasImageDimensionContract(model) && !hasVideoDimensionContract(model)) return
  const normalize = (v: unknown) => normalizePixels(text(v)) ?? text(v).toLowerCase()
  for (const key of DIMENSION_KEYS) {
    if (params[key] == null || !Object.hasOwn(extra, key)) continue
    if (normalize(params[key]) !== normalize(extra[key])) {
      return `扩展 JSON 中的 ${key} 与当前选择冲突，请只保留一处设置。`
    }
  }
}

// Historical inputs describe both controls and wire values. A concrete size
// wins over stale controls, including when the size isn't a named preset.
export function inferSelectedFromParams(config: ModelDimensionConfig, params: Params): Selection {
  const { modelId, isVideo, mode, ratios, tiers } = config
  const raw = text(params.size) || text(params.resolution)
  const area = mode === 'aspect-ratio-and-area' && text(params.area)
  const pixels = normalizePixels(raw)
  const tierValue = (s: string) => tiers.find(t => t.value.toLowerCase() === s.toLowerCase())?.value
  if (pixels && !area && (config.pixelMap || !isVideo)) {
    const size = normalizeLegacyGemini21x9Size(modelId, pixels, params) ?? pixels
    const preset = savedPixelPreset(config, size)
    if (!preset) return isVideo && hasVideoDimensionContract(modelId)
      ? { unsupportedTier: size, ratio: config.defaultRatio } : { customSize: size }
    if (!isVideo || tierValue(preset.tier)) return preset
    return { ratio: preset.ratio, unsupportedTier: preset.tier }
  }

  let tier = tierValue(area || raw)
  const explicit = text(isVideo ? params.ratio : params.aspect_ratio) || text(isVideo ? params.aspect_ratio : params.ratio)
  // A tier on its own means automatic framing. _uiRatio is only a fallback for
  // older drafts without a wire selection.
  const hint = explicit || (!tier && !raw ? text(params._uiRatio) : '')
  let ratio = ratios.find(r => r.value === hint)?.value
  if (mode === 'aspect-ratio-and-area' && /^\d+:\d+$/.test(hint)) ratio = hint
  if (isVideo && hasVideoDimensionContract(modelId)) {
    const requested = raw || text(params._uiTier)
    if (/minimax-h3/i.test(modelId) && /^(720|1080)p$/i.test(requested)) tier = '768P'
    if (requested && !tier && !tierValue(requested)) {
      return { ratio: ratio ?? config.defaultRatio, unsupportedTier: requested }
    }
  }
  if (!isVideo && params._uiModelDefault && !raw && !area && !hint && !params._uiTier) {
    return { ratio: 'auto', omitted: true }
  }
  if (!raw && !area) tier ??= tierValue(text(params._uiTier))
  // Nano Banana 3 accepts a native aspect_ratio without any size. Selecting
  // a tier later is an explicit change, so don't insert one on replay.
  if (mode === 'aspect-ratio-and-size' && !raw && !tier && ratio && explicit) {
    return { ratio, omitted: true }
  }
  if (!isVideo && mode === 'size-pixels-only' && (raw.toLowerCase() === 'auto' || hint === 'auto' && !raw)) {
    return { ratio: 'auto', automatic: true }
  }
  if (mode === 'optional-pixels') {
    if (tier && (!ratio || ratio === 'auto')) ratio = '1:1'
    if (!tier && ratio && ratio !== 'auto') tier = '1K'
  }
  return { ratio: ratio ?? config.defaultRatio, tier: tier ?? config.defaultTier }
}

export function dockSelection(config: ModelDimensionConfig, params: Params, source?: DimensionSource): Selection {
  const selection = inferSelectedFromParams(config, params)
  if (!source) return selection
  if (source === 'mask') return {}
  const size = text(params.size) || text(params.resolution)
  const noTier = !size && !params._uiTier
  if (source === 'layers' && (noTier || size.toLowerCase() === 'auto')) return { tier: 'auto' }
  if (source === 'upscale' && noTier) return { tier: '4K' }
  return { tier: selection.tier ?? config.defaultTier, unsupportedTier: selection.unsupportedTier }
}

export function dockDimensionPatch(config: ModelDimensionConfig, selection: Selection, source?: DimensionSource) {
  const { tier, ratio, customSize, automatic } = selection
  if (source === 'mask') return {}
  if (source) {
    return { size: tier, ...(source !== 'frame' && config.modelId.toLowerCase().includes('happywan') && { ratio: 'adaptive' }) }
  }
  if (customSize) return { size: customSize }
  if (selection.omitted) return ratio && ratio !== 'auto' ? { aspect_ratio: ratio } : {}
  if (automatic) return { size: 'auto' }
  return resolveDimensionApiPatch(config, ratio, tier)
}

export function resolveDockDimensions(
  config: ModelDimensionConfig, params: Params,
  source = dimensionSource(config.modelId, config.isVideo ? 'video' : 'image', params),
  extra?: Params,
): Params {
  const selection = dockSelection(config, params, source)
  if (selection.unsupportedTier) throw new Error('原清晰度档位不可用，请重新选择。')
  const { size, aspect_ratio, area, ratio, resolution, _uiRatio, _uiTier, _uiModelDefault, ...rest } = params
  if (source === 'edit') {
    delete rest.seconds
    delete rest.duration
  }
  // Let the request resolver interpret explicit JSON. Don't manufacture
  // a default square or an area next to a dimension supplied by the user.
  if (extra && DIMENSION_KEYS.some(key => extra[key] != null) &&
      ![size, area, aspect_ratio, ratio, resolution, _uiRatio, _uiTier].some(Boolean)) return rest
  return { ...rest, ...dockDimensionPatch(config, selection, source) }
}

// A completed image with no size used the model's automatic setting. A new
// draft with no selection still starts at the model's usual picker defaults.
export function restoreDockParams(node: { kind: string; status: string; params: Params }) {
  const p = node.params ?? {}
  if (node.kind === 'image' && ['completed', 'running', 'pending'].includes(node.status) &&
      !p.size && !p.area && !p.resolution && !p.aspect_ratio && !p.ratio && !p._uiRatio && !p._uiTier) {
    return { ...p, _uiModelDefault: true }
  }
  return p
}

export function describeDimensions(node: {
  model: string; kind: CanvasNodeKind; params: Params; aspectRatio?: string; dimensionSource?: DimensionSource
}): string {
  const { model, kind, params } = node
  if (kind === 'audio') return ''
  const source = node.dimensionSource || dimensionSource(model, kind, params)
  const aspectRatio = node.aspectRatio || text(params.ratio) || text(params.aspect_ratio)
  const label = source ? SOURCE_LABELS[source] : aspectRatio === 'adaptive' ? '自适应'
    : aspectRatio === 'auto' ? '自动' : aspectRatio
  const config = resolveModelDimensionConfig(model, kind === 'video')
  const raw = (config.mode === 'aspect-ratio-and-area' && text(params.area)) || text(params.size) || text(params.resolution)
  const preset = savedPixelPreset(config, raw)
  const size = source === 'mask' || raw === 'auto' ? '' : source && preset ? preset.tier : raw
  return [label, size].filter(Boolean).join(' · ')
}

export function imageSpecSummary(model: string, params: Params, mask = false) {
  return describeDimensions({
    model, kind: 'image', params,
    aspectRatio: resolveCanvasImageRatio(model, params),
    dimensionSource: imageDimensionMode(model, params, mask),
  }) || '模型默认'
}
