import React, { useEffect, useMemo, useRef, useState } from 'react'
import { resolveDimensionApiPatch } from '../../../src/param-profiles.js'
import { ChevronDown, Maximize2 } from 'lucide-react'
import type { ModelDimensionConfig, RatioOptionSpec } from '../types.js'

import {
  dockDimensionPatch, dockSelection, inferSelectedFromParams, SOURCE_LABELS, type DimensionSource,
} from '../../../src/canvas-dimensions.js'
export { inferSelectedFromParams, resolveDockDimensions } from '../../../src/canvas-dimensions.js'

interface Props {
  source?: DimensionSource
  config: ModelDimensionConfig
  paramValues: Record<string, unknown>
  hasExtraDimensions?: boolean
  onApplyDimensionParams: (patch: Record<string, unknown>) => void
}

// Describe only the mapped fields. A partial selection can have a ratio but
// no size, and an automatic ratio can still carry a specific resolution.
function describeSelection(
  patch: ReturnType<typeof dockDimensionPatch>, sourceLabel?: string, unsupportedTier?: string,
) {
  if (unsupportedTier) return { summary: '请重新选择清晰度档位', details: '原清晰度档位不可用' }
  const fields = Object.entries(patch).filter(([, value]) => value)
  const details = fields.map(([key, value]) => `${key}="${value}"`).join(' · ') || '未传画幅字段（使用模型默认）'
  const { size, area, aspect_ratio, ratio } = patch
  const level = area ?? size
  const framing = aspect_ratio ?? ratio
  let summary: string
  if (sourceLabel) {
    summary = [sourceLabel, level === 'auto' ? '自动' : level].filter(Boolean).join(' · ')
  } else if (size && /^\d+x\d+$/.test(size)) {
    summary = size.replace('x', ' × ')
  } else if (framing && framing !== 'auto' && framing !== 'adaptive') {
    summary = framing + ' · ' + (level || '默认清晰度')
  } else if (level && level !== 'auto') {
    summary = (framing === 'adaptive' ? '自适应比例' : '自动比例') + ' · ' + level
  } else {
    summary = '由模型自动决定'
  }
  return { summary, details }
}

function computeBoxDims(w?: number, h?: number, maxSide = 22): { width: number; height: number } {
  if (!w || !h || w <= 0 || h <= 0) {
    const s = Math.round(maxSide * 0.72)
    return { width: s, height: s }
  }
  const scale = maxSide / Math.max(w, h)
  return {
    width: Math.max(6, Math.round(w * scale * 10) / 10),
    height: Math.max(6, Math.round(h * scale * 10) / 10),
  }
}

function WireframeBox({
  spec,
  maxSide = 22,
  active = false,
}: {
  spec?: RatioOptionSpec
  maxSide?: number
  active?: boolean
}) {
  const isAuto = !spec || !spec.w || !spec.h
  const dims = computeBoxDims(spec?.w, spec?.h, maxSide)
  return (
    <span
      className={`ratio-wire-box ${isAuto ? 'is-auto' : ''} ${active ? 'active' : ''}`}
      style={{ width: dims.width, height: dims.height }}
      aria-hidden="true"
    />
  )
}

export function AspectResolutionPicker({ config, paramValues, source, hasExtraDimensions, onApplyDimensionParams }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  const selection = dockSelection(config, paramValues, source)
  const { ratio: activeRatio, tier: activeTier, customSize, unsupportedTier } = selection
  const activeRatioSpec = config.ratios.find(r => r.value === activeRatio)
  const activeTierSpec = config.tiers.find(t => t.value === activeTier)
  const apiPreview = dockDimensionPatch(config, selection, source)
  const sourceLabel = source && SOURCE_LABELS[source]

  useEffect(() => {
    if (!open) return
    const handleOutside = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.isComposing) return
      ev.preventDefault()
      ev.stopPropagation()
      setOpen(false)
      if (rootRef.current?.contains(document.activeElement)) triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const commitSelection = (nextRatio: string | undefined, nextTier: string | undefined) => {
    // A tier change while locked must not erase the user's regular framing.
    if (source) nextRatio = inferSelectedFromParams(config, paramValues).ratio
    if (config.mode === 'optional-pixels') {
      if (nextRatio === 'auto') nextTier = undefined
      else nextTier ??= '1K'
    }
    const apiPatch = resolveDimensionApiPatch(config, nextRatio, nextTier)
    onApplyDimensionParams({
      _uiModelDefault: undefined,
      _uiRatio: nextRatio,
      _uiTier: nextTier,
      // Explicitly clear mutually exclusive dimension fields so switching never leaves stale keys
      size: apiPatch.size,
      aspect_ratio: apiPatch.aspect_ratio,
      area: apiPatch.area,
      ratio: apiPatch.ratio,
      resolution: undefined,
    })
  }

  const triggerText = useMemo(() => {
    if (customSize) return customSize
    const parts: string[] = []
    if (sourceLabel) parts.push(sourceLabel)
    else if (activeRatio) parts.push(activeRatioSpec?.label ?? (activeRatio === 'auto' ? '自动' : activeRatio))
    if (unsupportedTier) {
      // Unrecognized values may be arbitrary user JSON. Only echo a tier or pixel size.
      parts.push(/^\d+(?:\.\d+)?(?:[pk]|x\d+)$/i.test(unsupportedTier) ? unsupportedTier + ' 不可用' : '档位不可用')
      return parts.join(' · ')
    }
    if (activeTier === 'auto') parts.push('自动')
    if (config.tiers.length > 0 && activeTierSpec) {
      const shortTier = activeTierSpec.label.split(' ')[0] || activeTierSpec.value
      parts.push(shortTier)
    }
    return parts.join(' · ') || '画幅规格'
  }, [activeRatio, activeRatioSpec, activeTier, activeTierSpec, unsupportedTier, customSize, sourceLabel, config.tiers.length])

  const { summary, details } = describeSelection(apiPreview, sourceLabel, unsupportedTier)

  return (
    <div ref={rootRef} className="ratio-picker-root">
      <button
        ref={triggerRef}
        type="button"
        className={`ratio-trigger-pill ${open ? 'open' : ''}`}
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        title={`所选规格 · ${summary}`}
      >
        <span className="ratio-trigger-stage">
          {!source && config.ratios.length > 0 ? (
            <WireframeBox spec={activeRatioSpec} maxSide={15} active />
          ) : (
            <Maximize2 size={12} color="#a5b4fc" />
          )}
        </span>
        <span className="ratio-trigger-label">{triggerText}</span>
        <ChevronDown size={11} style={{ opacity: 0.7 }} />
      </button>

      {open && (
        <div className="ratio-popover" onClick={e => e.stopPropagation()}>
          {!source && config.ratios.length > 0 && (
            <div className="ratio-section">
              <div className="ratio-section-title">画面比例</div>
              <div className="ratio-grid">
                {config.ratios.map(r => {
                  const selected = r.value === activeRatio
                  return (
                    <button
                      key={r.value}
                      disabled={Boolean(unsupportedTier)}
                      type="button"
                      className={`ratio-card ${selected ? 'selected' : ''}`}
                      onClick={() => commitSelection(r.value, activeTier)}
                    >
                      <span className="ratio-card-stage">
                        <WireframeBox spec={r} maxSide={22} active={selected} />
                      </span>
                      <span className="ratio-card-label">{r.label}</span>
                      {r.hint && <span className="ratio-card-hint">{r.hint}</span>}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {config.tiers.length > 0 && (
            <div className="ratio-section">
              <div className="ratio-section-title">分辨率 / 清晰度档位</div>
              <div className="tier-pill-row">
                {config.tiers.map(t => {
                  const selected = !unsupportedTier && t.value === activeTier
                  return (
                    <button
                      key={t.value}
                      type="button"
                      className={`tier-pill ${selected ? 'selected' : ''}`}
                      onClick={() => commitSelection(config.mode === 'optional-pixels' && (!activeRatio || activeRatio === 'auto') ? '1:1' : activeRatio, t.value)}
                    >
                      {t.label}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          <div className="ratio-popover-footer">
            <div className="ratio-api-preview">
              <span>所选规格</span>
              <strong className="ratio-summary" role={unsupportedTier ? 'alert' : undefined}>{summary}</strong>
              <details className="param-info">
                <summary>查看画幅参数</summary>
                <code>{details}</code>
                {hasExtraDimensions && <div className="ratio-json-note">检测到扩展 JSON 含画幅字段，提交时将校验互斥关系。</div>}
              </details>
            </div>
            {!source && config.note && <div className="ratio-popover-note">{config.note}</div>}
          </div>
        </div>
      )}
    </div>
  )
}
