import { GridSelection } from './grid-selection.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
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
import { HostConsentModal } from './dock/HostConsentModal.js'
import { ImageHostModal } from './dock/ImageHostModal.js'
import { ImageLightboxModal } from './dock/ImageLightboxModal.js'
import { OnboardingCard } from './dock/OnboardingCard.js'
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
  HostConsentPlanSummary,
  ModelParamProfile,
  StudioStatusResponse,
} from './types.js'

const NODE_TYPES = { mediaCard: MediaCardNode }

function fileToDataUri(file: File): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const reader = new FileReader()
    reader.onload = () => resolvePromise(String(reader.result))
    reader.onerror = () => rejectPromise(new Error('读取本地文件失败'))
    reader.readAsDataURL(file)
  })
}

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
  const [versionInfo, setVersionInfo] = useState<{
    currentVersion: string
    latestVersion: string
    hasUpdate: boolean
  } | null>(null)
  const [updateModalOpen, setUpdateModalOpen] = useState(false)
  const [enhanceModelId, setEnhanceModelId] = useState<string>(() => {
    try {
      return localStorage.getItem('lyrouter_studio_enhance_model') || ''
    } catch {
      return ''
    }
  })

  // Standalone dock state (when no node is selected)
  const [standaloneKind, setStandaloneKind] = useState<'image' | 'video'>('image')
  const [modelByCategory, setModelByCategory] = useState({
    image: 'bytedance/doubao-seedream-5.5',
    edit: 'bytedance/doubao-seedream-5.5',
    video: 'qwen/happywan',
  })
  const [dockModelOverride, setDockModelOverride] = useState<string | undefined>()
  const [prompt, setPrompt] = useState('')
  const latestPromptRef = useRef('')
  latestPromptRef.current = prompt
  const [previousPrompt, setPreviousPrompt] = useState<string | undefined>()
  const [enhancing, setEnhancing] = useState(false)
  const [paramValues, setParamValues] = useState<Record<string, unknown>>({})
  const [rawExtraJson, setRawExtraJson] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const submittingLockRef = useRef(false)
  const [justSubmitted, setJustSubmitted] = useState(false)
  const justSubmittedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [lightboxState, setLightboxState] = useState<{ nodeId: string; index: number } | null>(null)

  // Graph & wiring interactive state
  const [activeNodeId, setActiveNodeId] = useState<string | undefined>()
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
  const [consentPlan, setConsentPlan] = useState<HostConsentPlanSummary | null>(null)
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
  const positionSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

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
    if (window.self !== window.top) {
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

  const refreshStatusAndModels = useCallback(async () => {
    try {
      const st = await api.getStatus()
      setStatus(st)
      setModelByCategory(prev => ({
        image: prev.image || st.defaults.defaultImageModel,
        edit: prev.edit || st.defaults.defaultEditModel,
        video: prev.video || st.defaults.defaultVideoModel,
      }))
      if (st.credential.configured) {
        const [m, cm] = await Promise.all([
          api.getModels(),
          api.getChatModels().catch(() => ({ count: 0, models: [] as ChatModelItem[] })),
        ])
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
      showToast(`加载状态失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, [showToast])

  // Select a node and hydrate its prompt / model / params into the inspector dock
  const focusNodeInDock = useCallback((node?: CanvasNodeData) => {
    setPreviousPrompt(undefined)
    setDockModelOverride(undefined)
    if (justSubmittedTimerRef.current) {
      clearTimeout(justSubmittedTimerRef.current)
      justSubmittedTimerRef.current = null
    }
    setJustSubmitted(false)
    if (!node) {
      activeNodeIdRef.current = undefined
      setActiveNodeId(undefined)
      setRfNodes(prev => prev.map(n => (n.selected ? { ...n, selected: false } : n)))
      return
    }
    // Pure uploaded raw asset cards keep their own display, only hydrate prompt/params for generator cards
    activeNodeIdRef.current = node.id
    setActiveNodeId(node.id)
    setDockCollapsed(false)
    if (node.source !== 'upload' && node.source !== 'frame-capture') {
      const hydratedPrompt = inFlightConnectNodesRef.current.has(node.id)
        ? (nodePromptByIdRef.current.get(node.id) ?? (node.prompt || ''))
        : (node.prompt || '')
      latestPromptRef.current = hydratedPrompt
      setPrompt(hydratedPrompt)
      nodePromptByIdRef.current.set(node.id, hydratedPrompt)
      setParamValues(node.params ?? {})
    } else {
      latestPromptRef.current = ''
      setPrompt('')
    }
    setRfNodes(prev => {
      const exists = prev.some(n => n.id === node.id)
      if (!exists) return prev
      return prev.map(n => ({ ...n, selected: n.id === node.id }))
    })
  }, [setRfNodes])

  const handlersRef = useRef<MediaCardHandlers>({
    onSpawnDownstream: () => {},
    onOpenSpawnMenu: () => {},
    onSelectGridImage: () => {},
    onCaptureVideoFrame: () => {},
    onCopyPathForAgent: () => {},
    onCancel: () => {},
    onDelete: () => {},
    onOpenImageHostForNode: () => {},
    onRetryWithFreeTempHost: () => {},
    onRetryVideoDownload: () => {},
    onPreviewImage: () => {},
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
          onRetryWithFreeTempHost: n => handlersRef.current.onRetryWithFreeTempHost(n),
          onRetryVideoDownload: n => handlersRef.current.onRetryVideoDownload(n),
          onPreviewImage: (n, idx) => handlersRef.current.onPreviewImage(n, idx),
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
    onSpawnDownstream: async (sourceNode, targetKind) => {
      try {
        const confirmedIdx = await resolveConfirmedSourceIndex(
          sourceNode.id,
          sourceNode.selectedIndex ?? 0,
        )
        if (confirmedIdx === null) return
        const role: CanvasEdgeRole =
          sourceNode.kind === 'video'
            ? 'video_reference'
            : targetKind === 'video'
              ? 'first_frame'
              : 'edit_source'
        const res = await api.createDraftNode({
          kind: targetKind,
          connectFrom: [
            {
              sourceNodeId: sourceNode.id,
              role,
              sourceIndex: confirmedIdx,
            },
          ],
        })
        focusNodeInDock(res.node)
        showToast(
          sourceNode.kind === 'video'
            ? '已新建视频节点并连入「参考视频」，输入提示词即可衍生视频'
            : targetKind === 'video'
              ? '已新建视频节点并自动连入「首帧」，输入提示词或点 AI 润色即可生成'
              : '已新建图片创作节点并连入源图，输入修改指令即可生成',
        )
      } catch (err) {
        showToast(`新建节点失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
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
      const target = node.relativePath || node.filePath || ''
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
      setConsentPlan(null)
      setHostModalLocalPaths(node.missingHostLocalPaths)
      setHostModalOpen(true)
    },
    onRetryWithFreeTempHost: async node => {
      try {
        if (node.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED') {
          const existing = await api.getNodeHostPlan(node.id).catch(() => null)
          if (existing?.plan) {
            setHostModalOpen(false)
            setConsentPlan(existing.plan)
            return
          }
        }
        // Triggers server-side plan calculation ONLY (0 bytes uploaded until user explicitly approves in HostConsentModal!)
        await api.runNode(node.id, { requestTempHostConsent: true })
        showToast('正在计算本次待上传文件清单，请确认后上传')
      } catch (err) {
        showToast(`获取上传计划失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    onRetryVideoDownload: async node => {
      try {
        await api.retryVideoDownload(node.id)
        showToast(
          node.errorCode === 'VIDEO_POLL_FAILED'
            ? '正在沿用原任务 ID 继续查询并下载视频（不会重新创建任务）'
            : '正在沿用原任务 ID 重新下载视频（不会重新创建任务）',
        )
      } catch (err) {
        showToast(`继续获取视频失败: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
    onPreviewImage: (node, index = 0) => {
      if (node.kind !== 'image') return
      setLightboxState({ nodeId: node.id, index })
    },
  }

  useEffect(() => {
    void refreshStatusAndModels()
    void api
      .checkPluginVersion()
      .then(info => {
        if (info?.hasUpdate) setVersionInfo(info)
      })
      .catch(() => undefined)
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
      if (ev.type === 'board:sync') {
        knownNodeIdsRef.current = new Set(ev.board.nodes.map(n => n.id))
        setRfNodes(ev.board.nodes.map(n => toFlowNode(n)))
        setEdgeRecords(ev.board.edges)
        setRfEdges(ev.board.edges.map(toFlowEdge))

        if (ev.board.nodes.length > 0) {
          if (!hasAutoRelayoutCheckedRef.current && hasOverlappingNodes(ev.board.nodes)) {
            hasAutoRelayoutCheckedRef.current = true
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
        if (ev.node.status === 'failed' && ev.node.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED') {
          void api
            .getNodeHostPlan(ev.node.id)
            .then(res => {
              if (res?.plan) {
                setHostModalOpen(false)
                setConsentPlan(res.plan)
              }
            })
            .catch(() => undefined)
        } else if (ev.node.status === 'failed' && ev.node.errorCode === 'IMAGE_HOST_REQUIRED') {
          setConsentPlan(null)
          setHostModalLocalPaths(ev.node.missingHostLocalPaths)
          setHostModalOpen(true)
        }
      } else if (ev.type === 'node:delete') {
        knownNodeIdsRef.current.delete(ev.nodeId)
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
  }, [refreshStatusAndModels, setRfEdges, setRfNodes, showToast, toFlowEdge, toFlowNode])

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

  const isLockedGeneratedNode =
    inspectorNode?.status === 'completed' ||
    inspectorNode?.status === 'running' ||
    inspectorNode?.status === 'pending'
  isLockedGeneratedNodeRef.current = isLockedGeneratedNode

  const currentModelId = useMemo(() => {
    if (dockModelOverride) {
      const overrideMatch = models.find(
        m => m.id === dockModelOverride && m.categories.includes(effectiveCategory),
      )
      if (overrideMatch) return overrideMatch.id
    }
    if (inspectorNode?.model) {
      // Ensure model is valid for current category (e.g. if user wired an image into a seedream-5.5 draft node, switch to edit model)
      const matching = models.find(
        m => m.id === inspectorNode.model && m.categories.includes(effectiveCategory),
      )
      if (matching) return matching.id
    }
    return modelByCategory[effectiveCategory]
  }, [dockModelOverride, effectiveCategory, inspectorNode, modelByCategory, models])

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
    (targetNode: CanvasNodeData, parentNodeIds: string[] = []) => {
      knownNodeIdsRef.current.add(targetNode.id)
      activeNodeIdRef.current = targetNode.id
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
      focusNodeInDock(targetNode)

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

  const handleSpawnFromMenu = async (kind: 'image' | 'video', role: CanvasEdgeRole) => {
    if (!spawnMenu) return
    const { sourceNodeId, flowPos } = spawnMenu
    setSpawnMenu(null)
    try {
      const srcNode = nodesById.get(sourceNodeId)
      const confirmedIdx = await resolveConfirmedSourceIndex(
        sourceNodeId,
        srcNode?.selectedIndex ?? 0,
      )
      if (confirmedIdx === null) return
      const res = await api.createDraftNode({
        kind,
        position: flowPos,
        connectFrom: [
          {
            sourceNodeId,
            role,
            sourceIndex: confirmedIdx,
          },
        ],
      })
      focusNodeInDock(res.node)
      showToast('已创建创作节点并连好参考线，输入提示词或点「✨ AI 润色」即可生成')
    } catch (err) {
      showToast(`创建节点失败: ${err instanceof Error ? err.message : String(err)}`)
    }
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
      if (positionSaveTimer.current) clearTimeout(positionSaveTimer.current)
      positionSaveTimer.current = setTimeout(() => {
        void api.savePositions(positions)
      }, 250)
    },
    [],
  )

  const handleUploadFileToCanvas = async (file: File) => {
    try {
      const dataUri = await fileToDataUri(file)
      await api.uploadMedia({ dataUri, fileName: file.name, source: 'upload' })
      showToast(`已上传素材：${file.name}（按住卡片右侧 (+) 即可拉线引用）`)
    } catch (err) {
      showToast(`上传失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // When user clicks [+] or @mentions a canvas image/local file inside PromptDock
  const handleConnectCanvasImageToDock = (
    srcNode: CanvasNodeData,
    mentionInsertion?: PendingMentionInsertion,
  ): Promise<{ ok: boolean; indexNumber?: number }> => {
    // Synchronously capture target node & its own prompt snapshot BEFORE any await or card switch!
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
        if (isStillFocusedOnTarget) {
          latestPromptRef.current = restored
          setPrompt(restored)
        }
      }
    }

    const runStep = async (): Promise<{ ok: boolean; indexNumber?: number }> => {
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
            setPrompt(finalPrompt)
          }
          await api.patchNode(curInspector.id, { prompt: finalPrompt })
          showToast('已连线添加参考素材')
          return { ok: true, indexNumber: assignedIndex }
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
          let nextEdges = edgeRecordsRef.current
          for (const edge of res.edges) {
            nextEdges = upsertEdgeInPlace(nextEdges, edge)
          }
          edgeRecordsRef.current = nextEdges
          setEdgeRecords(nextEdges)
          setRfEdges(prev => {
            let acc = prev
            for (const edge of res.edges) acc = upsertEdgeInPlace(acc, toFlowEdge(edge))
            return acc
          })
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
            )
          }
          if (finalPrompt !== res.node.prompt) {
            await api.patchNode(res.node.id, { prompt: finalPrompt })
          }
          showToast('已保留原卡片并新建对比创作节点连入参考素材')
          return { ok: true, indexNumber: assignedIndex }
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
            prompt: initialFinalPrompt,
            params: paramValues,
            connectFrom: [{ sourceNodeId: srcNode.id, sourceIndex: confirmedSrcIdx }],
          })
          let nextEdges = edgeRecordsRef.current
          for (const edge of res.edges) {
            nextEdges = upsertEdgeInPlace(nextEdges, edge)
          }
          edgeRecordsRef.current = nextEdges
          setEdgeRecords(nextEdges)
          setRfEdges(prev => {
            let acc = prev
            for (const edge of res.edges) acc = upsertEdgeInPlace(acc, toFlowEdge(edge))
            return acc
          })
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
          if (stillStandalone) {
            latestPromptRef.current = finalPrompt
            inspectorNodeRef.current = hydratedNode
            isLockedGeneratedNodeRef.current = false
            focusNodeInDock(hydratedNode)
          }
          if (finalPrompt !== res.node.prompt) {
            await api.patchNode(res.node.id, { prompt: finalPrompt })
          }
          showToast('已新建创作节点并自动连入参考素材')
          return { ok: true, indexNumber: 1 }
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
    try {
      const dataUri = await fileToDataUri(file)
      const uploaded = await api.uploadMedia({ dataUri, fileName: file.name, source: 'upload' })
      await handleConnectCanvasImageToDock(uploaded.node)
    } catch (err) {
      showToast(`上传失败: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ✨ AI Prompt Enhancement (Multi-Image Roles + Video Keyframe Extraction + @Mention Aware!)
  const handleEnhancePrompt = async () => {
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
        referenceDescriptors: descriptors,
        chatModel: enhanceModelId || undefined,
      })
      setPreviousPrompt(original)
      setPrompt(res.enhancedPrompt)
      if (inspectorNode && !isLockedGeneratedNode) {
        void api.patchNode(inspectorNode.id, { prompt: res.enhancedPrompt })
      }
      const hasVideoRef = connectedRefs.some(r => r.sourceNode.kind === 'video')
      showToast(
        `✨ 已通过 ${res.modelUsed.split('/').pop()} 完成${
          res.usedVision ? (hasVideoRef ? '多素材/视频看片' : '看图') : ''
        }提示词润色（可点「还原原词」回退）`,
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

  const handleSubmit = async () => {
    if (submittingLockRef.current) return
    if (isDuplicateRunningSubmit) {
      handleBlockedDuplicateSubmit()
      return
    }
    const isUpscaleNoPrompt =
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
            params: paramValues,
            connectFrom: incomingToClone,
          })
          const started = await api.runNode(created.node.id, {
            prompt: normalizedPrompt,
            model: currentModelId,
            params: paramValues,
            extraParams,
          })
          focusAndFrameSubmittedNode(
            started.node,
            incomingToClone.map(c => c.sourceNodeId),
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
            params: paramValues,
            extraParams,
          })
          focusAndFrameSubmittedNode(started.node, parentIds)
          markJustSubmitted()
          showToast(`✓ 已提交！该卡片正在生成中，请稍候 (${currentModelId.split('/').pop()})`)
        }
      } else if (standaloneKind === 'image') {
        const created = await api.submitImageTask({
          prompt: normalizedPrompt,
          model: currentModelId,
          params: paramValues,
          extraParams,
        })
        setPreviousPrompt(undefined)
        focusAndFrameSubmittedNode(created.node)
        markJustSubmitted()
        showToast(`✓ 生图请求已提交！正在生成中，请勿重复点击 (${currentModelId.split('/').pop()})`)
      } else {
        const created = await api.submitVideoTask({
          prompt: normalizedPrompt,
          model: currentModelId,
          params: paramValues,
          extraParams,
        })
        setPreviousPrompt(undefined)
        focusAndFrameSubmittedNode(created.node)
        markJustSubmitted()
        showToast(`✓ 视频请求已提交！正在生成中，请勿重复点击 (${currentModelId.split('/').pop()})`)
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
      '请帮我检查当前模型能否直接提交参考素材，或指导我配置自有存储。如确需免费托管，仅可提示我在画布中确认使用第三方 tmpfiles.org。该服务存在数据泄漏风险，请勿上传隐私数据。此消息没有授权你上传文件、选择其他图床或重试生成。'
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
              'LYRouter 多模态工作室',
              '无限连线画布：支持文生图、多图编辑、8K 超分与有声视频创作',
            )}
          >
            <Sparkles size={13} color="#a5b4fc" />
            <span>{isUltraNarrow ? 'Studio' : 'LYRouter Studio'}</span>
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
              status?.imageHost.configured
                ? `已配置自有存储：${status.imageHost.provider.toUpperCase()}（点击可修改或测试连通性）`
                : status?.imageHost.provider === 'free-temp'
                  ? 'tmpfiles.org（第三方免费临时托管 · 每次上传前均需人工确认，存在数据泄漏风险）'
                  : status?.imageHost.uploadMode === 'data-uri-only'
                    ? '仅直传，不使用图床（点击可修改参考素材托管设置）'
                    : '默认直接提交给模型，不使用图床（点击可配置 OSS / COS / S3 / R2 等自有存储）',
            )}
            onClick={() => {
              setConsentPlan(null)
              setHostModalLocalPaths(undefined)
              setHostModalOpen(true)
            }}
          >
            <Server size={12} />
            <span
              className={`status-dot ${
                status?.imageHost.configured
                  ? 'ok'
                  : status?.imageHost.provider === 'free-temp'
                    ? 'warn'
                    : ''
              }`}
            />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {isCompactBar
                  ? '托管'
                  : status?.imageHost.configured
                    ? `托管: ${status.imageHost.provider.toUpperCase()}`
                    : status?.imageHost.provider === 'free-temp'
                      ? 'tmpfiles.org · 待逐次确认'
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
            onClick={() => setStorageModalOpen(true)}
          >
            <FolderOpen size={12} color="#a5b4fc" />
            {!isIconOnlyChips && (
              <span className="status-chip-text">
                {isCompactBar
                  ? '存储'
                  : status?.storage?.mode === 'custom'
                    ? '存储: 自定义目录'
                    : '存储: 工作区'}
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

          {versionInfo?.hasUpdate && (
            <button
              type="button"
              className="status-chip clickable update-chip"
              {...bindTip(
                `发现插件新版本 v${versionInfo.latestVersion}`,
                `当前版本 v${versionInfo.currentVersion}，点击查看两步升级指南`,
              )}
              onClick={() => setUpdateModalOpen(true)}
            >
              <ArrowUpCircle size={12} color="#34d399" />
              <span className="status-chip-text">
                {isCompactBar ? `v${versionInfo.latestVersion}` : `发现新版 v${versionInfo.latestVersion}`}
              </span>
            </button>
          )}
        </div>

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
            {...bindTip('一键整理排版', '按连线拓扑顺序与网格间距自动重排全部卡片，消除重叠')}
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
            onClick={() => void refreshStatusAndModels()}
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
            <h2>LYRouter 多模态连线画布</h2>
            <p>
              <strong>单独生成</strong>：直接在下方输入提示词（可点 <code>✨ AI 提示词润色</code>）点{' '}
              <strong>(↑)</strong> 即可生图或生视频；双击空白处可指哪建哪。
              <br />
              <strong>连线引用</strong>：按住任意图片右侧 <strong>(+)</strong> 往空白处或已有节点一拖，即可连线作为改图/视频参考图！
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
          onNodesChange={onNodesChange}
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
          connectedRefs={connectedRefs}
          standaloneKind={standaloneKind}
          onChangeStandaloneKind={setStandaloneKind}
          onDeselectNode={() => focusNodeInDock(undefined)}
          models={models}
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
            setDockModelOverride(id)
            setModelByCategory(prev => ({ ...prev, [effectiveCategory]: id }))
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
              void api.patchNode(inspectorNode.id, { model: id, params: nextParams })
            }
          }}
          prompt={prompt}
          onChangePrompt={text => {
            latestPromptRef.current = text
            setPrompt(text)
            if (inspectorNodeRef.current) {
              nodePromptByIdRef.current.set(inspectorNodeRef.current.id, text)
            }
          }}
          paramValues={paramValues}
          onChangeParam={(key, val) => {
            setParamValues(prev => {
              const next = { ...prev, [key]: val }
              if (inspectorNode && !isLockedGeneratedNode) {
                void api.patchNode(inspectorNode.id, { params: next })
              }
              return next
            })
          }}
          onBatchChangeParams={patch => {
            setParamValues(prev => {
              const next = { ...prev, ...patch }
              if (inspectorNode && !isLockedGeneratedNode) {
                void api.patchNode(inspectorNode.id, { params: next })
              }
              return next
            })
          }}
          rawExtraJson={rawExtraJson}
          onChangeRawExtraJson={setRawExtraJson}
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
                  focusAndFrameSubmittedNode(
                    res.node,
                    nextConnect.map(c => c.sourceNodeId),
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
                void api.patchNode(inspectorNode.id, { prompt: nextPrompt })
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
                  focusAndFrameSubmittedNode(
                    res.node,
                    nextConnect.map(c => c.sourceNodeId),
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
                void api.patchNode(inspectorNode.id, { prompt: nextPrompt })
              }
            }
            void api.deleteEdge(edgeId)
          }}
          onConnectCanvasImage={(src, mentionInsertion) =>
            handleConnectCanvasImageToDock(src, mentionInsertion)
          }
          onUploadLocalReference={handleUploadLocalToDock}
          onEnhancePrompt={handleEnhancePrompt}
          enhancing={enhancing}
          previousPrompt={previousPrompt}
          onUndoEnhance={() => {
            if (previousPrompt !== undefined) {
              setPrompt(previousPrompt)
              if (inspectorNode && !isLockedGeneratedNode) {
                void api.patchNode(inspectorNode.id, { prompt: previousPrompt })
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
          initialIndex={lightboxState.index}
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

      {consentPlan && !hostModalOpen && (
        <HostConsentModal
          plan={consentPlan}
          onApprove={async planId => {
            const targetNodeId = consentPlan.nodeId
            await api.submitNodeHostDecision(targetNodeId, { planId, decision: 'approve' })
            setConsentPlan(null)
            showToast('已确认本次上传至 tmpfiles.org，正在继续执行任务')
          }}
          onCancel={async () => {
            const targetNodeId = consentPlan.nodeId
            const targetPlanId = consentPlan.planId
            try {
              const res = await api.submitNodeHostDecision(targetNodeId, {
                planId: targetPlanId,
                decision: 'cancel',
              })
              if (res?.ok === true && res?.cancelled === true) {
                setConsentPlan(null)
                showToast('已取消本次上传计划，本次计划未向第三方发送任何文件')
              } else {
                setConsentPlan(null)
                showToast('无法确认本次取消结果，请刷新任务状态')
              }
            } catch (err) {
              const httpStatus =
                err && typeof err === 'object' && 'status' in err
                  ? Number((err as { status?: unknown }).status)
                  : undefined
              if (httpStatus === 409) {
                setConsentPlan(null)
                showToast('上传计划已过期或已处理，请查看任务状态')
                try {
                  const board = await api.getBoard()
                  if (typeof setRfNodes === 'function' && typeof toFlowNode === 'function') {
                    setRfNodes(board.nodes.map(n => toFlowNode(n)))
                  }
                  if (typeof setEdgeRecords === 'function') {
                    setEdgeRecords(board.edges)
                  }
                  if (typeof setRfEdges === 'function' && typeof toFlowEdge === 'function') {
                    setRfEdges(board.edges.map(toFlowEdge))
                  }
                } catch {
                  // Ignore refresh error; SSE will reconcile board state.
                }
                await api.getNodeHostPlan(targetNodeId).catch(() => undefined)
              } else {
                showToast('无法确认取消结果，请刷新任务状态或重试')
              }
            }
          }}
          onSwitchOwnStorage={async () => {
            const targetNodeId = consentPlan.nodeId
            const targetPlanId = consentPlan.planId
            const fileNames = consentPlan.files.map(f => f.fileName)
            try {
              const res = await api.submitNodeHostDecision(targetNodeId, {
                planId: targetPlanId,
                decision: 'cancel',
              })
              setConsentPlan(null)
              setHostModalLocalPaths(fileNames)
              setHostModalOpen(true)
              if (!(res?.ok === true && res?.cancelled === true)) {
                showToast('无法确认旧上传计划是否已取消，请查看任务状态')
              }
            } catch (err) {
              const httpStatus =
                err && typeof err === 'object' && 'status' in err
                  ? Number((err as { status?: unknown }).status)
                  : undefined
              setConsentPlan(null)
              setHostModalLocalPaths(fileNames)
              setHostModalOpen(true)
              if (httpStatus === 409) {
                showToast('旧上传计划已过期或已处理，请查看任务状态后再配置自有存储')
              } else {
                showToast('无法确认旧上传计划取消结果，请刷新任务状态')
              }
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
              setActiveNodeId(undefined)
              await api.clearBoard()
              showToast('已清空画布视图（本地磁盘文件均已保留）')
            } else {
              if (activeNodeId === modal.node.id) setActiveNodeId(undefined)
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
                  if (activeNodeId === targetNode.id) setActiveNodeId(undefined)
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

      {updateModalOpen && versionInfo && (
        <div className="modal-backdrop" onClick={() => setUpdateModalOpen(false)}>
          <div className="modal-card" style={{ width: 'min(460px, 100%)' }} onClick={e => e.stopPropagation()}>
            <div className="modal-title">
              <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <ArrowUpCircle size={17} color="#34d399" />
                发现插件新版本 v{versionInfo.latestVersion}
              </span>
              <button type="button" className="mini-btn" onClick={() => setUpdateModalOpen(false)}>
                <X size={13} />
              </button>
            </div>
            <div style={{ fontSize: 12.5, lineHeight: 1.65, color: '#cbd5e1' }}>
              当前运行版本为 <code>v{versionInfo.currentVersion}</code>，最新官方版本为{' '}
              <code>v{versionInfo.latestVersion}</code>。由于 DeepSeek Harness 第三方插件需通过「卸载再重装」完成更新，请按以下步骤操作（<strong>本地已生成的图片/视频及画布排版记录不会丢失</strong>）：
            </div>
            <ol className="onboarding-steps" style={{ margin: '6px 0' }}>
              <li>打开 DeepSeek Harness 左侧 <strong>「插件」</strong> 页面，找到并卸载旧版 <code>dsh-plugin-lyrouter-media</code>；</li>
              <li>点击右上角 <strong>「+ 添加插件」</strong>（安装源保持默认的「中国大陆镜像源」）；</li>
              <li>
                输入包名{' '}
                <button
                  type="button"
                  className="onboarding-copy-pill"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText('dsh-plugin-lyrouter-media')
                      showToast('已复制插件包名 dsh-plugin-lyrouter-media')
                    } catch {
                      window.prompt('复制插件包名:', 'dsh-plugin-lyrouter-media')
                    }
                  }}
                >
                  <code>dsh-plugin-lyrouter-media</code>
                  <Copy size={11} />
                </button>{' '}
                并点击安装即可。
              </li>
            </ol>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
              <button
                type="button"
                className="icon-btn primary"
                onClick={() => setUpdateModalOpen(false)}
              >
                我知道了
              </button>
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
