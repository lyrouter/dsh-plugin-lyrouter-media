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
  onClose: () => void
}

export function AdvancedParamsDrawer({
  model,
  values,
  onChangeValue,
  rawExtraJson,
  onChangeRawExtraJson,
  extraJsonError,
  onClose,
}: Props) {
  const fields: ParamFieldSpec[] = model?.advancedFields ?? []

  return (
    <div className="advanced-drawer">
      <div className="drawer-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontWeight: 600 }}>
          <Sliders size={14} color="#818cf8" />
          <span>
            模型个性化参数 · {model?.displayName ?? '未选择模型'}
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
            return (
              <div key={field.key} className="field-card">
                <div className="field-label">
                  <span>{field.label}</span>
                  <code style={{ fontSize: 10, color: '#818cf8' }}>{field.key}</code>
                </div>

                {field.control === 'boolean' && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={val === true}
                      onChange={e => onChangeValue(field.key, field.key === 'watermark' || field.key === 'aigc_watermark' ? e.target.checked : e.target.checked ? true : undefined)}
                    />
                    <span style={{ fontSize: 12, color: '#cbd5e1' }}>
                      {val === true ? '已开启 (true)' : '默认 / 关闭'}
                    </span>
                  </label>
                )}

                {field.control === 'select' && (
                  <select
                    className="field-select"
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
                        title="随机生成 Seed"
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
                    placeholder={field.placeholder || `输入 ${field.key}`}
                    value={val === undefined ? '' : String(val)}
                    onChange={e => onChangeValue(field.key, e.target.value.trim() || undefined)}
                  />
                )}

                {field.description && <div className="field-desc">{field.description}</div>}
              </div>
            )
          })}
        </div>
      ) : (
        <div style={{ color: '#939eb4', fontSize: 12, marginBottom: 8 }}>
          该模型无额外专属开关，你仍可在下方传入自定义 JSON 参数透传给 LYRouter。
        </div>
      )}

      <div style={{ marginTop: 12, borderTop: '1px solid rgba(255,255,255,0.08)', paddingTop: 10 }}>
        <div className="field-label" style={{ marginBottom: 5 }}>
          <span>开放式自定义扩展参数 JSON（无损透传至 LYRouter 请求体）</span>
          {extraJsonError && <span style={{ color: '#f87171' }}>{extraJsonError}</span>}
        </div>
        <textarea
          className="field-textarea"
          rows={2}
          placeholder='例如: { "camera_control": "zoom_in", "cfg_scale": 7.5 }'
          value={rawExtraJson}
          onChange={e => onChangeRawExtraJson(e.target.value)}
        />
      </div>
    </div>
  )
}
