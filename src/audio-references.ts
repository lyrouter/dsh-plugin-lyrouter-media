// Slot identity is local to one card. A connected audio only points to its edge.
// Inline data and signed URLs live in memory until submission, never in a saved slot.
export type AudioSlot = { slotId: string; durationMs?: number } & (
  | { kind: 'wired'; edgeId: string }
  | { kind: 'local'; path: string; sha256?: string }
  | { kind: 'url'; url: string }
  | { kind: 'missing'; reason?: string }
)
type Params = Record<string, unknown>
const id = () => 'a_' + globalThis.crypto.randomUUID()
export function audioSlot(value: string, slotId = id()): AudioSlot {
  const path = value.trim()
  if (!path) return { slotId, kind: 'missing' }
  return /^(?:data:|[a-z][\w+.-]*:\/\/)/i.test(path)
    ? { slotId, kind: 'url', url: path }
    : { slotId, kind: 'local', path }
}
export function audioSlotValue(slot: AudioSlot): string | undefined {
  return slot.kind === 'url' ? slot.url : slot.kind === 'local' ? slot.path : undefined
}
// Match occurrences separately so repeated paths preserve their own mention and file identity.
export function matchAudioValues(manual: AudioSlot[], values: string[]): AudioSlot[] {
  const available = new Set(manual)
  const keep = values.map(value => {
    const match = manual.find(item => available.has(item) && audioSlotValue(item) === value)
    if (match) available.delete(match)
    return match
  })
  return values.map((value, i) => keep[i] ?? audioSlot(value, available.has(manual[i]!) ? manual[i]!.slotId : undefined))
}

const signedParam = (key: string) =>
  /signature|token|secret|api.?key|credential|auth|expires|access.?key|^sign$|^sig$|^x-(?:oss|amz|cos|goog)-/i.test(key)

// Compare content selectors (including versionId) but ignore renewed access
// signatures. Never rewrite the actual URL sent to the gateway.
export function audioUrlIdentity(value: string): string {
  if (!/^https:\/\//i.test(value)) return value
  try {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) if (signedParam(key)) url.searchParams.delete(key)
    return url.href
  } catch { return value }
}
export function isReplayableReferenceUrl(url: string) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || u.username || u.password || u.hostname === 'storage.lyrouter.com') return false
    for (const key of u.searchParams.keys()) if (signedParam(key)) return false
    return true
  } catch { return false }
}
const validId = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,256}$/.test(value)
export function audioSlots(params: Params): AudioSlot[] {
  const raw = params.reference_audio
  if (!Array.isArray(params._audioSlots) || !params._audioSlots.length) {
    return (Array.isArray(raw) ? raw : raw == null || raw === '' ? [] : [raw])
      .map((v, i) => audioSlot(typeof v === 'string' ? v : '', 'audio_' + i))
  }
  const seen = new Set<string>()
  return params._audioSlots.map((item, i): AudioSlot => {
    const slotId = validId(item?.slotId) ? item.slotId : 'audio_' + i
    if (seen.has(slotId)) return { slotId: 'invalid_' + i, kind: 'missing' }
    seen.add(slotId)
    const data = Number.isFinite(item?.durationMs) && item.durationMs > 0
      ? { slotId, durationMs: item.durationMs as number } : { slotId }
    if (item?.kind === 'wired' && validId(item.edgeId)) return { ...data, kind: 'wired', edgeId: item.edgeId }
    if (item?.kind === 'local' && typeof item.path === 'string' && item.path.trim() && !/^(?:data:|[a-z][\w+.-]*:\/\/)/i.test(item.path.trim())) {
      return { ...data, kind: 'local', path: item.path.trim(),
        ...(typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) ? { sha256: item.sha256 } : {}) }
    }
    if (item?.kind === 'url' && typeof item.url === 'string' && /^(?:https?:\/\/|data:)/i.test(item.url.trim())) {
      return { ...data, kind: 'url', url: item.url.trim() }
    }
    return { slotId, kind: 'missing' }
  })
}
export function withAudioSlots(params: Params, slots: AudioSlot[]): Params {
  const next = { ...params, _audioSlots: slots } as Params
  delete next.reference_audio
  return next
}
export function safeAudioParams(params: Params): Params {
  if (!('_audioSlots' in params) && !('reference_audio' in params)) return params
  let convert = '_audioSlots' in params
  const slots = audioSlots(params).map((slot): AudioSlot => {
    if ((slot.kind === 'url' && !isReplayableReferenceUrl(slot.url)) ||
        (slot.kind === 'local' && !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(slot.path)) ||
        slot.kind === 'missing') {
      convert = true
      return { kind: 'missing', slotId: slot.slotId }
    }
    return slot
  })
  return convert ? withAudioSlots(params, slots) : params
}
export function audioIssue(slots: AudioSlot[]): string | undefined {
  const missing = slots.findIndex(s => s.kind === 'missing')
  if (missing >= 0) return '音频 ' + (missing + 1) + ' 待补充，请重新选择或移除。'
}
export function audioLimits(model: string) {
  const key = model.toLowerCase().split('/').pop()!
  const totalMs = /^happywan(?:-prime)?$/.test(key) ? 45000
    : /^(doubao-seedance-2\.[56](-flash)?|magi-2)$/.test(key) ? 30000
    : /^(doubao-seedance-2\.0(-fast|-mini)?|minimax-h3|wan3\.0-video(-prime)?)$/.test(key) ? 15000 : 0
  if (totalMs) return { minMs: key.startsWith('wan3.0') ? 1000 : 2000, maxMs: totalMs, totalMs }
}
export function audioDurationError(model: string, times: (number | undefined)[]) {
  const limits = audioLimits(model)
  if (!limits) return
  let sum = 0
  for (const [i, ms] of times.entries()) {
    if (ms == null) continue
    if (ms < limits.minMs || ms > limits.maxMs) return '音频 ' + (i+1) + ' 时长应在 ' + limits.minMs/1000 + '–' + limits.maxMs/1000 + ' 秒之间。'
    sum += ms
  }
  if (sum > limits.totalMs) return '参考音频累计时长不能超过 ' + limits.totalMs/1000 + ' 秒。'
}
// Strip the encoded, possibly signed transport values before merging replay metadata.
export function withoutVideoMedia(params?: Params): Params {
  const result = { ...params }
  for (const key of ['first_frame','last_frame','reference_image','input_reference','reference_audio','_audioSlots']) delete result[key]
  return result
}
export function audioPrompt(prompt: string) {
  return prompt.replace(/@(图|视频|音频)(\d+)/g, '$1$2')
}

// Repeating a mention is a wording choice. Compare the first appearance of
// each slot, including distinct slots that happen to use the same recording.
function audioMentionOrder(text: string): number[] {
  return [...new Set(Array.from(text.matchAll(/@音频(\d+)(?!\d)/g), match => Number(match[1])))]
}

export function audioMentionWarning(original: string, enhanced: string, count: number): string | undefined {
  const after = audioMentionOrder(enhanced)
  if (after.some(n => n < 1 || n > count)) return '润色结果包含无效的音频编号，已保留原提示词'
  const before = audioMentionOrder(original)
  if (!before.length) return
  if (before.some(n => !after.includes(n))) return '润色结果遗漏了音频引用，已保留原提示词'
  if (after.length > before.length) return '润色结果新增了其他音频引用，已保留原提示词'
  if (before.some((n, i) => n !== after[i])) return '润色结果打乱了音频引用顺序，已保留原提示词'
}
