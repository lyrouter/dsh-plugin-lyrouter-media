import { EDGE_ROLE_LABELS, isVideoReferenceRole, labelForRole, type CanvasEdgeRole } from './canvas-roles.js'
export { EDGE_ROLE_LABELS, type CanvasEdgeRole } from './canvas-roles.js'
import { draftOptions, planReferenceImages } from './canvas-params.js'
import { audioSlots, safeAudioParams, withAudioSlots, type AudioSlot } from './audio-references.js'
import { randomBytes } from 'node:crypto'
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { canvasInputRole, dimensionSource, type DimensionSource } from './canvas-dimensions.js'
import { hasVideoDimensionContract, resolveCanvasVideoRatio } from './video-dimensions.js'
import { resolveCanvasImageRatio, videoReferenceProfile } from './param-profiles.js'
import { bindImageInputs, bindImagePath, ReferenceContractError } from './reference-contract.js'
import { isTemporaryReference, mapVideoPaths, safeReplayReferences } from './replay-references.js'
import { inspectMediaFile } from './media-inspection.js'

export type CanvasNodeKind = 'image' | 'video' | 'audio'
export type CanvasNodeStatus = 'draft' | 'pending' | 'running' | 'completed' | 'failed'
export type CanvasNodeSource = 'canvas' | 'agent' | 'upload' | 'frame-capture'

export interface CanvasNode {
  id: string
  kind: CanvasNodeKind
  status: CanvasNodeStatus
  prompt: string
  model: string
  params: Record<string, unknown>
  /** Active / primary output file path on disk (kept synced with filePaths[selectedIndex]). */
  filePath?: string
  /** Directory for relative display paths, fixed at the time this output was written. */
  fileWorkspaceDir?: string
  relativePath?: string
  /** Multi-output file paths when n > 1 (e.g. 2x2 image grid inside a single card). */
  filePaths?: string[]
  relativePaths?: string[]
  /** Selected sub-image index inside `filePaths` (defaults to 0). */
  selectedIndex?: number
  /** Requested output count (e.g. 1, 2, 4) for progress display. */
  requestedCount?: number
  byteSize?: number
  durationMs?: number
  sha256?: string
  taskId?: string
  taskStage?: 'submitting' | 'queued' | 'rendering' | 'downloading'
  progress?: number
  uploadProgress?: string
  error?: string
  errorCode?:
    | 'IMAGE_HOST_REQUIRED'
    | 'IMAGE_HOST_CONSENT_REQUIRED'
    | 'VIDEO_POLL_FAILED'
    | 'VIDEO_DOWNLOAD_FAILED'
    | 'GENERIC'
  missingHostLocalPaths?: string[]
  pendingHostPlanId?: string
  source: CanvasNodeSource
  position: { x: number; y: number }
  /** Requested framing, independent of the returned file metadata. */
  aspectRatio?: string
  dimensionSource?: DimensionSource
  createdAt: number
  elapsedMs?: number
}

export interface CanvasEdge {
  id: string
  source: string
  target: string
  label: string
  role?: CanvasEdgeRole
  /** Optional sub-image index if `source` is a 2x2 multi-image card. */
  sourceIndex?: number
}

export interface CanvasConnection {
  sourceNodeId: string
  sourceIndex?: number
  role?: CanvasEdgeRole
  label?: string
  /** Existing ID only used for remapping an ordered audio slot into a branch. */
  edgeId?: string
}

function ensureAudioCard(node: CanvasNode, existing?: CanvasNode) {
  if (node.kind !== 'audio' && existing?.kind !== 'audio') return
  if (node.kind !== 'audio' || node.source !== 'upload' || node.status !== 'completed' ||
      node.taskId || !node.filePath || node.filePaths?.length !== 1 ||
      (existing && (existing.kind !== 'audio' || existing.filePath !== node.filePath || existing.sha256 !== node.sha256))) {
    throw new ReferenceContractError('音频只能作为导入的参考素材使用。')
  }
}

function checkAudioRole(source: CanvasNode, target: CanvasNode, role: CanvasEdgeRole, sourceIndex: number) {
  if (target.kind === 'audio' || (source.kind === 'audio' || role === 'reference_audio') &&
      (source.kind !== 'audio' || target.kind !== 'video' || role !== 'reference_audio' || sourceIndex !== 0)) {
    throw new ReferenceContractError('音频只能以「参考音频」角色连入视频创作卡。')
  }
}

function requireEditableAudio(target: CanvasNode) {
  if (target.status !== 'draft' && target.status !== 'failed') {
    throw new ReferenceContractError('请新建版本后再调整参考音频，原任务将保持不变。')
  }
}

function removeAudioMentions(prompt: string, old: AudioSlot[], next: AudioSlot[]): string {
  const order = new Map(next.map((slot, i) => [slot.slotId, i + 1]))
  return prompt.replace(/@音频(\d+)(?!\d)/g, (token, number) => {
    const slot = old[Number(number) - 1]
    if (!slot) return token
    const n = order.get(slot.slotId)
    return n ? '@音频' + n : ''
  })
}

export interface CanvasBoardSnapshot {
  version: 1 | 2
  workspaceDir: string
  outputDir: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  updatedAt: number
}

export type CanvasEvent =
  | { type: 'board:sync'; board: CanvasBoardSnapshot }
  | { type: 'board:warning'; message: string }
  | { type: 'node:upsert'; node: CanvasNode }
  | { type: 'node:delete'; nodeId: string }
  | { type: 'edge:upsert'; edge: CanvasEdge }
  | { type: 'edge:delete'; edgeId: string; source?: string; target?: string }
  | { type: 'image-host:updated' }

export type CanvasInputChangeEvent =
  | { kind: 'nodes'; nodeIds: string[] }
  | { kind: 'all' }

type CanvasListener = (event: CanvasEvent) => void
type CanvasInputChangeListener = (event: CanvasInputChangeEvent) => void

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? null)
  } catch {
    return ''
  }
}

interface BoardPersistence {
  loaded?: Promise<void>
  savedText?: string
  version?: CanvasBoardSnapshot['version']
  warning?: string
  blocked?: boolean
  saveFailed?: boolean
}

// A second store (e.g. after a plugin reload) must wait for the first one's
// pending save before reading the same board. A failed operation never poisons
// the queue, and idle paths aren't retained.
const boardQueues = new Map<string, Promise<void>>()
async function withBoardFile(file: string, operation: () => Promise<void>): Promise<void> {
  const key = resolve(file)
  const task = (boardQueues.get(key) ?? Promise.resolve()).then(operation)
  const tail = task.catch(() => {})
  boardQueues.set(key, tail)
  try {
    await task
  } finally {
    if (boardQueues.get(key) === tail) boardQueues.delete(key)
  }
}

async function readBoardText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

function parseBoard(text: string | undefined): CanvasBoardSnapshot | undefined {
  if (text === undefined) return undefined
  let board: CanvasBoardSnapshot
  try { board = JSON.parse(text) } catch { return undefined }
  // Never replace a newer, unsupported format with an older backup.
  if (board?.version !== undefined && board.version !== 1 && board.version !== 2) throw new Error('不支持的画布版本')
  if (!Array.isArray(board?.nodes) || !Array.isArray(board.edges)) return undefined
  for (const items of [board.nodes, board.edges]) {
    if (!items.every(item => typeof item?.id === 'string' && item.id.length > 0) ||
        new Set(items.map(item => item.id)).size !== items.length) return undefined
  }
  return board
}

function requiresAudioFormat(board: Pick<CanvasBoardSnapshot, 'nodes' | 'edges'>): boolean {
  return board.nodes.some(node => node.kind === 'audio' || (Array.isArray(node.params?._audioSlots) && node.params._audioSlots.length > 0)) ||
    board.edges.some(edge => edge.role === 'reference_audio')
}

// Keep the last v1 graph separate from the rotating crash-recovery backup.
// Older clients reject v2, which prevents them reinterpreting audio as a frame.
async function saveV1Backup(file: string, previous: string): Promise<void> {
  const backup = file.replace(/\.json$/i, '') + '.v1.bak'
  let handle
  try {
    handle = await open(backup, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
    const old = parseBoard(await readBoardText(backup))
    if (!old || old.version === 2 || requiresAudioFormat(old)) throw new Error('旧画布备份不可用')
    return
  }
  try {
    await handle.writeFile(previous, 'utf8')
    await handle.sync()
    if (await readBoardText(backup) !== previous) throw new Error('旧画布备份验证失败')
  } catch (err) {
    await unlink(backup).catch(() => {})
    throw err
  } finally {
    await handle.close()
  }
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temp = file + '.' + randomBytes(12).toString('hex') + '.tmp'
  try {
    await writeFile(temp, text, { flag: 'wx', mode: 0o600, flush: true })
    await rename(temp, file)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') await unlink(temp).catch(() => {})
    throw err
  }
}

export class CanvasStore {
  private nodes = new Map<string, CanvasNode>()
  private edges = new Map<string, CanvasEdge>()
  // A read-time correction belongs to the view. Saving an unrelated edit must
  // not migrate the dimensions of every historical result on the board.
  private readonly historicalDimensions = new WeakMap<CanvasNode, Pick<CanvasNode, 'aspectRatio' | 'dimensionSource'>>()
  private readonly originalDraftParams = new WeakSet<CanvasNode['params']>()
  private listeners = new Set<CanvasListener>()
  private inputChangeListeners = new Set<CanvasInputChangeListener>()
  private activeControllers = new Map<string, AbortController>()
  private persistence: BoardPersistence = {}
  private workspaceDir: string
  private readonly outputDir: string
  private readonly globalBoardPath?: string
  private updatedAt = Date.now()

  constructor(
    workspaceDir: string,
    outputDir: string,
    options?: { globalBoardPath?: string },
  ) {
    this.workspaceDir = workspaceDir
    this.outputDir = outputDir
    this.globalBoardPath = options?.globalBoardPath
  }

  getWorkspaceDir(): string {
    return this.workspaceDir
  }

  getOutputDir(): string {
    return this.outputDir
  }

  setWorkspaceDir(dir: string): void {
    if (dir && dir !== this.workspaceDir) {
      this.workspaceDir = dir
      // Only reload board from workspace if NOT using a unified global board file.
      if (!this.globalBoardPath) {
        this.persistence = {}
        this.nodes.clear()
        this.edges.clear()
      }
      this.emitInputChange({ kind: 'all' })
    }
  }

  private get legacyWorkspaceBoardPath(): string {
    return join(this.workspaceDir, this.outputDir, 'board.json')
  }

  private get boardFilePath(): string {
    return this.globalBoardPath || this.legacyWorkspaceBoardPath
  }

  private normalizeNode(
    input: Omit<CanvasNode, 'relativePath'> & { relativePath?: string },
    dimensionsChanged = false,
    incomingRoles?: CanvasEdgeRole[],
  ): CanvasNode {
    const filePaths =
      input.filePaths && input.filePaths.length > 0
        ? input.filePaths
        : input.filePath
          ? [input.filePath]
          : undefined
    const idx =
      filePaths && filePaths.length > 0
        ? Math.min(Math.max(input.selectedIndex ?? 0, 0), filePaths.length - 1)
        : 0
    const activeFile = filePaths ? filePaths[idx] : input.filePath
    const fileWorkspaceDir = input.fileWorkspaceDir || this.workspaceDir
    const relativePaths = filePaths?.map(p => relative(fileWorkspaceDir, p))
    const relativePath = activeFile
      ? relative(fileWorkspaceDir, activeFile)
      : input.relativePath
    const generated = (input.source === 'canvas' || input.source === 'agent') &&
      typeof input.model === 'string' && Boolean(input.params)
    const roles = incomingRoles ?? this.getIncomingEdges(input.id).map(edge =>
      canvasInputRole(input.kind, this.nodes.get(edge.source)?.kind, edge.role))
    const source = generated && dimensionSource(input.model, input.kind, input.params, roles)
    const locked = source || ((input.status === 'completed' || input.source === 'agent' && input.status === 'running') && !dimensionsChanged
      ? input.dimensionSource : undefined)
    let ratio = input.aspectRatio
    if (generated && input.kind === 'image') {
      ratio = locked ? 'auto' : resolveCanvasImageRatio(input.model, input.params, dimensionsChanged && input.status === 'draft') ??
        ratio ?? (input.status === 'completed' ? 'auto' : undefined)
    } else if (generated && input.kind === 'video' && hasVideoDimensionContract(input.model)) {
      ratio = locked ? 'adaptive' : resolveCanvasVideoRatio(input.model, input.params)
    }

    return {
      ...input,
      ...(generated ? { aspectRatio: ratio, dimensionSource: locked } : {}),
      ...(activeFile ? { filePath: activeFile } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(filePaths ? { filePaths, relativePaths, selectedIndex: idx } : {}),
    }
  }

  getPersistenceWarning(): string | undefined {
    return this.persistence.warning
  }

  private warn(message: string, blocked = false): void {
    const state = this.persistence
    if (blocked) state.blocked = true
    if (state.warning === message) return
    state.warning = message
    this.emit({ type: 'board:warning', message })
  }

  assertWritable(): void {
    if (this.persistence.blocked || this.persistence.saveFailed) throw new Error(this.persistence.warning)
  }

  private async ensureWritable(taskUpdate = false): Promise<void> {
    const state = this.persistence
    await this.ensureLoaded()
    if (state !== this.persistence) throw new Error('工作区已切换，请重试。')
    // A temporary write error can be retried by editing. A hard conflict
    // prevents disk writes, but accepted jobs must still finish in memory.
    if (state.blocked && !taskUpdate) throw new Error(state.warning)
  }

  ensureLoaded(): Promise<void> {
    const state = this.persistence
    // Share the full load, including recovery, across concurrent first requests.
    return state.loaded ??= this.loadBoard(state)
  }

  private async loadBoard(state: BoardPersistence): Promise<void> {
    const file = this.boardFilePath
    const legacy = this.legacyWorkspaceBoardPath
    try {
      await withBoardFile(file, async () => {
        const text = await readBoardText(file)
        let parsed = parseBoard(text)
        if (!parsed) {
          const backup = await readBoardText(file + '.bak')
          parsed = parseBoard(backup)
          if (parsed && backup !== undefined) {
            if (text !== undefined) {
              const archive = file + '.corrupt-' + randomBytes(8).toString('hex')
              await writeFile(archive, await readFile(file), { flag: 'wx', mode: 0o600, flush: true })
            }
            await atomicWrite(file, backup)
            state.savedText = backup
            if (state === this.persistence) this.warn('已从上次备份恢复画布，请核对最近的编辑。')
          } else if (text !== undefined || backup !== undefined) {
            throw new Error('画布文件损坏')
          } else if (this.globalBoardPath) {
            // Only migrate when both global files are absent. Never use an
            // unrelated workspace as a fallback for a damaged shared board.
            const old = await readBoardText(legacy)
            if (old === undefined) return
            parsed = parseBoard(old)
            if (!parsed) throw new Error('旧画布文件损坏')
            await mkdir(dirname(file), { recursive: true })
            await atomicWrite(file, old)
            state.savedText = old
          }
        } else {
          state.savedText = text
        }
        if (parsed && state === this.persistence) this.restoreSnapshot(parsed)
      })
    } catch {
      if (state === this.persistence) {
        this.warn('无法读取或恢复画布，已暂停写入。请保留原文件，检查权限或恢复备份后重启。', true)
      }
    }
  }

  private restoreSnapshot(parsed: CanvasBoardSnapshot): void {
    const nodes = new Map<string, CanvasNode>()
    this.persistence.version = parsed.version ?? 1
    this.edges = new Map(parsed.edges.map(edge => [edge.id, edge]))
    const kinds = new Map(parsed.nodes.map(n => [n.id, n.kind]))
    const incoming = new Map<string, CanvasEdgeRole[]>()
    for (const { target, source, role } of parsed.edges) {
      const kind = kinds.get(target)
      if (!kind) continue
      const roles = incoming.get(target) ?? []
      roles.push(canvasInputRole(kind, kinds.get(source), role))
      incoming.set(target, roles)
    }
    for (const n of parsed.nodes) {
      const params = safeAudioParams(n.params ?? {})
      const recovered: CanvasNode = {
        ...n,
        params: safeReplayReferences(n.kind === 'image' ? bindImageInputs(params, n.fileWorkspaceDir)
          : n.kind === 'video' ? mapVideoPaths(params, path =>
            isTemporaryReference(path) ? undefined : bindImagePath(path, n.fileWorkspaceDir)) : params),
      }
      const interrupted = n.status === 'pending' || n.status === 'running'
      // Older versions could persist a restart as an unclassified failure.
      // A local interruption says nothing about a paid task's remote status.
      if (n.kind === 'video' && n.taskId &&
          (interrupted || (n.status === 'failed' && !n.errorCode))) {
        const downloading = n.taskStage === 'downloading' || n.errorCode === 'VIDEO_DOWNLOAD_FAILED'
        recovered.status = 'failed'
        recovered.errorCode = downloading ? 'VIDEO_DOWNLOAD_FAILED' : 'VIDEO_POLL_FAILED'
        recovered.error = downloading
          ? '重启中断了下载，可直接重新下载原任务。'
          : '重启中断了查询，云端任务可能仍在进行，可继续查询原任务。'
      } else if (interrupted) {
        recovered.status = 'failed'
        recovered.error = '服务重启导致任务中断'
      }
      if (recovered.status === 'failed' || recovered.status === 'completed') recovered.progress = undefined
      if (recovered.errorCode === 'IMAGE_HOST_CONSENT_REQUIRED' || recovered.pendingHostPlanId) {
        recovered.errorCode = 'GENERIC'
        recovered.error = '旧版素材授权已失效，请重新发起生成。'
        recovered.pendingHostPlanId = undefined
      }
      recovered.taskStage = undefined
      recovered.uploadProgress = undefined
      const view = this.normalizeNode(recovered, false, incoming.get(n.id) ?? [])
      if (n.status === 'draft') this.originalDraftParams.add(recovered.params)
      if (n.status === 'completed' && (view.aspectRatio !== n.aspectRatio || view.dimensionSource !== n.dimensionSource)) {
        this.historicalDimensions.set(view, { aspectRatio: n.aspectRatio, dimensionSource: n.dimensionSource })
      }
      nodes.set(recovered.id, view)
    }
    this.nodes = nodes
    if (typeof parsed.updatedAt === 'number') this.updatedAt = parsed.updatedAt
  }

  private async persist(): Promise<void> {
    const state = this.persistence
    const file = this.boardFilePath
    this.updatedAt = Date.now()
    try {
      // Capture an immutable payload before yielding. A workspace switch or
      // subsequent position edit must not change an already queued save.
      const snapshot = this.getSnapshot()
      snapshot.nodes = snapshot.nodes.map(node => {
        const original = this.historicalDimensions.get(node)
        // Temporary transport values must never survive on completed cards, even
        // when preserving a historical ratio or an unedited legacy draft.
        const clean = safeReplayReferences(safeAudioParams(node.params ?? {}))
        if (Array.isArray(clean._audioSlots) && !clean._audioSlots.length) delete clean._audioSlots
        const keep = node.status === 'completed' || (node.status === 'draft' && this.originalDraftParams.has(node.params))
        return { ...node, ...original, params: keep ? clean : draftOptions(node.model, clean) }
      })
      if (requiresAudioFormat(snapshot)) snapshot.version = 2
      const serialized = JSON.stringify(snapshot, null, 2) + '\n'
      await withBoardFile(file, async () => {
        if (state.blocked) return
        await mkdir(dirname(file), { recursive: true })
        if (await readBoardText(file) !== state.savedText) {
          if (state === this.persistence) {
            this.warn('画布文件已被其他窗口修改，已暂停写入。请保留当前编辑并重新打开画布。', true)
          }
          return
        }
        // Recheck the version inside the queue: a concurrent edit may already
        // have upgraded this board, even if this save removed its last audio.
        const upgrading = snapshot.version === 2 && state.version !== 2
        if (upgrading) {
          const empty = { ...snapshot, version: 1, nodes: [], edges: [] }
          await saveV1Backup(file, state.savedText ?? (JSON.stringify(empty, null, 2) + '\n'))
        }
        const text = state.version === 2 && snapshot.version === 1
          ? JSON.stringify({ ...JSON.parse(serialized), version: 2 }, null, 2) + '\n'
          : serialized
        // The rollback copy already holds v1. Seed crash recovery with v2
        // upon migration so a damaged first save cannot silently downgrade.
        await atomicWrite(file + '.bak', upgrading ? text : state.savedText ?? text)
        await atomicWrite(file, text)
        state.savedText = text
        if (snapshot.version === 2) state.version = 2
        state.warning = undefined
        state.saveFailed = false
      })
    } catch {
      // In-memory updates can include an already paid remote task. A storage
      // error must not turn that success into a new generation attempt.
      if (state === this.persistence) {
        state.saveFailed = true
        this.warn('画布暂未保存到磁盘。请保留当前窗口，检查磁盘空间和权限后再编辑以重试保存。')
      }
    }
  }

  private emit(event: CanvasEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Isolate broken SSE listeners.
      }
    }
  }

  subscribe(listener: CanvasListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onInputChange(listener: CanvasInputChangeListener): () => void {
    this.inputChangeListeners.add(listener)
    return () => this.inputChangeListeners.delete(listener)
  }

  private emitInputChange(event: CanvasInputChangeEvent): void {
    if (event.kind === 'nodes' && event.nodeIds.length === 0) return
    for (const listener of this.inputChangeListeners) {
      try {
        listener(event)
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  private collectDownstreamTargets(sourceNodeId: string): string[] {
    const targets = new Set<string>()
    for (const edge of this.edges.values()) {
      if (edge.source === sourceNodeId) {
        targets.add(edge.target)
      }
    }
    return Array.from(targets)
  }

  private detectNodeInputMutationTargets(
    previous: CanvasNode | undefined,
    next: CanvasNode,
  ): string[] {
    if (!previous) return []
    const affected = new Set<string>()
    const ownTaskChanged =
      previous.kind !== next.kind ||
      previous.model !== next.model ||
      previous.prompt !== next.prompt ||
      stableJson(previous.params ?? {}) !== stableJson(next.params ?? {})
    if (ownTaskChanged) {
      affected.add(next.id)
    }
    const outputsChanged =
      previous.filePath !== next.filePath ||
      previous.selectedIndex !== next.selectedIndex ||
      stableJson(previous.filePaths ?? []) !== stableJson(next.filePaths ?? [])
    if (outputsChanged) {
      for (const targetId of this.collectDownstreamTargets(next.id)) {
        affected.add(targetId)
      }
    }
    return Array.from(affected)
  }

  notifyImageHostUpdated(): void {
    this.emit({ type: 'image-host:updated' })
  }

  getSnapshot(): CanvasBoardSnapshot {
    const nodes = Array.from(this.nodes.values()).sort((a, b) => a.createdAt - b.createdAt)
    const edges = Array.from(this.edges.values())
    return {
      version: this.persistence.version === 2 || requiresAudioFormat({ nodes, edges }) ? 2 : 1,
      workspaceDir: this.workspaceDir,
      outputDir: this.outputDir,
      nodes,
      edges,
      updatedAt: this.updatedAt,
    }
  }

  getNode(id: string): CanvasNode | undefined {
    return this.nodes.get(id)
  }

  getEdge(id: string): CanvasEdge | undefined {
    return this.edges.get(id)
  }

  getIncomingEdges(targetNodeId: string): CanvasEdge[] {
    return Array.from(this.edges.values()).filter(e => e.target === targetNodeId)
  }

  resolveNodeOutputFile(nodeId: string, sourceIndex?: number): string | undefined {
    const node = this.nodes.get(nodeId)
    if (!node) return undefined
    if (node.filePaths && node.filePaths.length > 0) {
      const idx = Math.min(
        Math.max(sourceIndex ?? node.selectedIndex ?? 0, 0),
        node.filePaths.length - 1,
      )
      const path = node.filePaths[idx]
      return path ? bindImagePath(path, node.fileWorkspaceDir) : path
    }
    return node.filePath ? bindImagePath(node.filePath, node.fileWorkspaceDir) : node.filePath
  }

  findNodeOutputByFilePath(filePath: string): { node: CanvasNode; sourceIndex: number } | undefined {
    const cleanTarget = filePath.trim()
    if (!cleanTarget || /^(?:data:|[a-z][a-z0-9+.-]*:\/\/)/i.test(cleanTarget)) return undefined
    const target = resolve(this.workspaceDir, cleanTarget)
    // Display names (relativePaths) can be identical across workspaces.
    // Only the actual output path identifies the source, including its grid index.
    for (const node of this.nodes.values()) {
      const files = node.filePaths ?? (node.filePath ? [node.filePath] : [])
      const sourceIndex = files.findIndex(path => path && (isAbsolute(path) || node.fileWorkspaceDir) &&
        resolve(node.fileWorkspaceDir ?? this.workspaceDir, path) === target)
      if (sourceIndex >= 0) return { node, sourceIndex }
    }
    return undefined
  }

  findNodeByFilePath(filePath: string): CanvasNode | undefined {
    return this.findNodeOutputByFilePath(filePath)?.node
  }

  /**
   * Checks whether an absolute file path belongs to any node currently registered on this board
   * (allows `/files` to safely stream media across custom storage dirs or multi-workspace chat nodes).
   */
  hasRegisteredFilePath(absTarget: string): boolean {
    const normalized = resolve(absTarget)
    for (const node of this.nodes.values()) {
      const files = [
        ...(node.filePaths ?? []),
        ...(node.filePath ? [node.filePath] : []),
      ]
      for (const f of files) {
        if (!f) continue
        const absF = isAbsolute(f) ? resolve(f) : resolve(this.workspaceDir, f)
        if (absF === normalized) return true
      }
    }
    return false
  }

  findNodeByTaskId(taskId: string): CanvasNode | undefined {
    for (const node of this.nodes.values()) {
      if (node.taskId === taskId) return node
    }
    return undefined
  }

  pickNextPosition(parentNodeIds?: string[]): { x: number; y: number } {
    const validParents = (parentNodeIds ?? [])
      .map(id => this.nodes.get(id))
      .filter((n): n is CanvasNode => Boolean(n))

    if (validParents.length > 0) {
      const rightMostX = Math.max(...validParents.map(p => p.position.x))
      const avgY = validParents.reduce((acc, p) => acc + p.position.y, 0) / validParents.length
      let candidateY = Math.round(avgY)
      const candidateX = Math.round(rightMostX + 450)
      while (
        Array.from(this.nodes.values()).some(
          n =>
            Math.abs(n.position.x - candidateX) < 380 &&
            Math.abs(n.position.y - candidateY) < 500,
        )
      ) {
        candidateY += 540
      }
      return { x: candidateX, y: candidateY }
    }

    const count = this.nodes.size
    const col = count % 3
    const row = Math.floor(count / 3)
    const candidateX = 80 + col * 430
    let candidateY = 80 + row * 560
    while (
      Array.from(this.nodes.values()).some(
        n =>
          Math.abs(n.position.x - candidateX) < 380 &&
          Math.abs(n.position.y - candidateY) < 500,
      )
    ) {
      candidateY += 560
    }
    return { x: candidateX, y: candidateY }
  }

  /**
   * Re-organizes all nodes on the canvas into a clean, non-overlapping layout:
   * - Connected graphs are layered left-to-right by topological depth (source -> downstream).
   * - Standalone cards are arranged neatly in a 3-column grid with generous vertical breathing room.
   */
  async autoRelayout(): Promise<CanvasBoardSnapshot> {
    await this.ensureWritable()
    const allNodes = Array.from(this.nodes.values())
    if (!allNodes.length) return this.getSnapshot()
    const byId = new Map(allNodes.map(node => [node.id, node]))
    const compare = (a: string, b: string) => {
      const left = byId.get(a)!, right = byId.get(b)!
      return left.position.y - right.position.y || left.position.x - right.position.x || a.localeCompare(b)
    }
    const edges = Array.from(this.edges.values()).filter(edge => byId.has(edge.source) && byId.has(edge.target))
    const outgoing = new Map<string, CanvasEdge[]>()
    const incoming = new Map<string, CanvasEdge[]>()
    for (const edge of edges) {
      outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge])
      incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge])
    }
    const connected = new Set([...outgoing.keys(), ...incoming.keys()])
    const components: string[][] = []
    const seen = new Set<string>()
    for (const id of [...connected].sort(compare)) {
      if (seen.has(id)) continue
      const queue = [id], group: string[] = []
      seen.add(id)
      while (queue.length) {
        const current = queue.shift()!
        group.push(current)
        const neighbors = [...(outgoing.get(current) ?? []).map(edge => edge.target), ...(incoming.get(current) ?? []).map(edge => edge.source)]
        for (const neighbor of neighbors) {
          if (!seen.has(neighbor)) { seen.add(neighbor); queue.push(neighbor) }
        }
      }
      components.push(group.sort(compare))
    }
    const rolePriority = (edge: CanvasEdge) => ['edit_source', 'first_frame', 'input_reference', 'video_reference'].includes(edge.role ?? '') ? 0 : 1
    const rowStep = 550, colStep = 450
    let cursorY = 80
    for (const group of components) {
      const depth = new Map(group.map(id => [id, 0]))
      const remaining = new Map(group.map(id => [id, (incoming.get(id) ?? []).length]))
      const roots = group.filter(id => !remaining.get(id))
      const queue = [...roots]
      // Topological depth; cyclic nodes remain together and are placed after the acyclic portion.
      while (queue.length) {
        const id = queue.shift()!
        for (const edge of outgoing.get(id) ?? []) {
          depth.set(edge.target, Math.max(depth.get(edge.target)!, depth.get(id)! + 1))
          remaining.set(edge.target, remaining.get(edge.target)! - 1)
          if (remaining.get(edge.target) === 0) queue.push(edge.target)
        }
      }
      const cyclic = group.filter(id => remaining.get(id)! > 0)
      if (cyclic.length) {
        const cycleDepth = Math.max(...group.filter(id => !cyclic.includes(id)).map(id => depth.get(id)!), -1) + 1
        cyclic.forEach(id => depth.set(id, cycleDepth))
      }
      const primaryChildren = new Map<string, string[]>()
      const hasParent = new Set<string>()
      for (const id of group) {
        const parent = (incoming.get(id) ?? []).filter(edge => depth.get(edge.source)! < depth.get(id)!)
          .sort((a, b) => rolePriority(a) - rolePriority(b) || compare(a.source, b.source))[0]
        if (parent) {
          primaryChildren.set(parent.source, [...(primaryChildren.get(parent.source) ?? []), id])
          hasParent.add(id)
        }
      }
      let row = 0
      const rows = new Map<string, number>()
      const place = (id: string): number => {
        const children = (primaryChildren.get(id) ?? []).sort(compare)
        const childRows = children.map(place)
        const y = childRows.length ? (childRows[0]! + childRows[childRows.length - 1]!) / 2 : row++
        rows.set(id, y)
        return y
      }
      group.filter(id => !hasParent.has(id)).sort(compare).forEach(place)
      for (const id of group) {
        byId.get(id)!.position = { x: 80 + depth.get(id)! * colStep, y: cursorY + rows.get(id)! * rowStep }
      }
      cursorY += Math.max(1, row) * rowStep + 60
    }
    const standalone = allNodes.filter(node => !connected.has(node.id)).sort((a, b) => compare(a.id, b.id))
    standalone.forEach((node, index) => {
      node.position = { x: 80 + index % 3 * colStep, y: cursorY + Math.floor(index / 3) * rowStep }
    })

    const snapshot = this.getSnapshot()
    await this.persist()
    this.emit({ type: 'board:sync', board: snapshot })
    return snapshot
  }

  createNodeId(prefix: string): string {
    return `${prefix}_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`
  }

  registerTaskController(nodeId: string, controller: AbortController): void {
    this.activeControllers.set(nodeId, controller)
  }

  hasActiveTask(nodeId: string): boolean { return this.activeControllers.has(nodeId) }

  clearTaskController(nodeId: string, owner?: AbortController): void {
    if (!owner || this.activeControllers.get(nodeId) === owner) this.activeControllers.delete(nodeId)
  }

  cancelNodeTask(nodeId: string): boolean {
    const ctrl = this.activeControllers.get(nodeId)
    if (!ctrl) return false
    ctrl.abort(new Error('用户已取消该生成任务'))
    return true
  }

  async upsertNode(
    nodeInput: Omit<CanvasNode, 'relativePath'> & { relativePath?: string },
  ): Promise<CanvasNode> {
    await this.ensureWritable(nodeInput.source === 'agent' && Boolean(nodeInput.taskId || nodeInput.filePath))
    const previous = this.nodes.get(nodeInput.id)
    const full = this.normalizeNode(nodeInput)
    ensureAudioCard(full, previous)
    const affectedIds = this.detectNodeInputMutationTargets(previous, full)
    this.nodes.set(full.id, full)
    this.emit({ type: 'node:upsert', node: full })
    this.emitInputChange({ kind: 'nodes', nodeIds: affectedIds })
    await this.persist()
    return full
  }

  async patchNode(
    nodeId: string, patch: Partial<CanvasNode>, taskOwner?: AbortController, expectedTaskId?: string,
  ): Promise<CanvasNode | undefined> {
    await this.ensureWritable(Boolean(taskOwner || expectedTaskId))
    if (taskOwner && this.activeControllers.get(nodeId) !== taskOwner) return undefined
    const existing = this.nodes.get(nodeId)
    if (!existing) return undefined
    if (expectedTaskId !== undefined && existing.taskId !== expectedTaskId) return undefined
    // A slower poll or local cancel must not undo a successful download.
    if (expectedTaskId !== undefined && existing.status === 'completed' && patch.status && patch.status !== 'completed') {
      return undefined
    }
    const merged: CanvasNode = {
      ...existing,
      ...patch,
    }
    if (patch.status === 'completed' || patch.status === 'failed') {
      merged.taskStage = undefined
      merged.uploadProgress = undefined
      merged.progress = undefined
    }
    // If filePath was explicitly patched without filePaths, sync single-item filePaths unless multi-array was passed
    if (patch.filePath && !patch.filePaths) {
      merged.filePaths = [patch.filePath]
      merged.selectedIndex = 0
    }
    // Clearing the picker on a model change must not carry over the old ratio.
    // Leave legacy cards with no dimension hints alone on unrelated edits.
    const dimensionsChanged = merged.model !== existing.model ||
      (patch.params !== undefined && ['size', 'area', 'aspect_ratio', 'ratio', 'resolution', '_uiRatio', '_uiTier', '_uiModelDefault', 'task', 'layer_decomposition']
        .some(key => patch.params?.[key] !== existing.params?.[key]))
    // An explicit array is authoritative. A stale patch that omits audio
    // entirely cannot detach a clip just added through the edge API.
    const detached: CanvasEdge[] = []
    if (patch.params && merged.kind === 'video') {
      if ((taskOwner || expectedTaskId !== undefined) && Array.isArray(existing.params._audioSlots)) {
        // A source may have been removed after the paid request left but
        // before its task ID arrived. Never replay obsolete edge IDs here.
        merged.params = withAudioSlots(patch.params, audioSlots(safeAudioParams(existing.params)))
      } else if (Array.isArray(patch.params._audioSlots)) {
        const slots = audioSlots(patch.params)
        const linked = new Set<string>()
        for (const slot of slots) {
          if (slot.kind !== 'wired') continue
          const edge = this.edges.get(slot.edgeId)
          if (linked.has(slot.edgeId) || !edge || edge.target !== nodeId || edge.role !== 'reference_audio') {
            throw new ReferenceContractError('参考音频连线已变化，请刷新后重新选择。')
          }
          linked.add(slot.edgeId)
        }
        detached.push(...this.getIncomingEdges(nodeId).filter(e => e.role === 'reference_audio' && !linked.has(e.id)))
        if (detached.length) requireEditableAudio(existing)
        merged.params = withAudioSlots(patch.params, slots)
        if (patch.prompt === undefined) merged.prompt = removeAudioMentions(existing.prompt, audioSlots(existing.params), slots)
      } else if (Array.isArray(existing.params._audioSlots) && !('reference_audio' in patch.params)) {
        merged.params = withAudioSlots(patch.params, audioSlots(existing.params))
      }
    }
    const updated = this.normalizeNode(merged, dimensionsChanged)
    ensureAudioCard(updated, existing)
    const historical = this.historicalDimensions.get(existing)
    if (historical && updated.status === 'completed' && !dimensionsChanged && patch.prompt === undefined) {
      this.historicalDimensions.set(updated, historical)
    }
    const affectedIds = this.detectNodeInputMutationTargets(existing, updated)
    this.nodes.set(nodeId, updated)
    for (const edge of detached) {
      this.edges.delete(edge.id)
      this.emit({ type: 'edge:delete', edgeId: edge.id, source: edge.source, target: nodeId })
    }
    if (taskOwner && (patch.status === 'completed' || patch.status === 'failed')) this.clearTaskController(nodeId, taskOwner)
    this.emit({ type: 'node:upsert', node: updated })
    this.emitInputChange({ kind: 'nodes', nodeIds: affectedIds })
    await this.persist()
    return updated
  }

  async updatePositions(positions: Record<string, { x: number; y: number }>): Promise<void> {
    await this.ensureWritable()
    let changed = false
    for (const [id, pos] of Object.entries(positions)) {
      const node = this.nodes.get(id)
      if (!node || typeof pos?.x !== 'number' || typeof pos?.y !== 'number') continue
      node.position = { x: Math.round(pos.x), y: Math.round(pos.y) }
      changed = true
    }
    if (changed) {
      await this.persist()
    }
  }

  private async canDeleteAudioCopy(node: CanvasNode, path: string): Promise<boolean> {
    // Imported files have generated names. A chat path, a renamed/replaced
    // file or another card's input is never owned by this delete operation.
    if (node.source !== 'upload' || node.model !== 'local-upload' || !node.sha256 ||
        !/^upload-\d{8}-\d{6}-[a-f0-9]{4}\.(?:mp3|wav)$/i.test(basename(path))) return false
    if ((await inspectMediaFile(path).catch(() => undefined))?.sha256 !== node.sha256) return false
    if (this.collectDownstreamTargets(node.id).length) return false
    for (const other of this.nodes.values()) {
      if (other.id === node.id) continue
      const base = other.fileWorkspaceDir ?? this.workspaceDir
      if ((other.filePaths ?? []).some(file => resolve(base, file) === path)) return false
      if (audioSlots(other.params).some(slot => slot.kind === 'local' && resolve(base, slot.path) === path)) return false
    }
    return true
  }

  private detachAudio(edges: CanvasEdge[], lostSource: boolean): CanvasNode[] {
    const targets = new Set<string>()
    const removed = new Set<string>()
    for (const edge of edges) {
      if (edge.role !== 'reference_audio') continue
      targets.add(edge.target)
      removed.add(edge.id)
    }
    const changed: CanvasNode[] = []
    for (const id of targets) {
      const target = this.nodes.get(id)
      if (!target) continue
      const old = audioSlots(target.params)
      const next: AudioSlot[] = []
      for (const slot of old) {
        if (slot.kind !== 'wired' || !removed.has(slot.edgeId)) next.push(slot)
        else if (lostSource) next.push({ kind: 'missing', slotId: slot.slotId })
      }
      const node = {
        ...target, params: withAudioSlots(target.params, next),
        prompt: lostSource ? target.prompt : removeAudioMentions(target.prompt, old, next),
      }
      const dimensions = this.historicalDimensions.get(target)
      if (dimensions) this.historicalDimensions.set(node, dimensions)
      this.nodes.set(node.id, node)
      changed.push(node)
    }
    return changed
  }

  async deleteNode(
    nodeId: string,
    options?: { deleteFiles?: boolean; allowedDeleteRoots?: string[] },
  ): Promise<{ deleted: boolean; deletedFiles: string[]; preservedFiles: string[] }> {
    await this.ensureWritable()
    this.cancelNodeTask(nodeId)
    const existing = this.nodes.get(nodeId)
    if (!existing) return { deleted: false, deletedFiles: [], preservedFiles: [] }

    const nodeFiles =
      existing.filePaths && existing.filePaths.length > 0
        ? existing.filePaths
        : existing.filePath
          ? [existing.filePath]
          : []

    const deletedFiles: string[] = []
    const preservedFiles: string[] = []

    if (options?.deleteFiles) {
      const allowedRoots = Array.from(
        new Set(
          (options.allowedDeleteRoots ?? [this.workspaceDir])
            .filter(Boolean)
            .map(r => resolve(r)),
        ),
      )
      for (const fp of nodeFiles) {
        const absFp = resolve(fp)
        const insideAllowed = allowedRoots.some(rootAbs => {
          const rel = relative(rootAbs, absFp)
          return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
        })
        if (!insideAllowed || (existing.kind === 'audio' && !await this.canDeleteAudioCopy(existing, absFp))) {
          preservedFiles.push(fp)
          continue
        }
        try {
          await unlink(absFp)
          deletedFiles.push(fp)
        } catch {
          preservedFiles.push(fp)
        }
      }
    } else {
      preservedFiles.push(...nodeFiles)
    }

    const affectedTargets = new Set<string>([nodeId])
    const removedEdges: CanvasEdge[] = []
    for (const edge of this.edges.values()) {
      if (edge.source === nodeId || edge.target === nodeId) {
        removedEdges.push(edge)
        if (edge.source === nodeId) {
          affectedTargets.add(edge.target)
        }
      }
    }

    this.nodes.delete(nodeId)
    for (const edge of removedEdges) this.edges.delete(edge.id)
    const changed = this.detachAudio(removedEdges, true)
    this.emit({ type: 'node:delete', nodeId })
    for (const node of changed) this.emit({ type: 'node:upsert', node })
    for (const edge of removedEdges) {
      this.emit({ type: 'edge:delete', edgeId: edge.id, source: edge.source, target: edge.target })
    }
    for (const id of affectedTargets) this.refreshDraftDimensions(id)
    this.emitInputChange({ kind: 'nodes', nodeIds: Array.from(affectedTargets) })
    await this.persist()
    return { deleted: true, deletedFiles, preservedFiles }
  }

  private refreshDraftDimensions(id: string): void {
    const current = this.nodes.get(id)
    if (!current || (current.status !== 'draft' && current.status !== 'running')) return
    const view = this.normalizeNode(current, current.status === 'draft')
    if (view.aspectRatio === current.aspectRatio && view.dimensionSource === current.dimensionSource) return
    this.nodes.set(id, view)
    this.emit({ type: 'node:upsert', node: view })
  }

  private defaultRole(target: CanvasNode | undefined, source: CanvasNode | undefined, incoming: CanvasEdge[]): CanvasEdgeRole {
    if (source?.kind === 'audio') return 'reference_audio'
    if (source?.kind === 'video') return 'video_reference'
    const used = new Set(incoming.map(e => e.role))
    if (target?.kind === 'video') {
      if (used.has('reference_audio') || audioSlots(target.params).length) return 'reference_image'
      if (!used.has('first_frame')) return 'first_frame'
      if (!used.has('last_frame')) return 'last_frame'
      return 'reference_image'
    }
    return used.has('edit_source') ? 'edit_extra' : 'edit_source'
  }

  assignDefaultRole(targetNodeId: string, sourceNodeId?: string): CanvasEdgeRole {
    return this.defaultRole(this.nodes.get(targetNodeId), sourceNodeId ? this.nodes.get(sourceNodeId) : undefined,
      this.getIncomingEdges(targetNodeId))
  }

  // Work on a private list first. A bad last source must never leave a partial
  // branch, and subscribers must observe the complete graph from the first event.
  private stageEdge(
    target: CanvasNode, item: CanvasConnection, incoming: CanvasEdge[], preserveSlot: boolean, batchHasAudio: boolean,
  ): CanvasEdge {
    const source = this.nodes.get(item.sourceNodeId)
    if (!source) throw new ReferenceContractError('连线的来源卡片不存在。')
    if (source.id === target.id) throw new ReferenceContractError('卡片不能连接到自身。')
    const index = item.sourceIndex ?? source.selectedIndex ?? 0
    const at = preserveSlot ? -1 : incoming.findIndex(e => e.source === source.id && (e.sourceIndex ?? 0) === index)
    const existing = incoming[at]
    const role = item.role ?? existing?.role ?? (batchHasAudio && target.kind === 'video' && source.kind === 'image'
      ? 'reference_image' : this.defaultRole(target, source, incoming))
    checkAudioRole(source, target, role, index)
    if (existing && role === existing.role && (item.label === undefined || item.label === existing.label)) return existing
    if (target.kind === 'image' && role === 'edit_source') {
      incoming.forEach((sibling, i) => {
        if (i !== at && sibling.role === 'edit_source') {
          incoming[i] = { ...sibling, role: 'edit_extra', label: labelForRole(sibling, 'edit_extra') }
        }
      })
    }
    const edge: CanvasEdge = {
      id: existing?.id ?? (role === 'reference_audio' ? 'edge_audio_' + randomBytes(12).toString('hex') :
        `edge_${source.id}_${target.id}_${randomBytes(4).toString('hex')}`),
      source: source.id, target: target.id, sourceIndex: index, role,
      label: item.label ?? (existing ? labelForRole(existing, role) : EDGE_ROLE_LABELS[role]),
    }
    if (existing) incoming[at] = edge
    else incoming.push(edge)
    return edge
  }

  private wiredSlot(edge: CanvasEdge): AudioSlot {
    return {
      kind: 'wired', slotId: 'slot_' + randomBytes(12).toString('hex'), edgeId: edge.id,
      durationMs: this.nodes.get(edge.source)?.durationMs,
    }
  }

  private checkAudioLimit(model: string, count: number) {
    const max = videoReferenceProfile(model)?.maxAudios ?? 0
    if (!max) throw new ReferenceContractError('当前模型不支持参考音频，请更换模型。')
    if (count > max) throw new ReferenceContractError(`当前模型最多支持 ${max} 段参考音频。`)
  }

  /** Preflight, clone references in slot order and commit card + edges together. */
  async createDraftWithEdges(input: CanvasNode, connectFrom: readonly CanvasConnection[]) {
    await this.ensureWritable(input.source === 'agent' && Boolean(input.taskId))
    if (this.nodes.has(input.id)) throw new ReferenceContractError('目标卡片已存在，请重新创建。')
    if (input.kind === 'audio') throw new ReferenceContractError('音频仅支持作为素材导入。')
    const edges: CanvasEdge[] = []
    const remapped = new Map<string, CanvasEdge>()
    const added: CanvasEdge[] = []
    const hasAudio = connectFrom.some(item => this.nodes.get(item.sourceNodeId)?.kind === 'audio')
    for (const item of connectFrom) {
      const audio = item.role === 'reference_audio' || this.nodes.get(item.sourceNodeId)?.kind === 'audio'
      const edge = this.stageEdge(input, item, edges, audio || isVideoReferenceRole(item.role), hasAudio)
      if (edge.role !== 'reference_audio') continue
      if (item.edgeId) {
        if (remapped.has(item.edgeId)) throw new ReferenceContractError('参考音频连线编号重复。')
        remapped.set(item.edgeId, edge)
      } else added.push(edge)
    }

    let params = input.params
    if (remapped.size || added.length || Array.isArray(params._audioSlots)) {
      if (input.kind !== 'video') throw new ReferenceContractError('只有视频创作卡支持参考音频。')
      const slots = audioSlots(params).map((slot): AudioSlot => {
        if (slot.kind !== 'wired') return { ...slot, slotId: 'slot_' + randomBytes(12).toString('hex') }
        const mapped = remapped.get(slot.edgeId)
        if (!mapped) throw new ReferenceContractError('参考音频连线不完整，请重新选择。')
        remapped.delete(slot.edgeId)
        return this.wiredSlot(mapped)
      })
      if (remapped.size) throw new ReferenceContractError('参考音频已变化，请重新选择。')
      if (added.length) this.checkAudioLimit(input.model, slots.length + added.length)
      slots.push(...added.map(e => this.wiredSlot(e)))
      params = withAudioSlots(params, slots)
    }
    const roles = edges.map(edge => canvasInputRole(input.kind, this.nodes.get(edge.source)?.kind, edge.role))
    const node = this.normalizeNode({ ...input, params }, input.status === 'draft', roles)
    this.nodes.set(node.id, node)
    for (const edge of edges) this.edges.set(edge.id, edge)
    this.emit({ type: 'node:upsert', node })
    for (const edge of edges) this.emit({ type: 'edge:upsert', edge })
    this.emitInputChange({ kind: 'nodes', nodeIds: [node.id] })
    await this.persist()
    return { node, edges }
  }

  async connectEdge(options: {
    source: string
    target: string
    role?: CanvasEdgeRole
    label?: string
    sourceIndex?: number
    /** A saved video or audio slot can occur more than once in a branch. */
    preserveSlot?: boolean
  }): Promise<CanvasEdge> {
    const [edge] = await this.connectInputs(options.target, [{ ...options, sourceNodeId: options.source }], !!options.preserveSlot)
    return edge!
  }

  async connectBatch(target: string, inputs: readonly { sourceNodeId: string; sourceIndex?: number }[]): Promise<CanvasEdge[]> {
    return this.connectInputs(target, inputs, false)
  }

  private async connectInputs(targetId: string, inputs: readonly CanvasConnection[], preserveSlot: boolean): Promise<CanvasEdge[]> {
    const task = this.nodes.get(targetId)
    await this.ensureWritable(task?.source === 'agent' && Boolean(task.taskId || task.filePath))
    const target = this.nodes.get(targetId)
    if (!target) throw new ReferenceContractError('连线的目标卡片不存在。')
    const incoming = this.getIncomingEdges(target.id)
    const hasAudio = inputs.some(item => this.nodes.get(item.sourceNodeId)?.kind === 'audio')
    const ids = new Set(inputs.map(item => this.stageEdge(target, item, incoming, preserveSlot, hasAudio).id))
    const result = incoming.filter(item => ids.has(item.id))
    const changes = incoming.filter(item => this.edges.get(item.id) !== item)
    if (!changes.length) return result
    const added = changes.filter(e => e.role === 'reference_audio' && !this.edges.has(e.id))
    let next: CanvasNode | undefined
    if (added.length) {
      requireEditableAudio(target)
      const slots = audioSlots(target.params)
      this.checkAudioLimit(target.model, slots.length + added.length)
      next = { ...target, params: withAudioSlots(target.params, [...slots, ...added.map(e => this.wiredSlot(e))]) }
      this.nodes.set(target.id, next)
    }
    for (const item of changes) this.edges.set(item.id, item)
    for (const item of changes) this.emit({ type: 'edge:upsert', edge: item })
    if (next) this.emit({ type: 'node:upsert', node: next })
    this.refreshDraftDimensions(target.id)
    this.emitInputChange({ kind: 'nodes', nodeIds: [target.id] })
    await this.persist()
    return result
  }

  /** Convert one snapshot of the draft, without exposing an intermediate set of roles to a retry. */
  async convertVideoFrames(id: string, expected: unknown[], extra: Record<string, unknown>) {
    await this.ensureWritable()
    const node = this.nodes.get(id)
    if (!node || node.kind !== 'video' || (node.status !== 'draft' && node.status !== 'failed') ||
        (node.taskId && (node.errorCode === 'VIDEO_POLL_FAILED' || node.errorCode === 'VIDEO_DOWNLOAD_FAILED'))) return
    const incoming = this.getIncomingEdges(id)
    const roles = incoming.map(e => canvasInputRole('video', this.nodes.get(e.source)?.kind, e.role))
    if (incoming.length !== expected.length || incoming.some((e, index) => {
      const slot = expected[index]
      return !Array.isArray(slot) || slot[0] !== e.id || slot[1] !== roles[index] || slot[2] !== (e.sourceIndex ?? 0)
    })) return
    const plan = planReferenceImages(node.model, node.params, roles, extra)
    if (!plan) return
    const edges = incoming.map((edge, i) => {
      if (roles[i] !== 'first_frame' && roles[i] !== 'last_frame') return edge
      return { ...edge, role: 'reference_image' as const, label: labelForRole(edge, 'reference_image') }
    })
    const updated = this.normalizeNode({ ...node, params: plan.params }, true,
      edges.map(e => canvasInputRole('video', this.nodes.get(e.source)?.kind, e.role)))
    this.nodes.set(id, updated)
    for (const edge of edges) this.edges.set(edge.id, edge)
    edges.forEach((edge, i) => {
      if (edge !== incoming[i]) this.emit({ type: 'edge:upsert', edge })
    })
    this.emit({ type: 'node:upsert', node: updated })
    this.emitInputChange({ kind: 'nodes', nodeIds: [id] })
    await this.persist()
    return { node: updated, edges }
  }

  async updateEdgeRole(edgeId: string, role: CanvasEdgeRole): Promise<CanvasEdge | undefined> {
    await this.ensureWritable()
    const existing = this.edges.get(edgeId)
    if (!existing) return undefined
    const targetNode = this.nodes.get(existing.target)
    const sourceNode = this.nodes.get(existing.source)
    if (sourceNode && targetNode) checkAudioRole(sourceNode, targetNode, role, existing.sourceIndex ?? 0)
    if ((role === 'reference_audio' || existing.role === 'reference_audio') && existing.role !== role) {
      throw new ReferenceContractError('音频角色固定，请移除后重新添加素材。')
    }

    // Convenient UI swap: if user flips `last_frame` -> `first_frame` (or vice versa) on a 2-keyframe video node, swap the sibling keyframe
    if (
      targetNode?.kind === 'video' &&
      ((role === 'first_frame' && existing.role === 'last_frame') ||
        (role === 'last_frame' && existing.role === 'first_frame'))
    ) {
      for (const sibling of this.getIncomingEdges(existing.target)) {
        if (sibling.id !== edgeId && sibling.role === role) {
          const swapped: CanvasEdge = {
            ...sibling,
            role: existing.role,
            label: labelForRole(sibling, existing.role),
          }
          this.edges.set(swapped.id, swapped)
          this.emit({ type: 'edge:upsert', edge: swapped })
        }
      }
    } else if (targetNode?.kind === 'image' && role === 'edit_source') {
      for (const sibling of this.getIncomingEdges(existing.target)) {
        if (sibling.id !== edgeId && sibling.role === 'edit_source') {
          const demoted: CanvasEdge = {
            ...sibling,
            role: 'edit_extra',
            label: labelForRole(sibling, 'edit_extra'),
          }
          this.edges.set(demoted.id, demoted)
          this.emit({ type: 'edge:upsert', edge: demoted })
        }
      }
    }

    const updated: CanvasEdge = {
      ...existing,
      role,
      label: labelForRole(existing, role),
    }
    this.edges.set(edgeId, updated)
    this.emit({ type: 'edge:upsert', edge: updated })
    this.refreshDraftDimensions(updated.target)
    this.emitInputChange({ kind: 'nodes', nodeIds: [updated.target] })
    await this.persist()
    return updated
  }

  async deleteEdge(edgeId: string): Promise<boolean> {
    await this.ensureWritable()
    const existing = this.edges.get(edgeId)
    if (!existing) return false
    const target = this.nodes.get(existing.target)
    if (existing.role === 'reference_audio' && target) requireEditableAudio(target)
    this.edges.delete(edgeId)
    for (const node of this.detachAudio([existing], false)) this.emit({ type: 'node:upsert', node })
    this.emit({
      type: 'edge:delete',
      edgeId,
      source: existing.source,
      target: existing.target,
    })
    this.refreshDraftDimensions(existing.target)
    this.emitInputChange({ kind: 'nodes', nodeIds: [existing.target] })
    await this.persist()
    return true
  }

  /** Backwards-compatible helper used by Agent tools. */
  async addEdge(source: string, target: string, label: string): Promise<CanvasEdge> {
    await this.ensureWritable()
    const roleMap: Record<string, CanvasEdgeRole> = {
      改图: 'edit_source',
      源图: 'edit_source',
      首帧: 'first_frame',
      尾帧: 'last_frame',
      参考图: 'reference_image',
      参考视频: 'video_reference',
      参考音频: 'reference_audio',
      输入参考: 'input_reference',
      遮罩: 'mask',
      蒙版: 'mask',
    }
    const resolvedRole = roleMap[label] ?? this.assignDefaultRole(target, source)
    if (resolvedRole === 'reference_audio' || (this.nodes.has(source) && this.nodes.has(target))) {
      return this.connectEdge({
        source,
        target,
        role: resolvedRole,
        label,
      })
    }
    const id = `edge_${source}_${target}_${randomBytes(2).toString('hex')}`
    const edge: CanvasEdge = { id, source, target, role: resolvedRole, label }
    this.edges.set(id, edge)
    this.emit({ type: 'edge:upsert', edge })
    this.emitInputChange({ kind: 'nodes', nodeIds: [target] })
    await this.persist()
    return edge
  }

  async clearBoard(): Promise<void> {
    await this.ensureWritable()
    for (const ctrl of this.activeControllers.values()) {
      ctrl.abort(new Error('画布已清空'))
    }
    this.activeControllers.clear()
    this.nodes.clear()
    this.edges.clear()
    this.emitInputChange({ kind: 'all' })
    await this.persist()
    this.emit({ type: 'board:sync', board: this.getSnapshot() })
  }
}
