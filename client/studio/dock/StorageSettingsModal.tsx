import React, { useEffect, useState } from 'react'
import { Check, ExternalLink, FolderOpen, HardDrive, X } from 'lucide-react'
import type { StorageStatusSnapshot } from '../types.js'

interface Props {
  status?: StorageStatusSnapshot
  onSave: (patch: {
    mode: 'workspace' | 'custom'
    customDir?: string
    workspaceSubDir?: string
    separateByType: boolean
  }) => Promise<void>
  onPickFolder: () => Promise<{ cancelled: boolean; path?: string; unsupported?: boolean }>
  onRevealFolder: (dir?: string) => Promise<void>
  onClose: () => void
}

export function StorageSettingsModal({
  status,
  onSave,
  onPickFolder,
  onRevealFolder,
  onClose,
}: Props) {
  const [mode, setMode] = useState<'workspace' | 'custom'>(status?.mode ?? 'workspace')
  const [customDir, setCustomDir] = useState(
    status?.customDir || status?.presets?.[0]?.path || '',
  )
  const [workspaceSubDir, setWorkspaceSubDir] = useState(
    status?.workspaceSubDir || 'outputs/lyrouter',
  )
  const [separateByType, setSeparateByType] = useState(status?.separateByType ?? false)
  const [picking, setPicking] = useState(false)
  const [saving, setSaving] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [errMsg, setErrMsg] = useState<string | undefined>()

  useEffect(() => {
    if (!status) return
    setMode(status.mode)
    if (status.customDir) setCustomDir(status.customDir)
    if (status.workspaceSubDir) setWorkspaceSubDir(status.workspaceSubDir)
    setSeparateByType(status.separateByType)
  }, [status])

  const platform = status?.platform || ''
  const revealLabel =
    platform === 'darwin'
      ? '在访达中打开'
      : platform === 'win32'
        ? '在资源管理器中打开'
        : '打开本地目录'

  const handlePick = async () => {
    setPicking(true)
    setErrMsg(undefined)
    try {
      const res = await onPickFolder()
      if (res.unsupported) {
        setErrMsg('当前系统环境未检测到图形文件夹选择器，请直接手动输入或粘贴本地绝对路径。')
      } else if (!res.cancelled && res.path) {
        setCustomDir(res.path)
        setMode('custom')
      }
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setPicking(false)
    }
  }

  const handleSave = async () => {
    if (mode === 'custom' && !customDir.trim()) {
      setErrMsg('请先选择或输入一个本地文件夹绝对路径。')
      return
    }
    setSaving(true)
    setErrMsg(undefined)
    try {
      await onSave({
        mode,
        customDir: customDir.trim() || undefined,
        workspaceSubDir: workspaceSubDir.trim() || 'outputs/lyrouter',
        separateByType,
      })
      onClose()
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const previewDir =
    mode === 'custom' && customDir.trim()
      ? separateByType
        ? `${customDir.trim()} (/images, /videos)`
        : customDir.trim()
      : status?.effectiveDir || workspaceSubDir

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ width: 'min(540px, 100%)' }} onClick={e => e.stopPropagation()}>
        <div className="modal-title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderOpen size={17} color="#a5b4fc" />
            图片与视频保存目录
          </span>
          <button type="button" className="mini-btn" aria-label="关闭保存目录设置" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        <div className="storage-current-box">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 11.5, color: '#94a3b8', display: 'flex', alignItems: 'center', gap: 5 }}>
              <HardDrive size={12} color="#818cf8" />
              {status?.workspaceFallback ? '工作区不可用，当前保存到系统图片目录' : '当前保存目录'}
            </span>
            <button
              type="button"
              className="mini-btn"
              disabled={revealing}
              onClick={async () => {
                setRevealing(true)
                try {
                  await onRevealFolder(status?.effectiveDir)
                } catch (err) {
                  setErrMsg(err instanceof Error ? err.message : String(err))
                } finally {
                  setRevealing(false)
                }
              }}
            >
              <ExternalLink size={11} />
              {revealing ? '打开中...' : revealLabel}
            </button>
          </div>
          <code className="storage-path-code">{status?.effectiveDir || previewDir}</code>
        </div>

        <div className="storage-mode-grid">
          <button
            type="button"
            className={`storage-mode-card ${mode === 'workspace' ? 'active' : ''}`}
            aria-pressed={mode === 'workspace'}
            onClick={() => setMode('workspace')}
          >
            <div className="storage-mode-head">
              <strong>跟随当前工作区（默认）</strong>
              {mode === 'workspace' && <Check size={13} color="#a5b4fc" />}
            </div>
            <span className="field-desc">
              默认保存在 <code>outputs/lyrouter</code>
            </span>
          </button>

          <button
            type="button"
            className={`storage-mode-card ${mode === 'custom' ? 'active' : ''}`}
            aria-pressed={mode === 'custom'}
            onClick={() => setMode('custom')}
          >
            <div className="storage-mode-head">
              <strong>自定义固定目录</strong>
              {mode === 'custom' && <Check size={13} color="#a5b4fc" />}
            </div>
            <span className="field-desc">
              跨工作区统一归档
            </span>
          </button>
        </div>

        {mode === 'custom' ? (
          <div className="field-card" style={{ gap: 8 }}>
            <div className="field-label">
              <span>自定义文件夹绝对路径</span>
              <span className="field-desc">支持 macOS / Windows / Linux 路径与 ~</span>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              <input
                type="text"
                aria-label="自定义文件夹绝对路径"
                className="field-input"
                style={{ flex: 1, minWidth: 0, height: 33 }}
                placeholder={
                  platform === 'win32'
                    ? '例如 D:\\LYRouter\\Media 或 ~/Pictures/LYRouter'
                    : '例如 ~/Pictures/LYRouter 或 /Users/你的名字/Desktop/LYRouter'
                }
                value={customDir}
                onChange={e => setCustomDir(e.target.value)}
              />
              <button
                type="button"
                className="icon-btn"
                style={{ height: 33, flexShrink: 0 }}
                disabled={picking}
                onClick={() => void handlePick()}
              >
                <FolderOpen size={13} />
                {picking ? '选择中...' : '浏览文件夹'}
              </button>
            </div>
            {status?.presets && status.presets.length > 0 && (
              <div className="storage-preset-row">
                <span style={{ fontSize: 11, color: '#94a3b8' }}>快捷目录：</span>
                {status.presets.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`storage-preset-pill ${customDir === p.path ? 'active' : ''}`}
                    onClick={() => setCustomDir(p.path)}
                    title={p.path}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="field-card">
            <div className="field-label">
              <span>工作区子目录名</span>
              <span className="field-desc">相对当前会话工作区路径</span>
            </div>
            <input
              type="text"
              aria-label="工作区子目录名"
              className="field-input"
              style={{ height: 33 }}
              placeholder="outputs/lyrouter"
              value={workspaceSubDir}
              onChange={e => setWorkspaceSubDir(e.target.value)}
            />
          </div>
        )}

        <label className="storage-checkbox-row">
          <input
            type="checkbox"
            checked={separateByType}
            onChange={e => setSeparateByType(e.target.checked)}
          />
          <span>
            按类型自动分目录存放（图片存入 <code>images/</code>，视频存入 <code>videos/</code>）
          </span>
        </label>

        <div style={{ fontSize: 11.5, color: '#94a3b8', lineHeight: 1.5 }}>
          更改仅影响后续生成的作品和上传的素材。已有文件保留在原目录，仍可预览和引用。
        </div>

        {errMsg && (
          <div style={{ fontSize: 12, color: '#fca5a5', lineHeight: 1.45 }}>{errMsg}</div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
          <button type="button" className="icon-btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="icon-btn primary"
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? '验证并保存中...' : '保存存储设置'}
          </button>
        </div>
      </div>
    </div>
  )
}
