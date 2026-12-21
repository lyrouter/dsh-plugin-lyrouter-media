import { resolveStudioWorkspace } from './workspace.js'
import { checkPluginLatestVersion } from './version-check.js'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { inspectMediaFile } from '../media-inspection.js'
import { readFile, stat, rename, unlink } from 'node:fs/promises'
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
  resolvePromptEnhancePreset,
  isVideoTerminalFailure,
  videoTaskProgress,
  invalidateModelCatalog,
  LyRouterClient,
} from '../client.js'
import { canRecoverVideo, videoFailurePatch } from '../video-recovery.js'
import type { LyRouterMediaConfig } from '../config.js'
import {
  describeImageHostStatus,
  HostAdapterError,
  ImageHostRequiredError,
  loadEffectiveImageHostState,
  redactSensitiveUrls,
  saveImageHostConfig,
  testImageHostConnectivity,
} from '../image-host.js'
import {
  enrichUpstreamReferenceError,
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
  validateVideoFile, validateImageBuffer,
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
  workspaceDir: string
  nodeId: string
  taskId: string
  priorErrorCode?: CanvasNode['errorCode']
}): Promise<void> {
  const { ctx, config, store, workspaceDir, nodeId, taskId, priorErrorCode } = options
  const node = store.getNode(nodeId)
  if (!node || node.taskId !== taskId) return

  store.cancelNodeTask(nodeId)
  const controller = new AbortController()
  store.registerTaskController(nodeId, controller)
  const finish = (patch: Partial<CanvasNode>) => store.patchNode(nodeId, patch, controller, taskId)

  let knownComplete = priorErrorCode === 'VIDEO_DOWNLOAD_FAILED'
  const startedAt = Date.now()
  try {
    const endpoint = await resolveLyRouterEndpoint(ctx)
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
      onProgress: async state => {
        if (controller.signal.aborted || isVideoTerminalFailure(state.status)) return
        const progress = videoTaskProgress(state)
        if (progress.taskStage === 'downloading') knownComplete = true
        await store.patchNode(nodeId, {
          status: 'running',
          ...progress,
        }, controller, taskId)
      },
      signal: controller.signal,
    })

    await finish({
      status: 'completed',
      taskId,
      fileWorkspaceDir: workspaceDir,
      filePaths: [finished.filePath],
      selectedIndex: 0,
      byteSize: finished.byteSize,
      elapsedMs: Date.now() - startedAt,
      error: undefined,
      errorCode: undefined,
    })
  } catch (err) {
    await finish(videoFailurePatch(taskId, err, knownComplete, controller.signal.aborted))
  } finally {
    store.clearTaskController(nodeId, controller)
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
    const hash = createHash('sha256')
    let size = 0
    for await (const chunk of createReadStream(absPath)) { hash.update(chunk); size += chunk.length }
    return { ok: true, sig: `file:${absPath}:${size}:${hash.digest('hex')}` }
  } catch {
    return { ok: false, sig: `missing:${absPath}` }
  }
}

async function resolveCanvasNodeTaskInputs(
  store: CanvasStore,
  config: LyRouterMediaConfig,
  nodeId: string,
  workspaceDir: string,
  extraReferenceAudioUrl?: string,
): Promise<ResolvedCanvasTaskInputs | undefined> {
  const node = store.getNode(nodeId)
  if (!node) return undefined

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
    if (Array.isArray(params._agentUnlinkedImageRefs)) {
      for (const entry of params._agentUnlinkedImageRefs) {
        const ref = asRecord(entry)
        const filePath = asString(ref?.path)
        const role = asEdgeRole(ref?.role)
        if (!filePath || !role || !['edit_source', 'edit_extra', 'mask'].includes(role)) continue
        const index = Math.max(0, Math.min(connectedInputs.length, asNumber(ref?.index) ?? connectedInputs.length))
        connectedInputs.splice(index, 0, { sourceId: 'param:unlinked:' + index, sourceIndex: 0, filePath, role })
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
    const hasMissingLocalFile = slotSignatures.some(s => !s.ok) || incomingEdges.some(edge => !store.resolveNodeOutputFile(edge.source, edge.sourceIndex))
    const taskInputSignature = createHash('sha256')
      .update(
        JSON.stringify({
          workspaceDir,
          nodeId,
          kind: 'image',
          model,
          prompt: node.prompt, params,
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

  if (Array.isArray(params._agentUnlinkedVideoRefs)) {
    for (const entry of params._agentUnlinkedVideoRefs) {
      const ref = asRecord(entry)
      const path = asString(ref?.path)
      const role = asEdgeRole(ref?.role)
      const target = role === 'first_frame' ? firstFramePaths : role === 'last_frame' ? lastFramePaths : role === 'reference_image' ? referenceImagePaths : role === 'input_reference' ? inputReferencePaths : undefined
      if (!path || !role || !target) continue
      const index = Math.max(0, Math.min(target.length, asNumber(ref?.index) ?? target.length))
      target.splice(index, 0, path)
      orderedSlots.push({ bucket: role, sourceId: 'param:unlinked:' + index, sourceIndex: index, role, filePath: path })
    }
  }

  // Structured wires/paths take precedence. Raw supported reference fields are used only when the role is otherwise empty.
  const addExtraRefs = (key: string, target: string[]) => {
    if (target.length) return
    const raw = params[key]
    if (raw === undefined || raw === '') return
    const list = Array.isArray(raw) ? raw : [raw]
    for (const value of list) {
      if (typeof value !== 'string' || !value.trim()) throw new ReferenceContractError(`参考素材字段 ${key} 格式无效。`)
      target.push(value.trim())
      orderedSlots.push({ bucket: key, sourceId: 'param:' + key, sourceIndex: target.length - 1, role: key, filePath: value.trim() })
    }
  }
  addExtraRefs('first_frame', firstFramePaths)
  addExtraRefs('last_frame', lastFramePaths)
  addExtraRefs('reference_image', referenceImagePaths)
  addExtraRefs('input_reference', inputReferencePaths)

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
  const hasMissingLocalFile = slotSignatures.some(s => !s.ok) || incomingEdges.some(edge => !store.resolveNodeOutputFile(edge.source, edge.sourceIndex))
  const taskInputSignature = createHash('sha256')
    .update(
      JSON.stringify({
        workspaceDir,
        nodeId,
        kind: 'video',
        model: targetVideoModel,
        prompt: node.prompt, params,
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
  workspaceDir: string
  nodeId: string
  forceUploadAllLocals?: boolean
  extraReferenceAudioUrl?: string
}): Promise<void> {
  const {
    ctx,
    config,
    store,
    workspaceDir,
    nodeId,
    forceUploadAllLocals,
    extraReferenceAudioUrl,
  } = options
  const initialNode = store.getNode(nodeId)
  if (!initialNode) return

  store.cancelNodeTask(nodeId)
  const controller = new AbortController()
  store.registerTaskController(nodeId, controller)
  const finish = (patch: Partial<CanvasNode>) => store.patchNode(nodeId, patch, controller, submittedVideoTaskId)

  const initialParams = initialNode.params ?? {}
  const requestedCount = initialNode.kind === 'image' ? (asNumber(initialParams.n) ?? 1) : 1

  if (initialNode.status !== 'running') {
    await store.patchNode(nodeId, {
      status: 'running',
      taskStage: initialNode.kind === 'video' ? 'submitting' : undefined,
      taskId: undefined,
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
  let videoCompleted = false

  try {
    // Capture input roles and paths before any asynchronous credential discovery.
    const snapshotPromise = resolveCanvasNodeTaskInputs(store, config, nodeId, workspaceDir, extraReferenceAudioUrl)
    const configPromise = loadEffectiveImageHostState(config.imageHost)
    const [taskSnapshot, initialHost] = await Promise.all([snapshotPromise, configPromise])
    if (!taskSnapshot) return

    if (taskSnapshot.hasMissingLocalFile) throw new ReferenceContractError('参考素材缺失，请检查连线。')
    const initialConfigVersion = initialHost.configVersion
    const endpoint = await resolveLyRouterEndpoint(ctx)
    const saveTarget = await resolveEffectiveMediaSaveTarget({ sessionWorkspaceDir: workspaceDir, defaultOutputDir: config.outputDir, mediaKind: initialNode.kind })
    const verifyTask = async () => {
      controller.signal.throwIfAborted()
      const current = await resolveCanvasNodeTaskInputs(store, config, nodeId, workspaceDir, extraReferenceAudioUrl)
      if (!current || current.hasMissingLocalFile ||
          current.taskInputSignature !== taskSnapshot.taskInputSignature ||
          (await loadEffectiveImageHostState(config.imageHost)).configVersion !== initialConfigVersion) {
        throw new ReferenceContractError('参考素材或托管配置已变化，请重新发起生成。')
      }
      controller.signal.throwIfAborted()
    }
    const uploadProgress = (done: number, total: number) => {
      if (!controller.signal.aborted) void store.patchNode(nodeId, { uploadProgress: `正在上传参考素材 ${done}/${total}` }, controller)
    }

    await verifyTask()
    const node = taskSnapshot.node
    const params = node.params ?? {}
    const client = new LyRouterClient(endpoint, config, { clientSource: 'canvas', beforeSubmit: async () => {
      await verifyTask()
      store.assertWritable()
    } })

    if (node.kind === 'image') {
      const connectedInputs = taskSnapshot.imageConnectedInputs ?? []

      // Case A: Standalone text-to-image with zero connected references
      if (connectedInputs.length === 0) {
        await verifyTask()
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
        await finish({
          status: 'completed',
          model: result.model,
          fileWorkspaceDir: workspaceDir,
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
          lyrouterApiKey: endpoint.apiKey,
        workspaceDir,
        model: targetModel,
        modelMeta,
        sourceInputs: orderedSourcePaths,
        maskInput: maskEntry?.filePath,
        size: asString(params.size),
        extraParams: params,
        forceUploadAllLocals: Boolean(forceUploadAllLocals),
        purpose: forceUploadAllLocals ? 'retry-after-direct-rejection' : 'image-edit',
        nodeId,
        taskKind: 'image',
        taskInputSignature: taskSnapshot.taskInputSignature,
        expectedInputCount: taskSnapshot.inputCount,
        beforeUpload: verifyTask, onUploadProgress: uploadProgress,
        signal: controller.signal,
      })

      const runEditGroup = async (grp: typeof preparedGroup) => {
        await verifyTask()
        await store.patchNode(nodeId, { uploadProgress: undefined })
        return client.editImage(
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

      }
      let result
      try {
        result = await runEditGroup(preparedGroup)
      } catch (err) {
        const unhosted = preparedGroup.sources.filter(
          r => !r.isPublicUrl,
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
          lyrouterApiKey: endpoint.apiKey,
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
              beforeUpload: verifyTask, onUploadProgress: uploadProgress,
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
              localPaths: unhosted.flatMap(r => r.localAbsPath ? [r.localAbsPath] : []),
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
      await finish({
        status: 'completed',
        model: result.model,
        fileWorkspaceDir: workspaceDir,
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
          lyrouterApiKey: endpoint.apiKey,
      workspaceDir,
      model: targetVideoModel,
      firstFrameInputs: firstFramePaths,
      lastFrameInputs: lastFramePaths,
      referenceImageInputs: referenceImagePaths,
      inputReferenceInputs: inputReferencePaths,
      referenceAudioInput: referenceAudioPath,
      forceUploadAllLocals: Boolean(forceUploadAllLocals),
      purpose: forceUploadAllLocals ? 'retry-after-direct-rejection' : 'video-generate',
      nodeId,
      taskKind: 'video',
      taskInputSignature: taskSnapshot.taskInputSignature,
      expectedInputCount: taskSnapshot.inputCount,
      extraReferenceAudioUrl,
      beforeUpload: verifyTask, onUploadProgress: uploadProgress,
      signal: controller.signal,
    })

    const submitPreparedVideo = async (prepVid: typeof preparedVideo) => {
      await verifyTask()
      await store.patchNode(nodeId, { uploadProgress: undefined })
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
      const unhosted = [preparedVideo.firstFrame, preparedVideo.lastFrame, ...preparedVideo.referenceImages].filter((r): r is NonNullable<typeof r> => Boolean(r && !r.isPublicUrl))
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
          lyrouterApiKey: endpoint.apiKey,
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
            beforeUpload: verifyTask, onUploadProgress: uploadProgress,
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
            localPaths: unhosted.flatMap(r => r.localAbsPath ? [r.localAbsPath] : []),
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
    await store.patchNode(nodeId, { taskId: submitted.id, status: 'running', ...videoTaskProgress(submitted) }, controller)

    const finished = await client.waitForVideoAndDownload({
      taskId: submitted.id,
      initialState: submitted,
      workspaceDir,
      outputDir: saveTarget.effectiveDir,
      onProgress: async state => {
        if (controller.signal.aborted || isVideoTerminalFailure(state.status)) return
        const progress = videoTaskProgress(state)
        if (progress.taskStage === 'downloading') videoCompleted = true
        await store.patchNode(nodeId, {
          status: 'running',
          ...progress,
        }, controller, submitted.id)
      },
      signal: controller.signal,
    })

    await finish({
      status: 'completed',
      fileWorkspaceDir: workspaceDir,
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
    if (submittedVideoTaskId) {
      await finish(videoFailurePatch(submittedVideoTaskId, err, videoCompleted, controller.signal.aborted))
    } else if (err instanceof ImageHostRequiredError) {
      await finish({
        status: 'failed',
        error: redactSensitiveUrls(err.message),
        errorCode: 'IMAGE_HOST_REQUIRED',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: err.localPaths.map(p => basename(p)),
      })
    } else {
      await finish({
        status: 'failed',
        error: redactSensitiveUrls(err instanceof Error ? err.message : String(err)),
        errorCode: 'GENERIC',
        pendingHostPlanId: undefined,
        missingHostLocalPaths: undefined,
      })
    }
  } finally {
    store.clearTaskController(nodeId, controller)
  }
}

export function createStudioRequestHandler(
  ctx: Context,
  config: LyRouterMediaConfig,
  store: CanvasStore,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  // The shared board's current directory changes whenever another agent runs.
  // Bind each request (and its async continuation) to its own conversation.
  const initialWorkspace = store.getWorkspaceDir()
  const submissions = new Set<string>()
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
        const warning = store.getPersistenceWarning()
        if (warning) sendEvent({ type: 'board:warning', message: warning })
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

      const needsWorkspace = subPath === '/status' || subPath === '/storage' || subPath === '/storage/reveal'
        || subPath === '/prompt/enhance' || subPath.startsWith('/upload') || subPath.startsWith('/tasks/')
        || (subPath.startsWith('/nodes/') && (method === 'POST' || method === 'DELETE'))
      const workspaceDir = needsWorkspace
        ? await resolveStudioWorkspace(ctx, req.headers?.['x-lyrouter-session'], initialWorkspace)
        : initialWorkspace

      // 4. Status, credential save, storage settings, external open & plugin version check
      if (method === 'GET' && subPath === '/status') {
        const [credential, imageHost, storage] = await Promise.all([
          describeLyRouterCredentialStatus(ctx),
          describeImageHostStatus(ctx, config.imageHost),
          describeStorageStatus(workspaceDir, config.outputDir),
        ])
        sendJson(res, 200, {
          pluginVersion: LYROUTER_PLUGIN_VERSION,
          credential,
          imageHost,
          storage,
          defaults: {
            defaultImageModel: config.defaultImageModel,
            defaultEditModel: config.defaultEditModel,
            defaultVideoModel: config.defaultVideoModel,
            outputDir: config.outputDir,
          },
          workspaceDir,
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
        invalidateModelCatalog()
        const credential = await describeLyRouterCredentialStatus(ctx)
        sendJson(res, 200, { ok: true, credential })
        return
      }

      if (method === 'GET' && subPath === '/storage') {
        const storage = await describeStorageStatus(workspaceDir, config.outputDir)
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
        const storage = await describeStorageStatus(workspaceDir, config.outputDir)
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
        const storage = await describeStorageStatus(workspaceDir, config.outputDir)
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
        const result = await checkPluginLatestVersion(parsedUrl.searchParams.get('force') === 'true')
        sendJson(res, 200, result)
        return
      }

      // 5. Multimodal & Chat models endpoints
      if (method === 'GET' && subPath === '/models') {
        if (parsedUrl.searchParams.get('force') === 'true') invalidateModelCatalog()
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
          preset: resolvePromptEnhancePreset(body.preset),
          targetModel: asString(body.targetModel),
          aspectRatio: asString(body.aspectRatio),
          size: asString(body.size),
          transparentBackground: asBoolean(body.transparentBackground),
          generateAudio: asBoolean(body.generateAudio),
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
          sendJson(res, 200, { ok: true, edge: updated })
          return
        }
        if (method === 'DELETE') {
          const existingEdge = store.getSnapshot().edges.find(e => e.id === edgeId)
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

      // 10. Node lifecycle and retired approval routes
      // Old approval endpoints are retired and cannot start or modify tasks.
      if (/^\/nodes\/[^/]+\/host-(plan|decision)$/.test(subPath)) {
        sendJson(res, 410, { error: '旧版素材授权已失效，请重新发起生成。' })
        return
      }

      const retryDownloadMatch = /^\/nodes\/([^/]+)\/retry-download$/.exec(subPath)
      if (method === 'POST' && retryDownloadMatch) {
        const nodeId = decodeURIComponent(retryDownloadMatch[1]!)
        await store.ensureLoaded()
        const existing = store.getNode(nodeId)
        if (!existing) {
          sendJson(res, 404, { error: 'Node not found' })
          return
        }
        if (existing.kind !== 'video' || !existing.taskId) {
          sendJson(res, 400, { error: '该节点没有可重新下载的远端视频任务 ID。' })
          return
        }
        if (submissions.has(nodeId) || store.hasActiveTask(nodeId)) {
          sendJson(res, 409, { error: '该卡片已有正在执行的任务。' })
          return
        }
        submissions.add(nodeId)
        try {
          const priorErrorCode = existing.errorCode
          const updated = await store.patchNode(nodeId, {
            status: 'running',
            taskStage: priorErrorCode === 'VIDEO_DOWNLOAD_FAILED' ? 'downloading' : 'queued',
            progress: undefined,
            error: undefined,
            errorCode: undefined,
            pendingHostPlanId: undefined,
            missingHostLocalPaths: undefined,
            createdAt: Date.now(),
          }, undefined, existing.taskId)
          if (!updated) {
            sendJson(res, 409, { error: '任务已变更，请重新选择要恢复的视频。' })
            return
          }
          sendJson(res, 202, { ok: true, node: updated })
          void executeCanvasVideoDownloadOnly({
            workspaceDir,
            ctx,
            config,
            store,
            nodeId,
            taskId: existing.taskId,
            priorErrorCode,
          })
        } finally {
          submissions.delete(nodeId)
        }
        return
      }

      const cancelMatch = /^\/nodes\/([^/]+)\/cancel$/.exec(subPath)
      if (method === 'POST' && cancelMatch) {
        const nodeId = decodeURIComponent(cancelMatch[1]!)
        const existing = store.getNode(nodeId)
        const cancelled = store.cancelNodeTask(nodeId)
        if (cancelled) {
          if (existing?.kind === 'video' && existing.taskId) {
            const patch = videoFailurePatch(existing.taskId, undefined, existing.taskStage === 'downloading', true)
            await store.patchNode(nodeId, patch, undefined, existing.taskId)
          } else {
            await store.patchNode(nodeId, {
              status: 'failed',
              errorCode: 'GENERIC',
              pendingHostPlanId: undefined,
              error: '用户已取消任务',
            })
          }
        }
        sendJson(res, 200, { ok: true, cancelled })
        return
      }

      const runMatch = /^\/nodes\/([^/]+)\/run$/.exec(subPath)
      if (method === 'POST' && runMatch) {
        const nodeId = decodeURIComponent(runMatch[1]!)
        const body = await readJsonBody(req)
        await store.ensureLoaded()
        const existing = store.getNode(nodeId)
        if (!existing) {
          sendJson(res, 404, { error: 'Node not found' })
          return
        }
        if (body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true) {
          sendJson(res, 410, { error: '旧版素材授权已失效，请刷新画布。' })
          return
        }
        if (canRecoverVideo(existing)) {
          sendJson(res, 409, { error: '该视频已有云端任务。请沿用原任务继续查询或下载，避免重复计费。' })
          return
        }
        if (submissions.has(nodeId) || existing.status === 'running' || store.hasActiveTask(nodeId)) {
          sendJson(res, 409, { error: '该卡片已有正在执行的任务。' })
          return
        }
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

        submissions.add(nodeId)
        try {
          const requestedCount = existing.kind === 'image' ? (asNumber(mergedParams.n) ?? 1) : 1
          const updated = await store.patchNode(nodeId, {
            status: 'running',
            taskStage: existing.kind === 'video' ? 'submitting' : undefined,
            taskId: undefined,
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


          sendJson(res, 202, { ok: true, node: updated })

          void executeCanvasNodeGraphTask({
            workspaceDir,
            ctx,
            config,
            store,
            nodeId,
            extraReferenceAudioUrl: asString(body.referenceAudioPath),
          })
        } finally {
          submissions.delete(nodeId)
        }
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
          const updated = await store.patchNode(nodeId, patch)
          if (!updated) {
            sendJson(res, 404, { error: 'Node not found' })
            return
          }
          sendJson(res, 200, { ok: true, node: updated })
          return
        }
        if (method === 'DELETE') {
          const deleteFiles = parsedUrl.searchParams.get('deleteFiles') === 'true'
          const storage = await describeStorageStatus(workspaceDir, config.outputDir)
          const allowedDeleteRoots = [
            workspaceDir,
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

      if (method === 'POST' && subPath === '/upload-binary') {
        const mime = (req.headers['content-type'] ?? '').split(';')[0]
        const mediaKind = mime.startsWith('video/') ? 'video' : 'image'
        const allowed = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'video/mp4', 'video/quicktime', 'video/webm']
        if (!allowed.includes(mime)) {
          sendJson(res, 415, { error: '不支持此素材格式。' })
          return
        }
        const limit = 512 * 1024 * 1024
        if (Number(req.headers['content-length']) > limit) {
          sendJson(res, 413, { error: '本地导入单文件上限为 512 MiB。' })
          return
        }
        const saveTarget = await resolveEffectiveMediaSaveTarget({
          sessionWorkspaceDir: workspaceDir, defaultOutputDir: config.outputDir, mediaKind,
        })
        const path = await prepareOutputFilePath({
          workspaceDir, defaultOutputDir: saveTarget.effectiveDir,
          prefix: 'upload', ext: inferExtensionFromMime(mime),
        })
        const partial = path + '.part'
        let size = 0
        let saved = false
        let committed = false
        try {
          await pipeline(req, new Transform({
            transform(chunk, _encoding, callback) {
              size += chunk.length
              callback(size > limit ? new Error('本地导入单文件上限为 512 MiB。') : null, chunk)
            },
          }), createWriteStream(partial, { flags: 'wx' }))
          const inspected = await inspectMediaFile(partial)
          if (inspected.mime !== mime || size !== inspected.size || !size) throw new Error('文件内容与声明的媒体格式不一致。')
          if (mediaKind === 'video') await validateVideoFile(partial, mime)
          else validateImageBuffer(await readFile(partial), mime)
          if (res.destroyed) throw new Error('导入已取消。')
          await rename(partial, path)
          saved = true
          const node = await store.upsertNode({
            id: store.createNodeId('up'), kind: mediaKind, status: 'completed',
            prompt: basename(parsedUrl.searchParams.get('fileName') ?? '本地上传素材'),
            model: 'local-upload', params: {}, fileWorkspaceDir: workspaceDir, filePaths: [path], selectedIndex: 0,
            byteSize: size, source: 'upload', position: store.pickNextPosition(), createdAt: Date.now(),
          })
          committed = true
          sendJson(res, 200, { ok: true, node })
        } finally {
          await unlink(partial).catch(() => undefined)
          if (saved && !committed) await unlink(path).catch(() => undefined)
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
          sessionWorkspaceDir: workspaceDir,
          defaultOutputDir: config.outputDir,
          mediaKind,
        })
        const filePath = await prepareOutputFilePath({
          workspaceDir,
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
          fileWorkspaceDir: workspaceDir,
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
        void executeCanvasNodeGraphTask({ ctx, config, store, workspaceDir, nodeId: node.id })
        return
      }

      if (method === 'POST' && subPath === '/tasks/edit') {
        const body = await readJsonBody(req)
        if (body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true) {
          sendJson(res, 410, { error: '旧版素材授权已失效，请刷新画布。' })
          return
        }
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
        void executeCanvasNodeGraphTask({
          workspaceDir,
          ctx,
          config,
          store,
          nodeId: node.id,
        })
        return
      }

      if (method === 'POST' && subPath === '/tasks/video') {
        const body = await readJsonBody(req)
        if (body.requestTempHostConsent === true || body.allowExplicitFreeTemp === true) {
          sendJson(res, 410, { error: '旧版素材授权已失效，请刷新画布。' })
          return
        }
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
          taskStage: 'submitting',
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
        void executeCanvasNodeGraphTask({
          workspaceDir,
          ctx,
          config,
          store,
          nodeId: node.id,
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
