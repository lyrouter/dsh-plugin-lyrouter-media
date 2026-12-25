import { audioSlots, audioIssue, audioDurationError, safeAudioParams } from './audio-references.js'
import { isVideoReferenceRole } from './canvas-roles.js'
import { canvasOptions, hasImageDimensionContract, videoReferenceError, videoReferenceProfile } from './param-profiles.js'
import { hasVideoDimensionContract, videoTaskType } from './video-dimensions.js'
import { safeDraftParams } from './draft-storage.js'
import { isTemporaryReference, missingReferenceWarning, safeReplayReferences } from './replay-references.js'

type Params = Record<string, unknown>

const values = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter(
  (item): item is string => typeof item === 'string' && Boolean(item.trim()),
)

/** Count the same ordered slots as the request builder, including paths restored from chat. */
function videoSlots(params: Params, roles: string[]) {
  const refs = params._agentUnlinkedVideoRefs
  const slots = (role: string, paths: unknown, ...aliases: string[]) => {
    const matches = role === 'input_reference' ? isVideoReferenceRole : (key: string) => key === role
    const wired = roles.filter(key => matches(key) || aliases.includes(key)).length
    const stored = Array.isArray(refs) ? refs.filter(ref =>
      matches(ref?.role) && typeof ref.path === 'string' && ref.path.trim()).length : 0
    // A raw field may repeat an existing list. The server checks exact equality.
    return Math.max(wired + stored + values(paths).length, values(params[role]).length)
  }
  return {
    first: slots('first_frame', params._firstFramePath),
    last: slots('last_frame', params._lastFramePath),
    images: slots('reference_image', params._referenceImagePaths ?? params._referenceImagePath, 'edit_source', 'edit_extra'),
    videos: slots('input_reference', params._inputReferencePath),
    audios: Math.max(roles.filter(r => r === 'reference_audio').length, audioSlots(params).length),
  }
}

export function videoCanvasWarning(model: string, params: Params, roles: string[]) {
  const missing = missingReferenceWarning(params)
  if (missing) return missing
  if (!videoReferenceProfile(model)) return
  const audio = audioSlots(params)
  const slots = videoSlots(params, roles)
  if (params._needsFirstFrame && !slots.first) return '原首帧未保存，请重新添加首帧'
  if (params._needsLastFrame && !slots.last) return '原尾帧未保存，请重新添加尾帧'
  return audioIssue(audio) ?? videoReferenceError(model, slots, videoTaskType(model, params)) ??
    audioDurationError(model, audio.map(s => s.durationMs))
}

const imageKeys = ['first_frame', 'last_frame', 'reference_image']
const imageRole = (role: string) => role === 'edit_extra' || role === 'edit_source' ? 'reference_image' : role

// A slot without a path is a visible connection. Keep these anchors in their
// existing order, so the prompt's @图N mentions continue to refer to the same images.
export function planReferenceImages(model: string, params: Params, roles: string[], extra: Params = {}) {
  const effective = { ...params, ...extra }
  if (!videoCanvasWarning(model, effective, roles) || effective._needsFirstFrame || effective._needsLastFrame || missingReferenceWarning(effective)) return
  const before = videoSlots(effective, roles)
  if (!before.first && !before.last) return
  const next = { ...params }
  const rest = { ...extra }
  const refs = Array.isArray(params._agentUnlinkedVideoRefs) ? params._agentUnlinkedVideoRefs : []
  const slots: { role: string; path?: string }[] = roles.map(imageRole)
    .filter(role => imageKeys.includes(role)).map(role => ({ role }))
  const wired = slots.length
  const paths = [params._firstFramePath, params._lastFramePath, params._referenceImagePaths ?? params._referenceImagePath]
  for (const [i, key] of imageKeys.entries()) {
    const raw = effective[key]
    const plain = values(raw)
    // Never discard malformed or ambiguous inputs in a convenience operation.
    if (raw != null && raw !== '' && plain.length !== (Array.isArray(raw) ? raw.length : 1)) return
    if (plain.length && (slots.some(s => s.role === key) || refs.some(r => r?.role === key) || values(paths[i]).length)) return
    const stored = values(paths[i])
    const added = stored.length ? stored : plain
    const hidden = refs.filter(r => r?.role === key)
    // Chat stores an index within each role. Rebase it to the single image
    // list before merging roles, otherwise multiple index-zero entries reverse.
    const insert = (path: string, index: number) => {
      const matches = slots.flatMap((s, j) => s.role === key ? [j] : [])
      const later = slots.findIndex(s => imageKeys.indexOf(s.role) > i)
      const end = matches.length ? matches[matches.length - 1] + 1 : later < 0 ? slots.length : later
      slots.splice(matches[index] ?? end, 0, { role: key, path })
    }
    added.forEach(insert)
    for (const ref of hidden) {
      if (!values(ref.path).length) return
      insert(ref.path, ref.index)
    }
    delete next[key]
    delete rest[key]
  }
  delete next._firstFramePath
  delete next._lastFramePath
  delete next._referenceImagePath
  delete next._referenceImagePaths
  const remaining = refs.filter(r => !imageKeys.includes(r?.role))
  if (!wired) {
    const target = imageKeys.some(key => Object.hasOwn(extra, key)) ? rest : next
    target.reference_image = slots.map(s => s.path)
  } else {
    slots.forEach(({ path }, index) => {
      if (path) remaining.push({ role: 'reference_image', path, index })
    })
  }
  if (remaining.length) next._agentUnlinkedVideoRefs = remaining
  else delete next._agentUnlinkedVideoRefs
  const updatedRoles = roles.map(r => r === 'first_frame' || r === 'last_frame' ? 'reference_image' : r)
  if (slots.length !== before.first + before.last + before.images ||
      videoCanvasWarning(model, { ...next, ...rest }, updatedRoles)) return
  return { params: next, extra: rest }
}

// Paths belong to the original inputs, not the transport payload. In particular,
// never persist data URIs or the temporary URLs created during an upload.
const videoPaths = [
  '_firstFramePath', '_lastFramePath', '_inputReferencePath', '_referenceImagePath',
  '_referenceImagePaths', 'first_frame', 'last_frame', 'input_reference', 'reference_image',
]
const isPath = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '' && !isTemporaryReference(v)
export type CanvasSourcePaths = { firstFrame?: string; lastFrame?: string; mask?: string; sourceImage?: string }

export function canvasReferences(kind: 'image' | 'video', params: Params, used?: CanvasSourcePaths): Params {
  params = safeReplayReferences(params)
  const result: Params = {}
  if (Array.isArray(params._missingReferences)) result._missingReferences = params._missingReferences
  for (const key of kind === 'image' ? ['_imagePath'] : videoPaths) {
    const value = params[key]
    if (isPath(value) || (Array.isArray(value) && value.length && value.every(isPath))) result[key] = value
  }
  const key = kind === 'image' ? '_agentUnlinkedImageRefs' : '_agentUnlinkedVideoRefs'
  const refs = params[key]
  if (Array.isArray(refs)) {
    const valid = refs.filter(ref => isPath(ref?.path) && typeof ref.role === 'string')
      .map(({ path, role, index }) => ({ path, role, index: Number.isInteger(index) ? index : 0 }))
    if (valid.length) result[key] = valid
  }
  // A submitted canvas task knows which inputs actually won over raw JSON.
  // For chat and drafts, inspect only supported original paths and role slots.
  const rolePath = (role: string) => Array.isArray(refs)
    ? refs.find(ref => ref?.role === role && typeof ref.path === 'string' && ref.path.trim())?.path : undefined
  const missing = (key: string, path: unknown) => isTemporaryReference(path) || (!used && params[key] === true && !isPath(path))
  if (kind === 'video') {
    const audio = safeAudioParams(params)
    if (Array.isArray(audio._audioSlots)) result._audioSlots = audio._audioSlots
    else if (audio.reference_audio != null) result.reference_audio = audio.reference_audio
    const tail = Array.isArray(params.last_frame) ? params.last_frame[0] : params.last_frame
    const tailPath = rolePath('last_frame') || (typeof params._lastFramePath === 'string' && params._lastFramePath.trim()) || tail
    if (missing('_needsLastFrame', used ? used.lastFrame : tailPath)) {
      result._needsLastFrame = true
      delete result.last_frame
    }
    const frame = Array.isArray(params.first_frame) ? params.first_frame[0] : params.first_frame
    const path = rolePath('first_frame') || (typeof params._firstFramePath === 'string' && params._firstFramePath.trim()) || frame
    if (missing('_needsFirstFrame', used ? used.firstFrame : path)) {
      result._needsFirstFrame = true
      delete result.first_frame
    }
  } else {
    if (missing('_needsMask', used ? used.mask : rolePath('mask'))) result._needsMask = true
    if (missing('_needsSourceImage', used ? used.sourceImage : rolePath('edit_source') ?? params._imagePath)) {
      result._needsSourceImage = true
      delete result._imagePath
    }
  }
  return result
}

// Drafts still need their selection and legacy aliases. Use this only for the
// disk copy so invalid inputs reach validation instead of silently disappearing.
export function draftOptions(model: string, params: Params): Params {
  if (!hasImageDimensionContract(model) && !hasVideoDimensionContract(model)) return safeDraftParams(params)
  const result = { ...canvasOptions(params), ...canvasReferences(hasVideoDimensionContract(model) ? 'video' : 'image', params) }
  if (params._uiModelDefault === true) result._uiModelDefault = true
  for (const key of ['resolution', 'duration', 'mode', '_uiRatio', '_uiTier']) {
    const value = params[key]
    if (isPath(value) || typeof value === 'number') result[key] = value
  }
  return result
}
