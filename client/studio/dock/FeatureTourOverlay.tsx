import React, { useEffect, useLayoutEffect, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  FolderOpen,
  MousePointerClick,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react'

interface Props {
  onClose: () => void
}

interface TourStepSpec {
  selector?: string
  badge: string
  title: string
  icon: React.ReactNode
  points: string[]
  cardPlacement: 'below-top' | 'above-bottom' | 'center'
}

const TOUR_STEPS: TourStepSpec[] = [
  {
    selector: '[data-tour="topbar"]',
    badge: '第 1 / 4 步',
    title: '熟悉顶部工具',
    icon: <FolderOpen size={16} color="#a5b4fc" />,
    cardPlacement: 'below-top',
    points: [
      '在顶部配置密钥、素材托管和保存目录。',
      '也可以上传素材、整理排版或切换全屏。',
    ],
  },
  {
    selector: '[data-tour="dock"]',
    badge: '第 2 / 4 步',
    title: '开始创作',
    icon: <Wand2 size={16} color="#38bdf8" />,
    cardPlacement: 'above-bottom',
    points: [
      '在 DeepSeek 对话里说出需求，生成的图片和视频会同步到画布。',
      '在画布上可以自选模型和画幅，输入 @ 引用素材并自动连线。',
    ],
  },
  {
    selector: '[data-tour="enhance"]',
    badge: '第 3 / 4 步',
    title: '润色或看图写词',
    icon: <Sparkles size={16} color="#c084fc" />,
    cardPlacement: 'above-bottom',
    points: [
      '写下想法后点「AI 润色」。连入参考素材后留空，可用「看图写词」。',
      '点箭头选择方向和模型，润色后可还原。',
    ],
  },
  {
    badge: '第 4 / 4 步',
    title: '从已有作品继续创作',
    icon: <MousePointerClick size={16} color="#34d399" />,
    cardPlacement: 'center',
    points: [
      '点卡片上的 + 查看可用操作，也可拖线引用。',
      '双击空白处新建卡片，右键可选择创作类型或上传素材。',
    ],
  },
]

export function FeatureTourOverlay({ onClose }: Props) {
  const [stepIdx, setStepIdx] = useState(0)
  const [spotRect, setSpotRect] = useState<{
    top: number
    left: number
    width: number
    height: number
  } | null>(null)

  const step = TOUR_STEPS[stepIdx]!
  const isLast = stepIdx === TOUR_STEPS.length - 1

  useLayoutEffect(() => {
    const updateRect = () => {
      if (!step.selector) {
        setSpotRect(null)
        return
      }
      const el = document.querySelector(step.selector) as HTMLElement | null
      if (!el) {
        setSpotRect(null)
        return
      }
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) {
        setSpotRect(null)
        return
      }
      const pad = 6
      setSpotRect({
        top: Math.max(4, r.top - pad),
        left: Math.max(4, r.left - pad),
        width: Math.min(window.innerWidth - 8, r.width + pad * 2),
        height: Math.min(window.innerHeight - 8, r.height + pad * 2),
      })
    }

    updateRect()
    const target = step.selector && document.querySelector(step.selector)
    const observer = new ResizeObserver(updateRect)
    if (target) observer.observe(target)
    window.addEventListener('resize', updateRect)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', updateRect)
    }
  }, [step.selector, stepIdx])

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onClose()
      } else if (ev.key === 'ArrowRight' || (ev.key === 'Enter' && !(ev.target instanceof HTMLButtonElement))) {
        ev.preventDefault()
        if (isLast) onClose()
        else setStepIdx(i => Math.min(TOUR_STEPS.length - 1, i + 1))
      } else if (ev.key === 'ArrowLeft') {
        setStepIdx(i => Math.max(0, i - 1))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isLast, onClose])

  // The toolbar wraps on small screens. The dock can grow with the draft text.
  const anchorOffset = spotRect && (step.cardPlacement === 'below-top'
    ? spotRect.top + spotRect.height + 10
    : window.innerHeight - spotRect.top + 10)
  return (
    <div className="tour-overlay" onClick={onClose}>
      {spotRect && (
        <div
          className="tour-spotlight"
          style={{
            top: spotRect.top,
            left: spotRect.left,
            width: spotRect.width,
            height: spotRect.height,
          }}
        />
      )}

      <div
        className={`tour-card placement-${step.cardPlacement}`}
        style={anchorOffset ? {
          [step.cardPlacement === 'below-top' ? 'top' : 'bottom']: anchorOffset,
          maxHeight: `calc(100vh - ${anchorOffset + 10}px)`,
          overflowY: 'auto',
        } : undefined}
        onClick={e => e.stopPropagation()}
      >
        <div className="tour-card-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span className="tour-icon-box">{step.icon}</span>
            <span className="tour-step-badge">{step.badge}</span>
          </div>
          <button type="button" className="mini-btn" onClick={onClose} title="关闭指引 (Esc)">
            <X size={13} />
          </button>
        </div>

        <h3 className="tour-card-title">{step.title}</h3>

        <ul className="tour-points">
          {step.points.map((pt, idx) => (
            <li key={idx}>{pt}</li>
          ))}
        </ul>

        <div className="tour-card-footer">
          <div className="tour-dots">
            {TOUR_STEPS.map((_, idx) => (
              <button
                key={idx}
                type="button"
                className={`tour-dot ${idx === stepIdx ? 'active' : ''}`}
                onClick={() => setStepIdx(idx)}
                aria-label={`跳转到第 ${idx + 1} 步`}
              />
            ))}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <button type="button" className="mini-btn" onClick={onClose}>
              跳过
            </button>
            {stepIdx > 0 && (
              <button
                type="button"
                className="icon-btn"
                style={{ height: 30, padding: '0 10px' }}
                onClick={() => setStepIdx(i => Math.max(0, i - 1))}
              >
                <ChevronLeft size={13} /> 上一步
              </button>
            )}
            <button
              type="button"
              autoFocus
              className="icon-btn primary"
              style={{ height: 30, padding: '0 12px' }}
              onClick={() => {
                if (isLast) onClose()
                else setStepIdx(i => i + 1)
              }}
            >
              {isLast ? '开始创作' : '下一步'}
              {!isLast && <ChevronRight size={13} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
