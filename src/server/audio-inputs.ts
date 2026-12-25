import { resolve } from 'node:path'
import { audioIssue, audioSlots, audioSlotValue, withAudioSlots, type AudioSlot } from '../audio-references.js'
import type { CanvasStore } from '../canvas-store.js'
import { inspectMediaFile } from '../media-inspection.js'
import { mapVideoPaths } from '../replay-references.js'
import { bindImagePath, orderedReferences, ReferenceContractError } from '../reference-contract.js'

type Params = Record<string, unknown>

// Bind relative input to the submitting session, never to the workspace of a future retry.
// Incomplete values remain editable. A missing file won't silently become valid later.
export async function bindVideoInputs(params: Params, workspace: string, prior?: Params): Promise<Params> {
  params = mapVideoPaths(params, path => bindImagePath(path, workspace))
  if (params._audioSlots !== undefined && !Array.isArray(params._audioSlots)) {
    throw new ReferenceContractError('音频列表格式无效。')
  }
  const previous = prior && audioSlots(prior)
  const slots = audioSlots(params)
  if (Array.isArray(params._audioSlots) && params._audioSlots.length && Object.hasOwn(params, 'reference_audio')) {
    orderedReferences('reference_audio', slots.map(audioSlotValue), params.reference_audio)
  }
  if (!slots.length) return params._audioSlots ? withAudioSlots(params, []) : params
  for (const [index, item] of slots.entries()) {
    if (item.kind !== 'local') continue
    const path = resolve(workspace, item.path)
    const old = previous?.find(s => s.slotId === item.slotId && s.kind === 'local' && s.path === path)
    const expected = old?.kind === 'local' && old.sha256 || item.sha256
    if (expected) {
      slots[index] = { ...item, path, sha256: expected }
      continue
    }
    const inspected = await inspectMediaFile(path).catch(() => undefined)
    slots[index] = inspected ? { ...item, path, sha256: inspected.sha256 }
      : { slotId: item.slotId, kind: 'missing' }
  }
  return withAudioSlots(params, slots)
}

export function resolveAudioInputs(store: CanvasStore, target: string, params: Params) {
  const slots = audioSlots(params)
  const issue = audioIssue(slots)
  if (issue) throw new ReferenceContractError(issue)
  const edges = new Map(store.getIncomingEdges(target)
    .filter(e => e.role === 'reference_audio' || store.getNode(e.source)?.kind === 'audio')
    .map(e => [e.id, e]))
  const inputs = slots.map((slot: AudioSlot, index) => {
    if (slot.kind === 'wired') {
      const edge = edges.get(slot.edgeId)
      const source = edge && store.getNode(edge.source)
      const path = edge && store.resolveNodeOutputFile(edge.source, edge.sourceIndex)
      if (!edge || !path || source?.kind !== 'audio' || edge.role !== 'reference_audio') {
        throw new ReferenceContractError('音频 ' + (index+1) + ' 的连线已失效，请重新选择。')
      }
      edges.delete(slot.edgeId)
      return { path, sha256: source.sha256, sourceId: edge.id }
    }
    const path = audioSlotValue(slot)
    if (!path) throw new ReferenceContractError('请补充音频 ' + (index+1) + '。')
    return { path, sha256: slot.kind === 'local' ? slot.sha256 : undefined, sourceId: slot.slotId }
  })
  if (edges.size) throw new ReferenceContractError('参考音频连线已变化，请重新选择卡片。')
  return inputs
}
