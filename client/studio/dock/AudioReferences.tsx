import React from 'react'
import { ArrowLeft, ArrowRight, ChevronDown, Music2, X } from 'lucide-react'
import { type AudioSlot } from '../../../src/audio-references.js'
import { AudioPlayer } from '../AudioPlayer.js'
import { mediaFileUrl } from '../api.js'
import type { ConnectedReferenceItem } from '../types.js'

const fileName = (path: string) => path.split(/[\\/]/).pop() || '音频'
function urlName(url: string) {
  if (/^data:/i.test(url)) return '内联音频'
  try { return decodeURIComponent(fileName(new URL(url).pathname)) }
  catch { return '音频链接' }
}

export function audioRows(slots: AudioSlot[], refs: ConnectedReferenceItem[]) {
  return slots.map((slot, index) => {
    const ref = slot.kind === 'wired' ? refs.find(r => r.edgeId === slot.edgeId) : undefined
    const node = ref?.sourceNode
    const missing = slot.kind === 'missing' || (slot.kind === 'wired' && !node)
    const raw = slot.kind === 'url' ? slot.url : slot.kind === 'local' ? slot.path : node?.filePath
    const src = raw && (slot.kind !== 'url' || /^(https:\/\/|data:audio\/)/i.test(raw)) ? mediaFileUrl(raw) : ''
    const name = missing ? '待补充' : slot.kind === 'url' ? urlName(slot.url)
      : node?.prompt || (raw ? fileName(raw) : '音频')
    const label = ref?.label || '参考音频'
    return { slot, name, src, label, missing, durationMs: node?.durationMs ?? slot.durationMs,
      index, token: `@音频${index + 1}` }
  })
}

type Row = ReturnType<typeof audioRows>[number]

export function AudioChip({ row, prompt, onInsert, onOpen, onRemove, active }: {
  row: Row; prompt: string; onInsert: () => void; onOpen: () => void; onRemove?: () => void; active: boolean
}) {
  const mentioned = new RegExp(row.token + '(?!\\d)').test(prompt)
  const hint = row.missing ? '点击管理参考音频' : active ? '点击收起音频详情' : '点击展开音频详情'
  return (
    <div className={`audio-chip${mentioned ? ' mentioned' : ''}${row.missing ? ' missing' : ''}`}>
      <button type="button" className="audio-number" title={`插入 ${row.token}`}
        onClick={onInsert} aria-label={`插入 ${row.token}`}>{row.index + 1}</button>
      {row.src && <AudioPlayer compact src={row.src} name={row.name} durationMs={row.durationMs} />}
      <button type="button" className="audio-details" aria-expanded={row.missing ? undefined : active}
        title={`${row.token} · ${row.name}（${hint}）`} aria-label={`管理音频 ${row.index + 1}`} onClick={onOpen}>
        <span>{row.name}</span>
        {!row.missing && <ChevronDown size={10} aria-hidden="true" />}
      </button>
      {onRemove && <button type="button" className="ref-remove-btn" aria-label={`移除音频 ${row.index + 1}`}
        title="移除音频" onClick={onRemove}><X size={11} /></button>}
    </div>
  )
}

export function AudioControls({ row, slots, onMove, onRepeat, onEditJson, onClose }: {
  row: Row; slots: AudioSlot[]; onMove: (slots: AudioSlot[]) => void; onRepeat?: () => void
  onEditJson?: () => void; onClose: () => void
}) {
  const { index, slot } = row
  const move = (offset: -1 | 1) => {
    const reordered = [...slots]
    reordered.splice(index, 1)
    reordered.splice(index + offset, 0, slot)
    onMove(reordered)
  }
  return (
    <section className="advanced-drawer audio-controls" aria-label="音频详情" onKeyDownCapture={event => {
      if (event.key === 'Escape') { event.stopPropagation(); onClose() }
    }}>
      <div className="drawer-header">
        <Music2 size={14} />
        <strong title={row.name}>{row.token} · {row.name}</strong>
        <button type="button" className="mini-btn" aria-label="关闭音频详情" onClick={onClose}><X size={12} /></button>
      </div>
      {row.src && <AudioPlayer key={slot.slotId} src={row.src} name={row.name} durationMs={row.durationMs} />}
      <div className="audio-tools">
        <span>{slot.kind === 'wired' ? row.label : slot.kind === 'local' ? '本地音频' : '外部音频'}
          {!row.durationMs && ' · 时长待服务端校验'}</span>
        {onEditJson ? (
          <button type="button" className="mini-btn" onClick={onEditJson}>编辑扩展 JSON</button>
        ) : (
          <>
            <button type="button" className="mini-btn" disabled={index === 0} onClick={() => move(-1)}>
              <ArrowLeft size={12} />前移
            </button>
            <button type="button" className="mini-btn" disabled={index === slots.length - 1} onClick={() => move(1)}>
              后移<ArrowRight size={12} />
            </button>
            {onRepeat && <button type="button" className="mini-btn" onClick={onRepeat}>再次引用</button>}
          </>
        )}
      </div>
    </section>
  )
}
