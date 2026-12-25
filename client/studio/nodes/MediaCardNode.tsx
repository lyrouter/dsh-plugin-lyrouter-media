import { describeStudioError } from '../../../src/studio-error.js'
import { ErrorDetails } from '../ErrorDetails.js'
import { describeDimensions } from '../../../src/canvas-dimensions.js'
import { seedance26Profile } from '../../../src/param-profiles.js'
import React, { useEffect, useRef, useState } from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import {
  AlertTriangle,
  AtSign,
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
  Zap,
} from 'lucide-react'
import { Music2 } from 'lucide-react'
import { AudioPlayer } from '../AudioPlayer.js'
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
  onRetryVideoDownload: (node: CanvasNodeData) => void
  onCopyImage: (node: CanvasNodeData, index: number) => void
  onRetryNode: (node: CanvasNodeData) => void
  onUpscale: (node: CanvasNodeData) => void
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

// An upstream poll may stop reporting a percentage while the same task is still running.
// Keep the visual bar monotonic for this run only. The numeric label always uses the latest poll.
function VideoProgressBar({ value, label }: { value: number; label: string }) {
  const fill = useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    const el = fill.current
    if (el && value > (parseFloat(el.style.width) || 0)) el.style.width = value + '%'
  }, [value])
  return (
    <div className="media-running-progress-track" aria-label={label}>
      <div ref={fill} className="media-running-progress-fill" />
    </div>
  )
}

export function MediaCardNode({ data, selected }: NodeProps) {
  const { item, isLinkTargetMode, handlers } = data as MediaFlowNodeData
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [now, setNow] = useState(Date.now)
  const liveSec = Math.max(0, (now - item.createdAt) / 1000)

  useEffect(() => {
    if (item.status !== 'pending' && item.status !== 'running') return
    const update = () => setNow(Date.now())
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
  const activeFile = allFiles[activeIdx]
  const activeFileUrl = mediaFileUrl(activeFile)
  // The server only records the first output's byte size, even after switching the grid selection.
  const fileSize = activeIdx === 0 ? formatBytes(item.byteSize) : ''
  const isUpscale = item.kind === 'image' && item.params.task === 'UPSCALE'
  const prompt = item.prompt?.trim()
  const showUpscaleLabel = !prompt && isUpscale && (item.status === 'completed' || item.status === 'draft')
  const promptText = showUpscaleLabel
    ? `高清超分放大（${String(item.params.size || '4K')}）`
    : prompt

  const shortModel = item.model.includes('/') ? item.model.split('/').slice(1).join('/') : item.model
  const seedance = seedance26Profile(item.model)
  const titleLabel =
    item.source === 'upload'
      ? (item.kind === 'video' ? '视频素材' : '素材图')
      : item.source === 'frame-capture'
        ? '视频截帧'
        : item.kind === 'video'
          ? '视频创作'
          : '图片创作'

  const specSummary = [
    describeDimensions(item),
    item.params.quality ? `Q:${String(item.params.quality)}` : undefined,
    item.dimensionSource === 'edit' ? '沿用源时长'
      : item.params.seconds === -1 ? '自动时长' : item.params.seconds ? `${String(item.params.seconds)}s` : undefined,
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

  const problem = item.status === 'failed'
    ? describeStudioError(item.error, { errorCode: item.errorCode, generation: true })
    : undefined
  const stage = item.taskStage ?? (item.taskId ? 'rendering' : 'submitting')
  const stageText = {
    submitting: '正在提交视频任务…',
    queued: '云端队列调度中…',
    rendering: 'AI 视频逐帧渲染中（通常需 1~2 分钟）',
    downloading: '成片已就绪，正在保存至本地…',
  }[stage]
  const hasRealProgress = typeof item.progress === 'number' && item.progress > 0 && item.progress < 100
  const visualProgress = stage === 'downloading' ? 96 : hasRealProgress
    ? Math.min(98, Math.max(8, item.progress!))
    : stage === 'submitting' ? 8 : stage === 'queued' ? Math.min(22, 10 + liveSec * 0.8)
      : Math.min(90, Math.round(18 + 72 * (1 - Math.exp(-liveSec / 55))))

  const totalCount = item.requestedCount ?? Math.max(1, allFiles.length)
  const unitWord = item.kind === 'video' ? '条' : '张'

  return (
    <div className={`media-card ${selected ? 'selected' : ''} ${isLinkTargetMode ? 'targeting' : ''}`}>
      {/* Left Input Handle (accepts wires from upstream reference images) */}
      {item.kind !== 'audio' && <Handle
        type="target"
        position={Position.Left}
        className="wire-handle-in"
        title="拖入参考图连线到此卡片"
      />}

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
            item.kind === 'audio' ? '点击 + 或拖线，用此音频新建视频卡'
              : item.kind === 'video' ? '点击 + 或拖线，用此视频新建视频卡'
              : '点击 + 选择创作类型，或拖线到其他卡片'
          }
        />
      )}

      <div className="media-card-inner">
        <div className="media-card-header">
          <div className="card-badges">
            <span className={`badge ${item.kind}`} title={item.model}>
              {item.kind === 'audio' ? <Music2 size={11} /> : item.kind === 'video' ? <Film size={11} /> : <ImageIcon size={11} />}
              <span>{item.kind === 'audio' ? '音频素材' : seedance?.name ?? `${titleLabel} · ${shortModel}`}</span>
            </span>
            {item.source === 'agent' && <span className="badge agent">Agent</span>}
            {item.kind !== 'audio' && specSummary && <span className="badge meta" title={specSummary}>{specSummary}</span>}
          </div>
          {item.status !== 'pending' && item.status !== 'running' && (
            <button
              className="mini-btn"
              title="删除卡片"
              onClick={e => {
                e.stopPropagation()
                handlers.onDelete(item.id)
              }}
            >
              <Trash2 size={11} />
            </button>
          )}
        </div>

        {item.kind === 'audio' ? (
          <div className="audio-card-body" style={{ padding: 12 }}>
            <div title={item.prompt} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginBottom: 10 }}>
              {item.prompt}
            </div>
            <AudioPlayer src={activeFileUrl} name={item.prompt} durationMs={item.durationMs} />
          </div>
        ) : item.status === 'draft' ? (
          <div className="draft-placeholder">
            <Sparkles size={20} color="#818cf8" />
            <div style={{ color: '#e2e8f0', fontWeight: 500 }}>
              {item.kind === 'video' ? '待生成视频' : '待生成图片'}
            </div>
            {isUpscale ? (
              <div>连接源图后即可放大，无需填写提示词</div>
            ) : (
              <div>在下方设置创作内容，点击「开始生成」</div>
            )}
          </div>
        ) : item.status === 'pending' || item.status === 'running' ? (
          <div className="skeleton-shimmer">
            <Loader2 size={24} style={{ animation: 'spin 1s linear infinite' }} />
            <div style={{ fontSize: 12.5, color: '#e2e8f0', fontWeight: 500 }}>
              {item.uploadProgress || (item.kind === 'video' ? stageText : `图像生成中 (${totalCount} ${unitWord})`)} ·{' '}
              {liveSec.toFixed(1)}s
            </div>
            {hasRealProgress && (
              <div style={{ fontSize: 11, color: '#a5b4fc' }}>进度：{item.progress}%</div>
            )}
            {item.kind === 'video' && (
              <VideoProgressBar key={item.createdAt} label={stageText} value={visualProgress} />
            )}
            <div style={{ fontSize: 11, color: '#94a3b8' }}>
              {item.uploadProgress ? '参考素材准备完成后将自动提交' : '生成中，完成后自动显示'}
            </div>
          </div>
        ) : problem ? (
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
                ? '旧任务待重新生成'
                : item.errorCode === 'IMAGE_HOST_REQUIRED'
                  ? '需要托管参考素材'
                  : item.errorCode === 'VIDEO_POLL_FAILED'
                    ? '暂时无法获取视频结果（查询中断）'
                    : item.errorCode === 'VIDEO_DOWNLOAD_FAILED'
                      ? '视频已生成，文件下载失败'
                      : '生成失败'}
            </div>
            <div className="card-error-text">{problem.message}</div>
            <ErrorDetails key={problem.details} details={problem.details} />
            {(item.errorCode === 'VIDEO_DOWNLOAD_FAILED' ||
              item.errorCode === 'VIDEO_POLL_FAILED') &&
              item.taskId && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  <button
                    className="mini-btn amber"
                    data-card-recover-video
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
                  <Settings size={11} /> 配置参考素材托管
                </button>
              </div>
            )}
            {!['IMAGE_HOST_REQUIRED', 'IMAGE_HOST_CONSENT_REQUIRED', 'VIDEO_DOWNLOAD_FAILED', 'VIDEO_POLL_FAILED'].includes(item.errorCode ?? '') && (
              <button className="mini-btn" data-card-retry onClick={e => {
                e.stopPropagation()
                handlers.onRetryNode(item)
              }}>↻ 原参数重试{item.kind === 'video' && '（新任务可能再次计费）'}</button>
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
              <span className="card-status-ok">已完成</span>
              {item.elapsedMs ? ` · ${formatDurationText(item.elapsedMs)}` : ''}
            </span>
            <span title={allFiles.length < totalCount ? `请求 ${totalCount} ${unitWord}，返回 ${allFiles.length} ${unitWord}` : undefined}>
              {allFiles.length > 1 ? `共 ${allFiles.length} ${unitWord}` : fileSize}
            </span>
          </div>
        )}

        {item.kind !== 'audio' && promptText && (
          <div className={`card-prompt${showUpscaleLabel ? ' card-upscale-label' : ''}`} title={promptText}>
            {promptText}
          </div>
        )}

        {item.status === 'completed' && (
          <div className="card-actions card-actions-bar nodrag" onClick={e => e.stopPropagation()}>
            <div className="card-actions-primary">
              {item.kind === 'audio' ? (
                <button type="button" className="mini-btn" title="以这段音频新建视频草稿"
                  onClick={() => handlers.onSpawnDownstream(item, 'video')}>
                  <Film size={11} /> 生视频
                </button>
              ) : item.kind === 'image' ? (
                <>
                  <button
                    type="button"
                    className="mini-btn"
                    title="将此图作为源图，新建改图卡片"
                    onClick={() => handlers.onSpawnDownstream(item, 'image')}
                  >
                    <Wand2 size={11} /> 改图
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    title="将此图作为首帧，新建视频卡片"
                    onClick={() => handlers.onSpawnDownstream(item, 'video')}
                  >
                    <Film size={11} /> 生视频
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    data-spawn-action="upscale"
                    title="高清超分放大"
                    onClick={() => handlers.onUpscale(item)}
                  >
                    <Zap size={11} /> 超分
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className="mini-btn"
                    title="将此视频作为参考，新建视频卡片"
                    onClick={() => handlers.onSpawnDownstream(item, 'video')}
                  >
                    <Film size={11} /> 续拍
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    title="截取当前帧并新建图片卡片"
                    onClick={handleCaptureFrame}
                  >
                    <Camera size={11} /> 截帧
                  </button>
                </>
              )}
            </div>
            <div className="card-actions-tools">
              {item.kind === 'image' && activeFileUrl && (
                <button
                  type="button"
                  className="mini-btn icon-only"
                  data-card-copy-image
                  title="复制图片到剪贴板"
                  aria-label="复制图片到剪贴板"
                  onClick={() => handlers.onCopyImage(item, activeIdx)}
                >
                  <Copy size={12} />
                </button>
              )}
              <button
                type="button"
                className="mini-btn icon-only"
                title="复制本地路径供左侧对话 Agent 引用"
                aria-label="引用给 Agent"
                onClick={() => handlers.onCopyPathForAgent({ ...item, filePath: activeFile })}
              >
                <AtSign size={12} />
              </button>
              {activeFileUrl && (
                <a
                  className="mini-btn icon-only"
                  href={activeFileUrl}
                  download
                  title={fileSize ? `下载原文件 (${fileSize})` : '下载原文件'}
                  aria-label="下载原文件"
                >
                  <Download size={12} />
                </a>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
