import React, { useState } from 'react'
import { audioLimits, matchAudioValues, audioSlot, audioSlotValue, type AudioSlot } from '../../../src/audio-references.js'
import { videoReferenceProfile } from '../../../src/param-profiles.js'
import type { ModelParamProfile } from '../types.js'

interface Props {
  model?: ModelParamProfile
  slots: AudioSlot[]
  inJson: boolean
  onChange: (slots: AudioSlot[]) => void
}

// Only hand-entered sources live in the text area. Wires and missing entries
// retain their positions and cannot be silently replaced by pasted paths.
function editable(slot: AudioSlot) {
  return slot.kind === 'local' || (slot.kind === 'url' && !/^data:/i.test(slot.url))
}

function editSources(slots: AudioSlot[], input: string): AudioSlot[] {
  const values = input.split('\n').map(s => s.trim()).filter(Boolean)
  const manual = slots.filter(editable)
  const next = matchAudioValues(manual, values)
  const output: AudioSlot[] = []
  const original = new Set(manual.map(item => item.slotId))
  const retained = new Set(next.map(item => item.slotId))
  let cursor = 0
  for (const item of slots) {
    if (!editable(item)) output.push(item)
    else if (retained.has(item.slotId)) {
      // A deleted line must not pull a later reference past a wired clip.
      while (cursor < next.length && !original.has(next[cursor]!.slotId)) output.push(next[cursor++]!)
      if (cursor < next.length) output.push(next[cursor++]!)
    }
  }
  return output.concat(next.slice(cursor))
}

function ReplaceAudio({ number, onReplace }: { number: number; onReplace: (value: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <form className="audio-replace" onSubmit={event => {
      event.preventDefault()
      if (value.trim()) onReplace(value.trim())
    }}>
      <input className="field-input" aria-label={`补充音频 ${number}`} placeholder="HTTPS 链接或文件路径"
        value={value} onChange={event => setValue(event.target.value)} />
      <button type="submit" className="mini-btn" disabled={!value.trim()}>补充</button>
    </form>
  )
}

export function AudioFields({ model, slots, inJson, onChange }: Props) {
  const profile = videoReferenceProfile(model?.id ?? '')
  const limits = audioLimits(model?.id ?? '')
  const allowed = !!profile?.maxAudios
  const [typing, setTyping] = useState<string>()
  if (!allowed && !slots.length && !inJson) return null
  const manual = slots.filter(editable)
  return (
    <div className="field-card audio-fields" data-param-key="reference_audio" tabIndex={-1}>
      <div className="field-label">
        <span>参考音频{allowed ? ` · 最多 ${profile.maxAudios} 段` : ' · 当前模型不支持'}</span>
        {slots.length > 0 && (
          <button type="button" className="mini-btn" onClick={() => onChange([])}>
            {slots.length > 1 ? `清空全部（${slots.length} 段）` : '移除参考音频'}
          </button>
        )}
      </div>
      {slots.map((slot, i) => {
        if (allowed && editable(slot)) return null
        const name = slot.kind === 'wired' ? '已连线' : slot.kind === 'missing' ? '待补充'
          : slot.kind === 'local' ? '本地文件' : /^data:/i.test(slot.url) ? '内联音频' : '链接'
        return (
          <div className="audio-field-row" key={slot.slotId}>
            <span>音频 {i + 1} · {name}</span>
            <button type="button" className="mini-btn" aria-label={`移除第 ${i + 1} 段音频`}
              onClick={() => onChange(slots.filter(item => item.slotId !== slot.slotId))}>移除</button>
            {allowed && slot.kind === 'missing' && <ReplaceAudio number={i + 1}
              onReplace={value => onChange(slots.map(item => item === slot ? audioSlot(value, item.slotId) : item))} />}
          </div>
        )
      })}
      {allowed && <>
        <label className="field-desc" htmlFor="manual-audio-paths">每行一个 HTTPS 链接或文件路径</label>
        <textarea className="field-textarea" id="manual-audio-paths" rows={2} aria-label="参考音频"
          spellCheck={false} value={typing ?? manual.map(audioSlotValue).join('\n')}
          onChange={e => {
            setTyping(e.target.value)
            onChange(editSources(slots, e.target.value))
          }}
          onBlur={() => setTyping(undefined)} />
        <span className="field-desc">
          MP3 / WAV，每段最多 15 MB。
          {limits && `每段 ${limits.minMs / 1000}–${limits.maxMs / 1000} 秒，累计最多 ${limits.totalMs / 1000} 秒。`}
          {profile.maxTotal && <>各类素材合计最多 {profile.maxTotal} 份。</>}
          {profile.audioNeedsVisual && '音频需搭配参考图或参考视频。'}
          参考音频不能与首尾帧混用。
          {model?.supportedParams.includes('generate_audio') && '成片声音由声音开关单独控制。'}
        </span>
      </>}
      {inJson && <button type="button" className="mini-btn" onClick={() => {
        const json = document.getElementById('extra-params-json') as HTMLTextAreaElement | null
        if (!json) return
        json.focus()
        const start = json.value.indexOf('"reference_audio"')
        if (start >= 0) json.setSelectionRange(start, start + '"reference_audio"'.length)
      }}>定位到扩展 JSON 中的参考音频</button>}
    </div>
  )
}
