import { randomBytes } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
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
  progress?: number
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

export class CanvasStore {
  private nodes = new Map<string, CanvasNode>()
  private edges = new Map<string, CanvasEdge>()
  private listeners = new Set<CanvasListener>()
  private inputChangeListeners = new Set<CanvasInputChangeListener>()
  private activeControllers = new Map<string, AbortController>()
  private loaded = false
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
        this.loaded = false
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
    const relativePaths = filePaths?.map(p => relative(this.workspaceDir, p))
    const relativePath = activeFile
      ? relative(this.workspaceDir, activeFile)
      : input.relativePath

    return {
      ...input,
      ...(activeFile ? { filePath: activeFile } : {}),
      ...(relativePath ? { relativePath } : {}),
      ...(filePaths ? { filePaths, relativePaths, selectedIndex: idx } : {}),
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    let raw: string | undefined
    let migratedFromLegacy = false
    try {
      raw = await readFile(this.boardFilePath, 'utf8')
    } catch {
      // Backwards-compatible seamless v0.2.0 -> v0.2.1 migration:
      // If unified global board file does not exist yet, migrate legacy workspace board.json automatically.
      if (this.globalBoardPath) {
        try {
          raw = await readFile(this.legacyWorkspaceBoardPath, 'utf8')
          migratedFromLegacy = true
        } catch {
          // Fresh board.
        }
      }
    }
    if (!raw) return

    try {
      const parsed = JSON.parse(raw) as Partial<CanvasBoardSnapshot>
      if (Array.isArray(parsed.nodes)) {
        this.nodes.clear()
        for (const n of parsed.nodes) {
          if (n && typeof n.id === 'string') {
            const recovered: CanvasNode =
              n.status === 'pending' || n.status === 'running'
                ? {
                    ...n,
                    status: 'failed',
                    error: n.taskId
                      ? `服务重启导致轮询中断，任务 ID: ${n.taskId}（可点击重新生成或查询下载）`
                      : '服务重启导致任务中断',
                  }
                : n
            this.nodes.set(recovered.id, this.normalizeNodePaths(recovered))
          }
        }
      }
      if (Array.isArray(parsed.edges)) {
        this.edges.clear()
        for (const e of parsed.edges) {
          if (e && typeof e.id === 'string') {
            this.edges.set(e.id, e)
          }
        }
      }
      if (typeof parsed.updatedAt === 'number') {
        this.updatedAt = parsed.updatedAt
      }
      if (migratedFromLegacy) {
        await this.persist()
      }
    } catch {
      // Ignore corrupt JSON on startup.
    }
  }

  private async persist(): Promise<void> {
    this.updatedAt = Date.now()
    const snapshot = this.getSnapshot()
    try {
      await mkdir(dirname(this.boardFilePath), { recursive: true })
      await writeFile(this.boardFilePath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
    } catch {
      // Best-effort persistence.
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
    await this.ensureLoaded()
    const allNodes = Array.from(this.nodes.values()).sort((a, b) => a.createdAt - b.createdAt)
    if (allNodes.length === 0) return this.getSnapshot()

    const nodeIdSet = new Set(allNodes.map(n => n.id))
    const validEdges = Array.from(this.edges.values()).filter(
      e => nodeIdSet.has(e.source) && nodeIdSet.has(e.target) && e.source !== e.target,
    )

    const connectedIds = new Set<string>()
    const outgoing = new Map<string, string[]>()
    const incoming = new Map<string, string[]>()
    for (const e of validEdges) {
      connectedIds.add(e.source)
      connectedIds.add(e.target)
      const outArr = outgoing.get(e.source) ?? []
      outArr.push(e.target)
      outgoing.set(e.source, outArr)
      const inArr = incoming.get(e.target) ?? []
      inArr.push(e.source)
      incoming.set(e.target, inArr)
    }

    const COL_STEP_X = 450
    const ROW_STEP_Y = 550
    const START_X = 80
    let cursorY = 80

    // 1. Lay out connected DAG nodes by topological depth (left -> right)
    if (connectedIds.size > 0) {
      const depth = new Map<string, number>()
      const inDegree = new Map<string, number>()
      for (const id of connectedIds) {
        inDegree.set(id, (incoming.get(id) ?? []).length)
        depth.set(id, 0)
      }

      const queue: string[] = []
      for (const n of allNodes) {
        if (connectedIds.has(n.id) && (inDegree.get(n.id) ?? 0) === 0) {
          queue.push(n.id)
        }
      }

      const visited = new Set<string>()
      while (queue.length > 0) {
        const cur = queue.shift()!
        visited.add(cur)
        const curDepth = depth.get(cur) ?? 0
        for (const next of outgoing.get(cur) ?? []) {
          depth.set(next, Math.max(depth.get(next) ?? 0, curDepth + 1))
          const rem = (inDegree.get(next) ?? 1) - 1
          inDegree.set(next, rem)
          if (rem === 0) queue.push(next)
        }
      }
      // Fallback for any nodes inside a cycle
      for (const n of allNodes) {
        if (connectedIds.has(n.id) && !visited.has(n.id)) {
          depth.set(n.id, depth.get(n.id) ?? 0)
        }
      }

      const byDepth = new Map<number, CanvasNode[]>()
      for (const n of allNodes) {
        if (!connectedIds.has(n.id)) continue
        const d = depth.get(n.id) ?? 0
        const arr = byDepth.get(d) ?? []
        arr.push(n)
        byDepth.set(d, arr)
      }

      let maxColHeight = 0
      for (const [d, list] of Array.from(byDepth.entries()).sort((a, b) => a[0] - b[0])) {
        list.forEach((node, rowIdx) => {
          node.position = {
            x: START_X + d * COL_STEP_X,
            y: cursorY + rowIdx * ROW_STEP_Y,
          }
        })
        maxColHeight = Math.max(maxColHeight, list.length * ROW_STEP_Y)
      }
      cursorY += maxColHeight + 60
    }

    // 2. Lay out standalone (unconnected) nodes in a clean 3-column grid
    const standaloneNodes = allNodes.filter(n => !connectedIds.has(n.id))
    const GRID_COLS = standaloneNodes.length <= 2 ? Math.max(standaloneNodes.length, 1) : 3
    const GRID_STEP_X = 430
    standaloneNodes.forEach((node, idx) => {
      const col = idx % GRID_COLS
      const row = Math.floor(idx / GRID_COLS)
      node.position = {
        x: START_X + col * GRID_STEP_X,
        y: cursorY + row * ROW_STEP_Y,
      }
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

  clearTaskController(nodeId: string): void {
    this.activeControllers.delete(nodeId)
  }

  cancelNodeTask(nodeId: string): boolean {
    const ctrl = this.activeControllers.get(nodeId)
    if (!ctrl) return false
    ctrl.abort(new Error('用户已取消该生成任务'))
    this.activeControllers.delete(nodeId)
    return true
  }

  async upsertNode(
    nodeInput: Omit<CanvasNode, 'relativePath'> & { relativePath?: string },
  ): Promise<CanvasNode> {
    await this.ensureLoaded()
    const previous = this.nodes.get(nodeInput.id)
    const full = this.normalizeNodePaths(nodeInput)
    const affectedIds = this.detectNodeInputMutationTargets(previous, full)
    this.nodes.set(full.id, full)
    this.emit({ type: 'node:upsert', node: full })
    this.emitInputChange({ kind: 'nodes', nodeIds: affectedIds })
    await this.persist()
    return full
  }

  async patchNode(nodeId: string, patch: Partial<CanvasNode>): Promise<CanvasNode | undefined> {
    await this.ensureLoaded()
    const existing = this.nodes.get(nodeId)
    if (!existing) return undefined
    const merged: CanvasNode = {
      ...existing,
      ...patch,
    }
    // If filePath was explicitly patched without filePaths, sync single-item filePaths unless multi-array was passed
    if (patch.filePath && !patch.filePaths) {
      merged.filePaths = [patch.filePath]
      merged.selectedIndex = 0
    }
    const updated = this.normalizeNodePaths(merged)
    const affectedIds = this.detectNodeInputMutationTargets(existing, updated)
    this.nodes.set(nodeId, updated)
    this.emit({ type: 'node:upsert', node: updated })
    this.emitInputChange({ kind: 'nodes', nodeIds: affectedIds })
    await this.persist()
    return updated
  }

  async updatePositions(positions: Record<string, { x: number; y: number }>): Promise<void> {
    await this.ensureLoaded()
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
    await this.ensureLoaded()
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
          [this.workspaceDir, ...(options.allowedDeleteRoots ?? [])]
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
    await this.ensureLoaded()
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
    await this.ensureLoaded()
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
    await this.ensureLoaded()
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
    await this.ensureLoaded()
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
    await this.ensureLoaded()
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
