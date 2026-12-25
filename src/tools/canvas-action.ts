import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { CanvasEdgeRole, CanvasStore } from '../canvas-store.js'
import type { LyRouterMediaConfig } from '../config.js'
import { resolveWorkspaceDir } from '../storage.js'
import { describeStorageStatus } from '../storage-config.js'
import { bindVideoInputs } from '../server/audio-inputs.js'
import { bindImageInputs } from '../reference-contract.js'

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

export function createCanvasActionTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_canvas_action',
    description:
      'Inspect and control the right-hand LYRouter Studio visual canvas directly from chat. ' +
      'Supports listing all nodes/edges ("list_nodes"), creating a draft image/video node ("create_draft"), ' +
      'connecting two nodes with a reference role ("connect_nodes"), removing a connection ("disconnect_edge"), ' +
      'auto-arranging all cards ("relayout"), or removing a node ("delete_node", preserves local disk files by default).',
    timeoutMs: 30_000,
    isConcurrencySafe: args => args.action === 'list_nodes',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: [
          'list_nodes',
          'create_draft',
          'connect_nodes',
          'disconnect_edge',
          'relayout',
          'delete_node',
        ],
        description: 'Canvas operation to execute.',
      },
      kind: {
        type: 'string',
        enum: ['image', 'video'],
        description: 'For create_draft: card type ("image" or "video", defaults to "image").',
      },
      prompt: {
        type: 'string',
        description: 'For create_draft: initial prompt text to pre-fill on the draft node.',
      },
      model: {
        type: 'string',
        description: 'For create_draft: optional model ID (defaults to configured default image/video model).',
      },
      params: {
        type: 'object',
        additionalProperties: true,
        description: 'For create_draft: optional initial model parameters (e.g. aspect_ratio, size, seconds).',
      },
      sourceNodeId: {
        type: 'string',
        description: 'For connect_nodes (or optional parent for create_draft): source node ID.',
      },
      targetNodeId: {
        type: 'string',
        description: 'For connect_nodes: target node ID.',
      },
      role: {
        type: 'string',
        enum: [
          'edit_source',
          'edit_extra',
          'mask',
          'first_frame',
          'last_frame',
          'reference_image',
          'input_reference',
          'video_reference',
          'reference_audio',
        ],
        description: 'Reference role. An audio card can only be a reference_audio input on a video card.',
      },
      edgeId: {
        type: 'string',
        description: 'For disconnect_edge: edge ID to remove.',
      },
      nodeId: {
        type: 'string',
        description: 'For delete_node: node ID to remove from the canvas.',
      },
      deleteFiles: {
        type: 'boolean',
        description:
          'For delete_node: whether to also delete local files on disk (default: false — keeps local files safe).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          nodeId: { type: 'string' },
          edgeId: { type: 'string' },
          nodeCount: { type: 'number' },
          edgeCount: { type: 'number' },
          effectiveStorageDir: { type: 'string' },
          deletedFiles: { type: 'array', items: { type: 'string' } },
          preservedFiles: { type: 'array', items: { type: 'string' } },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: String(value.summary ?? 'Canvas action completed.') }]
      },
    },
    async execute(args, exec) {
      await store.ensureLoaded()
      const action = args.action

      if (action === 'list_nodes') {
        const snapshot = store.getSnapshot()
        const workspaceDir = await resolveWorkspaceDir(ctx, exec)
        const storage = await describeStorageStatus(workspaceDir, config.outputDir)
        const nodes = snapshot.nodes.map(n => ({
          id: n.id,
          kind: n.kind,
          status: n.status,
          model: n.model,
          source: n.source,
          prompt: n.prompt.slice(0, 120),
          ...(n.filePath ? { filePath: n.filePath } : {}),
          position: n.position,
        }))
        const edges = snapshot.edges.map(e => ({
          id: e.id,
          source: e.source,
          target: e.target,
          ...(e.role ? { role: e.role } : {}),
          label: e.label,
        }))
        const lines = [
          `LYRouter Studio 画布当前共有 ${nodes.length} 张卡片、${edges.length} 条连线（存储目录：${storage.effectiveDir}）：`,
          ...nodes.map(
            n =>
              `- [${n.id}] (${n.kind}/${n.status}, ${n.model || '未选模型'}) ${n.prompt || '(无提示词)'}${n.filePath ? ` -> ${n.filePath}` : ''}`,
          ),
          ...(edges.length > 0
            ? [
                '连线关系：',
                ...edges.map(e => `- [${e.id}] ${e.source} --(${e.role || e.label})--> ${e.target}`),
              ]
            : []),
        ]
        return {
          ok: true,
          action,
          summary: lines.join('\n'),
          nodeCount: nodes.length,
          edgeCount: edges.length,
          effectiveStorageDir: storage.effectiveDir,
        }
      }

      if (action === 'create_draft') {
        if (args.kind != null && args.kind !== 'image' && args.kind !== 'video') throw new Error('仅支持创建图片或视频草稿。')
        const kind = args.kind === 'video' ? 'video' : 'image'
        const model =
          args.model?.trim() ||
          (kind === 'video' ? config.defaultVideoModel : config.defaultImageModel)
        const parentIds = args.sourceNodeId ? [args.sourceNodeId] : undefined
        const nodeId = store.createNodeId(kind === 'video' ? 'vid' : 'img')
        const params = (args.params as Record<string, unknown> | undefined) ?? {}
        const workspace = await resolveWorkspaceDir(ctx, exec)
        const role = args.role && VALID_EDGE_ROLES.has(args.role as CanvasEdgeRole) ? args.role as CanvasEdgeRole : undefined
        const { node, edges } = await store.createDraftWithEdges({
          id: nodeId,
          kind,
          status: 'draft',
          prompt: args.prompt?.trim() ?? '',
          model,
          params: kind === 'video' ? await bindVideoInputs(params, workspace) : bindImageInputs(params, workspace),
          source: 'agent',
          position: store.pickNextPosition(parentIds),
          createdAt: Date.now(),
        }, args.sourceNodeId ? [{ sourceNodeId: args.sourceNodeId, role }] : [])
        const createdEdgeId = edges[0]?.id

        return {
          ok: true,
          action,
          summary: `已在 LYRouter Studio 画布创建${kind === 'video' ? '视频' : '图片'}草稿卡片 ${node.id}（模型：${node.model}）${createdEdgeId ? `，并已从 ${args.sourceNodeId} 自动连线 (${createdEdgeId})` : ''}。`,
          nodeId: node.id,
          ...(createdEdgeId ? { edgeId: createdEdgeId } : {}),
        }
      }

      if (action === 'connect_nodes') {
        if (!args.sourceNodeId || !args.targetNodeId) {
          throw new Error('connect_nodes 需要同时提供 sourceNodeId 和 targetNodeId。')
        }
        const safeRole =
          args.role && VALID_EDGE_ROLES.has(args.role as CanvasEdgeRole)
            ? (args.role as CanvasEdgeRole)
            : undefined
        const edge = await store.connectEdge({
          source: args.sourceNodeId,
          target: args.targetNodeId,
          role: safeRole,
        })
        return {
          ok: true,
          action,
          summary: `已建立画布连线 ${edge.id}：${edge.source} --(${edge.label} / ${edge.role})--> ${edge.target}。`,
          edgeId: edge.id,
        }
      }

      if (action === 'disconnect_edge') {
        if (!args.edgeId) {
          throw new Error('disconnect_edge 需要提供 edgeId。')
        }
        const ok = await store.deleteEdge(args.edgeId)
        return {
          ok,
          action,
          summary: ok
            ? `已断开画布连线 ${args.edgeId}。`
            : `未找到画布连线 ${args.edgeId}。`,
        }
      }

      if (action === 'relayout') {
        const snapshot = await store.autoRelayout()
        return {
          ok: true,
          action,
          summary: `已对 LYRouter Studio 画布中的 ${snapshot.nodes.length} 张卡片完成一键智能排版。`,
          nodeCount: snapshot.nodes.length,
        }
      }

      if (action === 'delete_node') {
        if (!args.nodeId) {
          throw new Error('delete_node 需要提供 nodeId。')
        }
        const workspaceDir = await resolveWorkspaceDir(ctx, exec)
        const storage = await describeStorageStatus(workspaceDir, config.outputDir)
        const allowedDeleteRoots = [
          workspaceDir,
          storage.effectiveDir,
          ...(storage.customDir ? [storage.customDir] : []),
        ]
        const res = await store.deleteNode(args.nodeId, {
          deleteFiles: args.deleteFiles === true,
          allowedDeleteRoots,
        })
        if (!res.deleted) {
          return {
            ok: false,
            action,
            summary: `画布中未找到卡片 ${args.nodeId}。`,
          }
        }
        const removed = res.deletedFiles.length ? `，已删除 ${res.deletedFiles.length} 个本地文件` : ''
        const preserved = args.deleteFiles
          ? '，其余文件仍被引用、受保护或无法删除，已保留'
          : '，已保留本地文件'
        const fileHint = removed + (res.preservedFiles.length ? preserved + '：' + res.preservedFiles.join(', ') : '')
        return {
          ok: true,
          action,
          summary: `已从画布移除卡片 ${args.nodeId}${fileHint}。`,
          deletedFiles: res.deletedFiles,
          preservedFiles: res.preservedFiles,
        }
      }

      throw new Error(`不支持的画布操作: ${String(action)}`)
    },
  })
}
