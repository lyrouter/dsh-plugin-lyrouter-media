import React from 'react'
import { Copy, FolderOpen, Trash2, X } from 'lucide-react'
import type { CanvasNodeData } from '../types.js'

interface Props {
  mode: 'node' | 'clear-board'
  node?: CanvasNodeData
  affectedCount?: number
  workspaceOutputDir: string
  onCopyPath: (text: string) => void
  onConfirmRemoveOnly: () => void
  onConfirmDeleteWithFiles?: () => void
  onClose: () => void
}

export function DeleteConfirmModal({
  mode,
  node,
  affectedCount = 0,
  workspaceOutputDir,
  onCopyPath,
  onConfirmRemoveOnly,
  onConfirmDeleteWithFiles,
  onClose,
}: Props) {
  const files =
    mode === 'node' && node
      ? node.filePaths && node.filePaths.length > 0
        ? node.filePaths
        : node.filePath
          ? [node.filePath]
          : []
      : []

  const pathDisplay = mode === 'clear-board' ? workspaceOutputDir : files.join('\n')

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" style={{ width: 'min(500px, 100%)' }} onClick={e => e.stopPropagation()}>
        <div className="modal-title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <FolderOpen size={17} color="#f59e0b" />
            {mode === 'clear-board' ? '确认清空画布？' : '确认移除卡片？'}
          </span>
          <button type="button" className="mini-btn" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        {mode === 'clear-board' ? (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            将移除所有卡片和连线，<strong>不会删除本地磁盘文件</strong>。当前保存目录如下。
          </div>
        ) : files.length > 0 ? (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            {node?.kind === 'audio' ? (
              <>
                移除卡片会保留原始音频和已生成的作品。
                {affectedCount > 0 ? <strong>该音频仍被 {affectedCount} 张卡片引用。移除后，重新生成前需补充音频。</strong>
                  : '如同时删除本地文件，仅删除插件导入的未使用副本。'}
              </>
            ) : '这张卡片有 ' + files.length + ' 个本地文件。仅从画布移除会保留文件，也可选择同时删除以下文件。'}
          </div>
        ) : (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            这张卡片尚未生成本地媒体文件。
          </div>
        )}

        {pathDisplay && (
          <div className="field-card" style={{ gap: 8 }}>
            <div className="field-label">
              <span>{mode === 'clear-board' ? '本地保存目录' : '本地文件保存路径'}</span>
              <button
                type="button"
                className="mini-btn"
                onClick={() => onCopyPath(pathDisplay)}
              >
                <Copy size={11} /> 复制路径
              </button>
            </div>
            <pre
              style={{
                margin: 0,
                fontSize: 11.5,
                lineHeight: 1.5,
                color: '#a5b4fc',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
                maxHeight: 120,
                overflowY: 'auto',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              }}
            >
              {pathDisplay}
            </pre>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 8, marginTop: 4 }}>
          <button type="button" className="icon-btn" onClick={onClose}>
            取消
          </button>
          {mode === 'node' && files.length > 0 && !affectedCount && onConfirmDeleteWithFiles && (
            <button
              type="button"
              className="icon-btn danger"
              onClick={onConfirmDeleteWithFiles}
            >
              <Trash2 size={13} /> 同时删除本地文件
            </button>
          )}
          <button type="button" className="icon-btn primary" onClick={onConfirmRemoveOnly}>
            {mode === 'clear-board'
              ? '确认清空画布（保留文件）'
              : files.length > 0
                ? '仅从画布移除（保留文件）'
                : '确认移除'}
          </button>
        </div>
      </div>
    </div>
  )
}
