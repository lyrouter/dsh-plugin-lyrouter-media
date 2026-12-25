import { audioSlots, audioPrompt, withoutVideoMedia } from '../audio-references.js'
import { bindVideoInputs, resolveAudioInputs } from './audio-inputs.js'
import { isVideoReferenceRole } from '../canvas-roles.js'
import { hasVideoDimensionContract, videoTaskType } from '../video-dimensions.js'
import { canvasReferences, type CanvasSourcePaths } from '../canvas-params.js'
import { mapVideoPaths, missingReferenceWarning } from '../replay-references.js'
import { resolveImageDimensions } from '../image-dimensions.js'
import { DIMENSION_KEYS, canvasInputRole, canvasOverrideError, dimensionSource, resolveDockDimensions } from '../canvas-dimensions.js'
import {
  canvasExtraParams, hasImageDimensionContract, legacyFlashPreset, normalizePixels,
  resolveModelDimensionConfig, videoReferenceProfile,
} from '../param-profiles.js'
import { resolveStudioWorkspace } from './workspace.js'
import { checkPluginLatestVersion } from './version-check.js'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { inspectAudioBuffer, MAX_AUDIO_BYTES, normalizeAudioMime } from '../audio-inspection.js'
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
import { IncompleteEnhancementError } from '../prompt-enhance.js'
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
  bindImageInputs,
  bindImagePath,
  enrichUpstreamReferenceError,
  prepareImageEditGroup,
  prepareVideoReferences,
  preparedVideoFields,
  orderedReferences,
  singleOrList,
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
  'reference_audio',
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
  '.mov': 'video/quicktime',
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

// A partial picker update is not a decision to discard a missing input or
// the other saved paths in its group. The dock sends [] after explicit removal.
function retainReplayInputs(existing: Record<string, unknown>, updated: Record<string, unknown>) {
  if (!missingReferenceWarning(existing)) return updated
  const next = { ...updated }
  for (const key of ['_missingReferences', '_agentUnlinkedImageRefs', '_agentUnlinkedVideoRefs',
    '_imagePath', '_referenceImagePath', '_referenceImagePaths', '_inputReferencePath', 'reference_image', 'input_reference',
    '_firstFramePath', '_lastFramePath', 'first_frame', 'last_frame',
    '_needsFirstFrame', '_needsLastFrame', '_needsMask', '_needsSourceImage']) {
    if (existing[key] != null && next[key] == null) next[key] = existing[key]
  }
  if (!Array.isArray(next._missingReferences)) next._missingReferences = existing._missingReferences
  return next
}

function mergeCanvasParams(model: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, videoPaths?: Record<string, unknown>) {
  const missing = missingReferenceWarning(params)
  if (missing) throw new ReferenceContractError(missing)
  // Check both sources before spreading. In particular, a JSON null must not
  // turn an edit into a billed text-to-video request or erase selected clips.
  const fields = canvasExtraParams(model, extra)
  const conflict = canvasOverrideError(model, params, fields)
  if (conflict) throw new ReferenceContractError(conflict)
  const merged = { ...params, ...fields }
  if (videoPaths) {
    // Retain the original paths on the card for retries, never upload URLs.
    const addPaths = (field: string, key: string, ...sources: unknown[]) => {
      if (sources.every(v => v == null)) return
      const paths = orderedReferences(field, merged[key], ...sources)
      if (paths.length) merged[key] = key === '_referenceImagePaths' ? paths : singleOrList(paths)
    }
    addPaths('first_frame', '_firstFramePath', videoPaths.firstFramePath)
    addPaths('last_frame', '_lastFramePath', videoPaths.lastFramePath)
    addPaths('reference_image', '_referenceImagePaths', videoPaths.referenceImagePaths, videoPaths.referenceImagePath)
    addPaths('input_reference', '_inputReferencePath', videoPaths.inputReferencePaths, videoPaths.inputReferencePath)
    addPaths('reference_audio', 'reference_audio', videoPaths.referenceAudioPaths, videoPaths.referenceAudioPath)
  }
  return merged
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
    referenceAudioPath?: string | string[]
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
): Promise<ResolvedCanvasTaskInputs | undefined> {
  const node = store.getNode(nodeId)
  if (!node) return undefined
  if (node.kind === 'audio') throw new ReferenceContractError('音频素材只能用作视频参考。')

  const incomingEdges = store.getIncomingEdges(nodeId)
  const params = node.params ?? {}
  const missing = missingReferenceWarning(params)
  if (missing) throw new ReferenceContractError(missing)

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
    // A retained extra image cannot take the place of a lost inline base.
    const hasSource = connectedInputs.some(x => x.role === 'edit_source')
    if (fallbackImagePath && !hasSource) {
      connectedInputs.push({
        sourceId: 'param:_imagePath',
        sourceIndex: 0,
        role: 'edit_source',
        filePath: fallbackImagePath,
      })
    }
    if (params._needsSourceImage === true && !hasSource && !fallbackImagePath) {
      throw new ReferenceContractError('无法恢复原底图，请重新添加底图后再生成。')
    }
    if (params._needsMask === true && !connectedInputs.some(x => x.role === 'mask')) {
      throw new ReferenceContractError('无法恢复原蒙版，请重新添加蒙版后再生成。')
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

  const profile = videoReferenceProfile(targetVideoModel)
  const addStoredPaths = (role: string, target: string[], ...keys: string[]) => {
    const paths = orderedReferences(role, ...keys.map(key => params[key]))
    paths.forEach((filePath, sourceIndex) => {
      target.push(filePath)
      orderedSlots.push({ bucket: role, sourceId: 'param:' + keys[0], sourceIndex, role, filePath })
    })
  }
  addStoredPaths('first_frame', firstFramePaths, '_firstFramePath')
  addStoredPaths('last_frame', lastFramePaths, '_lastFramePath')
  addStoredPaths('reference_image', referenceImagePaths, '_referenceImagePaths', '_referenceImagePath')
  addStoredPaths('input_reference', inputReferencePaths, '_inputReferencePath')
  const audioInputs = resolveAudioInputs(store, nodeId, params)
  const referenceAudioPath = singleOrList(audioInputs.map(item => item.path))
  audioInputs.forEach(({ path, sourceId }, sourceIndex) => {
    orderedSlots.push({ bucket: 'reference_audio', sourceId, sourceIndex, role: 'reference_audio', filePath: path })
  })

  for (const edge of incomingEdges) {
    if (edge.role === 'reference_audio') continue
    const srcNode = store.getNode(edge.source)
    const srcFile = store.resolveNodeOutputFile(edge.source, edge.sourceIndex)
    if (!srcFile) continue
    const sourceIndex = edge.sourceIndex ?? srcNode?.selectedIndex ?? 0
    if (isVideoReferenceRole(edge.role) || srcNode?.kind === 'video') {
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
      const target = role === 'first_frame' ? firstFramePaths : role === 'last_frame' ? lastFramePaths : role === 'reference_image' ? referenceImagePaths : isVideoReferenceRole(role) ? inputReferencePaths : undefined
      if (!path || !role || !target) continue
      const index = Math.max(0, Math.min(target.length, asNumber(ref?.index) ?? target.length))
      target.splice(index, 0, path)
      orderedSlots.push({ bucket: role, sourceId: 'param:unlinked:' + index, sourceIndex: index, role, filePath: path })
    }
  }

  // When raw JSON duplicates a wired or saved role, require identical slots in
  // identical order. Older cards may include an inline copy of a local frame.
  const inlineFrames = new Map<string, string>()
  const addExtraRefs = (key: string, target: string[]) => {
    if (!target.length) return addStoredPaths(key, target, key)
    if (!profile) return
    const raw = orderedReferences(key, params[key])
    if ((key === 'first_frame' || key === 'last_frame') && target.length === 1 && raw.length === 1 &&
        !/^(?:https?:|data:|asset:)/i.test(target[0]) && /^data:image\/[^,]+;base64,/i.test(raw[0])) {
      inlineFrames.set(key, createHash('sha256').update(Buffer.from(raw[0].slice(raw[0].indexOf(',') + 1), 'base64')).digest('hex'))
      return
    }
    orderedReferences(key, target, raw)
  }
  addExtraRefs('first_frame', firstFramePaths)
  if (params._needsFirstFrame === true && !firstFramePaths.length) {
    throw new ReferenceContractError('原首帧未保存或无法确认来源，请重新添加首帧后再生成。')
  }
  addExtraRefs('last_frame', lastFramePaths)
  if (params._needsLastFrame === true && !lastFramePaths.length) {
    throw new ReferenceContractError('原尾帧未保存或无法确认来源，请重新添加尾帧后再生成。')
  }
  addExtraRefs('reference_image', referenceImagePaths)
  addExtraRefs('input_reference', inputReferencePaths)

  const slotSignatures = await Promise.all(
    orderedSlots.map(async (item, idx) => {
      const digest = await digestCanvasInputRef(workspaceDir, item.filePath)
      if (item.bucket === 'reference_audio') {
        const expected = audioInputs[item.sourceIndex]?.sha256
        if (!digest.ok || (expected && !digest.sig.endsWith(':' + expected))) {
          throw new ReferenceContractError('原音频已变化或找不到，请重新选择音频 ' + (item.sourceIndex + 1) + '。')
        }
      }
      const inlineHash = inlineFrames.get(item.bucket)
      if (digest.ok && inlineHash && !digest.sig.endsWith(':' + inlineHash)) {
        throw new ReferenceContractError('内联图片与所选帧不一致，请只保留一种指定方式。')
      }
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
}): Promise<void> {
  const {
    ctx,
    config,
    store,
    workspaceDir,
    nodeId,
    forceUploadAllLocals,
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
    const snapshotPromise = resolveCanvasNodeTaskInputs(store, config, nodeId, workspaceDir)
    const configPromise = loadEffectiveImageHostState(config.imageHost)
    const [taskSnapshot, initialHost] = await Promise.all([snapshotPromise, configPromise])
    if (!taskSnapshot) return

    if (taskSnapshot.hasMissingLocalFile) throw new ReferenceContractError('参考素材缺失，请检查连线。')
    const initialConfigVersion = initialHost.configVersion
    const endpoint = await resolveLyRouterEndpoint(ctx)
    const saveTarget = await resolveEffectiveMediaSaveTarget({ sessionWorkspaceDir: workspaceDir, defaultOutputDir: config.outputDir, mediaKind: initialNode.kind })
    const verifyTask = async () => {
      controller.signal.throwIfAborted()
      const current = await resolveCanvasNodeTaskInputs(store, config, nodeId, workspaceDir)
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
    if (node.kind === 'audio') throw new ReferenceContractError('音频素材不能提交生成。')
    const kind = node.kind
    const params = node.params ?? {}
    const submittedOptions = (submitted?: Record<string, unknown>, used: CanvasSourcePaths = {}) => ({
      ...(kind === 'video' ? withoutVideoMedia(submitted) : submitted), ...canvasReferences(kind, params, used),
    })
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
            n: asNumber(params.n),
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
          params: submittedOptions(result.submittedParams),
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
          `改图最多只能连接 1 张蒙版 (mask)，当前连接了 ${maskEntries.length} 张。`,
        )
      }
      const maskEntry = maskEntries[0]
      const nonMaskInputs = connectedInputs.filter(x => x.role !== 'mask')
      if (nonMaskInputs.length === 0) {
        throw new ReferenceContractError(
          '当前卡片只有蒙版 (mask)，请至少连接 1 张源图。',
        )
      }
      const sourceEntry =
        nonMaskInputs.find(x => x.role === 'edit_source') ?? nonMaskInputs[0]!
      const extraEntries = nonMaskInputs.filter(x => x !== sourceEntry)
      const orderedSourcePaths = [
        sourceEntry.filePath,
        ...extraEntries.map(e => e.filePath),
      ]

      if (hasImageDimensionContract(targetModel)) resolveImageDimensions(targetModel, params, true, Boolean(maskEntry))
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
        params: submittedOptions(result.submittedParams, { sourceImage: sourceEntry.filePath, mask: maskEntry?.filePath }),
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
      taskType: videoTaskType(targetVideoModel, params),
      forceUploadAllLocals: Boolean(forceUploadAllLocals),
      purpose: forceUploadAllLocals ? 'retry-after-direct-rejection' : 'video-generate',
      nodeId,
      taskKind: 'video',
      taskInputSignature: taskSnapshot.taskInputSignature,
      expectedInputCount: taskSnapshot.inputCount,
      beforeUpload: verifyTask, onUploadProgress: uploadProgress,
      signal: controller.signal,
    })

    const submitPreparedVideo = async (prepVid: typeof preparedVideo) => {
      await verifyTask()
      await store.patchNode(nodeId, { uploadProgress: undefined })
      const extraParams = { ...params }
      // Prepared URLs replace raw file paths only after every slot has been inspected.
      for (const field of ['first_frame', 'last_frame', 'reference_image', 'input_reference', 'reference_audio']) {
        delete extraParams[field]
      }
      return client.submitVideoTask(
        {
          prompt: audioPrompt(node.prompt),
          model: targetVideoModel,
          seconds: asNumber(params.seconds ?? params.duration),
          size: asString(params.size),
          ratio: asString(params.ratio),
          resolution: asString(params.resolution),
          ...preparedVideoFields(prepVid),
          generateAudio: asBoolean(params.generate_audio),
          returnLastFrame: asBoolean(params.return_last_frame),
          seed: asNumber(params.seed),
          enhancePrompt: asBoolean(params.enhance_prompt),
          watermark: asBoolean(params.watermark),
          extraParams,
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
        ...preparedVideo.referenceAudios,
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
            taskType: videoTaskType(targetVideoModel, params),
            forceUploadAllLocals: true,
            purpose: 'retry-after-direct-rejection',
            nodeId,
            taskKind: 'video',
            taskInputSignature: taskSnapshot.taskInputSignature,
            expectedInputCount: taskSnapshot.inputCount,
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
    await store.patchNode(nodeId, {
      taskId: submitted.id, status: 'running', ...videoTaskProgress(submitted),
      params: submittedOptions(submitted.submittedParams, { firstFrame: firstFramePaths[0], lastFrame: lastFramePaths[0] }),
    }, controller)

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
        || (subPath.startsWith('/nodes/') && (method === 'POST' || method === 'PATCH' || method === 'DELETE'))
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
          preserveSlot: body.preserveSlot === true && store.getNode(source)?.kind === 'audio',
          source,
          target,
          role,
          label: asString(body.label),
          sourceIndex: asNumber(body.sourceIndex),
        })
        sendJson(res, 200, { ok: true, edge, node: store.getNode(target) })
        return
      }

      if (method === 'POST' && subPath === '/edges/batch') {
        const body = await readJsonBody(req)
        const target = asString(body.target)
        if (!target || !Array.isArray(body.inputs) || !body.inputs.length) {
          sendJson(res, 400, { error: '请选择素材与目标卡片。' })
          return
        }
        const edges = await store.connectBatch(target, body.inputs.map(input => ({
          sourceNodeId: asString(input?.sourceNodeId) ?? '', sourceIndex: asNumber(input?.sourceIndex),
        })))
        sendJson(res, 200, { ok: true, edges, node: store.getNode(target) })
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
          const deleted = await store.deleteEdge(edgeId)
          sendJson(res, 200, { ok: true, deleted })
          return
        }
      }

      const convertFrames = /^\/nodes\/([^/]+)\/reference-images$/.exec(subPath)
      if (method === 'POST' && convertFrames) {
        const body = await readJsonBody(req)
        const id = decodeURIComponent(convertFrames[1]!)
        const extra = mapVideoPaths(asRecord(body.extra) ?? {}, path => bindImagePath(path, workspaceDir))
        const updated = Array.isArray(body.expected) && !submissions.has(id)
          ? await store.convertVideoFrames(id, body.expected, extra) : undefined
        if (!updated) {
          sendJson(res, 409, { error: '卡片或素材已变化，请重新选择卡片后再转换。' })
          return
        }
        sendJson(res, 200, { ok: true, ...updated })
        return
      }

      // 9. Draft Node Creation (Drag-to-Spawn / Double-Click Blank / Batch Connect)
      if (method === 'POST' && subPath === '/nodes/draft') {
        const body = await readJsonBody(req)
        if (body.kind === 'audio') throw new ReferenceContractError('请通过上传素材导入音频。')
        const kind: CanvasNode['kind'] = body.kind === 'video' ? 'video' : 'image'
        const connectFrom = Array.isArray(body.connectFrom)
          ? (body.connectFrom as Array<{
              sourceNodeId?: string
              edgeId?: string
              role?: string
              label?: string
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

        const params = asRecord(body.params) ?? {}
        const created = await store.createDraftWithEdges({
          id: store.createNodeId(kind === 'video' ? 'vid' : 'img'),
          kind, status: 'draft',
          prompt: typeof body.prompt === 'string' ? body.prompt : '',
          model: asString(body.model) || defaultModel,
          params: kind === 'video' ? await bindVideoInputs(params, workspaceDir) : bindImageInputs(params, workspaceDir),
          source: 'canvas', position, createdAt: Date.now(),
        }, connectFrom.map(item => ({
          sourceNodeId: asString(item.sourceNodeId) ?? '', role: asEdgeRole(item.role),
          label: asString(item.label), sourceIndex: asNumber(item.sourceIndex), edgeId: asString(item.edgeId),
        })))
        sendJson(res, 200, { ok: true, ...created })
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
          sendJson(res, 400, { error: '该卡片没有可重新下载的远端视频任务 ID。' })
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
        if (existing.kind === 'audio') throw new ReferenceContractError('音频素材只能用作视频参考。')
        const nextModel = asString(body.model) ?? existing.model
        const incomingParams = asRecord(body.params)
        const incomingExtra = asRecord(body.extraParams)
        let selected = incomingParams ? retainReplayInputs(existing.params, incomingParams) : existing.params
        // Retry can bypass the picker. Only repair unchanged historical specs,
        // never a newly entered conflict or an explicit advanced override.
        const video = existing.kind === 'video'
        const unchanged = nextModel === existing.model && DIMENSION_KEYS.every(key =>
          selected[key] === existing.params[key] && !Object.hasOwn(incomingExtra ?? {}, key))
        const rawSize = selected.size ?? selected.resolution
        const savedPixels = typeof rawSize === 'string' && normalizePixels(rawSize) &&
          (existing.status === 'completed' || legacyFlashPreset(nextModel, rawSize))
        const legacyHints = !rawSize && !selected.area && !(selected.ratio && selected.aspect_ratio) &&
          (selected._uiTier || selected._uiRatio)
        if (unchanged && (savedPixels || legacyHints) &&
            (video ? hasVideoDimensionContract(nextModel) : hasImageDimensionContract(nextModel))) {
          const source = dimensionSource(nextModel, existing.kind, selected, store.getIncomingEdges(nodeId).map(e =>
            canvasInputRole(existing.kind, store.getNode(e.source)?.kind, e.role)))
          const config = resolveModelDimensionConfig(nextModel, video)
          try {
            selected = resolveDockDimensions(config, selected, source)
          } catch (err) {
            throw new ReferenceContractError(err instanceof Error ? err.message : '请重新选择画幅和档位。')
          }
        }
        if (video && !('_audioSlots' in selected) && !('reference_audio' in selected) && audioSlots(existing.params).length) {
          selected = { ...selected, _audioSlots: audioSlots(existing.params) }
        }
        let mergedParams = mergeCanvasParams(nextModel, selected, incomingExtra, video ? body : undefined)
        // Replacing picker options on a retry must not silently drop an inline input.
        for (const key of ['_needsFirstFrame', '_needsLastFrame', '_needsMask', '_needsSourceImage']) {
          if (existing.params[key] === true) mergedParams[key] = true
        }
        const nextPrompt = typeof body.prompt === 'string' ? body.prompt.trim() : existing.prompt
        const isUpscaleWithoutPrompt =
          nextModel.toLowerCase().includes('nano-banana-3') && mergedParams.task === 'UPSCALE'
        const isWanWithRef =
          nextModel.toLowerCase().includes('wan3.0') && store.getIncomingEdges(nodeId).some(edge => edge.role !== 'reference_audio')
        if (!nextPrompt.trim() && !isUpscaleWithoutPrompt && !isWanWithRef) {
          sendJson(res, 400, { error: '请输入提示词（也可点击「✨ AI 润色」自动构思生成）' })
          return
        }

        // Reserve before the first asynchronous media read. A second click can
        // otherwise pass the guard while a local audio file is being hashed.
        submissions.add(nodeId)
        try {
          if (video) mergedParams = await bindVideoInputs(mergedParams, workspaceDir, existing.params)
          else mergedParams = bindImageInputs(mergedParams, workspaceDir)
          if (store.getNode(nodeId) !== existing) {
            sendJson(res, 409, { error: '卡片已变化，请确认参考素材后重新提交。' })
            return
          }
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
            aspectRatio: undefined,
            dimensionSource: undefined,
          })


          sendJson(res, 202, { ok: true, node: updated })

          void executeCanvasNodeGraphTask({
            workspaceDir,
            ctx,
            config,
            store,
            nodeId,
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
            const old = store.getNode(nodeId)
            const updated = retainReplayInputs(old?.params ?? {}, body.params as Record<string, unknown>)
            patch.params = old?.kind === 'video' ? await bindVideoInputs(updated, workspaceDir, old.params) : bindImageInputs(updated, workspaceDir)
            if (old?.kind === 'video' && (submissions.has(nodeId) || store.hasActiveTask(nodeId))) {
              sendJson(res, 409, { error: '任务正在执行，请新建版本后调整参数。' })
              return
            }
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
        const declared = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
        const name = basename(parsedUrl.searchParams.get('fileName') || '本地上传素材')
        const byExtension = /\.mp3$/i.test(name) ? 'audio/mpeg' : /\.wav$/i.test(name) ? 'audio/wav' : undefined
        const audioMime = !declared || declared === 'application/octet-stream' ? byExtension : normalizeAudioMime(declared)
        if ((declared.startsWith('audio/') && !audioMime) || (byExtension && audioMime !== byExtension) ||
            (audioMime && /\.[^./]+$/.test(name) && !byExtension) || /\.m4a$/i.test(name)) {
          sendJson(res, 415, { error: '音频仅支持 MP3 或 WAV，请检查文件格式和扩展名。' })
          return
        }
        const mime = audioMime ?? declared
        const mediaKind = audioMime ? 'audio' : mime.startsWith('video/') ? 'video' : 'image'
        const allowed = ['audio/mpeg', 'audio/wav', 'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'video/mp4', 'video/quicktime', 'video/webm']
        if (!allowed.includes(mime)) {
          sendJson(res, 415, { error: '不支持此素材格式。' })
          return
        }
        const limit = audioMime ? MAX_AUDIO_BYTES : 512 * 1024 * 1024
        const tooLarge = audioMime ? '参考音频单个文件不能超过 15 MB。' : '本地导入单文件上限为 512 MiB。'
        if (Number(req.headers['content-length']) > limit) {
          sendJson(res, 413, { error: tooLarge })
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
              callback(size > limit ? new Error(tooLarge) : null, chunk)
            },
          }), createWriteStream(partial, { flags: 'wx' }))
          const inspected = await inspectMediaFile(partial).catch(() => undefined)
          if (inspected?.mime !== mime || !inspected || size !== inspected.size || !size) {
            sendJson(res, 415, { error: '文件内容与声明的媒体格式不一致。' })
            return
          }
          let durationMs: number | undefined
          if (audioMime) {
            const bytes = await readFile(partial)
            try {
              durationMs = inspectAudioBuffer(bytes, audioMime).durationMs
            } catch (err) {
              sendJson(res, 400, { error: err instanceof Error ? err.message : '请检查音频文件。' })
              return
            }
          } else if (mediaKind === 'video') await validateVideoFile(partial, mime)
          else validateImageBuffer(await readFile(partial), mime)
          if (res.destroyed) throw new Error('导入已取消。')
          await rename(partial, path)
          saved = true
          const node = await store.upsertNode({
            id: store.createNodeId('up'), kind: mediaKind, status: 'completed',
            prompt: name, ...(audioMime && { durationMs, sha256: inspected.sha256 }),
            model: 'local-upload', params: {}, fileWorkspaceDir: workspaceDir, filePaths: [path], selectedIndex: 0,
            byteSize: size, source: 'upload', position: store.pickNextPosition(), createdAt: Date.now(),
          })
          committed = true
          sendJson(res, 200, { ok: true, node })
        } catch (err) {
          if (size > limit) sendJson(res, 413, { error: tooLarge })
          else throw err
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
        if (/^audio\//i.test(mime)) {
          sendJson(res, 415, { error: '请从「上传素材」以文件方式导入 MP3 或 WAV 音频。' })
          return
        }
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
        const params = bindImageInputs(mergeCanvasParams(model, asRecord(body.params), asRecord(body.extraParams)), workspaceDir)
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
          createdAt: Date.now(),
        })

        sendJson(res, 202, { ok: true, node: store.getNode(node.id) })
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
        const imagePath = bindImagePath(asString(body.imagePath) ?? '', workspaceDir)
        const parentNodeIds = Array.isArray(body.parentNodeIds)
          ? body.parentNodeIds.filter((x): x is string => typeof x === 'string')
          : []
        const model = asString(body.model) || config.defaultEditModel
        const params = bindImageInputs(mergeCanvasParams(model, asRecord(body.params), asRecord(body.extraParams)), workspaceDir)
        const isUpscale = model.toLowerCase().includes('nano-banana-3') && params.task === 'UPSCALE'
        if ((!prompt && !isUpscale) || (!imagePath && parentNodeIds.length === 0)) {
          sendJson(res, 400, { error: '改图需要同时提供参考图片与编辑指令（UPSCALE 超分模式可省略提示词）' })
          return
        }

        // If caller supplied `imagePath` without `parentNodeIds`, resolve matching canvas node or preserve `_imagePath`
        await store.ensureLoaded()
        const resolvedParentIds = [...parentNodeIds]
        let matchedIndex: number | undefined
        if (imagePath && resolvedParentIds.length === 0) {
          const matched = store.findNodeOutputByFilePath(imagePath)
          if (matched) {
            resolvedParentIds.push(matched.node.id)
            matchedIndex = matched.sourceIndex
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
          createdAt: Date.now(),
        })

        for (let i = 0; i < resolvedParentIds.length; i++) {
          const pid = resolvedParentIds[i]!
          if (store.getNode(pid)) {
            await store.connectEdge({
              source: pid,
              target: node.id,
              role: i === 0 ? 'edit_source' : 'edit_extra',
              sourceIndex: matchedIndex,
            })
          }
        }

        sendJson(res, 202, { ok: true, node: store.getNode(node.id) })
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
        const params = await bindVideoInputs(mergeCanvasParams(model, asRecord(body.params), asRecord(body.extraParams), body), workspaceDir)
        const parentLinks = Array.isArray(body.parentLinks)
          ? (body.parentLinks as Array<{ nodeId?: string; label?: string; role?: string; sourceIndex?: number }>)
          : []
        const parentIds = parentLinks
          .map(l => l.nodeId)
          .filter((x): x is string => typeof x === 'string')

        const { node } = await store.createDraftWithEdges({
          id: store.createNodeId('vid'),
          kind: 'video',
          status: 'running',
          taskStage: 'submitting',
          prompt,
          model, params, requestedCount: 1, source: 'canvas',
          position: store.pickNextPosition(parentIds), createdAt: Date.now(),
        }, parentLinks.map(link => ({
          sourceNodeId: asString(link.nodeId) ?? '', role: asEdgeRole(link.role),
          label: asString(link.label), sourceIndex: asNumber(link.sourceIndex),
        })))

        sendJson(res, 202, { ok: true, node: store.getNode(node.id) })
        void executeCanvasNodeGraphTask({
          workspaceDir,
          ctx,
          config,
          store,
          nodeId: node.id,
        })
        return
      }

      sendJson(res, 404, { error: `Unknown LYRouter Studio API route: ${method} ${subPath}` })
    } catch (err) {
      if (err instanceof IncompleteEnhancementError) {
        sendJson(res, 502, { error: err.message, code: err.code })
        return
      }
      sendJson(res, err instanceof ReferenceContractError ? 400 : 500, {
        error: err instanceof Error ? err.message : String(err),
        code: err instanceof ReferenceContractError ? err.code : err instanceof ImageHostRequiredError ? 'IMAGE_HOST_REQUIRED' : 'INTERNAL_ERROR',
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
