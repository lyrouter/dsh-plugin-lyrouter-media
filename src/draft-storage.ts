import { audioSlots, safeAudioParams } from './audio-references.js'
import { isTemporaryReference, mapVideoPaths, safeReplayReferences } from './replay-references.js'

type DraftSettings = Record<string, { params: Record<string, unknown>; extra: string }>

function privateField(key: string): boolean {
  const name = key.replace(/[\s_.-]/g, '').toLowerCase()
  return /(?:api|access|private|secret|auth)key$/.test(name) ||
    /(?:api|access|refresh|auth|bearer|session)token$/.test(name) ||
    /(?:authorization|apisecret|clientsecret|password|passwd|credentials?)$/.test(name) ||
    /^(?:auth|bearer|token|idtoken|secret|cookie|setcookie|b64json|imagebase64)$/.test(name)
}

// Also covers a paste that is not yet valid JSON. Treat an unfinished
// credential or inline image as private even before its closing quote.
function privateText(text: string): boolean {
  const plain = text.replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\([/"\\])/g, '$1')
  // Keys such as X-Auth or user-token and URL userinfo are private even in
  // unfinished JSON, where the structured reference filter cannot run yet.
  if (plain.match(/https:\/\/[^\s"'<>]+/gi)?.some(isTemporaryReference)) return true
  if (/(?:storage\.lyrouter\.com\/|[?&](?:x-(?:amz|oss|cos|goog)-[\w-]+|[\w.-]*(?:sign(?:ature)?|expires|credential|access.?key)|sig)=)/i.test(plain)) return true
  if (/\bdata:(?:(?:image|video|audio)\/|[^\s,]*;base64,)|\bBearer\s+[\w.+/=-]{6,}|\bsk-[\w-]{6,}/i.test(plain)) return true
  for (const [, key] of plain.matchAll(/(?:^|[{,?&])\s*["']?([\w.-]+(?: [\w.-]+)*)["']?\s*[:=]/g)) {
    if (privateField(key)) return true
  }
  return false
}

function scrub(value: unknown, removed?: () => void): unknown {
  if (typeof value === 'string' && privateText(value)) {
    removed?.()
    return undefined
  }
  if (Array.isArray(value)) return value.map(item => scrub(item, removed)).filter(item => item !== undefined)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (privateField(key) || privateText(key)) {
      removed?.()
      return []
    }
    const safe = scrub(item, removed)
    return safe === undefined ? [] : [[key, safe]]
  }))
}

// Standalone localStorage is shared across sessions and has no source
// workspace. Do not reinterpret relative media paths after a reload.
function draftVideoPath(path: string) {
  const value = path.trim()
  if (isTemporaryReference(value) || privateText(value)) return
  return !value || /^(?:https:\/\/|\/|[A-Za-z]:[\\/]|\\\\)/i.test(value) ? path : undefined
}

function safeExtra(extra: string, videoParams?: Record<string, unknown>): string {
  if (!extra) return ''
  try {
    let changed = false
    const original = JSON.parse(extra)
    if (videoParams) {
      for (const [role, flag] of [['first_frame', '_needsFirstFrame'], ['last_frame', '_needsLastFrame']]) {
        const raw = original?.[role]
        if (!(Array.isArray(raw) ? raw : [raw]).some(path => typeof path === 'string' && draftVideoPath(path) === undefined)) continue
        videoParams[flag] = true
        delete original[role]
        changed = true
      }
      for (const role of ['reference_image', 'input_reference']) {
        const group = original?.[role]
        const paths = (Array.isArray(group) ? group : [group]).map(path =>
          typeof path === 'string' && draftVideoPath(path) === undefined ? null : path)
        if (!paths.includes(null) || group == null) continue
        Object.assign(videoParams, safeReplayReferences({ ...videoParams, [role]: paths }))
        delete original[role]
        changed = true
      }
    }
    if (videoParams && original?.reference_audio != null) {
      const audio = safeAudioParams({ reference_audio: original.reference_audio })
      if (audio._audioSlots) {
        if (!audioSlots(videoParams).length) videoParams._audioSlots = audio._audioSlots
        delete original.reference_audio
        changed = true
      }
    }
    const safe = scrub(original, () => { changed = true })
    // Parsing also discards earlier duplicate keys. Never restore raw text
    // containing a secret that disappeared behind a later, safe value.
    return changed || privateText(extra) ? JSON.stringify(safe) ?? '' : extra
  } catch {
    return privateText(extra) ? '' : extra
  }
}

export function safeDraftParams(params: Record<string, unknown>) {
  return scrub(safeReplayReferences(params)) as Record<string, unknown>
}

/** Filter on localStorage write and restore. Keep live editor settings untouched. */
export function safeDraftSettings(settings: DraftSettings): DraftSettings {
  return Object.fromEntries(Object.entries(settings).map(([key, draft]) => {
    const video = key.startsWith('video:')
    // One malformed entry from an older draft must not block the other models.
    const input = draft?.params && typeof draft.params === 'object' && !Array.isArray(draft.params)
      ? draft.params : {}
    const params = safeDraftParams(video ? mapVideoPaths(safeAudioParams(input), draftVideoPath) : input)
    const extra = safeExtra(typeof draft?.extra === 'string' ? draft.extra : '', video ? params : undefined)
    return [key, { params, extra }]
  }))
}
