import React, { useEffect, useState } from 'react'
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
    badge: '第 1 / 4 步 · 顶部状态与快捷工具',
    title: '随时管理密钥、图床、存储目录与画布布局',
    icon: <FolderOpen size={16} color="#a5b4fc" />,
    cardPlacement: 'below-top',
    points: [
      '左侧三个状态胶囊均可点击：随时更换 LYRouter API Key、配置参考图公网图床、或自定义图片与视频的本地保存文件夹。',
      '右侧工具栏支持一键新建生图/生视频卡片、上传本地素材、按连线流自动整理排版、适应画布居中与一键全屏（悬停任意图标即显示说明）。',
    ],
  },
  {
    selector: '[data-tour="dock"]',
    badge: '第 2 / 4 步 · 底部创作台与 @ 素材指代',
    title: '直观画幅选择、有声视频开关与 @ 小图精准引用',
    icon: <Wand2 size={16} color="#38bdf8" />,
    cardPlacement: 'above-bottom',
    points: [
      '未选中卡片时可直接「独立生图」或「独立生视频」；点击比例胶囊可通过等比例小方框直观切换 16:9 / 9:16 / 2K / 8K 等参数，生视频支持一键开关原生音效。',
      '在输入框写描述时，随时敲 @ 即可弹出画布素材缩略图（如“把 @图1 的主角放进 @图2 的场景中”），点选还会自动连好参考线！',
    ],
  },
  {
    selector: '[data-tour="enhance"]',
    badge: '第 3 / 4 步 · ✨ AI 看图 / 看片提示词润色',
    title: '几个词也能扩写成电影级光影与分镜提示词',
    icon: <Sparkles size={16} color="#c084fc" />,
    cardPlacement: 'above-bottom',
    points: [
      '只需输入简短想法，点击「✨ AI 提示词润色」，系统会调用支持视觉理解的多模态大模型自动丰富构图、光影与运镜细节。',
      '当节点已连入参考图片或参考视频时，哪怕输入框完全留空，也能直接「AI 看图/看片写词」，不满意可一键还原原词。',
    ],
  },
  {
    badge: '第 4 / 4 步 · 连线衍生与空白处右键',
    title: '单击 (+) 衍生下一镜，空白处右键原地新建',
    icon: <MousePointerClick size={16} color="#34d399" />,
    cardPlacement: 'center',
    points: [
      '单击或拖拽任意图片/视频卡片右侧的 (+) 圆点，即可将它作为「改图源图」「视频首帧/尾帧」或「参考视频」新建下游创作节点；按住 Shift 框选多张卡片还能批量连线。',
      '在画布空白区域点击鼠标右键（或双击空白处），即可直接在鼠标位置新建生图、新建生视频或上传本地素材。',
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

  useEffect(() => {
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
    window.addEventListener('resize', updateRect)
    return () => window.removeEventListener('resize', updateRect)
  }, [step.selector, stepIdx])

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        onClose()
      } else if (ev.key === 'ArrowRight' || ev.key === 'Enter') {
        if (isLast) onClose()
        else setStepIdx(i => Math.min(TOUR_STEPS.length - 1, i + 1))
      } else if (ev.key === 'ArrowLeft') {
        setStepIdx(i => Math.max(0, i - 1))
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isLast, onClose])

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
