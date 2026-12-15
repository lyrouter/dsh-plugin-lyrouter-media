import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasStore } from '../canvas-store.js'
import { LyRouterClient } from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import { resolveWorkspaceDir } from '../storage.js'
import { resolveEffectiveMediaSaveTarget } from '../storage-config.js'

export function createQueryVideoTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store?: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_query_video_task',
    description:
      'Query the status of an async LYRouter video generation task (aigwt_*), and download the resulting MP4 file once completed.',
    timeoutMs: config.videoTimeoutMs + 60_000,
    isConcurrencySafe: args => !args.outputPath,
    parameters: {
      taskId: {
        type: 'string',
        required: true,
        description: 'Video task ID returned by lyrouter_generate_video (e.g. "aigwt_...").',
      },
      wait: {
        type: 'boolean',
        description:
          'If true, poll until completion and download. If false (default), check once and download only if already completed.',
      },
      outputPath: {
        type: 'string',
        description: 'Optional output MP4 file path when downloading.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          progress: { type: 'number' },
          filePath: { type: 'string' },
          byteSize: { type: 'number' },
          errorMessage: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value.filePath) {
          return [
            {
              type: 'text',
              text: `Video task ${value.taskId} completed and saved to:\n- ${value.filePath}`,
            },
          ]
        }
        const extra = value.errorMessage
          ? ` (error: ${value.errorMessage})`
          : value.progress !== undefined
            ? ` (progress: ${value.progress}%)`
            : ''
        return [
          {
            type: 'text',
            text: `Video task ${value.taskId} status: ${value.status}${extra}`,
          },
        ]
      },
    },
    async execute(args, exec) {
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const workspaceDir = await resolveWorkspaceDir(ctx, exec)
      store?.setWorkspaceDir(workspaceDir)
      const saveTarget = await resolveEffectiveMediaSaveTarget({
        sessionWorkspaceDir: workspaceDir,
        defaultOutputDir: config.outputDir,
        mediaKind: 'video',
      })
      const client = new LyRouterClient(endpoint, config, { clientSource: 'agent' })

      const existingNode = store?.findNodeByTaskId(args.taskId)

      if (args.wait) {
        const done = await client.waitForVideoAndDownload({
          taskId: args.taskId,
          workspaceDir,
          outputDir: saveTarget.effectiveDir,
          requestedPath: args.outputPath,
          signal: exec.signal,
        })
        if (store && existingNode) {
          await store.patchNode(existingNode.id, {
            status: 'completed',
            filePath: done.filePath,
            byteSize: done.byteSize,
            elapsedMs: done.elapsedMs,
            error: undefined,
            errorCode: undefined,
            pendingHostPlanId: undefined,
            missingHostLocalPaths: undefined,
          })
        }
        return {
          taskId: done.taskId,
          status: done.status,
          filePath: done.filePath,
          byteSize: done.byteSize,
        }
      }

      const state = await client.getVideoTask(args.taskId, exec.signal)
      const norm = state.status.toLowerCase()
      if (norm === 'completed' || norm === 'succeeded' || norm === 'success') {
        const downloaded = await client.downloadVideoContent({
          taskId: args.taskId,
          workspaceDir,
          outputDir: saveTarget.effectiveDir,
          requestedPath: args.outputPath,
          fallbackDirectUrl: state.videoUrl,
          signal: exec.signal,
        })
        if (store && existingNode) {
          await store.patchNode(existingNode.id, {
            status: 'completed',
            filePath: downloaded.filePath,
            byteSize: downloaded.byteSize,
            error: undefined,
            errorCode: undefined,
            pendingHostPlanId: undefined,
            missingHostLocalPaths: undefined,
          })
        }
        return {
          taskId: state.id,
          status: state.status,
          filePath: downloaded.filePath,
          byteSize: downloaded.byteSize,
        }
      }

      return {
        taskId: state.id,
        status: state.status,
        ...(state.progress !== undefined ? { progress: state.progress } : {}),
        ...(state.errorMessage ? { errorMessage: state.errorMessage } : {}),
      }
    },
  })
}
