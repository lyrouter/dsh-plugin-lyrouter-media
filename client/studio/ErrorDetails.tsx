import React from 'react'

export function ErrorDetails({ details, onExpand }: { details?: string; onExpand?: (open: boolean) => void }) {
  if (!details) return null
  return (
    <details
      className="error-details nodrag nopan nowheel"
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onToggle={event => onExpand?.(event.currentTarget.open)}
    >
      <summary>错误详情</summary>
      <code>{details}</code>
    </details>
  )
}
