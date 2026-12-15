import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { basename, extname, isAbsolute, join, normalize, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  describeLyRouterCredentialStatus,
  resolveLyRouterEndpoint,
  saveLyRouterApiKey,
} from '../auth.js'
import {
  EDGE_ROLE_LABELS,
  type CanvasEdge,
  type CanvasEdgeRole,
  type CanvasNode,
  type CanvasStore,
} from '../canvas-store.js'
import {
  LYROUTER_PLUGIN_VERSION,
  LyRouterClient,
  VideoDownloadError,
  VideoTaskTerminalError,
} from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import {
  defaultHostConsentManager,
  describeImageHostStatus,
  HostAdapterError,
  HostConsentManager,
  ImageHostConsentRequiredError,
  ImageHostRequiredError,
  loadEffectiveImageHostState,
  redactSensitiveUrls,
  saveImageHostConfig,
  testImageHostConnectivity,
  type ApprovedUploadGrant,
} from '../image-host.js'
import {
  enrichUpstreamReferenceError,
  LyRouterApiError,
  prepareImageEditGroup,
  prepareVideoReferences,
  ReferenceContractError,
  shouldRetryWithImageHostOnUpstreamError,
} from '../reference-contract.js'
import {
  inferExtensionFromMime,
  prepareOutputFilePath,
  resolveImageReference,
  saveBufferToFile,
} from '../storage.js'
import {
  describeStorageStatus,
  openUrlInSystemBrowser,
  pickLocalFolderDialog,
  resolveEffectiveMediaSaveTarget,
  revealDirectoryInOs,
  saveMediaStorageSettings,
} from '../storage-config.js'

const PREFIX = '/api/lyrouter-media'
const PLUGIN_PACKAGE_NAME = 'dsh-plugin-lyrouter-media'
const PLUGIN_VERSION = LYROUTER_PLUGIN_VERSION

interface VersionCheckCache {
  expiresAt: number
  payload: {
    currentVersion: string
    latestVersion: string
    hasUpdate: boolean
    registry?: string
  }
}

let VERSION_CHECK_CACHE: VersionCheckCache | undefined

function compareSemver(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('-')[0]!
      .split('.')
      .map(n => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

async function checkPluginLatestVersion(): Promise<VersionCheckCache['payload']> {
  if (VERSION_CHECK_CACHE && VERSION_CHECK_CACHE.expiresAt > Date.now()) {
    return VERSION_CHECK_CACHE.payload
  }

  const registries = [
    { name: 'npmmirror', url: `https://registry.npmmirror.com/${PLUGIN_PACKAGE_NAME}/latest` },
    { name: 'npmjs', url: `https://registry.npmjs.org/${PLUGIN_PACKAGE_NAME}/latest` },
  ]

  let latestVersion = PLUGIN_VERSION
  let matchedRegistry: string | undefined

  for (const reg of registries) {
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 3500)
      try {
        const res = await fetch(reg.url, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        if (res.ok) {
          const data = (await res.json()) as { version?: string }
          if (typeof data.version === 'string' && data.version.trim()) {
            latestVersion = data.version.trim()
            matchedRegistry = reg.name
            break
          }
        }
      } finally {
        clearTimeout(timer)
      }
    } catch {
      // Offline or not yet published on this registry; fall through silently.
    }
  }

  const payload = {
    currentVersion: PLUGIN_VERSION,
    latestVersion,
    hasUpdate: compareSemver(latestVersion, PLUGIN_VERSION) > 0,
    ...(matchedRegistry ? { registry: matchedRegistry } : {}),
  }
  VERSION_CHECK_CACHE = {
    expiresAt: Date.now() + 6 * 60 * 60 * 1000,
    payload,
  }
  return payload
}

const VALID_EDGE_ROLES = new Set<CanvasEdgeRole>([
  'edit_source',
  'edit_extra',
  'mask',
  'first_frame',
  'last_frame',
  'reference_image',
  'input_reference',
  'video_reference',
])

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

function getStudioDistDir(): string {
  const here = fileURLToPath(new URL('.', import.meta.url))
  return resolve(here, '..', 'studio')
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes = 32 * 1024 * 1024,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      throw new Error(`请求体超过最大限制 (${Math.round(maxBytes / (1024 * 1024))} MB)。`)
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text) as Record<string, unknown>
}

function isInsideDirectory(rootDir: string, candidatePath: string): boolean {
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

async function serveMediaFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  store: CanvasStore,
  defaultOutputDir: string,
  requestedPath: string,
): Promise<void> {
  if (!requestedPath || requestedPath.includes('\0')) {
    sendJson(res, 400, { error: 'Invalid file path' })
    return
  }
  await store.ensureLoaded()
  const workspaceDir = store.getWorkspaceDir()
  const absPath = isAbsolute(requestedPath)
    ? normalize(requestedPath)
    : resolve(workspaceDir, requestedPath)

  const storageStatus = await describeStorageStatus(workspaceDir, defaultOutputDir)
  const allowedRoots = [
    workspaceDir,
    storageStatus.effectiveDir,
    ...(storageStatus.customDir ? [storageStatus.customDir] : []),
  ]
  const isAllowed =
    allowedRoots.some(root => isInsideDirectory(root, absPath)) ||
    store.hasRegisteredFilePath(absPath)

  if (!isAllowed) {
    sendJson(res, 403, { error: 'Access denied: file outside allowed media directories' })
    return
  }

  let info
  try {
    info = await stat(absPath)
  } catch {
    sendJson(res, 404, { error: 'File not found' })
    return
  }
  if (!info.isFile()) {
    sendJson(res, 404, { error: 'Not a file' })
    return
  }

  const ext = extname(absPath).toLowerCase()
  const contentType = CONTENT_TYPES[ext] ?? 'application/octet-stream'
  const totalSize = info.size
  const rangeHeader = req.headers.range

  if (totalSize === 0) {
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': '0',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
    })
    res.end()
    return
  }

  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
    const rawStart = match?.[1] ?? ''
    const rawEnd = match?.[2] ?? ''
    if (!match || (!rawStart && !rawEnd)) {
      res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
      res.end()
      return
    }

    let start: number
    let end: number

    if (!rawStart && rawEnd) {
      // RFC 9110 §14.1.2 suffix-byte-range-spec (`bytes=-N`): last N bytes
      const suffixLen = Number(rawEnd)
      if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
        res.end()
        return
      }
      start = Math.max(0, totalSize - suffixLen)
      end = totalSize - 1
    } else {
      const parsedStart = Number(rawStart)
      if (!Number.isSafeInteger(parsedStart) || parsedStart < 0 || parsedStart >= totalSize) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
        res.end()
        return
      }
      start = parsedStart
      if (rawEnd) {
        const parsedEnd = Number(rawEnd)
        if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` })
          res.end()
          return
        }
        end = Math.min(parsedEnd, totalSize - 1)
      } else {
        end = totalSize - 1
      }
    }

    const chunkLength = end - start + 1
    res.writeHead(206, {
      'Content-Type': contentType,
      'Content-Length': String(chunkLength),
      'Content-Range': `bytes ${start}-${end}/${totalSize}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
    })
    createReadStream(absPath, { start, end }).pipe(res)
    return
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(totalSize),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
  })
  createReadStream(absPath).pipe(res)
}

async function serveStudioAsset(res: ServerResponse, subPath: string): Promise<void> {
  const studioDir = getStudioDistDir()
  const cleanSub = subPath.replace(/^\/+/, '') || 'index.html'
  const candidate = resolve(studioDir, cleanSub)
  if (!isInsideDirectory(studioDir, candidate) && candidate !== resolve(studioDir, 'index.html')) {
    sendJson(res, 403, { error: 'Forbidden' })
    return
  }

  let fileToServe = candidate
  try {
    const info = await stat(fileToServe)
    if (!info.isFile()) fileToServe = join(studioDir, 'index.html')
  } catch {
    fileToServe = join(studioDir, 'index.html')
  }

  try {
    const data = await readFile(fileToServe)
    const ext = extname(fileToServe).toLowerCase()
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    })
    res.end(data)
  } catch {
    res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('LYRouter Studio frontend assets not built yet. Run `npm run build`.')
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

function asBoolean(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined
}

function asEdgeRole(v: unknown): CanvasEdgeRole | undefined {
  return typeof v === 'string' && VALID_EDGE_ROLES.has(v as CanvasEdgeRole)
    ? (v as CanvasEdgeRole)
    : undefined
}

/**
 * Executes an existing CanvasNode in-place based on its incoming graph edges!
 * - Image node with 0 incoming image edges -> Standalone Text-to-Image (`/v1/images/generations`, supports 2x2 grid `filePaths[]`)
 * - Image node with 1+ incoming image edges -> Reference Image Edit/Blend (`/v1/images/edits`)
 * - Video node -> Video Generation (`/v1/videos`) mapping incoming edges by role (`first_frame`, `last_frame`, `reference_image`, `input_reference`)
 */
async function executeCanvasVideoDownloadOnly(options: {
  ctx: Context
  config: LyRouterMediaConfig
  store: CanvasStore
  nodeId: string
  taskId: string
  priorErrorCode?: CanvasNode['errorCode']
}): Promise<void> {
  const { ctx, config, store, nodeId, taskId, priorErrorCode } = options
  const node = store.getNode(nodeId)
  if (!node) return

  store.cancelNodeTask(nodeId)
  const controller = new AbortController()
  store.registerTaskController(nodeId, controller)

  await store.patchNode(nodeId, {
    status: 'running',
    error: undefined,
    errorCode: undefined,
    pendingHostPlanId: undefined,
    missingHostLocalPaths: undefined,
    taskId,
  })

  const startedAt = Date.now()
  try {
    const endpoint = await resolveLyRouterEndpoint(ctx)
    const workspaceDir = store.getWorkspaceDir()
    const saveTarget = await resolveEffectiveMediaSaveTarget({
      sessionWorkspaceDir: workspaceDir,
      defaultOutputDir: config.outputDir,
      mediaKind: 'video',
    })
    const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas' })
    const finished = await client.waitForVideoAndDownload({
      taskId,
      workspaceDir,
      outputDir: saveTarget.effectiveDir,
      onProgress: state => {
        void store.patchNode(nodeId, {
          status: 'running',
          progress: state.progress,
        })
      },
      signal: controller.signal,
    })

    await store.patchNode(nodeId, {
      status: 'completed',
      taskId,
      filePaths: [finished.filePath],
      selectedIndex: 0,
      byteSize: finished.byteSize,
      elapsedMs: Date.now() - startedAt,
      error: undefined,
      errorCode: undefined,
    })
  } catch (err) {
    const isTerminalTaskFailure =
      controller.signal.aborted ||
      err instanceof VideoTaskTerminalError ||
      (err instanceof LyRouterApiError && (err.status === 404 || err.status === 410))

    if (err instanceof VideoDownloadError) {
      await store.patchNode(nodeId, {
        status: 'failed',
        taskId: err.taskId,
        error: redactSensitiveUrls(err.message),
        errorCode: 'VIDEO_DOWNLOAD_FAILED',
      })
    } else if (!isTerminalTaskFailure) {
      // Transient query/network/5xx errors (e.g. HTTP 503) during retry-download keep recovery available:
      // preserve `VIDEO_DOWNLOAD_FAILED` ONLY if remote completion was already known prior to this retry;
      // otherwise use `VIDEO_POLL_FAILED` so we never prematurely claim the video has finished generating!
      await store.patchNode(nodeId, {
        status: 'failed',
        taskId,
        error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
        errorCode:
          priorErrorCode === 'VIDEO_DOWNLOAD_FAILED'
            ? 'VIDEO_DOWNLOAD_FAILED'
            : 'VIDEO_POLL_FAILED',
      })
    } else {
      await store.patchNode(nodeId, {
        status: 'failed',
        taskId,
        error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
        errorCode: 'GENERIC',
      })
    }
  } finally {
    store.clearTaskController(nodeId)
  }
}

interface ResolvedCanvasInputEntry {
  sourceId: string
  sourceIndex: number
  role: CanvasEdgeRole
  filePath: string
}

interface ResolvedCanvasTaskInputs {
  node: CanvasNode
  workspaceDir: string
  kind: CanvasNode['kind']
  model: string
  inputCount: number
  hasMissingLocalFile: boolean
  taskInputSignature: string
  imageConnectedInputs?: ResolvedCanvasInputEntry[]
  videoInputs?: {
    firstFramePaths: string[]
    lastFramePaths: string[]
    referenceImagePaths: string[]
    inputReferencePaths: string[]
    referenceAudioPath?: string
  }
}

async function digestCanvasInputRef(
  workspaceDir: string,
  rawRef: string,
): Promise<{ ok: boolean; sig: string }> {
  const trimmed = rawRef.trim()
  if (/^(https?:\/\/|data:|asset:\/\/)/i.test(trimmed)) {
    const hash = createHash('sha256').update(trimmed).digest('hex')
    return { ok: true, sig: `uri:${hash}` }
  }
  const absPath = isAbsolute(trimmed) ? trimmed : resolve(workspaceDir, trimmed)
  try {
    const bytes = await readFile(absPath)
    const sha = createHash('sha256').update(bytes).digest('hex')
    return { ok: true, sig: `file:${absPath}:${bytes.byteLength}:${sha}` }
  } catch {
    return { ok: false, sig: `missing:${absPath}` }
  }
}

async function resolveCanvasNodeTaskInputs(
  store: CanvasStore,
  config: LyRouterMediaConfig,
  nodeId: string,
  extraReferenceAudioUrl?: string,
): Promise<ResolvedCanvasTaskInputs | undefined> {
  const node = store.getNode(nodeId)
  if (!node) return undefined

  const workspaceDir = store.getWorkspaceDir()
  const incomingEdges = store.getIncomingEdges(nodeId)
  const params = node.params ?? {}

  if (node.kind === 'image') {
    const connectedInputs: ResolvedCanvasInputEntry[] = []
    for (const edge of incomingEdges) {
      const srcNode = store.getNode(edge.source)
      const srcFile = store.resolveNodeOutputFile(edge.source, edge.sourceIndex)
      if (srcFile) {
        connectedInputs.push({
          sourceId: edge.source,
          sourceIndex: edge.sourceIndex ?? srcNode?.selectedIndex ?? 0,
          role: edge.role ?? 'edit_source',
          filePath: srcFile,
        })
      }
    }
    const fallbackImagePath = asString(params._imagePath)
    if (connectedInputs.length === 0 && fallbackImagePath) {
      connectedInputs.push({
        sourceId: 'param:_imagePath',
        sourceIndex: 0,
        role: 'edit_source',
        filePath: fallbackImagePath,
      })
    }

    const model =
      connectedInputs.length > 0
        ? node.model || config.defaultEditModel
        : node.model || config.defaultImageModel

    const slotSignatures = await Promise.all(
      connectedInputs.map(async (item, idx) => {
        const digest = await digestCanvasInputRef(workspaceDir, item.filePath)
        return {
          idx,
          sourceId: item.sourceId,
          sourceIndex: item.sourceIndex,
          role: item.role,
          ok: digest.ok,
          sig: digest.sig,
        }
      }),
    )
    const hasMissingLocalFile = slotSignatures.some(s => !s.ok)
    const taskInputSignature = createHash('sha256')
      .update(
        JSON.stringify({
          workspaceDir,
          nodeId,
          kind: 'image',
          model,
          prompt: node.prompt,
          slots: slotSignatures,
        }),
      )
      .digest('hex')

    return {
      node,
      workspaceDir,
      kind: 'image',
      model,
      inputCount: connectedInputs.length,
      hasMissingLocalFile,
      taskInputSignature,
      imageConnectedInputs: connectedInputs,
    }
  }

  const targetVideoModel = node.model || config.defaultVideoModel
  const firstFramePaths: string[] = []
  const lastFramePaths: string[] = []
  const referenceImagePaths: string[] = []
  const inputReferencePaths: string[] = []
  const orderedSlots: Array<{
    bucket: string
    sourceId: string
    sourceIndex: number
    role: string
    filePath: string
  }> = []

  const paramFirst = asString(params._firstFramePath)
  if (paramFirst) {
    firstFramePaths.push(paramFirst)
    orderedSlots.push({
      bucket: 'first_frame',
      sourceId: 'param:_firstFramePath',
      sourceIndex: 0,
      role: 'first_frame',
      filePath: paramFirst,
    })
  }
  const paramLast = asString(params._lastFramePath)
  if (paramLast) {
    lastFramePaths.push(paramLast)
    orderedSlots.push({
      bucket: 'last_frame',
      sourceId: 'param:_lastFramePath',
      sourceIndex: 0,
      role: 'last_frame',
      filePath: paramLast,
    })
  }
  if (Array.isArray(params._referenceImagePaths)) {
    for (let i = 0; i < params._referenceImagePaths.length; i++) {
      const item = params._referenceImagePaths[i]
      if (typeof item === 'string' && item.trim()) {
        const trimmed = item.trim()
        referenceImagePaths.push(trimmed)
        orderedSlots.push({
          bucket: 'reference_image',
          sourceId: `param:_referenceImagePaths:${i}`,
          sourceIndex: i,
          role: 'reference_image',
          filePath: trimmed,
        })
      }
    }
  } else if (asString(params._referenceImagePath)) {
    const p = asString(params._referenceImagePath)!
    referenceImagePaths.push(p)
    orderedSlots.push({
      bucket: 'reference_image',
      sourceId: 'param:_referenceImagePath',
      sourceIndex: 0,
      role: 'reference_image',
      filePath: p,
    })
  }
  const singleInputRef = asString(params._inputReferencePath)
  if (singleInputRef) {
    inputReferencePaths.push(singleInputRef)
    orderedSlots.push({
      bucket: 'input_reference',
      sourceId: 'param:_inputReferencePath',
      sourceIndex: 0,
      role: 'input_reference',
      filePath: singleInputRef,
    })
  }
  const referenceAudioPath = extraReferenceAudioUrl || asString(params.reference_audio)
  if (referenceAudioPath) {
    orderedSlots.push({
      bucket: 'reference_audio',
      sourceId: extraReferenceAudioUrl ? 'param:extraReferenceAudioUrl' : 'param:reference_audio',
      sourceIndex: 0,
      role: 'reference_audio',
      filePath: referenceAudioPath,
    })
  }

  for (const edge of incomingEdges) {
    const srcNode = store.getNode(edge.source)
    const srcFile = store.resolveNodeOutputFile(edge.source, edge.sourceIndex)
    if (!srcFile) continue
    const sourceIndex = edge.sourceIndex ?? srcNode?.selectedIndex ?? 0
    if (
      edge.role === 'video_reference' ||
      edge.role === 'input_reference' ||
      srcNode?.kind === 'video'
    ) {
      inputReferencePaths.push(srcFile)
      orderedSlots.push({
        bucket: 'input_reference',
        sourceId: edge.source,
        sourceIndex,
        role: edge.role ?? 'input_reference',
        filePath: srcFile,
      })
    } else if (edge.role === 'last_frame') {
      lastFramePaths.push(srcFile)
      orderedSlots.push({
        bucket: 'last_frame',
        sourceId: edge.source,
        sourceIndex,
        role: 'last_frame',
        filePath: srcFile,
      })
    } else if (
      edge.role === 'reference_image' ||
      edge.role === 'edit_source' ||
      edge.role === 'edit_extra'
    ) {
      referenceImagePaths.push(srcFile)
      orderedSlots.push({
        bucket: 'reference_image',
        sourceId: edge.source,
        sourceIndex,
        role: edge.role,
        filePath: srcFile,
      })
    } else {
      firstFramePaths.push(srcFile)
      orderedSlots.push({
        bucket: 'first_frame',
        sourceId: edge.source,
        sourceIndex,
        role: edge.role ?? 'first_frame',
        filePath: srcFile,
      })
    }
  }

  const slotSignatures = await Promise.all(
    orderedSlots.map(async (item, idx) => {
      const digest = await digestCanvasInputRef(workspaceDir, item.filePath)
      return {
        idx,
        bucket: item.bucket,
        sourceId: item.sourceId,
        sourceIndex: item.sourceIndex,
        role: item.role,
        ok: digest.ok,
        sig: digest.sig,
      }
    }),
  )
  const hasMissingLocalFile = slotSignatures.some(s => !s.ok)
  const taskInputSignature = createHash('sha256')
    .update(
      JSON.stringify({
        workspaceDir,
        nodeId,
        kind: 'video',
        model: targetVideoModel,
        prompt: node.prompt,
        slots: slotSignatures,
      }),
    )
    .digest('hex')

  return {
    node,
    workspaceDir,
    kind: 'video',
    model: targetVideoModel,
    inputCount: orderedSlots.length,
    hasMissingLocalFile,
    taskInputSignature,
    videoInputs: {
      firstFramePaths,
      lastFramePaths,
      referenceImagePaths,
      inputReferencePaths,
      referenceAudioPath,
    },
  }
}

async function executeCanvasNodeGraphTask(options: {
  ctx: Context
  config: LyRouterMediaConfig
  store: CanvasStore
  nodeId: string
  consentManager: HostConsentManager
  overrideTargetProvider?: 'free-temp'
  approvedGrant?: ApprovedUploadGrant
  forceUploadAllLocals?: boolean
  extraReferenceAudioUrl?: string
}): Promise<void> {
  const {
    ctx,
    config,
    store,
    nodeId,
    consentManager,
    overrideTargetProvider,
    approvedGrant,
    forceUploadAllLocals,
    extraReferenceAudioUrl,
  } = options
  const initialNode = store.getNode(nodeId)
  if (!initialNode) return

  store.cancelNodeTask(nodeId)
  const controller = new AbortController()
  store.registerTaskController(nodeId, controller)

  const initialParams = initialNode.params ?? {}
  const requestedCount = initialNode.kind === 'image' ? (asNumber(initialParams.n) ?? 1) : 1

  if (initialNode.status !== 'running') {
    await store.patchNode(nodeId, {
      status: 'running',
      error: undefined,
      errorCode: undefined,
      missingHostLocalPaths: undefined,
      pendingHostPlanId: undefined,
      progress: undefined,
      requestedCount,
      createdAt: Date.now(),
    })
  }

  const startedAt = Date.now()
  let submittedVideoTaskId: string | undefined

  try {
    const endpoint = await resolveLyRouterEndpoint(ctx)
    const workspaceDir = store.getWorkspaceDir()
    const saveTarget = await resolveEffectiveMediaSaveTarget({
      sessionWorkspaceDir: workspaceDir,
      defaultOutputDir: config.outputDir,
      mediaKind: initialNode.kind,
    })

    // Resolve fresh node & graph inputs right before executing (prevents stale pre-await edge snapshots
    // and enforces Layer 2 approved-grant verification BEFORE zero-input fallback or any upload/model call).
    const taskSnapshot = await resolveCanvasNodeTaskInputs(
      store,
      config,
      nodeId,
      extraReferenceAudioUrl,
    )
    if (!taskSnapshot) return

    if (approvedGrant) {
      const inputMismatch =
        taskSnapshot.hasMissingLocalFile ||
        taskSnapshot.inputCount === 0 ||
        (approvedGrant.taskKind && taskSnapshot.kind !== approvedGrant.taskKind) ||
        (typeof approvedGrant.expectedInputCount === 'number' &&
          taskSnapshot.inputCount !== approvedGrant.expectedInputCount) ||
        (approvedGrant.taskInputSignature &&
          taskSnapshot.taskInputSignature !== approvedGrant.taskInputSignature)
      if (inputMismatch) {
        throw new ReferenceContractError(
          '参考素材已变化，本次上传授权已失效，已中止提交（未上传文件、未调用模型）。请检查连线并重新确认。',
        )
      }
    }

    const node = taskSnapshot.node
    const params = node.params ?? {}
    const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas' })

    if (node.kind === 'image') {
      const connectedInputs = taskSnapshot.imageConnectedInputs ?? []

      // Case A: Pure Standalone Text-to-Image (0 connected reference images, never entered when resuming an approvedGrant)
      if (connectedInputs.length === 0) {
        const result = await client.generateImage(
          {
            prompt: node.prompt,
            model: node.model || config.defaultImageModel,
            size: asString(params.size),
            aspectRatio: asString(params.aspect_ratio),
            quality: asString(params.quality),
            n: requestedCount,
            watermark: asBoolean(params.watermark),
            extraParams: params,
            outputDir: saveTarget.effectiveDir,
            workspaceDir,
          },
          controller.signal,
        )
        const primaryPath = result.filePaths[0]
        const primaryStat = primaryPath ? await stat(primaryPath).catch(() => undefined) : undefined
        await store.patchNode(nodeId, {
          status: 'completed',
          model: result.model,
          filePaths: result.filePaths,
          selectedIndex: 0,
          byteSize: primaryStat?.size,
          elapsedMs: result.elapsedMs,
        })
        return
      }

      // Case B: Connected Reference Images -> Reference Edit / Seedream Reference Generation
      // Do NOT silently swap unsupported models; validate capabilities & group transport pre-flight!
      const targetModel = node.model || config.defaultEditModel
      const allMedia = await client
        .listMediaModels('all', controller.signal)
        .catch(() => undefined)
      const modelMeta = allMedia?.find(m => m.id === targetModel)

      const maskEntries = connectedInputs.filter(x => x.role === 'mask')
      if (maskEntries.length > 1) {
        throw new ReferenceContractError(
          `图片编辑节点最多只能连接 1 张「重绘遮罩」(mask)，当前连接了 ${maskEntries.length} 张遮罩。`,
        )
      }
      const maskEntry = maskEntries[0]
      const nonMaskInputs = connectedInputs.filter(x => x.role !== 'mask')
      if (nonMaskInputs.length === 0) {
        throw new ReferenceContractError(
          '当前节点仅连接了遮罩 (mask)，缺少源参考图。请至少连接 1 张「源图」。',
        )
      }
      const sourceEntry =
        nonMaskInputs.find(x => x.role === 'edit_source') ?? nonMaskInputs[0]!
      const extraEntries = nonMaskInputs.filter(x => x !== sourceEntry)
      const orderedSourcePaths = [
        sourceEntry.filePath,
        ...extraEntries.map(e => e.filePath),
      ]

      let preparedGroup = await prepareImageEditGroup({
        ctx,
        baseConfig: config.imageHost,
        workspaceDir,
        model: targetModel,
        modelMeta,
        sourceInputs: orderedSourcePaths,
        maskInput: maskEntry?.filePath,
        size: asString(params.size),
        extraParams: params,
        forceUploadAllLocals: Boolean(forceUploadAllLocals),
        overrideTargetProvider,
        purpose: forceUploadAllLocals ? 'retry-after-direct-rejection' : 'image-edit',
        nodeId,
        taskKind: 'image',
        taskInputSignature: taskSnapshot.taskInputSignature,
        expectedInputCount: taskSnapshot.inputCount,
        consentManager,
        approvedGrant,
        signal: controller.signal,
      })

      const runEditGroup = (grp: typeof preparedGroup) =>
        client.editImage(
          {
            prompt: node.prompt,
            image: grp.sources[0]!.value,
            extraImages:
              grp.sources.length > 1 ? grp.sources.slice(1).map(s => s.value) : undefined,
            sourceMimeTypes: grp.sources.map(s => s.mimeType),
            mask: grp.maskValue,
            model: targetModel,
            size: asString(params.size),
            aspectRatio: asString(params.aspect_ratio),
            extraParams: params,
            outputDir: saveTarget.effectiveDir,
            workspaceDir,
          },
          controller.signal,
        )

      let result
      try {
        result = await runEditGroup(preparedGroup)
      } catch (err) {
        const unhosted = preparedGroup.sources.filter(
          r => !r.isPublicUrl && Boolean(r.localAbsPath),
        )
        const localSizes = preparedGroup.sources.map(s => s.byteSize ?? 0)
        if (
          shouldRetryWithImageHostOnUpstreamError(err, {
            model: targetModel,
            hostStatus: preparedGroup.hostStatus,
            hasUnhostedLocals: unhosted.length > 0,
          })
        ) {
          if (preparedGroup.hostStatus.configured || preparedGroup.hostStatus.requiresPerUseConsent) {
            preparedGroup = await prepareImageEditGroup({
              ctx,
              baseConfig: config.imageHost,
              workspaceDir,
              model: targetModel,
              modelMeta,
              sourceInputs: orderedSourcePaths,
              maskInput: maskEntry?.filePath,
              size: asString(params.size),
              extraParams: params,
              forceUploadAllLocals: true,
              purpose: 'retry-after-direct-rejection',
              nodeId,
              taskKind: 'image',
              taskInputSignature: taskSnapshot.taskInputSignature,
              expectedInputCount: taskSnapshot.inputCount,
              consentManager,
              signal: controller.signal,
            })
            result = await runEditGroup(preparedGroup)
          } else {
            const enriched = enrichUpstreamReferenceError(err, {
              model: targetModel,
              localByteSizes: localSizes,
            })
            throw new ImageHostRequiredError({
              model: targetModel,
              localPaths: unhosted.map(r => r.localAbsPath!),
              upstreamMessage: enriched.message,
            })
          }
        } else {
          throw enrichUpstreamReferenceError(err, {
            model: targetModel,
            localByteSizes: localSizes,
          })
        }
      }

      const primaryPath = result.filePaths[0]
      const primaryStat = primaryPath ? await stat(primaryPath).catch(() => undefined) : undefined
      await store.patchNode(nodeId, {
        status: 'completed',
        model: result.model,
        filePaths: result.filePaths,
        selectedIndex: 0,
        byteSize: primaryStat?.size,
        elapsedMs: result.elapsedMs,
      })
      return
    }

    // Case C: Video Generation Node (ordered multi reference_image + strict role boundaries)
    const targetVideoModel = taskSnapshot.model
    const {
      firstFramePaths,
      lastFramePaths,
      referenceImagePaths,
      inputReferencePaths,
      referenceAudioPath,
    } = taskSnapshot.videoInputs ?? {
      firstFramePaths: [],
      lastFramePaths: [],
      referenceImagePaths: [],
      inputReferencePaths: [],
      referenceAudioPath: undefined,
    }

    let preparedVideo = await prepareVideoReferences({
      ctx,
      baseConfig: config.imageHost,
      workspaceDir,
      model: targetVideoModel,
      firstFrameInputs: firstFramePaths,
      lastFrameInputs: lastFramePaths,
      referenceImageInputs: referenceImagePaths,
      inputReferenceInputs: inputReferencePaths,
      referenceAudioInput: referenceAudioPath,
      forceUploadAllLocals: Boolean(forceUploadAllLocals),
      overrideTargetProvider,
      purpose: forceUploadAllLocals ? 'retry-after-direct-rejection' : 'video-generate',
      nodeId,
      taskKind: 'video',
      taskInputSignature: taskSnapshot.taskInputSignature,
      expectedInputCount: taskSnapshot.inputCount,
      extraReferenceAudioUrl,
      consentManager,
      approvedGrant,
      signal: controller.signal,
    })

    const submitPreparedVideo = (prepVid: typeof preparedVideo) => {
      const refImgs = prepVid.referenceImages.map(r => r.value)
      const inputRefs = prepVid.inputReferences.map(r => r.value)
      return client.submitVideoTask(
        {
          prompt: node.prompt,
          model: targetVideoModel,
          seconds: asNumber(params.seconds ?? params.duration),
          size: asString(params.size),
          ratio: asString(params.ratio),
          resolution: asString(params.resolution),
          firstFrame: prepVid.firstFrame?.value,
          lastFrame: prepVid.lastFrame?.value,
          referenceImage: refImgs[0],
          referenceImages: refImgs.length > 0 ? refImgs : undefined,
          inputReference:
            inputRefs.length === 0
              ? undefined
              : inputRefs.length === 1
                ? inputRefs[0]
                : inputRefs,
          referenceAudio: prepVid.referenceAudio?.value,
          generateAudio: asBoolean(params.generate_audio),
          returnLastFrame: asBoolean(params.return_last_frame),
          seed: asNumber(params.seed),
          enhancePrompt: asBoolean(params.enhance_prompt),
          watermark: asBoolean(params.watermark),
          extraParams: params,
        },
        controller.signal,
      )
    }

    let submitted
    try {
      submitted = await submitPreparedVideo(preparedVideo)
    } catch (err) {
      const allItems = [
        preparedVideo.firstFrame,
        preparedVideo.lastFrame,
        ...preparedVideo.referenceImages,
        ...preparedVideo.inputReferences,
        preparedVideo.referenceAudio,
      ].filter((x): x is NonNullable<typeof x> => Boolean(x))
      const unhosted = allItems.filter(r => !r.isPublicUrl && Boolean(r.localAbsPath))
      const localSizes = allItems.map(r => r.byteSize ?? 0)

      if (
        shouldRetryWithImageHostOnUpstreamError(err, {
          model: targetVideoModel,
          hostStatus: preparedVideo.hostStatus,
          hasUnhostedLocals: unhosted.length > 0,
        })
      ) {
        if (preparedVideo.hostStatus.configured || preparedVideo.hostStatus.requiresPerUseConsent) {
          preparedVideo = await prepareVideoReferences({
            ctx,
            baseConfig: config.imageHost,
            workspaceDir,
            model: targetVideoModel,
            firstFrameInputs: firstFramePaths,
            lastFrameInputs: lastFramePaths,
            referenceImageInputs: referenceImagePaths,
            inputReferenceInputs: inputReferencePaths,
            referenceAudioInput: referenceAudioPath,
            forceUploadAllLocals: true,
            purpose: 'retry-after-direct-rejection',
            nodeId,
            taskKind: 'video',
            taskInputSignature: taskSnapshot.taskInputSignature,
            expectedInputCount: taskSnapshot.inputCount,
            extraReferenceAudioUrl,
            consentManager,
            signal: controller.signal,
          })
          submitted = await submitPreparedVideo(preparedVideo)
        } else {
          const enriched = enrichUpstreamReferenceError(err, {
            model: targetVideoModel,
            localByteSizes: localSizes,
          })
          throw new ImageHostRequiredError({
            model: targetVideoModel,
            localPaths: unhosted.map(r => r.localAbsPath!),
            upstreamMessage: enriched.message,
          })
        }
      } else {
        throw enrichUpstreamReferenceError(err, {
          model: targetVideoModel,
          localByteSizes: localSizes,
        })
      }
    }

    submittedVideoTaskId = submitted.id
    await store.patchNode(nodeId, { taskId: submitted.id, status: 'running' })

    const finished = await client.waitForVideoAndDownload({
      taskId: submitted.id,
      initialState: submitted,
      workspaceDir,
      outputDir: saveTarget.effectiveDir,
      onProgress: state => {
        void store.patchNode(nodeId, {
          status: 'running',
          progress: state.progress,
        })
      },
      signal: controller.signal,
    })

    await store.patchNode(nodeId, {
      status: 'completed',
      filePaths: [finished.filePath],
      selectedIndex: 0,
      byteSize: finished.byteSize,
      elapsedMs: Date.now() - startedAt,
      error: undefined,
      errorCode: undefined,
      pendingHostPlanId: undefined,
      missingHostLocalPaths: undefined,
    })
  } catch (err) {
    const isTransientPostSubmitVideoError =
      Boolean(submittedVideoTaskId) &&
      !controller.signal.aborted &&
      !(err instanceof VideoTaskTerminalError) &&
      !(err instanceof LyRouterApiError && (err.status === 404 || err.status === 410))

    if (err instanceof VideoDownloadError) {
      await store.patchNode(nodeId, {
        status: 'failed',
        taskId: err.taskId,
        error: redactSensitiveUrls(err.message),
        errorCode: 'VIDEO_DOWNLOAD_FAILED',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: undefined,
      })
    } else if (isTransientPostSubmitVideoError) {
      // Remote completion has NOT been confirmed yet (query/poll failed transiently, e.g. HTTP 503):
      // mark as `VIDEO_POLL_FAILED` (recoverable via same taskId without claiming video is already completed).
      await store.patchNode(nodeId, {
        status: 'failed',
        taskId: submittedVideoTaskId,
        error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
        errorCode: 'VIDEO_POLL_FAILED',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: undefined,
      })
    } else if (err instanceof ImageHostConsentRequiredError) {
      await store.patchNode(nodeId, {
        status: 'failed',
        error: redactSensitiveUrls(err.message),
        errorCode: 'IMAGE_HOST_CONSENT_REQUIRED',
        pendingHostPlanId: err.plan.planId,
        missingHostLocalPaths: undefined,
      })
    } else if (err instanceof ImageHostRequiredError) {
      await store.patchNode(nodeId, {
        status: 'failed',
        error: redactSensitiveUrls(err.message),
        errorCode: 'IMAGE_HOST_REQUIRED',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: err.localPaths.map(p => basename(p)),
      })
    } else {
      await store.patchNode(nodeId, {
        status: 'failed',
        error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
        errorCode: 'GENERIC',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: undefined,
      })
    }
  } finally {
    store.clearTaskController(nodeId)
  }
}

export function createStudioRequestHandler(
  ctx: Context,
  config: LyRouterMediaConfig,
  store: CanvasStore,
  consentManager: HostConsentManager = defaultHostConsentManager,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // Layer 1: Subscribe this handler's consentManager to ALL shared CanvasStore input mutations
  // (covers HTTP routes AND Agent canvas-action tools via the same instance-scoped manager).
  store.onInputChange(event => {
    if (event.kind === 'all') {
      consentManager.invalidateAll()
    } else {
      for (const affectedNodeId of event.nodeIds) {
        consentManager.invalidateForNode(affectedNodeId)
      }
    }
  })

  return async (req: IncomingMessage, res: ServerResponse) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname
    const subPath = pathname.startsWith(PREFIX) ? pathname.slice(PREFIX.length) || '/' : pathname

    try {
      // 1. Studio SPA static frontend
      if (method === 'GET' && (subPath === '/studio' || subPath.startsWith('/studio/'))) {
        const assetRel = subPath === '/studio' ? 'index.html' : subPath.slice('/studio/'.length)
        await serveStudioAsset(res, assetRel)
        return
      }

      // 2. Local media file streaming (with HTTP 206 Range support)
      if (method === 'GET' && subPath === '/files') {
        const target = parsedUrl.searchParams.get('path') ?? ''
        await serveMediaFileWithRange(req, res, store, config.outputDir, target)
        return
      }

      // 3. Server-Sent Events stream
      if (method === 'GET' && subPath === '/events') {
        await store.ensureLoaded()
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        })
        const sendEvent = (data: unknown) => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(data)}\n\n`)
          }
        }
        sendEvent({ type: 'board:sync', board: store.getSnapshot() })
        const unsub = store.subscribe(sendEvent)
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n')
        }, 20_000)

        const cleanup = () => {
          clearInterval(heartbeat)
          unsub()
        }
        req.on('close', cleanup)
        req.on('error', cleanup)
        return
      }

      // 4. Status, credential save, storage settings, external open & plugin version check
      if (method === 'GET' && subPath === '/status') {
        const [credential, imageHost, storage] = await Promise.all([
          describeLyRouterCredentialStatus(ctx),
          describeImageHostStatus(ctx, config.imageHost),
          describeStorageStatus(store.getWorkspaceDir(), config.outputDir),
        ])
        sendJson(res, 200, {
          pluginVersion: PLUGIN_VERSION,
          credential,
          imageHost,
          storage,
          defaults: {
            defaultImageModel: config.defaultImageModel,
            defaultEditModel: config.defaultEditModel,
            defaultVideoModel: config.defaultVideoModel,
            outputDir: config.outputDir,
          },
          workspaceDir: store.getWorkspaceDir(),
        })
        return
      }

      if (method === 'POST' && subPath === '/credential') {
        const body = await readJsonBody(req)
        const apiKey = asString(body.apiKey)
        if (!apiKey) {
          sendJson(res, 400, { error: '请输入有效的 LYRouter API Key。' })
          return
        }
        await saveLyRouterApiKey(ctx, apiKey)
        const credential = await describeLyRouterCredentialStatus(ctx)
        sendJson(res, 200, { ok: true, credential })
        return
      }

      if (method === 'GET' && subPath === '/storage') {
        const storage = await describeStorageStatus(store.getWorkspaceDir(), config.outputDir)
        sendJson(res, 200, storage)
        return
      }

      if (method === 'POST' && subPath === '/storage') {
        const body = await readJsonBody(req)
        await saveMediaStorageSettings(
          {
            ...(body.mode === 'custom' || body.mode === 'workspace' ? { mode: body.mode } : {}),
            ...(body.customDir !== undefined
              ? { customDir: typeof body.customDir === 'string' ? body.customDir : '' }
              : {}),
            ...(typeof body.workspaceSubDir === 'string'
              ? { workspaceSubDir: body.workspaceSubDir }
              : {}),
            ...(typeof body.separateByType === 'boolean'
              ? { separateByType: body.separateByType }
              : {}),
          },
          config.outputDir,
        )
        const storage = await describeStorageStatus(store.getWorkspaceDir(), config.outputDir)
        sendJson(res, 200, { ok: true, storage })
        return
      }

      if (method === 'POST' && subPath === '/storage/pick-folder') {
        const picked = await pickLocalFolderDialog()
        sendJson(res, 200, { ok: true, ...picked })
        return
      }

      if (method === 'POST' && subPath === '/storage/reveal') {
        const body = await readJsonBody(req)
        const storage = await describeStorageStatus(store.getWorkspaceDir(), config.outputDir)
        const targetDir = asString(body.dir) || storage.effectiveDir
        await revealDirectoryInOs(targetDir)
        sendJson(res, 200, { ok: true, dir: targetDir })
        return
      }

      if (method === 'POST' && subPath === '/open-external') {
        const body = await readJsonBody(req)
        const rawUrl = asString(body.url)
        if (!rawUrl) {
          sendJson(res, 400, { error: '缺少要打开的 URL 参数。' })
          return
        }
        let parsed: URL
        try {
          parsed = new URL(rawUrl)
        } catch {
          sendJson(res, 400, { error: '无效的 URL 格式。' })
          return
        }
        const host = parsed.hostname.toLowerCase()
        const isSafeTarget =
          host === 'localhost' ||
          host === '127.0.0.1' ||
          host === '::1' ||
          host === '[::1]' ||
          host === 'lyrouter.com' ||
          host.endsWith('.lyrouter.com')
        if (!isSafeTarget) {
          sendJson(res, 403, { error: '仅允许在系统浏览器中打开本地 Studio 或 lyrouter.com 页面。' })
          return
        }
        openUrlInSystemBrowser(parsed.toString())
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'GET' && subPath === '/version-check') {
        const result = await checkPluginLatestVersion()
        sendJson(res, 200, result)
        return
      }

      // 5. Multimodal & Chat models endpoints
      if (method === 'GET' && subPath === '/models') {
        const categoryParam = parsedUrl.searchParams.get('category')
        const category =
          categoryParam === 'image' || categoryParam === 'edit' || categoryParam === 'video'
            ? categoryParam
            : 'all'
        const endpoint = await resolveLyRouterEndpoint(ctx)
        const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas' })
        const models = await client.listMediaModelProfiles(category)
        sendJson(res, 200, { count: models.length, models })
        return
      }

      if (method === 'GET' && subPath === '/chat-models') {
        const endpoint = await resolveLyRouterEndpoint(ctx)
        const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas' })
        const models = await client.listChatModels()
        sendJson(res, 200, {
          count: models.length,
          models: models.map(m => ({
            id: m.id,
            displayName: m.display_name || m.id,
            supportsVision: Boolean((m.input_modalities ?? []).includes('image')),
          })),
        })
        return
      }

      // 6. AI Prompt Enhancement (Modality + Reference Vision Aware!)
      if (method === 'POST' && subPath === '/prompt/enhance') {
        const body = await readJsonBody(req)
        const draftPrompt = typeof body.prompt === 'string' ? body.prompt : ''
        const rawMode = asString(body.mode)
        const mode: 'image' | 'edit' | 'video' =
          rawMode === 'video' || rawMode === 'edit' ? rawMode : 'image'

        const workspaceDir = store.getWorkspaceDir()
        const rawDescriptors = Array.isArray(body.referenceDescriptors)
          ? (body.referenceDescriptors as Array<Record<string, unknown>>)
          : []

        const referenceItems: Array<{
          dataUri: string
          tag?: string
          roleLabel?: string
          kind?: 'image' | 'video-frame'
        }> = []

        if (rawDescriptors.length > 0) {
          for (const desc of rawDescriptors.slice(0, 6)) {
            const directUri = asString(desc.dataUri)
            const pathOrNodeFile =
              asString(desc.path) ||
              (typeof desc.nodeId === 'string'
                ? store.resolveNodeOutputFile(desc.nodeId)
                : undefined)
            const tag = asString(desc.tag)
            const roleLabel = asString(desc.roleLabel)
            const kind = desc.kind === 'video-frame' ? 'video-frame' : 'image'
            try {
              if (directUri && directUri.startsWith('data:image/')) {
                referenceItems.push({ dataUri: directUri, tag, roleLabel, kind })
              } else if (pathOrNodeFile) {
                const uri = await resolveImageReference(workspaceDir, pathOrNodeFile)
                referenceItems.push({ dataUri: uri, tag, roleLabel, kind })
              }
            } catch {
              // Skip unreadable reference asset during prompt optimization.
            }
          }
        } else {
          const refNodeIds = Array.isArray(body.referenceNodeIds)
            ? body.referenceNodeIds.filter((x): x is string => typeof x === 'string')
            : []
          const refPaths = Array.isArray(body.referencePaths)
            ? body.referencePaths.filter((x): x is string => typeof x === 'string')
            : []

          const resolvedFiles: string[] = [...refPaths]
          for (const nid of refNodeIds) {
            const f = store.resolveNodeOutputFile(nid)
            if (f && !resolvedFiles.includes(f)) resolvedFiles.push(f)
          }

          for (let idx = 0; idx < Math.min(resolvedFiles.length, 6); idx++) {
            try {
              const uri = await resolveImageReference(workspaceDir, resolvedFiles[idx]!)
              referenceItems.push({
                dataUri: uri,
                tag: `@图${idx + 1}`,
                roleLabel: '参考图',
                kind: 'image',
              })
            } catch {
              // Skip unreadable reference image during prompt optimization.
            }
          }
        }

        const [endpoint, credStatus] = await Promise.all([
          resolveLyRouterEndpoint(ctx),
          describeLyRouterCredentialStatus(ctx),
        ])
        const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas' })
        const enhanced = await client.enhancePrompt({
          draftPrompt,
          mode: referenceItems.length > 0 && mode === 'image' ? 'edit' : mode,
          referenceItems,
          preferredModel: asString(body.chatModel) || credStatus.preferredChatModel,
        })

        sendJson(res, 200, { ok: true, ...enhanced })
        return
      }

      // 7. Canvas board snapshot, positions update, clear
      if (method === 'GET' && subPath === '/board') {
        await store.ensureLoaded()
        sendJson(res, 200, store.getSnapshot())
        return
      }

      if (method === 'PATCH' && subPath === '/board/positions') {
        const body = await readJsonBody(req)
        const positions = asRecord(body.positions) as
          | Record<string, { x: number; y: number }>
          | undefined
        if (positions) {
          await store.updatePositions(positions)
        }
        sendJson(res, 200, { ok: true })
        return
      }

      if (method === 'POST' && subPath === '/board/relayout') {
        const board = await store.autoRelayout()
        sendJson(res, 200, { ok: true, board })
        return
      }

      if (method === 'DELETE' && subPath === '/board') {
        await store.clearBoard()
        sendJson(res, 200, { ok: true })
        return
      }

      // 8. Interactive Edge CRUD (Wire-to-Reference)
      if (method === 'POST' && subPath === '/edges') {
        const body = await readJsonBody(req)
        const source = asString(body.source)
        const target = asString(body.target)
        if (!source || !target) {
          sendJson(res, 400, { error: 'Missing source or target node ID' })
          return
        }
        consentManager.invalidateForNode(target)
        const role = asEdgeRole(body.role)
        const edge = await store.connectEdge({
          source,
          target,
          role,
          label: role ? EDGE_ROLE_LABELS[role] : asString(body.label),
          sourceIndex: asNumber(body.sourceIndex),
        })
        sendJson(res, 200, { ok: true, edge })
        return
      }

      const edgeMatch = /^\/edges\/([^/]+)$/.exec(subPath)
      if (edgeMatch) {
        const edgeId = decodeURIComponent(edgeMatch[1]!)
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const role = asEdgeRole(body.role)
          if (!role) {
            sendJson(res, 400, { error: 'Invalid edge role' })
            return
          }
          const updated = await store.updateEdgeRole(edgeId, role)
          if (!updated) {
            sendJson(res, 404, { error: 'Edge not found' })
            return
          }
          consentManager.invalidateForNode(updated.target)
          sendJson(res, 200, { ok: true, edge: updated })
          return
        }
        if (method === 'DELETE') {
          const existingEdge = store.getSnapshot().edges.find(e => e.id === edgeId)
          if (existingEdge) consentManager.invalidateForNode(existingEdge.target)
          const deleted = await store.deleteEdge(edgeId)
          sendJson(res, 200, { ok: true, deleted })
          return
        }
      }

      // 9. Draft Node Creation (Drag-to-Spawn / Double-Click Blank / Batch Connect)
      if (method === 'POST' && subPath === '/nodes/draft') {
        const body = await readJsonBody(req)
        const kind: CanvasNode['kind'] = body.kind === 'video' ? 'video' : 'image'
        const connectFrom = Array.isArray(body.connectFrom)
          ? (body.connectFrom as Array<{
              sourceNodeId?: string
              role?: string
              sourceIndex?: number
            }>)
          : []
        const parentIds = connectFrom
          .map(c => c.sourceNodeId)
          .filter((x): x is string => typeof x === 'string' && x.length > 0)

        const posObj = asRecord(body.position)
        const position =
          posObj && typeof posObj.x === 'number' && typeof posObj.y === 'number'
            ? { x: Math.round(posObj.x), y: Math.round(posObj.y) }
            : store.pickNextPosition(parentIds)

        const defaultModel =
          kind === 'video'
            ? config.defaultVideoModel
            : parentIds.length > 0
              ? config.defaultEditModel
              : config.defaultImageModel

        const node = await store.upsertNode({
          id: store.createNodeId(kind === 'video' ? 'vid' : 'img'),
          kind,
          status: 'draft',
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
          model: asString(body.model) || defaultModel,
          params: asRecord(body.params) ?? {},
          source: 'canvas',
          position,
          aspectRatio: kind === 'video' ? '16:9' : '1:1',
          createdAt: Date.now(),
        })

        const createdEdges: CanvasEdge[] = []
        for (const item of connectFrom) {
          if (!item.sourceNodeId || !store.getNode(item.sourceNodeId)) continue
          const role = asEdgeRole(item.role)
          const edge = await store.connectEdge({
            source: item.sourceNodeId,
            target: node.id,
            role,
            sourceIndex: typeof item.sourceIndex === 'number' ? item.sourceIndex : undefined,
          })
          createdEdges.push(edge)
        }

        sendJson(res, 200, { ok: true, node, edges: createdEdges })
        return
      }

      // 10. Node Host Consent Plan, Cancel, Run, Patch, Delete
      const hostPlanMatch = /^\/nodes\/([^/]+)\/host-plan$/.exec(subPath)
      if (method === 'GET' && hostPlanMatch) {
        const nodeId = decodeURIComponent(hostPlanMatch[1]!)
        const plan = consentManager.getPendingPlanSummary(nodeId)
        if (!plan) {
          sendJson(res, 404, { error: '当前没有待确认的上传计划（可能已过期或已处理）' })
          return
        }
        sendJson(res, 200, { ok: true, plan })
        return
      }

      const hostDecisionMatch = /^\/nodes\/([^/]+)\/host-decision$/.exec(subPath)
      if (method === 'POST' && hostDecisionMatch) {
        const nodeId = decodeURIComponent(hostDecisionMatch[1]!)
        const existing = store.getNode(nodeId)
        if (!existing) {
          sendJson(res, 404, { error: 'Node not found' })
          return
        }
        const body = await readJsonBody(req)
        const decision = asString(body.decision)
        const planId = asString(body.planId)

        if ((decision !== 'approve' && decision !== 'cancel') || !planId) {
          sendJson(res, 400, { error: '缺少有效的 decision ("approve" | "cancel") 或 planId。' })
          return
        }

        if (decision === 'cancel') {
          const cancelOutcome = consentManager.cancelPendingPlan(nodeId, planId)
          if (cancelOutcome === 'mismatch') {
            sendJson(res, 409, {
              error: '该取消请求对应的是旧的上传计划，未撤销当前新的待确认计划。',
            })
            return
          }
          if (cancelOutcome === 'missing') {
            sendJson(res, 409, {
              error: '待取消的上传计划不存在、已过期或已处理，未更改当前节点状态。',
            })
            return
          }
          const updated = await store.patchNode(nodeId, {
            status: 'failed',
            errorCode: 'GENERIC',
            pendingHostPlanId: undefined,
            error: '已取消本次第三方临时托管上传，未向第三方发送任何文件。',
          })
          sendJson(res, 200, { ok: true, cancelled: true, node: updated })
          return
        }

        const currentState = await loadEffectiveImageHostState(config.imageHost)
        let grant: ApprovedUploadGrant
        try {
          grant = await consentManager.consumeApprovedPlan({
            nodeId,
            planId,
            workspaceDir: store.getWorkspaceDir(),
            currentConfigVersion: currentState.configVersion,
            verifyCurrentTaskInput: async planMeta => {
              const currentSnapshot = await resolveCanvasNodeTaskInputs(
                store,
                config,
                nodeId,
                planMeta.extraReferenceAudioUrl,
              )
              const inputMismatch =
                !currentSnapshot ||
                currentSnapshot.hasMissingLocalFile ||
                currentSnapshot.inputCount === 0 ||
                (planMeta.taskKind && currentSnapshot.kind !== planMeta.taskKind) ||
                (typeof planMeta.expectedInputCount === 'number' &&
                  currentSnapshot.inputCount !== planMeta.expectedInputCount) ||
                (planMeta.taskInputSignature &&
                  currentSnapshot.taskInputSignature !== planMeta.taskInputSignature)
              if (inputMismatch) {
                throw new Error('参考素材已变化，请检查连线并重新确认。')
              }
            },
          })
        } catch (err) {
          sendJson(res, 409, {
            error: err instanceof Error ? err.message : String(err),
          })
          return
        }

        const updated = await store.patchNode(nodeId, {
          status: 'running',
          error: undefined,
          errorCode: undefined,
          missingHostLocalPaths: undefined,
          pendingHostPlanId: undefined,
          progress: undefined,
          createdAt: Date.now(),
        })
        sendJson(res, 202, { ok: true, node: updated })

        // Strictly restore the exact planned scope & target from the consumed grant (NEVER expand to unapproved slots!)
        void executeCanvasNodeGraphTask({
          ctx,
          config,
          store,
          nodeId,
          consentManager,
          overrideTargetProvider: grant.overrideTargetProvider,
          approvedGrant: grant,
          forceUploadAllLocals: grant.forceUploadAllLocals,
          extraReferenceAudioUrl: grant.extraReferenceAudioUrl,
        })
        return
      }

      const retryDownloadMatch = /^\/nodes\/([^/]+)\/retry-download$/.exec(subPath)
      if (method === 'POST' && retryDownloadMatch) {
        const nodeId = decodeURIComponent(retryDownloadMatch[1]!)
        const existing = store.getNode(nodeId)
        if (!existing) {
          sendJson(res, 404, { error: 'Node not found' })
          return
        }
        if (existing.kind !== 'video' || !existing.taskId) {
          sendJson(res, 400, { error: '该节点没有可重新下载的远端视频任务 ID。' })
          return
        }
        const priorErrorCode = existing.errorCode
        const updated = await store.patchNode(nodeId, {
          status: 'running',
          error: undefined,
          errorCode: undefined,
        })
        sendJson(res, 202, { ok: true, node: updated })
        void executeCanvasVideoDownloadOnly({
          ctx,
          config,
          store,
          nodeId,
          taskId: existing.taskId,
          priorErrorCode,
        })
        return
      }

      const cancelMatch = /^\/nodes\/([^/]+)\/cancel$/.exec(subPath)
      if (method === 'POST' && cancelMatch) {
        const nodeId = decodeURIComponent(cancelMatch[1]!)
        consentManager.invalidateForNode(nodeId)
        const cancelled = store.cancelNodeTask(nodeId)
        if (cancelled) {
          await store.patchNode(nodeId, {
            status: 'failed',
            errorCode: 'GENERIC',
            pendingHostPlanId: undefined,
            error: '用户已取消任务',
          })
        }
        sendJson(res, 200, { ok: true, cancelled })
        return
      }

      const runMatch = /^\/nodes\/([^/]+)\/run$/.exec(subPath)
      if (method === 'POST' && runMatch) {
        const nodeId = decodeURIComponent(runMatch[1]!)
        const existing = store.getNode(nodeId)
        if (!existing) {
          sendJson(res, 404, { error: 'Node not found' })
          return
        }
        consentManager.invalidateForNode(nodeId)
        const body = await readJsonBody(req)
        const nextModel = asString(body.model) ?? existing.model
        const incomingParams = asRecord(body.params)
        const incomingExtra = asRecord(body.extraParams)
        const mergedParams = {
          ...(incomingParams ?? existing.params),
          ...(incomingExtra ?? {}),
        }
        const nextPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : existing.prompt
        const isUpscaleWithoutPrompt =
          nextModel.toLowerCase().includes('nano-banana-3') && mergedParams.task === 'UPSCALE'
        const isWanWithRef =
          nextModel.toLowerCase().includes('wan3.0') && store.getIncomingEdges(nodeId).length > 0
        if (!nextPrompt.trim() && !isUpscaleWithoutPrompt && !isWanWithRef) {
          sendJson(res, 400, { error: '请输入提示词（也可点击「✨ AI 润色」自动构思生成）' })
          return
        }

        const requestedCount = existing.kind === 'image' ? (asNumber(mergedParams.n) ?? 1) : 1
        const updated = await store.patchNode(nodeId, {
          status: 'running',
          prompt: nextPrompt,
          model: nextModel,
          params: mergedParams,
          error: undefined,
          errorCode: undefined,
          missingHostLocalPaths: undefined,
          pendingHostPlanId: undefined,
          progress: undefined,
          requestedCount,
          createdAt: Date.now(),
          aspectRatio:
            asString(mergedParams.ratio) ||
            asString(mergedParams.aspect_ratio) ||
            existing.aspectRatio,
        })

        // Legacy `allowExplicitFreeTemp: true` or explicit `requestTempHostConsent: true` NEVER bypasses consent:
        // it only selects `free-temp` as target so the server builds a real file plan and pauses for user confirmation!
        const requestTempPlan =
          body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true

        sendJson(res, 202, { ok: true, node: updated })

        void executeCanvasNodeGraphTask({
          ctx,
          config,
          store,
          nodeId,
          consentManager,
          overrideTargetProvider: requestTempPlan ? 'free-temp' : undefined,
          forceUploadAllLocals: requestTempPlan,
          extraReferenceAudioUrl: asString(body.referenceAudioPath),
        })
        return
      }

      const nodeMatch = /^\/nodes\/([^/]+)$/.exec(subPath)
      if (nodeMatch) {
        const nodeId = decodeURIComponent(nodeMatch[1]!)
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const patch: Partial<CanvasNode> = {}
          if (typeof body.prompt === 'string') patch.prompt = body.prompt
          if (typeof body.model === 'string' && body.model.trim()) patch.model = body.model.trim()
          if (body.params && typeof body.params === 'object') {
            patch.params = body.params as Record<string, unknown>
          }
          if (typeof body.selectedIndex === 'number') {
            patch.selectedIndex = body.selectedIndex
          }
          consentManager.invalidateForNode(nodeId)
          const updated = await store.patchNode(nodeId, patch)
          if (!updated) {
            sendJson(res, 404, { error: 'Node not found' })
            return
          }
          sendJson(res, 200, { ok: true, node: updated })
          return
        }
        if (method === 'DELETE') {
          consentManager.invalidateForNode(nodeId)
          const deleteFiles = parsedUrl.searchParams.get('deleteFiles') === 'true'
          const storage = await describeStorageStatus(store.getWorkspaceDir(), config.outputDir)
          const allowedDeleteRoots = [
            store.getWorkspaceDir(),
            storage.effectiveDir,
            ...(storage.customDir ? [storage.customDir] : []),
          ]
          const result = await store.deleteNode(nodeId, { deleteFiles, allowedDeleteRoots })
          sendJson(res, 200, { ok: true, ...result })
          return
        }
      }

      // 11. Image host configuration update
      if (method === 'POST' && subPath === '/image-host') {
        const body = await readJsonBody(req)
        try {
          await saveImageHostConfig(
            ctx,
            body,
            asString(body.secretToken),
            config.imageHost,
          )
        } catch (err) {
          sendJson(res, 400, {
            error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
          })
          return
        }
        consentManager.invalidateAll()
        store.notifyImageHostUpdated()
        const status = await describeImageHostStatus(ctx, config.imageHost)
        sendJson(res, 200, { ok: true, imageHost: status })
        return
      }

      if (method === 'POST' && subPath === '/image-host/test') {
        const body = await readJsonBody(req)
        try {
          const probe = await testImageHostConnectivity({
            ctx,
            baseConfig: config.imageHost,
            draftPatch: body,
            draftSecretToken: asString(body.secretToken),
            confirmTempTest: body.confirmTempTest === true,
          })
          sendJson(res, 200, { ok: probe.ok, probe })
        } catch (err) {
          sendJson(res, 400, {
            error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
            errorCode: err instanceof HostAdapterError ? err.errorCode : undefined,
          })
        }
        return
      }

      // 12. Upload local file or extracted video frame onto canvas
      if (method === 'POST' && subPath === '/upload') {
        const body = await readJsonBody(req, 40 * 1024 * 1024)
        const dataUri = asString(body.dataUri)
        if (!dataUri || !dataUri.startsWith('data:')) {
          sendJson(res, 400, { error: 'Missing valid dataUri' })
          return
        }
        const commaIdx = dataUri.indexOf(',')
        const header = dataUri.slice(5, commaIdx)
        const mime = header.split(';')[0] ?? 'image/png'
        const ext = inferExtensionFromMime(mime, 'png')
        const buf = Buffer.from(dataUri.slice(commaIdx + 1), 'base64')
        const source = body.source === 'frame-capture' ? 'frame-capture' : 'upload'
        const sourceNodeId = asString(body.sourceNodeId)
        const edgeLabel =
          asString(body.edgeLabel) || (source === 'frame-capture' ? '截帧' : '素材')

        const mediaKind = mime.startsWith('video/') ? 'video' : 'image'
        const saveTarget = await resolveEffectiveMediaSaveTarget({
          sessionWorkspaceDir: store.getWorkspaceDir(),
          defaultOutputDir: config.outputDir,
          mediaKind,
        })
        const filePath = await prepareOutputFilePath({
          workspaceDir: store.getWorkspaceDir(),
          defaultOutputDir: saveTarget.effectiveDir,
          prefix: source === 'frame-capture' ? 'frame' : 'upload',
          ext,
        })
        const byteSize = await saveBufferToFile(filePath, buf)

        const node = await store.upsertNode({
          id: store.createNodeId(source === 'frame-capture' ? 'frame' : 'up'),
          kind: mime.startsWith('video/') ? 'video' : 'image',
          status: 'completed',
          prompt:
            asString(body.label) ||
            asString(body.fileName) ||
            (source === 'frame-capture' ? '视频截取帧' : '本地上传素材'),
          model: source === 'frame-capture' ? 'frame-capture' : 'local-upload',
          params: {},
          filePaths: [filePath],
          selectedIndex: 0,
          byteSize,
          source,
          position: store.pickNextPosition(sourceNodeId ? [sourceNodeId] : undefined),
          createdAt: Date.now(),
        })
        if (sourceNodeId && store.getNode(sourceNodeId)) {
          await store.addEdge(sourceNodeId, node.id, edgeLabel)
        }
        sendJson(res, 200, { ok: true, node })
        return
      }

      // 13. Quick-spawn + immediate run routes (used when creating brand-new standalone or wired tasks in 1 step)
      if (method === 'POST' && subPath === '/tasks/image') {
        const body = await readJsonBody(req)
        const prompt = asString(body.prompt)
        if (!prompt) {
          sendJson(res, 400, { error: '请输入生图提示词 (prompt)' })
          return
        }
        const model = asString(body.model) || config.defaultImageModel
        const params = { ...(asRecord(body.params) ?? {}), ...(asRecord(body.extraParams) ?? {}) }
        const posObj = asRecord(body.position)
        const position =
          posObj && typeof posObj.x === 'number' && typeof posObj.y === 'number'
            ? { x: Math.round(posObj.x), y: Math.round(posObj.y) }
            : store.pickNextPosition()

        const node = await store.upsertNode({
          id: store.createNodeId('img'),
          kind: 'image',
          status: 'running',
          prompt,
          model,
          params,
          requestedCount: asNumber(params.n) ?? 1,
          source: 'canvas',
          position,
          aspectRatio: asString(params.aspect_ratio) || '1:1',
          createdAt: Date.now(),
        })

        sendJson(res, 202, { ok: true, node })
        void executeCanvasNodeGraphTask({ ctx, config, store, nodeId: node.id, consentManager })
        return
      }

      if (method === 'POST' && subPath === '/tasks/edit') {
        const body = await readJsonBody(req)
        const prompt = asString(body.prompt) ?? ''
        const imagePath = asString(body.imagePath)
        const parentNodeIds = Array.isArray(body.parentNodeIds)
          ? body.parentNodeIds.filter((x): x is string => typeof x === 'string')
          : []
        const model = asString(body.model) || config.defaultEditModel
        const params: Record<string, unknown> = {
          ...(asRecord(body.params) ?? {}),
          ...(asRecord(body.extraParams) ?? {}),
        }
        const isUpscale = model.toLowerCase().includes('nano-banana-3') && params.task === 'UPSCALE'
        if ((!prompt && !isUpscale) || (!imagePath && parentNodeIds.length === 0)) {
          sendJson(res, 400, { error: '改图需要同时提供参考图片与编辑指令（UPSCALE 超分模式可省略提示词）' })
          return
        }

        // If caller supplied `imagePath` without `parentNodeIds`, resolve matching canvas node or preserve `_imagePath`
        await store.ensureLoaded()
        const resolvedParentIds = [...parentNodeIds]
        if (imagePath && resolvedParentIds.length === 0) {
          const matchedNode = store.findNodeByFilePath(imagePath)
          if (matchedNode) {
            resolvedParentIds.push(matchedNode.id)
          } else {
            params._imagePath = imagePath
          }
        }

        const node = await store.upsertNode({
          id: store.createNodeId('edit'),
          kind: 'image',
          status: 'running',
          prompt,
          model,
          params,
          requestedCount: 1,
          source: 'canvas',
          position: store.pickNextPosition(resolvedParentIds),
          aspectRatio: asString(params.aspect_ratio) || '1:1',
          createdAt: Date.now(),
        })

        for (let i = 0; i < resolvedParentIds.length; i++) {
          const pid = resolvedParentIds[i]!
          if (store.getNode(pid)) {
            await store.connectEdge({
              source: pid,
              target: node.id,
              role: i === 0 ? 'edit_source' : 'edit_extra',
            })
          }
        }

        sendJson(res, 202, { ok: true, node })
        const requestTempPlan =
          body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true
        void executeCanvasNodeGraphTask({
          ctx,
          config,
          store,
          nodeId: node.id,
          consentManager,
          overrideTargetProvider: requestTempPlan ? 'free-temp' : undefined,
          forceUploadAllLocals: requestTempPlan,
        })
        return
      }

      if (method === 'POST' && subPath === '/tasks/video') {
        const body = await readJsonBody(req)
        const prompt = asString(body.prompt)
        if (!prompt) {
          sendJson(res, 400, { error: '请输入生视频提示词 (prompt)' })
          return
        }
        const model = asString(body.model) || config.defaultVideoModel
        const params: Record<string, unknown> = {
          ...(asRecord(body.params) ?? {}),
          ...(asRecord(body.extraParams) ?? {}),
          ...(asString(body.firstFramePath) ? { _firstFramePath: asString(body.firstFramePath) } : {}),
          ...(asString(body.lastFramePath) ? { _lastFramePath: asString(body.lastFramePath) } : {}),
          ...(asString(body.referenceImagePath)
            ? { _referenceImagePath: asString(body.referenceImagePath) }
            : {}),
          ...(Array.isArray(body.referenceImagePaths)
            ? {
                _referenceImagePaths: body.referenceImagePaths.filter(
                  (x): x is string => typeof x === 'string' && x.trim().length > 0,
                ),
              }
            : {}),
          ...(asString(body.inputReferencePath)
            ? { _inputReferencePath: asString(body.inputReferencePath) }
            : {}),
        }
        const parentLinks = Array.isArray(body.parentLinks)
          ? (body.parentLinks as Array<{ nodeId?: string; label?: string; role?: string }>)
          : []
        const parentIds = parentLinks
          .map(l => l.nodeId)
          .filter((x): x is string => typeof x === 'string')

        const node = await store.upsertNode({
          id: store.createNodeId('vid'),
          kind: 'video',
          status: 'running',
          prompt,
          model,
          params,
          requestedCount: 1,
          source: 'canvas',
          position: store.pickNextPosition(parentIds),
          aspectRatio: asString(params.ratio) || '16:9',
          createdAt: Date.now(),
        })

        for (const link of parentLinks) {
          if (link.nodeId && store.getNode(link.nodeId)) {
            await store.connectEdge({
              source: link.nodeId,
              target: node.id,
              role: asEdgeRole(link.role),
              label: link.label,
            })
          }
        }

        sendJson(res, 202, { ok: true, node })
        const requestTempPlan =
          body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true
        void executeCanvasNodeGraphTask({
          ctx,
          config,
          store,
          nodeId: node.id,
          consentManager,
          overrideTargetProvider: requestTempPlan ? 'free-temp' : undefined,
          forceUploadAllLocals: requestTempPlan,
          extraReferenceAudioUrl: asString(body.referenceAudioPath),
        })
        return
      }

      sendJson(res, 404, { error: `Unknown LYRouter Studio API route: ${method} ${subPath}` })
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof ImageHostRequiredError ? 'IMAGE_HOST_REQUIRED' : 'INTERNAL_ERROR',
      })
    }
  }
}

export function registerWebServerRoutes(
  ctx: Context,
  config: LyRouterMediaConfig,
  store: CanvasStore,
): void {
  const handler = createStudioRequestHandler(ctx, config, store)
  ctx.inject(['webServer'], wsCtx => {
    wsCtx.effect(() =>
      wsCtx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        handler,
      }),
    )
  })
}
