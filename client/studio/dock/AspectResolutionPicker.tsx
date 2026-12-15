import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Maximize2 } from 'lucide-react'
import type { ModelDimensionConfig, RatioOptionSpec } from '../types.js'

interface Props {
  config: ModelDimensionConfig
  paramValues: Record<string, unknown>
  onApplyDimensionParams: (patch: Record<string, unknown>) => void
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

function computeApiPreviewPatch(
  config: ModelDimensionConfig,
  ratio: string | undefined,
  tier: string | undefined,
): { size?: string; aspect_ratio?: string; area?: string; ratio?: string } {
  const effRatio = ratio || config.defaultRatio
  const effTier = tier || config.defaultTier
  const isAutoRatio = !effRatio || effRatio === 'auto' || effRatio === 'adaptive'

  switch (config.mode) {
    case 'size-tier-only':
      return { size: effTier }
    case 'size-pixels-only': {
      const targetRatio = isAutoRatio ? config.defaultRatio || '1:1' : effRatio
      const targetTier = effTier || config.defaultTier || Object.keys(config.pixelMap ?? {})[0] || ''
      const mapped = config.pixelMap?.[targetTier]?.[targetRatio]
      return { size: mapped || targetTier }
    }
    case 'size-pixels-or-tier': {
      if (isAutoRatio) return { size: effTier }
      const targetTier = effTier || config.defaultTier || Object.keys(config.pixelMap ?? {})[0] || ''
      const mapped = config.pixelMap?.[targetTier]?.[effRatio!]
      return { size: mapped || effTier }
    }
    case 'aspect-ratio-and-size':
      return {
        ...(isAutoRatio ? {} : { aspect_ratio: effRatio }),
        ...(effTier ? { size: effTier } : {}),
      }
    case 'aspect-ratio-and-area':
      return {
        aspect_ratio: effRatio || 'auto',
        area: effTier || '4K',
      }
    case 'ratio-and-size':
      return {
        ratio: effRatio || 'adaptive',
        ...(effTier ? { size: effTier } : {}),
      }
  }
}

function inferSelectedFromParams(
  config: ModelDimensionConfig,
  paramValues: Record<string, unknown>,
): { ratio?: string; tier?: string } {
  const uiRatio = typeof paramValues._uiRatio === 'string' ? paramValues._uiRatio : undefined
  const uiTier = typeof paramValues._uiTier === 'string' ? paramValues._uiTier : undefined

  const validRatioSet = new Set(config.ratios.map(r => r.value))
  const validTierSet = new Set(config.tiers.map(t => t.value))

  let ratio = uiRatio && validRatioSet.has(uiRatio) ? uiRatio : undefined
  let tier = uiTier && validTierSet.has(uiTier) ? uiTier : undefined

  const rawRatio =
    typeof paramValues.aspect_ratio === 'string'
      ? paramValues.aspect_ratio
      : typeof paramValues.ratio === 'string'
        ? paramValues.ratio
        : undefined
  const rawArea = typeof paramValues.area === 'string' ? paramValues.area : undefined
  const rawSize = typeof paramValues.size === 'string' ? paramValues.size : undefined

  if (!ratio && rawRatio && validRatioSet.has(rawRatio)) {
    ratio = rawRatio
  }
  if (!tier && rawArea && validTierSet.has(rawArea)) {
    tier = rawArea
  }
  if (!tier && rawSize && validTierSet.has(rawSize)) {
    tier = rawSize
  }

  // Reverse-lookup pixel `size` in pixelMap if needed
  if ((!ratio || !tier) && rawSize && config.pixelMap) {
    for (const [tKey, rMap] of Object.entries(config.pixelMap)) {
      for (const [rKey, px] of Object.entries(rMap)) {
        if (px.toLowerCase() === rawSize.toLowerCase()) {
          if (!tier && validTierSet.has(tKey)) tier = tKey
          if (!ratio && validRatioSet.has(rKey)) ratio = rKey
        }
      }
    }
  }

  return {
    ratio: ratio ?? config.defaultRatio,
    tier: tier ?? config.defaultTier,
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

export function AspectResolutionPicker({ config, paramValues, onApplyDimensionParams }: Props) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)

  const { ratio: activeRatio, tier: activeTier } = useMemo(
    () => inferSelectedFromParams(config, paramValues),
    [config, paramValues],
  )

  const activeRatioSpec = useMemo(
    () => config.ratios.find(r => r.value === activeRatio),
    [config.ratios, activeRatio],
  )
  const activeTierSpec = useMemo(
    () => config.tiers.find(t => t.value === activeTier),
    [config.tiers, activeTier],
  )

  const apiPreview = useMemo(
    () => computeApiPreviewPatch(config, activeRatio, activeTier),
    [config, activeRatio, activeTier],
  )

  useEffect(() => {
    if (!open) return
    const handleOutside = (ev: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(ev.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [open])

  const commitSelection = (nextRatio: string | undefined, nextTier: string | undefined) => {
    const apiPatch = computeApiPreviewPatch(config, nextRatio, nextTier)
    onApplyDimensionParams({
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
    const parts: string[] = []
    if (config.ratios.length > 0 && activeRatioSpec) {
      parts.push(activeRatioSpec.label)
    }
    if (config.tiers.length > 0 && activeTierSpec) {
      const shortTier = activeTierSpec.label.split(' ')[0] || activeTierSpec.value
      parts.push(shortTier)
    }
    return parts.join(' · ') || '画幅规格'
  }, [activeRatioSpec, activeTierSpec, config.ratios.length, config.tiers.length])

  const previewSummary = useMemo(() => {
    const entries = Object.entries(apiPreview).filter(([, v]) => v !== undefined && v !== '')
    if (entries.length === 0) return '使用模型默认规格'
    return entries.map(([k, v]) => `${k}="${v}"`).join(' · ')
  }, [apiPreview])

  return (
    <div ref={rootRef} className="ratio-picker-root">
      <button
        type="button"
        className={`ratio-trigger-pill ${open ? 'open' : ''}`}
        onClick={() => setOpen(v => !v)}
        title={`点击直观选择画面比例与清晰度档位（当前提交: ${previewSummary}）`}
      >
        <span className="ratio-trigger-stage">
          {config.ratios.length > 0 ? (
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
          {config.ratios.length > 0 && (
            <div className="ratio-section">
              <div className="ratio-section-title">画面比例</div>
              <div className="ratio-grid">
                {config.ratios.map(r => {
                  const selected = r.value === activeRatio
                  return (
                    <button
                      key={r.value}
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
                  const selected = t.value === activeTier
                  return (
                    <button
                      key={t.value}
                      type="button"
                      className={`tier-pill ${selected ? 'selected' : ''}`}
                      onClick={() => commitSelection(activeRatio, t.value)}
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
              <span style={{ opacity: 0.65 }}>API 提交：</span>
              <code>{previewSummary}</code>
            </div>
            {config.note && <div className="ratio-popover-note">{config.note}</div>}
          </div>
        </div>
      )}
    </div>
  )
}
