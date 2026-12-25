import { PRESET_LABELS, type PromptEnhancePreset } from '../../../src/prompt-enhance.js'
import { clipboardImageFiles } from '../utils/clipboard.js'
import React, { useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronUp,
  Film,
  Image as ImageIcon,
  Loader2,
  LocateFixed,
  Music2,
  SlidersHorizontal,
  WandSparkles,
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
  ParamFieldSpec,
} from '../types.js'
import { QWEN_IMAGE_3, SEEDANCE_26_FLASH, canvasExtraParams, videoReferenceProfile } from '../../../src/param-profiles.js'
import { BILLING_KEYS, DIMENSION_KEYS, canvasOverrideError, dimensionSource, dockSelection, SOURCE_LABELS } from '../../../src/canvas-dimensions.js'
import { hasFirstFrame, hasLastFrame } from '../../../src/video-dimensions.js'
import { planReferenceImages, videoCanvasWarning } from '../../../src/canvas-params.js'
import { missingReferences, missingReferenceWarning, type MissingReference } from '../../../src/replay-references.js'
import { displayRoleLabel, isVideoReferenceRole, roleNames } from '../../../src/canvas-roles.js'
import { AdvancedParamsDrawer } from './AdvancedParamsDrawer.js'
import { AspectResolutionPicker } from './AspectResolutionPicker.js'
import { AssetStrip } from './AssetStrip.js'
import { revealMention } from './picker-scroll.js'
import { audioSlots, audioIssue, audioDurationError, type AudioSlot } from '../../../src/audio-references.js'
import { formatAudioTime } from '../AudioPlayer.js'
import { AudioChip, AudioControls, audioRows } from './AudioReferences.js'

export interface PendingMentionInsertion {
  placeholder: string
  prevPrompt: string
  templatePrompt: string
  optimisticPrompt: string
  prefix: '图' | '视频' | '音频'
}

interface Props {
  collapsed?: boolean
  compact?: boolean
  chatBesideCanvas?: boolean
  onToggleCollapsed?: () => void
  /** Currently selected canvas node (undefined = pure standalone creation mode!). */
  activeNode?: CanvasNodeData
  targetNode?: CanvasNodeData
  onFocusTarget: (id: string) => void
  onSpawnEdit: () => void
  /** Incoming wired references into `activeNode`. */
  connectedRefs: ConnectedReferenceItem[]
  canUpscale: boolean
  /** Mode used when in standalone creation mode ('image' | 'video'). */
  standaloneKind: 'image' | 'video'
  onChangeStandaloneKind: (kind: 'image' | 'video') => void
  onDeselectNode: () => void
  catalogState: 'loading' | 'ready' | 'error' | 'unconfigured'
  recoveryLabel?: '继续查询' | '重新下载'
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
  onChangeAudioSlots: (slots: AudioSlot[]) => void
  onRepeatAudio?: (edgeId: string) => void
  onBatchChangeParams: (patch: Record<string, unknown>) => void
  rawExtraJson: string
  onChangeRawExtraJson: (text: string) => void
  onConvertImages: (plan: NonNullable<ReturnType<typeof planReferenceImages>>, extra: Record<string, unknown>) => void
  converting: boolean
  onChangeEdgeRole: (edgeId: string, role: CanvasEdgeRole) => void
  onRemoveEdge: (edgeId: string) => void
  onConnectCanvasImage: (
    sourceNode: CanvasNodeData,
    mentionInsertion?: PendingMentionInsertion,
  ) => Promise<{ ok: boolean; indexNumber?: number }> | void
  onUploadLocalReference: (file: File) => Promise<void>
  onRepairReference: (slot: MissingReference, file?: File) => Promise<void>
  onPasteImages: (files: File[]) => Promise<void>
  onEnhancePrompt: (preset: PromptEnhancePreset, audioCount: number) => Promise<void>
  enhancing: boolean
  previousPrompt?: string
  onUndoEnhance: () => void
  submitting: boolean
  justSubmitted?: boolean
  isDuplicateRunningSubmit?: boolean
  onBlockedDuplicateSubmit?: () => void
  onSubmit: () => void
}

function ReferenceRepair({ slot, repair }: { slot: MissingReference; repair: Props['onRepairReference'] }) {
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const video = slot.role === 'input_reference'
  return (
    <>
      <input hidden type="file" accept={video ? 'video/*' : 'image/*'} ref={fileInput}
        onChange={async e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (!file || busy) return
          setBusy(true)
          try { await repair(slot, file) } finally { setBusy(false) }
        }} />
      <button type="button" className="mini-btn" disabled={busy} onClick={() => fileInput.current?.click()}>
        {busy ? '正在导入…' : video ? '补回视频' : '补回图片'}
      </button>
      <button type="button" className="mini-btn" disabled={busy} onClick={() => void repair(slot)}>移除此项</button>
    </>
  )
}

function groupModelsByVendor<T extends { id: string }>(models: T[]): Array<[string, T[]]> {
  const map = new Map<string, T[]>()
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
]

const IMAGE_ROLES: Array<{ value: CanvasEdgeRole; label: string }> = [
  { value: 'edit_source', label: '源图' },
  { value: 'edit_extra', label: '参考图' },
  { value: 'mask', label: '蒙版' },
]

const PRESET_TAGS: Record<PromptEnhancePreset, string> = {
  auto: '', realistic: '写实', ad_poster: '海报', minimal_icon: '图标',
  figure_chibi: '手办', isometric_diorama: '微缩', knolling: '平铺',
  naked_3d: '裸眼 3D', plush_clay: '毛绒', surgical_edit: '局部改图', cinematic_video: '运镜',
}

// Keep the input open when a custom value crosses a preset, or while typing the first digit of 12.
function DurationControl({ field, value, onChange }: {
  field: ParamFieldSpec
  value: unknown
  onChange: (seconds: number | undefined) => void
}) {
  const min = field.min ?? 2
  const max = field.max ?? 45
  const current = value == null ? '' : String(value)
  const [requestedCustom, setRequestedCustom] = useState(false)
  const custom = requestedCustom ||
    (current !== '' && !field.options?.some(opt => String(opt.value) === current))
  const [editing, setEditing] = useState<string>()
  const bounded = (v: number) => Math.max(min, Math.min(max, Math.round(v)))
  return (
    <div className="duration-control">
      <select className="ghost-select" data-duration-select aria-label="视频时长"
        title={field.description || field.label}
        value={custom ? '__custom__' : current}
        onChange={e => {
          const raw = e.target.value
          setRequestedCustom(raw === '__custom__')
          setEditing(undefined)
          if (raw === '__custom__') onChange(bounded(Number(current) || min))
          else onChange(raw === '' ? undefined : Number(raw))
        }}>
        <option value="">{field.label}</option>
        {field.options?.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        <option value="__custom__">自定义</option>
      </select>
      {custom && (
        <input type="number" className="field-input" data-duration-custom
          min={min} max={max} step={1} aria-label="自定义秒数"
          placeholder={`${min}–${max}`} title={`自定义秒数（${min}–${max} 秒）`}
          value={editing ?? current}
          onChange={e => {
            const raw = e.target.value
            setRequestedCustom(true)
            setEditing(raw)
            onChange(raw === '' ? undefined : bounded(Number(raw)))
          }}
          onBlur={() => setEditing(undefined)}
        />
      )}
      {custom && <span className="duration-unit" aria-hidden="true">秒</span>}
    </div>
  )
}

export function PromptDock({
  collapsed = false,
  compact = false,
  chatBesideCanvas = false,
  onToggleCollapsed,
  activeNode,
  targetNode,
  onFocusTarget,
  onSpawnEdit,
  connectedRefs,
  canUpscale,
  standaloneKind,
  onChangeStandaloneKind,
  onDeselectNode,
  models,
  catalogState,
  recoveryLabel,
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
  onChangeAudioSlots,
  onRepeatAudio,
  onBatchChangeParams,
  rawExtraJson,
  onChangeRawExtraJson,
  onConvertImages,
  converting,
  onChangeEdgeRole,
  onRemoveEdge,
  onConnectCanvasImage,
  onUploadLocalReference,
  onRepairReference,
  onPasteImages,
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
  const [preset, setPreset] = useState<PromptEnhancePreset>('auto')
  const [panel, setPanel] = useState<'params' | 'assets' | 'enhance' | 'audio' | null>(null)
  const [audioDetailId, setAudioDetailId] = useState<string>()
  const drawerOpen = panel === 'params'
  const pickerOpen = panel === 'assets'
  const enhanceOpen = panel === 'enhance'
  const enhanceRoot = useRef<HTMLDivElement>(null)
  const enhanceTrigger = useRef<HTMLButtonElement>(null)
  const enhancePanelId = React.useId()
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
  const mentionListRef = useRef<HTMLDivElement>(null)
  const mentionListId = React.useId()

  React.useLayoutEffect(() => {
    const field = textareaRef.current
    if (!field) return
    // Keep CSS min/max heights in control on older embedded browsers too.
    if (!CSS.supports('field-sizing', 'content')) {
      field.style.height = 'auto'
      field.style.height = field.scrollHeight + 'px'
    }
    // A replacement (e.g. AI polish or undo) should be readable from the start.
    // While typing, let the browser keep the caret in view.
    if (document.activeElement !== field) field.scrollTop = 0
  }, [prompt, collapsed, compact])

  const effectiveKind = activeNode && activeNode.kind !== 'audio' ? activeNode.kind : standaloneKind
  const videoPresets: PromptEnhancePreset[] = ['auto', 'cinematic_video', 'realistic', 'isometric_diorama', 'figure_chibi']
  const availablePresets = effectiveKind === 'video'
    ? videoPresets : (Object.keys(PRESET_LABELS) as PromptEnhancePreset[]).filter(key => key !== 'cinematic_video')
  const effectivePreset = availablePresets.includes(preset) ? preset : 'auto'
  const videoLabels: Partial<Record<PromptEnhancePreset, string>> = {
    realistic: '写实纪实短片', isometric_diorama: '微缩移轴延时', figure_chibi: '3D 动画短片',
  }
  const targetFile = targetNode?.filePaths?.[targetNode.selectedIndex ?? 0] ?? targetNode?.filePath
  const visualRefs = useMemo(() => connectedRefs.filter(ref => ref.sourceNode.kind !== 'audio'), [connectedRefs])
  const hasWiredImages = visualRefs.length > 0
  const nanoBanana = effectiveKind === 'image' && selectedModelId.toLowerCase().includes('nano-banana-3')
  const presetTag = effectiveKind === 'video' && effectivePreset === 'figure_chibi'
    ? '动画' : PRESET_TAGS[effectivePreset]

  React.useEffect(() => {
    if (collapsed) setPanel(null)
  }, [collapsed])
  React.useEffect(() => {
    setPanel(current => current === 'audio' ? null : current)
  }, [activeNode?.id, selectedModelId])
  React.useEffect(() => {
    if (!enhanceOpen) return
    function dismissOutside(event: Event) {
      if (!enhanceRoot.current?.contains(event.target as Node)) setPanel(null)
    }
    function dismissOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopPropagation() // Keep the Harness pane in its current fullscreen state.
      setPanel(null)
      enhanceTrigger.current?.focus()
    }
    document.addEventListener('pointerdown', dismissOutside, true)
    document.addEventListener('focusin', dismissOutside)
    document.addEventListener('keydown', dismissOnEscape)
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true)
      document.removeEventListener('focusin', dismissOutside)
      document.removeEventListener('keydown', dismissOnEscape)
    }
  }, [enhanceOpen])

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
  const selectedModel = filteredModels.find(m => m.id === selectedModelId)
  const modelWarning = catalogState === 'loading' ? '正在加载模型…'
    : catalogState === 'unconfigured' ? '请先配置 LYRouter API Key'
    : catalogState === 'error' ? '模型加载失败，请刷新'
    : !selectedModel ? '模型不可用，请重新选择' : ''

  const groupedModels = useMemo(() => groupModelsByVendor(filteredModels), [filteredModels])

  const { extra, parsedExtra, extraJsonError, hasExtraDimensions } = useMemo(() => {
    const trimmed = rawExtraJson.trim()
    if (!trimmed) return {}
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { extraJsonError: '必须是 JSON 对象 { ... }' }
      }
      const hasExtraDimensions = DIMENSION_KEYS.some(key => Object.hasOwn(parsed, key))
      if (nanoBanana && parsed.task === 'UPSCALE' && !canUpscale) {
        return { hasExtraDimensions, extraJsonError: '高清超分需先添加参考图，或移除 JSON 中的 task 参数' }
      }
      const extra = canvasExtraParams(selectedModelId, parsed)
      let extraJsonError = canvasOverrideError(selectedModelId, paramValues, extra)
      // Don't display an out-of-range JSON value that the transport would
      // silently clamp, e.g. a 30-second request on a 15-second model.
      for (const field of selectedModel?.primaryFields ?? []) {
        if (extraJsonError || (field.key !== 'seconds' && field.key !== 'n')) continue
        const value = extra[field.key]
        if (value == null || field.options?.some(option => option.value === value)) continue
        if (field.key === 'seconds' && dimensionSource(selectedModelId, 'video', { ...paramValues, ...extra }) === 'edit') continue
        if (!Number.isInteger(value) || (field.min != null && Number(value) < field.min) ||
            (field.max != null && Number(value) > field.max)) {
          extraJsonError = `扩展 JSON 中的 ${field.key} 超出可用范围，请在${field.label}中重新选择。`
        }
      }
      return { extra, parsedExtra: parsed, extraJsonError, hasExtraDimensions }
    } catch {
      return { extraJsonError: 'JSON 语法错误' }
    }
  }, [rawExtraJson, nanoBanana, canUpscale, selectedModelId, selectedModel, paramValues])

  const effectiveParams = { ...paramValues, ...extra }
  const controls = selectedModelId === SEEDANCE_26_FLASH && !extraJsonError ? effectiveParams : paramValues
  function changePrimary(key: string, value: unknown) {
    // Changing the picker replaces only its own JSON setting. Work with the
    // unfiltered object so unknown options and media survive this edit.
    if (parsedExtra && BILLING_KEYS.includes(key) &&
        (Object.hasOwn(parsedExtra, key) || (key === 'seconds' && Object.hasOwn(parsedExtra, 'duration')))) {
      const next = { ...parsedExtra }
      delete next[key]
      if (key === 'seconds') delete next.duration
      onChangeRawExtraJson(Object.keys(next).length ? JSON.stringify(next, null, 2) : '')
    }
    onChangeParam(key, value)
  }
  const media = videoReferenceProfile(selectedModelId)
  const audio = useMemo(() => effectiveKind === 'video' ? audioSlots(paramValues) : [], [effectiveKind, paramValues])
  const audioInJson = effectiveKind === 'video' && !!extra && Object.hasOwn(extra, 'reference_audio')
  const jsonAudioOnly = audioInJson && !audio.length
  const displayedAudio = useMemo(() => jsonAudioOnly ? audioSlots(extra ?? {}) : audio, [jsonAudioOnly, extra, audio])
  const canAddAudio = effectiveKind === 'video' && !!media?.maxAudios
  const audioItems = useMemo(() => audioRows(displayedAudio, connectedRefs), [displayedAudio, connectedRefs])
  const audioDetail = panel === 'audio' ? audioItems.find(item => item.slot.slotId === audioDetailId) : undefined
  const audioOnlyEmpty = !!audioItems.length && !hasWiredImages && !prompt.trim()
  const hasReferences = !!audioItems.length || hasWiredImages
  const audioWarning = displayedAudio.length && !canAddAudio
    ? '当前模型不支持参考音频，请移除或更换模型。'
    : audioIssue(displayedAudio) || audioDurationError(selectedModelId, audioItems.map(item => item.durationMs))
  const manageAudio = () => {
    setPanel('params')
    requestAnimationFrame(() => {
      const field = document.querySelector<HTMLElement>(jsonAudioOnly ? '#extra-params-json' : '.audio-fields')
      field?.focus({ preventScroll: true })
      field?.scrollIntoView({ block: 'nearest' })
    })
  }
  const canAddVideo = effectiveKind === 'video' && media?.maxVideos !== 0
  const audioAccept = '.mp3,.wav,audio/mpeg,audio/wav,audio/x-wav'
  const fileAccept = [canAddVideo ? 'image/*,video/*' : 'image/*', ...(canAddAudio ? [audioAccept] : [])].join(',')
  const pickFile = (accept = fileAccept) => {
    if (!fileInputRef.current) return
    fileInputRef.current.accept = accept
    fileInputRef.current.click()
  }
  const addReferenceLabel = canAddVideo ? '添加参考素材' : '添加参考图'
  const roles = connectedRefs.map(ref => ref.role)
  const source = dimensionSource(selectedModelId, effectiveKind, effectiveParams, roles)
  const isUpscale = source === 'upscale'
  const needsVideo = source === 'edit' || source === 'extend'
  const unlinked = paramValues._agentUnlinkedVideoRefs
  const hasVideo = Boolean(effectiveParams.input_reference || paramValues._inputReferencePath ||
    (Array.isArray(unlinked) && unlinked.some(ref => isVideoReferenceRole(ref?.role) && ref.path)) ||
    connectedRefs.some(ref => ref.sourceNode.kind === 'video' || isVideoReferenceRole(ref.role)))
  const dimensionConfig = selectedModel?.dimensionConfig
  const selection = dimensionConfig && dockSelection(dimensionConfig, effectiveParams, source)
  const editingImage = hasWiredImages || Boolean(paramValues._agentUnlinkedImageRefs || paramValues._imagePath)
  const imageRefs = effectiveParams._agentUnlinkedImageRefs
  const hasImageRole = (role: CanvasEdgeRole) =>
    connectedRefs.some(ref => ref.role === role && ref.previewFilePath) ||
    (Array.isArray(imageRefs) && imageRefs.some(ref => ref?.role === role && ref?.path))
  const hasBase = hasImageRole('edit_source') || Boolean(effectiveParams._imagePath)
  const missingFrame = paramValues._needsFirstFrame === true && !hasFirstFrame(effectiveParams) &&
    !connectedRefs.some(ref => ref.role === 'first_frame')
  const missingLast = paramValues._needsLastFrame === true && !hasLastFrame(effectiveParams) &&
    !connectedRefs.some(ref => ref.role === 'last_frame')
  const roleWarning = effectiveKind === 'video' && videoCanvasWarning(selectedModelId, effectiveParams, roles)
  const gap = missingReferences(paramValues)[0]
  const taskWarning = gap ? missingReferenceWarning(paramValues) : missingFrame
    ? '原首帧未保存，请重新添加首帧'
    : missingLast ? '原尾帧未保存，请重新添加尾帧'
    : paramValues._needsSourceImage && !hasBase ? '原底图未保存，请重新添加底图'
    : paramValues._needsMask && !hasImageRole('mask') ? '原蒙版未保存，请重新添加蒙版'
    : needsVideo && !hasVideo ? '视频编辑和延长需要参考视频，请连接视频卡片。'
    : source === 'mask' && effectiveParams.task ? '蒙版不能与其他任务同时使用，请切换到常规生成或移除蒙版'
    : source === 'layers' && !canUpscale ? '图层拆分需要一张底图，请添加参考图或关闭图层拆分'
    : selection?.unsupportedTier ? '原清晰度档位不可用，请重新选择清晰度'
    : dimensionConfig?.mode === 'aspect-ratio-and-area' && effectiveParams.disable_prompt_enhanced === true &&
        selection?.ratio === 'auto' ? '使用原提示词时，请选择固定比例或填写具体像素尺寸'
    : selectedModelId === QWEN_IMAGE_3 && editingImage && effectiveParams.prompt_extend_mode === 'agent'
      ? '改图不能使用 Agent 扩写，请切换为直接扩展或默认模式'
      : audioWarning || roleWarning || extraJsonError
  const conversion = roleWarning && taskWarning === roleWarning && !extraJsonError
    ? planReferenceImages(selectedModelId, paramValues, roles, extra) : undefined
  const drawerModel = selectedModel && !canUpscale && selectedModelId.includes('seedream')
    ? { ...selectedModel, advancedFields: selectedModel.advancedFields.filter(field => field.key !== 'layer_decomposition') }
    : selectedModel && selectedModelId === QWEN_IMAGE_3 && editingImage
    ? { ...selectedModel, advancedFields: selectedModel.advancedFields.map(field => field.key === 'prompt_extend_mode'
        ? { ...field, options: field.options?.filter(option => option.value !== 'agent') } : field) }
    : selectedModel

  // The keyboard shortcut and the button must enforce the same reference and prompt requirements.
  const canSubmit = !submitting && !converting && (Boolean(recoveryLabel) || (!modelWarning && !isDuplicateRunningSubmit && !extraJsonError && !taskWarning &&
    (isUpscale ? canUpscale : Boolean(prompt.trim()) ||
      (selectedModelId.toLowerCase().includes('wan3.0') && hasWiredImages))))

  const activePersonalizedCount = useMemo(() => {
    const advKeys = new Set((selectedModel?.advancedFields ?? []).map(f => f.key))
    let count = audio.length > 0 ? 1 : 0
    for (const [k, v] of Object.entries(paramValues)) {
      if (advKeys.has(k) && v !== undefined && v !== '') count++
    }
    if (rawExtraJson.trim() && !extraJsonError) count++
    return count
  }, [selectedModel, audio.length, paramValues, rawExtraJson, extraJsonError])

  const roleOptions = effectiveKind === 'video' ? VIDEO_ROLES : IMAGE_ROLES

  const selectableAssets = useMemo(
    () =>
      canvasAssets.filter(a => {
        if (a.id === activeNode?.id) return false
        return a.kind === 'image' || (canAddVideo && a.kind === 'video') || (canAddAudio && a.kind === 'audio')
      }),
    [activeNode?.id, canvasAssets, canAddVideo, canAddAudio],
  )

  const connectedSourceIds = useMemo(
    () => new Set(connectedRefs.map(r => r.sourceNode.id)),
    [connectedRefs],
  )

  const mentionCandidates = useMemo(() => {
    const q = mentionState?.query.trim().toLowerCase() ?? ''
    const wiredItems = visualRefs.map(ref => {
      const token = ref.sourceNode.kind === 'video' ? `@视频${ref.indexNumber}` : `@图${ref.indexNumber}`
      return {
        key: `wired_${ref.edgeId}`,
        token,
        isWired: true as const,
        indexNumber: ref.indexNumber,
        roleLabel: displayRoleLabel(ref),
        aliases: [ref.label, ...roleNames(ref.role)],
        kind: ref.sourceNode.kind,
        previewPath: ref.previewFilePath || ref.sourceNode.filePath,
        summary: ref.sourceNode.prompt || '参考素材',
        sourceNode: ref.sourceNode,
      }
    })
    const audioMentions = audioItems.map(row => ({
      key: 'audio_' + row.slot.slotId,
      token: row.token,
      isWired: true as const,
      roleLabel: row.label,
      aliases: ['参考音频', row.label],
      kind: 'audio' as const,
      summary: row.name + (row.durationMs ? ' · ' + formatAudioTime(row.durationMs) : ''),
    }))
    const unwiredItems = selectableAssets
      .filter(a => !connectedSourceIds.has(a.id))
      .map(asset => {
        const nextUnwiredNum = (asset.kind === 'audio' ? audioItems.length : visualRefs.length) + 1
        const prefix = asset.kind === 'video' ? '视频' : asset.kind === 'audio' ? '音频' : '图'
        const token = `@${prefix}${nextUnwiredNum}`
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
    const all = [...wiredItems, ...audioMentions, ...unwiredItems]
    if (!q) return all
    return all.filter(
      item =>
        item.token.toLowerCase().includes(q) ||
        item.roleLabel.toLowerCase().includes(q) ||
        (item.isWired && item.aliases.some(name => name?.toLowerCase().includes(q))) ||
        item.summary.toLowerCase().includes(q),
    )
  }, [visualRefs, audioItems, connectedSourceIds, mentionState?.query, selectableAssets])

  const mentionIndex = Math.min(mentionState?.activeIndex ?? 0, mentionCandidates.length - 1)
  const activeMention = mentionState?.open ? mentionCandidates[mentionIndex] : undefined
  React.useLayoutEffect(() => {
    const list = mentionListRef.current
    if (!list) return
    revealMention(list, mentionIndex)
  }, [mentionIndex, activeMention?.key, mentionState?.query, collapsed])

  const mentionedEdgeIds = useMemo(() => {
    const set = new Set<string>()
    if (!prompt.trim() || visualRefs.length === 0) return set
    for (const ref of visualRefs) {
      const prefix = ref.sourceNode.kind === 'video' ? '视频' : '图'
      const re = new RegExp(`@${prefix}${ref.indexNumber}(?!\\d)`)
      if (re.test(prompt)) set.add(ref.edgeId)
    }
    return set
  }, [visualRefs, prompt])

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
      const prefix = autoConnectNode.kind === 'video' ? '视频' : autoConnectNode.kind === 'audio' ? '音频' : '图'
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

  const assetSelected = !activeNode && (targetNode?.source === 'upload' || targetNode?.source === 'frame-capture')
  const editImage = targetNode?.status === 'completed' && targetNode.kind === 'image' && targetFile && (
    <button type="button" className="mini-btn dock-spawn-edit" data-dock-spawn-edit
      title={assetSelected
        ? `新建图片改图草稿，保留当前${standaloneKind === 'video' ? '视频' : '图片'}草稿，退出选中即可返回`
        : '用当前图片新建改图草稿'}
      onClick={onSpawnEdit}>
      <WandSparkles size={12} /> 以此图改图
    </button>
  )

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
                  ? '编辑视频卡片'
                  : '编辑图片卡片'
                : effectiveKind === 'video'
                  ? '生视频'
                  : '生图'}
            </span>
            <span className="dock-collapsed-preview">
              {prompt.trim() || (isUpscale ? '高清超分' : '展开创作台，输入提示词或调整参数')}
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
        accept={fileAccept}
        style={{ display: 'none' }}
        onChange={e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          e.target.accept = fileAccept
          if (file) {
            setPanel(null)
            void onUploadLocalReference(file)
          }
        }}
      />

      {pickerOpen && (
        <div className="advanced-drawer asset-picker">
          <div className="drawer-header">
            <strong>{canAddAudio ? '选择参考素材（图片 / 视频 / 音频）' :
              canAddVideo ? '选择参考素材（图片 / 视频）' : '选择画布参考图'}</strong>
            <div>
              {canAddAudio && <button type="button" className="mini-btn" onClick={() => pickFile(audioAccept)}>
                <Music2 size={12} /> 添加本地音频
              </button>}
              <button type="button" className="mini-btn" onClick={() => pickFile()}>
                <Upload size={12} /> {canAddVideo ? '上传本地素材' : '上传本地图片'}
              </button>
              <button type="button" className="mini-btn" aria-label="关闭素材选择" onClick={() => setPanel(null)}>
                <X size={12} />
              </button>
            </div>
          </div>

          {selectableAssets.length > 0 ? (
            <AssetStrip>
              {selectableAssets.map(asset => {
                const assetFile = asset.filePaths?.[asset.selectedIndex ?? 0] ?? asset.filePath
                const name = asset.prompt || assetFile?.split('/').pop() || '画布素材'
                return (
                  <button key={asset.id} className="asset-tile" type="button" title={name}
                    onClick={() => {
                      void onConnectCanvasImage(asset)
                      setPanel(null)
                    }}>
                    {asset.kind === 'audio' ? (
                      <span className="asset-audio">
                        <Music2 size={22} aria-label="音频" />
                        <span>{formatAudioTime(asset.durationMs)}</span>
                      </span>
                    ) : asset.kind === 'video' ? (
                      <span className="asset-video">
                        <video src={mediaFileUrl(assetFile)} preload="metadata" muted playsInline
                          draggable={false} aria-hidden="true" />
                        <Film size={14} aria-label="视频" />
                      </span>
                    ) : (
                      <img src={mediaFileUrl(assetFile)} alt="" draggable={false} />
                    )}
                    <span className="asset-caption">{name}</span>
                  </button>
                )
              })}
            </AssetStrip>
          ) : (
            <div style={{ fontSize: 12, color: '#939eb4' }}>
              暂无可用素材，可上传本地文件。
            </div>
          )}
        </div>
      )}

      {audioDetail && (
        <AudioControls row={audioDetail} slots={displayedAudio} onMove={onChangeAudioSlots}
          onEditJson={jsonAudioOnly ? manageAudio : undefined}
          onRepeat={canAddAudio && audioDetail.slot.kind === 'wired' && onRepeatAudio
            ? () => {
                setPanel(null)
                if (audioDetail.slot.kind === 'wired') onRepeatAudio(audioDetail.slot.edgeId)
              } : undefined}
          onClose={() => setPanel(null)} />
      )}

      {drawerOpen && (
        <AdvancedParamsDrawer
          key={`${activeNode?.id ?? 'new'}:${selectedModelId}`}
          model={drawerModel}
          audio={audio}
          inJson={audioInJson}
          onChangeAudioSlots={onChangeAudioSlots}
          values={controls}
          onChangeValue={onChangeParam}
          rawExtraJson={rawExtraJson}
          onChangeRawExtraJson={onChangeRawExtraJson}
          extraJsonError={extraJsonError}
          onClose={() => setPanel(null)}
        />
      )}

      <div className="dock-panel" data-tour="dock">
        {taskWarning && !recoveryLabel && !submitting && (
          <div role="alert" className="dock-input-warning">
            <span>{taskWarning}</span>
            {gap && <ReferenceRepair key={JSON.stringify([activeNode?.id, selectedModelId, gap])}
              slot={gap} repair={onRepairReference} />}
            {!gap && (audio.length > 0 || audioInJson) && (
              <button type="button" className="mini-btn" onClick={manageAudio}>管理参考音频</button>
            )}
            {conversion && (
              <button type="button" className="mini-btn convert-refs" disabled={submitting || converting}
                title="保留素材顺序和提示词，取消首尾帧约束，不会自动生成"
                onClick={() => onConvertImages(conversion, extra ?? {})}>全部转为参考图</button>
            )}
            {!gap && missingLast && !activeNode &&
              <button type="button" className="mini-btn" onClick={() => onChangeParam('_needsLastFrame', undefined)}>取消尾帧</button>}
            {!gap && missingFrame && !activeNode &&
              <button type="button" className="mini-btn" onClick={() => onChangeParam('_needsFirstFrame', undefined)}>取消首帧</button>}
          </div>
        )}
        {(submitting || (!taskWarning && (activeNode?.status === 'pending' || activeNode?.status === 'running'))) && (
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
                  正在生成，请勿重复提交。修改提示词、模型或有效参数后可并行生成。
                </span>
              </>
            ) : (
              <>
                <Sparkles size={13} style={{ flexShrink: 0 }} />
                <span>原卡仍在生成，点击「并行生成」可新建对比卡。</span>
              </>
            )}
          </div>
        )}

        {assetSelected && !submitting && (
          <div className="dock-asset-status">
            <span role="status">仅选中，尚未引用
              <span className="dock-asset-hint">{targetNode.kind === 'audio' && !canAddAudio
                ? effectiveKind === 'image' ? ' · 切换到生视频后可引用' : ' · 当前模型不支持参考音频'
                : targetNode.kind === 'video' && !canAddVideo
                ? effectiveKind === 'image' ? ' · 切换到生视频后可引用' : ' · 当前模型不支持参考视频'
                : ' · 用 + 或 @ 添加'}</span>
            </span>
            {editImage}
          </div>
        )}

        {/* Keep the current target visually separate from its inputs. */}
        <div className="dock-top-row" data-asset-selected={assetSelected || undefined}>
          <div className="ref-thumbs-list" data-audio={!!audioItems.length || undefined}>
            {targetNode && (
              <div className="dock-target-group">
                <button type="button" className="dock-target-thumb" title={`定位当前目标卡片（${targetNode.status === 'draft' ? '待生成' : targetNode.status === 'running' || targetNode.status === 'pending' ? '生成中' : targetNode.status === 'failed' ? '失败' : '已完成'}）`} onClick={() => onFocusTarget(targetNode.id)}>
                  {targetNode.status === 'completed' && targetNode.kind === 'image' && targetFile
                    ? <img src={mediaFileUrl(targetFile)} alt="当前目标" />
                    : targetNode.status === 'running' || targetNode.status === 'pending' ? <Loader2 size={16} />
                    : targetNode.status === 'failed' ? <X size={16} />
                    : targetNode.kind === 'audio' ? <Music2 size={16} />
                    : targetNode.kind === 'video' ? <Film size={16} /> : <ImageIcon size={16} />}
                  <LocateFixed className="dock-target-marker" size={13} aria-hidden="true" />
                </button>
                {!assetSelected && editImage}
                <span className="dock-top-divider" aria-hidden="true" />
              </div>
            )}
            {!activeNode && (
              <div className="mode-tabs">
                <button
                  type="button"
                  className={`mode-tab ${standaloneKind === 'image' ? 'active' : ''}`}
                  aria-pressed={standaloneKind === 'image'}
                  onClick={() => onChangeStandaloneKind('image')}
                >
                  <ImageIcon size={13} /> 生图
                </button>
                <button
                  type="button"
                  className={`mode-tab ${standaloneKind === 'video' ? 'active' : ''}`}
                  aria-pressed={standaloneKind === 'video'}
                  onClick={() => onChangeStandaloneKind('video')}
                >
                  <Film size={13} /> 生视频
                </button>
              </div>
            )}

            {visualRefs.map(ref => {
              const refToken =
                ref.sourceNode.kind === 'video' ? `@视频${ref.indexNumber}` : `@图${ref.indexNumber}`
              const isMentioned = mentionedEdgeIds.has(ref.edgeId)
              const label = displayRoleLabel(ref)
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
                        alt={label}
                        style={{ cursor: 'pointer' }}
                        onClick={() => insertMentionToken(refToken)}
                      />
                    )
                  )}
                  {effectiveKind === 'video' && ref.sourceNode.kind === 'video' ? (
                    <span className="ref-role-static" title={label}>
                      {label === '参考视频' ? label : `参考视频 · ${label}`}
                    </span>
                  ) : (
                    <select
                      className="ref-role-select"
                      value={ref.role}
                      disabled={converting}
                      onChange={e => onChangeEdgeRole(ref.edgeId, e.target.value as CanvasEdgeRole)}
                      title="切换该连线的参考角色"
                    >
                      {roleOptions.filter(opt => media?.maxImages !== 0 || opt.value === 'first_frame' || opt.value === ref.role).map(opt => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  )}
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

            {audioItems.map(item => (
              <AudioChip key={item.slot.slotId} row={item} prompt={prompt} active={item === audioDetail}
                onInsert={() => insertMentionToken(item.token)}
                onOpen={() => {
                  if (item.missing) { manageAudio(); return }
                  setAudioDetailId(item.slot.slotId)
                  setPanel(item === audioDetail ? null : 'audio')
                }}
                onRemove={jsonAudioOnly ? undefined : () => {
                  if (item === audioDetail) setPanel(null)
                  onChangeAudioSlots(audio.filter(slot => slot.slotId !== item.slot.slotId))
                }} />
            ))}

            <button
              type="button"
              className={`ref-plus-tile${hasReferences ? '' : ' with-label'}`}
              aria-expanded={pickerOpen}
              aria-label={hasReferences ? '继续添加参考素材' : addReferenceLabel}
              title={hasReferences ? '继续添加参考素材' :
                `从画布选择${canAddAudio ? '图片、视频或音频' : canAddVideo ? '图片或视频' : '图片'}，或上传本地文件。也可按 Cmd/Ctrl+V 粘贴图片`}
              onClick={() => setPanel(pickerOpen ? null : 'assets')}
            >
              <Plus size={15} />
              {!hasReferences && <span>添加<span className="ref-label-detail">{canAddVideo ? '参考素材' : '参考图'}</span></span>}
            </button>
          </div>

          <div className="dock-panel-controls">
            {targetNode && (
              <button
                type="button"
                className="mini-btn"
                title="退出当前卡片编辑，回到新建模式"
                aria-label="退出选中"
                onClick={onDeselectNode}
              >
                <X size={13} /> {!compact && '退出选中'}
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
              <div className="mention-list" id={mentionListId} role="listbox" aria-label="引用参考素材" ref={mentionListRef}>
                {mentionCandidates.map((cand, idx) => (
                  <button
                    key={cand.key}
                    type="button"
                    id={`${mentionListId}-${idx}`}
                    role="option"
                    aria-selected={idx === mentionIndex}
                    tabIndex={-1}
                    className={`mention-item ${idx === mentionIndex ? 'active' : ''}`}
                    onClick={() =>
                      insertMentionToken(
                        cand.token,
                        { start: mentionState.atStart, end: mentionState.cursorEnd },
                        cand.isWired ? undefined : cand.sourceNode,
                      )
                    }
                  >
                    <div className="mention-thumb-wrap">
                      {cand.kind === 'audio' ? (
                        <div className="mention-video-icon audio"><Music2 size={14} /></div>
                      ) : cand.kind === 'video' ? (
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
            aria-controls={activeMention ? mentionListId : undefined}
            aria-activedescendant={activeMention ? `${mentionListId}-${mentionIndex}` : undefined}
            className={`prompt-textarea dock-textarea ${compact && !textareaFocused && !prompt.trim() ? 'compact-idle' : ''}`}
            onPaste={e => {
              const files = clipboardImageFiles(e.clipboardData)
              if (!files.length) return
              e.preventDefault()
              e.stopPropagation()
              void onPasteImages(files)
            }}
            onFocus={() => setTextareaFocused(true)}
            onBlur={() => {
              setTextareaFocused(false)
              setTimeout(() => {
                if (document.activeElement !== textareaRef.current) setMentionState(null)
              }, 160)
            }}
            placeholder={
              isUpscale
                ? '高清超分无需填写提示词，点击右下角放大…'
                : effectiveKind === 'video'
                  ? hasWiredImages
                    ? '描述画面动态与运镜过渡（留空可点「✨ 看图写词」）…'
                    : '描述主体动作、运镜与光影，输入 @ 引用素材…'
                  : connectedRefs.length >= 2
                    ? '描述多图融合要求（可用 @图1 @图2 指代不同素材）…'
                    : hasWiredImages
                      ? '描述修改要求（如换背景、改风格、局部调整）…'
                      : '描述画面内容，输入 @ 引用素材，支持直接粘贴图片…'
            }
            value={prompt}
            onChange={e => {
              const val = e.target.value
              const caret = e.target.selectionStart ?? val.length
              onChangePrompt(val)
              const before = val.slice(0, caret)
              const match = /(?:^|[^a-zA-Z0-9._-])[@＠]([^\s@＠，。、；：）)]{0,12})$/u.exec(before)
              if (match && (hasReferences || selectableAssets.length > 0)) {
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
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (mentionState?.open && activeMention) {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  e.stopPropagation()
                  const step = e.key === 'ArrowDown' ? 1 : -1
                  const count = mentionCandidates.length
                  setMentionState(prev => {
                    if (!prev) return null
                    const current = Math.min(prev.activeIndex, count - 1)
                    return { ...prev, activeIndex: (current + step + count) % count }
                  })
                  return
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault()
                  e.stopPropagation()
                  insertMentionToken(
                    activeMention.token,
                    { start: mentionState.atStart, end: mentionState.cursorEnd },
                    activeMention.isWired ? undefined : activeMention.sourceNode,
                  )
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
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
                if (canSubmit) onSubmit()
              }
            }}
          />

          <div className="prompt-tools-bar">
            {chatBesideCanvas && !targetNode && !hasReferences && !prompt.trim() &&
              previousPrompt === undefined && !panel && !submitting && (
              <span className="dock-chat-hint" title="试试对 DeepSeek 说「用 LYRouter 生成一段海边日落的视频」，作品会自动同步到画布。">
                <ArrowLeft size={14} aria-hidden="true" />左侧对话也能生图、生视频
              </span>
            )}
            {previousPrompt !== undefined && (
              <button
                type="button"
                className="mini-btn"
                title="还原为润色前你输入的原始词"
                onClick={onUndoEnhance}
              >
                <RotateCcw size={11} /> 还原
              </button>
            )}

            <div className="enhance-split-pill" ref={enhanceRoot}>
              <button
                type="button"
                className="enhance-pill"
                data-tour="enhance"
                disabled={enhancing || isUpscale || audioOnlyEmpty}
                title={isUpscale ? '高清超分无需润色提示词' : audioOnlyEmpty
                  ? '请先输入提示词或添加参考画面后再润色' : '根据提示词和参考素材润色创作描述'}
                onClick={() => {
                  setPanel(null)
                  void onEnhancePrompt(effectivePreset, audioItems.length)
                }}
              >
                {enhancing ? <Loader2 size={13} className="enhance-spinner" /> : <Sparkles size={13} />}
                {enhancing ? '润色中…' : !isUpscale && !prompt.trim() && hasWiredImages ? '看图写词' : 'AI 润色'}
                {!enhancing && !isUpscale && presetTag && ` · ${presetTag}`}
              </button>
              <button
                ref={enhanceTrigger}
                type="button"
                className="enhance-config-trigger"
                data-enhance-config-trigger
                aria-expanded={enhanceOpen}
                aria-controls={enhanceOpen ? enhancePanelId : undefined}
                aria-label="润色设置"
                title="选择润色方向和润色模型"
                disabled={enhancing || isUpscale}
                onClick={() => setPanel(enhanceOpen ? null : 'enhance')}
              >
                <ChevronDown size={13} />
              </button>
              {enhanceOpen && (
                <div className="enhance-popover" id={enhancePanelId} role="group" aria-label="润色设置">
                  <div className="enhance-heading">润色方向</div>
                  <div className="enhance-presets">
                    {availablePresets.map(key => (
                      <button type="button" key={key} data-enhance-preset={key}
                        aria-pressed={effectivePreset === key}
                        onClick={() => {
                          setPreset(key)
                          setPanel(null)
                          enhanceTrigger.current?.focus()
                        }}>
                        {effectiveKind === 'video' ? videoLabels[key] ?? PRESET_LABELS[key] : PRESET_LABELS[key]}
                      </button>
                    ))}
                  </div>
                  <label className="enhance-model-row">
                    润色模型
                    <select className="ghost-select enhance-select" aria-label="润色模型" value={enhanceModelId}
                      onChange={e => onChangeEnhanceModel(e.target.value)}>
                      <option value="">自动推荐</option>
                      {groupModelsByVendor(chatModels).map(([vendor, list]) => (
                        <optgroup key={vendor} label={vendor}>
                          {list.map(cm => (
                            <option key={cm.id} value={cm.id}>{cm.displayName}</option>
                          ))}
                        </optgroup>
                      ))}
                    </select>
                  </label>
                </div>
              )}
            </div>
          </div>
        </div>

        <div className="dock-controls-row">
          <div className="dock-pills-left">
            <select
              className="ghost-select"
              value={selectedModelId}
              onChange={e => onChangeModel(e.target.value)}
              title="选择 LYRouter 模型"
            >
              {!selectedModel && <option disabled value={selectedModelId}>{modelWarning}（{selectedModelId}）</option>}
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

            {source === 'mask' ? <span className="duration-unit">{SOURCE_LABELS.mask}</span> : dimensionConfig && (
              <AspectResolutionPicker
                config={dimensionConfig}
                source={source}
                paramValues={effectiveParams}
                hasExtraDimensions={hasExtraDimensions}
                onApplyDimensionParams={onBatchChangeParams}
              />
            )}

            {(selectedModel?.primaryFields ?? []).map(field => {
              if (source === 'edit' && field.key === 'seconds') {
                return <span key={field.key} className="duration-unit">沿用源时长</span>
              }
              const selected = controls[field.key] ?? (field.key === 'seconds' ? controls.duration : undefined)
              const val = selected ?? (BILLING_KEYS.includes(field.key) ? extra?.[field.key] : undefined)

              if (field.control === 'boolean') {
                const boolVal = typeof val === 'boolean' ? val : undefined
                const isAudio = field.key === 'generate_audio'
                return (
                  <div
                    key={field.key}
                    className="dock-toggle"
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
                        onClick={() => changePrimary(field.key, boolVal === true ? false : true)}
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
                        changePrimary(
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

              if (field.allowCustom) {
                return (
                  <DurationControl key={`${activeNode?.id ?? 'new'}:${selectedModelId}:${field.key}`}
                    field={field} value={val} onChange={v => changePrimary(field.key, v)} />
                )
              }

              const isTask = field.key === 'task'
              return (
                <select key={field.key} className="ghost-select dock-option"
                  data-task-select={isTask || undefined}
                  aria-label={isTask ? '任务模式' : field.label}
                  title={field.description || field.label}
                  value={val === undefined ? '' : String(val)}
                  onChange={e => {
                    const raw = e.target.value
                    const numeric = ['seconds', 'duration', 'n'].includes(field.key)
                    changePrimary(field.key, raw === '' ? undefined : numeric ? Number(raw) : raw)
                  }}>
                  <option value="">{field.label}</option>
                  {field.key === 'n' && typeof val === 'number' && !field.options?.some(opt => opt.value === val) &&
                    <option value={val}>{val} 张</option>}
                  {field.options?.map(opt => {
                    const blockedByMask = isTask && source === 'mask'
                    const needsImage = isTask && opt.value === 'UPSCALE' && !canUpscale
                    return (
                      <option key={opt.value} value={opt.value} disabled={needsImage || blockedByMask}>
                        {blockedByMask ? opt.label + '（请移除蒙版）' : needsImage ? '高清超分（需先加参考图）' : opt.label}
                      </option>
                    )
                  })}
                </select>
              )
            })}

            <button type="button" className="mini-btn dock-params" data-advanced-params
              title="模型个性化参数与自定义 JSON"
              aria-label={activePersonalizedCount ? `参数（${activePersonalizedCount}）` : '参数'}
              aria-expanded={drawerOpen}
              data-active={activePersonalizedCount > 0 || drawerOpen}
              onClick={() => setPanel(drawerOpen ? null : 'params')}>
              <SlidersHorizontal size={13} />
              {!compact && '参数'}
              {activePersonalizedCount > 0 && <span className="dock-param-count">{compact ? activePersonalizedCount : `(${activePersonalizedCount})`}</span>}
            </button>
          </div>

          {(() => {
            const isForkReady =
              !submitting &&
              (activeNode?.status === 'pending' || activeNode?.status === 'running') &&
              !isDuplicateRunningSubmit
            const showJustSubmitted = justSubmitted && !isForkReady && !submitting
            const showRunningLocked = submitting || isDuplicateRunningSubmit
            const label = showRunningLocked ? '生成中' : recoveryLabel ? recoveryLabel : isForkReady ? '并行生成' : activeNode?.status === 'completed' ? '生成新版本' : activeNode?.status === 'failed' ? '重新生成' : activeNode?.status === 'draft' ? '开始生成' : '生成'
            return (
              <button
                type="button"
                className={`circle-submit-btn dock-submit-btn ${showJustSubmitted ? 'just-submitted' : ''} ${
                  showRunningLocked ? 'running-locked is-running-locked' : isForkReady ? 'is-fork-ready' : ''
                }`}
                disabled={!canSubmit}
                title={
                  (recoveryLabel && '使用原任务号查询或下载，不会重新生成') || modelWarning ||
                  extraJsonError || taskWarning || (isUpscale && !canUpscale ? '高清超分需要参考图' :
                  submitting
                    ? '正在提交请求，请稍候…'
                    : isDuplicateRunningSubmit
                      ? '修改提示词、模型或有效参数后可并行生成'
                      : isForkReady
                        ? '保留正在生成的原卡片，并在旁并行新建对比卡 (Cmd/Ctrl + Enter)'
                        : activeNode?.status === 'completed'
                          ? '保留原作品，沿用原参考素材再生成一版'
                          : activeNode?.status === 'failed'
                          ? activeNode.kind === 'video' ? '重新生成将创建新视频任务，可能再次计费' : '重新生成可能再次计费'
                          : activeNode
                          ? '使用当前连线与参数生成此卡片 (Cmd/Ctrl + Enter)'
                          : '在画布新建并立即生成 (Cmd/Ctrl + Enter)')
                }
                onClick={onSubmit}
              >
                {showRunningLocked ? (
                  <Loader2 size={17} style={{ animation: 'spin 1s linear infinite' }} />
                ) : showJustSubmitted ? (
                  <Check size={18} strokeWidth={2.8} />
                ) : activeNode?.status === 'failed' ? (
                  <RotateCcw size={16} />
                ) : (
                  <ArrowUp size={18} strokeWidth={2.5} />
                )}
                <span>{label}</span>
              </button>
            )
          })()}
        </div>
      </div>
    </div>
  )
}
