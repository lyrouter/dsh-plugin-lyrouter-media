import { audioPrompt, audioSlot, withoutVideoMedia, type AudioSlot } from '../audio-references.js'
import { canvasReferences } from '../canvas-params.js'
import { videoTaskType, videoSourceMode, resolveCanvasVideoRatio } from '../video-dimensions.js'
import { billingOverrideError, SOURCE_LABELS } from '../canvas-dimensions.js'
import { videoReferenceProfile, canvasOptions, canvasExtraParams } from '../param-profiles.js'
import { DIALOG_POLICY, RESULT_GUIDANCE } from './dialog-policy.js'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasStore } from '../canvas-store.js'
import { isVideoTerminalFailure, LyRouterClient, videoTaskProgress } from '../client.js'
import { videoFailurePatch, videoTerminalFailure } from '../video-recovery.js'
import type { LyRouterMediaConfig } from '../config.js'
import { ImageHostRequiredError } from '../image-host.js'
import {
  ReferenceContractError,
  enrichUpstreamReferenceError,
  prepareVideoReferences,
  preparedVideoFields,
  orderedReferences,
  singleOrList,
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
      `Use 720p/1080p/4k for bytedance/doubao-seedance-2.6 and 480p/720p/1080p for bytedance/doubao-seedance-2.6-flash. Both support seconds -1 or 4–30 and extraParams.omni_reference_task_type auto/reference/edit/extend. Edit and extend require video. Edit inherits duration. Omit ratio for first frames, edit and extend. Video and audio references each total at most 30 seconds. ` +
      `Never mix first or last frames with reference images, videos or audio. HappyWan, HappyWan Prime and MiniMax H3 support a last frame alone. H3 Max is limited to text or a single first frame on this integration. HappyWan extend accepts only videos. To use additional images, put all images in referenceImagePaths and describe the desired opening and ending in the prompt. This does not lock the frames. ` +
      `Use 480p or 720p for Seedance 2.0 Fast/Mini and 2.5 Flash. Seedance and MiniMax H3 frame images control framing. HappyWan edit/extend uses reference_task_type and follows the source video. Magi-2 only supports auto. ` +
      `Automatically handles configured image hosting or reminds the user if a public image host URL is required. ` +
      `Default model: ${config.defaultVideoModel} (defaults to 720P resolution when size/resolution is omitted). ` +
      `[User Confirmation Policy] Video generation is billed per second and takes longer than image generation. If the user did NOT specify a video model or key preferences (aspect ratio/resolution, duration in seconds, native audio toggle) AND did NOT explicitly ask to generate immediately or use defaults: ` +
      `(1) FIRST call lyrouter_list_media_models(category="video") to fetch the live full list of available video models and their valid ratios/tiers/duration limits; ` +
      `(2) Because interactive question cards only hold ~4 options, FIRST output the COMPLETE list of live available video models in your text message (one concise line per model, marking ${config.defaultVideoModel} 720P as default), then in the interactive question card offer 4 diverse cross-vendor quick picks (e.g. default ${config.defaultVideoModel} at 720P, bytedance/doubao-seedance-2.5-flash, minimax/minimax-h3, and alibaba/wan3.0-preview or sandai/magi-2 — using only models present in the live list) plus valid aspect ratio/resolution, duration, and audio (generateAudio) options, and note they can paste any model ID from the full list into "输入你的答案", reply "使用默认", or open the right-side LYRouter Studio canvas for visual wiring. ` +
      `Skip asking and call immediately whenever the user already specified the model/parameters, explicitly said to generate directly or use defaults, just confirmed in the previous turn, or is running an automated/batch task. ` + DIALOG_POLICY,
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
        description: 'Optional pixel dimensions or model tier (Seedance 2.6 standard 720p/1080p/4k, Flash 480p/720p/1080p).',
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
          'Ordered subject/style reference images. See lyrouter_list_media_models for per-model limits.',
      },
      inputReferencePath: {
        type: 'string',
        description: 'Optional input_reference file path or URL for models supporting input_reference.',
      },
      inputReferencePaths: {
        type: 'array', items: { type: 'string' },
        description: 'Ordered reference video paths or HTTPS URLs. Use this instead of inputReferencePath for multiple videos.',
      },
      referenceAudioPaths: {
        type: 'array', items: { type: 'string' },
        description: 'Ordered audio paths or HTTPS URLs, independent of generateAudio. Use this instead of referenceAudioPath for multiple audio clips.',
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
          'Prefer top-level seconds and generateAudio. Do not duplicate them here. Model-specific parameters, e.g. { "omni_reference_task_type": "edit", "output_format": "mp4" } for Seedance 2.6 with a reference video.',
      },
      wait: {
        type: 'boolean',
        description:
          'Wait for completion and download the video automatically (default: true). Set false to return taskId immediately.',
      },
      outputPath: {
        type: 'string',
        description: 'Optional video file path (relative to workspace or absolute). MP4, MOV and WebM extensions are corrected to match the downloaded file.',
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
          submittedParams: { type: 'object', additionalProperties: true },
          filePath: { type: 'string' },
          byteSize: { type: 'number' },
          lastFrameUrl: { type: 'string' },
        },
      },
      render(args, value) {
        const usedDefaultModel = !args?.model?.trim()
        const params = value.submittedParams ?? {
          ...args?.extraParams, size: args?.size ?? args?.resolution ?? args?.extraParams?.size,
          ratio: args?.ratio ?? args?.extraParams?.ratio, seconds: args?.seconds ?? args?.extraParams?.seconds,
        }
        const first = args?.firstFramePath || args?.extraParams?.first_frame
        const last = args?.lastFramePath || args?.extraParams?.last_frame
        const source = videoSourceMode(value.model, { ...params, first_frame: first, last_frame: last })
        const displaySize = params.size || (value.model.toLowerCase().includes('happywan') ? '720P（默认）' : '模型默认')
        const ratio = resolveCanvasVideoRatio(value.model, params)
        const explicitSeconds = params.seconds

        const refParts: string[] = []
        const count = (value: unknown) => Array.isArray(value) ? value.length : value ? 1 : 0
        if (count(first)) refParts.push('首帧')
        if (count(last)) refParts.push('尾帧')
        const images = args?.referenceImagePaths?.length || count(args?.referenceImagePath || args?.extraParams?.reference_image)
        const videos = args?.inputReferencePaths?.length || count(args?.inputReferencePath || args?.extraParams?.input_reference)
        const audios = args?.referenceAudioPaths?.length || count(args?.referenceAudioPath || args?.extraParams?.reference_audio)
        if (images) refParts.push(`参考图×${images}`)
        if (videos) refParts.push(`参考视频×${videos}`)
        if (audios) refParts.push(`参考音频×${audios}`)
        const paramItems: string[] = [
          `模型: ${value.model}${usedDefaultModel ? '（默认）' : ''}`,
          `分辨率: ${displaySize}`,
          `比例: ${source ? SOURCE_LABELS[source] : ratio === 'adaptive' ? '自适应/默认' : ratio}`,
          `时长: ${source === 'edit' ? '跟随源视频' : typeof explicitSeconds === 'number' ? (explicitSeconds === -1 ? '自动 (-1)' : `${explicitSeconds}s`) : '模型默认'}`,
        ]
        const audio = value.submittedParams ? value.submittedParams.generate_audio : args?.generateAudio
        if (typeof audio === 'boolean') {
          paramItems.push(`原生声音: ${audio ? '开启' : '关闭'}`)
        }
        if (refParts.length > 0) {
          paramItems.push(`参考素材: ${refParts.join(' + ')}`)
        }
        const extra = canvasOptions(value.submittedParams ?? args?.extraParams ?? {})
        for (const key of ['size', 'area', 'ratio', 'aspect_ratio', 'seconds', 'generate_audio']) delete extra[key]
        if (Object.keys(extra).length) paramItems.push(`扩展参数: ${JSON.stringify(extra)}`)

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
            RESULT_GUIDANCE,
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
              '请用用户当前语言简洁交付任务编号、状态、模型和关键参数，并说明右侧 LYRouter Studio 画布会同步进度。',
            ].join('\n'),
          },
        ]
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const model = args.model?.trim() || config.defaultVideoModel
      const extras = args.extraParams as Record<string, unknown> | undefined
      // Match legacy duration conflicts without changing which extras the client submits.
      const billing = canvasExtraParams(model, extras ?? {})
      const conflict = billingOverrideError(model, { seconds: args.seconds, generate_audio: args.generateAudio }, billing)
      if (conflict) throw new ReferenceContractError(conflict)
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const workspaceDir = await resolveWorkspaceDir(ctx, exec)
      store?.setWorkspaceDir(workspaceDir)
      await store?.ensureLoaded()
      store?.assertWritable()
      const profile = videoReferenceProfile(model)
      if (!profile && (args.inputReferencePaths?.length || args.referenceAudioPaths?.length)) {
        throw new Error('当前模型未声明多段视频或音频支持，请改用单段素材或选择支持多段参考的模型。')
      }
      const paths = (field: string, single?: string, multiple?: string[]) => profile
        ? orderedReferences(field, multiple, single, extras?.[field])
        : orderedReferences(field, multiple?.length ? multiple : single || extras?.[field])
      const firstFrameInputs = paths('first_frame', args.firstFramePath)
      const lastFrameInputs = paths('last_frame', args.lastFramePath)
      const orderedRefImagePaths = paths('reference_image', args.referenceImagePath, args.referenceImagePaths)
      const inputReferenceInputs = paths('input_reference', args.inputReferencePath, args.inputReferencePaths)
      const audioPaths = paths('reference_audio', args.referenceAudioPath, args.referenceAudioPaths)
      const referenceAudioInput = singleOrList(audioPaths)

      let prepared = await prepareVideoReferences({
        ctx,
        baseConfig: config.imageHost,
        lyrouterApiKey: endpoint.apiKey,
        workspaceDir,
        model,
        firstFrameInputs,
        lastFrameInputs,
        referenceImageInputs: orderedRefImagePaths,
        inputReferenceInputs,
        referenceAudioInput,
        taskType: videoTaskType(model, extras),
        signal: exec.signal,
      })

      const extraParams = { ...extras }
      for (const field of ['first_frame','last_frame','reference_image','input_reference','reference_audio']) delete extraParams[field]
      const saveTarget = await resolveEffectiveMediaSaveTarget({
        sessionWorkspaceDir: workspaceDir,
        defaultOutputDir: config.outputDir,
        mediaKind: 'video',
      })
      const client = new LyRouterClient(endpoint, config, {
        clientSource: 'agent',
        beforeSubmit: async () => { store?.assertWritable() },
      })
      const submitPrepared = (prepVid: typeof prepared) => {
        return client.submitVideoTask(
          {
            prompt: audioPrompt(args.prompt),
            model,
            seconds: args.seconds,
            ratio: args.ratio,
            size: args.size,
            resolution: args.resolution,
            ...preparedVideoFields(prepVid),
            generateAudio: args.generateAudio,
            returnLastFrame: args.returnLastFrame,
            seed: args.seed,
            enhancePrompt: args.enhancePrompt,
            watermark: args.watermark,
            extraParams,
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
          ...prepared.referenceAudios,
        ].filter((r): r is PreparedVideoItem => Boolean(r))
        const unhostedLocals = [prepared.firstFrame, prepared.lastFrame, ...prepared.referenceImages].filter((r): r is PreparedVideoItem => Boolean(r && !r.isPublicUrl))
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
              lyrouterApiKey: endpoint.apiKey,
              workspaceDir,
              model,
              firstFrameInputs,
              lastFrameInputs,
              referenceImageInputs: orderedRefImagePaths,
              inputReferenceInputs,
              referenceAudioInput,
              taskType: videoTaskType(model, extras),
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
              localPaths: unhostedLocals.flatMap(r => r.localAbsPath ? [r.localAbsPath] : []),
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
        const parentLinks: Array<{ nodeId: string; role: 'first_frame' | 'last_frame' | 'reference_image' | 'input_reference'; sourceIndex: number }> = []
        const unlinked: Array<{ path: string; role: typeof parentLinks[number]['role']; index: number }> = []
        const linkIfFound = (ref: PreparedVideoItem | undefined, raw: string | undefined, role: typeof parentLinks[number]['role'], index = 0) => {
          const path = ref?.localAbsPath ?? raw
          if (!path) return
          const hit = store.findNodeOutputByFilePath(path)
          // Canvas edges are unique per source and output. Keep repeated slots by index.
          if (hit && !parentLinks.some(p => p.nodeId === hit.node.id && p.sourceIndex === hit.sourceIndex)) {
            parentLinks.push({ nodeId: hit.node.id, sourceIndex: hit.sourceIndex, role })
          } else unlinked.push({ path, role, index })
        }
        linkIfFound(prepared.firstFrame, firstFrameInputs[0], 'first_frame')
        linkIfFound(prepared.lastFrame, lastFrameInputs[0], 'last_frame')
        prepared.referenceImages.forEach((ref, index) => linkIfFound(ref, orderedRefImagePaths[index], 'reference_image', index))
        prepared.inputReferences.forEach((ref, index) => linkIfFound(ref, inputReferenceInputs[index], 'input_reference', index))

        const audioLinks: { sourceNodeId: string; role: 'reference_audio'; edgeId: string; sourceIndex: number }[] = []
        const slots = prepared.referenceAudios.map((item, index): AudioSlot => {
          const slotId = 'audio_' + index
          const hit = item.localAbsPath && store.findNodeOutputByFilePath(item.localAbsPath)
          if (hit && hit.node.kind === 'audio' && hit.node.sha256 === item.sha256) {
            audioLinks.push({ sourceNodeId: hit.node.id, role: 'reference_audio', sourceIndex: 0, edgeId: slotId })
            return { slotId, kind: 'wired', edgeId: slotId, durationMs: item.durationMs }
          }
          if (item.localAbsPath) return { slotId, kind: 'local', path: item.localAbsPath, sha256: item.sha256, durationMs: item.durationMs }
          return audioSlot(audioPaths[index], slotId)
        })
        canvasNodeId = store.createNodeId('vid')
        await store.createDraftWithEdges({
          id: canvasNodeId,
          kind: 'video',
          status: 'running',
          prompt: args.prompt,
          model,
          params: {
            ...withoutVideoMedia(submitted.submittedParams),
            ...canvasReferences('video', { _agentUnlinkedVideoRefs: unlinked, ...(slots.length && { _audioSlots: slots }) }),
          },
          dimensionSource: videoSourceMode(model, {
            ...submitted.submittedParams,
            first_frame: Boolean(prepared.firstFrame),
            last_frame: Boolean(prepared.lastFrame),
          }),
          taskId: submitted.id,
          ...videoTaskProgress(submitted),
          source: 'agent',
          position: store.pickNextPosition(parentLinks.map(l => l.nodeId)),
          createdAt: Date.now(),
        }, [...parentLinks.map(link => ({ sourceNodeId: link.nodeId, role: link.role, sourceIndex: link.sourceIndex })), ...audioLinks])
      }

      if (args.wait === false) {
        const terminal = videoTerminalFailure(submitted)
        if (terminal && store && canvasNodeId) {
          await store.patchNode(canvasNodeId, videoFailurePatch(submitted.id, terminal), undefined, submitted.id)
        }
        return {
          taskId: submitted.id,
          status: submitted.status,
          model,
          elapsedMs: Date.now() - startedAt,
          credentialSource: endpoint.apiKeyRef,
          submittedParams: submitted.submittedParams,
        }
      }

      try {
        const finished = await client.waitForVideoAndDownload({
          taskId: submitted.id,
          initialState: submitted,
          workspaceDir,
          outputDir: saveTarget.effectiveDir,
          requestedPath: args.outputPath,
          onProgress: async state => {
            if (store && canvasNodeId && !isVideoTerminalFailure(state.status)) {
              await store.patchNode(canvasNodeId, {
                status: 'running',
                ...videoTaskProgress(state),
              }, undefined, submitted.id)
            }
          },
          signal: exec.signal,
        })

        if (store && canvasNodeId) {
          await store.patchNode(canvasNodeId, {
            status: 'completed',
            filePath: finished.filePath,
            fileWorkspaceDir: workspaceDir,
            byteSize: finished.byteSize,
            elapsedMs: Date.now() - startedAt,
            error: undefined,
            errorCode: undefined,
          }, undefined, submitted.id)
        }

        return {
          taskId: finished.taskId,
          status: finished.status,
          model,
          filePath: finished.filePath,
          byteSize: finished.byteSize,
          elapsedMs: Date.now() - startedAt,
          credentialSource: endpoint.apiKeyRef,
          submittedParams: submitted.submittedParams,
          ...(finished.lastFrameUrl ? { lastFrameUrl: finished.lastFrameUrl } : {}),
        }
      } catch (err) {
        const node = canvasNodeId ? store?.getNode(canvasNodeId) : undefined
        const failure = videoFailurePatch(submitted.id, err, node?.taskStage === 'downloading', exec.signal?.aborted)
        if (store && canvasNodeId) {
          await store.patchNode(canvasNodeId, failure, undefined, submitted.id)
        }
        if (failure.errorCode !== 'GENERIC') {
          throw new Error(`视频任务 ${submitted.id} 已提交，请用 lyrouter_query_video_task 继续查询或下载，无需重新生成。${failure.error}`)
        }
        throw err
      }
    },
  })
}
