import { describeStudioError, type StudioProblem } from '../../src/studio-error.js'
import type {
  CanvasBoardSnapshot,
  PromptEnhancePreset,
  CanvasEdgeData,
  CanvasEdgeRole,
  CanvasNodeData,
  ChatModelItem,
  HostProbeResult,
  ModelParamProfile,
  StorageStatusSnapshot,
  StudioStatusResponse,
} from './types.js'

const BASE = '/api/lyrouter-media'
const sessionId = typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('sessionId')

export function mediaFileUrl(filePath?: string): string {
  if (!filePath) return ''
  if (
    filePath.startsWith('http://') ||
    filePath.startsWith('https://') ||
    filePath.startsWith('data:')
  ) {
    return filePath
  }
  return `${BASE}/files?path=${encodeURIComponent(filePath)}`
}

export interface PluginVersionInfo {
  currentVersion: string
  latestVersion?: string
  hasUpdate: boolean
  state: 'update' | 'latest' | 'unavailable'
  registry?: string
  mirrorLagging?: boolean
  lastSuccessAt?: number
  retryAfterMs: number
}

export class ApiRequestError extends Error {
  readonly status: number

  readonly details?: string

  constructor(problem: StudioProblem, status: number) {
    super(problem.message)
    this.details = problem.details
    this.name = 'ApiRequestError'
    this.status = status
  }
}

async function jsonRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const context = {
    host: path.startsWith('/image-host'),
    generation: path.startsWith('/tasks/') || path.endsWith('/run'),
  }
  let res: Response
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(sessionId ? { 'X-LYRouter-Session': sessionId } : {}),
        ...(init?.headers ?? {}),
      },
    })
  } catch (err) {
    throw new ApiRequestError(describeStudioError(err, context), 0)
  }
  const data: unknown = await res.json().catch(() => null)
  if (!res.ok || data == null) {
    throw new ApiRequestError(
      describeStudioError(data, { ...context, status: res.ok ? undefined : res.status }),
      res.status,
    )
  }
  return data as T
}

export const api = {
  getStatus: () => jsonRequest<StudioStatusResponse>('/status'),
  saveCredential: (apiKey: string) =>
    jsonRequest<{ ok: boolean; credential: StudioStatusResponse['credential'] }>('/credential', {
      method: 'POST',
      body: JSON.stringify({ apiKey }),
    }),
  getStorage: () => jsonRequest<StorageStatusSnapshot>('/storage'),
  saveStorage: (payload: {
    mode?: 'workspace' | 'custom'
    customDir?: string
    workspaceSubDir?: string
    separateByType?: boolean
  }) =>
    jsonRequest<{ ok: boolean; storage: StorageStatusSnapshot }>('/storage', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  pickStorageFolder: () =>
    jsonRequest<{ ok: boolean; cancelled: boolean; path?: string; unsupported?: boolean }>(
      '/storage/pick-folder',
      { method: 'POST', body: JSON.stringify({}) },
    ),
  revealStorageFolder: (dir?: string) =>
    jsonRequest<{ ok: boolean; dir: string }>('/storage/reveal', {
      method: 'POST',
      body: JSON.stringify(dir ? { dir } : {}),
    }),
  checkPluginVersion: (force = false) =>
    jsonRequest<PluginVersionInfo>(`/version-check?force=${force}`),
  getModels: (force = false) => jsonRequest<{ count: number; models: ModelParamProfile[] }>(force ? '/models?force=true' : '/models'),
  getChatModels: () => jsonRequest<{ count: number; models: ChatModelItem[] }>('/chat-models'),
  getBoard: () => jsonRequest<CanvasBoardSnapshot>('/board'),

  savePositions: (positions: Record<string, { x: number; y: number }>) =>
    jsonRequest<{ ok: boolean }>('/board/positions', {
      method: 'PATCH',
      body: JSON.stringify({ positions }),
    }),

  relayoutBoard: () =>
    jsonRequest<{ ok: boolean; board: CanvasBoardSnapshot }>('/board/relayout', {
      method: 'POST',
    }),

  clearBoard: () => jsonRequest<{ ok: boolean }>('/board', { method: 'DELETE' }),

  createDraftNode: (payload: {
    kind: 'image' | 'video'
    position?: { x: number; y: number }
    prompt?: string
    model?: string
    params?: Record<string, unknown>
    connectFrom?: Array<{
      edgeId?: string
      sourceNodeId: string
      role?: CanvasEdgeRole
      label?: string
      sourceIndex?: number
    }>
  }) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData; edges: CanvasEdgeData[] }>('/nodes/draft', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  patchNode: (
    nodeId: string,
    payload: {
      prompt?: string
      model?: string
      params?: Record<string, unknown>
      selectedIndex?: number
    },
  ) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>(`/nodes/${encodeURIComponent(nodeId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  convertVideoFrames: (nodeId: string, expected: [string, CanvasEdgeRole, number][], extra: Record<string, unknown>) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData; edges: CanvasEdgeData[] }>(
      `/nodes/${encodeURIComponent(nodeId)}/reference-images`, {
        method: 'POST', body: JSON.stringify({ expected, extra }),
      }),

  runNode: (
    nodeId: string,
    payload: {
      prompt?: string
      model?: string
      params?: Record<string, unknown>
      extraParams?: Record<string, unknown>
      referenceAudioPath?: string
    },
  ) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>(`/nodes/${encodeURIComponent(nodeId)}/run`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteNode: (nodeId: string, deleteFiles = false) =>
    jsonRequest<{
      ok: boolean
      deleted: boolean
      deletedFiles: string[]
      preservedFiles: string[]
    }>(`/nodes/${encodeURIComponent(nodeId)}${deleteFiles ? '?deleteFiles=true' : ''}`, {
      method: 'DELETE',
    }),

  retryVideoDownload: (nodeId: string) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>(
      `/nodes/${encodeURIComponent(nodeId)}/retry-download`,
      { method: 'POST', body: JSON.stringify({}) },
    ),

  cancelNode: (nodeId: string) =>
    jsonRequest<{ ok: boolean }>(`/nodes/${encodeURIComponent(nodeId)}/cancel`, {
      method: 'POST',
    }),

  connectBatch: (target: string, inputs: { sourceNodeId: string; sourceIndex?: number }[]) =>
    jsonRequest<{ ok: boolean; edges: CanvasEdgeData[]; node: CanvasNodeData }>('/edges/batch', {
      method: 'POST', body: JSON.stringify({ target, inputs }),
    }),

  connectEdge: (payload: {
    preserveSlot?: boolean
    source: string
    target: string
    role?: CanvasEdgeRole
    sourceIndex?: number
  }) =>
    jsonRequest<{ ok: boolean; edge: CanvasEdgeData; node: CanvasNodeData }>('/edges', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateEdgeRole: (edgeId: string, role: CanvasEdgeRole) =>
    jsonRequest<{ ok: boolean; edge: CanvasEdgeData }>(`/edges/${encodeURIComponent(edgeId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ role }),
    }),

  deleteEdge: (edgeId: string) =>
    jsonRequest<{ ok: boolean }>(`/edges/${encodeURIComponent(edgeId)}`, {
      method: 'DELETE',
    }),

  enhancePrompt: (payload: {
    prompt: string
    mode: 'image' | 'edit' | 'video'
    preset?: PromptEnhancePreset
    targetModel?: string
    aspectRatio?: string
    size?: string
    transparentBackground?: boolean
    generateAudio?: boolean
    referenceNodeIds?: string[]
    referencePaths?: string[]
    referenceDescriptors?: Array<{
      nodeId?: string
      path?: string
      dataUri?: string
      tag?: string
      roleLabel?: string
      kind?: 'image' | 'video-frame'
    }>
    chatModel?: string
  }) =>
    jsonRequest<{
      ok: boolean
      enhancedPrompt: string
      modelUsed: string
      usedVision: boolean
      intentLabel?: string
    }>('/prompt/enhance', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uploadLocalFile: (file: File) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>(`/upload-binary?fileName=${encodeURIComponent(file.name)}`, {
      method: 'POST', headers: { 'Content-Type': file.type || ({
        mp3: 'audio/mpeg', wav: 'audio/wav', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', png: 'image/png',
        jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
      } as Record<string, string>)[file.name.split('.').pop()?.toLowerCase() ?? ''] || 'application/octet-stream' }, body: file,
    }),

  uploadMedia: (payload: {
    dataUri: string
    fileName?: string
    label?: string
    source?: 'upload' | 'frame-capture'
    sourceNodeId?: string
    edgeLabel?: string
  }) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>('/upload', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  saveImageHost: (payload: Record<string, unknown>) =>
    jsonRequest<{ ok: boolean; imageHost: StudioStatusResponse['imageHost'] }>('/image-host', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  testImageHost: (payload: Record<string, unknown>) =>
    jsonRequest<{ ok: boolean; probe: HostProbeResult }>(
      '/image-host/test',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  submitImageTask: (payload: {
    prompt: string
    model: string
    position?: { x: number; y: number }
    params: Record<string, unknown>
    extraParams?: Record<string, unknown>
  }) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>('/tasks/image', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  submitVideoTask: (payload: {
    prompt: string
    model: string
    referenceAudioPath?: string
    parentLinks?: Array<{ nodeId: string; label?: string; role?: CanvasEdgeRole }>
    params: Record<string, unknown>
    extraParams?: Record<string, unknown>
    allowExplicitFreeTemp?: boolean
  }) =>
    jsonRequest<{ ok: boolean; node: CanvasNodeData }>('/tasks/video', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
}

export type StudioSseEvent =
  | { type: 'board:sync'; board: CanvasBoardSnapshot }
  | { type: 'board:warning'; message: string }
  | { type: 'node:upsert'; node: CanvasNodeData }
  | { type: 'node:delete'; nodeId: string }
  | { type: 'edge:upsert'; edge: CanvasEdgeData }
  | { type: 'edge:delete'; edgeId: string }
  | { type: 'image-host:updated' }

export function subscribeBoardEvents(onEvent: (ev: StudioSseEvent) => void): () => void {
  const es = new EventSource(`${BASE}/events`)
  es.onmessage = event => {
    try {
      const parsed = JSON.parse(event.data) as StudioSseEvent
      onEvent(parsed)
    } catch {
      // Ignore keepalive.
    }
  }
  return () => es.close()
}
