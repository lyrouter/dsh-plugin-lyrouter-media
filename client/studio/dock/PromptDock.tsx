import React, { useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Film,
  Image as ImageIcon,
  Loader2,
  MoreHorizontal,
  Plus,
  RotateCcw,
  Sparkles,
  Upload,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { mediaFileUrl } from '../api.js'
import type {
  CanvasEdgeRole,
  CanvasNodeData,
  ChatModelItem,
  ConnectedReferenceItem,
  ModelParamProfile,
} from '../types.js'
import { AdvancedParamsDrawer } from './AdvancedParamsDrawer.js'
import { AspectResolutionPicker } from './AspectResolutionPicker.js'

export interface PendingMentionInsertion {
  placeholder: string
  prevPrompt: string
  templatePrompt: string
  optimisticPrompt: string
  prefix: '图' | '视频'
}

interface Props {
  collapsed?: boolean
  compact?: boolean
  onToggleCollapsed?: () => void
  /** Currently selected canvas node (undefined = pure standalone creation mode!). */
  activeNode?: CanvasNodeData
  /** Incoming wired references into `activeNode`. */
  connectedRefs: ConnectedReferenceItem[]
  /** Mode used when in standalone creation mode ('image' | 'video'). */
  standaloneKind: 'image' | 'video'
  onChangeStandaloneKind: (kind: 'image' | 'video') => void
  onDeselectNode: () => void
  models: ModelParamProfile[]
  chatModels: ChatModelItem[]
  enhanceModelId: string
  onChangeEnhanceModel: (modelId: string) => void
  canvasAssets: CanvasNodeData[]
  selectedModelId: string
  onChangeModel: (modelId: string) => void
  prompt: string
  onChangePrompt: (text: string) => void
  paramValues: Record<string, unknown>
  onChangeParam: (key: string, value: unknown) => void
  onBatchChangeParams: (patch: Record<string, unknown>) => void
  rawExtraJson: string
  onChangeRawExtraJson: (text: string) => void
  onChangeEdgeRole: (edgeId: string, role: CanvasEdgeRole) => void
  onRemoveEdge: (edgeId: string) => void
  onConnectCanvasImage: (
    sourceNode: CanvasNodeData,
    mentionInsertion?: PendingMentionInsertion,
  ) => Promise<{ ok: boolean; indexNumber?: number }> | void
  onUploadLocalReference: (file: File) => Promise<void>
  onEnhancePrompt: () => Promise<void>
  enhancing: boolean
  previousPrompt?: string
  onUndoEnhance: () => void
  submitting: boolean
  justSubmitted?: boolean
  isDuplicateRunningSubmit?: boolean
  onBlockedDuplicateSubmit?: () => void
  onSubmit: () => void
}

function groupModelsByVendor(models: ModelParamProfile[]): Array<[string, ModelParamProfile[]]> {
  const map = new Map<string, ModelParamProfile[]>()
  for (const m of models) {
    const vendor = m.id.includes('/') ? m.id.split('/')[0]!.toUpperCase() : 'OTHER'
    const list = map.get(vendor) ?? []
    list.push(m)
    map.set(vendor, list)
  }
  return Array.from(map.entries())
}

const VIDEO_ROLES: Array<{ value: CanvasEdgeRole; label: string }> = [
  { value: 'first_frame', label: '首帧' },
  { value: 'last_frame', label: '尾帧' },
  { value: 'reference_image', label: '参考图' },
  { value: 'video_reference', label: '参考视频' },
  { value: 'input_reference', label: '输入参考' },
]

const IMAGE_ROLES: Array<{ value: CanvasEdgeRole; label: string }> = [
  { value: 'edit_source', label: '源图' },
  { value: 'edit_extra', label: '参考图' },
  { value: 'mask', label: '遮罩' },
]

export function PromptDock({
  collapsed = false,
  compact = false,
  onToggleCollapsed,
  activeNode,
  connectedRefs,
  standaloneKind,
  onChangeStandaloneKind,
  onDeselectNode,
  models,
  chatModels,
  enhanceModelId,
  onChangeEnhanceModel,
  canvasAssets,
  selectedModelId,
  onChangeModel,
  prompt,
  onChangePrompt,
  paramValues,
  onChangeParam,
  onBatchChangeParams,
  rawExtraJson,
  onChangeRawExtraJson,
  onChangeEdgeRole,
  onRemoveEdge,
  onConnectCanvasImage,
  onUploadLocalReference,
  onEnhancePrompt,
  enhancing,
  previousPrompt,
  onUndoEnhance,
  submitting,
  justSubmitted = false,
  isDuplicateRunningSubmit = false,
  onBlockedDuplicateSubmit,
  onSubmit,
}: Props) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [textareaFocused, setTextareaFocused] = useState(false)
  const [mentionState, setMentionState] = useState<{
    open: boolean
    query: string
    atStart: number
    cursorEnd: number
    activeIndex: number
  } | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const effectiveKind: 'image' | 'video' = activeNode ? activeNode.kind : standaloneKind
  const hasWiredImages = connectedRefs.length > 0

  // Smart model filtering:
  // - Video -> 'video' models
  // - Image with 0 wires (Standalone Image Gen!) -> 'image' models (includes Seedream 5.5 / 5.0 Pro!)
  // - Image with 1+ wires (Wired Reference Edit/Blend!) -> 'edit' models (`images_edits`)
  const effectiveCategory: 'image' | 'edit' | 'video' =
    effectiveKind === 'video' ? 'video' : hasWiredImages ? 'edit' : 'image'

  const filteredModels = useMemo(
    () => models.filter(m => m.categories.includes(effectiveCategory)),
    [models, effectiveCategory],
  )

  const selectedModel = useMemo(
    () => filteredModels.find(m => m.id === selectedModelId) ?? filteredModels[0],
    [filteredModels, selectedModelId],
  )

  const groupedModels = useMemo(() => groupModelsByVendor(filteredModels), [filteredModels])

  const extraJsonError = useMemo(() => {
    const trimmed = rawExtraJson.trim()
    if (!trimmed) return undefined
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return '必须是 JSON 对象 { ... }'
      }
      return undefined
    } catch {
      return 'JSON 语法错误'
    }
  }, [rawExtraJson])

  const activePersonalizedCount = useMemo(() => {
    const advKeys = new Set((selectedModel?.advancedFields ?? []).map(f => f.key))
    let count = 0
    for (const [k, v] of Object.entries(paramValues)) {
      if (advKeys.has(k) && v !== undefined && v !== '') count++
    }
    if (rawExtraJson.trim() && !extraJsonError) count++
    return count
  }, [selectedModel, paramValues, rawExtraJson, extraJsonError])

  const roleOptions = effectiveKind === 'video' ? VIDEO_ROLES : IMAGE_ROLES

  const selectableAssets = useMemo(
    () =>
      canvasAssets.filter(a => {
        if (a.id === activeNode?.id) return false
        if (effectiveKind === 'image') return a.kind === 'image'
        return a.kind === 'image' || a.kind === 'video'
      }),
    [activeNode?.id, canvasAssets, effectiveKind],
  )

  const connectedSourceIds = useMemo(
    () => new Set(connectedRefs.map(r => r.sourceNode.id)),
    [connectedRefs],
  )

  const mentionCandidates = useMemo(() => {
    const q = mentionState?.query.trim().toLowerCase() ?? ''
    const wiredItems = connectedRefs.map(ref => {
      const token = ref.sourceNode.kind === 'video' ? `@视频${ref.indexNumber}` : `@图${ref.indexNumber}`
      return {
        key: `wired_${ref.edgeId}`,
        token,
        isWired: true as const,
        indexNumber: ref.indexNumber,
        roleLabel: ref.label,
        kind: ref.sourceNode.kind,
        previewPath: ref.previewFilePath || ref.sourceNode.filePath,
        summary: ref.sourceNode.prompt || '参考素材',
        sourceNode: ref.sourceNode,
      }
    })
    const nextUnwiredNum = connectedRefs.length + 1
    const unwiredItems = selectableAssets
      .filter(a => !connectedSourceIds.has(a.id))
      .map(asset => {
        const token = asset.kind === 'video' ? `@视频${nextUnwiredNum}` : `@图${nextUnwiredNum}`
        const files = asset.filePaths?.length ? asset.filePaths : asset.filePath ? [asset.filePath] : []
        return {
          key: `canvas_${asset.id}`,
          token,
          isWired: false as const,
          indexNumber: nextUnwiredNum,
          roleLabel: '点选自动连线',
          kind: asset.kind,
          previewPath: files[asset.selectedIndex ?? 0] ?? asset.filePath,
          summary: asset.prompt || '画布素材',
          sourceNode: asset,
        }
      })
    const all = [...wiredItems, ...unwiredItems]
    if (!q) return all
    return all.filter(
      item =>
        item.token.toLowerCase().includes(q) ||
        item.roleLabel.toLowerCase().includes(q) ||
        item.summary.toLowerCase().includes(q),
    )
  }, [connectedRefs, connectedSourceIds, mentionState?.query, selectableAssets])

  const mentionedEdgeIds = useMemo(() => {
    const set = new Set<string>()
    if (!prompt.trim() || connectedRefs.length === 0) return set
    for (const ref of connectedRefs) {
      const prefix = ref.sourceNode.kind === 'video' ? '视频' : '图'
      const re = new RegExp(`@${prefix}${ref.indexNumber}(?!\\d)`)
      if (re.test(prompt)) set.add(ref.edgeId)
    }
    return set
  }, [connectedRefs, prompt])

  const insertMentionToken = (
    token: string,
    replaceRange?: { start: number; end: number },
    autoConnectNode?: CanvasNodeData,
  ) => {
    const el = textareaRef.current
    const prevPrompt = prompt
    const start = replaceRange ? replaceRange.start : (el?.selectionStart ?? prompt.length)
    const end = replaceRange ? replaceRange.end : (el?.selectionEnd ?? prompt.length)
    const before = prompt.slice(0, start)
    const after = prompt.slice(end)
    const spacer = after.startsWith(' ') ? '' : ' '
    const nextText = `${before}${token}${spacer}${after}`
    onChangePrompt(nextText)
    if (autoConnectNode) {
      const placeholder = `__LYR_NEW_MENTION_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}__`
      const templatePrompt = `${before}${placeholder}${spacer}${after}`
      const prefix: '图' | '视频' = autoConnectNode.kind === 'video' ? '视频' : '图'
      void onConnectCanvasImage(autoConnectNode, {
        placeholder,
        prevPrompt,
        templatePrompt,
        optimisticPrompt: nextText,
        prefix,
      })
    }
    setMentionState(null)
    requestAnimationFrame(() => {
      if (el) {
        el.focus()
        const caret = before.length + token.length + spacer.length
        el.setSelectionRange(caret, caret)
      }
    })
  }

  if (collapsed) {
    return (
      <div className="dock-container collapsed">
        <div
          className="dock-collapsed-bar"
          onClick={onToggleCollapsed}
          role="button"
          tabIndex={0}
          onKeyDown={e => {
            if (e.key === 'Enter' || e.key === ' ') onToggleCollapsed?.()
          }}
        >
          <div className="dock-collapsed-left">
            <span className="dock-collapsed-badge">
              {effectiveKind === 'video' ? <Film size={12} /> : <ImageIcon size={12} />}
              {activeNode
                ? activeNode.kind === 'video'
                  ? '编辑视频节点'
                  : '编辑图片节点'
                : effectiveKind === 'video'
                  ? '独立生视频'
                  : '独立生图'}
            </span>
            <span className="dock-collapsed-preview">
              {prompt.trim() || '点击展开底部创作台，输入提示词或调整参数...'}
            </span>
          </div>
          <button
            type="button"
            className="mini-btn"
            title="展开底部创作台"
            onClick={e => {
              e.stopPropagation()
              onToggleCollapsed?.()
            }}
          >
            <ChevronUp size={13} /> 展开
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={`dock-container ${compact ? 'compact' : ''}`}>
      <input
        ref={fileInputRef}
        type="file"
        accept={effectiveKind === 'video' ? 'image/*,video/*' : 'image/*'}
        style={{ display: 'none' }}
        onChange={e => {
          const file = e.target.files?.[0]
          if (file) {
            setPickerOpen(false)
            void onUploadLocalReference(file)
          }
        }}
      />

      {pickerOpen && (
        <div className="advanced-drawer" style={{ padding: 12 }}>
          <div className="drawer-header" style={{ marginBottom: 8 }}>
            <span style={{ fontWeight: 600, fontSize: 12.5 }}>
              {effectiveKind === 'video'
                ? '添加参考图片或参考视频并自动连线（也可直接按住卡片右侧 (+) 拖线连入）'
                : '添加参考素材并自动连线（也可直接在画布按住图片右侧 (+) 拖线连入）'}
            </span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                className="mini-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={11} /> {effectiveKind === 'video' ? '上传图片 / 视频' : '上传本地图片'}
              </button>
              <button type="button" className="mini-btn" onClick={() => setPickerOpen(false)}>
                <X size={11} />
              </button>
            </div>
          </div>

          {selectableAssets.length > 0 ? (
            <div style={{ display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4 }}>
              {selectableAssets.map(asset => (
                <button
                  key={asset.id}
                  type="button"
                  onClick={() => {
                    onConnectCanvasImage(asset)
                    setPickerOpen(false)
                  }}
                  style={{
                    flex: 'none',
                    width: 92,
                    padding: 4,
                    borderRadius: 10,
                    border: '1px solid rgba(255,255,255,0.12)',
                    background: 'rgba(255,255,255,0.04)',
                    cursor: 'pointer',
                    textAlign: 'left',
                    color: '#e2e8f0',
                  }}
                >
                  {asset.kind === 'video' ? (
                    <div
                      style={{
                        width: '100%',
                        height: 68,
                        borderRadius: 6,
                        background: 'rgba(168,85,247,0.18)',
                        display: 'flex',
                        flexDirection: 'column',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 4,
                        color: '#d8b4fe',
                        fontSize: 10.5,
                      }}
                    >
                      <Film size={18} />
                      <span>参考视频</span>
                    </div>
                  ) : (
                    <img
                      src={mediaFileUrl(asset.filePath)}
                      alt={asset.prompt}
                      style={{
                        width: '100%',
                        height: 68,
                        objectFit: 'cover',
                        borderRadius: 6,
                        display: 'block',
                      }}
                    />
                  )}
                  <div
                    style={{
                      fontSize: 10.5,
                      marginTop: 4,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {asset.prompt || asset.relativePath?.split('/').pop()}
                  </div>
                </button>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: '#939eb4' }}>
              画布上暂无其他可用素材，请点击右上角上传或先单独生成一个节点。
            </div>
          )}
        </div>
      )}

      {drawerOpen && (
        <AdvancedParamsDrawer
          model={selectedModel}
          values={paramValues}
          onChangeValue={onChangeParam}
          rawExtraJson={rawExtraJson}
          onChangeRawExtraJson={onChangeRawExtraJson}
          extraJsonError={extraJsonError}
          onClose={() => setDrawerOpen(false)}
        />
      )}

      <div className="dock-panel" data-tour="dock">
        {(submitting || activeNode?.status === 'pending' || activeNode?.status === 'running') && (
          <div className={`dock-running-banner ${isDuplicateRunningSubmit || submitting ? 'locked' : 'fork-ready'}`}>
            {submitting ? (
              <>
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                <span>正在提交创作请求，请勿重复点击…</span>
              </>
            ) : isDuplicateRunningSubmit ? (
              <>
                <Loader2 size={13} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
                <span>
                  当前卡片正在生成中，无需重复提交（如需并行新建对比卡，可修改提示词/切换模型，或点右上角「独立新建」）
                </span>
              </>
            ) : (
              <>
                <Sparkles size={13} style={{ flexShrink: 0 }} />
                <span>原卡片仍在生成中；你已修改提示词或参数，点击 (↑) 将保留原卡并在旁并行新建对比卡</span>
              </>
            )}
          </div>
        )}

        {/* Top Row: Numbered Reference Thumbnails ① ② + [+] OR Standalone Mode Switcher */}
        <div className="dock-top-row">
          <div className="ref-thumbs-list">
            {!activeNode && (
              <div className="mode-tabs">
                <button
                  type="button"
                  className={`mode-tab ${standaloneKind === 'image' ? 'active' : ''}`}
                  onClick={() => onChangeStandaloneKind('image')}
                >
                  <ImageIcon size={13} /> 独立生图
                </button>
                <button
                  type="button"
                  className={`mode-tab ${standaloneKind === 'video' ? 'active' : ''}`}
                  onClick={() => onChangeStandaloneKind('video')}
                >
                  <Film size={13} /> 独立生视频
                </button>
              </div>
            )}

            {connectedRefs.map(ref => {
              const refToken =
                ref.sourceNode.kind === 'video' ? `@视频${ref.indexNumber}` : `@图${ref.indexNumber}`
              const isMentioned = mentionedEdgeIds.has(ref.edgeId)
              return (
                <div
                  key={ref.edgeId}
                  className={`ref-thumb-box ${isMentioned ? 'mentioned' : ''}`}
                  title={
                    isMentioned
                      ? `已在提示词中指代 ${refToken}（来自: ${ref.sourceNode.prompt || '素材'}）`
                      : `点击缩略图可在提示词中插入 ${refToken}（来自: ${ref.sourceNode.prompt || '素材'}）`
                  }
                >
                  <span
                    className="ref-num-badge"
                    style={{ cursor: 'pointer' }}
                    onClick={() => insertMentionToken(refToken)}
                  >
                    {ref.indexNumber}
                  </span>
                  {ref.sourceNode.kind === 'video' ? (
                    <div
                      onClick={() => insertMentionToken(refToken)}
                      style={{
                        width: 34,
                        height: 34,
                        borderRadius: 7,
                        background: 'rgba(168,85,247,0.22)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#d8b4fe',
                        cursor: 'pointer',
                      }}
                    >
                      <Film size={16} />
                    </div>
                  ) : (
                    ref.previewFilePath && (
                      <img
                        src={mediaFileUrl(ref.previewFilePath)}
                        alt={ref.label}
                        style={{ cursor: 'pointer' }}
                        onClick={() => insertMentionToken(refToken)}
                      />
                    )
                  )}
                  <select
                    className="ref-role-select"
                    value={ref.role}
                    onChange={e => onChangeEdgeRole(ref.edgeId, e.target.value as CanvasEdgeRole)}
                    title="切换该连线的参考角色"
                  >
                    {roleOptions.map(opt => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="ref-remove-btn"
                    title="断开此连线引用"
                    onClick={() => onRemoveEdge(ref.edgeId)}
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}

            <button
              type="button"
              className="ref-plus-tile"
              title="连接参考图（从画布选择或上传本地图片）"
              onClick={() => setPickerOpen(v => !v)}
            >
              <Plus size={16} />
            </button>

            {(!compact || hasWiredImages) && (
              <span style={{ fontSize: 11.5, color: '#8b95ab' }}>
                {activeNode
                  ? hasWiredImages
                    ? `已连线 ${connectedRefs.length} 个参考素材`
                    : activeNode.kind === 'video'
                      ? '文生视频节点（可从图片右侧拉线连入首帧）'
                      : '独立文生图节点（拉线连入图片即切换改图）'
                  : '单独新建（点击 + 或从图片右侧 (+) 拉线引用参考图）'}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="mini-btn"
              title="模型个性化参数与自定义 JSON"
              style={
                drawerOpen || activePersonalizedCount > 0
                  ? { borderColor: '#818cf8', background: 'rgba(99,102,241,0.18)', color: '#fff' }
                  : undefined
              }
              onClick={() => setDrawerOpen(v => !v)}
            >
              <MoreHorizontal size={14} />
              {activePersonalizedCount > 0 ? `(${activePersonalizedCount})` : ''}
            </button>

            {activeNode && (
              <button
                type="button"
                className="mini-btn"
                title="取消选中当前节点，回到纯粹的独立新建模式"
                onClick={onDeselectNode}
              >
                <X size={13} /> {!compact && '独立新建'}
              </button>
            )}

            {onToggleCollapsed && (
              <button
                type="button"
                className="mini-btn"
                title="收起底部创作台，扩大画布浏览空间"
                onClick={onToggleCollapsed}
              >
                <ChevronDown size={13} />
              </button>
            )}
          </div>
        </div>

        {/* Middle Row: Clean Prompt Textarea + @ Reference Thumbnail Picker + ✨ AI Prompt Optimization */}
        <div className="prompt-middle-wrap">
          {mentionState?.open && mentionCandidates.length > 0 && (
            <div className="mention-popover" onMouseDown={e => e.preventDefault()}>
              <div className="mention-popover-header">
                <span>选择要 @ 引用的参考素材（↑↓ 切换，回车插入）</span>
                <button
                  type="button"
                  className="mini-btn"
                  style={{ height: 20, padding: '0 5px' }}
                  onClick={() => setMentionState(null)}
                >
                  <X size={10} />
                </button>
              </div>
              <div className="mention-list">
                {mentionCandidates.map((cand, idx) => (
                  <button
                    key={cand.key}
                    type="button"
                    className={`mention-item ${idx === mentionState.activeIndex ? 'active' : ''}`}
                    onClick={() =>
                      insertMentionToken(
                        cand.token,
                        { start: mentionState.atStart, end: mentionState.cursorEnd },
                        cand.isWired ? undefined : cand.sourceNode,
                      )
                    }
                  >
                    <div className="mention-thumb-wrap">
                      {cand.kind === 'video' ? (
                        <div className="mention-video-icon">
                          <Film size={14} />
                        </div>
                      ) : (
                        cand.previewPath && (
                          <img src={mediaFileUrl(cand.previewPath)} alt={cand.token} />
                        )
                      )}
                    </div>
                    <div className="mention-item-info">
                      <div className="mention-item-top">
                        <span className="mention-token-tag">{cand.token}</span>
                        <span className={`mention-role-badge ${cand.isWired ? 'wired' : ''}`}>
                          {cand.roleLabel}
                        </span>
                      </div>
                      <div className="mention-item-desc">{cand.summary}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          <textarea
            ref={textareaRef}
            className={`prompt-textarea ${compact && !textareaFocused && !prompt.trim() ? 'compact-idle' : ''}`}
            onFocus={() => setTextareaFocused(true)}
            onBlur={() => {
              setTextareaFocused(false)
              setTimeout(() => setMentionState(null), 160)
            }}
            placeholder={
              effectiveKind === 'video'
                ? hasWiredImages
                  ? connectedRefs.length >= 2
                    ? '输入 @ 可直接选小图指代（如“从 @图1 平滑过渡到 @图2”，或留空点「✨ AI 看图写词」）...'
                    : '描述镜头运动与画面动态（输入 @ 可引用小图，或留空直接点右下角「✨ AI 看图写词」）...'
                  : '描述视频画面、运镜与光影动态（输入 @ 可直接引用画布素材，或点「✨ AI 润色」）...'
                : hasWiredImages
                  ? connectedRefs.length >= 2
                    ? '输入 @ 可选小图清晰指代（如“把 @图1 的角色放到 @图2 的背景中，保持光影融合”）...'
                    : '描述对连线参考图的修改要求（输入 @ 可选小图指代，或点「✨ AI 看图写词」）...'
                  : '输入想单独生成的画面描述（输入 @ 可直接引用画布图片，点「✨ AI 润色」自动扩写细节）...'
            }
            value={prompt}
            onChange={e => {
              const val = e.target.value
              const caret = e.target.selectionStart ?? val.length
              onChangePrompt(val)
              const before = val.slice(0, caret)
              const match = /(?:^|[^a-zA-Z0-9._-])[@＠]([^\s@＠，。、；：）)]{0,12})$/u.exec(before)
              if (match && (connectedRefs.length > 0 || selectableAssets.length > 0)) {
                const query = match[1] ?? ''
                const atStart = caret - query.length - 1
                setMentionState({
                  open: true,
                  query,
                  atStart,
                  cursorEnd: caret,
                  activeIndex: 0,
                })
              } else {
                setMentionState(null)
              }
            }}
            onKeyDown={e => {
              if (mentionState?.open && mentionCandidates.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  setMentionState(prev =>
                    prev
                      ? { ...prev, activeIndex: (prev.activeIndex + 1) % mentionCandidates.length }
                      : null,
                  )
                  return
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  setMentionState(prev =>
                    prev
                      ? {
                          ...prev,
                          activeIndex:
                            (prev.activeIndex - 1 + mentionCandidates.length) %
                            mentionCandidates.length,
                        }
                      : null,
                  )
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  const picked =
                    mentionCandidates[mentionState.activeIndex] ?? mentionCandidates[0]
                  if (picked) {
                    insertMentionToken(
                      picked.token,
                      { start: mentionState.atStart, end: mentionState.cursorEnd },
                      picked.isWired ? undefined : picked.sourceNode,
                    )
                  }
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setMentionState(null)
                  return
                }
              }
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault()
                if (submitting) return
                if (isDuplicateRunningSubmit) {
                  onBlockedDuplicateSubmit?.()
                  return
                }
                if (!extraJsonError && prompt.trim()) onSubmit()
              }
            }}
          />

          <div className="prompt-tools-bar">
            {previousPrompt !== undefined && (
              <button
                type="button"
                className="mini-btn"
                title="还原为润色前你输入的原始词"
                onClick={onUndoEnhance}
              >
                <RotateCcw size={11} /> 还原原词
              </button>
            )}

            {chatModels.length > 0 && (
              <select
                className="ghost-select"
                style={{
                  height: 26,
                  fontSize: 11.5,
                  maxWidth: 195,
                  color: '#a5b4fc',
                  border: '1px solid rgba(255,255,255,0.08)',
                }}
                value={enhanceModelId}
                onChange={e => onChangeEnhanceModel(e.target.value)}
                title="指定用于「✨ AI 提示词润色」的多模态看图大模型（已自动过滤仅保留支持看图的模型）"
              >
                <option value="">👁️ 润色模型: 自动</option>
                {Array.from(
                  chatModels.reduce((map, cm) => {
                    const vendor = cm.id.includes('/')
                      ? cm.id.split('/')[0]!.toUpperCase()
                      : 'OTHER'
                    const arr = map.get(vendor) ?? []
                    arr.push(cm)
                    map.set(vendor, arr)
                    return map
                  }, new Map<string, ChatModelItem[]>()),
                ).map(([vendor, list]) => (
                  <optgroup key={vendor} label={vendor}>
                    {list.map(cm => (
                      <option key={cm.id} value={cm.id}>
                        {cm.displayName}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            )}

            <button
              type="button"
              className="enhance-pill"
              data-tour="enhance"
              disabled={enhancing}
              title="调用选定的 LYRouter 文本/视觉大模型丰富构图、光影与镜头细节（若已连入参考图会自动看图润色）"
              onClick={() => void onEnhancePrompt()}
            >
              {enhancing ? (
                <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} />
              ) : (
                <Sparkles size={12} />
              )}
              {enhancing
                ? 'AI 润色中...'
                : !prompt.trim() && hasWiredImages
                  ? 'AI 看图写词'
                  : 'AI 提示词润色'}
            </button>
          </div>
        </div>

        {/* Bottom Row: Screenshot-2 Borderless Minimal Selects + Visual Ratio Box + White Circular (↑) Button */}
        <div className="dock-controls-row">
          <div className="dock-pills-left">
            <select
              className="ghost-select"
              value={selectedModel?.id ?? ''}
              onChange={e => onChangeModel(e.target.value)}
              title="选择 LYRouter 模型"
            >
              {groupedModels.map(([vendor, list]) => (
                <optgroup key={vendor} label={vendor}>
                  {list.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>

            {selectedModel?.dimensionConfig && (
              <AspectResolutionPicker
                config={selectedModel.dimensionConfig}
                paramValues={paramValues}
                onApplyDimensionParams={onBatchChangeParams}
              />
            )}

            {(selectedModel?.primaryFields ?? []).map(field => {
              const val = paramValues[field.key]

              if (field.control === 'boolean') {
                const boolVal = typeof val === 'boolean' ? val : undefined
                const isAudio = field.key === 'generate_audio'
                return (
                  <div
                    key={field.key}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      height: 28,
                      padding: '0 6px 0 7px',
                      borderRadius: 8,
                      border:
                        boolVal === true
                          ? '1px solid rgba(129, 140, 248, 0.55)'
                          : '1px solid rgba(255, 255, 255, 0.1)',
                      background:
                        boolVal === true
                          ? 'rgba(99, 102, 241, 0.18)'
                          : 'rgba(255, 255, 255, 0.04)',
                    }}
                    title={field.description || field.label}
                  >
                    {isAudio && (
                      <button
                        type="button"
                        onClick={() => onChangeParam(field.key, boolVal === true ? false : true)}
                        title="点击快速切换：带声音 / 无声音"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: 0,
                          border: 'none',
                          background: 'transparent',
                          color: boolVal === false ? '#94a3b8' : '#a5b4fc',
                          cursor: 'pointer',
                        }}
                      >
                        {boolVal === false ? <VolumeX size={13} /> : <Volume2 size={13} />}
                      </button>
                    )}
                    <select
                      className="ghost-select"
                      style={{
                        height: 26,
                        padding: '0 2px',
                        border: 'none',
                        background: 'transparent',
                        color: boolVal === true ? '#e0e7ff' : boolVal === false ? '#94a3b8' : undefined,
                      }}
                      value={boolVal === undefined ? '' : boolVal ? 'true' : 'false'}
                      onChange={e => {
                        const raw = e.target.value
                        onChangeParam(
                          field.key,
                          raw === '' ? undefined : raw === 'true',
                        )
                      }}
                    >
                      <option value="">{isAudio ? '声音: 默认' : field.label}</option>
                      <option value="true">{isAudio ? '带声音' : '开启'}</option>
                      <option value="false">{isAudio ? '无声音' : '关闭'}</option>
                    </select>
                  </div>
                )
              }

              const presetValues = new Set((field.options ?? []).map(o => String(o.value)))
              const isCustomNumeric =
                field.allowCustom &&
                val !== undefined &&
                val !== '' &&
                !presetValues.has(String(val))

              return (
                <div key={field.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <select
                    className="ghost-select"
                    style={{ maxWidth: 145 }}
                    title={field.description || field.label}
                    value={val === undefined ? '' : isCustomNumeric ? '__custom__' : String(val)}
                    onChange={e => {
                      const raw = e.target.value
                      if (raw === '') {
                        onChangeParam(field.key, undefined)
                      } else if (raw === '__custom__') {
                        onChangeParam(field.key, field.min ?? 5)
                      } else if (
                        field.key === 'seconds' ||
                        field.key === 'duration' ||
                        field.key === 'n'
                      ) {
                        onChangeParam(field.key, Number(raw))
                      } else {
                        onChangeParam(field.key, raw)
                      }
                    }}
                  >
                    <option value="">{field.label}</option>
                    {(field.options ?? []).map(opt => (
                      <option key={String(opt.value)} value={String(opt.value)}>
                        {opt.label}
                      </option>
                    ))}
                    {field.allowCustom && (
                      <option value="__custom__">
                        自定义 ({field.min ?? 2}~{field.max ?? 45}秒)
                      </option>
                    )}
                  </select>

                  {field.allowCustom && (
                    <input
                      type="number"
                      className="field-input"
                      style={{ width: 58, height: 26, padding: '2px 5px', fontSize: 11.5 }}
                      min={field.min ?? 2}
                      max={field.max ?? 45}
                      placeholder={`${field.min ?? 2}-${field.max ?? 45}s`}
                      title={field.description || `自定义秒数 (${field.min ?? 2}~${field.max ?? 45}s)`}
                      value={typeof val === 'number' && val > 0 ? String(val) : ''}
                      onChange={e => {
                        const raw = e.target.value.trim()
                        if (raw === '') {
                          onChangeParam(field.key, undefined)
                          return
                        }
                        const num = Math.round(Number(raw))
                        if (Number.isFinite(num)) {
                          const clamped = Math.min(
                            Math.max(num, field.min ?? 1),
                            field.max ?? 60,
                          )
                          onChangeParam(field.key, clamped)
                        }
                      }}
                    />
                  )}
                </div>
              )
            })}
          </div>

          {(() => {
            const isForkReady =
              !submitting &&
              (activeNode?.status === 'pending' || activeNode?.status === 'running') &&
              !isDuplicateRunningSubmit
            const showJustSubmitted = justSubmitted && !isForkReady && !submitting
            const showRunningLocked = !showJustSubmitted && (submitting || isDuplicateRunningSubmit)
            return (
              <button
                type="button"
                className={`circle-submit-btn ${showJustSubmitted ? 'just-submitted' : ''} ${
                  showRunningLocked ? 'running-locked' : ''
                }`}
                disabled={
                  submitting ||
                  Boolean(extraJsonError) ||
                  (!prompt.trim() &&
                    !(selectedModel?.id.toLowerCase().includes('nano-banana-3') && paramValues.task === 'UPSCALE') &&
                    !(selectedModel?.id.toLowerCase().includes('wan3.0') && hasWiredImages))
                }
                title={
                  submitting
                    ? '正在提交请求，请稍候…'
                    : isDuplicateRunningSubmit
                      ? '当前卡片正在生成中，已锁定防重复提交（修改提示词或切换模型后可并行新建对比卡）'
                      : isForkReady
                        ? '保留正在生成的原卡片，并在旁并行新建对比卡 (Cmd/Ctrl + Enter)'
                        : activeNode
                          ? '使用当前连线与参数生成该节点 (Cmd/Ctrl + Enter)'
                          : '在画布新建并立即生成 (Cmd/Ctrl + Enter)'
                }
                onClick={() => {
                  if (submitting) return
                  if (isDuplicateRunningSubmit) {
                    onBlockedDuplicateSubmit?.()
                    return
                  }
                  onSubmit()
                }}
              >
                {submitting ? (
                  <Loader2 size={17} style={{ animation: 'spin 1s linear infinite' }} />
                ) : showJustSubmitted ? (
                  <Check size={18} strokeWidth={2.8} />
                ) : isDuplicateRunningSubmit ? (
                  <Loader2 size={17} style={{ animation: 'spin 1.2s linear infinite' }} />
                ) : (
                  <ArrowUp size={18} strokeWidth={2.5} />
                )}
              </button>
            )
          })()}
        </div>
      </div>
    </div>
  )
}
