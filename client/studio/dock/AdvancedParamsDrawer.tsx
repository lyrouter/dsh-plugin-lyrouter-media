import { QWEN_IMAGE_3, SEEDANCE_26_FLASH, seedance26Profile } from '../../../src/param-profiles.js'
import type { AudioSlot } from '../../../src/audio-references.js'
import { AudioFields } from './AudioFields.js'
import React from 'react'
import { Dices, Sliders, X } from 'lucide-react'
import type { ModelParamProfile, ParamFieldSpec } from '../types.js'

interface Props {
  model?: ModelParamProfile
  values: Record<string, unknown>
  onChangeValue: (key: string, value: unknown) => void
  rawExtraJson: string
  onChangeRawExtraJson: (text: string) => void
  extraJsonError?: string
  audio: AudioSlot[]
  inJson: boolean
  onChangeAudioSlots: (slots: AudioSlot[]) => void
  onClose: () => void
}

export function AdvancedParamsDrawer({
  model,
  values,
  onChangeValue,
  rawExtraJson,
  onChangeRawExtraJson,
  extraJsonError,
  audio,
  inJson,
  onChangeAudioSlots,
  onClose,
}: Props) {
  const seedance = seedance26Profile(model?.id)
  const fields: ParamFieldSpec[] = model?.advancedFields ?? []

  return (
    <div className="advanced-drawer">
      <div className="drawer-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
          <Sliders size={14} color="#818cf8" />
          <span>
            高级参数 · {model?.displayName ?? '未选择模型'}
          </span>
        </div>
        <button className="mini-btn" onClick={onClose}>
          <X size={12} /> 收起
        </button>
      </div>

      {fields.length > 0 ? (
        <div className="drawer-grid">
          {fields.map(field => {
            const val = values[field.key]
            const sendFalse = model?.id === QWEN_IMAGE_3 || !!seedance ||
              field.key === 'watermark' || field.key === 'aigc_watermark'
            return (
              <div key={field.key} className="field-card" data-param-key={field.key}>
                <div className="field-label">{field.label}</div>

                {field.control === 'boolean' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      aria-label={field.label}
                      checked={val === true}
                      onChange={e => onChangeValue(field.key, e.target.checked || sendFalse ? e.target.checked : undefined)}
                    />
                    <span style={{ fontSize: 12, color: '#cbd5e1' }}>
                      {val === true ? '已开启' : val === false ? '已关闭' : '默认'}
                    </span>
                  </label>
                )}

                {field.control === 'select' && (
                  <select
                    className="field-select"
                    aria-label={field.label}
                    value={val === undefined ? '' : String(val)}
                    onChange={e => onChangeValue(field.key, e.target.value || undefined)}
                  >
                    <option value="">默认（不传）</option>
                    {(field.options ?? []).map(opt => (
                      <option key={String(opt.value)} value={String(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}

                {field.control === 'number' && (
                  <div style={{ display: 'flex', gap: 5 }}>
                    <input
                      type="number"
                      aria-label={field.label}
                      className="field-input"
                      min={field.min}
                      max={field.max}
                      placeholder={field.placeholder}
                      value={val === undefined ? '' : String(val)}
                      onChange={e => {
                        const raw = e.target.value.trim()
                        onChangeValue(field.key, raw === '' ? undefined : Number(raw))
                      }}
                    />
                    {field.key === 'seed' && (
                      <button
                        type="button"
                        className="mini-btn"
                        title="生成随机种子"
                        onClick={() => onChangeValue('seed', Math.floor(Math.random() * 1_000_000_000))}
                      >
                        <Dices size={12} />
                      </button>
                    )}
                  </div>
                )}

                {field.control === 'slider' && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input
                      type="range"
                      aria-label={field.label}
                      min={field.min ?? 0}
                      max={field.max ?? 100}
                      step={field.step ?? 1}
                      value={typeof val === 'number' ? val : 85}
                      onChange={e => onChangeValue(field.key, Number(e.target.value))}
                      style={{ flex: 1 }}
                    />
                    <span style={{ fontSize: 11.5, minWidth: 32, textAlign: 'right' }}>
                      {typeof val === 'number' ? val : '默认'}
                    </span>
                  </div>
                )}

                {(field.control === 'text' || field.control === 'json') && (
                  <input
                    type="text"
                    className="field-input"
                    aria-label={field.label}
                    placeholder={field.placeholder || `输入${field.label}`}
                    value={val === undefined ? '' : String(val)}
                    onChange={e => onChangeValue(field.key, e.target.value.trim() || undefined)}
                  />
                )}

                {field.description && <div className="field-desc">{field.description}</div>}
                <details className="param-info">
                  <summary>参数说明</summary>
                  对应字段 <code>{field.key}</code>
                </details>
              </div>
            )
          })}
        </div>
      ) : (
        <div style={{ color: '#939eb4', fontSize: 12, marginBottom: 8 }}>
          此模型没有额外开关，可在下方填写扩展 JSON。
        </div>
      )}

      <AudioFields model={model} slots={audio} inJson={inJson} onChange={onChangeAudioSlots} />

      <div style={{ marginTop: 12, borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 10 }}>
        <div className="field-label" style={{ marginBottom: 5 }}>
          <label htmlFor="extra-params-json">扩展 JSON{model?.id === SEEDANCE_26_FLASH && '（仅提交此模型支持的字段）'}</label>
          {extraJsonError && <span style={{ color: '#f87171' }}>{extraJsonError}</span>}
        </div>
        <textarea
          id="extra-params-json"
          className="field-textarea"
          rows={2}
          placeholder={model?.id === SEEDANCE_26_FLASH ? '例如 { "output_format": "mov" }' : '例如: { "camera_control": "zoom_in", "cfg_scale": 7.5 }'}
          value={rawExtraJson}
          onChange={e => onChangeRawExtraJson(e.target.value)}
        />
      </div>
    </div>
  )
}
