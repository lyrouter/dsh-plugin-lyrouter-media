import React, { useEffect, useRef, useState } from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import {
  AlertTriangle,
  Camera,
  Copy,
  Download,
  Film,
  Image as ImageIcon,
  Loader2,
  Maximize2,
  Settings,
  Sparkles,
  Star,
  Trash2,
  Wand2,
  X,
  Zap,
} from 'lucide-react'
import { mediaFileUrl } from '../api.js'
import type { CanvasNodeData } from '../types.js'

export interface MediaCardHandlers {
  onSpawnDownstream: (sourceNode: CanvasNodeData, targetKind: 'image' | 'video') => void
  onOpenSpawnMenu: (sourceNode: CanvasNodeData, clientX: number, clientY: number) => void
  onSelectGridImage: (nodeId: string, index: number) => void
  onCaptureVideoFrame: (node: CanvasNodeData, dataUri: string) => void
  onCopyPathForAgent: (node: CanvasNodeData) => void
  onCancel: (nodeId: string) => void
  onDelete: (nodeId: string) => void
  onOpenImageHostForNode: (node: CanvasNodeData) => void
  onRetryWithFreeTempHost: (node: CanvasNodeData) => void
  onRetryVideoDownload: (node: CanvasNodeData) => void
  onPreviewImage: (node: CanvasNodeData, index?: number) => void
}

export interface MediaFlowNodeData extends Record<string, unknown> {
  item: CanvasNodeData
  isLinkTargetMode: boolean
  handlers: MediaCardHandlers
}

function formatDurationText(ms?: number): string {
  if (!ms) return ''
  const totalSec = Math.round(ms / 1000)
  if (totalSec >= 60) {
    return `${Math.floor(totalSec / 60)}分${String(totalSec % 60).padStart(2, '0')}秒`
  }
  return `${(ms / 1000).toFixed(1)}秒`
}

function formatBytes(bytes?: number): string {
  if (!bytes) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

export function MediaCardNode({ data, selected }: NodeProps) {
  const { item, isLinkTargetMode, handlers } = data as MediaFlowNodeData
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [liveSec, setLiveSec] = useState(0)

  useEffect(() => {
    if (item.status !== 'pending' && item.status !== 'running') return
    const update = () => setLiveSec(Math.max(0, (Date.now() - item.createdAt) / 1000))
    update()
    const timer = setInterval(update, 500)
    return () => clearInterval(timer)
  }, [item.status, item.createdAt])

  const allFiles =
    item.filePaths && item.filePaths.length > 0
      ? item.filePaths
      : item.filePath
        ? [item.filePath]
        : []
  const activeIdx = Math.min(Math.max(item.selectedIndex ?? 0, 0), Math.max(0, allFiles.length - 1))
  const activeFileUrl = mediaFileUrl(allFiles[activeIdx])

  const shortModel = item.model.includes('/') ? item.model.split('/').slice(1).join('/') : item.model
  const titleLabel =
    item.source === 'upload'
      ? '素材图'
      : item.source === 'frame-capture'
        ? '视频截帧'
        : item.kind === 'video'
          ? '视频创作'
          : '图片创作'

  const specSummary = [
    item.params.ratio || item.params.aspect_ratio,
    item.params.resolution || item.params.size,
    item.params.quality ? `Q:${String(item.params.quality)}` : undefined,
    item.params.seconds ? `${String(item.params.seconds)}s` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  const handleCaptureFrame = () => {
    const video = videoRef.current
    if (!video || video.videoWidth === 0 || video.videoHeight === 0) return
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const ctx2d = canvas.getContext('2d')
    if (!ctx2d) return
    ctx2d.drawImage(video, 0, 0, canvas.width, canvas.height)
    const dataUri = canvas.toDataURL('image/png')
    handlers.onCaptureVideoFrame(item, dataUri)
  }

  const totalCount = item.requestedCount ?? Math.max(1, allFiles.length)
  const unitWord = item.kind === 'video' ? '条' : '张'

  return (
    <div className={`media-card ${selected ? 'selected' : ''} ${isLinkTargetMode ? 'targeting' : ''}`}>
      {/* Left Input Handle (accepts wires from upstream reference images) */}
      <Handle
        type="target"
        position={Position.Left}
        className="wire-handle-in"
        title="拖入参考图连线到此节点"
      />

      {/* Right (+) Output Handle (click directly OR drag to blank space / another node!) */}
      {item.status === 'completed' && (
        <Handle
          type="source"
          position={Position.Right}
          className="wire-handle-out"
          onClick={e => {
            e.stopPropagation()
            handlers.onOpenSpawnMenu(item, e.clientX, e.clientY)
          }}
          title={
            item.kind === 'video'
              ? '点击 (+) 或向右拖线：将该视频作为参考视频新建下游视频节点'
              : '点击 (+) 立即新建下游改图/生视频节点（也可按住拖线连到其他节点）'
          }
        />
      )}

      <div className="media-card-inner">
        <div className="media-card-header">
          <div className="card-badges">
            <span className={`badge ${item.kind}`}>
              {item.kind === 'video' ? <Film size={11} /> : <ImageIcon size={11} />}
              {titleLabel} · {shortModel}
            </span>
            {item.source === 'agent' && <span className="badge agent">Agent</span>}
            {specSummary && <span className="badge meta">{specSummary}</span>}
          </div>
          {item.status !== 'pending' && item.status !== 'running' && (
            <button
              className="mini-btn"
              title="删除节点"
              onClick={e => {
                e.stopPropagation()
                handlers.onDelete(item.id)
              }}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>

        {item.status === 'draft' ? (
          <div className="draft-placeholder">
            <Sparkles size={20} color="#818cf8" />
            <div style={{ color: '#e2e8f0', fontWeight: 500 }}>
              {item.kind === 'video' ? '待生成视频节点' : '待生成图片节点'}
            </div>
            <div>
              可从左侧图片拖线连入作为参考素材，
              <br />
              在下方输入提示词（支持 ✨ AI 润色）后点 <strong>(↑)</strong> 开始生成
            </div>
          </div>
        ) : item.status === 'pending' || item.status === 'running' ? (
          <div className="skeleton-shimmer">
            <Loader2 size={24} style={{ animation: 'spin 1s linear infinite' }} />
            <div style={{ fontSize: 12.5, color: '#e2e8f0', fontWeight: 500 }}>
              {item.kind === 'video' ? '视频创作进行中' : `图像生成中 (${totalCount} ${unitWord})`} ·{' '}
              {liveSec.toFixed(1)}s
            </div>
            {item.progress !== undefined && (
              <div style={{ fontSize: 11, color: '#a5b4fc' }}>进度：{item.progress}%</div>
            )}
            <div style={{ fontSize: 11, color: '#94a3b8' }}>
              云端已受理生成中，完成后自动显示
            </div>
          </div>
        ) : item.status === 'failed' ? (
          <div
            className={`card-error-box ${
              item.errorCode === 'IMAGE_HOST_REQUIRED' ||
              item.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED'
                ? 'host-needed'
                : ''
            }`}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 12 }}>
              <AlertTriangle
                size={14}
                color={
                  item.errorCode === 'IMAGE_HOST_REQUIRED' ||
                  item.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED'
                    ? '#f59e0b'
                    : '#ef4444'
                }
              />
              {item.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED'
                ? '等待确认上传到 tmpfiles.org'
                : item.errorCode === 'IMAGE_HOST_REQUIRED'
                  ? '需要托管参考素材'
                  : item.errorCode === 'VIDEO_POLL_FAILED'
                    ? '暂时无法获取视频结果（查询中断）'
                    : item.errorCode === 'VIDEO_DOWNLOAD_FAILED'
                      ? '视频已生成，文件下载失败'
                      : '生成失败'}
            </div>
            <div className="card-error-text">{item.error || '未知错误'}</div>
            {(item.errorCode === 'VIDEO_DOWNLOAD_FAILED' ||
              item.errorCode === 'VIDEO_POLL_FAILED') &&
              item.taskId && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <button
                    className="mini-btn amber"
                    onClick={e => {
                      e.stopPropagation()
                      handlers.onRetryVideoDownload(item)
                    }}
                  >
                    <Zap size={11} />{' '}
                    {item.errorCode === 'VIDEO_POLL_FAILED'
                      ? '继续查询或重新下载（无需重新生成）'
                      : '重新下载（无需重新生成）'}
                  </button>
                </div>
              )}
            {(item.errorCode === 'IMAGE_HOST_REQUIRED' ||
              item.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED') && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                <button
                  className="mini-btn amber"
                  onClick={e => {
                    e.stopPropagation()
                    handlers.onOpenImageHostForNode(item)
                  }}
                >
                  <Settings size={11} /> 配置自有存储
                </button>
                <button
                  className="mini-btn"
                  onClick={e => {
                    e.stopPropagation()
                    handlers.onRetryWithFreeTempHost(item)
                  }}
                >
                  <Zap size={11} /> 查看文件并授权本次上传
                </button>
              </div>
            )}
          </div>
        ) : allFiles.length > 1 && item.kind === 'image' ? (
          /* 2x2 Multi-Image Grid inside Single Card! */
          <div className="media-grid-2x2">
            {allFiles.map((fp, idx) => {
              const isChosen = idx === activeIdx
              return (
                <div
                  key={`${fp}-${idx}`}
                  className={`grid-cell ${isChosen ? 'active' : ''}`}
                  title="双击或点右上角放大图标查看高清大图；点击右下角星标按钮设为连线主图"
                  onDoubleClick={e => {
                    e.stopPropagation()
                    handlers.onPreviewImage(item, idx)
                  }}
                >
                  <img src={mediaFileUrl(fp)} alt={`${item.prompt} #${idx + 1}`} draggable={false} />
                  <button
                    type="button"
                    className="preview-zoom-btn grid"
                    title="点开查看高清大图"
                    onClick={e => {
                      e.stopPropagation()
                      handlers.onPreviewImage(item, idx)
                    }}
                  >
                    <Maximize2 size={10} />
                  </button>
                  <button
                    type="button"
                    className={`grid-cell-badge ${isChosen ? 'chosen' : ''}`}
                    data-grid-select={idx}
                    aria-pressed={isChosen}
                    title={isChosen ? '当前连线主图' : `点击将 #${idx + 1} 设为连线主图`}
                    onClick={e => {
                      e.stopPropagation()
                      handlers.onSelectGridImage(item.id, idx)
                    }}
                    onDoubleClick={e => e.stopPropagation()}
                  >
                    <Star
                      size={9}
                      fill={isChosen ? 'currentColor' : 'none'}
                      style={{ marginRight: 2, verticalAlign: 'middle' }}
                    />
                    #{idx + 1}
                  </button>
                </div>
              )
            })}
          </div>
        ) : (
          <div
            className={`media-preview-box ${item.kind === 'image' ? 'zoomable' : ''}`}
            title={item.kind === 'image' ? '双击图片或点击右上角「查看大图」放大预览' : undefined}
            onDoubleClick={
              item.kind === 'image' && activeFileUrl
                ? e => {
                    e.stopPropagation()
                    handlers.onPreviewImage(item, activeIdx)
                  }
                : undefined
            }
          >
            {item.kind === 'video' ? (
              <video
                ref={videoRef}
                src={activeFileUrl}
                controls
                playsInline
                loop
                crossOrigin="anonymous"
                preload="metadata"
                onMouseDown={e => e.stopPropagation()}
              />
            ) : (
              <>
                <img src={activeFileUrl} alt={item.prompt} draggable={false} />
                {activeFileUrl && (
                  <button
                    type="button"
                    className="preview-zoom-btn"
                    title="点开查看高清大图"
                    onClick={e => {
                      e.stopPropagation()
                      handlers.onPreviewImage(item, activeIdx)
                    }}
                  >
                    <Maximize2 size={12} />
                    <span>查看大图</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {item.status === 'completed' && item.source !== 'upload' && item.source !== 'frame-capture' && (
          <div className="card-status-footer">
            <span>
              <span className="card-status-ok">真实生成完成</span>
              {item.elapsedMs ? ` · 已用时 ${formatDurationText(item.elapsedMs)}` : ''}
            </span>
            <span>
              已完成 {allFiles.length}/{Math.max(allFiles.length, totalCount)} {unitWord}
            </span>
          </div>
        )}

        <div className="card-prompt" title={item.prompt}>
          {item.prompt || '（暂未填写提示词）'}
        </div>

        {item.status === 'completed' && (
          <div className="card-actions">
            {item.kind === 'image' && (
              <>
                <button
                  className="mini-btn"
                  title="在右侧自动新建一个图片创作节点并连入此图"
                  onClick={e => {
                    e.stopPropagation()
                    handlers.onSpawnDownstream(item, 'image')
                  }}
                >
                  <Wand2 size={11} /> 衍生改图
                </button>
                <button
                  className="mini-btn"
                  title="在右侧自动新建一个视频创作节点并将此图连为首帧"
                  onClick={e => {
                    e.stopPropagation()
                    handlers.onSpawnDownstream(item, 'video')
                  }}
                >
                  <Film size={11} /> 衍生生视频
                </button>
              </>
            )}
            {item.kind === 'video' && (
              <>
                <button
                  className="mini-btn"
                  title="以该视频作为参考视频，在右侧新建一个下游视频创作节点"
                  onClick={e => {
                    e.stopPropagation()
                    handlers.onSpawnDownstream(item, 'video')
                  }}
                >
                  <Film size={11} /> 衍生视频
                </button>
                <button
                  className="mini-btn"
                  title="将当前视频画面截取为新图片节点，方便继续往右拉线续拍下一镜"
                  onClick={e => {
                    e.stopPropagation()
                    handleCaptureFrame()
                  }}
                >
                  <Camera size={11} /> 截取当前帧
                </button>
              </>
            )}
            <button
              className="mini-btn"
              title="复制工作区相对路径，粘贴给左侧 DeepSeek Agent 直接引用"
              onClick={e => {
                e.stopPropagation()
                handlers.onCopyPathForAgent(item)
              }}
            >
              <Copy size={11} /> 引用给 Agent
            </button>
            {activeFileUrl && (
              <a
                className="mini-btn"
                href={activeFileUrl}
                download
                style={{ textDecoration: 'none' }}
                onClick={e => e.stopPropagation()}
              >
                <Download size={11} /> {formatBytes(item.byteSize) || '下载'}
              </a>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
