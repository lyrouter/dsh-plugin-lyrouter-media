import { audioMentionWarning, audioPrompt, audioSlots, audioSlotValue, matchAudioValues, withAudioSlots, type AudioSlot } from '../../src/audio-references.js'
import { clipboardImageFiles, copyImageUrlToClipboard } from './utils/clipboard.js'
import type { PromptEnhancePreset } from './types.js'
import { GridSelection } from './grid-selection.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type FinalConnectionState,
  type Node,
} from '@xyflow/react'
import {
  ArrowUpCircle,
  ArrowRight,
  CloudUpload,
  Copy,
  Film,
  Focus,
  FolderOpen,
  HelpCircle,
  Image as ImageIcon,
  KeyRound,
  Layers,
  LayoutGrid,
  Link2,
  Map as MapIcon,
  Maximize2,
  Minimize2,
  RefreshCw,
  Server,
  Sparkles,
  Trash2,
  UserCheck,
  Wand2,
  X,
} from 'lucide-react'
import { ErrorDetails } from './ErrorDetails.js'
import { describeStudioError, type StudioProblem } from '../../src/studio-error.js'
import { api, ApiRequestError, mediaFileUrl, subscribeBoardEvents } from './api.js'
import { DeleteConfirmModal } from './dock/DeleteConfirmModal.js'
import { FeatureTourOverlay } from './dock/FeatureTourOverlay.js'
import { hostSummary, ImageHostModal } from './dock/ImageHostModal.js'
import { ImageLightboxModal } from './dock/ImageLightboxModal.js'
import { OnboardingCard } from './dock/OnboardingCard.js'
import { SOURCE_LABELS, canvasInputRole, dimensionSource, remainingExtraJson, resolveDockDimensions, restoreDockParams, runningRequestKey } from '../../src/canvas-dimensions.js'
import { safeDraftSettings } from '../../src/draft-storage.js'
import { planReferenceImages, videoCanvasWarning } from '../../src/canvas-params.js'
import { displayRoleLabel, labelForRole } from '../../src/canvas-roles.js'
import { SEEDANCE_26_FLASH, canvasExtraParams, resolveModelDimensionConfig, videoReferenceProfile } from '../../src/param-profiles.js'
import { missingReferenceWarning, resolveMissingReference, type MissingReference } from '../../src/replay-references.js'
import { PromptDock, type PendingMentionInsertion } from './dock/PromptDock.js'
import { StorageSettingsModal } from './dock/StorageSettingsModal.js'
import {
  MediaCardNode,
  type MediaCardHandlers,
  type MediaFlowNodeData,
} from './nodes/MediaCardNode.js'
import type {
  CanvasEdgeData,
  CanvasEdgeRole,
  CanvasNodeData,
  ChatModelItem,
  ConnectedReferenceItem,
  ModelParamProfile,
  StudioStatusResponse,
} from './types.js'

const NODE_TYPES = { mediaCard: MediaCardNode }



function extractVideoKeyframes(videoUrl: string): Promise<string[]> {
  return new Promise(resolvePromise => {
    if (!videoUrl) {
      resolvePromise([])
      return
    }
    const video = document.createElement('video')
    video.crossOrigin = 'anonymous'
    video.muted = true
    video.playsInline = true
    video.preload = 'metadata'
    video.src = videoUrl

    let settled = false
    const finish = (frames: string[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      video.removeAttribute('src')
      video.load()
      resolvePromise(frames)
    }

    const timer = setTimeout(() => finish([]), 2800)

    const captureCurrent = (): string | undefined => {
      const vw = video.videoWidth
      const vh = video.videoHeight
      if (!vw || !vh) return undefined
      const scale = Math.min(1, 512 / Math.max(vw, vh))
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.round(vw * scale))
      canvas.height = Math.max(1, Math.round(vh * scale))
      const ctx = canvas.getContext('2d')
      if (!ctx) return undefined
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/jpeg', 0.82)
    }

    const frames: string[] = []
    let stage = 0

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 2
      video.currentTime = Math.min(0.25, dur * 0.15)
    }
    video.onseeked = () => {
      const shot = captureCurrent()
      if (shot) frames.push(shot)
      const dur = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0
      if (stage === 0 && dur > 1.2) {
        stage = 1
        video.currentTime = dur * 0.72
      } else {
        finish(frames)
      }
    }
    video.onerror = () => finish(frames)
  })
}

// Clone the original reference, never its UI label. Assign a new built-in label
// only when a user action explicitly changes a role.
function visualEdge(edge: CanvasEdgeData) {
  return edge.role !== 'reference_audio'
}

function retainedInput(edge: CanvasEdgeData, params: Record<string, unknown>) {
  return visualEdge(edge) || audioSlots(params).some(s => s.kind === 'wired' && s.edgeId === edge.id)
}

function cloneConnection({ id, source, sourceIndex, role, label }: CanvasEdgeData) {
  return { sourceNodeId: source, sourceIndex, role, label, ...(role === 'reference_audio' && { edgeId: id }) }
}

function withRole(edge: CanvasEdgeData, role: CanvasEdgeRole): CanvasEdgeData {
  return { ...edge, role, label: labelForRole(edge, role) }
}

function upsertEdgeInPlace<T extends { id: string }>(prev: T[], next: T): T[] {
  const idx = prev.findIndex(e => e.id === next.id)
  if (idx === -1) return [...prev, next]
  const copy = prev.slice()
  copy[idx] = next
  return copy
}

/**
 * Deterministic reference ordering shared with backend request construction:
 * - Video nodes preserve exact CanvasStore edge insertion order (matching `getIncomingEdges` -> `reference_image[]`).
 * - Image nodes place primary `edit_source` first, followed by `edit_extra` in edge order, then `mask`.
 */
function orderEdgesForNode(
  nodeKind: CanvasNodeData['kind'],
  incoming: CanvasEdgeData[],
): CanvasEdgeData[] {
  if (nodeKind !== 'image') return incoming
  const nonMask = incoming.filter(e => e.role !== 'mask')
  const masks = incoming.filter(e => e.role === 'mask')
  if (nonMask.length <= 1) return [...nonMask, ...masks]
  const primary = nonMask.find(e => e.role === 'edit_source') ?? nonMask[0]!
  const extras = nonMask.filter(e => e !== primary)
  return [primary, ...extras, ...masks]
}

/**
 * Remaps `@图N` / `@视频N` prompt mentions by stable `edgeId` when references are deleted or reordered,
 * using negative lookahead `(?!\d)` so `@图1` and `@图10` never collide.
 */
function remapPromptMentionsByEdgeMap(
  promptText: string,
  oldRefs: ReadonlyArray<{ edgeId: string; indexNumber: number; sourceNode?: { kind: string }; kind?: string }>,
  newIndexByEdgeId: ReadonlyMap<string, number>,
): string {
  if (!promptText || oldRefs.length === 0) return promptText
  const oldIndexToEdgeId = new Map<string, string>()
  for (const r of oldRefs) {
    const type = r.sourceNode?.kind ?? r.kind
    const prefix = type === 'audio' ? '音频' : type === 'video' ? '视频' : '图'
    oldIndexToEdgeId.set(prefix + ':' + r.indexNumber, r.edgeId)
  }
  return promptText
    .replace(/@(图|视频|音频)(\d+)(?!\d)/g, (full, kind: string, numStr: string) => {
      const n = Number(numStr)
      const edgeId = oldIndexToEdgeId.get(kind + ':' + n)
      if (!edgeId) return full
      const nextNum = newIndexByEdgeId.get(edgeId)
      if (nextNum === undefined) return ''
      return `@${kind}${nextNum}`
    })
    .replace(/[ \t]{2,}/g, ' ')
}

interface SpawnMenuState {
  sourceNodeId: string
  screenX: number
  screenY: number
  flowPos?: { x: number; y: number }
}

interface PaneContextMenuState {
  screenX: number
  screenY: number
  flowPos: { x: number; y: number }
}

interface FloatingTipState {
  title: string
  desc: string
  top: number
  left: number
}

const TOUR_SEEN_STORAGE_KEY = 'lyrouter_studio_tour_seen_v1'
const STANDALONE_DRAFT_KEY = 'lyrouter_studio_standalone_draft'

type DockSettings = { params: Record<string, unknown>; extra: string }
type DraftCatalog = Record<string, DockSettings>
type DraftModels = Record<'image' | 'edit' | 'video', string>
type StandaloneKind = 'image' | 'video'
type StandaloneDraft = Partial<DockSettings> & {
  prompt?: string; prompts?: Partial<Record<StandaloneKind, string>>
  kind?: StandaloneKind; model?: DraftModels; settings?: DraftCatalog
}
const DEFAULT_MODELS: DraftModels = {
  image: 'bytedance/doubao-seedream-5.5', edit: 'bytedance/doubao-seedream-5.5', video: 'qwen/happywan',
}
function draftCatalog(draft: StandaloneDraft): DraftCatalog {
  if (draft.settings && typeof draft.settings === 'object') return safeDraftSettings(draft.settings)
  // Older builds stored a single set of parameters. It belongs to the last active mode only.
  const kind = draft.kind === 'video' ? 'video' : 'image'
  const model = draft.model?.[kind] || DEFAULT_MODELS[kind]
  const params = { ...draft.params }
  // Only the old shared form could carry the image tab's K preset into video.
  // Keep real video tiers (H3 2K and Seedance 2.6 4K) and explicit per-model settings.
  if (kind === 'video') {
    const { tiers } = resolveModelDimensionConfig(model, true)
    for (const key of ['size', '_uiTier']) {
      const value = params[key]
      if (typeof value === 'string' && /^(1|1\.5|2|4|8)k$/i.test(value) &&
          !tiers.some(t => t.value.toLowerCase() === value.toLowerCase())) delete params[key]
    }
  }
  return safeDraftSettings({ [kind + ':' + model]: { params, extra: draft.extra ?? '' } })
}
const EMPTY_SETTINGS: DockSettings = { params: {}, extra: '' }
function draftPrompts(draft: StandaloneDraft) {
  // Old installations only saved the active mode's prompt.
  const prompts = { image: draft.prompts?.image ?? '', video: draft.prompts?.video ?? '' }
  if (typeof draft.prompt === 'string') prompts[draft.kind === 'video' ? 'video' : 'image'] = draft.prompt
  return prompts
}

function useStandaloneFields(draft: StandaloneDraft, kind: StandaloneKind, model: string) {
  const key = kind + ':' + model
  const [prompts, setPrompts] = useState(() => draftPrompts(draft))
  const [undo, setUndo] = useState<Partial<Record<StandaloneKind, string>>>({})
  const setPrompt: React.Dispatch<React.SetStateAction<string>> = value =>
    setPrompts(all => ({ ...all, [kind]: typeof value === 'function' ? value(all[kind]) : value }))
  const setPreviousPrompt = (value?: string) => setUndo(all => ({ ...all, [kind]: value }))
  const [settings, setSettings] = useState(() => draftCatalog(draft))
  const active = settings[key] ?? EMPTY_SETTINGS
  const setParamValues: React.Dispatch<React.SetStateAction<Record<string, unknown>>> = value => {
    setSettings(all => {
      const item = all[key] ?? EMPTY_SETTINGS
      const params = typeof value === 'function' ? value(item.params) : value
      return { ...all, [key]: { ...item, params } }
    })
  }
  const setRawExtraJson: React.Dispatch<React.SetStateAction<string>> = value => {
    setSettings(all => {
      const item = all[key] ?? EMPTY_SETTINGS
      const extra = typeof value === 'function' ? value(item.extra) : value
      return { ...all, [key]: { ...item, extra } }
    })
  }
  return { prompts, setPrompts, setUndo, prompt: prompts[kind], setPrompt, previousPrompt: undo[kind], setPreviousPrompt, settings, setSettings,
    paramValues: active.params, setParamValues, rawExtraJson: active.extra, setRawExtraJson }
}

// The new-task form stays mounted while inspecting cards. Neither an empty result
// prompt nor a card's parameters should ever replace an unfinished independent task.
function useDockFields(initial?: { prompt?: string; params?: Record<string, unknown>; extra?: string }) {
  const [prompt, setPrompt] = useState(initial?.prompt ?? '')
  const [previousPrompt, setPreviousPrompt] = useState<string>()
  const [paramValues, setParamValues] = useState<Record<string, unknown>>(initial?.params ?? {})
  const [rawExtraJson, setRawExtraJson] = useState(initial?.extra ?? '')
  return { prompt, setPrompt, previousPrompt, setPreviousPrompt, paramValues, setParamValues, rawExtraJson, setRawExtraJson }
}

function StudioInner() {
  const { setViewport, screenToFlowPosition } = useReactFlow()
  const canvasWrapperRef = useRef<HTMLDivElement | null>(null)
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: typeof window !== 'undefined' ? window.innerWidth : 900,
    height: typeof window !== 'undefined' ? window.innerHeight - 48 : 700,
  })
  const [dockCollapsed, setDockCollapsed] = useState(false)
  const [miniMapOverride, setMiniMapOverride] = useState<boolean | null>(null)
  const hasInitialFitRef = useRef(false)
  const hasAutoRelayoutCheckedRef = useRef(false)

  const isCompactBar = canvasSize.width < 980
  const isIconOnlyChips = canvasSize.width < 820
  const isUltraNarrow = canvasSize.width < 560

  const [status, setStatus] = useState<StudioStatusResponse | undefined>()
  const hostChip = hostSummary(status?.imageHost, isCompactBar)
  const [models, setModels] = useState<ModelParamProfile[]>([])
  const [chatModels, setChatModels] = useState<ChatModelItem[]>([])
  const [onboardingDismissed, setOnboardingDismissed] = useState(false)
  const [newModels, setNewModels] = useState<ModelParamProfile[]>([])
  const [versionInfo, setVersionInfo] = useState<Awaited<ReturnType<typeof api.checkPluginVersion>> | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const [updateBanner, setUpdateBanner] = useState(false)
  const [checkingVersion, setCheckingVersion] = useState(false)
  const [navigationAvailable, setNavigationAvailable] = useState(false)
  const [navigationFailed, setNavigationFailed] = useState(false)
  const openPluginPage = () => {
    setUpdateBanner(false)
    setUpdateModalOpen(false)
    window.parent.postMessage({ type: 'lyrouter:open-plugin' }, '*')
  }
  const closeVersionDialog = () => {
    setUpdateModalOpen(false)
    setNavigationFailed(false)
  }
  const frameVisible = useRef(window.self === window.top)
  const versionDelay = useRef(30 * 60_000)
  const versionTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const versionPending = useRef(false)
  const checkVersion = useCallback(async (force = false) => {
    if (versionPending.current) return
    versionPending.current = true
    setCheckingVersion(true)
    try {
      const info = await api.checkPluginVersion(force)
      setVersionInfo(info)
      versionDelay.current = info.retryAfterMs
      if (info.state === 'update' && info.latestVersion && frameVisible.current) {
        const key = 'lyrouter_studio_notified_version'
        if (localStorage.getItem(key) !== info.latestVersion) {
          localStorage.setItem(key, info.latestVersion)
          setUpdateBanner(true)
        }
      } else if (!info.hasUpdate || info.state === 'unavailable') setUpdateBanner(false)
    } catch {
      setUpdateBanner(false)
      setVersionInfo(previous => previous ? { ...previous, state: 'unavailable' } : null)
      versionDelay.current = 60_000
    } finally {
      versionPending.current = false
      setCheckingVersion(false)
    }
  }, [])
  useEffect(() => {
    const schedule = async (force = false) => {
      clearTimeout(versionTimer.current)
      if (frameVisible.current && document.visibilityState !== 'hidden') {
        await checkVersion(force)
        clearTimeout(versionTimer.current)
        versionTimer.current = setTimeout(() => void schedule(), versionDelay.current)
      }
    }
    const onVisibility = () => void schedule()
    const onOnline = () => void schedule(true)
    const onHostMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return
      if (event.data?.type === 'lyrouter:plugin-navigation-failed') {
        setNavigationFailed(true)
        setUpdateModalOpen(true)
        return
      }
      if (event.data?.type !== 'lyrouter:host-state') return
      frameVisible.current = event.data.visible === true
      setNavigationAvailable(event.data.canNavigate === true)
      void schedule()
    }
    window.addEventListener('message', onHostMessage)
    window.addEventListener('focus', onVisibility)
    window.addEventListener('online', onOnline)
    document.addEventListener('visibilitychange', onVisibility)
    void schedule()
    return () => {
      clearTimeout(versionTimer.current)
      window.removeEventListener('message', onHostMessage)
      window.removeEventListener('focus', onVisibility)
      window.removeEventListener('online', onOnline)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [checkVersion])
  const [enhanceModelId, setEnhanceModelId] = useState<string>(() => {
    try {
      return localStorage.getItem('lyrouter_studio_enhance_model') || ''
    } catch {
      return ''
    }
  })

  const [initialStandaloneDraft] = useState<StandaloneDraft>(() => {
    try { return JSON.parse(localStorage.getItem(STANDALONE_DRAFT_KEY) || '{}') ?? {} }
    catch { return {} }
  })
  const [standaloneKind, setStandaloneKind] = useState<'image' | 'video'>(initialStandaloneDraft.kind === 'video' ? 'video' : 'image')
  const [modelByCategory, setModelByCategory] = useState<DraftModels>(() => ({ ...DEFAULT_MODELS, ...initialStandaloneDraft.model }))
  const [dockModelOverride, setDockModelOverride] = useState<string | undefined>()
  const [dockTarget, setDockTarget] = useState<{ id: string; asset: boolean }>()
  const activeNodeId = dockTarget?.id
  const standalone = useStandaloneFields(initialStandaloneDraft, standaloneKind, modelByCategory[standaloneKind])
  const standaloneKindRef = useRef(standaloneKind)
  standaloneKindRef.current = standaloneKind
  const card = useDockFields()
  // An uploaded file or a captured frame is a selection, not a generator.
  const editingCard = dockTarget && !dockTarget.asset
  const { prompt, setPrompt, previousPrompt, setPreviousPrompt, paramValues, setParamValues, rawExtraJson, setRawExtraJson } =
    editingCard ? card : standalone
  const latestPromptRef = useRef('')
  latestPromptRef.current = prompt
  const [enhancing, setEnhancing] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingLockRef = useRef(false)
  const [justSubmitted, setJustSubmitted] = useState(false)
  const justSubmittedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [lightboxState, setLightboxState] = useState<{ nodeId: string; index: number } | null>(null)

  // A restored sidebar can accept input before Harness first reports visibility.
  // Commit edits before the next host event, but never publish an inactive frame's
  // initial state or a model refresh that only replaced the object identity.
  const lastDraft = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    try {
      const serialized = JSON.stringify({
        kind: standaloneKind, prompt: standalone.prompt, prompts: standalone.prompts,
        settings: safeDraftSettings(standalone.settings),
        model: modelByCategory,
      })
      const previous = lastDraft.current
      lastDraft.current = serialized
      if (previous === undefined || previous === serialized) return
      localStorage.setItem(STANDALONE_DRAFT_KEY, serialized)
    } catch { /* Local storage may be unavailable. */ }
  }, [standaloneKind, standalone.prompts, standalone.settings, modelByCategory])
  useEffect(() => {
    let visible = window.self === window.top
    const restore = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'lyrouter:host-state') return
      const wasVisible = visible
      visible = event.data.visible === true
      if (!visible || wasVisible) return
      try {
        const serialized = localStorage.getItem(STANDALONE_DRAFT_KEY)
        if (!serialized || serialized === lastDraft.current) return
        const draft = JSON.parse(serialized)
        lastDraft.current = serialized
        standalone.setUndo({})
        standalone.setPrompts(draftPrompts(draft))
        if (draft.kind === 'image' || draft.kind === 'video') setStandaloneKind(draft.kind)
        standalone.setSettings(draftCatalog(draft))
        setModelByCategory({ ...DEFAULT_MODELS, ...draft.model })
      } catch { /* Ignore malformed draft storage. */ }
    }
    window.addEventListener('message', restore)
    return () => window.removeEventListener('message', restore)
  }, [])

  // Graph & wiring interactive state
  const activeNodeIdRef = useRef<string | undefined>(undefined)
  activeNodeIdRef.current = activeNodeId
  const [edgeRecords, setEdgeRecords] = useState<CanvasEdgeData[]>([])
  const edgeRecordsRef = useRef<CanvasEdgeData[]>([])
  edgeRecordsRef.current = edgeRecords
  const inspectorNodeRef = useRef<CanvasNodeData | undefined>(undefined)
  const isLockedGeneratedNodeRef = useRef(false)
  const nodePromptByIdRef = useRef<Map<string, string>>(new Map())
  const inFlightConnectNodesRef = useRef<Set<string>>(new Set())
  const connectQueueRef = useRef<Promise<unknown>>(Promise.resolve())
  const nodesByIdRef = useRef<Map<string, CanvasNodeData>>(new Map())
  const gridSelection = useRef(new GridSelection())
  const [spawnMenu, setSpawnMenu] = useState<SpawnMenuState | null>(null)
  const [paneMenu, setPaneMenu] = useState<PaneContextMenuState | null>(null)
  const [isLinkTargetMode, setIsLinkTargetMode] = useState(false)
  const connectingSourceRef = useRef<string | null>(null)
  const connectStartPointRef = useRef<{ x: number; y: number } | null>(null)
  const lastPaneClickRef = useRef<number>(0)

  // Modals, tour & tooltips
  const [apiKeyModalOpen, setApiKeyModalOpen] = useState(false)
  const [tourOpen, setTourOpen] = useState(false)
  const hasAutoTourCheckedRef = useRef(false)
  const [hoveredTip, setHoveredTip] = useState<FloatingTipState | null>(null)
  const tipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [hostModalOpen, setHostModalOpen] = useState(false)
  const [hostModalLocalPaths, setHostModalLocalPaths] = useState<string[] | undefined>()
  const [storageModalOpen, setStorageModalOpen] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [fsMode, setFsMode] = useState<'none' | 'split' | 'host' | 'native'>('none')
  const fsFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [deleteModal, setDeleteModal] = useState<
    { mode: 'node'; node: CanvasNodeData } | { mode: 'clear-board' } | null
  >(null)
  const [toast, setToast] = useState<StudioProblem & { title?: string }>()
  const [readingDetails, setReadingDetails] = useState(false)
  const knownNodeIdsRef = useRef<Set<string>>(new Set())

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node<MediaFlowNodeData>>([])
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([])
  const fileUploadInputRef = useRef<HTMLInputElement | null>(null)

  const showToast = useCallback((message: string, error?: unknown) => {
    setReadingDetails(false)
    if (error === undefined) return setToast({ message })
    const problem = error instanceof ApiRequestError ? error : describeStudioError(error)
    setToast({ title: message, message: problem.message, details: problem.details })
  }, [])

  useEffect(() => {
    if (!toast || readingDetails) return
    const timer = setTimeout(() => setToast(undefined), toast.details ? 8500 : 4200)
    return () => clearTimeout(timer)
  }, [toast, readingDetails])

  const hideTip = useCallback(() => {
    if (tipTimerRef.current) {
      clearTimeout(tipTimerRef.current)
      tipTimerRef.current = null
    }
    setHoveredTip(null)
  }, [])

  const bindTip = useCallback(
    (title: string, desc: string) => ({
      'aria-label': title,
      onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
        const el = e.currentTarget
        if (tipTimerRef.current) clearTimeout(tipTimerRef.current)
        tipTimerRef.current = setTimeout(() => {
          const rect = el.getBoundingClientRect()
          const maxW = 248
          const centerX = rect.left + rect.width / 2
          const clampedLeft = Math.min(
            Math.max(10, Math.round(centerX - maxW / 2)),
            Math.max(10, window.innerWidth - maxW - 10),
          )
          setHoveredTip({
            title,
            desc,
            top: Math.round(rect.bottom + 8),
            left: clampedLeft,
          })
        }, 90)
      },
      onMouseLeave: hideTip,
      onMouseDown: hideTip,
    }),
    [hideTip],
  )

  const closeFeatureTour = useCallback(() => {
    try {
      localStorage.setItem(TOUR_SEEN_STORAGE_KEY, '1')
    } catch {
      // Ignore storage errors
    }
    setTourOpen(false)
  }, [])

  // Auto-open the 4-step feature tour once after API key is ready
  useEffect(() => {
    if (!status?.credential.configured || apiKeyModalOpen || hasAutoTourCheckedRef.current) return
    hasAutoTourCheckedRef.current = true
    try {
      if (localStorage.getItem(TOUR_SEEN_STORAGE_KEY) !== '1') {
        setTourOpen(true)
      }
    } catch {
      // Ignore storage errors
    }
  }, [apiKeyModalOpen, status?.credential.configured])

  const enterNativeFullscreen = useCallback(async () => {
    try {
      await document.documentElement.requestFullscreen()
      setIsFullscreen(true)
      setFsMode('native')
    } catch {
      showToast('当前窗口暂不支持原生全屏')
    }
  }, [showToast])

  const getDshHostFullscreenControls = useCallback((): {
    panelEl: HTMLElement | null
    modeBtn: HTMLButtonElement | null
  } | null => {
    try {
      if (typeof window === 'undefined' || window.self === window.top) return null
      const frameEl = window.frameElement as HTMLElement | null
      if (!frameEl) return null
      const panelEl = frameEl.closest('[data-sidebar-right-panel]') as HTMLElement | null
      const sessionEl = frameEl.closest('[data-sidebar-right-session]') as HTMLElement | null
      const modeBtn =
        panelEl?.querySelector<HTMLButtonElement>('button[data-sidebar-right-mode]') ??
        sessionEl?.querySelector<HTMLButtonElement>('button[data-sidebar-right-mode]') ??
        null
      return { panelEl, modeBtn }
    } catch {
      return null
    }
  }, [])

  useEffect(() => {
    const onFsChange = () => {
      const active = Boolean(document.fullscreenElement)
      setIsFullscreen(active)
      setFsMode(active ? 'native' : 'none')
    }
    const onParentMessage = (ev: MessageEvent) => {
      if (ev.source !== window.parent) return
      const data = ev.data as { type?: string; fullscreen?: boolean } | null
      if (!data) return
      if (data.type === 'lyrouter:fullscreen-state') {
        if (fsFallbackTimerRef.current) {
          clearTimeout(fsFallbackTimerRef.current)
          fsFallbackTimerRef.current = null
        }
        const active = data.fullscreen === true
        setIsFullscreen(active)
        setFsMode(active ? 'host' : data.fullscreen === false ? 'split' : 'none')
      }
    }

    // Direct same-origin sync with DeepSeek Harness right-sidebar panel state (no client-module cache needed!)
    const host = getDshHostFullscreenControls()
    let hostObserver: MutationObserver | undefined
    if (host?.panelEl) {
      const syncFromHostDom = () => {
        const active = host.panelEl?.dataset.sidebarRightPanel === 'fullscreen'
        setIsFullscreen(active)
        setFsMode(active ? 'host' : host.panelEl?.dataset.sidebarRightPanel === 'push' ? 'split' : 'none')
      }
      syncFromHostDom()
      if (typeof MutationObserver !== 'undefined') {
        hostObserver = new MutationObserver(syncFromHostDom)
        hostObserver.observe(host.panelEl, {
          attributes: true,
          attributeFilter: ['data-sidebar-right-panel'],
        })
      }
    } else if (window.self !== window.top) {
      window.parent.postMessage({ type: 'lyrouter:query-fullscreen' }, '*')
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        if (updateModalOpen) {
          ev.preventDefault()
          closeVersionDialog()
          return
        }
        if (paneMenu || spawnMenu) {
          setPaneMenu(null)
          setSpawnMenu(null)
          return
        }
        if (
          tourOpen ||
          apiKeyModalOpen ||
          storageModalOpen ||
          hostModalOpen ||
          deleteModal ||
          lightboxState
        ) {
          return
        }
        if (fsMode === 'host' && window.self !== window.top) {
          const curHost = getDshHostFullscreenControls()
          if (curHost?.panelEl?.dataset.sidebarRightPanel === 'fullscreen' && curHost.modeBtn) {
            curHost.modeBtn.click()
          } else {
            window.parent.postMessage({ type: 'lyrouter:set-fullscreen', fullscreen: false }, '*')
          }
        }
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    window.addEventListener('message', onParentMessage)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      hostObserver?.disconnect()
      document.removeEventListener('fullscreenchange', onFsChange)
      window.removeEventListener('message', onParentMessage)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [
    apiKeyModalOpen,
    deleteModal,
    fsMode,
    getDshHostFullscreenControls,
    hostModalOpen,
    lightboxState,
    paneMenu,
    spawnMenu,
    storageModalOpen,
    tourOpen,
    updateModalOpen,
  ])

  const handleToggleFullscreen = useCallback(async () => {
    // 1. Direct same-origin trigger of DeepSeek Harness's native `[data-sidebar-right-mode]` button
    if (window.self !== window.top && new URLSearchParams(window.location.search).get('mode') !== 'main') {
      const host = getDshHostFullscreenControls()
      if (host?.modeBtn) {
        host.modeBtn.click()
        return
      }
      // 2. Secondary postMessage bridge fallback
      if (fsFallbackTimerRef.current) clearTimeout(fsFallbackTimerRef.current)
      window.parent.postMessage({ type: 'lyrouter:set-fullscreen', fullscreen: !isFullscreen }, '*')
      fsFallbackTimerRef.current = setTimeout(() => {
        fsFallbackTimerRef.current = null
        showToast('请点击右上角面板「全屏」图标切换全屏')
      }, 250)
      return
    }

    // 3. Standalone browser tab mode (`window.self === window.top`)
    if (document.fullscreenElement) {
      await document.exitFullscreen().catch(() => {})
      setIsFullscreen(false)
      setFsMode('none')
      return
    }
    await enterNativeFullscreen()
  }, [enterNativeFullscreen, getDshHostFullscreenControls, isFullscreen, showToast])

  const handleSaveStorage = useCallback(
    async (patch: {
      mode?: 'workspace' | 'custom'
      customDir?: string
      workspaceSubDir?: string
      separateByType?: boolean
    }) => {
      const res = await api.saveStorage(patch)
      setStatus(prev => (prev ? { ...prev, storage: res.storage } : prev))
      showToast(`保存目录已更新：${res.storage.effectiveDir}`)
    },
    [showToast],
  )

  // Observe canvas container width/height so narrow sidebars adapt cleanly without overlap
  useEffect(() => {
    const el = canvasWrapperRef.current
    if (!el) return
    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ width: rect.width, height: rect.height })
      }
    }
    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(updateSize)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  /**
   * Centers & scales nodes into the unobstructed Safe Viewport Area (below topbar,
   * right of Controls, and strictly ABOVE the floating PromptDock) with a sensible max zoom.
   */
  const fitToSafeViewport = useCallback(
    (overrideNodes?: CanvasNodeData[], duration = 260) => {
      const targetItems = overrideNodes ?? rfNodes.map(n => n.data.item)
      if (targetItems.length === 0) return

      const el = canvasWrapperRef.current
      const W = el?.clientWidth || canvasSize.width || 600
      const H = el?.clientHeight || canvasSize.height || 640

      // Measure actual floating PromptDock height so cards never hide behind it
      const dockEl = el?.querySelector('.dock-container') as HTMLElement | null
      const dockH = dockEl ? dockEl.getBoundingClientRect().height : dockCollapsed ? 48 : 196

      const leftReserved = 54
      const rightReserved = 24
      const topReserved = 22
      const bottomReserved = dockH + 34

      const safeW = Math.max(200, W - leftReserved - rightReserved)
      const safeH = Math.max(160, H - topReserved - bottomReserved)
      const safeCenterX = leftReserved + safeW / 2
      const safeCenterY = topReserved + safeH / 2

      const measuredMap = new Map<string, { w: number; h: number }>()
      for (const rn of rfNodes) {
        if (rn.measured?.width && rn.measured?.height) {
          measuredMap.set(rn.id, { w: rn.measured.width, h: rn.measured.height })
        }
      }

      let minX = Infinity
      let minY = Infinity
      let maxX = -Infinity
      let maxY = -Infinity
      for (const item of targetItems) {
        const dims = measuredMap.get(item.id)
        const cardW = dims?.w ?? 328
        const cardH = dims?.h ?? 410
        minX = Math.min(minX, item.position.x)
        minY = Math.min(minY, item.position.y)
        maxX = Math.max(maxX, item.position.x + cardW)
        maxY = Math.max(maxY, item.position.y + cardH)
      }

      const bboxW = Math.max(328, maxX - minX)
      const bboxH = Math.max(340, maxY - minY)
      const bboxCenterX = (minX + maxX) / 2
      const bboxCenterY = (minY + maxY) / 2

      const maxInitialZoom = W < 640 ? 0.72 : 0.86
      const zoomX = (safeW * 0.9) / bboxW
      const zoomY = (safeH * 0.9) / bboxH
      const zoom = Math.min(maxInitialZoom, Math.max(0.22, Math.min(zoomX, zoomY)))

      const vx = safeCenterX - bboxCenterX * zoom
      const vy = safeCenterY - bboxCenterY * zoom
      void setViewport({ x: vx, y: vy, zoom }, { duration })
    },
    [canvasSize.height, canvasSize.width, dockCollapsed, rfNodes, setViewport],
  )

  const fitToSafeViewportRef = useRef(fitToSafeViewport)
  fitToSafeViewportRef.current = fitToSafeViewport

  const handleAutoRelayout = useCallback(
    async (silent = false) => {
      try {
        const res = await api.relayoutBoard()
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            fitToSafeViewportRef.current(res.board.nodes, 280)
          })
        })
        if (!silent) {
          showToast('已整理画布')
        }
      } catch (err) {
        if (!silent) {
          showToast('自动整理失败', err)
        }
      }
    },
    [showToast],
  )

  const catalogRequest = useRef(0)
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'error' | 'unconfigured'>('loading')
  const refreshStatusAndModels = useCallback(async (force = false) => {
    const request = ++catalogRequest.current
    setCatalogState('loading')
    try {
      const st = await api.getStatus()
      if (request !== catalogRequest.current) return
      setStatus(st)
      setModelByCategory(prev => ({
        image: prev.image || st.defaults.defaultImageModel,
        edit: prev.edit || st.defaults.defaultEditModel,
        video: prev.video || st.defaults.defaultVideoModel,
      }))
      if (!st.credential.configured) {
        setModels([])
        setChatModels([])
        setCatalogState('unconfigured')
      } else {
        const [m, cm] = await Promise.all([
          api.getModels(force),
          api.getChatModels().catch(() => ({ count: 0, models: [] as ChatModelItem[] })),
        ])
        if (request !== catalogRequest.current) return
        setCatalogState('ready')
        setModels(m.models)
        setChatModels(cm.models)
        // Detect newly added LYRouter media models since last visit
        try {
          const storageKey = 'lyrouter_studio_seen_models_v1'
          const rawSeen = localStorage.getItem(storageKey)
          const currentIds = m.models.map(item => item.id)
          if (!rawSeen) {
            localStorage.setItem(storageKey, JSON.stringify(currentIds))
          } else {
            const seenSet = new Set<string>(JSON.parse(rawSeen) as string[])
            const added = m.models.filter(item => !seenSet.has(item.id))
            setNewModels(added)
          }
        } catch {
          // Ignore storage errors.
        }
        if (cm.models.length > 0) {
          setEnhanceModelId(prev => {
            if (prev && !cm.models.some(item => item.id === prev)) {
              try {
                localStorage.removeItem('lyrouter_studio_enhance_model')
              } catch {}
              return ''
            }
            return prev
          })
        }
      }
    } catch (err) {
      if (request !== catalogRequest.current) return
      setCatalogState('error')
      showToast('加载状态失败', err)
    }
  }, [showToast])

  // Only an explicit continuation (e.g. adding a reference) carries custom JSON
  // into a new card. Merely inspecting a result must not change either request.
  const cardExtras = useRef(new Map<string, string>())
  // The server replaces pending options with the final wire fields after
  // submission. That change alone must never unlock a second paid request.
  const loadedSettings = useRef<{ id: string; params: Record<string, unknown> } | undefined>(undefined)
  const comparisonSettings = useRef(new Map<string, { model: string; params: Record<string, unknown> }>())
  const clearCardDraft = useCallback((id: string, acceptedPrompt?: string) => {
    const key = 'lyrouter_draft_' + id
    const saved = localStorage.getItem(key)
    if (acceptedPrompt !== undefined && saved !== null && saved !== acceptedPrompt) return
    localStorage.removeItem(key)
    comparisonSettings.current.delete(id)
    cardExtras.current.delete(id)
    nodePromptByIdRef.current.delete(id)
  }, [])
  const focusNodeInDock = useCallback((node?: CanvasNodeData, inheritedExtra?: string) => {
    setDockModelOverride(undefined)
    if (justSubmittedTimerRef.current) {
      clearTimeout(justSubmittedTimerRef.current)
      justSubmittedTimerRef.current = null
    }
    setJustSubmitted(false)
    if (!node) {
      activeNodeIdRef.current = undefined
      setDockTarget(undefined)
      setRfNodes(prev => prev.map(n => (n.selected ? { ...n, selected: false } : n)))
      return
    }
    const asset = node.source === 'upload' || node.source === 'frame-capture'
    activeNodeIdRef.current = node.id
    setDockTarget({ id: node.id, asset })
    setDockCollapsed(false)
    if (!asset) {
      const hydratedPrompt = inFlightConnectNodesRef.current.has(node.id)
        ? (localStorage.getItem('lyrouter_draft_' + node.id) ?? nodePromptByIdRef.current.get(node.id) ?? (node.prompt || ''))
        : (localStorage.getItem('lyrouter_draft_' + node.id) ?? node.prompt ?? '')
      latestPromptRef.current = hydratedPrompt
      card.setPrompt(hydratedPrompt)
      card.setPreviousPrompt(undefined)
      nodePromptByIdRef.current.set(node.id, hydratedPrompt)
      const comparison = comparisonSettings.current.get(node.id)
      if (comparison) setDockModelOverride(comparison.model)
      const params = restoreDockParams(node)
      loadedSettings.current = { id: node.id, params }
      card.setParamValues(comparison?.params ?? params)
      if (inheritedExtra) cardExtras.current.set(node.id, inheritedExtra)
      card.setRawExtraJson(cardExtras.current.get(node.id) ?? '')
    }
    setRfNodes(prev => {
      const exists = prev.some(n => n.id === node.id)
      if (!exists) return prev
      return prev.map(n => ({ ...n, selected: n.id === node.id }))
    })
  }, [setRfNodes])

  const recoveringVideos = useRef(new Set<string>())
  const handlersRef = useRef<MediaCardHandlers>({
    onSpawnDownstream: () => {},
    onOpenSpawnMenu: () => {},
    onSelectGridImage: () => {},
    onCaptureVideoFrame: () => {},
    onCopyPathForAgent: () => {},
    onCancel: () => {},
    onDelete: () => {},
    onOpenImageHostForNode: () => {},
    onRetryVideoDownload: () => {},
    onPreviewImage: () => {},
    onCopyImage: () => {},
    onRetryNode: () => {},
    onUpscale: () => {},
  })

  const toFlowNode = useCallback(
    (item: CanvasNodeData, linkMode = false, selected = false): Node<MediaFlowNodeData> => ({
      id: item.id,
      type: 'mediaCard',
      position: item.position,
      selected,
      deletable: item.status !== 'pending' && item.status !== 'running',
      data: {
        item,
        isLinkTargetMode: linkMode,
        handlers: {
          onSpawnDownstream: (s, k) => handlersRef.current.onSpawnDownstream(s, k),
          onOpenSpawnMenu: (s, cx, cy) => handlersRef.current.onOpenSpawnMenu(s, cx, cy),
          onSelectGridImage: (id, idx) => handlersRef.current.onSelectGridImage(id, idx),
          onCaptureVideoFrame: (n, d) => handlersRef.current.onCaptureVideoFrame(n, d),
          onCopyPathForAgent: n => handlersRef.current.onCopyPathForAgent(n),
          onCancel: id => handlersRef.current.onCancel(id),
          onDelete: id => handlersRef.current.onDelete(id),
          onOpenImageHostForNode: n => handlersRef.current.onOpenImageHostForNode(n),
          onRetryVideoDownload: n => handlersRef.current.onRetryVideoDownload(n),
          onPreviewImage: (n, idx) => handlersRef.current.onPreviewImage(n, idx),
          onCopyImage: (n, idx) => handlersRef.current.onCopyImage(n, idx),
          onRetryNode: n => handlersRef.current.onRetryNode(n),
          onUpscale: n => handlersRef.current.onUpscale(n),
        },
      },
    }),
    [],
  )

  const toFlowEdge = useCallback(
    (edge: CanvasEdgeData): Edge => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      label: displayRoleLabel(edge),
      type: 'default',
      animated: false,
      markerEnd: { type: MarkerType.ArrowClosed, color: '#93a8f4', width: 16, height: 16 },
    }),
    [],
  )

  useEffect(() => {
    setRfNodes(prev =>
      prev.map(n => ({
        ...n,
        data: { ...n.data, isLinkTargetMode },
      })),
    )
  }, [isLinkTargetMode, setRfNodes])

  const resolveConfirmedSourceIndex = useCallback(
    (sourceNodeId: string, fallbackIndex = 0) =>
      gridSelection.current.resolve(
        sourceNodeId,
        nodesByIdRef.current.get(sourceNodeId)?.selectedIndex ?? fallbackIndex,
      ),
    [],
  )

  handlersRef.current = {
    onOpenSpawnMenu: (sourceNode, clientX, clientY) => {
      setSpawnMenu({
        sourceNodeId: sourceNode.id,
        screenX: Math.min(clientX + 12, window.innerWidth - 235),
        screenY: Math.max(54, Math.min(clientY - 18, window.innerHeight - 220)),
        flowPos: undefined,
      })
    },
    onSpawnDownstream: (sourceNode, targetKind) => void spawnFromImageOrVideo(sourceNode, targetKind),
    onCopyImage: (node, index) => void handleCopyImage(node, index),
    onUpscale: node => void spawnFromImageOrVideo(node, 'image', { upscale: true }),
    onRetryNode: node => void handleRetryNode(node),
    onSelectGridImage: (nodeId, index) =>
      gridSelection.current.select(
        nodeId,
        index,
        nodesByIdRef.current.get(nodeId)?.selectedIndex ?? 0,
        async () => {
          const res = await api.patchNode(nodeId, { selectedIndex: index })
          const savedIdx = res.node.selectedIndex
          if (!res.ok || savedIdx !== index) throw new Error('未确认主图，请重新选择')
          setRfNodes(prev =>
            prev.map(n =>
              n.id === nodeId
                ? { ...n, data: { ...n.data, item: { ...n.data.item, selectedIndex: savedIdx } } }
                : n,
            ),
          )
          const curNode = nodesByIdRef.current.get(nodeId)
          if (curNode) {
            nodesByIdRef.current.set(nodeId, { ...curNode, selectedIndex: savedIdx })
          }
          showToast(`已将第 ${savedIdx + 1} 张设为连线主图`)
        },
        err => showToast('切换子图失败', err),
      ),
    onCaptureVideoFrame: async (node, dataUri) => {
      try {
        const res = await api.uploadMedia({
          dataUri,
          label: `截帧 · ${node.prompt.slice(0, 20)}`,
          source: 'frame-capture',
          sourceNodeId: node.id,
          edgeLabel: '截帧',
        })
        showToast('已截帧并添加到画布')
        focusNodeInDock(res.node)
      } catch (err) {
        showToast('截帧失败', err)
      }
    },
    onCopyPathForAgent: async node => {
      const target = node.filePath || node.relativePath || ''
      if (!target) return
      try {
        await navigator.clipboard.writeText(target)
        showToast('已复制素材路径，可粘贴到聊天框')
      } catch {
        window.prompt('复制文件路径给 Agent:', target)
      }
    },
    onCancel: async nodeId => {
      await api.cancelNode(nodeId)
      showToast('已取消该任务')
    },
    onDelete: nodeId => {
      const target = nodesById.get(nodeId)
      if (target) {
        setDeleteModal({ mode: 'node', node: target })
      } else {
        void api.deleteNode(nodeId)
      }
    },
    onOpenImageHostForNode: node => {
      setHostModalLocalPaths(node.missingHostLocalPaths)
      setHostModalOpen(true)
    },
    onRetryVideoDownload: async node => {
      if (recoveringVideos.current.has(node.id)) return
      recoveringVideos.current.add(node.id)
      try {
        await api.retryVideoDownload(node.id)
        showToast(
          node.errorCode === 'VIDEO_POLL_FAILED'
            ? '正在沿用原任务 ID 继续查询并下载视频（不会重新创建任务）'
            : '正在沿用原任务 ID 重新下载视频（不会重新创建任务）',
        )
      } catch (err) {
        showToast('继续获取视频失败', err)
      } finally {
        recoveringVideos.current.delete(node.id)
      }
    },
    onPreviewImage: (node, index = 0) => {
      if (node.kind !== 'image') return
      setLightboxState({ nodeId: node.id, index })
    },
  }

  useEffect(() => {
    void refreshStatusAndModels()
    const hasOverlappingNodes = (nodes: CanvasNodeData[]): boolean => {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodes[i]!
          const b = nodes[j]!
          if (
            Math.abs(a.position.x - b.position.x) < 280 &&
            Math.abs(a.position.y - b.position.y) < 340
          ) {
            return true
          }
        }
      }
      return false
    }

    const unsub = subscribeBoardEvents(ev => {
      if (ev.type === 'board:warning') {
        showToast(ev.message)
      } else if (ev.type === 'board:sync') {
        knownNodeIdsRef.current = new Set(ev.board.nodes.map(n => n.id))
        for (const id of nodePromptByIdRef.current.keys()) {
          if (!knownNodeIdsRef.current.has(id)) clearCardDraft(id)
        }
        if (activeNodeIdRef.current && !knownNodeIdsRef.current.has(activeNodeIdRef.current)) {
          focusNodeInDock()
        }
        setRfNodes(ev.board.nodes.map(n => toFlowNode(n)))
        setEdgeRecords(ev.board.edges)
        setRfEdges(ev.board.edges.map(toFlowEdge))

        if (ev.board.nodes.length > 0) {
          if (!hasAutoRelayoutCheckedRef.current && !sessionStorage.getItem('lyrouter_initial_layout_checked') && hasOverlappingNodes(ev.board.nodes)) {
            hasAutoRelayoutCheckedRef.current = true
            sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
            hasInitialFitRef.current = true
            void api
              .relayoutBoard()
              .then(res => {
                requestAnimationFrame(() => {
                  requestAnimationFrame(() => {
                    fitToSafeViewportRef.current(res.board.nodes, 240)
                  })
                })
              })
              .catch(() => {
                requestAnimationFrame(() => {
                  fitToSafeViewportRef.current(ev.board.nodes, 0)
                })
              })
          } else if (!hasInitialFitRef.current) {
            hasAutoRelayoutCheckedRef.current = true
            sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
            hasInitialFitRef.current = true
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                fitToSafeViewportRef.current(ev.board.nodes, 0)
              })
            })
          }
        }
      } else if (ev.type === 'node:upsert') {
        const isBrandNew = !knownNodeIdsRef.current.has(ev.node.id)
        knownNodeIdsRef.current.add(ev.node.id)
        setRfNodes(prev => {
          const isFocused = activeNodeIdRef.current === ev.node.id
          const existing = prev.find(n => n.id === ev.node.id)
          if (existing) {
            // Progress and completion describe the submitted version, never the local comparison draft.
            return prev.map(n =>
              n.id === ev.node.id
                ? {
                    ...n,
                    selected: isFocused ? true : n.selected,
                    deletable: ev.node.status !== 'pending' && ev.node.status !== 'running',
                    position: ev.node.position,
                    data: { ...n.data, item: ev.node },
                  }
                : n,
            )
          }
          return [...prev, toFlowNode(ev.node, false, isFocused)]
        })
        if (isBrandNew && ev.node.source === 'agent') {
          const actionLabel =
            ev.node.status === 'draft'
              ? '新建了画布草稿'
              : ev.node.kind === 'video'
                ? '发起了新视频任务'
                : '生成了新图片'
          showToast(`✨ 左侧对话${actionLabel}，已实时同步到画布`)
        }
        if (ev.node.status === 'failed' && ev.node.errorCode === 'IMAGE_HOST_REQUIRED') {
          setHostModalLocalPaths(ev.node.missingHostLocalPaths)
          setHostModalOpen(true)
        }
      } else if (ev.type === 'node:delete') {
        knownNodeIdsRef.current.delete(ev.nodeId)
        clearCardDraft(ev.nodeId)
        if (activeNodeIdRef.current === ev.nodeId) focusNodeInDock()
        setRfNodes(prev => prev.filter(n => n.id !== ev.nodeId))
      } else if (ev.type === 'edge:upsert') {
        setEdgeRecords(prev => upsertEdgeInPlace(prev, ev.edge))
        setRfEdges(prev => upsertEdgeInPlace(prev, toFlowEdge(ev.edge)))
      } else if (ev.type === 'edge:delete') {
        setEdgeRecords(prev => prev.filter(e => e.id !== ev.edgeId))
        setRfEdges(prev => prev.filter(e => e.id !== ev.edgeId))
      } else if (ev.type === 'image-host:updated') {
        void refreshStatusAndModels()
      }
    })
    return unsub
  }, [clearCardDraft, focusNodeInDock, refreshStatusAndModels, setRfEdges, setRfNodes, showToast, toFlowEdge, toFlowNode])

  const nodesById = useMemo(() => {
    const map = new Map<string, CanvasNodeData>()
    for (const n of rfNodes) map.set(n.id, n.data.item)
    nodesByIdRef.current = map
    return map
  }, [rfNodes])

  const activeNode = useMemo(
    () => (activeNodeId ? nodesById.get(activeNodeId) : undefined),
    [activeNodeId, nodesById],
  )

  // Only treat activeNode as an editable generator target if it's not a pure uploaded asset card
  // (Wait: if user clicks an uploaded asset card, keep dock ready or let them see its info; if they wire into a node, activeNode is the target generator!)
  const inspectorNode = useMemo(() => {
    if (!activeNode) return undefined
    if (activeNode.source === 'upload' || activeNode.source === 'frame-capture') {
      return undefined
    }
    return activeNode
  }, [activeNode])

  inspectorNodeRef.current = inspectorNode

  // Reconcile only the wire changes broadcast by another surface (Agent,
  // keyboard, source deletion). Never replace unsaved text or a comparison edit.
  const lastServerAudio = useRef<{ id: string; slots: AudioSlot[] } | undefined>(undefined)
  useLayoutEffect(() => {
    const old = lastServerAudio.current
    if (!inspectorNode || inspectorNode.kind !== 'video') {
      lastServerAudio.current = undefined
      return
    }
    const slots = audioSlots(inspectorNode.params)
    lastServerAudio.current = { id: inspectorNode.id, slots }
    if (!old || old.id !== inspectorNode.id) return
    const previous = audioSlots(paramValues)
    const wasWired = new Set(old.slots.filter(s => s.kind === 'wired').map(s => s.slotId))
    const byId = new Map(slots.map(slot => [slot.slotId, slot]))
    const next = previous.flatMap((slot): AudioSlot[] => {
      if (slot.kind !== 'wired' || !wasWired.has(slot.slotId)) return [slot]
      const current = byId.get(slot.slotId)
      return !current ? [] : [current.kind === 'missing' ? current : slot]
    })
    if (inspectorNode.status === 'draft' || inspectorNode.status === 'failed') {
      for (const slot of slots) {
        if (slot.kind === 'wired' && !wasWired.has(slot.slotId) && !next.some(item => item.slotId === slot.slotId)) {
          next.push(slot)
        }
      }
    }
    if (next.length !== previous.length || next.some((s, i) => s !== previous[i])) {
      remapAudio(previous, next)
      card.setParamValues(prev => withAudioSlots(prev, next))
    }
  }, [inspectorNode])

  const connectedRefs = useMemo<ConnectedReferenceItem[]>(() => {
    if (!inspectorNode) return []
    const incoming = orderEdgesForNode(
      inspectorNode.kind,
      edgeRecords.filter(e => e.target === inspectorNode.id && retainedInput(e, paramValues)),
    )
    const items: ConnectedReferenceItem[] = []
    const slots = audioSlots(paramValues)
    let visualIndex = 0
    incoming.forEach(edge => {
      const src = nodesById.get(edge.source)
      if (!src) return
      const indexNumber = src.kind === 'audio'
        ? slots.findIndex(s => s.kind === 'wired' && s.edgeId === edge.id) + 1
        : ++visualIndex
      if (!indexNumber) return
      const files = src.filePaths?.length ? src.filePaths : src.filePath ? [src.filePath] : []
      const preview = files[edge.sourceIndex ?? src.selectedIndex ?? 0] ?? src.filePath
      items.push({
        edgeId: edge.id,
        sourceNode: src,
        role: canvasInputRole(inspectorNode.kind, src.kind, edge.role),
        label: edge.label,
        previewFilePath: preview,
        indexNumber,
      })
    })
    return items
  }, [edgeRecords, inspectorNode, nodesById, paramValues])

  const allCanvasAssets = useMemo(
    () =>
      rfNodes
        .filter(
          n =>
            n.data.item.status === 'completed' &&
            Boolean(n.data.item.filePath),
        )
        .map(n => n.data.item),
    [rfNodes],
  )

  const selectedNodes = useMemo(
    () => rfNodes.filter(n => n.selected).map(n => n.data.item),
    [rfNodes],
  )

  const selectedMediaNodes = useMemo(
    () =>
      selectedNodes
        .filter(
          n =>
            n.status === 'completed' &&
            Boolean(n.filePath),
        )
        .sort((a, b) => a.position.y - b.position.y),
    [selectedNodes],
  )

  const effectiveCategory: 'image' | 'edit' | 'video' = inspectorNode
    ? inspectorNode.kind === 'video'
      ? 'video'
      : connectedRefs.length > 0
        ? 'edit'
        : 'image'
    : standaloneKind

  const recoveryLabel = inspectorNode?.status === 'failed' && inspectorNode.kind === 'video' && inspectorNode.taskId
    ? inspectorNode.errorCode === 'VIDEO_POLL_FAILED' ? '继续查询'
      : inspectorNode.errorCode === 'VIDEO_DOWNLOAD_FAILED' ? '重新下载' : undefined
    : undefined

  const isLockedGeneratedNode =
    Boolean(recoveryLabel) ||
    inspectorNode?.status === 'completed' ||
    inspectorNode?.status === 'running' ||
    inspectorNode?.status === 'pending'
  isLockedGeneratedNodeRef.current = isLockedGeneratedNode

  // Never silently map a missing paid model to a different item in the catalog.
  const currentModelId = dockModelOverride || inspectorNode?.model || modelByCategory[effectiveCategory]
  const currentModel = models.find(m => m.id === currentModelId && m.categories.includes(effectiveCategory))
  const canUpscale = Boolean(paramValues._imagePath) ||
    (Array.isArray(paramValues._agentUnlinkedImageRefs) && paramValues._agentUnlinkedImageRefs.some(ref => ref?.role !== 'mask' && ref?.path)) ||
    connectedRefs.some(ref =>
      ref.sourceNode.kind === 'image' && ref.role !== 'mask' && ref.previewFilePath)

  const loadedParams = loadedSettings.current?.id === inspectorNode?.id ? loadedSettings.current?.params : undefined

  // Keep local changes on a result separate from the actual submitted parameters.
  useLayoutEffect(() => {
    if (!inspectorNode || !isLockedGeneratedNode) return
    if (dockModelOverride || JSON.stringify(paramValues) !== JSON.stringify(loadedParams ?? inspectorNode.params)) {
      comparisonSettings.current.set(inspectorNode.id, { model: currentModelId, params: paramValues })
    } else {
      comparisonSettings.current.delete(inspectorNode.id)
    }
  }, [inspectorNode, isLockedGeneratedNode, dockModelOverride, currentModelId, paramValues, loadedParams])

  // Removing the last source restores the ordinary ratio controls for image-only operations.
  // Never patch a result card (or an earlier failed request) just because it was selected.
  useEffect(() => {
    if (canUpscale || paramValues._needsSourceImage) return
    const layers = dimensionSource(currentModelId, 'image', paramValues) === 'layers'
    if (paramValues.task !== 'UPSCALE' && !layers) return
    const regular = { ...paramValues }
    if (layers) delete regular.layer_decomposition
    else delete regular.task
    setParamValues(regular)
    if (inspectorNode?.status === 'draft') {
      void api.patchNode(inspectorNode.id, { params: regular })
        .catch(() => showToast('常规生成设置未能保存到草稿，请检查连接'))
    }
  }, [canUpscale, currentModelId, inspectorNode?.id, inspectorNode?.status, paramValues, showToast])

  const isDuplicateRunningSubmit = useMemo(() => {
    if (!inspectorNode) return false
    if (inspectorNode.status !== 'pending' && inspectorNode.status !== 'running') return false
    const normalizedPrompt = audioPrompt(prompt).trim()
    if (normalizedPrompt !== audioPrompt(inspectorNode.prompt || '').trim()) return false
    if (currentModelId !== inspectorNode.model) return false
    try {
      const extra = rawExtraJson.trim() ? canvasExtraParams(currentModelId, JSON.parse(rawExtraJson)) : undefined
      // Normalize BOTH sides. The initial request can use JSON aliases or
      // implicit defaults while the picker and the running card use pixels.
      const roles = connectedRefs.map(ref => ref.role)
      const key = (params: Record<string, unknown>) => runningRequestKey(currentModel?.dimensionConfig, params, roles, id => {
        const source = connectedRefs.find(r => r.edgeId === id)?.sourceNode
        return source?.sha256 ?? source?.id
      })
      const current = key({ ...paramValues, ...extra })
      return current === key(inspectorNode.params) || Boolean(loadedParams && current === key(loadedParams))
    } catch {
      // The form reports malformed JSON and unavailable tiers separately.
      return false
    }
  }, [currentModelId, currentModel, inspectorNode, connectedRefs, paramValues, prompt, rawExtraJson, loadedParams])

  const clearJustSubmitted = useCallback(() => {
    if (justSubmittedTimerRef.current) {
      clearTimeout(justSubmittedTimerRef.current)
      justSubmittedTimerRef.current = null
    }
    setJustSubmitted(false)
  }, [])

  const markJustSubmitted = useCallback(() => {
    if (justSubmittedTimerRef.current) clearTimeout(justSubmittedTimerRef.current)
    setJustSubmitted(true)
    justSubmittedTimerRef.current = setTimeout(() => {
      setJustSubmitted(false)
      justSubmittedTimerRef.current = null
    }, 1400)
  }, [])

  // Immediately clear transient "just submitted" checkmark once the user edits inputs into fork-ready state
  useEffect(() => {
    if (
      justSubmitted &&
      !submitting &&
      (inspectorNode?.status === 'pending' || inspectorNode?.status === 'running') &&
      !isDuplicateRunningSubmit
    ) {
      clearJustSubmitted()
    }
  }, [clearJustSubmitted, inspectorNode?.status, isDuplicateRunningSubmit, justSubmitted, submitting])

  const pickSiblingComparisonPosition = useCallback(
    (baseNode: CanvasNodeData, hasIncomingEdges: boolean): { x: number; y: number } => {
      const isOccupied = (x: number, y: number) =>
        rfNodes.some(
          n =>
            n.id !== baseNode.id &&
            Math.abs(n.position.x - x) < 300 &&
            Math.abs(n.position.y - y) < 380,
        )

      if (hasIncomingEdges) {
        // Stack vertically in the same downstream column so all models sharing the same upstream references align neatly
        const x = baseNode.position.x
        let y = baseNode.position.y + 450
        while (isOccupied(x, y)) {
          y += 450
        }
        return { x: Math.round(x), y: Math.round(y) }
      }

      // Standalone comparison: place side-by-side to the right first, wrapping cleanly if needed
      let x = baseNode.position.x + 376
      let y = baseNode.position.y
      let attempts = 0
      while (isOccupied(x, y) && attempts < 12) {
        attempts++
        if (attempts % 3 === 0) {
          x = baseNode.position.x
          y += 450
        } else {
          x += 376
        }
      }
      return { x: Math.round(x), y: Math.round(y) }
    },
    [rfNodes],
  )

  const focusAndFrameSubmittedNode = useCallback(
    (targetNode: CanvasNodeData, parentNodeIds: string[] = [], inheritedExtra?: string) => {
      knownNodeIdsRef.current.add(targetNode.id)
      setRfNodes(prev => {
        const exists = prev.some(n => n.id === targetNode.id)
        if (exists) {
          return prev.map(n => {
            if (n.id !== targetNode.id) {
              return n.selected ? { ...n, selected: false } : n
            }
            const cur = n.data.item
            // Guard against HTTP 202 vs SSE race: never overwrite a node that has already progressed via SSE!
            const preferCurrent =
              ((cur.status === 'completed' || cur.status === 'failed') &&
                (targetNode.status === 'running' ||
                  targetNode.status === 'pending' ||
                  targetNode.status === 'draft')) ||
              ((cur.status === 'running' || cur.status === 'pending') &&
                targetNode.status === 'draft')
            const effectiveItem = preferCurrent ? cur : targetNode
            return {
              ...n,
              selected: true,
              deletable: effectiveItem.status !== 'pending' && effectiveItem.status !== 'running',
              position: effectiveItem.position,
              data: { ...n.data, item: effectiveItem },
            }
          })
        }
        return [
          ...prev.map(n => (n.selected ? { ...n, selected: false } : n)),
          toFlowNode(targetNode, isLinkTargetMode, true),
        ]
      })
      focusNodeInDock(targetNode, inheritedExtra)

      // Include immediate connected upstream reference cards if reasonably nearby so wire context stays visible
      const framingNodes: CanvasNodeData[] = [targetNode]
      if (parentNodeIds.length > 0 && parentNodeIds.length <= 3) {
        for (const pid of parentNodeIds) {
          const parentItem = nodesById.get(pid)
          if (
            parentItem &&
            Math.abs(parentItem.position.x - targetNode.position.x) <= 1150 &&
            Math.abs(parentItem.position.y - targetNode.position.y) <= 950
          ) {
            framingNodes.push(parentItem)
          }
        }
      }

      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          fitToSafeViewportRef.current(framingNodes, 320)
        })
      })
    },
    [focusNodeInDock, isLinkTargetMode, nodesById, setRfNodes, toFlowNode],
  )

  // --- Interactive Wiring Handlers ---
  // Dragging a wire and batch selection bypass the dock's filtered asset picker.
  const allowVideoReference = useCallback((target?: CanvasNodeData) => {
    const model = target && target.id !== inspectorNode?.id ? target.model : currentModelId
    if (videoReferenceProfile(model)?.maxVideos !== 0) return true
    showToast('当前模型不支持参考视频，请切换模型')
    return false
  }, [currentModelId, inspectorNode?.id, showToast])

  const allowAudioReference = useCallback((target?: CanvasNodeData) => {
    const model = target && target.id !== inspectorNode?.id ? target.model : currentModelId
    if ((target?.kind ?? effectiveCategory) !== 'video' || target?.source === 'upload') {
      showToast('音频只能连入视频创作卡')
      return false
    }
    if (videoReferenceProfile(model)?.maxAudios) return true
    showToast('当前模型不支持参考音频，请切换模型')
    return false
  }, [currentModelId, effectiveCategory, inspectorNode?.id, showToast])

  const handleConnect = useCallback(
    async (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return
      try {
        const confirmedSrcIdx = await resolveConfirmedSourceIndex(conn.source)
        if (confirmedSrcIdx === null) return
        const targetId = conn.target
        const targetNode = nodesById.get(targetId)
        if (nodesById.get(conn.source)?.kind === 'audio' && !allowAudioReference(targetNode)) return
        if (targetNode && nodesById.get(conn.source)?.kind === 'video' && !allowVideoReference(targetNode)) return
        // If user dragged a wire onto a raw uploaded asset card, automatically spawn a new Image Generator card instead of mutating the raw upload!
        if (targetNode && (targetNode.source === 'upload' || targetNode.source === 'frame-capture')) {
          const confirmedTargetIdx = await resolveConfirmedSourceIndex(
            targetNode.id,
            targetNode.selectedIndex ?? 0,
          )
          if (confirmedTargetIdx === null) return
          const spawned = await api.createDraftNode({
            kind: 'image',
            connectFrom: [
              { sourceNodeId: targetNode.id, role: 'edit_source', sourceIndex: confirmedTargetIdx },
              { sourceNodeId: conn.source, role: 'edit_extra', sourceIndex: confirmedSrcIdx },
            ],
          })
          focusNodeInDock(spawned.node)
          showToast('已新建图片草稿并连入两张素材图')
          return
        }
        const result = await api.connectEdge({ source: conn.source, target: targetId, sourceIndex: confirmedSrcIdx })
        const updatedTarget = result.node ?? nodesById.get(targetId)
        if (updatedTarget) focusNodeInDock(updatedTarget)
        showToast('已连入参考素材')
      } catch (err) {
        showToast('连线失败', err)
      }
    },
    [allowAudioReference, allowVideoReference, focusNodeInDock, nodesById, resolveConfirmedSourceIndex, showToast],
  )

  const handleEdgesDelete = async (deletedEdges: Edge[]) => {
    const slots = audioSlots(paramValues)
    const ids = new Set(slots.flatMap(slot => slot.kind === 'wired' ? [slot.edgeId] : []))
    const removed = new Set(deletedEdges.filter(e => ids.has(e.id)).map(e => e.id))
    if (removed.size) changeAudioSlots(slots.filter(s => s.kind !== 'wired' || !removed.has(s.edgeId)))
    for (const e of deletedEdges) {
      if (!removed.has(e.id)) await api.deleteEdge(e.id).catch(err => showToast('移除连线失败', err))
    }
  }

  const handleConnectStart = useCallback(
    (ev: MouseEvent | TouchEvent, params: { nodeId: string | null; handleType: string | null }) => {
      if (params.handleType === 'source' && params.nodeId) {
        connectingSourceRef.current = params.nodeId
        const cx = 'touches' in ev ? (ev.touches[0]?.clientX ?? 0) : ev.clientX
        const cy = 'touches' in ev ? (ev.touches[0]?.clientY ?? 0) : ev.clientY
        connectStartPointRef.current = { x: cx, y: cy }
      } else {
        connectingSourceRef.current = null
        connectStartPointRef.current = null
      }
    },
    [],
  )

  const handleConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, connectionState: FinalConnectionState) => {
      const sourceNodeId = connectingSourceRef.current
      const startPt = connectStartPointRef.current
      connectingSourceRef.current = null
      connectStartPointRef.current = null
      if (!sourceNodeId || connectionState.isValid) return

      const clientX =
        'changedTouches' in event ? (event.changedTouches[0]?.clientX ?? 200) : event.clientX
      const clientY =
        'changedTouches' in event ? (event.changedTouches[0]?.clientY ?? 200) : event.clientY
      const targetEl = event.target as HTMLElement | null

      const dragDist = startPt ? Math.hypot(clientX - startPt.x, clientY - startPt.y) : 999
      const isDirectHandleClick = dragDist < 12 || Boolean(targetEl?.closest('.wire-handle-out'))

      if (isDirectHandleClick) {
        // Single-click directly on (+) -> open spawn menu immediately and auto-place to the right!
        setSpawnMenu({
          sourceNodeId,
          screenX: Math.min(clientX + 12, window.innerWidth - 235),
          screenY: Math.max(54, Math.min(clientY - 18, window.innerHeight - 220)),
          flowPos: undefined,
        })
        return
      }

      if (!targetEl?.closest('.react-flow__pane')) return

      const flowPos = screenToFlowPosition({ x: clientX, y: clientY })
      setSpawnMenu({
        sourceNodeId,
        screenX: Math.min(clientX, window.innerWidth - 230),
        screenY: Math.min(clientY, window.innerHeight - 210),
        flowPos,
      })
    },
    [screenToFlowPosition],
  )

  const mediaOutputPath = (node: CanvasNodeData, index: number) =>
    node.filePaths?.length ? node.filePaths[index] : index === 0 ? node.filePath : undefined

  const handleCopyImage = async (node: CanvasNodeData, index: number) => {
    try {
      const path = mediaOutputPath(node, index)
      if (!path) throw new Error('该子图文件不可用')
      await copyImageUrlToClipboard(mediaFileUrl(path))
      showToast('图片已复制到剪贴板')
    } catch (err) {
      showToast('复制图片失败', err)
    }
  }

  // A draft response can reach the dock before the edge events. Install its wires before
  // focusing it so a valid UPSCALE never looks like an unconnected text-to-image draft.
  const adoptDraftEdges = (edges: CanvasEdgeData[]) => {
    const next = edges.reduce(upsertEdgeInPlace<CanvasEdgeData>, edgeRecordsRef.current)
    edgeRecordsRef.current = next
    setEdgeRecords(prev => edges.reduce(upsertEdgeInPlace<CanvasEdgeData>, prev))
    setRfEdges(prev => edges.reduce((all, edge) => upsertEdgeInPlace(all, toFlowEdge(edge)), prev))
    return next
  }

  const retryingNodes = useRef(new Set<string>())
  const handleRetryNode = async (node: CanvasNodeData) => {
    if (retryingNodes.current.has(node.id)) return
    const missing = missingReferenceWarning(node.params)
    if (missing) {
      if (activeNodeIdRef.current !== node.id) focusNodeInDock(node)
      setDockCollapsed(false)
      showToast(missing)
      return
    }
    if (catalogState !== 'ready' || !models.some(m => m.id === node.model)) {
      showToast('原模型不可用，请检查模型列表并重新选择')
      return
    }
    if (node.kind === 'video') {
      const roles = edgeRecordsRef.current.filter(edge => edge.target === node.id)
        .map(edge => canvasInputRole(node.kind, nodesByIdRef.current.get(edge.source)?.kind, edge.role))
      const warning = videoCanvasWarning(node.model, node.params, roles)
      if (warning) {
        showToast(warning)
        return
      }
    }
    if (node.params.task === 'UPSCALE' && !node.params._imagePath &&
        !(Array.isArray(node.params._agentUnlinkedImageRefs) && node.params._agentUnlinkedImageRefs.some(ref => ref?.role !== 'mask' && ref?.path)) &&
        !edgeRecordsRef.current.some(edge => {
      if (edge.target !== node.id || edge.role === 'mask') return false
      const source = nodesByIdRef.current.get(edge.source)
      return source?.kind === 'image' && mediaOutputPath(source, edge.sourceIndex ?? source.selectedIndex ?? 0)
    })) {
      showToast('高清超分需要先添加参考图')
      return
    }
    retryingNodes.current.add(node.id)
    try {
      const started = await api.runNode(node.id, { prompt: node.prompt, model: node.model, params: node.params })
      clearCardDraft(node.id, node.prompt)
      focusAndFrameSubmittedNode(started.node, edgeRecordsRef.current.filter(e => e.target === node.id).map(e => e.source))
      showToast('已按原参数重新提交生成')
    } catch (err) {
      showToast('提交失败', err)
    } finally {
      retryingNodes.current.delete(node.id)
    }
  }

  const spawnFromImageOrVideo = async (
    source: CanvasNodeData,
    kind: 'image' | 'video',
    options: { index?: number; prompt?: string; upscale?: boolean; position?: { x: number; y: number }; role?: CanvasEdgeRole } = {},
  ) => {
    try {
      const index = options.index ?? await resolveConfirmedSourceIndex(source.id, source.selectedIndex ?? 0)
      if (index === null || !mediaOutputPath(source, index)) return
      const role = options.role ?? (source.kind === 'audio' ? 'reference_audio' : source.kind === 'video' ? 'video_reference' : kind === 'video' ? 'first_frame' : 'edit_source')
      const result = await api.createDraftNode({
        kind,
        position: options.position,
        prompt: options.prompt,
        ...(options.upscale ? { model: 'google/gemini-nano-banana-3', params: { task: 'UPSCALE', size: '4K' } } : {}),
        connectFrom: [{ sourceNodeId: source.id, role, sourceIndex: index }],
      })
      adoptDraftEdges(result.edges)
      focusAndFrameSubmittedNode(result.node, [source.id])
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.dock-textarea')?.focus())
      showToast(options.upscale ? '已创建 4K 超分草稿，可直接生成或切换 8K' : '已新建草稿并连入参考素材')
      return result.node
    } catch (err) {
      showToast('创建卡片失败', err)
    }
  }

  const handleSpawnFromMenu = async (kind: 'image' | 'video', role: CanvasEdgeRole, upscale = false) => {
    if (!spawnMenu) return
    const source = nodesById.get(spawnMenu.sourceNodeId)
    const position = spawnMenu.flowPos
    setSpawnMenu(null)
    if (source) await spawnFromImageOrVideo(source, kind, { role, position, upscale })
  }

  // Batch connect multiple selected nodes (images & videos) into a brand-new node
  const handleBatchSpawnAndConnect = async (targetKind: 'image' | 'video') => {
    const sources =
      targetKind === 'image'
        ? selectedMediaNodes.filter(n => n.kind === 'image')
        : selectedMediaNodes
    if (sources.length === 0) return
    try {
      let imgIdx = 0
      const connectFrom: Array<{
        sourceNodeId: string
        role: CanvasEdgeRole
        sourceIndex?: number
      }> = []
      for (const n of sources) {
        if (n.kind === 'audio') {
          connectFrom.push({ sourceNodeId: n.id, role: 'reference_audio' })
          continue
        }
        if (n.kind === 'video') {
          connectFrom.push({ sourceNodeId: n.id, role: 'video_reference' })
          continue
        }
        const confirmedIdx = await resolveConfirmedSourceIndex(n.id, n.selectedIndex ?? 0)
        if (confirmedIdx === null) return
        const curImgIdx = imgIdx++
        connectFrom.push({
          sourceNodeId: n.id,
          sourceIndex: confirmedIdx,
          role: (targetKind === 'video'
            ? sources.some(n => n.kind !== 'image') ? 'reference_image' : curImgIdx === 0
              ? 'first_frame'
              : curImgIdx === 1
                ? 'last_frame'
                : 'reference_image'
            : curImgIdx === 0
              ? 'edit_source'
              : 'edit_extra') as CanvasEdgeRole,
        })
      }
      const res = await api.createDraftNode({ kind: targetKind, connectFrom })
      adoptDraftEdges(res.edges)
      focusNodeInDock(res.node)
      showToast(
        `已新建${targetKind === 'video' ? '视频' : '图片'}卡并连入 ${connectFrom.length} 个素材`,
      )
    } catch (err) {
      showToast('批量连接失败', err)
    }
  }

  const handleNodeClick = useCallback(
    async (_ev: React.MouseEvent, clickedFlowNode: Node<MediaFlowNodeData>) => {
      const targetEl = _ev.target as HTMLElement | null
      if (targetEl?.closest('.wire-handle-out')) {
        return
      }
      setSpawnMenu(null)
      setPaneMenu(null)
      const clickedItem = clickedFlowNode.data.item

      // If in "连接到已有卡片" aiming mode: wire all selected media nodes into clickedItem!
      if (isLinkTargetMode) {
        setIsLinkTargetMode(false)
        const sources = selectedMediaNodes.filter(s => s.id !== clickedItem.id)
        if (sources.length === 0) return
        if (sources.some(src => src.kind === 'video') && !allowVideoReference(clickedItem)) return
        if (sources.some(src => src.kind === 'audio') && !allowAudioReference(clickedItem)) return
        try {
          const inputs = []
          for (const src of sources) {
            const confirmedIdx = await resolveConfirmedSourceIndex(src.id, src.selectedIndex ?? 0)
            if (confirmedIdx === null) return
            inputs.push({ sourceNodeId: src.id, sourceIndex: confirmedIdx })
          }
          const result = await api.connectBatch(clickedItem.id, inputs)
          focusNodeInDock(result.node)
          showToast(`已将 ${sources.length} 个素材连线到目标卡片`)
        } catch (err) {
          showToast('连接失败', err)
        }
        return
      }

      // Normal single-click selection (skip overriding multi-select if Shift/Meta held)
      if (_ev.shiftKey || _ev.metaKey || _ev.ctrlKey) return
      focusNodeInDock(clickedItem)
    },
    [allowAudioReference, allowVideoReference, focusNodeInDock, isLinkTargetMode, resolveConfirmedSourceIndex, selectedMediaNodes, showToast],
  )

  const handlePaneClick = useCallback(
    async (ev: React.MouseEvent) => {
      setSpawnMenu(null)
      setPaneMenu(null)
      if (isLinkTargetMode) {
        setIsLinkTargetMode(false)
        return
      }

      const now = Date.now()
      const isDouble = now - lastPaneClickRef.current < 280
      lastPaneClickRef.current = now

      if (isDouble) {
        // Double-click blank canvas -> spawn an independent standalone image generator node right at cursor!
        const pos = screenToFlowPosition({ x: ev.clientX, y: ev.clientY })
        const res = await api.createDraftNode({ kind: standaloneKind, position: pos })
        focusNodeInDock(res.node)
        showToast(`已新建${standaloneKind === 'video' ? '视频' : '图片'}卡`)
        return
      }

      // Single-click blank canvas -> return cleanly to Pure Standalone Creation Mode (0 references)!
      focusNodeInDock(undefined)
    },
    [focusNodeInDock, isLinkTargetMode, screenToFlowPosition, showToast, standaloneKind],
  )

  const handlePaneContextMenu = useCallback(
    (ev: MouseEvent | React.MouseEvent) => {
      ev.preventDefault()
      setSpawnMenu(null)
      const clientX = ev.clientX
      const clientY = ev.clientY
      const flowPos = screenToFlowPosition({ x: clientX, y: clientY })
      setPaneMenu({
        screenX: Math.min(clientX, window.innerWidth - 228),
        screenY: Math.max(52, Math.min(clientY, window.innerHeight - 255)),
        flowPos,
      })
    },
    [screenToFlowPosition],
  )

  const handleCreateFromPaneMenu = async (kind: 'image' | 'video') => {
    const pos = paneMenu?.flowPos
    setPaneMenu(null)
    try {
      const res = await api.createDraftNode({ kind, position: pos })
      focusNodeInDock(res.node)
      showToast(`已新建${kind === 'video' ? '视频' : '图片'}卡`)
    } catch (err) {
      showToast('新建卡片失败', err)
    }
  }

  const handleNodeDragStop = useCallback(
    (_ev: unknown, _node: Node<MediaFlowNodeData>, allDragged: Node<MediaFlowNodeData>[]) => {
      const positions: Record<string, { x: number; y: number }> = {}
      for (const n of allDragged) positions[n.id] = n.position
      void api.savePositions(positions)
    },
    [],
  )

  const handleUploadFileToCanvas = async (file: File) => {
    try {
      const result = await api.uploadLocalFile(file)
      showToast(result.node.kind === 'audio'
        ? effectiveCategory === 'video' ? '音频已保存在本地，点击 + 即可引用' : '音频已保存在本地，切换到生视频后可引用'
        : `已上传素材：${file.name}（按住卡片右侧 (+) 即可拉线引用）`)
      return result.node
    } catch (err) {
      showToast('上传失败', err)
    }
  }

  // When user clicks [+] or @mentions a canvas image/local file inside PromptDock
  const handleConnectCanvasImageToDock = (
    srcNode: CanvasNodeData,
    mentionInsertion?: PendingMentionInsertion,
    repeat = false,
  ): Promise<{ ok: boolean; indexNumber?: number; targetId?: string }> => {
    // Synchronously capture target node & its own prompt snapshot BEFORE any await or card switch!
    // A selected raw asset still displays the standalone form.
    if (activeNodeIdRef.current && !inspectorNodeRef.current && dockTarget?.asset) focusNodeInDock()
    const enqueuedTargetNode = inspectorNodeRef.current
    const enqueuedLocked = isLockedGeneratedNodeRef.current
    const enqueuedTargetId = enqueuedTargetNode?.id
    const enqueuedPromptSnapshot = mentionInsertion
      ? mentionInsertion.optimisticPrompt
      : enqueuedTargetId
        ? (nodePromptByIdRef.current.get(enqueuedTargetId) ?? latestPromptRef.current)
        : latestPromptRef.current
    if (enqueuedTargetId) {
      nodePromptByIdRef.current.set(enqueuedTargetId, enqueuedPromptSnapshot)
      inFlightConnectNodesRef.current.add(enqueuedTargetId)
    }

    const onOriginalMode = () => standaloneKindRef.current === standaloneKind
    const resolveFinalPromptAfterReorder = (options: {
      targetNodeId?: string
      oldOrderedEdges: CanvasEdgeData[]
      newOrderedEdges: CanvasEdgeData[]
      assignedIndex: number
      /** For forked nodes where brand-new edge IDs were created, map old index -> new edge index directly. */
      oldIndexToNewIndex?: ReadonlyMap<number, number>
    }): string => {
      const { targetNodeId, oldOrderedEdges, newOrderedEdges, assignedIndex, oldIndexToNewIndex } = options
      // Read ONLY from the originating target node's own prompt state — NEVER from a newly focused card!
      const isStillFocusedOnTarget = targetNodeId
        ? activeNodeIdRef.current === targetNodeId
        : activeNodeIdRef.current === undefined && onOriginalMode()
      const currentNodeText = targetNodeId
        ? isStillFocusedOnTarget
          ? latestPromptRef.current
          : (nodePromptByIdRef.current.get(targetNodeId) ?? enqueuedPromptSnapshot)
        : isStillFocusedOnTarget
          ? latestPromptRef.current
          : enqueuedPromptSnapshot

      let workingTemplate = currentNodeText
      if (mentionInsertion) {
        if (currentNodeText.startsWith(mentionInsertion.optimisticPrompt)) {
          workingTemplate =
            mentionInsertion.templatePrompt +
            currentNodeText.slice(mentionInsertion.optimisticPrompt.length)
        } else if (currentNodeText === mentionInsertion.prevPrompt) {
          workingTemplate = mentionInsertion.templatePrompt
        }
      }

      let remapped = workingTemplate
      if (oldOrderedEdges.length > 0) {
        if (oldIndexToNewIndex) {
          remapped = workingTemplate
            .replace(/@(图|视频|音频)(\d+)(?!\d)/g, (full, kind: string, numStr: string) => {
              const n = Number(numStr)
              if (kind === '音频') return full
              const nextNum = oldIndexToNewIndex.get(n)
              if (nextNum === undefined) return full
              return `@${kind}${nextNum}`
            })
            .replace(/[ \t]{2,}/g, ' ')
        } else {
          const oldRefs = oldOrderedEdges.filter(visualEdge).map((e, i) => ({ edgeId: e.id, kind: nodesByIdRef.current.get(e.source)?.kind, indexNumber: i + 1 }))
          const newIndexByEdgeId = new Map<string, number>()
          newOrderedEdges.filter(visualEdge).forEach((e, i) => newIndexByEdgeId.set(e.id, i + 1))
          remapped = remapPromptMentionsByEdgeMap(workingTemplate, oldRefs, newIndexByEdgeId)
        }
      }

      if (mentionInsertion && remapped.includes(mentionInsertion.placeholder)) {
        const finalToken = `@${mentionInsertion.prefix}${assignedIndex}`
        remapped = remapped.split(mentionInsertion.placeholder).join(finalToken)
      }
      return remapped
    }

    // A numbered mention only makes sense on the card that owns its edge.
    // Keep any text typed during the connection, even if the user switched cards.
    const undoStandaloneMention = () => {
      if (!mentionInsertion) return
      standalone.setPrompt(text => text.startsWith(mentionInsertion.optimisticPrompt)
        ? mentionInsertion.prevPrompt + text.slice(mentionInsertion.optimisticPrompt.length)
        : text)
    }

    const rollbackMentionInsertion = (targetNodeId?: string) => {
      if (!mentionInsertion) return
      const isStillFocusedOnTarget = targetNodeId
        ? activeNodeIdRef.current === targetNodeId
        : activeNodeIdRef.current === undefined && onOriginalMode()
      const basePrompt = targetNodeId
        ? isStillFocusedOnTarget
          ? latestPromptRef.current
          : (nodePromptByIdRef.current.get(targetNodeId) ?? enqueuedPromptSnapshot)
        : isStillFocusedOnTarget
          ? latestPromptRef.current
          : enqueuedPromptSnapshot
      if (basePrompt.startsWith(mentionInsertion.optimisticPrompt)) {
        const restored =
          mentionInsertion.prevPrompt +
          basePrompt.slice(mentionInsertion.optimisticPrompt.length)
        if (targetNodeId) {
          nodePromptByIdRef.current.set(targetNodeId, restored)
          localStorage.setItem('lyrouter_draft_' + targetNodeId, restored)
          setRfNodes(prev =>
            prev.map(n =>
              n.id === targetNodeId ? { ...n, data: { ...n.data, item: { ...n.data.item, prompt: restored } } } : n,
            ),
          )
        }
        if (!targetNodeId) undoStandaloneMention()
        if (isStillFocusedOnTarget) {
          latestPromptRef.current = restored
          if (targetNodeId) card.setPrompt(restored)
        }
      }
    }

    const runStep = async (): Promise<{ ok: boolean; indexNumber?: number; targetId?: string }> => {
      // Keep the originally enqueued target node; only adopt a newly created draft from an earlier queued
      // standalone pick if we started in standalone mode (`!enqueuedTargetNode`) and haven't switched away.
      const curInspector =
        enqueuedTargetNode ??
        (onOriginalMode() && activeNodeIdRef.current === inspectorNodeRef.current?.id
          ? inspectorNodeRef.current
          : undefined)
      const curLocked = enqueuedTargetNode ? enqueuedLocked : isLockedGeneratedNodeRef.current
      const startedTargetId = curInspector?.id
      try {
        const confirmedSrcIdx = await resolveConfirmedSourceIndex(
          srcNode.id,
          srcNode.selectedIndex ?? 0,
        )
        if (confirmedSrcIdx === null) {
          rollbackMentionInsertion(startedTargetId)
          return { ok: false }
        }
        if (curInspector && !curLocked) {
          const oldOrderedEdges = orderEdgesForNode(
            curInspector.kind,
            edgeRecordsRef.current.filter(e => e.target === curInspector.id && retainedInput(e, paramValues)),
          )
          const res = await api.connectEdge({
            source: srcNode.id,
            target: curInspector.id,
            preserveSlot: repeat,
            sourceIndex: confirmedSrcIdx,
          })
          const nextEdges = upsertEdgeInPlace(edgeRecordsRef.current, res.edge)
          edgeRecordsRef.current = nextEdges
          setEdgeRecords(nextEdges)
          setRfEdges(prev => upsertEdgeInPlace(prev, toFlowEdge(res.edge)))
          const newOrderedEdges = orderEdgesForNode(
            curInspector.kind,
            nextEdges.filter(e => e.target === curInspector.id),
          )
          const addedAudio = srcNode.kind === 'audio'
          const slots = audioSlots(res.node?.params ?? {})
          if (addedAudio && activeNodeIdRef.current === curInspector.id) {
            card.setParamValues(prev => withAudioSlots(prev, slots))
          }
          const assignedIdx = addedAudio
            ? slots.findIndex(s => s.kind === 'wired' && s.edgeId === res.edge.id)
            : newOrderedEdges.filter(visualEdge).findIndex(e => e.id === res.edge.id)
          const assignedIndex = assignedIdx >= 0 ? assignedIdx + 1
            : srcNode.kind === 'audio' ? audioSlots(res.node.params).length : newOrderedEdges.filter(visualEdge).length

          const finalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: curInspector.id,
            oldOrderedEdges,
            newOrderedEdges,
            assignedIndex,
          })
          nodePromptByIdRef.current.set(curInspector.id, finalPrompt)
          localStorage.setItem('lyrouter_draft_' + curInspector.id, finalPrompt)
          setRfNodes(prev =>
            prev.map(n =>
              n.id === curInspector.id
                ? { ...n, data: { ...n.data, item: { ...n.data.item, prompt: finalPrompt } } }
                : n,
            ),
          )
          // Only sync the live dock textarea if this target node is still focused
          if (activeNodeIdRef.current === startedTargetId) {
            latestPromptRef.current = finalPrompt
            card.setPrompt(finalPrompt)
          }
          await api.patchNode(curInspector.id, { prompt: finalPrompt })
          showToast('已连入参考素材')
          return { ok: true, indexNumber: assignedIndex, targetId: curInspector.id }
        } else if (curInspector && curLocked) {
          // Completed/running card is selected -> preserve it untouched and fork a new wired draft node!
          const oldOrderedEdges = orderEdgesForNode(
            curInspector.kind,
            edgeRecordsRef.current.filter(e => e.target === curInspector.id && retainedInput(e, paramValues)),
          )
          const clonedIncoming = oldOrderedEdges.map(cloneConnection)
          const nextConnect = [
            ...clonedIncoming,
            { sourceNodeId: srcNode.id, sourceIndex: confirmedSrcIdx },
          ]
          const branchPos = pickSiblingComparisonPosition(curInspector, true)
          const res = await api.createDraftNode({
            kind: curInspector.kind === 'video' ? 'video' : 'image',
            position: branchPos,
            prompt: enqueuedPromptSnapshot,
            model: currentModelId,
            params: paramValues,
            connectFrom: nextConnect,
          })
          const nextEdges = adoptDraftEdges(res.edges)
          const newOrderedEdges = orderEdgesForNode(
            res.node.kind,
            nextEdges.filter(e => e.target === res.node.id),
          )
          const oldIndexToNewIndex = new Map<number, number>()
          let oldVisualIndex = 0
          for (let i = 0; i < oldOrderedEdges.length && i < res.edges.length; i++) {
            const clonedEdge = res.edges[i]!
            if (!visualEdge(clonedEdge)) continue
            oldVisualIndex++
            const pos = newOrderedEdges.filter(visualEdge).findIndex(e => e.id === clonedEdge.id)
            if (pos >= 0) oldIndexToNewIndex.set(oldVisualIndex, pos + 1)
          }
          const lastCreated = res.edges.at(-1)
          const assignedIdx = srcNode.kind === 'audio'
            ? audioSlots(res.node.params).findIndex(s => s.kind === 'wired' && s.edgeId === lastCreated?.id)
            : newOrderedEdges.filter(visualEdge).findIndex(e => e.id === lastCreated?.id)
          const assignedIndex = assignedIdx >= 0 ? assignedIdx + 1
            : srcNode.kind === 'audio' ? audioSlots(res.node.params).length : newOrderedEdges.filter(visualEdge).length

          const finalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: curInspector.id,
            oldOrderedEdges,
            newOrderedEdges,
            assignedIndex,
            oldIndexToNewIndex,
          })
          nodePromptByIdRef.current.set(res.node.id, finalPrompt)
          const hydratedNode: CanvasNodeData = {
            ...res.node,
            prompt: finalPrompt,
          }
          const stillOnOrigin = activeNodeIdRef.current === startedTargetId
          knownNodeIdsRef.current.add(res.node.id)
          setRfNodes(prev =>
            prev.some(n => n.id === res.node.id)
              ? prev.map(n =>
                  n.id === res.node.id
                    ? { ...n, selected: stillOnOrigin ? true : n.selected, data: { ...n.data, item: hydratedNode } }
                    : stillOnOrigin
                      ? { ...n, selected: false }
                      : n,
                )
              : [
                  ...prev.map(n => (stillOnOrigin && n.selected ? { ...n, selected: false } : n)),
                  toFlowNode(hydratedNode, false, stillOnOrigin),
                ],
          )
          if (stillOnOrigin) {
            latestPromptRef.current = finalPrompt
            inspectorNodeRef.current = hydratedNode
            isLockedGeneratedNodeRef.current = false
            focusAndFrameSubmittedNode(
              hydratedNode,
              nextConnect.map(c => c.sourceNodeId),
              rawExtraJson,
            )
          }
          if (finalPrompt !== res.node.prompt) {
            await api.patchNode(res.node.id, { prompt: finalPrompt })
          }
          showToast('已在新草稿中添加参考素材')
          return { ok: true, indexNumber: assignedIndex, targetId: res.node.id }
        } else {
          // Standalone dock had no node yet -> create a wired draft node preserving exact resolved prompt & params!
          const assignedIndex = srcNode.kind === 'audio' ? audioSlots(paramValues).length + 1 : 1
          const initialFinalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: undefined,
            oldOrderedEdges: [],
            newOrderedEdges: [],
            assignedIndex,
          })
          const res = await api.createDraftNode({
            kind: standaloneKind,
            model: currentModelId,
            prompt: initialFinalPrompt,
            params: paramValues,
            connectFrom: [{ sourceNodeId: srcNode.id, sourceIndex: confirmedSrcIdx }],
          })
          adoptDraftEdges(res.edges)
          const finalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: undefined,
            oldOrderedEdges: [],
            newOrderedEdges: res.edges,
            assignedIndex,
          })
          nodePromptByIdRef.current.set(res.node.id, finalPrompt)
          const hydratedNode: CanvasNodeData = {
            ...res.node,
            prompt: finalPrompt,
          }
          const stillStandalone = activeNodeIdRef.current === undefined && onOriginalMode()
          knownNodeIdsRef.current.add(res.node.id)
          setRfNodes(prev =>
            prev.some(n => n.id === res.node.id)
              ? prev.map(n =>
                  n.id === res.node.id
                    ? { ...n, selected: stillStandalone ? true : n.selected, data: { ...n.data, item: hydratedNode } }
                    : stillStandalone
                      ? { ...n, selected: false }
                      : n,
                )
              : [
                  ...prev.map(n => (stillStandalone && n.selected ? { ...n, selected: false } : n)),
                  toFlowNode(hydratedNode, false, stillStandalone),
                ],
          )
          undoStandaloneMention()
          if (stillStandalone) {
            latestPromptRef.current = finalPrompt
            inspectorNodeRef.current = hydratedNode
            isLockedGeneratedNodeRef.current = false
            focusNodeInDock(hydratedNode, rawExtraJson)
          }
          if (finalPrompt !== res.node.prompt) {
            await api.patchNode(res.node.id, { prompt: finalPrompt })
          }
          showToast('已新建草稿并连入参考素材')
          return { ok: true, indexNumber: assignedIndex, targetId: res.node.id }
        }
      } catch (err) {
        rollbackMentionInsertion(startedTargetId)
        showToast('绑定参考素材失败', err)
        return { ok: false }
      } finally {
        if (enqueuedTargetId) {
          inFlightConnectNodesRef.current.delete(enqueuedTargetId)
        }
      }
    }

    const nextTask = connectQueueRef.current.then(runStep, runStep)
    connectQueueRef.current = nextTask.then(
      () => undefined,
      () => undefined,
    )
    return nextTask
  }

  const handleUploadLocalToDock = async (file: File) => {
    if ((file.type.startsWith('audio/') || /\.(mp3|wav|m4a)$/i.test(file.name)) && !allowAudioReference()) return { ok: false, targetId: undefined }
    if (file.type.startsWith('video/') && !allowVideoReference()) return { ok: false, targetId: undefined }
    const origin = activeNodeIdRef.current
    try {
      const uploaded = await api.uploadLocalFile(file)
      if (activeNodeIdRef.current !== origin) {
        showToast('素材已添加到画布，创作目标已切换，请选择需要挂载的素材')
        return { ok: false, targetId: undefined }
      }
      return await handleConnectCanvasImageToDock(uploaded.node)
    } catch (err) {
      showToast('上传失败', err)
      return { ok: false, targetId: undefined }
    }
  }

  const pasteImagesToDock = async (files: File[]) => {
    let count = 0
    let intendedTarget = activeNodeIdRef.current
    for (const file of files) {
      if (activeNodeIdRef.current !== intendedTarget) break
      const result = await handleUploadLocalToDock(file)
      if (result.ok) {
        count++
        intendedTarget = result.targetId
      }
    }
    if (count) showToast(`📋 已从剪贴板粘贴图片并挂载为参考素材（${count}/${files.length}）`)
  }

  useEffect(() => {
    const onPaste = async (event: ClipboardEvent) => {
      if (event.defaultPrevented || apiKeyModalOpen || storageModalOpen || hostModalOpen ||
          deleteModal || lightboxState || updateModalOpen || tourOpen || (status && !status.credential.configured && !onboardingDismissed)) return
      const target = document.activeElement
      if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return
      const files = clipboardImageFiles(event.clipboardData)
      if (!files.length) return
      event.preventDefault()
      const imported: CanvasNodeData[] = []
      for (const file of files) {
        const node = await handleUploadFileToCanvas(file)
        if (node) imported.push(node)
      }
      if (imported.length) {
        fitToSafeViewportRef.current(imported, 260)
        showToast(`📋 已从剪贴板粘贴图片到画布（${imported.length}/${files.length}）`)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  })

  // ✨ AI Prompt Enhancement (Multi-Image Roles + Video Keyframe Extraction + @Mention Aware!)
  // A revision, rather than just checking the returned text, also catches A → B → A.
  const editRevision = useRef(0)
  const referenceRevision = JSON.stringify(connectedRefs.map(r => [
    r.edgeId, r.sourceNode.id, r.previewFilePath, r.role, r.label, r.indexNumber,
  ]))
  useLayoutEffect(() => {
    editRevision.current++
  }, [activeNodeId, effectiveCategory, currentModelId, enhanceModelId, prompt, paramValues, rawExtraJson, referenceRevision])
  const handleEnhancePrompt = async (preset: PromptEnhancePreset, audioCount: number) => {
    const startedAtRevision = editRevision.current
    const originId = activeNodeIdRef.current
    setEnhancing(true)
    try {
      const original = prompt
      if (!original.trim() && !connectedRefs.some(r => r.sourceNode.kind !== 'audio')) return
      const descriptors: Array<{
        nodeId?: string
        path?: string
        dataUri?: string
        tag?: string
        roleLabel?: string
        kind?: 'image' | 'video-frame'
      }> = []

      for (const r of connectedRefs) {
        const tag = r.sourceNode.kind === 'video' ? `@视频${r.indexNumber}` : `@图${r.indexNumber}`
        if (r.sourceNode.kind === 'image') {
          descriptors.push({
            nodeId: r.sourceNode.id,
            path: r.previewFilePath,
            tag,
            roleLabel: r.label,
            kind: 'image',
          })
        } else if (r.sourceNode.kind === 'video') {
          const vUrl = mediaFileUrl(r.previewFilePath ?? r.sourceNode.filePath)
          const frames = await extractVideoKeyframes(vUrl)
          const hint = r.sourceNode.prompt ? ` (原片: ${r.sourceNode.prompt.slice(0, 36)})` : ''
          if (frames.length > 0) {
            frames.forEach((frameUri, fIdx) => {
              descriptors.push({
                dataUri: frameUri,
                tag: frames.length > 1 ? `${tag}-帧${fIdx + 1}` : tag,
                roleLabel: `${r.label}${hint}`,
                kind: 'video-frame',
              })
            })
          }
        }
      }

      // Use the same framing as the Flash picker. A hidden landscape draft
      // must not become a composition instruction for a portrait first frame.
      let framing = paramValues
      if (currentModelId === SEEDANCE_26_FLASH && currentModel?.dimensionConfig) {
        const extra = rawExtraJson.trim() ? canvasExtraParams(currentModelId, JSON.parse(rawExtraJson)) : {}
        const selected = { ...paramValues, ...extra }
        const source = dimensionSource(currentModelId, 'video', selected, connectedRefs.map(r => r.role))
        framing = resolveDockDimensions(currentModel.dimensionConfig, selected, source)
        if (source) framing.ratio = SOURCE_LABELS[source]
      }
      const res = await api.enhancePrompt({
        prompt: original,
        mode: effectiveCategory,
        preset,
        targetModel: currentModelId,
        aspectRatio: String(framing.aspect_ratio ?? framing.ratio ?? '') || undefined,
        size: String(framing.size ?? framing.resolution ?? '') || undefined,
        transparentBackground: paramValues.background === 'transparent',
        generateAudio: framing.generate_audio === true,
        referenceDescriptors: descriptors,
        chatModel: enhanceModelId || undefined,
      })
      if (editRevision.current !== startedAtRevision || activeNodeIdRef.current !== originId || latestPromptRef.current !== original) {
        showToast('润色结果已返回，当前创作已切换或编辑，请重新润色')
        return
      }
      const warning = audioMentionWarning(original, res.enhancedPrompt, audioCount)
      if (warning) {
        showToast(warning)
        return
      }
      setPreviousPrompt(original)
      latestPromptRef.current = res.enhancedPrompt
      setPrompt(res.enhancedPrompt)
      if (inspectorNode) {
        nodePromptByIdRef.current.set(inspectorNode.id, res.enhancedPrompt)
        localStorage.setItem('lyrouter_draft_' + inspectorNode.id, res.enhancedPrompt)
      }
      if (inspectorNode && !isLockedGeneratedNode) {
        saveCardChanges(inspectorNode.id, { prompt: res.enhancedPrompt })
      }
      showToast(res.intentLabel ? `已按「${res.intentLabel}」完成润色` : '已完成润色，可一键还原')
    } catch (err) {
      showToast('AI 润色失败', err)
    } finally {
      setEnhancing(false)
    }
  }

  const handleBlockedDuplicateSubmit = useCallback(() => {
    showToast('正在生成，请勿重复提交')
  }, [showToast])

  function remapAudio(previous: AudioSlot[], slots: AudioSlot[]) {
    const nextPrompt = remapPromptMentionsByEdgeMap(prompt,
      previous.map((s, i) => ({ kind: 'audio', edgeId: s.slotId, indexNumber: i + 1 })),
      new Map(slots.map((s, i) => [s.slotId, i + 1])))
    if (nextPrompt !== prompt) {
      latestPromptRef.current = nextPrompt
      setPrompt(nextPrompt)
      if (inspectorNode) {
        nodePromptByIdRef.current.set(inspectorNode.id, nextPrompt)
        localStorage.setItem('lyrouter_draft_' + inspectorNode.id, nextPrompt)
      }
    }
    return nextPrompt
  }

  function changeAudioSlots(slots: AudioSlot[]) {
    const nextPrompt = remapAudio(audioSlots(paramValues), slots)
    const next = withAudioSlots(paramValues, slots)
    setParamValues(next)
    if (inspectorNode && !isLockedGeneratedNode) {
      saveCardChanges(inspectorNode.id, { params: next, prompt: nextPrompt })
    }
  }

  // Wait for complete JSON before renumbering. A temporary syntax error during
  // typing must not delete markers or lose the prior occurrence order.
  const lastAudioJson = useRef<{ scope: string; slots: AudioSlot[] } | undefined>(undefined)
  function remapJsonAudio(value: string) {
    if (effectiveCategory !== 'video' || audioSlots(paramValues).length) return
    const scope = (inspectorNode?.id ?? '') + '/' + currentModelId
    const read = (raw: string) => {
      try {
        const input = JSON.parse(raw.trim() || '{}')
        if (!input || typeof input !== 'object' || Array.isArray(input)) return
        const slots = audioSlots(input)
        if (slots.every(slot => audioSlotValue(slot))) return slots
      } catch { return }
    }
    const previous = read(rawExtraJson) ?? (lastAudioJson.current?.scope === scope ? lastAudioJson.current.slots : [])
    const next = read(value)
    lastAudioJson.current = { scope, slots: next ?? previous }
    if (next && previous.length) {
      const nextPrompt = remapAudio(previous, matchAudioValues(previous, next.map(s => audioSlotValue(s)!)))
      if (nextPrompt !== prompt && inspectorNode && !isLockedGeneratedNode) {
        saveCardChanges(inspectorNode.id, { prompt: nextPrompt })
      }
    }
  }

  const saveCardChanges = (id: string, patch: Parameters<typeof api.patchNode>[1]) => {
    void api.patchNode(id, patch).catch(() => showToast('卡片修改未保存，请检查画布和连接后重试'))
  }

  const conversionLock = useRef(false)
  const [converting, setConverting] = useState(false)
  const convertImages = async (
    plan: NonNullable<ReturnType<typeof planReferenceImages>>, extra: Record<string, unknown>,
  ) => {
    if (conversionLock.current || submittingLockRef.current) return
    conversionLock.current = true
    setConverting(true)
    try {
      const raw = JSON.stringify(plan.extra) === JSON.stringify(extra) ? rawExtraJson :
        Object.keys(plan.extra).length ? JSON.stringify(plan.extra, null, 2) : ''
      if (inspectorNode) {
        const incoming = edgeRecords.filter(e => e.target === inspectorNode.id && retainedInput(e, paramValues))
        const inputs = incoming.map(e => ({
          ...e, role: canvasInputRole('video', nodesById.get(e.source)?.kind, e.role),
        }))
        if (isLockedGeneratedNode) {
          const branch = await api.createDraftNode({
            kind: 'video', model: currentModelId, params: plan.params, prompt: latestPromptRef.current,
            position: pickSiblingComparisonPosition(inspectorNode, inputs.length > 0),
            connectFrom: inputs.map(e => cloneConnection(
              e.role === 'first_frame' || e.role === 'last_frame' ? withRole(e, 'reference_image') : e,
            )),
          })
          adoptDraftEdges(branch.edges)
          if (activeNodeIdRef.current === inspectorNode.id) {
            focusAndFrameSubmittedNode(branch.node, inputs.map(e => e.source), raw)
          }
          showToast('已在新草稿中转为参考图，不再固定首尾帧')
          return
        }
        const updated = await api.convertVideoFrames(inspectorNode.id,
          inputs.map(e => [e.id, e.role, e.sourceIndex ?? 0]), extra)
        adoptDraftEdges(updated.edges)
        plan = { ...plan, params: updated.node.params }
        if (raw) cardExtras.current.set(inspectorNode.id, raw)
        else cardExtras.current.delete(inspectorNode.id)
        if (activeNodeIdRef.current !== inspectorNode.id) return
      }
      setParamValues(plan.params)
      setRawExtraJson(raw)
      showToast('已转为参考图，不再固定首尾帧')
    } catch (err) {
      showToast('转换参考图失败，请检查当前卡片', err)
    } finally {
      conversionLock.current = false
      setConverting(false)
    }
  }

  const repairReference = async (slot: MissingReference, file?: File) => {
    const revision = editRevision.current
    try {
      let path: string | undefined
      if (file) {
        const kind = slot.role === 'input_reference' ? 'video' : 'image'
        const invalid = kind === 'video' ? '请选择参考视频' : '请选择图片'
        if (file.type && !file.type.startsWith(kind + '/')) return showToast(invalid)
        // Import without using the normal "+" path, which would append a new wire.
        const { node } = await api.uploadLocalFile(file)
        if (node.kind !== kind) return showToast(invalid)
        path = mediaOutputPath(node, 0)
        if (!path) return showToast('未找到导入的素材，请重新选择')
        if (revision !== editRevision.current) return showToast('素材已导入画布，创作内容已切换，请重新补回')
      }
      const next = { ...paramValues, ...resolveMissingReference(paramValues, slot, path) }
      setParamValues(next)
      if (inspectorNode && !isLockedGeneratedNode) saveCardChanges(inspectorNode.id, { params: next })
      showToast(file ? '已按原顺序补回 ' + file.name : '已移除待补素材')
    } catch (err) {
      showToast('更新参考素材失败', err)
    }
  }

  const handleSubmit = async () => {
    if (submittingLockRef.current || conversionLock.current) return
    if (recoveryLabel && inspectorNode) {
      await handlersRef.current.onRetryVideoDownload(inspectorNode)
      return
    }
    const missing = missingReferenceWarning(paramValues)
    if (missing) return showToast(missing)
    if (!currentModel || catalogState !== 'ready') {
      showToast('请刷新模型列表或重新选择可用模型')
      return
    }
    if (isDuplicateRunningSubmit) {
      handleBlockedDuplicateSubmit()
      return
    }
    const extraParams = rawExtraJson.trim() ? canvasExtraParams(currentModelId, JSON.parse(rawExtraJson)) : undefined
    if (effectiveCategory === 'video') {
      const problem = videoCanvasWarning(currentModelId, { ...paramValues, ...extraParams }, connectedRefs.map(ref => ref.role))
      if (problem) return showToast(problem)
    }
    const source = dimensionSource(currentModelId, effectiveCategory === 'video' ? 'video' : 'image',
      { ...paramValues, ...extraParams }, connectedRefs.map(ref => ref.role))
    const isUpscaleNoPrompt = canUpscale && source === 'upscale'
    const isWanWithRef =
      currentModelId.toLowerCase().includes('wan3.0') && connectedRefs.some(ref => ref.sourceNode.kind !== 'audio')
    if (!prompt.trim() && !isUpscaleNoPrompt && !isWanWithRef) return

    // Preserve editable markers for audio reordering on future versions. The
    // gateway always gets normalized text. Keep ordinary visual cards unchanged.
    const keepAudioMarkers = effectiveCategory === 'video' && /@音频\d+/.test(prompt) &&
      audioSlots({ ...paramValues, ...extraParams }).length > 0
    const normalizedPrompt = keepAudioMarkers ? prompt : audioPrompt(prompt)

    submittingLockRef.current = true
    setSubmitting(true)
    try {
      const submissionParams = currentModel.dimensionConfig
        ? resolveDockDimensions(currentModel.dimensionConfig, paramValues, source, extraParams) : paramValues
      // All supported Flash fields are already on the accepted card. Replaying
      // the original JSON would pin its old task, audio switch and references.
      const remainingExtra = currentModelId === SEEDANCE_26_FLASH ? '' : remainingExtraJson(extraParams, effectiveCategory === 'video')
      if (inspectorNode) {
        if (isLockedGeneratedNode) {
          // Non-destructive branch workflow: keep the completed/running card 100% intact,
          // spawn a comparison card right beside/below it, and clone all upstream reference edges!
          const incomingToClone = edgeRecords
            .filter(e => e.target === inspectorNode.id && retainedInput(e, paramValues))
            .map(cloneConnection)
          const branchPos = pickSiblingComparisonPosition(
            inspectorNode,
            incomingToClone.length > 0,
          )
          const created = await api.createDraftNode({
            kind: inspectorNode.kind === 'video' ? 'video' : 'image',
            position: branchPos,
            prompt: normalizedPrompt,
            model: currentModelId,
            params: submissionParams,
            connectFrom: incomingToClone,
          })
          adoptDraftEdges(created.edges)
          const started = await api.runNode(created.node.id, {
            prompt: normalizedPrompt,
            model: currentModelId,
            params: created.node.params,
            extraParams,
          })
          clearCardDraft(inspectorNode.id, prompt)
          focusAndFrameSubmittedNode(
            started.node,
            incomingToClone.map(c => c.sourceNodeId),
            remainingExtra,
          )
          markJustSubmitted()
          showToast(inspectorNode.status === 'completed' ? '已保留原作品并创建新版本' : '已新建对比卡并行生成')
        } else {
          // Draft or failed card -> run in-place and auto-focus/frame
          const parentIds = edgeRecords
            .filter(e => e.target === inspectorNode.id)
            .map(e => e.source)
          const started = await api.runNode(inspectorNode.id, {
            prompt: normalizedPrompt,
            model: currentModelId,
            params: submissionParams,
            extraParams,
          })
          clearCardDraft(inspectorNode.id, prompt)
          focusAndFrameSubmittedNode(started.node, parentIds, remainingExtra)
          markJustSubmitted()
          showToast('已提交生成请求')
        }
      } else {
        const submit = standaloneKind === 'image' ? api.submitImageTask : api.submitVideoTask
        const created = await submit({
          prompt: normalizedPrompt,
          model: currentModelId,
          params: submissionParams,
          extraParams,
        })
        // Consume only the accepted input. A newer edit or a rejected request
        // must still be available after returning from the result card.
        standalone.setPrompt(text => text === prompt ? '' : text)
        standalone.setPreviousPrompt(undefined)
        standalone.setRawExtraJson(text => text === rawExtraJson ? '' : text)
        if (paramValues._needsFirstFrame || paramValues._needsLastFrame || paramValues._missingReferences) {
          standalone.setParamValues(prev => {
            if (prev !== paramValues) return prev
            const { _needsFirstFrame, _needsLastFrame, _missingReferences, _agentUnlinkedVideoRefs, ...rest } = prev
            return rest
          })
        }
        focusAndFrameSubmittedNode(created.node, [], remainingExtra)
        markJustSubmitted()
        showToast('已提交生成请求')
      }
    } catch (err) {
      showToast('提交失败', err)
    } finally {
      submittingLockRef.current = false
      setSubmitting(false)
    }
  }

  const handleCopyAgentGuidance = async (_localPaths?: string[]) => {
    const text =
      '请帮我检查当前模型参考素材要求，或指导我配置 LYRouter 官方素材库与自有存储。'
    try {
      await navigator.clipboard.writeText(text)
      showToast('已复制说明指令，可粘贴到左侧 DeepSeek 对话框')
    } catch {
      window.prompt('复制以下指令给左侧 Agent:', text)
    }
  }

  return (
    <div
      className="studio-root"
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        e.preventDefault()
        for (const f of Array.from(e.dataTransfer.files)) {
          if (/^(image|video|audio)\//.test(f.type) || /\.(wav|mp3|m4a)$/i.test(f.name)) {
            void handleUploadFileToCanvas(f)
          }
        }
      }}
    >
      <input
        ref={fileUploadInputRef}
        type="file"
        accept="image/*,video/*,.mp3,.wav,audio/mpeg,audio/wav,audio/x-wav"
        style={{ display: 'none' }}
        onChange={e => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void handleUploadFileToCanvas(file)
        }}
      />

      <header className={`studio-topbar ${isCompactBar ? 'compact' : ''}`} data-tour="topbar">
        <div className="topbar-left">
          <div
            className="brand-pill"
            {...bindTip(
              'LYRouter Studio',
              '无限连线画布：支持文生图、多图编辑、8K 超分与有声视频创作',
            )}
          >
            <Sparkles size={13} color="#a5b4fc" />
            <span>LYRouter Studio</span>
          </div>

          <button
            type="button"
            className={`status-chip clickable pin-chip ${isIconOnlyChips ? 'icon-only' : ''}`}
            {...bindTip(
              'LYRouter API 密钥配置',
              status?.credential.configured
                ? '已连接 api.lyrouter.com（点击可随时更新或更换 API Key）'
                : status?.credential.reason || '未检测到 api.lyrouter.com 密钥，点击立即配置',
            )}
            aria-label={status?.credential.configured ? '管理 LYRouter API 密钥' : '未配置 LYRouter API 密钥，点击配置'}
            onClick={() => {
              setOnboardingDismissed(false)
              setApiKeyModalOpen(true)
            }}
          >
            <KeyRound size={12} color={status?.credential.configured ? '#a5b4fc' : '#fca5a5'} />
            <span className={`status-dot ${status?.credential.configured ? 'ok' : 'err'}`} />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {status?.credential.configured
                  ? isCompactBar
                    ? 'LYRouter'
                    : 'api.lyrouter.com'
                  : isCompactBar
                    ? '配置 Key'
                    : '未配置 LYRouter Key'}
              </span>
            )}
          </button>

          <button
            type="button"
            className="status-chip clickable pin-chip"
            {...bindTip('参考素材托管', hostChip.description)}
            aria-label={`参考素材托管 · ${hostChip.description}`}
            onClick={() => {
              setHostModalLocalPaths(undefined)
              setHostModalOpen(true)
            }}
          >
            <Server size={12} />
            {hostChip.tone && <span className={`status-dot ${hostChip.tone}`} />}
            <span className="status-chip-text">{hostChip.text}</span>
          </button>

          <button
            type="button"
            className={`status-chip clickable pin-chip ${isIconOnlyChips ? 'icon-only' : ''}`}
            {...bindTip(
              '本地图片与视频保存目录',
              status?.storage
                ? `当前保存至：${status.storage.effectiveDir}（点击修改路径或打开文件夹）`
                : '自定义生成的图片与视频保存在电脑上的哪个文件夹',
            )}
            onClick={async () => {
              try {
                const storage = await api.getStorage()
                setStatus(prev => prev ? { ...prev, storage } : prev)
                setStorageModalOpen(true)
              } catch (err) {
                showToast('无法读取保存目录', err)
              }
            }}
          >
            <FolderOpen size={12} color="#a5b4fc" />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {isCompactBar
                  ? '存储'
                  : status?.storage?.mode === 'custom'
                    ? '存储 · 自定义目录'
                    : status?.storage?.workspaceFallback ? '存储 · 图片目录' : '存储 · 工作区'}
              </span>
            )}
          </button>

          {newModels.length > 0 && (
            <button
              type="button"
              className="status-chip clickable new-model-chip"
              {...bindTip(
                `LYRouter 上新 ${newModels.length} 款模型`,
                `${newModels.map(x => x.displayName).join('、')}（点击标记已读）`,
              )}
              onClick={() => {
                const names = newModels.slice(0, 4).map(x => x.displayName).join('、')
                const suffix = newModels.length > 4 ? ` 等 ${newModels.length} 款` : ''
                showToast(`可在模型列表选择 ${names}${suffix}`)
                try {
                  localStorage.setItem(
                    'lyrouter_studio_seen_models_v1',
                    JSON.stringify(models.map(item => item.id)),
                  )
                } catch {}
                setNewModels([])
              }}
            >
              <Sparkles size={11} color="#c084fc" />
              <span className="status-chip-text">
                {isCompactBar ? `上新 ${newModels.length}` : `新增 ${newModels.length} 款模型`}
              </span>
            </button>
          )}

        </div>
        <button type="button" className={`version-button ${versionInfo?.hasUpdate ? 'has-update' : ''}`}
          title={versionInfo?.hasUpdate ? `LYRouter Studio v${versionInfo.latestVersion} 有更新` : '检查更新'}
          aria-label={versionInfo?.hasUpdate ? '查看更新' : '检查更新'}
          onClick={() => { setUpdateModalOpen(true); if (!versionInfo) void checkVersion(true) }}>
          <ArrowUpCircle size={16} />
          {versionInfo?.hasUpdate && <i />}
        </button>

        <div className="topbar-right">
          <button
            type="button"
            className="icon-btn"
            {...bindTip('新建图片卡', '创建空白图片草稿，点击「开始生成」后提交')}
            onClick={async () => {
              const res = await api.createDraftNode({ kind: 'image' })
              focusNodeInDock(res.node)
            }}
          >
            <ImageIcon size={13} />
            {!isCompactBar && <span className="btn-label">新建图片卡</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            {...bindTip('新建视频卡', '创建空白视频草稿，点击「开始生成」后提交')}
            onClick={async () => {
              const res = await api.createDraftNode({ kind: 'video' })
              focusNodeInDock(res.node)
            }}
          >
            <Film size={13} />
            {!isCompactBar && <span className="btn-label">新建视频卡</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => fileUploadInputRef.current?.click()}
            {...bindTip('上传本地素材', '从电脑导入图片、视频或音频（MP3 / WAV）到画布，也支持直接拖入文件')}
          >
            <CloudUpload size={13} />
            {!isCompactBar && <span className="btn-label">上传素材</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleAutoRelayout(false)}
            {...bindTip('一键整理排版', '按生成关系分组并重新排列卡片，保留各分支和层级')}
          >
            <LayoutGrid size={13} />
            {!isCompactBar && <span className="btn-label">整理排版</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => fitToSafeViewport(undefined, 280)}
            {...bindTip('适应画布居中', '自动缩放并将全部卡片居中展示在创作台上方的可视区域')}
          >
            <Focus size={13} />
            {!isCompactBar && <span className="btn-label">适应画布</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void refreshStatusAndModels(true)}
            {...bindTip('刷新模型与状态', '重新从 LYRouter 同步最新可用模型列表与凭证状态')}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="icon-btn danger"
            onClick={() => setDeleteModal({ mode: 'clear-board' })}
            {...bindTip('清空画布视图', '移除画布上的全部卡片（已生成的本地磁盘文件会安全保留）')}
          >
            <Trash2 size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => { setDockCollapsed(false); setTourOpen(true) }}
            {...bindTip('功能操作指引', '四步了解画布、素材引用和 AI 润色')}
          >
            <HelpCircle size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => void handleToggleFullscreen()}
            {...bindTip(
              isFullscreen ? '退出全屏' : '全屏铺满窗口',
              isFullscreen ? '恢复左右对话与画布分屏模式 (Esc)' : '将多模态画布放大铺满整个工作区窗口',
            )}
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            {!isCompactBar && <span className="btn-label">{isFullscreen ? '退出全屏' : '全屏'}</span>}
          </button>
        </div>
      </header>
      {updateBanner && versionInfo?.hasUpdate && (
        <div className="version-banner" role="status">
          <span>LYRouter Studio v{versionInfo.latestVersion} 已发布</span>
          {navigationAvailable
            ? <button type="button" onClick={openPluginPage}>去插件页更新</button>
            : <button type="button" onClick={() => setUpdateModalOpen(true)}>查看更新</button>}
          <button type="button" onClick={() => setUpdateBanner(false)}>稍后</button>
        </div>
      )}


      <div ref={canvasWrapperRef} className="canvas-wrapper">
        {/* Screenshot-1 Top Multi-Select Batch Wiring Capsule */}
        {(selectedMediaNodes.length >= 2 || isLinkTargetMode) && (
          <div className="selection-banner">
            {isLinkTargetMode ? (
              <>
                <Link2 size={14} color="#34d399" />
                <span style={{ color: '#a7f3d0', fontWeight: 500 }}>
                  点击目标卡片完成连接
                </span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => setIsLinkTargetMode(false)}
                >
                  取消
                </button>
              </>
            ) : (
              <>
                <span style={{ fontWeight: 600, color: '#e2e8f0', marginRight: 4 }}>
                  已选 {selectedMediaNodes.length} 个素材
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setIsLinkTargetMode(true)}
                >
                  连接到已有卡片
                </button>
                {selectedMediaNodes.some(n => n.kind === 'image') && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => void handleBatchSpawnAndConnect('image')}
                  >
                    新建生图并连接
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn primary"
                  onClick={() => void handleBatchSpawnAndConnect('video')}
                >
                  新建生视频并连接
                </button>
              </>
            )}
          </div>
        )}

        {/* Drag-to-Spawn Blank Drop Menu (adapts to Image vs Video source card!) */}
        {spawnMenu && (() => {
          const srcNode = nodesById.get(spawnMenu.sourceNodeId)
          const isAudioSrc = srcNode?.kind === 'audio'
          const isVideoSrc = srcNode?.kind === 'video'
          return (
            <div
              className="spawn-menu"
              style={{ left: spawnMenu.screenX, top: spawnMenu.screenY }}
              onClick={e => e.stopPropagation()}
            >
              <div className="spawn-menu-title">
                {isAudioSrc ? '用此音频新建卡片' : isVideoSrc ? '用此视频新建卡片' : '用此图片新建卡片'}
              </div>
              {isAudioSrc ? (
                <button type="button" className="spawn-menu-item" onClick={() => void handleSpawnFromMenu('video', 'reference_audio')}>
                  <Film size={14} /> 用作「参考音频」新建视频
                </button>
              ) : isVideoSrc ? (
                <button
                  type="button"
                  className="spawn-menu-item"
                  onClick={() => void handleSpawnFromMenu('video', 'video_reference')}
                >
                  <Film size={14} color="#a855f7" /> 用作「参考视频」新建视频
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="spawn-menu-item"
                    onClick={() => void handleSpawnFromMenu('image', 'edit_source')}
                  >
                    <Wand2 size={14} color="#38bdf8" /> 基于此图改图 / 融图
                  </button>
                  <button type="button" className="spawn-menu-item" data-spawn-action="upscale"
                    onClick={() => void handleSpawnFromMenu('image', 'edit_source', true)}>
                    🔍 高清超分放大 (4K)
                  </button>
                  <button
                    type="button"
                    className="spawn-menu-item"
                    onClick={() => void handleSpawnFromMenu('video', 'first_frame')}
                  >
                    <Film size={14} color="#a855f7" /> 用作「首帧」新建视频
                  </button>
                  <button
                    type="button"
                    className="spawn-menu-item"
                    onClick={() => void handleSpawnFromMenu('video', 'last_frame')}
                  >
                    <Layers size={14} color="#c084fc" /> 用作「尾帧」新建视频
                  </button>
                  <button
                    type="button"
                    className="spawn-menu-item"
                    onClick={() => void handleSpawnFromMenu('video', 'reference_image')}
                  >
                    <UserCheck size={14} color="#818cf8" /> 用作「主体参考」新建视频
                  </button>
                </>
              )}
            </div>
          )
        })()}

        {rfNodes.length === 0 && (
          <div className="empty-hint">
            <h2>LYRouter Studio</h2>
            <p>
              在下方选择「生图」或「生视频」，输入描述后点击「生成」。也可先点 <code>✨ AI 润色</code>。
              <br />
              双击空白处新建卡片，或从素材右侧的 <strong>+</strong> 拖出连线作为参考。
            </p>
          </div>
        )}

        {/* Blank Canvas Right-Click Quick Creation Menu */}
        {paneMenu && (
          <div
            className="spawn-menu"
            style={{ left: paneMenu.screenX, top: paneMenu.screenY, minWidth: 214 }}
            onClick={e => e.stopPropagation()}
          >
            <div className="spawn-menu-title">画布快捷操作</div>
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => void handleCreateFromPaneMenu('image')}
            >
              <ImageIcon size={14} color="#38bdf8" /> 在此处新建图片卡
            </button>
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => void handleCreateFromPaneMenu('video')}
            >
              <Film size={14} color="#a855f7" /> 在此处新建视频卡
            </button>
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => {
                setPaneMenu(null)
                fileUploadInputRef.current?.click()
              }}
            >
              <CloudUpload size={14} color="#818cf8" /> 上传本地图片 / 视频 / 音频
            </button>
            {rfNodes.length > 0 && (
              <>
                <div className="spawn-menu-divider" />
                {rfNodes.length >= 2 && (
                  <button
                    type="button"
                    className="spawn-menu-item"
                    onClick={() => {
                      setPaneMenu(null)
                      void handleAutoRelayout(false)
                    }}
                  >
                    <LayoutGrid size={14} color="#94a3b8" /> 一键自动整理排版
                  </button>
                )}
                <button
                  type="button"
                  className="spawn-menu-item"
                  onClick={() => {
                    setPaneMenu(null)
                    fitToSafeViewport(undefined, 280)
                  }}
                >
                  <Focus size={14} color="#94a3b8" /> 适应画布居中
                </button>
              </>
            )}
            <div className="spawn-menu-divider" />
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => {
                setPaneMenu(null)
                setTourOpen(true)
              }}
            >
              <HelpCircle size={14} color="#34d399" /> 查看画布功能指引
            </button>
          </div>
        )}

        <ReactFlow
          nodes={rfNodes}
          edges={rfEdges}
          nodeTypes={NODE_TYPES}
          onBeforeDelete={async ({ nodes, edges }) => {
            const audio = nodes.find(n => n.data.item.kind === 'audio')
            if (audio) {
              handlersRef.current.onDelete(audio.id)
              return false
            }
            const locked = edges.some(e => {
              if (nodesById.get(e.source)?.kind !== 'audio') return false
              const status = nodesById.get(e.target)?.status
              return status === 'running' || status === 'pending' || status === 'completed'
            })
            if (locked) showToast('请在创作台中移除参考音频并生成新版本')
            return !locked
          }}
          onNodesChange={changes => {
            if (changes.some(change => change.type === 'remove' && change.id === activeNodeIdRef.current)) {
              focusNodeInDock()
            }
            onNodesChange(changes)
          }}
          onEdgesChange={onEdgesChange}
          onConnect={conn => void handleConnect(conn)}
          onConnectStart={handleConnectStart}
          onConnectEnd={handleConnectEnd}
          onEdgesDelete={edges => void handleEdgesDelete(edges)}
          onNodeClick={(ev, node) => void handleNodeClick(ev, node)}
          onPaneClick={ev => void handlePaneClick(ev)}
          onPaneContextMenu={ev => handlePaneContextMenu(ev)}
          onMoveStart={() => {
            setPaneMenu(null)
            setSpawnMenu(null)
          }}
          onNodeDragStop={handleNodeDragStop}
          zoomOnDoubleClick={false}
          deleteKeyCode={['Backspace', 'Delete']}
          minZoom={0.2}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.2} color="#22283a" />
          <Controls position="top-left" showFitView={false} />
          {(miniMapOverride !== null
            ? miniMapOverride
            : canvasSize.width >= 780 && rfNodes.length >= 3) && (
            <MiniMap
              position="top-right"
              style={{ width: 136, height: 92 }}
              nodeColor={n => {
                const kind = (n.data as MediaFlowNodeData)?.item?.kind
                if (kind === 'audio') return 'var(--audio-active)'
                return kind === 'video' ? '#a855f7' : '#6366f1'
              }}
              maskColor="rgba(10, 12, 16, 0.74)"
            />
          )}
        </ReactFlow>

        {/* Compact MiniMap toggle pill at top-right so narrow sidebars stay unobstructed */}
        <button
          type="button"
          className="minimap-toggle-btn"
          {...bindTip(
            (miniMapOverride !== null
              ? miniMapOverride
              : canvasSize.width >= 780 && rfNodes.length >= 3)
              ? '隐藏小地图'
              : '显示画布小地图',
            '切换右上角全局缩略导航小地图',
          )}
          onClick={() => {
            const currentlyShown =
              miniMapOverride !== null
                ? miniMapOverride
                : canvasSize.width >= 780 && rfNodes.length >= 3
            setMiniMapOverride(!currentlyShown)
          }}
        >
          {(miniMapOverride !== null
            ? miniMapOverride
            : canvasSize.width >= 780 && rfNodes.length >= 3) ? (
            <X size={13} />
          ) : (
            <MapIcon size={13} />
          )}
        </button>

        <PromptDock
          collapsed={dockCollapsed}
          compact={isCompactBar}
          chatBesideCanvas={fsMode === 'split' && window.self !== window.top &&
            new URLSearchParams(window.location.search).get('mode') === 'right'}
          onToggleCollapsed={() => setDockCollapsed(v => !v)}
          activeNode={inspectorNode}
          targetNode={activeNode}
          onFocusTarget={id => {
            const node = nodesById.get(id)
            if (node) fitToSafeViewportRef.current([node], 320)
          }}
          onSpawnEdit={() => {
            if (!activeNode) return
            const movePrompt = editingCard && card.prompt !== activeNode.prompt
            const newPrompt = movePrompt ? card.prompt : ''
            void spawnFromImageOrVideo(activeNode, 'image', { prompt: newPrompt }).then(created => {
              if (created && movePrompt) clearCardDraft(activeNode.id, newPrompt)
            })
          }}
          connectedRefs={connectedRefs}
          canUpscale={canUpscale}
          standaloneKind={standaloneKind}
          onChangeStandaloneKind={setStandaloneKind}
          onDeselectNode={() => focusNodeInDock(undefined)}
          models={models}
          catalogState={catalogState}
          recoveryLabel={recoveryLabel}
          chatModels={chatModels}
          enhanceModelId={enhanceModelId}
          onChangeEnhanceModel={id => {
            setEnhanceModelId(id)
            try {
              localStorage.setItem('lyrouter_studio_enhance_model', id)
            } catch {
              // Ignore storage errors.
            }
          }}
          canvasAssets={allCanvasAssets}
          selectedModelId={currentModelId}
          onChangeModel={id => {
            if (!editingCard) {
              setModelByCategory(prev => ({ ...prev, [effectiveCategory]: id }))
              return
            }
            setDockModelOverride(id)
            const nextModel = models.find(m => m.id === id)
            // Reset stale cross-model dimension keys so switching never leaves incompatible size/area/ratio behind
            const nextParams: Record<string, unknown> = {
              ...paramValues,
              size: undefined,
              aspect_ratio: undefined,
              area: undefined,
              ratio: undefined,
              resolution: undefined,
              _uiRatio: undefined,
              _uiTier: undefined,
              _uiModelDefault: undefined,
              watermark: undefined, aigc_watermark: undefined,
              omni_reference_task_type: undefined, reference_task_type: undefined,
              layer_decomposition: undefined, disable_prompt_enhanced: undefined,
              ...(nextModel && !nextModel.supportedParams.includes('generate_audio')
                ? { generate_audio: undefined }
                : {}),
              ...(nextModel && !nextModel.supportedParams.includes('task')
                ? { task: undefined }
                : {}),
            }
            // Auto-clamp video duration if switching to a model with a lower max seconds limit
            const durField = nextModel?.primaryFields.find(
              f => f.key === 'seconds' || f.key === 'duration',
            )
            if (durField && typeof paramValues[durField.key] === 'number') {
              const curSec = paramValues[durField.key] as number
              if (curSec > 0 && durField.max && curSec > durField.max) {
                nextParams[durField.key] = durField.max
                showToast(`视频时长已调整至 ${nextModel?.displayName} 上限 ${durField.max} 秒`)
              } else if (curSec > 0 && durField.min && curSec < durField.min) {
                nextParams[durField.key] = durField.min
              }
            }
            setParamValues(nextParams)
            if (inspectorNode && !isLockedGeneratedNode) {
              saveCardChanges(inspectorNode.id, { model: id, params: nextParams })
            }
          }}
          prompt={prompt}
          onChangePrompt={text => {
            latestPromptRef.current = text
            setPrompt(text)
            if (inspectorNodeRef.current) {
              nodePromptByIdRef.current.set(inspectorNodeRef.current.id, text)
              localStorage.setItem('lyrouter_draft_' + inspectorNodeRef.current.id, text)
              if (!isLockedGeneratedNodeRef.current) saveCardChanges(inspectorNodeRef.current.id, { prompt: text })
            }
          }}
          paramValues={paramValues}
          onChangeAudioSlots={changeAudioSlots}
          onRepeatAudio={id => {
            const source = connectedRefs.find(ref => ref.edgeId === id)?.sourceNode
            if (source?.kind === 'audio') void handleConnectCanvasImageToDock(source, undefined, true)
          }}
          onChangeParam={(key, val) => {
            setParamValues(prev => {
              const next = { ...prev, [key]: val }
              if (key === 'seconds') delete next.duration
              if (inspectorNode && !isLockedGeneratedNode) {
                saveCardChanges(inspectorNode.id, { params: next })
              }
              return next
            })
          }}
          onBatchChangeParams={patch => {
            setParamValues(prev => {
              const next = { ...prev, ...patch }
              if (inspectorNode && !isLockedGeneratedNode) {
                saveCardChanges(inspectorNode.id, { params: next })
              }
              return next
            })
          }}
          rawExtraJson={rawExtraJson}
          onChangeRawExtraJson={value => {
            remapJsonAudio(value)
            if (editingCard) {
              if (value) cardExtras.current.set(dockTarget.id, value)
              else cardExtras.current.delete(dockTarget.id)
            }
            setRawExtraJson(value)
          }}
          onConvertImages={convertImages}
          converting={converting}
          onChangeEdgeRole={(edgeId, role) => {
            if (inspectorNode && isLockedGeneratedNode) {
              const oldIncoming = orderEdgesForNode(
                inspectorNode.kind,
                edgeRecords.filter(e => e.target === inspectorNode.id && retainedInput(e, paramValues)),
              )
              // Mirror the draft's first/last-frame swap when branching from a result.
              const previous = oldIncoming.find(edge => edge.id === edgeId)?.role
              const swapFrames = inspectorNode.kind === 'video' &&
                ((role === 'first_frame' && previous === 'last_frame') || (role === 'last_frame' && previous === 'first_frame'))
              const updatedIncoming = orderEdgesForNode(
                inspectorNode.kind,
                oldIncoming.map(e => {
                  if (e.id === edgeId) return withRole(e, role)
                  if (swapFrames && e.role === role) return withRole(e, previous)
                  if (inspectorNode.kind === 'image' && role === 'edit_source' && e.role === 'edit_source') {
                    return withRole(e, 'edit_extra')
                  }
                  return e
                }),
              )
              const newIdxMap = new Map<string, number>()
              updatedIncoming.filter(visualEdge).forEach((e, i) => newIdxMap.set(e.id, i + 1))
              const nextPrompt = remapPromptMentionsByEdgeMap(
                latestPromptRef.current,
                connectedRefs.filter(r => r.sourceNode.kind !== 'audio'),
                newIdxMap,
              )
              const nextConnect = updatedIncoming.map(cloneConnection)
              const branchPos = pickSiblingComparisonPosition(inspectorNode, nextConnect.length > 0)
              void api
                .createDraftNode({
                  kind: inspectorNode.kind === 'video' ? 'video' : 'image',
                  position: branchPos,
                  prompt: nextPrompt,
                  model: currentModelId,
                  params: paramValues,
                  connectFrom: nextConnect,
                })
                .then(res => {
                  adoptDraftEdges(res.edges)
                  focusAndFrameSubmittedNode(
                    res.node,
                    nextConnect.map(c => c.sourceNodeId),
                    rawExtraJson,
                  )
                  showToast('已在新草稿中更改素材角色')
                })
                .catch(err =>
                  showToast('修改角色失败', err),
                )
              return
            }
            if (inspectorNode && inspectorNode.kind === 'image') {
              const simulated = orderEdgesForNode(
                'image',
                edgeRecords
                  .filter(e => e.target === inspectorNode.id)
                  .map(e => {
                    if (e.id === edgeId) return { ...e, role }
                    if (role === 'edit_source' && e.role === 'edit_source') {
                      return { ...e, role: 'edit_extra' as CanvasEdgeRole }
                    }
                    return e
                  }),
              )
              const newIdxMap = new Map<string, number>()
              simulated.filter(visualEdge).forEach((e, i) => newIdxMap.set(e.id, i + 1))
              const nextPrompt = remapPromptMentionsByEdgeMap(
                latestPromptRef.current,
                connectedRefs.filter(r => r.sourceNode.kind !== 'audio'),
                newIdxMap,
              )
              if (nextPrompt !== latestPromptRef.current) {
                latestPromptRef.current = nextPrompt
                nodePromptByIdRef.current.set(inspectorNode.id, nextPrompt)
                localStorage.setItem('lyrouter_draft_' + inspectorNode.id, nextPrompt)
                setPrompt(nextPrompt)
                saveCardChanges(inspectorNode.id, { prompt: nextPrompt })
              }
            }
            void api.updateEdgeRole(edgeId, role).then(res => {
              if (res?.edge) {
                setEdgeRecords(prev => upsertEdgeInPlace(prev, res.edge))
                setRfEdges(prev => upsertEdgeInPlace(prev, toFlowEdge(res.edge)))
              }
            })
          }}
          onRemoveEdge={edgeId => {
            const remainingIncoming = inspectorNode
              ? orderEdgesForNode(
                  inspectorNode.kind,
                  edgeRecords.filter(e => e.target === inspectorNode.id && e.id !== edgeId && retainedInput(e, paramValues)),
                )
              : []
            const newIdxMap = new Map<string, number>()
            remainingIncoming.filter(visualEdge).forEach((e, i) => newIdxMap.set(e.id, i + 1))
            const nextPrompt = remapPromptMentionsByEdgeMap(
              latestPromptRef.current,
              connectedRefs.filter(r => r.sourceNode.kind !== 'audio'),
              newIdxMap,
            )

            if (inspectorNode && isLockedGeneratedNode) {
              const nextConnect = remainingIncoming.map(cloneConnection)
              const branchPos = pickSiblingComparisonPosition(inspectorNode, nextConnect.length > 0)
              void api
                .createDraftNode({
                  kind: inspectorNode.kind === 'video' ? 'video' : 'image',
                  position: branchPos,
                  prompt: nextPrompt,
                  model: currentModelId,
                  params: paramValues,
                  connectFrom: nextConnect,
                })
                .then(res => {
                  adoptDraftEdges(res.edges)
                  focusAndFrameSubmittedNode(
                    res.node,
                    nextConnect.map(c => c.sourceNodeId),
                    rawExtraJson,
                  )
                  showToast('已在新草稿中移除参考素材')
                })
                .catch(err =>
                  showToast('移除连线失败', err),
                )
              return
            }
            if (nextPrompt !== latestPromptRef.current) {
              latestPromptRef.current = nextPrompt
              setPrompt(nextPrompt)
              if (inspectorNode) {
                nodePromptByIdRef.current.set(inspectorNode.id, nextPrompt)
                localStorage.setItem('lyrouter_draft_' + inspectorNode.id, nextPrompt)
                saveCardChanges(inspectorNode.id, { prompt: nextPrompt })
              }
            }
            void api.deleteEdge(edgeId)
          }}
          onConnectCanvasImage={(src, mentionInsertion) =>
            handleConnectCanvasImageToDock(src, mentionInsertion)
          }
          onUploadLocalReference={async file => { await handleUploadLocalToDock(file) }}
          onRepairReference={repairReference}
          onPasteImages={pasteImagesToDock}
          onEnhancePrompt={handleEnhancePrompt}
          enhancing={enhancing}
          previousPrompt={previousPrompt}
          onUndoEnhance={() => {
            if (previousPrompt !== undefined) {
              latestPromptRef.current = previousPrompt
              setPrompt(previousPrompt)
              if (inspectorNode) {
                nodePromptByIdRef.current.set(inspectorNode.id, previousPrompt)
                localStorage.setItem('lyrouter_draft_' + inspectorNode.id, previousPrompt)
              }
              if (inspectorNode && !isLockedGeneratedNode) {
                saveCardChanges(inspectorNode.id, { prompt: previousPrompt })
              }
              setPreviousPrompt(undefined)
            }
          }}
          submitting={submitting}
          justSubmitted={justSubmitted}
          isDuplicateRunningSubmit={isDuplicateRunningSubmit}
          onBlockedDuplicateSubmit={handleBlockedDuplicateSubmit}
          onSubmit={() => void handleSubmit()}
        />
      </div>

      {lightboxState && nodesById.get(lightboxState.nodeId) && (
        <ImageLightboxModal
          node={nodesById.get(lightboxState.nodeId)!}
          imageCards={allCanvasAssets.filter(node => node.kind === 'image').sort((a, b) =>
            a.position.y - b.position.y || a.position.x - b.position.x || a.createdAt - b.createdAt || a.id.localeCompare(b.id))}
          currentIndex={lightboxState.index}
          onNavigate={(nodeId, index) => setLightboxState({ nodeId, index })}
          onSpawn={(node, index, kind) => {
            setLightboxState(null)
            void spawnFromImageOrVideo(node, kind, { index })
          }}
          onCopyImage={(node, index) => void handleCopyImage(node, index)}
          onClose={() => setLightboxState(null)}
          onSelectGridImage={(nodeId, index) => handlersRef.current.onSelectGridImage(nodeId, index)}
          onCopyPrompt={async text => {
            try {
              await navigator.clipboard.writeText(text)
              showToast('已复制提示词')
            } catch {
              window.prompt('复制提示词:', text)
            }
          }}
        />
      )}

      {hostModalOpen && (
        <ImageHostModal
          status={status?.imageHost}
          triggeredLocalPaths={hostModalLocalPaths}
          onSave={async payload => {
            await api.saveImageHost(payload)
            await refreshStatusAndModels()
            showToast('参考素材托管配置已保存')
          }}
          onCopyAgentGuidance={paths => void handleCopyAgentGuidance(paths)}
          onClose={() => setHostModalOpen(false)}
        />
      )}

      {storageModalOpen && (
        <StorageSettingsModal
          status={status?.storage}
          onSave={handleSaveStorage}
          onPickFolder={() => api.pickStorageFolder()}
          onRevealFolder={async dir => {
            await api.revealStorageFolder(dir)
            showToast('已在系统文件管理器中打开目录')
          }}
          onClose={() => setStorageModalOpen(false)}
        />
      )}

      {deleteModal && (
        <DeleteConfirmModal
          mode={deleteModal.mode}
          affectedCount={deleteModal.mode === 'node' && deleteModal.node.kind === 'audio'
            ? new Set(edgeRecords.filter(edge => edge.source === deleteModal.node.id).map(edge => edge.target)).size : 0}
          node={deleteModal.mode === 'node' ? deleteModal.node : undefined}
          workspaceOutputDir={
            status?.storage?.effectiveDir ||
            (status ? `${status.workspaceDir}/${status.defaults.outputDir}` : 'outputs/lyrouter')
          }
          onCopyPath={async text => {
            try {
              await navigator.clipboard.writeText(text)
              showToast('已复制本地路径')
            } catch {
              window.prompt('复制本地路径:', text)
            }
          }}
          onConfirmRemoveOnly={async () => {
            const modal = deleteModal
            setDeleteModal(null)
            if (modal.mode === 'clear-board') {
              focusNodeInDock()
              await api.clearBoard()
              showToast('已清空画布视图（本地磁盘文件均已保留）')
            } else {
              if (activeNodeId === modal.node.id) focusNodeInDock()
              const res = await api.deleteNode(modal.node.id, false)
              showToast(
                res.preservedFiles.length > 0
                  ? `已从画布移除，本地文件仍保留在工作区`
                  : '已从画布移除该卡片',
              )
            }
          }}
          onConfirmDeleteWithFiles={
            deleteModal.mode === 'node'
              ? async () => {
                  const targetNode = deleteModal.node
                  setDeleteModal(null)
                  if (activeNodeId === targetNode.id) focusNodeInDock()
                  const res = await api.deleteNode(targetNode.id, true)
                  showToast(res.preservedFiles.length
                    ? '已移除卡片。仍被引用、已变更或无权删除的文件已保留。'
                    : `已从画布移除并删除 ${res.deletedFiles.length} 个本地文件`)
                }
              : undefined
          }
          onClose={() => setDeleteModal(null)}
        />
      )}

      {status && (apiKeyModalOpen || (!status.credential.configured && !onboardingDismissed)) && (
        <OnboardingCard
          credential={status.credential}
          reason={status.credential.reason}
          onSaveApiKey={async key => {
            await api.saveCredential(key)
            await refreshStatusAndModels()
            setApiKeyModalOpen(false)
            showToast(
              'LYRouter API Key 已安全保存并更新！如需在左侧文本对话也复用，可在「设置 → 模型」添加 https://api.lyrouter.com/v1',
            )
          }}
          onRecheck={async () => {
            await refreshStatusAndModels()
          }}
          onDismiss={() => {
            setApiKeyModalOpen(false)
            setOnboardingDismissed(true)
          }}
        />
      )}

      {tourOpen && <FeatureTourOverlay onClose={closeFeatureTour} />}

      {updateModalOpen && (
        <div className="modal-backdrop" onClick={closeVersionDialog}>
          <div className="modal-card version-dialog" role="dialog" aria-modal="true" aria-label="检查更新" onClick={e => e.stopPropagation()}>
            <div className="modal-title">
              <span>LYRouter Studio · 检查更新</span>
              <button type="button" className="mini-btn" aria-label="关闭更新窗口" onClick={closeVersionDialog}><X size={13} /></button>
            </div>
            <div className="version-summary" role="status">
              <strong>{checkingVersion ? '正在检查更新…' : versionInfo?.state === 'update' ? '发现新版' : versionInfo?.state === 'latest' ? '已是最新版本' : '暂时无法检查更新'}</strong>
              {(versionInfo?.currentVersion || status?.pluginVersion) && <span>当前 v{versionInfo?.currentVersion || status?.pluginVersion}</span>}
              {!checkingVersion && versionInfo?.latestVersion && versionInfo.state !== 'latest' && (
                <span>{versionInfo.state === 'update' ? '→' : '上次检测到'} v{versionInfo.latestVersion}</span>
              )}
            </div>
            {versionInfo?.lastSuccessAt && <small>上次成功检查 {new Date(versionInfo.lastSuccessAt).toLocaleString()}</small>}
            {versionInfo?.state === 'update' && versionInfo.mirrorLagging && <p>官方源已更新，镜像同步中。</p>}
            {(navigationFailed || (!navigationAvailable && versionInfo?.state === 'update')) && (
              <p>{navigationFailed && '未能打开插件页。'}请在「插件 → 已安装」中找到 LYRouter Studio{versionInfo?.state === 'update' ? '，点击「更新」。本地安装请按原方式更新。' : '。'}</p>
            )}
            <div className="version-actions">
              <button type="button" className="mini-btn" disabled={checkingVersion} onClick={() => void checkVersion(true)}>重新检查</button>
              {navigationAvailable && !navigationFailed && (
                <button type="button" className="mini-btn plugin-link" onClick={openPluginPage}>
                  {versionInfo?.state === 'update' ? '去插件页更新' : '前往插件页'}<ArrowRight size={13} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {hoveredTip && (
        <div
          className="instant-tooltip"
          style={{ top: hoveredTip.top, left: hoveredTip.left }}
        >
          <div className="instant-tooltip-title">{hoveredTip.title}</div>
          <div className="instant-tooltip-desc">{hoveredTip.desc}</div>
        </div>
      )}

      {toast && (
        <div className="toast-bar" role="status">
          {toast.title && <strong className="toast-title">{toast.title}</strong>}
          {toast.message}
          {toast.details && (
            <>
              <button className="toast-close" aria-label="关闭提示" onClick={() => setToast(undefined)}><X size={14} /></button>
              <ErrorDetails key={toast.message + toast.details} details={toast.details} onExpand={setReadingDetails} />
            </>
          )}
        </div>
      )}
    </div>
  )
}

export function App() {
  return (
    <ReactFlowProvider>
      <StudioInner />
    </ReactFlowProvider>
  )
}
