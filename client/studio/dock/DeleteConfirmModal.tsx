import React from 'react'
import { Copy, FolderOpen, Trash2, X } from 'lucide-react'
import type { CanvasNodeData } from '../types.js'

interface Props {
  mode: 'node' | 'clear-board'
  node?: CanvasNodeData
  workspaceOutputDir: string
  onCopyPath: (text: string) => void
  onConfirmRemoveOnly: () => void
  onConfirmDeleteWithFiles?: () => void
  onClose: () => void
}

export function DeleteConfirmModal({
  mode,
  node,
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
            {mode === 'clear-board' ? '清空画布视图确认' : '移除画布节点确认'}
          </span>
          <button type="button" className="mini-btn" onClick={onClose}>
            <X size={13} />
          </button>
        </div>

        {mode === 'clear-board' ? (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            清空画布仅会移除画布上的节点与连线视图，<strong>不会删除本地磁盘文件</strong>。你之前生成的所有图片和视频都保存在以下本地目录中：
          </div>
        ) : files.length > 0 ? (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            该节点对应的文件已保存在本地磁盘（共 {files.length} 个文件），你可以选择仅从画布移除卡片（保留本地文件），或同时删除磁盘文件：
          </div>
        ) : (
          <div style={{ fontSize: 12.5, lineHeight: 1.6, color: '#cbd5e1' }}>
            该草稿/未完成节点尚未在本地生成媒体文件，确认从画布中移除吗？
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
          {mode === 'node' && files.length > 0 && onConfirmDeleteWithFiles && (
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
