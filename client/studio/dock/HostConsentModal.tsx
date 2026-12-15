import React, { useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, ShieldAlert, X } from 'lucide-react'
import type { HostConsentPlanSummary } from '../types.js'

interface Props {
  plan: HostConsentPlanSummary
  onApprove: (planId: string) => Promise<void>
  onCancel: () => Promise<void>
  onSwitchOwnStorage: () => void
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function HostConsentModal({
  plan,
  onApprove,
  onCancel,
  onSwitchOwnStorage,
}: Props) {
  const [checked, setChecked] = useState(false)
  const [expanded, setExpanded] = useState(plan.files.length <= 4)
  const [submitting, setSubmitting] = useState(false)
  const [errMsg, setErrMsg] = useState('')
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    cancelBtnRef.current?.focus()
  }, [])

  const purposeLabel =
    plan.purpose === 'retry-after-direct-rejection'
      ? '上传并重试生成任务'
      : plan.purpose === 'video-generate'
        ? '提交视频生成参考素材'
        : '提交图片编辑参考素材'

  const confirmLabel =
    plan.purpose === 'retry-after-direct-rejection'
      ? '上传并重试生成'
      : '仅本次上传'

  const handleConfirm = async () => {
    if (!checked || submitting) return
    setSubmitting(true)
    setErrMsg('')
    try {
      await onApprove(plan.planId)
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err))
      setSubmitting(false)
    }
  }

  const handleCancel = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      await onCancel()
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={() => void handleCancel()}>
      <div
        className="modal-card"
        style={{ width: 'min(520px, 96vw)' }}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#fbbf24' }}>
            <ShieldAlert size={17} />
            将本次素材上传到 tmpfiles.org？
          </span>
          <button
            type="button"
            className="mini-btn"
            disabled={submitting}
            onClick={() => void handleCancel()}
          >
            <X size={13} />
          </button>
        </div>

        <div
          style={{
            padding: '10px 12px',
            borderRadius: 10,
            background: 'rgba(245, 158, 11, 0.12)',
            border: '1px solid rgba(251, 191, 36, 0.38)',
            color: '#fde68a',
            fontSize: 12.5,
            lineHeight: 1.6,
          }}
        >
          本次将向第三方 <strong>tmpfiles.org</strong> 上传 <strong>{plan.fileCount}</strong>{' '}
          个文件，共 <strong>{formatBytes(plan.totalBytes)}</strong>，并将下载链接提交给模型服务（
          <code>{plan.model}</code>
          ）。链接可能被他人访问，存在数据泄漏风险。请勿上传隐私数据或机密素材。第三方决定文件保留时间，取消后无法撤回已经发出的数据。
          {plan.willSubmitModelTask && (
            <div style={{ marginTop: 4, fontSize: 11.5, color: '#fcd34d' }}>
              提示：确认后将上传上述文件并继续提交模型生成任务，可能产生模型调用费用。
            </div>
          )}
        </div>

        <div
          style={{
            border: '1px solid rgba(148, 163, 184, 0.2)',
            borderRadius: 10,
            padding: '8px 10px',
            background: 'rgba(15, 23, 42, 0.55)',
            fontSize: 12,
            color: '#cbd5e1',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <span>目标服务：tmpfiles.org（第三方）</span>
            <span>用途：{purposeLabel}</span>
          </div>
          <button
            type="button"
            className="mini-btn"
            style={{ marginTop: 6 }}
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            查看本次上传文件清单（{plan.fileCount} 个文件 · 共 {formatBytes(plan.totalBytes)}）
          </button>

          {expanded && (
            <div
              style={{
                marginTop: 8,
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                maxHeight: 160,
                overflowY: 'auto',
              }}
            >
              {plan.files.map((f, idx) => (
                <div
                  key={`${f.slotIndex}-${f.sha256Short}-${idx}`}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '4px 6px',
                    borderRadius: 6,
                    background: 'rgba(30, 41, 59, 0.7)',
                    fontSize: 11.5,
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    <strong>[{f.role}]</strong> {f.fileName}
                  </span>
                  <span style={{ flexShrink: 0, color: '#94a3b8' }}>
                    {f.mimeType} · {formatBytes(f.byteSize)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <label
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            fontSize: 12.5,
            lineHeight: 1.5,
            color: '#e2e8f0',
            cursor: 'pointer',
            userSelect: 'none',
          }}
        >
          <input
            type="checkbox"
            checked={checked}
            disabled={submitting}
            onChange={e => setChecked(e.target.checked)}
            style={{ marginTop: 3 }}
          />
          <span>我已了解风险，确认这些文件不含隐私或机密数据，同意仅本次上传。</span>
        </label>

        {errMsg && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#f87171', fontSize: 12 }}>
            <AlertTriangle size={13} style={{ flexShrink: 0 }} />
            <span>{errMsg}</span>
          </div>
        )}

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            flexWrap: 'wrap',
            marginTop: 4,
          }}
        >
          <button
            type="button"
            className="icon-btn"
            disabled={submitting}
            onClick={onSwitchOwnStorage}
          >
            改用自有存储
          </button>

          <div style={{ display: 'flex', gap: 8 }}>
            <button
              ref={cancelBtnRef}
              type="button"
              className="icon-btn"
              disabled={submitting}
              onClick={() => void handleCancel()}
            >
              取消
            </button>
            <button
              type="button"
              className="icon-btn primary"
              disabled={!checked || submitting}
              onClick={() => void handleConfirm()}
            >
              {submitting ? '正在上传...' : confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
