import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  Maximize2,
  Minimize2,
  RotateCcw,
  Star,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { mediaFileUrl } from '../api.js'
import type { CanvasNodeData } from '../types.js'

interface ImageLightboxModalProps {
  node: CanvasNodeData
  initialIndex?: number
  onClose: () => void
  onSelectGridImage?: (nodeId: string, index: number) => void
  onCopyPrompt?: (prompt: string) => void
}

const MIN_ZOOM = 0.5
const MAX_ZOOM = 6

export function ImageLightboxModal({
  node,
  initialIndex = 0,
  onClose,
  onSelectGridImage,
  onCopyPrompt,
}: ImageLightboxModalProps) {
  const allFiles =
    node.filePaths && node.filePaths.length > 0
      ? node.filePaths
      : node.filePath
        ? [node.filePath]
        : []

  const clampIdx = (idx: number) =>
    Math.min(Math.max(idx, 0), Math.max(0, allFiles.length - 1))

  const [currentIndex, setCurrentIndex] = useState(() => clampIdx(initialIndex))
  const [zoom, setZoom] = useState(1)
  const [isActualPixelMode, setIsActualPixelMode] = useState(false)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const [copied, setCopied] = useState(false)
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const imgRef = useRef<HTMLImageElement | null>(null)
  const dragStartRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(
    null,
  )

  const activePath = allFiles[currentIndex]
  const activeUrl = mediaFileUrl(activePath)
  const isChosenOutput = currentIndex === (node.selectedIndex ?? 0)

  const resetView = useCallback(() => {
    setZoom(1)
    setIsActualPixelMode(false)
    setPan({ x: 0, y: 0 })
  }, [])

  const goPrev = useCallback(() => {
    if (allFiles.length <= 1) return
    setCurrentIndex(prev => (prev - 1 + allFiles.length) % allFiles.length)
    setNaturalSize(null)
    resetView()
  }, [allFiles.length, resetView])

  const goNext = useCallback(() => {
    if (allFiles.length <= 1) return
    setCurrentIndex(prev => (prev + 1) % allFiles.length)
    setNaturalSize(null)
    resetView()
  }, [allFiles.length, resetView])

  const adjustZoom = useCallback((delta: number) => {
    setIsActualPixelMode(false)
    setZoom(prev => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((prev + delta).toFixed(2))))
      if (next <= 1) setPan({ x: 0, y: 0 })
      return next
    })
  }, [])

  const toggleActualPixels = useCallback(() => {
    if (isActualPixelMode) {
      resetView()
      return
    }
    const imgEl = imgRef.current
    if (imgEl && naturalSize && imgEl.clientWidth > 0) {
      // Base rendered width at zoom=1 is clientWidth; keep full float precision for exact 1:1 CSS pixels
      const ratio = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, naturalSize.w / imgEl.clientWidth))
      setZoom(ratio)
      setIsActualPixelMode(true)
      setPan({ x: 0, y: 0 })
    } else {
      setZoom(2)
      setIsActualPixelMode(true)
    }
  }, [isActualPixelMode, naturalSize, resetView])

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        onClose()
        return
      }
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault()
        goPrev()
        return
      }
      if (ev.key === 'ArrowRight') {
        ev.preventDefault()
        goNext()
        return
      }
      if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault()
        adjustZoom(0.25)
        return
      }
      if (ev.key === '-') {
        ev.preventDefault()
        adjustZoom(-0.25)
        return
      }
      if (ev.key === '0') {
        ev.preventDefault()
        resetView()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [adjustZoom, goNext, goPrev, onClose, resetView])

  const shortModel = node.model.includes('/') ? node.model.split('/').slice(1).join('/') : node.model
  const specSummary = [
    naturalSize ? `${naturalSize.w}×${naturalSize.h}` : undefined,
    node.params.aspect_ratio || node.params.ratio,
    node.params.size,
    node.params.quality ? `Q:${String(node.params.quality)}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  const handleCopy = () => {
    if (!node.prompt) return
    onCopyPrompt?.(node.prompt)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div
      className="lightbox-backdrop"
      onClick={onClose}
      onWheel={e => {
        e.preventDefault()
        e.stopPropagation()
        adjustZoom(e.deltaY < 0 ? 0.2 : -0.2)
      }}
    >
      {/* Top Toolbar */}
      <div className="lightbox-topbar" onClick={e => e.stopPropagation()}>
        <div className="lightbox-meta">
          <span className="badge image">{shortModel}</span>
          {allFiles.length > 1 && (
            <span className="badge meta">
              子图 #{currentIndex + 1} / {allFiles.length}
            </span>
          )}
          {specSummary && <span className="badge meta">{specSummary}</span>}
        </div>

        <div className="lightbox-controls">
          {allFiles.length > 1 && onSelectGridImage && (
            <button
              type="button"
              className={`mini-btn ${isChosenOutput ? 'amber' : ''}`}
              title="将该子图设为向右连线引用的主输出图"
              onClick={() => onSelectGridImage(node.id, currentIndex)}
            >
              <Star size={12} />
              {isChosenOutput ? '当前连线主图' : '设为连线主图'}
            </button>
          )}

          <button
            type="button"
            className="mini-btn"
            title="缩小 (-)"
            onClick={() => adjustZoom(-0.25)}
          >
            <ZoomOut size={13} />
          </button>
          <button
            type="button"
            className="mini-btn"
            title="点击重置为适应屏幕 (快捷键 0)"
            onClick={resetView}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            className="mini-btn"
            title="放大 (+)"
            onClick={() => adjustZoom(0.25)}
          >
            <ZoomIn size={13} />
          </button>
          <button
            type="button"
            className="mini-btn"
            title={isActualPixelMode ? '恢复适应窗口大小' : '按 1:1 原始像素查看细节'}
            onClick={toggleActualPixels}
          >
            {isActualPixelMode ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            {isActualPixelMode ? '适应窗口' : '1:1 原尺寸'}
          </button>
          {zoom !== 1 && (
            <button type="button" className="mini-btn" title="复位视图" onClick={resetView}>
              <RotateCcw size={12} />
            </button>
          )}
          {activeUrl && (
            <a
              className="mini-btn"
              href={activeUrl}
              download
              style={{ textDecoration: 'none' }}
              title="下载高清原图到本地"
            >
              <Download size={12} /> 下载原图
            </a>
          )}
          <button
            type="button"
            className="mini-btn lightbox-close-btn"
            title="关闭大图预览 (Esc)"
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Center Stage */}
      <div
        ref={stageRef}
        className={`lightbox-stage ${zoom > 1 ? (dragging ? 'grabbing' : 'grab') : ''}`}
        onMouseDown={e => {
          if (zoom <= 1) return
          e.preventDefault()
          e.stopPropagation()
          setDragging(true)
          dragStartRef.current = {
            startX: e.clientX,
            startY: e.clientY,
            origX: pan.x,
            origY: pan.y,
          }
        }}
        onMouseMove={e => {
          if (!dragging || !dragStartRef.current) return
          const dx = e.clientX - dragStartRef.current.startX
          const dy = e.clientY - dragStartRef.current.startY
          setPan({
            x: dragStartRef.current.origX + dx,
            y: dragStartRef.current.origY + dy,
          })
        }}
        onMouseUp={() => {
          setDragging(false)
          dragStartRef.current = null
        }}
        onMouseLeave={() => {
          setDragging(false)
          dragStartRef.current = null
        }}
      >
        {allFiles.length > 1 && (
          <button
            type="button"
            className="lightbox-nav-arrow left"
            title="上一张 (←)"
            onClick={e => {
              e.stopPropagation()
              goPrev()
            }}
          >
            <ChevronLeft size={22} />
          </button>
        )}

        {activeUrl && (
          <img
            ref={imgRef}
            src={activeUrl}
            alt={node.prompt || '高清大图预览'}
            className="lightbox-img"
            draggable={false}
            onClick={e => e.stopPropagation()}
            onDoubleClick={e => {
              e.stopPropagation()
              toggleActualPixels()
            }}
            onLoad={e => {
              const el = e.currentTarget
              if (el.naturalWidth && el.naturalHeight) {
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight })
              }
            }}
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
              transition: dragging ? 'none' : 'transform 0.14s ease-out',
            }}
          />
        )}

        {allFiles.length > 1 && (
          <button
            type="button"
            className="lightbox-nav-arrow right"
            title="下一张 (→)"
            onClick={e => {
              e.stopPropagation()
              goNext()
            }}
          >
            <ChevronRight size={22} />
          </button>
        )}
      </div>

      {/* Bottom Prompt & Multi-Image Thumbnails */}
      <div className="lightbox-bottombar" onClick={e => e.stopPropagation()}>
        {allFiles.length > 1 && (
          <div className="lightbox-thumbs">
            {allFiles.map((fp, idx) => (
              <button
                key={`${fp}-${idx}`}
                type="button"
                className={`lightbox-thumb-item ${idx === currentIndex ? 'active' : ''}`}
                onClick={() => {
                  setCurrentIndex(idx)
                  setNaturalSize(null)
                  resetView()
                }}
              >
                <img src={mediaFileUrl(fp)} alt={`#${idx + 1}`} draggable={false} />
                <span>#{idx + 1}</span>
              </button>
            ))}
          </div>
        )}

        {node.prompt && (
          <div className="lightbox-prompt-row">
            <div className="lightbox-prompt-text" title={node.prompt}>
              {node.prompt}
            </div>
            <button
              type="button"
              className="mini-btn"
              onClick={handleCopy}
              title="复制提示词"
            >
              {copied ? <Check size={11} color="#34d399" /> : <Copy size={11} />}
              {copied ? '已复制' : '复制提示词'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
