/** Scroll just the suggestions, keeping the prompt caret and canvas stationary. */
export function revealMention(list: HTMLElement, index: number): void {
  const row = list.children[index]
  if (!row || !list.clientHeight) return
  const bounds = list.getBoundingClientRect()
  const item = row.getBoundingClientRect()
  const padding = Math.max(0, Math.min(5, (list.clientHeight - item.height) / 2))
  const top = bounds.top + list.clientTop
  const above = item.top - top - padding
  const below = item.bottom - (top + list.clientHeight) + padding
  if (above < 0) list.scrollTop += Math.floor(above)
  else if (below > 0) list.scrollTop += Math.ceil(below)
}

/** Leave native horizontal gestures and zoom alone. Convert a mouse wheel to horizontal movement. */
export function scrollAssetWheel(strip: HTMLElement, event: WheelEvent): void {
  if (event.ctrlKey || event.metaKey || event.defaultPrevented ||
      Math.abs(event.deltaX) >= Math.abs(event.deltaY) || strip.scrollWidth <= strip.clientWidth) return
  const scale = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? strip.clientWidth : 1
  event.preventDefault()
  event.stopPropagation()
  strip.scrollLeft += event.deltaY * scale
}
