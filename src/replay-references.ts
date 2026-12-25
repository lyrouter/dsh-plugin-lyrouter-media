import { isVideoReferenceRole } from './canvas-roles.js'
import { isReplayableReferenceUrl } from './audio-references.js'

type Params = Record<string, unknown>
type ReplayRole = 'edit_extra' | 'reference_image' | 'input_reference'

/** Same indexes as the existing unlinked references: the image list includes
 * the base at index 0, while video input lists have one index per role. */
export interface MissingReference { role: ReplayRole; index: number }

const imageRefs = '_agentUnlinkedImageRefs'
const videoRefs = '_agentUnlinkedVideoRefs'
const groups = {
  reference_image: ['_referenceImagePaths', '_referenceImagePath', 'reference_image'],
  input_reference: ['_inputReferencePath', 'input_reference'],
}
// Bind only visual inputs. Audio slots also need the server's content check.
// Missing local files of unknown origin must keep their original indexes.
export function mapVideoPaths(params: Params, bind: (path: string) => string | undefined): Params {
  const result = { ...params }
  const replace = (value: unknown) => typeof value === 'string' ? bind(value) : value
  const frames = {
    first_frame: '_needsFirstFrame', _firstFramePath: '_needsFirstFrame',
    last_frame: '_needsLastFrame', _lastFramePath: '_needsLastFrame',
  } as Record<string, string>
  for (const key of [...Object.keys(frames), ...Object.values(groups).flat()]) {
    const raw = params[key]
    if (raw == null) continue
    const paths = (Array.isArray(raw) ? raw : [raw]).map(replace)
    if (frames[key] && paths.includes(undefined)) {
      delete result[key]
      result[frames[key]] = true
    } else {
      // A null inside the list represents a gap, unlike an absent field.
      result[key] = paths.includes(undefined) ? paths.map(path => path ?? null)
        : Array.isArray(raw) ? paths : paths[0]
    }
  }
  const refs = params[videoRefs]
  if (Array.isArray(refs)) {
    result[videoRefs] = refs.flatMap(ref => {
      if (typeof ref?.path !== 'string') return [ref]
      const path = bind(ref.path)
      if (path === undefined && (ref.role === 'first_frame' || ref.role === 'last_frame')) {
        result[frames[ref.role]] = true
        return []
      }
      return [{ ...ref, path: path ?? null }]
    })
  }
  return result
}

const replayRole = (role: unknown): ReplayRole | undefined =>
  isVideoReferenceRole(role) ? 'input_reference' :
    role === 'edit_extra' || role === 'reference_image' ? role : undefined
const list = (value: unknown) => Array.isArray(value) ? value : []
const matches = (a: MissingReference, b: MissingReference) => a.role === b.role && a.index === b.index

export function isTemporaryReference(value: unknown): boolean {
  return typeof value === 'string' && (/^\s*data:/i.test(value) ||
    (/^\s*https?:/i.test(value) && !isReplayableReferenceUrl(value)))
}

export function missingReferences(params: Params): MissingReference[] {
  const slots: MissingReference[] = []
  for (const item of list(params._missingReferences)) {
    const role = replayRole(item?.role)
    if (!role || !Number.isSafeInteger(item.index) || item.index < 0) continue
    const slot = { role, index: item.index }
    if (!slots.some(s => matches(s, slot))) slots.push(slot)
  }
  return slots
}

export function missingReferenceWarning(params: Params): string | undefined {
  const slot = missingReferences(params)[0]
  if (!slot) return
  const label = slot.role === 'input_reference' ? (slot.index + 1) + ' 段参考视频'
    : slot.role === 'edit_extra' ? Math.max(1, slot.index) + ' 张附图' : (slot.index + 1) + ' 张参考图'
  return '第 ' + label + '未保存，请补回或移除'
}

// Fold a group containing temporary paths into the same indexed records used
// by chat. Never compact an array before recording the original slot numbers.
// This operates only on a persistence copy, never on a live first submission.
export function safeReplayReferences(params: Params): Params {
  const next = { ...params }
  const missing = missingReferences(params)
  for (const [role, keys] of Object.entries(groups)) {
    const source = keys.find(key => [params[key]].flat().some(isTemporaryReference) ||
      (Array.isArray(params[key]) && params[key].includes(null)))
    if (!source) continue
    // Aliases describe the same ordered inputs. Keep each occurrence once.
    for (const key of keys) delete next[key]
    const refs = list(next[videoRefs])
    const anchors = refs.filter(ref => replayRole(ref?.role) === role)
    const paths = [params[source]].flat()
    // Explicit _*Paths precede wires. Chat-only paths are inserted around
    // that list at their absolute indexes. Raw JSON may repeat the same list.
    const group = paths.map((path, index) => ({ path, role, index }))
    for (const ref of anchors) {
      if (source === role && group[ref.index]?.path === ref.path) continue
      group.forEach(item => { if (item.index >= ref.index) item.index++ })
      group.push({ ...ref })
    }
    next[videoRefs] = [...refs.filter(ref => replayRole(ref?.role) !== role), ...group.sort((a, b) => a.index - b.index)]
  }
  for (const key of [imageRefs, videoRefs]) {
    if (!Array.isArray(next[key])) continue
    const keep = list(next[key]).filter(ref => {
      const role = replayRole(ref?.role)
      if (!role || (typeof ref.path === 'string' && ref.path.trim() && !isTemporaryReference(ref.path))) return true
      const index = Number.isSafeInteger(ref.index) && ref.index >= 0 ? ref.index : role === 'edit_extra' ? 1 : 0
      const slot = { role, index }
      if (!missing.some(s => matches(s, slot))) missing.push(slot)
      return false
    })
    if (keep.length) next[key] = keep
    else delete next[key]
  }
  if (missing.length) next._missingReferences = missing
  else delete next._missingReferences
  return next
}

/** Return a patch for the dock. Removing a gap also shifts subsequent indexes,
 * including any still-missing inputs. A replacement keeps its exact position. */
export function resolveMissingReference(params: Params, slot: MissingReference, path?: string): Params {
  const missing = missingReferences(params)
  if (!missing.some(s => matches(s, slot))) return {}
  if (path != null && (!path.trim() || isTemporaryReference(path))) {
    throw new Error('请重新选择本地素材或有效的长期链接。')
  }
  const key = slot.role === 'edit_extra' ? imageRefs : videoRefs
  const rebase = <T extends MissingReference>(item: T): T =>
    path == null && (key === imageRefs || replayRole(item.role) === slot.role) && item.index > slot.index
      ? { ...item, index: item.index - 1 } : item
  const refs = list(params[key]).map(rebase)
  if (path != null) {
    const index = refs.findIndex(ref =>
      (slot.role === 'edit_extra' || replayRole(ref.role) === slot.role) && ref.index > slot.index)
    refs.splice(index < 0 ? refs.length : index, 0, { ...slot, path })
  }
  // An explicit empty list distinguishes removal from a partial settings update.
  return { [key]: refs, _missingReferences: missing.filter(s => !matches(s, slot)).map(s => s.role === slot.role ? rebase(s) : s) }
}
