import React, { useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { scrollAssetWheel } from './picker-scroll.js'

export function AssetStrip({ children }: { children: React.ReactElement[] }) {
  const stripRef = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; left: number } | null>(null)
  const dragged = useRef(false)
  const [edges, setEdges] = useState({ overflow: false, left: false, right: false })

  useLayoutEffect(() => {
    const strip = stripRef.current!
    const container = strip.parentElement!
    const update = () => {
      // Measure against the full width so the arrows cannot cause their own overflow.
      const overflow = strip.scrollWidth > container.clientWidth
      const left = strip.scrollLeft > 0.5
      const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 0.5
      setEdges(prev => prev.overflow === overflow && prev.left === left && prev.right === right
        ? prev : { overflow, left, right })
    }
    const wheel = (event: WheelEvent) => scrollAssetWheel(strip, event)
    const resize = new ResizeObserver(update)
    resize.observe(container)
    resize.observe(strip)
    strip.addEventListener('scroll', update)
    strip.addEventListener('wheel', wheel, { passive: false })
    update()
    return () => {
      resize.disconnect()
      strip.removeEventListener('scroll', update)
      strip.removeEventListener('wheel', wheel)
    }
  }, [children.length])

  function page(direction: 1 | -1) {
    const strip = stripRef.current!
    // Keep some overlap so even partially visible thumbnails become easy to click.
    const step = Math.max(strip.clientWidth * 0.6, strip.clientWidth - 100)
    strip.scrollBy({ left: direction * step, behavior: 'smooth' })
  }

  return (
    <div className="asset-strip">
      {edges.overflow && (
        <button type="button" className="asset-page" aria-label="上一页素材"
          disabled={!edges.left} onClick={() => page(-1)}><ChevronLeft size={16} /></button>
      )}
      <div
        ref={stripRef}
        className="asset-strip-items"
        role="group"
        aria-label="画布参考素材"
        onPointerDown={e => {
          dragged.current = false
          if (!edges.overflow || e.pointerType !== 'mouse' || e.button !== 0) return
          drag.current = { id: e.pointerId, x: e.clientX, left: e.currentTarget.scrollLeft }
          // Keep a normal click targeted at the thumbnail, even when pressing on the image.
          const tile = (e.target as Element).closest('button') ?? e.currentTarget
          tile.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => {
          const start = drag.current
          if (!start || start.id !== e.pointerId) return
          const delta = start.x - e.clientX
          if (!dragged.current && Math.abs(delta) < 5) return
          dragged.current = true
          e.currentTarget.scrollLeft = start.left + delta
        }}
        onLostPointerCapture={() => { drag.current = null }}
        onClickCapture={e => {
          if (dragged.current && e.detail !== 0) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
        onKeyDown={e => {
          if (!(e.target instanceof HTMLButtonElement) || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return
          e.preventDefault()
          e.stopPropagation()
          const next = e.key === 'ArrowLeft' ? e.target.previousElementSibling : e.target.nextElementSibling
          if (next instanceof HTMLButtonElement) next.focus()
        }}
      >
        {children}
      </div>
      {edges.overflow && (
        <button type="button" className="asset-page" aria-label="下一页素材"
          disabled={!edges.right} onClick={() => page(1)}><ChevronRight size={16} /></button>
      )}
    </div>
  )
}
