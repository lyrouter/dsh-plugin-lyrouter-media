import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasNode, CanvasStore } from '../canvas-store.js'
import { isVideoTerminalFailure, LyRouterClient, videoTaskProgress, videoTaskStage } from '../client.js'
import { videoFailurePatch, videoTerminalFailure } from '../video-recovery.js'
import { redactSensitiveUrls } from '../image-host.js'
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
      'Query the status of an async LYRouter video generation task (aigwt_*), and download the resulting video once completed.',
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
        description: 'Optional video file path. MP4, MOV and WebM extensions are corrected to match the downloaded file.',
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

      await store?.ensureLoaded()
      const { taskId } = args
      const existingNode = store?.findNodeByTaskId(taskId)
      const patch = async (value: Partial<CanvasNode>) => {
        if (!store || !existingNode) return
        await store.patchNode(existingNode.id, value, undefined, taskId)
      }
      const resetError = {
        error: undefined, errorCode: undefined, pendingHostPlanId: undefined, missingHostLocalPaths: undefined,
      }
      let knownComplete = existingNode?.errorCode === 'VIDEO_DOWNLOAD_FAILED' || existingNode?.taskStage === 'downloading'
      try {
        const initialState = args.wait ? undefined : await client.getVideoTask(taskId, exec.signal)
        if (initialState && videoTaskStage(initialState.status) !== 'downloading') {
          const terminal = videoTerminalFailure(initialState)
          await patch(terminal ? videoFailurePatch(taskId, terminal) : {
            status: 'running', ...videoTaskProgress(initialState), ...resetError,
          })
          return {
            taskId,
            status: initialState.status,
            ...(initialState.progress !== undefined ? { progress: initialState.progress } : {}),
            ...(initialState.errorMessage ? { errorMessage: redactSensitiveUrls(initialState.errorMessage) } : {}),
          }
        }

        // The one-shot path reaches here only after a completed response. Pass
        // it through so there is no second poll and download errors are uniform.
        const done = await client.waitForVideoAndDownload({
          taskId,
          initialState,
          workspaceDir,
          outputDir: saveTarget.effectiveDir,
          requestedPath: args.outputPath,
          signal: exec.signal,
          onProgress: async state => {
            if (isVideoTerminalFailure(state.status)) return
            if (videoTaskStage(state.status) === 'downloading') knownComplete = true
            await patch({ status: 'running', ...videoTaskProgress(state), ...resetError })
          },
        })
        await patch({
          status: 'completed',
          filePath: done.filePath,
          fileWorkspaceDir: workspaceDir,
          byteSize: done.byteSize,
          elapsedMs: done.elapsedMs,
          ...resetError,
        })
        return {
          taskId: done.taskId,
          status: done.status,
          filePath: done.filePath,
          byteSize: done.byteSize,
        }
      } catch (err) {
        await patch(videoFailurePatch(taskId, err, knownComplete, exec.signal?.aborted))
        throw err
      }
    },
  })
}
