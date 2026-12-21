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
import { api, mediaFileUrl, subscribeBoardEvents } from './api.js'
import { DeleteConfirmModal } from './dock/DeleteConfirmModal.js'
import { FeatureTourOverlay } from './dock/FeatureTourOverlay.js'
import { ImageHostModal } from './dock/ImageHostModal.js'
import { ImageLightboxModal } from './dock/ImageLightboxModal.js'
import { OnboardingCard } from './dock/OnboardingCard.js'
import { resolveDockDimensions } from './dock/AspectResolutionPicker.js'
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
  nodeKind: 'image' | 'video',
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
  oldRefs: ReadonlyArray<{ edgeId: string; indexNumber: number }>,
  newIndexByEdgeId: ReadonlyMap<string, number>,
): string {
  if (!promptText || oldRefs.length === 0) return promptText
  const oldIndexToEdgeId = new Map<number, string>()
  for (const r of oldRefs) {
    oldIndexToEdgeId.set(r.indexNumber, r.edgeId)
  }
  return promptText
    .replace(/@(图|视频)(\d+)(?!\d)/g, (full, kind: string, numStr: string) => {
      const n = Number(numStr)
      const edgeId = oldIndexToEdgeId.get(n)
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
type StandaloneDraft = Partial<DockSettings> & {
  prompt?: string; kind?: 'image' | 'video'; model?: DraftModels; settings?: DraftCatalog
}
const DEFAULT_MODELS: DraftModels = {
  image: 'bytedance/doubao-seedream-5.5', edit: 'bytedance/doubao-seedream-5.5', video: 'qwen/happywan',
}
function draftCatalog(draft: StandaloneDraft): DraftCatalog {
  if (draft.settings && typeof draft.settings === 'object') return draft.settings
  // Older builds stored a single set of parameters. It belongs to the last active mode only.
  const kind = draft.kind === 'video' ? 'video' : 'image'
  const key = kind + ':' + (draft.model?.[kind] || DEFAULT_MODELS[kind])
  return { [key]: { params: draft.params ?? {}, extra: draft.extra ?? '' } }
}
const EMPTY_SETTINGS: DockSettings = { params: {}, extra: '' }
function useStandaloneFields(draft: StandaloneDraft, key: string) {
  const [prompt, setPrompt] = useState(draft.prompt ?? '')
  const [previousPrompt, setPreviousPrompt] = useState<string>()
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
  return { prompt, setPrompt, previousPrompt, setPreviousPrompt, settings, setSettings,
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
  const isIconOnlyChips = canvasSize.width < 760
  const isUltraNarrow = canvasSize.width < 560

  const [status, setStatus] = useState<StudioStatusResponse | undefined>()
  const [models, setModels] = useState<ModelParamProfile[]>([])
  const [chatModels, setChatModels] = useState<ChatModelItem[]>([])
  const [onboardingDismissed, setOnboardingDismissed] = useState(false)
  const [newModels, setNewModels] = useState<ModelParamProfile[]>([])
  const [versionInfo, setVersionInfo] = useState<Awaited<ReturnType<typeof api.checkPluginVersion>> | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const [updateBanner, setUpdateBanner] = useState(false)
  const [checkingVersion, setCheckingVersion] = useState(false)
  const [navigationAvailable, setNavigationAvailable] = useState(false)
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
      } else if (!info.hasUpdate) setUpdateBanner(false)
    } catch {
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
      if (event.source !== window.parent || event.data?.type !== 'lyrouter:host-state') return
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
  const standalone = useStandaloneFields(initialStandaloneDraft, standaloneKind + ':' + modelByCategory[standaloneKind])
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
        kind: standaloneKind, prompt: standalone.prompt, settings: standalone.settings,
        model: modelByCategory,
      })
      const previous = lastDraft.current
      lastDraft.current = serialized
      if (previous === undefined || previous === serialized) return
      localStorage.setItem(STANDALONE_DRAFT_KEY, serialized)
    } catch { /* Local storage may be unavailable. */ }
  }, [standaloneKind, standalone.prompt, standalone.settings, modelByCategory])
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
        standalone.setPreviousPrompt(undefined)
        if (typeof draft.prompt === 'string') standalone.setPrompt(draft.prompt)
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
  const [fsMode, setFsMode] = useState<'none' | 'host' | 'native'>('none')
  const fsFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [deleteModal, setDeleteModal] = useState<
    { mode: 'node'; node: CanvasNodeData } | { mode: 'clear-board' } | null
  >(null)
  const [toast, setToast] = useState<string | undefined>()
  const knownNodeIdsRef = useRef<Set<string>>(new Set())

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node<MediaFlowNodeData>>([])
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>([])
  const fileUploadInputRef = useRef<HTMLInputElement | null>(null)

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    setTimeout(() => setToast(prev => (prev === msg ? undefined : prev)), 4200)
  }, [])

  const hideTip = useCallback(() => {
    if (tipTimerRef.current) {
      clearTimeout(tipTimerRef.current)
      tipTimerRef.current = null
    }
    setHoveredTip(null)
  }, [])

  const bindTip = useCallback(
    (title: string, desc: string) => ({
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
        setFsMode(active ? 'host' : 'none')
      }
    }

    // Direct same-origin sync with DeepSeek Harness right-sidebar panel state (no client-module cache needed!)
    const host = getDshHostFullscreenControls()
    let hostObserver: MutationObserver | undefined
    if (host?.panelEl) {
      const syncFromHostDom = () => {
        const active = host.panelEl?.dataset.sidebarRightPanel === 'fullscreen'
        setIsFullscreen(active)
        setFsMode(active ? 'host' : 'none')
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
          showToast('已按连线流与网格间距自动整理全部画布卡片')
        }
      } catch (err) {
        if (!silent) {
          showToast(`自动整理失败: ${err instanceof Error ? err.message : String(err)}`)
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
      showToast(`加载状态失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, [showToast])

  // Only an explicit continuation (e.g. adding a reference) carries custom JSON
  // into a new card. Merely inspecting a result must not change either request.
  const cardExtras = useRef(new Map<string, string>())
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
      card.setParamValues(comparison?.params ?? node.params ?? {})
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
      label: edge.label,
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
          showToast(`已选定第 #${savedIdx + 1} 张子图作为该卡片的向右连线输出`)
        },
        err => showToast(`切换子图失败: ${err instanceof Error ? err.message : String(err)}`),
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
        showToast('已截取当前视频帧为新图片卡！按住它右侧 (+) 往右一拖即可续拍下一镜')
        focusNodeInDock(res.node)
      } catch (err) {
        showToast(`截帧失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    onCopyPathForAgent: async node => {
      const target = node.filePath || node.relativePath || ''
      if (!target) return
      try {
        await navigator.clipboard.writeText(target)
        showToast(`已复制路径「${target}」，可粘贴给左侧 DeepSeek Agent`)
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
        showToast(`继续获取视频失败: ${err instanceof Error ? err.message : String(err)}`)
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

  const connectedRefs = useMemo<ConnectedReferenceItem[]>(() => {
    if (!inspectorNode) return []
    const incoming = orderEdgesForNode(
      inspectorNode.kind,
      edgeRecords.filter(e => e.target === inspectorNode.id),
    )
    const items: ConnectedReferenceItem[] = []
    incoming.forEach((edge, idx) => {
      const src = nodesById.get(edge.source)
      if (!src) return
      const files = src.filePaths?.length ? src.filePaths : src.filePath ? [src.filePath] : []
      const preview = files[edge.sourceIndex ?? src.selectedIndex ?? 0] ?? src.filePath
      items.push({
        edgeId: edge.id,
        sourceNode: src,
        role: edge.role ?? (inspectorNode.kind === 'video' ? 'first_frame' : 'edit_source'),
        label: edge.label,
        previewFilePath: preview,
        indexNumber: idx + 1,
      })
    })
    return items
  }, [edgeRecords, inspectorNode, nodesById])

  const allCanvasAssets = useMemo(
    () =>
      rfNodes
        .filter(
          n =>
            (n.data.item.kind === 'image' || n.data.item.kind === 'video') &&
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
            (n.kind === 'image' || n.kind === 'video') &&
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
  const canUpscale = connectedRefs.some(ref =>
    ref.sourceNode.kind === 'image' && ref.role !== 'mask' && ref.previewFilePath)

  // Keep local changes on a result separate from the actual submitted parameters.
  useLayoutEffect(() => {
    if (!inspectorNode || !isLockedGeneratedNode) return
    if (dockModelOverride || JSON.stringify(paramValues) !== JSON.stringify(inspectorNode.params)) {
      comparisonSettings.current.set(inspectorNode.id, { model: currentModelId, params: paramValues })
    } else {
      comparisonSettings.current.delete(inspectorNode.id)
    }
  }, [inspectorNode, isLockedGeneratedNode, dockModelOverride, currentModelId, paramValues])

  // Removing the last reference must not leave a hidden UPSCALE in a draft or the next new task.
  // Never patch a result card (or an earlier failed request) just because it was selected.
  useEffect(() => {
    if (paramValues.task !== 'UPSCALE' || canUpscale) return
    const { task: _task, ...regular } = paramValues
    setParamValues(regular)
    if (inspectorNode?.status === 'draft') {
      void api.patchNode(inspectorNode.id, { params: regular })
        .catch(() => showToast('常规生成设置未能保存到草稿，请检查连接'))
    }
  }, [canUpscale, inspectorNode?.id, inspectorNode?.status, paramValues, showToast])

  const isDuplicateRunningSubmit = useMemo(() => {
    if (!inspectorNode) return false
    if (inspectorNode.status !== 'pending' && inspectorNode.status !== 'running') return false
    const normalizedPrompt = prompt.replace(/@(图|视频)(\d+)/g, '$1$2').trim()
    if (normalizedPrompt !== (inspectorNode.prompt || '').trim()) return false
    if (currentModelId !== inspectorNode.model) return false
    let effectiveCurrentParams = paramValues
    if (rawExtraJson.trim()) {
      try {
        const parsed = JSON.parse(rawExtraJson.trim()) as Record<string, unknown>
        effectiveCurrentParams = { ...paramValues, ...parsed }
      } catch {
        return false
      }
    }
    const canonicalize = (obj?: Record<string, unknown>) => {
      if (!obj) return '{}'
      const entries = Object.entries(obj)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b))
      return JSON.stringify(Object.fromEntries(entries))
    }
    return canonicalize(effectiveCurrentParams) === canonicalize(inspectorNode.params)
  }, [currentModelId, inspectorNode, paramValues, prompt, rawExtraJson])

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
  const handleConnect = useCallback(
    async (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return
      try {
        const confirmedSrcIdx = await resolveConfirmedSourceIndex(conn.source)
        if (confirmedSrcIdx === null) return
        let targetId = conn.target
        const targetNode = nodesById.get(targetId)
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
          showToast('已将两张素材图连接至新建的图片创作节点')
          return
        }
        await api.connectEdge({ source: conn.source, target: targetId, sourceIndex: confirmedSrcIdx })
        const updatedTarget = nodesById.get(targetId)
        if (updatedTarget) focusNodeInDock(updatedTarget)
        showToast('已连线绑定参考素材')
      } catch (err) {
        showToast(`连线失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    [focusNodeInDock, nodesById, resolveConfirmedSourceIndex, showToast],
  )

  const handleEdgesDelete = useCallback(async (deletedEdges: Edge[]) => {
    for (const e of deletedEdges) {
      await api.deleteEdge(e.id).catch(() => {})
    }
  }, [])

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
      showToast('📋 图片已复制到剪贴板')
    } catch (err) {
      showToast(`复制图片失败: ${err instanceof Error ? err.message : String(err)}`)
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
    if (catalogState !== 'ready' || !models.some(m => m.id === node.model)) {
      showToast('原模型不可用，请检查模型列表并重新选择')
      return
    }
    if (node.params.task === 'UPSCALE' && !edgeRecordsRef.current.some(edge => {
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
      showToast(`提交失败: ${err instanceof Error ? err.message : String(err)}`)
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
      const role = options.role ?? (source.kind === 'video' ? 'video_reference' : kind === 'video' ? 'first_frame' : 'edit_source')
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
      showToast(options.upscale ? '已创建 4K 超分草稿，可直接生成或切换 8K' : '已创建创作节点并连好参考线')
      return result.node
    } catch (err) {
      showToast(`创建节点失败: ${err instanceof Error ? err.message : String(err)}`)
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
            ? curImgIdx === 0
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
      focusNodeInDock(res.node)
      showToast(
        `已新建${targetKind === 'video' ? '视频' : '生图'}节点并批量连入 ${connectFrom.length} 个素材`,
      )
    } catch (err) {
      showToast(`批量连接失败: ${err instanceof Error ? err.message : String(err)}`)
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

      // If in "连接到已有节点" aiming mode: wire all selected media nodes into clickedItem!
      if (isLinkTargetMode) {
        setIsLinkTargetMode(false)
        const sources = selectedMediaNodes.filter(s => s.id !== clickedItem.id)
        if (sources.length === 0) return
        try {
          for (const src of sources) {
            const confirmedIdx = await resolveConfirmedSourceIndex(src.id, src.selectedIndex ?? 0)
            if (confirmedIdx === null) return
            await api.connectEdge({
              source: src.id,
              target: clickedItem.id,
              sourceIndex: confirmedIdx,
            })
          }
          focusNodeInDock(clickedItem)
          showToast(`已将 ${sources.length} 个素材连线到目标节点`)
        } catch (err) {
          showToast(`连接失败: ${err instanceof Error ? err.message : String(err)}`)
        }
        return
      }

      // Normal single-click selection (skip overriding multi-select if Shift/Meta held)
      if (_ev.shiftKey || _ev.metaKey || _ev.ctrlKey) return
      focusNodeInDock(clickedItem)
    },
    [focusNodeInDock, isLinkTargetMode, selectedMediaNodes, showToast],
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
        showToast(`已在点击位置新建独立${standaloneKind === 'video' ? '视频' : '生图'}卡片`)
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
      showToast(`已在此处新建独立${kind === 'video' ? '视频' : '生图'}节点`)
    } catch (err) {
      showToast(`新建节点失败: ${err instanceof Error ? err.message : String(err)}`)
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
      showToast(`已上传素材：${file.name}（按住卡片右侧 (+) 即可拉线引用）`)
      return result.node
    } catch (err) {
      showToast(`上传失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // When user clicks [+] or @mentions a canvas image/local file inside PromptDock
  const handleConnectCanvasImageToDock = (
    srcNode: CanvasNodeData,
    mentionInsertion?: PendingMentionInsertion,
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
        : activeNodeIdRef.current === undefined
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
            .replace(/@(图|视频)(\d+)(?!\d)/g, (full, kind: string, numStr: string) => {
              const n = Number(numStr)
              const nextNum = oldIndexToNewIndex.get(n)
              if (nextNum === undefined) return full
              return `@${kind}${nextNum}`
            })
            .replace(/[ \t]{2,}/g, ' ')
        } else {
          const oldRefs = oldOrderedEdges.map((e, i) => ({ edgeId: e.id, indexNumber: i + 1 }))
          const newIndexByEdgeId = new Map<string, number>()
          newOrderedEdges.forEach((e, i) => newIndexByEdgeId.set(e.id, i + 1))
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
        : activeNodeIdRef.current === undefined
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
        (activeNodeIdRef.current === inspectorNodeRef.current?.id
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
            edgeRecordsRef.current.filter(e => e.target === curInspector.id),
          )
          const res = await api.connectEdge({
            source: srcNode.id,
            target: curInspector.id,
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
          const assignedIdx = newOrderedEdges.findIndex(e => e.id === res.edge.id)
          const assignedIndex = assignedIdx >= 0 ? assignedIdx + 1 : newOrderedEdges.length

          const finalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: curInspector.id,
            oldOrderedEdges,
            newOrderedEdges,
            assignedIndex,
          })
          nodePromptByIdRef.current.set(curInspector.id, finalPrompt)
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
          showToast('已连线添加参考素材')
          return { ok: true, indexNumber: assignedIndex, targetId: curInspector.id }
        } else if (curInspector && curLocked) {
          // Completed/running card is selected -> preserve it untouched and fork a new wired draft node!
          const oldOrderedEdges = orderEdgesForNode(
            curInspector.kind,
            edgeRecordsRef.current.filter(e => e.target === curInspector.id),
          )
          const clonedIncoming = oldOrderedEdges.map(e => ({
            sourceNodeId: e.source,
            role: e.role,
            sourceIndex: e.sourceIndex,
          }))
          const nextConnect = [
            ...clonedIncoming,
            { sourceNodeId: srcNode.id, sourceIndex: confirmedSrcIdx },
          ]
          const branchPos = pickSiblingComparisonPosition(curInspector, true)
          const res = await api.createDraftNode({
            kind: curInspector.kind,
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
          for (let i = 0; i < oldOrderedEdges.length && i < res.edges.length; i++) {
            const clonedEdge = res.edges[i]!
            const pos = newOrderedEdges.findIndex(e => e.id === clonedEdge.id)
            if (pos >= 0) oldIndexToNewIndex.set(i + 1, pos + 1)
          }
          const lastCreated = res.edges.at(-1)
          const assignedIdx = lastCreated ? newOrderedEdges.findIndex(e => e.id === lastCreated.id) : -1
          const assignedIndex = assignedIdx >= 0 ? assignedIdx + 1 : newOrderedEdges.length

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
            params: Object.keys(paramValues).length > 0 ? paramValues : res.node.params,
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
          showToast('已保留原卡片并新建对比创作节点连入参考素材')
          return { ok: true, indexNumber: assignedIndex, targetId: res.node.id }
        } else {
          // Standalone dock had no node yet -> create a wired draft node preserving exact resolved prompt & params!
          const initialFinalPrompt = resolveFinalPromptAfterReorder({
            targetNodeId: undefined,
            oldOrderedEdges: [],
            newOrderedEdges: [],
            assignedIndex: 1,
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
            assignedIndex: 1,
          })
          nodePromptByIdRef.current.set(res.node.id, finalPrompt)
          const hydratedNode: CanvasNodeData = {
            ...res.node,
            prompt: finalPrompt,
            params: Object.keys(paramValues).length > 0 ? paramValues : res.node.params,
          }
          const stillStandalone = activeNodeIdRef.current === undefined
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
          showToast('已新建创作节点并自动连入参考素材')
          return { ok: true, indexNumber: 1, targetId: res.node.id }
        }
      } catch (err) {
        rollbackMentionInsertion(startedTargetId)
        showToast(`绑定参考素材失败: ${err instanceof Error ? err.message : String(err)}`)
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
    const origin = activeNodeIdRef.current
    try {
      const uploaded = await api.uploadLocalFile(file)
      if (activeNodeIdRef.current !== origin) {
        showToast('图片已上传到画布，创作目标已切换，请选择需要挂载的素材')
        return { ok: false, targetId: undefined }
      }
      return await handleConnectCanvasImageToDock(uploaded.node)
    } catch (err) {
      showToast(`上传失败: ${err instanceof Error ? err.message : String(err)}`)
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
    r.edgeId, r.sourceNode.id, r.previewFilePath, r.role, r.indexNumber,
  ]))
  useLayoutEffect(() => {
    editRevision.current++
  }, [activeNodeId, effectiveCategory, currentModelId, enhanceModelId, prompt, paramValues, rawExtraJson, referenceRevision])
  const handleEnhancePrompt = async (preset: PromptEnhancePreset) => {
    const startedAtRevision = editRevision.current
    const originId = activeNodeIdRef.current
    setEnhancing(true)
    try {
      const original = prompt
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
          const vUrl = mediaFileUrl(r.sourceNode.filePath)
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

      const res = await api.enhancePrompt({
        prompt: original,
        mode: effectiveCategory,
        preset,
        targetModel: currentModelId,
        aspectRatio: String(paramValues.aspect_ratio ?? paramValues.ratio ?? '') || undefined,
        size: String(paramValues.size ?? paramValues.resolution ?? '') || undefined,
        transparentBackground: paramValues.background === 'transparent',
        generateAudio: paramValues.generate_audio === true,
        referenceDescriptors: descriptors,
        chatModel: enhanceModelId || undefined,
      })
      if (editRevision.current !== startedAtRevision || activeNodeIdRef.current !== originId || latestPromptRef.current !== original) {
        showToast('润色结果已返回，当前创作已切换或编辑，请重新润色')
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
      const hasVideoRef = connectedRefs.some(r => r.sourceNode.kind === 'video')
      showToast(
        res.intentLabel ? `✨ 已按「${res.intentLabel}」方向完成润色（可点「还原」恢复原词）` :
        `✨ 已通过 ${res.modelUsed.split('/').pop()} 完成${
          res.usedVision ? (hasVideoRef ? '多素材/视频看片' : '看图') : ''
        }提示词润色（可点「还原」恢复原词）`,
      )
    } catch (err) {
      showToast(`AI 润色失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setEnhancing(false)
    }
  }

  const handleBlockedDuplicateSubmit = useCallback(() => {
    showToast(
      '⏳ 当前卡片正在生成中，无需重复提交（如需并行新建对比卡，请先修改提示词或切换模型）',
    )
  }, [showToast])

  const saveCardChanges = (id: string, patch: Parameters<typeof api.patchNode>[1]) => {
    void api.patchNode(id, patch).catch(() => showToast('卡片修改未保存，请检查画布和连接后重试'))
  }

  const handleSubmit = async () => {
    if (submittingLockRef.current) return
    if (recoveryLabel && inspectorNode) {
      await handlersRef.current.onRetryVideoDownload(inspectorNode)
      return
    }
    if (!currentModel || catalogState !== 'ready') {
      showToast('请刷新模型列表或重新选择可用模型')
      return
    }
    if (isDuplicateRunningSubmit) {
      handleBlockedDuplicateSubmit()
      return
    }
    const isUpscaleNoPrompt = canUpscale &&
      currentModelId.toLowerCase().includes('nano-banana-3') && paramValues.task === 'UPSCALE'
    const isWanWithRef =
      currentModelId.toLowerCase().includes('wan3.0') && connectedRefs.length > 0
    if (!prompt.trim() && !isUpscaleNoPrompt && !isWanWithRef) return

    // Normalize UI `@图1` / `@视频1` mention tokens into clean natural `图1` / `视频1` for upstream generators
    const normalizedPrompt = prompt.replace(/@(图|视频)(\d+)/g, '$1$2')

    let extraParams: Record<string, unknown> | undefined
    if (rawExtraJson.trim()) {
      extraParams = JSON.parse(rawExtraJson.trim()) as Record<string, unknown>
    }

    const submissionParams = currentModel.dimensionConfig
      ? resolveDockDimensions(currentModel.dimensionConfig, paramValues) : paramValues
    submittingLockRef.current = true
    setSubmitting(true)
    try {
      if (inspectorNode) {
        if (isLockedGeneratedNode) {
          // Non-destructive branch workflow: keep the completed/running card 100% intact,
          // spawn a comparison card right beside/below it, and clone all upstream reference edges!
          const incomingToClone = edgeRecords
            .filter(e => e.target === inspectorNode.id)
            .map(e => ({
              sourceNodeId: e.source,
              role: e.role,
              sourceIndex: e.sourceIndex,
            }))
          const branchPos = pickSiblingComparisonPosition(
            inspectorNode,
            incomingToClone.length > 0,
          )
          const created = await api.createDraftNode({
            kind: inspectorNode.kind,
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
            params: submissionParams,
            extraParams,
          })
          clearCardDraft(inspectorNode.id, prompt)
          focusAndFrameSubmittedNode(
            started.node,
            incomingToClone.map(c => c.sourceNodeId),
            rawExtraJson,
          )
          markJustSubmitted()
          showToast(
            `✓ 已提交！保留原卡片并新建对比节点生成中 (${currentModelId.split('/').pop()})`,
          )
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
          focusAndFrameSubmittedNode(started.node, parentIds, rawExtraJson)
          markJustSubmitted()
          showToast(`✓ 已提交！该卡片正在生成中，请稍候 (${currentModelId.split('/').pop()})`)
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
        focusAndFrameSubmittedNode(created.node, [], rawExtraJson)
        markJustSubmitted()
        showToast(`✓ ${standaloneKind === 'image' ? '生图' : '视频'}请求已提交！正在生成中，请勿重复点击 (${currentModelId.split('/').pop()})`)
      }
    } catch (err) {
      showToast(`提交失败: ${err instanceof Error ? err.message : String(err)}`)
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
          if (f.type.startsWith('image/') || f.type.startsWith('video/')) {
            void handleUploadFileToCanvas(f)
          }
        }
      }}
    >
      <input
        ref={fileUploadInputRef}
        type="file"
        accept="image/*,video/*"
        style={{ display: 'none' }}
        onChange={e => {
          const file = e.target.files?.[0]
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
            className={`status-chip clickable pin-chip ${isIconOnlyChips ? 'icon-only' : ''}`}
            {...bindTip(
              '参考素材托管配置',
              status?.imageHost.provider === 'lyrouter-assets'
                ? 'LYRouter 官方素材库 · 按需托管（点击可修改或测试连通性）'
                : status?.imageHost.configured ? '已配置自有存储' : '仅直传或尚未配置托管',
            )}
            onClick={() => {
              setHostModalLocalPaths(undefined)
              setHostModalOpen(true)
            }}
          >
            <Server size={12} />
            <span
              className={`status-dot ${
                status?.imageHost.configured
                  ? 'ok'
                  : status?.imageHost.provider === 'lyrouter-assets'
                    ? 'warn'
                    : ''
              }`}
            />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {isCompactBar
                  ? '托管'
                  : status?.imageHost.configured
                    ? status.imageHost.provider === 'lyrouter-assets' ? `LYRouter 官方素材库 · ${status.imageHost.uploadMode === 'auto' ? '智能自动' : status.imageHost.uploadMode === 'always-host' ? '始终托管' : '仅直传'}` : `托管: ${status.imageHost.provider.toUpperCase()}`
                    : status?.imageHost.provider === 'lyrouter-assets'
                      ? '官方素材库 · 待配置 Key'
                      : status?.imageHost.uploadMode === 'data-uri-only'
                        ? '仅直传'
                        : '托管: 直传'}
              </span>
            )}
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
                showToast(err instanceof Error ? err.message : '无法读取保存目录')
              }
            }}
          >
            <FolderOpen size={12} color="#a5b4fc" />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {isCompactBar
                  ? '存储'
                  : status?.storage?.mode === 'custom'
                    ? '存储: 自定义目录'
                    : status?.storage?.workspaceFallback ? '存储: 图片目录' : '存储: 工作区'}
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
                showToast(`🆕 LYRouter 上新模型：${names}${suffix}，已在底部模型下拉列表自动就绪！`)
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
            {...bindTip('新建生图节点', '在画布中创建一个独立的图片生成卡片（也可在空白处右键新建）')}
            onClick={async () => {
              const res = await api.createDraftNode({ kind: 'image' })
              focusNodeInDock(res.node)
            }}
          >
            <ImageIcon size={13} />
            {!isCompactBar && <span className="btn-label">新建生图</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            {...bindTip('新建视频节点', '在画布中创建一个独立的视频生成卡片（支持连入首尾帧与参考视频）')}
            onClick={async () => {
              const res = await api.createDraftNode({ kind: 'video' })
              focusNodeInDock(res.node)
            }}
          >
            <Film size={13} />
            {!isCompactBar && <span className="btn-label">新建视频</span>}
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => fileUploadInputRef.current?.click()}
            {...bindTip('上传本地素材', '从电脑上传图片或视频到画布作为参考源（也支持直接把文件拖入画布）')}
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
            onClick={() => setTourOpen(true)}
            {...bindTip('功能操作指引', '30 秒快速了解画布 (+) 连线、@ 素材指代与 AI 看图润色用法')}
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
          <button type="button" onClick={() => setUpdateModalOpen(true)}>查看更新</button>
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
                  请点击画布上任意目标创作节点完成连接...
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
                  已选 {selectedMediaNodes.length} 个素材节点
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={() => setIsLinkTargetMode(true)}
                >
                  连接到已有节点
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
          const isVideoSrc = srcNode?.kind === 'video'
          return (
            <div
              className="spawn-menu"
              style={{ left: spawnMenu.screenX, top: spawnMenu.screenY }}
              onClick={e => e.stopPropagation()}
            >
              <div className="spawn-menu-title">
                {isVideoSrc ? '引用该视频新建创作节点' : '引用该图片新建创作节点'}
              </div>
              {isVideoSrc ? (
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
              <ImageIcon size={14} color="#38bdf8" /> 在此处新建生图节点
            </button>
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => void handleCreateFromPaneMenu('video')}
            >
              <Film size={14} color="#a855f7" /> 在此处新建生视频节点
            </button>
            <button
              type="button"
              className="spawn-menu-item"
              onClick={() => {
                setPaneMenu(null)
                fileUploadInputRef.current?.click()
              }}
            >
              <CloudUpload size={14} color="#818cf8" /> 上传本地图片 / 视频素材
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
              nodeColor={n =>
                (n.data as MediaFlowNodeData)?.item?.kind === 'video' ? '#a855f7' : '#6366f1'
              }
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
          onToggleCollapsed={() => setDockCollapsed(v => !v)}
          activeNode={inspectorNode}
          targetNode={activeNode}
          onFocusTarget={id => {
            const node = nodesById.get(id)
            if (node) fitToSafeViewportRef.current([node], 320)
          }}
          onSpawnEdit={() => {
            if (!activeNode) return
            const newPrompt = prompt !== activeNode.prompt ? prompt : ''
            void spawnFromImageOrVideo(activeNode, 'image', { prompt: newPrompt }).then(created => {
              if (created) {
                clearCardDraft(activeNode.id, prompt)
                nodePromptByIdRef.current.set(activeNode.id, activeNode.prompt)
              }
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
              watermark: undefined, aigc_watermark: undefined,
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
                showToast(`已自动将视频时长收敛至 ${nextModel?.displayName} 上限 ${durField.max} 秒`)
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
          onChangeParam={(key, val) => {
            setParamValues(prev => {
              const next = { ...prev, [key]: val }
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
            if (editingCard) {
              if (value) cardExtras.current.set(dockTarget.id, value)
              else cardExtras.current.delete(dockTarget.id)
            }
            setRawExtraJson(value)
          }}
          onChangeEdgeRole={(edgeId, role) => {
            if (inspectorNode && isLockedGeneratedNode) {
              const oldIncoming = orderEdgesForNode(
                inspectorNode.kind,
                edgeRecords.filter(e => e.target === inspectorNode.id),
              )
              const updatedIncoming = orderEdgesForNode(
                inspectorNode.kind,
                oldIncoming.map(e => {
                  if (e.id === edgeId) return { ...e, role }
                  if (inspectorNode.kind === 'image' && role === 'edit_source' && e.role === 'edit_source') {
                    return { ...e, role: 'edit_extra' as CanvasEdgeRole }
                  }
                  return e
                }),
              )
              const newIdxMap = new Map<string, number>()
              updatedIncoming.forEach((e, i) => newIdxMap.set(e.id, i + 1))
              const nextPrompt = remapPromptMentionsByEdgeMap(
                latestPromptRef.current,
                connectedRefs,
                newIdxMap,
              )
              const nextConnect = updatedIncoming.map(e => ({
                sourceNodeId: e.source,
                role: e.role,
                sourceIndex: e.sourceIndex,
              }))
              const branchPos = pickSiblingComparisonPosition(inspectorNode, nextConnect.length > 0)
              void api
                .createDraftNode({
                  kind: inspectorNode.kind,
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
                  showToast('已保留原卡片并新建对比草稿修改参考角色')
                })
                .catch(err =>
                  showToast(`修改角色失败: ${err instanceof Error ? err.message : String(err)}`),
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
              simulated.forEach((e, i) => newIdxMap.set(e.id, i + 1))
              const nextPrompt = remapPromptMentionsByEdgeMap(
                latestPromptRef.current,
                connectedRefs,
                newIdxMap,
              )
              if (nextPrompt !== latestPromptRef.current) {
                latestPromptRef.current = nextPrompt
                nodePromptByIdRef.current.set(inspectorNode.id, nextPrompt)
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
                  edgeRecords.filter(e => e.target === inspectorNode.id && e.id !== edgeId),
                )
              : []
            const newIdxMap = new Map<string, number>()
            remainingIncoming.forEach((e, i) => newIdxMap.set(e.id, i + 1))
            const nextPrompt = remapPromptMentionsByEdgeMap(
              latestPromptRef.current,
              connectedRefs,
              newIdxMap,
            )

            if (inspectorNode && isLockedGeneratedNode) {
              const nextConnect = remainingIncoming.map(e => ({
                sourceNodeId: e.source,
                role: e.role,
                sourceIndex: e.sourceIndex,
              }))
              const branchPos = pickSiblingComparisonPosition(inspectorNode, nextConnect.length > 0)
              void api
                .createDraftNode({
                  kind: inspectorNode.kind,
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
                  showToast('已保留原卡片并新建对比草稿移除该参考连线')
                })
                .catch(err =>
                  showToast(`移除连线失败: ${err instanceof Error ? err.message : String(err)}`),
                )
              return
            }
            if (nextPrompt !== latestPromptRef.current) {
              latestPromptRef.current = nextPrompt
              setPrompt(nextPrompt)
              if (inspectorNode) {
                nodePromptByIdRef.current.set(inspectorNode.id, nextPrompt)
                saveCardChanges(inspectorNode.id, { prompt: nextPrompt })
              }
            }
            void api.deleteEdge(edgeId)
          }}
          onConnectCanvasImage={(src, mentionInsertion) =>
            handleConnectCanvasImageToDock(src, mentionInsertion)
          }
          onUploadLocalReference={async file => { await handleUploadLocalToDock(file) }}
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
                  : '已从画布移除该节点',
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
                  showToast(`已从画布移除并删除 ${res.deletedFiles.length} 个本地文件`)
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
        <div className="modal-backdrop" onClick={() => setUpdateModalOpen(false)}>
          <div className="modal-card" style={{ width: 'min(460px, 100%)' }} onClick={e => e.stopPropagation()}>
            <div className="modal-title">
              <span>LYRouter Studio · 检查更新</span>
              <button type="button" className="mini-btn" onClick={() => setUpdateModalOpen(false)}><X size={13} /></button>
            </div>
            <p>当前运行版本 {versionInfo?.currentVersion ? `v${versionInfo.currentVersion}` : '读取中'}</p>
            <p>{versionInfo?.latestVersion ? `最新已知版本 v${versionInfo.latestVersion}` : '暂未获取最新版本'}</p>
            <p>{checkingVersion ? '正在检查更新…' : versionInfo?.state === 'update' ? '发现新版' : versionInfo?.state === 'latest' ? '已是最新版本' : '暂时无法检查更新，可重试'}</p>
            {versionInfo?.lastSuccessAt && <small>上次成功检查 {new Date(versionInfo.lastSuccessAt).toLocaleString()}</small>}
            {versionInfo?.mirrorLagging && <p>官方源已更新，镜像同步中。</p>}
            <p>在「插件 → 已安装」中找到 LYRouter Studio（<code>dsh-plugin-lyrouter-media</code>），注册表安装可在宿主支持时点击更新。本地安装请更新本地插件。</p>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="mini-btn" disabled={checkingVersion} onClick={() => void checkVersion(true)}>检查更新</button>
              {navigationAvailable && <button className="mini-btn amber" onClick={() => {
                window.parent.postMessage({ type: 'lyrouter:open-plugin' }, '*')
                setUpdateModalOpen(false)
              }}>查看插件详情</button>}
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

      {toast && <div className="toast-bar">{toast}</div>}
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
