import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasStore } from '../canvas-store.js'
import { LyRouterClient, VideoDownloadError } from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import { ImageHostRequiredError } from '../image-host.js'
import {
  enrichUpstreamReferenceError,
  prepareVideoReferences,
  shouldRetryWithImageHostOnUpstreamError,
  type PreparedVideoItem,
} from '../reference-contract.js'
import { resolveWorkspaceDir } from '../storage.js'
import { resolveEffectiveMediaSaveTarget } from '../storage-config.js'

export function createGenerateVideoTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store?: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_generate_video',
    description:
      `Generate a video from text and/or reference media via LYRouter (https://api.lyrouter.com/v1/videos). ` +
      `Supports firstFramePath, lastFramePath, referenceImagePath, inputReferencePath, referenceAudioPath, seed, enhancePrompt, returnLastFrame, and arbitrary model-specific extraParams. ` +
      `Automatically handles configured image hosting or reminds the user if a public image host URL is required. ` +
      `Default model: ${config.defaultVideoModel} (defaults to 720P resolution when size/resolution is omitted). ` +
      `[User Confirmation Policy] Video generation is billed per second and takes longer than image generation. If the user did NOT specify a video model or key preferences (aspect ratio/resolution, duration in seconds, native audio toggle) AND did NOT explicitly ask to generate immediately or use defaults: ` +
      `(1) FIRST call lyrouter_list_media_models(category="video") to fetch the live full list of available video models and their valid ratios/tiers/duration limits; ` +
      `(2) Because interactive question cards only hold ~4 options, FIRST output the COMPLETE list of live available video models in your text message (one concise line per model, marking ${config.defaultVideoModel} 720P as default), then in the interactive question card offer 4 diverse cross-vendor quick picks (e.g. default ${config.defaultVideoModel} at 720P, bytedance/doubao-seedance-2.5-flash, minimax/minimax-h3, and alibaba/wan3.0-preview or sandai/magi-2 — using only models present in the live list) plus valid aspect ratio/resolution, duration, and audio (generateAudio) options, and note they can paste any model ID from the full list into "输入你的答案", reply "使用默认", or open the right-side LYRouter Studio canvas for visual wiring. ` +
      `Skip asking and call immediately whenever the user already specified the model/parameters, explicitly said to generate directly or use defaults, just confirmed in the previous turn, or is running an automated/batch task.`,
    timeoutMs: config.videoTimeoutMs + 60_000,
    isConcurrencySafe: args => !args.outputPath,
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'Detailed prompt describing subject, camera motion, lighting, and action.',
      },
      model: {
        type: 'string',
        description: `Optional LYRouter video model ID (defaults to "${config.defaultVideoModel}").`,
      },
      seconds: {
        type: 'number',
        description: 'Optional video duration in seconds (e.g. 5 or 10).',
      },
      ratio: {
        type: 'string',
        description: 'Optional aspect ratio (e.g. "16:9", "9:16", "1:1", "21:9").',
      },
      size: {
        type: 'string',
        description: 'Optional pixel dimensions (e.g. "1280x720").',
      },
      resolution: {
        type: 'string',
        description: 'Optional resolution tier (e.g. "480p", "720p", "1080p").',
      },
      firstFramePath: {
        type: 'string',
        description: 'Optional local image path or URL to use as the opening keyframe.',
      },
      lastFramePath: {
        type: 'string',
        description: 'Optional local image path or URL to use as the ending keyframe.',
      },
      referenceImagePath: {
        type: 'string',
        description: 'Optional single subject/style reference image path or URL.',
      },
      referenceImagePaths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional ordered array of subject/style reference image paths or URLs (e.g. 1-4 for Seedance, 1-9 for HappyHorse R2V, 1-10 for Wan 3 / Magi-2).',
      },
      inputReferencePath: {
        type: 'string',
        description: 'Optional input_reference file path or URL for models supporting input_reference.',
      },
      referenceAudioPath: {
        type: 'string',
        description: 'Optional reference_audio file path or URL for audio-driven video models (e.g. HappyWan, Magi-2).',
      },
      generateAudio: {
        type: 'boolean',
        description: 'Optional native audio/soundtrack generation toggle.',
      },
      returnLastFrame: {
        type: 'boolean',
        description: 'Optional flag to request the final frame image alongside the video.',
      },
      seed: {
        type: 'integer',
        description: 'Optional deterministic seed for models supporting seed (e.g. sandai/magi-2).',
      },
      enhancePrompt: {
        type: 'boolean',
        description: 'Optional prompt enhancement toggle (e.g. sandai/magi-2).',
      },
      watermark: {
        type: 'boolean',
        description: 'Optional watermark toggle.',
      },
      extraParams: {
        type: 'object',
        additionalProperties: true,
        description:
          'Optional dictionary of model-specific personalized parameters (e.g. { "omni_reference_task_type": "subject", "output_format": "mp4" }).',
      },
      wait: {
        type: 'boolean',
        description:
          'Wait for completion and download MP4 automatically (default: true). Set false to return taskId immediately.',
      },
      outputPath: {
        type: 'string',
        description: 'Optional output MP4 file path (relative to workspace or absolute).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          taskId: { type: 'string', required: true },
          status: { type: 'string', required: true },
          model: { type: 'string', required: true },
          elapsedMs: { type: 'number', required: true },
          credentialSource: { type: 'string', required: true },
          filePath: { type: 'string' },
          byteSize: { type: 'number' },
          lastFrameUrl: { type: 'string' },
        },
      },
      render(args, value) {
        const usedDefaultModel = !args?.model?.trim()
        const explicitSize =
          args?.size ||
          args?.resolution ||
          (typeof args?.extraParams?.size === 'string' ? args.extraParams.size : undefined)
        const displaySize =
          explicitSize ||
          (value.model.toLowerCase().includes('happywan') ? '720P（默认）' : '模型默认')
        const explicitRatio =
          args?.ratio ||
          (typeof args?.extraParams?.ratio === 'string' ? args.extraParams.ratio : undefined)
        const explicitSeconds =
          typeof args?.seconds === 'number'
            ? args.seconds
            : typeof args?.extraParams?.seconds === 'number'
              ? args.extraParams.seconds
              : undefined

        const refParts: string[] = []
        if (args?.firstFramePath) refParts.push('首帧')
        if (args?.lastFramePath) refParts.push('尾帧')
        const refImgCount = args?.referenceImagePaths?.length || (args?.referenceImagePath ? 1 : 0)
        if (refImgCount > 0) refParts.push(`参考图×${refImgCount}`)
        if (args?.inputReferencePath) refParts.push('参考视频')
        if (args?.referenceAudioPath) refParts.push('参考音频')

        const paramItems: string[] = [
          `模型: ${value.model}${usedDefaultModel ? '（默认）' : ''}`,
          `分辨率: ${displaySize}`,
          `比例: ${explicitRatio || '自适应/默认'}`,
          `时长: ${typeof explicitSeconds === 'number' ? (explicitSeconds === -1 ? '自动 (-1)' : `${explicitSeconds}s`) : '模型默认'}`,
        ]
        if (typeof args?.generateAudio === 'boolean') {
          paramItems.push(`原生声音: ${args.generateAudio ? '开启' : '关闭'}`)
        }
        if (refParts.length > 0) {
          paramItems.push(`参考素材: ${refParts.join(' + ')}`)
        }
        if (args?.extraParams && Object.keys(args.extraParams).length > 0) {
          paramItems.push(`扩展参数: ${JSON.stringify(args.extraParams)}`)
        }

        if (value.filePath) {
          const mb = value.byteSize ? ` (${(value.byteSize / (1024 * 1024)).toFixed(2)} MB)` : ''
          const lines = [
            `Video generated and downloaded via LYRouter (model: ${value.model}, task: ${value.taskId}, ${(value.elapsedMs / 1000).toFixed(1)}s):`,
            `使用参数：${paramItems.join(' | ')}`,
            `保存路径：\n- ${value.filePath}${mb}`,
          ]
          if (value.lastFrameUrl) {
            lines.push(`尾帧链接 (lastFrameUrl): ${value.lastFrameUrl}`)
          }
          lines.push(
            '提示：请向用户清晰告知本次实际使用的视频模型、分辨率、时长、参数与本地 MP4 路径；成片已自动同步至右侧 LYRouter Studio 画布，用户可在对话中调整模型/分辨率/时长重生成，或在右侧画布直接播放与衍生续拍。',
          )
          return [{ type: 'text', text: lines.join('\n') }]
        }
        return [
          {
            type: 'text',
            text: [
              `Video task submitted to LYRouter (model: ${value.model}):`,
              `使用参数：${paramItems.join(' | ')}`,
              `- taskId: ${value.taskId}`,
              `- status: ${value.status}`,
              'Call lyrouter_query_video_task with this taskId to check status or download.',
              '提示：请告知用户任务已提交及使用的模型/参数，右侧 LYRouter Studio 画布也将实时同步进度。',
            ].join('\n'),
          },
        ]
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const workspaceDir = await resolveWorkspaceDir(ctx, exec)
      store?.setWorkspaceDir(workspaceDir)
      const model = args.model?.trim() || config.defaultVideoModel

      const orderedRefImagePaths =
        args.referenceImagePaths && args.referenceImagePaths.length > 0
          ? args.referenceImagePaths.filter(Boolean)
          : args.referenceImagePath
            ? [args.referenceImagePath]
            : []

      let prepared = await prepareVideoReferences({
        ctx,
        baseConfig: config.imageHost,
        workspaceDir,
        model,
        firstFrameInputs: args.firstFramePath ? [args.firstFramePath] : [],
        lastFrameInputs: args.lastFramePath ? [args.lastFramePath] : [],
        referenceImageInputs: orderedRefImagePaths,
        inputReferenceInputs: args.inputReferencePath ? [args.inputReferencePath] : [],
        referenceAudioInput: args.referenceAudioPath,
        signal: exec.signal,
      })

      const saveTarget = await resolveEffectiveMediaSaveTarget({
        sessionWorkspaceDir: workspaceDir,
        defaultOutputDir: config.outputDir,
        mediaKind: 'video',
      })
      const client = new LyRouterClient(endpoint, config, { clientSource: 'agent' })
      const submitPrepared = (prepVid: typeof prepared) => {
        const refImgs = prepVid.referenceImages.map(r => r.value)
        const inputRefs = prepVid.inputReferences.map(r => r.value)
        return client.submitVideoTask(
          {
            prompt: args.prompt,
            model,
            seconds: args.seconds,
            ratio: args.ratio,
            size: args.size,
            resolution: args.resolution,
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
            generateAudio: args.generateAudio,
            returnLastFrame: args.returnLastFrame,
            seed: args.seed,
            enhancePrompt: args.enhancePrompt,
            watermark: args.watermark,
            extraParams: args.extraParams as Record<string, unknown> | undefined,
          },
          exec.signal,
        )
      }

      let submitted
      try {
        submitted = await submitPrepared(prepared)
      } catch (err) {
        const allRefs = [
          prepared.firstFrame,
          prepared.lastFrame,
          ...prepared.referenceImages,
          ...prepared.inputReferences,
          prepared.referenceAudio,
        ].filter((r): r is PreparedVideoItem => Boolean(r))
        const unhostedLocals = allRefs.filter(r => !r.isPublicUrl && Boolean(r.localAbsPath))
        const localSizes = allRefs.map(r => r.byteSize ?? 0)
        if (
          shouldRetryWithImageHostOnUpstreamError(err, {
            model,
            hostStatus: prepared.hostStatus,
            hasUnhostedLocals: unhostedLocals.length > 0,
          })
        ) {
          if (prepared.hostStatus.configured || prepared.hostStatus.requiresPerUseConsent) {
            prepared = await prepareVideoReferences({
              ctx,
              baseConfig: config.imageHost,
              workspaceDir,
              model,
              firstFrameInputs: args.firstFramePath ? [args.firstFramePath] : [],
              lastFrameInputs: args.lastFramePath ? [args.lastFramePath] : [],
              referenceImageInputs: orderedRefImagePaths,
              inputReferenceInputs: args.inputReferencePath ? [args.inputReferencePath] : [],
              referenceAudioInput: args.referenceAudioPath,
              forceUploadAllLocals: true,
              purpose: 'retry-after-direct-rejection',
              signal: exec.signal,
            })
            submitted = await submitPrepared(prepared)
          } else {
            const enriched = enrichUpstreamReferenceError(err, {
              model,
              localByteSizes: localSizes,
            })
            throw new ImageHostRequiredError({
              model,
              localPaths: unhostedLocals.map(r => r.localAbsPath!),
              upstreamMessage: enriched.message,
            })
          }
        } else {
          throw enrichUpstreamReferenceError(err, {
            model,
            localByteSizes: localSizes,
          })
        }
      }

      // Sync to Canvas board immediately as a running node so the user sees live progress!
      let canvasNodeId: string | undefined
      if (store) {
        const parentLinks: Array<{ nodeId: string; label: string }> = []
        const linkIfFound = (ref: PreparedVideoItem | undefined, label: string) => {
          if (!ref?.localAbsPath) return
          const hit = store.findNodeByFilePath(ref.localAbsPath)
          if (hit) parentLinks.push({ nodeId: hit.id, label })
        }
        linkIfFound(prepared.firstFrame, '首帧')
        linkIfFound(prepared.lastFrame, '尾帧')
        for (const r of prepared.referenceImages) {
          linkIfFound(r, '参考图')
        }

        canvasNodeId = store.createNodeId('vid')
        await store.upsertNode({
          id: canvasNodeId,
          kind: 'video',
          status: 'running',
          prompt: args.prompt,
          model,
          params: {
            seconds: args.seconds,
            ratio: args.ratio,
            size:
              args.size ||
              args.resolution ||
              (typeof args.extraParams?.size === 'string' ? args.extraParams.size : undefined) ||
              (model.toLowerCase().includes('happywan') ? '720P' : undefined),
            resolution: args.resolution,
            generate_audio: args.generateAudio,
            seed: args.seed,
            ...(args.extraParams ?? {}),
          },
          taskId: submitted.id,
          source: 'agent',
          position: store.pickNextPosition(parentLinks.map(l => l.nodeId)),
          aspectRatio: args.ratio || '16:9',
          createdAt: Date.now(),
        })
        for (const link of parentLinks) {
          await store.addEdge(link.nodeId, canvasNodeId, link.label)
        }
      }

      if (args.wait === false) {
        return {
          taskId: submitted.id,
          status: submitted.status,
          model,
          elapsedMs: Date.now() - startedAt,
          credentialSource: endpoint.apiKeyRef,
        }
      }

      try {
        const finished = await client.waitForVideoAndDownload({
          taskId: submitted.id,
          initialState: submitted,
          workspaceDir,
          outputDir: saveTarget.effectiveDir,
          requestedPath: args.outputPath,
          onProgress: state => {
            if (store && canvasNodeId) {
              void store.patchNode(canvasNodeId, {
                status: 'running',
                progress: state.progress,
              })
            }
          },
          signal: exec.signal,
        })

        if (store && canvasNodeId) {
          await store.patchNode(canvasNodeId, {
            status: 'completed',
            filePath: finished.filePath,
            byteSize: finished.byteSize,
            elapsedMs: Date.now() - startedAt,
          })
        }

        return {
          taskId: finished.taskId,
          status: finished.status,
          model,
          filePath: finished.filePath,
          byteSize: finished.byteSize,
          elapsedMs: Date.now() - startedAt,
          credentialSource: endpoint.apiKeyRef,
          ...(finished.lastFrameUrl ? { lastFrameUrl: finished.lastFrameUrl } : {}),
        }
      } catch (err) {
        if (store && canvasNodeId) {
          await store.patchNode(canvasNodeId, {
            status: 'failed',
            taskId: submitted.id,
            error: err instanceof Error ? err.message : String(err),
            errorCode: err instanceof VideoDownloadError ? 'VIDEO_DOWNLOAD_FAILED' : 'GENERIC',
          })
        }
        throw err
      }
    },
  })
}
