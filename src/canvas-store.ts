import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

export type CanvasNodeKind = 'image' | 'video'
export type CanvasNodeStatus = 'draft' | 'pending' | 'running' | 'completed' | 'failed'
export type CanvasNodeSource = 'canvas' | 'agent' | 'upload' | 'frame-capture'

export type CanvasEdgeRole =
  | 'edit_source'
  | 'edit_extra'
  | 'mask'
  | 'first_frame'
  | 'last_frame'
  | 'reference_image'
  | 'input_reference'
  | 'video_reference'

export const EDGE_ROLE_LABELS: Record<CanvasEdgeRole, string> = {
  edit_source: '源图',
  edit_extra: '参考图',
  mask: '遮罩',
  first_frame: '首帧',
  last_frame: '尾帧',
  reference_image: '参考图',
  input_reference: '输入参考',
  video_reference: '参考视频',
}

const SINGLETON_ROLES = new Set<CanvasEdgeRole>([
  'edit_source',
  'mask',
  'first_frame',
  'last_frame',
])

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
  aspectRatio?: string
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

export interface CanvasBoardSnapshot {
  version: 1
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
  if (board?.version !== undefined && board.version !== 1) throw new Error('不支持的画布版本')
  if (!Array.isArray(board?.nodes) || !Array.isArray(board.edges)) return undefined
  for (const items of [board.nodes, board.edges]) {
    if (!items.every(item => typeof item?.id === 'string' && item.id.length > 0) ||
        new Set(items.map(item => item.id)).size !== items.length) return undefined
  }
  return board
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

  private normalizeNodePaths(
    input: Omit<CanvasNode, 'relativePath'> & { relativePath?: string },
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

    return {
      ...input,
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
    for (const n of parsed.nodes) {
      const recovered: CanvasNode = { ...n }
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
      nodes.set(recovered.id, this.normalizeNodePaths(recovered))
    }
    this.nodes = nodes
    this.edges = new Map(parsed.edges.map(edge => [edge.id, edge]))
    if (typeof parsed.updatedAt === 'number') this.updatedAt = parsed.updatedAt
  }

  private async persist(): Promise<void> {
    const state = this.persistence
    const file = this.boardFilePath
    this.updatedAt = Date.now()
    try {
      // Capture an immutable payload before yielding. A workspace switch or
      // subsequent position edit must not change an already queued save.
      const text = JSON.stringify(this.getSnapshot(), null, 2) + '\n'
      await withBoardFile(file, async () => {
        if (state.blocked) return
        await mkdir(dirname(file), { recursive: true })
        if (await readBoardText(file) !== state.savedText) {
          if (state === this.persistence) {
            this.warn('画布文件已被其他窗口修改，已暂停写入。请保留当前编辑并重新打开画布。', true)
          }
          return
        }
        // Rotate only a verified previous snapshot. Never truncate the live file.
        await atomicWrite(file + '.bak', state.savedText ?? text)
        await atomicWrite(file, text)
        state.savedText = text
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
    return {
      version: 1,
      workspaceDir: this.workspaceDir,
      outputDir: this.outputDir,
      nodes: Array.from(this.nodes.values()).sort((a, b) => a.createdAt - b.createdAt),
      edges: Array.from(this.edges.values()),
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
      return node.filePaths[idx]
    }
    return node.filePath
  }

  findNodeOutputByFilePath(filePath: string): { node: CanvasNode; sourceIndex: number } | undefined {
    const node = this.findNodeByFilePath(filePath)
    if (!node) return undefined
    const target = resolve(this.workspaceDir, filePath)
    const index = (node.filePaths ?? []).findIndex(path => resolve(this.workspaceDir, path) === target)
    return { node, sourceIndex: index < 0 ? 0 : index }
  }

  findNodeByFilePath(filePath: string): CanvasNode | undefined {
    const cleanTarget = filePath.trim()
    if (!cleanTarget) return undefined
    const absTarget = isAbsolute(cleanTarget)
      ? resolve(cleanTarget)
      : resolve(this.workspaceDir, cleanTarget)
    const relTarget = relative(this.workspaceDir, absTarget)

    for (const node of this.nodes.values()) {
      const candidates = [
        ...(node.filePaths ?? []),
        ...(node.filePath ? [node.filePath] : []),
        ...(node.relativePaths ?? []),
        ...(node.relativePath ? [node.relativePath] : []),
      ]
      for (const c of candidates) {
        if (!c) continue
        if (c === cleanTarget || c === absTarget || c === relTarget) return node
        const absC = isAbsolute(c) ? resolve(c) : resolve(this.workspaceDir, c)
        if (absC === absTarget) return node
      }
    }
    return undefined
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
    const full = this.normalizeNodePaths(nodeInput)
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
    const updated = this.normalizeNodePaths(merged)
    const affectedIds = this.detectNodeInputMutationTargets(existing, updated)
    this.nodes.set(nodeId, updated)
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
        if (!insideAllowed) {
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
    this.emit({ type: 'node:delete', nodeId })
    for (const edge of removedEdges) {
      this.edges.delete(edge.id)
      this.emit({ type: 'edge:delete', edgeId: edge.id, source: edge.source, target: edge.target })
    }
    this.emitInputChange({ kind: 'nodes', nodeIds: Array.from(affectedTargets) })
    await this.persist()
    return { deleted: true, deletedFiles, preservedFiles }
  }

  assignDefaultRole(targetNodeId: string, sourceNodeId?: string): CanvasEdgeRole {
    const source = sourceNodeId ? this.nodes.get(sourceNodeId) : undefined
    const target = this.nodes.get(targetNodeId)
    const incoming = this.getIncomingEdges(targetNodeId)
    const usedRoles = new Set(incoming.map(e => e.role))

    if (source?.kind === 'video') {
      return 'video_reference'
    }

    if (target?.kind === 'video') {
      if (!usedRoles.has('first_frame')) return 'first_frame'
      if (!usedRoles.has('last_frame')) return 'last_frame'
      return 'reference_image'
    }
    if (!usedRoles.has('edit_source')) return 'edit_source'
    return 'edit_extra'
  }

  async connectEdge(options: {
    source: string
    target: string
    role?: CanvasEdgeRole
    label?: string
    sourceIndex?: number
  }): Promise<CanvasEdge> {
    const task = this.nodes.get(options.target)
    await this.ensureWritable(task?.source === 'agent' && Boolean(task.taskId || task.filePath))
    const { source, target } = options
    if (source === target) {
      throw new Error('不能将节点连接到自身。')
    }
    const sourceNode = this.nodes.get(source)
    const targetNode = this.nodes.get(target)
    if (!sourceNode || !targetNode) {
      throw new Error('连线的源节点或目标节点不存在。')
    }

    const chosenRole = options.role ?? this.assignDefaultRole(target, source)
    const chosenLabel = options.label ?? EDGE_ROLE_LABELS[chosenRole] ?? '参考图'
    const chosenSourceIndex = options.sourceIndex ?? sourceNode.selectedIndex ?? 0

    // Never reinterpret video `first_frame`/`last_frame` as `reference_image`, and never reinterpret binary `mask` as `edit_extra`!
    // Only `edit_source` on an image node may demote a prior `edit_source` to `edit_extra` (reordering primary vs extra source image).
    if (chosenRole === 'edit_source' && targetNode.kind === 'image') {
      for (const sibling of this.getIncomingEdges(target)) {
        if (
          !(sibling.source === source && (sibling.sourceIndex ?? 0) === chosenSourceIndex) &&
          sibling.role === 'edit_source'
        ) {
          const demoted: CanvasEdge = {
            ...sibling,
            role: 'edit_extra',
            label: EDGE_ROLE_LABELS.edit_extra,
          }
          this.edges.set(demoted.id, demoted)
          this.emit({ type: 'edge:upsert', edge: demoted })
        }
      }
    }

    // Reuse existing edge only when (source, target, sourceIndex) all match (allowing multiple sub-images from a 4-grid card!)
    const existing = Array.from(this.edges.values()).find(
      e =>
        e.source === source &&
        e.target === target &&
        (e.sourceIndex ?? 0) === chosenSourceIndex,
    )
    const id = existing?.id ?? `edge_${source}_${target}_${randomBytes(2).toString('hex')}`
    const edge: CanvasEdge = {
      id,
      source,
      target,
      role: chosenRole,
      label: chosenLabel,
      sourceIndex: chosenSourceIndex,
    }
    this.edges.set(id, edge)
    this.emit({ type: 'edge:upsert', edge })
    this.emitInputChange({ kind: 'nodes', nodeIds: [edge.target] })
    await this.persist()
    return edge
  }

  async updateEdgeRole(edgeId: string, role: CanvasEdgeRole): Promise<CanvasEdge | undefined> {
    await this.ensureWritable()
    const existing = this.edges.get(edgeId)
    if (!existing) return undefined
    const targetNode = this.nodes.get(existing.target)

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
            label: EDGE_ROLE_LABELS[existing.role],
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
            label: EDGE_ROLE_LABELS.edit_extra,
          }
          this.edges.set(demoted.id, demoted)
          this.emit({ type: 'edge:upsert', edge: demoted })
        }
      }
    }

    const updated: CanvasEdge = {
      ...existing,
      role,
      label: EDGE_ROLE_LABELS[role] ?? existing.label,
    }
    this.edges.set(edgeId, updated)
    this.emit({ type: 'edge:upsert', edge: updated })
    this.emitInputChange({ kind: 'nodes', nodeIds: [updated.target] })
    await this.persist()
    return updated
  }

  async deleteEdge(edgeId: string): Promise<boolean> {
    await this.ensureWritable()
    const existing = this.edges.get(edgeId)
    if (!existing) return false
    this.edges.delete(edgeId)
    this.emit({
      type: 'edge:delete',
      edgeId,
      source: existing.source,
      target: existing.target,
    })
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
      输入参考: 'input_reference',
      遮罩: 'mask',
    }
    const resolvedRole = roleMap[label] ?? this.assignDefaultRole(target, source)
    if (this.nodes.has(source) && this.nodes.has(target)) {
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
