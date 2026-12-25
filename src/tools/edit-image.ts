import { billingOverrideError, imageSpecSummary } from '../canvas-dimensions.js'
import { DIALOG_POLICY, RESULT_GUIDANCE } from './dialog-policy.js'
import { stat } from 'node:fs/promises'
import { canvasReferences } from '../canvas-params.js'
import { resolveImageDimensions } from '../image-dimensions.js'
import { QWEN_IMAGE_3, canvasOptions, hasImageDimensionContract, imageDimensionMode } from '../param-profiles.js'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasStore } from '../canvas-store.js'
import { LyRouterClient } from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import { ImageHostRequiredError } from '../image-host.js'
import {
  ReferenceContractError,
  enrichUpstreamReferenceError,
  prepareImageEditGroup,
  shouldRetryWithImageHostOnUpstreamError,
} from '../reference-contract.js'
import { resolveWorkspaceDir } from '../storage.js'
import { resolveEffectiveMediaSaveTarget } from '../storage-config.js'

export function createEditImageTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store?: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_edit_image',
    description:
      `Edit or transform an existing local or remote image via LYRouter (https://api.lyrouter.com/v1/images/edits). ` +
      `Use either exact pixels or a ratio and tier. MiniMax H3 Image pixel size excludes area and aspect_ratio. ` +
      `For qwen/qwen-image-3.0 use 1–3 sources, no mask, size auto/1K/2K or pixels, extraParams.enable_thinking and optional prompt_extend_mode=direct. ` +
      `Supports maskPath, extraImagePaths, and arbitrary model-specific extraParams (e.g. background, task, output_format). ` +
      `Automatically uses configured image hosting when needed, or prompts the user if a public image host URL is required. ` +
      `Default model: ${config.defaultEditModel}. ` +
      `[User Confirmation Policy] If the user did NOT specify an edit model or output preferences (aspect ratio/resolution such as 1K/2K/4K or 8K UPSCALE) AND did NOT explicitly ask to edit immediately or use defaults: ` +
      `(1) FIRST call lyrouter_list_media_models(category="edit") to fetch the live full list of available image-edit models and their supported ratios/tiers; ` +
      `(2) Because interactive question cards only hold ~4 options, FIRST output the COMPLETE list of live available edit models in your text message (one concise line per model, marking ${config.defaultEditModel} as default), then in the interactive question card offer 4 diverse cross-vendor quick picks (e.g. default ${config.defaultEditModel}, google/gemini-nano-banana-3, openai/gpt-image-2.6-flare, alibaba/qwen-image-2.0 — using only models present in the live list, avoiding two variants of the same family) plus valid output resolution/ratio options, and note they can paste any model ID from the full list into "输入你的答案", reply "使用默认", or open the right-side LYRouter Studio canvas to wire multiple reference images visually. ` +
      `Skip asking and call immediately whenever the user already specified the model/parameters, explicitly said to run directly or use defaults, just confirmed in the previous turn, or is running an automated/batch task. ` + DIALOG_POLICY,
    timeoutMs: config.imageTimeoutMs + 30_000,
    isConcurrencySafe: args => !args.outputPath,
    parameters: {
      imagePath: {
        type: 'string',
        required: true,
        description: 'Source image path (relative to workspace or absolute) or HTTP(S) URL.',
      },
      prompt: {
        type: 'string',
        description:
          'Instruction describing how to edit or transform the image (may be omitted when using gemini-nano-banana-3 with extraParams.task="UPSCALE").',
      },
      extraImagePaths: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional additional reference image paths or URLs for multi-image editing.',
      },
      maskPath: {
        type: 'string',
        description: 'Optional local PNG mask path or URL for inpainting models (e.g. gemini-nano-banana-3).',
      },
      model: {
        type: 'string',
        description: `Optional LYRouter image-edit model ID (defaults to "${config.defaultEditModel}").`,
      },
      size: {
        type: 'string',
        description: 'Optional output resolution (e.g. "1024x1024", "2K").',
      },
      aspectRatio: {
        type: 'string',
        description: 'Optional aspect ratio (e.g. "16:9", "1:1").',
      },
      n: { type: 'integer', description: 'Qwen Image 3.0 output count, from 1 to 6.' },
      watermark: { type: 'boolean', description: 'Optional watermark toggle; defaults off when supported.' },
      extraParams: {
        type: 'object',
        additionalProperties: true,
        description: 'Set n in only one place. Optional model-specific parameters (e.g. { "background": "transparent", "task": "inpaint" }).',
      },
      outputPath: {
        type: 'string',
        description: 'Optional output file path. Defaults to outputs/lyrouter/edit-<timestamp>.png.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          filePaths: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          model: { type: 'string', required: true },
          elapsedMs: { type: 'number', required: true },
          credentialSource: { type: 'string', required: true },
          submittedParams: { type: 'object', additionalProperties: true },
          revisedPrompt: { type: 'string' },
        },
      },
      render(args, value) {
        const usedDefaultModel = !args?.model?.trim()
        const refCount = 1 + (args?.extraImagePaths?.length ?? 0)
        const params = value.submittedParams ?? {
          ...args?.extraParams, size: args?.size ?? args?.extraParams?.size,
          aspect_ratio: args?.aspectRatio ?? args?.extraParams?.aspect_ratio,
        }
        const paramItems: string[] = [
          `模型: ${value.model}${usedDefaultModel ? '（默认）' : ''}`,
          `参考图: ${refCount} 张${args?.maskPath ? ' + 蒙版' : ''}`,
          `尺寸/比例: ${imageSpecSummary(value.model, params, Boolean(args?.maskPath))}`,
        ]
        const extra = canvasOptions(value.submittedParams ?? args?.extraParams ?? {})
        for (const key of ['size', 'area', 'ratio', 'aspect_ratio', 'seconds']) delete extra[key]
        if (Object.keys(extra).length) paramItems.push(`扩展参数: ${JSON.stringify(extra)}`)
        const lines = [
          `Image edited successfully via LYRouter (model: ${value.model}, ${(value.elapsedMs / 1000).toFixed(1)}s):`,
          `使用参数：${paramItems.join(' | ')}`,
          '保存路径：',
          ...value.filePaths.map(p => `- ${p}`),
        ]
        if (value.revisedPrompt) {
          lines.push(`修订后提示词 (revisedPrompt): ${value.revisedPrompt}`)
        }
        lines.push(
          RESULT_GUIDANCE,
        )
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const model = args.model?.trim() || config.defaultEditModel
      const extras = args.extraParams as Record<string, unknown> | undefined
      const conflict = billingOverrideError(model, { n: args.n }, extras)
      if (conflict) throw new ReferenceContractError(conflict)
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const workspaceDir = await resolveWorkspaceDir(ctx, exec)
      store?.setWorkspaceDir(workspaceDir)
      await store?.ensureLoaded()
      store?.assertWritable()

      if (model === QWEN_IMAGE_3 && !args.prompt?.trim()) throw new Error('Qwen Image 3.0 需要改图提示词。')
      const saveTarget = await resolveEffectiveMediaSaveTarget({
        sessionWorkspaceDir: workspaceDir,
        defaultOutputDir: config.outputDir,
        mediaKind: 'image',
      })
      const client = new LyRouterClient(endpoint, config, { clientSource: 'agent' })
      const allMedia = await client.listMediaModels('all', exec.signal).catch(() => undefined)
      const modelMeta = allMedia?.find(m => m.id === model)
      const orderedSourcePaths = [args.imagePath, ...(args.extraImagePaths ?? [])]
      const extraParams: Record<string, unknown> = {
        ...extras,
        ...(model === QWEN_IMAGE_3 && args.n !== undefined ? { n: args.n } : {}),
        ...(typeof args.watermark === 'boolean' ? { watermark: args.watermark, aigc_watermark: args.watermark } : {}),
      }

      if (hasImageDimensionContract(model)) {
        resolveImageDimensions(model, {
          ...extraParams, size: args.size ?? extraParams.size, aspect_ratio: args.aspectRatio ?? extraParams.aspect_ratio,
        }, true, Boolean(args.maskPath))
      }
      let preparedGroup = await prepareImageEditGroup({
        ctx,
        baseConfig: config.imageHost,
          lyrouterApiKey: endpoint.apiKey,
        workspaceDir,
        model,
        modelMeta,
        sourceInputs: orderedSourcePaths,
        maskInput: args.maskPath,
        size: args.size,
        extraParams,
        signal: exec.signal,
      })

      const runEditGroup = (grp: typeof preparedGroup) =>
        client.editImage(
          {
            prompt: args.prompt ?? '',
            image: grp.sources[0]!.value,
            extraImages:
              grp.sources.length > 1 ? grp.sources.slice(1).map(s => s.value) : undefined,
            sourceMimeTypes: grp.sources.map(s => s.mimeType),
            mask: grp.maskValue,
            model,
            size: args.size,
            aspectRatio: args.aspectRatio,
            extraParams,
            outputPath: args.outputPath,
            outputDir: saveTarget.effectiveDir,
            workspaceDir,
          },
          exec.signal,
        )

      let result
      try {
        result = await runEditGroup(preparedGroup)
      } catch (err) {
        const unhostedLocals = preparedGroup.sources.filter(
          r => !r.isPublicUrl,
        )
        const localSizes = preparedGroup.sources.map(s => s.byteSize ?? 0)
        if (
          shouldRetryWithImageHostOnUpstreamError(err, {
            model,
            hostStatus: preparedGroup.hostStatus,
            hasUnhostedLocals: unhostedLocals.length > 0,
          })
        ) {
          if (preparedGroup.hostStatus.configured || preparedGroup.hostStatus.requiresPerUseConsent) {
            preparedGroup = await prepareImageEditGroup({
              ctx,
              baseConfig: config.imageHost,
          lyrouterApiKey: endpoint.apiKey,
              workspaceDir,
              model,
              modelMeta,
              sourceInputs: orderedSourcePaths,
              maskInput: args.maskPath,
              size: args.size,
              extraParams,
              forceUploadAllLocals: true,
              purpose: 'retry-after-direct-rejection',
              signal: exec.signal,
            })
            result = await runEditGroup(preparedGroup)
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

      if (store) {
        const sources = [...preparedGroup.sources.map((source, index) => ({ path: source.localAbsPath ?? orderedSourcePaths[index], role: index === 0 ? 'edit_source' as const : 'edit_extra' as const })),
          ...(args.maskPath ? [{ path: preparedGroup.maskLocalAbsPath ?? args.maskPath, role: 'mask' as const }] : [])]
        const unlinked: Array<{path: string; role: string; index: number}> = []
        const linked = new Set<string>()
        const parentNodes = sources.flatMap((source, index) => {
          const found = source.path ? store.findNodeOutputByFilePath(source.path) : undefined
          const key = found && `${found.node.id}:${found.sourceIndex}`
          const hit = model === QWEN_IMAGE_3 && key && linked.has(key) ? undefined : found
          if (key) linked.add(key)
          if (!hit && source.path) unlinked.push({ path: source.path, role: source.role, index })
          return hit ? [{ ...hit, role: source.role }] : []
        })
        const parentIds = parentNodes.map(parent => parent.node.id)
        for (const filePath of result.filePaths) {
          const info = await stat(filePath).catch(() => undefined)
          const node = await store.upsertNode({
            id: store.createNodeId('edit'),
            kind: 'image',
            status: 'completed',
            prompt: args.prompt ?? 'UPSCALE',
            model: result.model,
            params: {
              ...result.submittedParams,
              ...canvasReferences('image', { _agentUnlinkedImageRefs: unlinked }),
            },
            dimensionSource: imageDimensionMode(model, extraParams, Boolean(args.maskPath)),
            filePath,
            fileWorkspaceDir: workspaceDir,
            byteSize: info?.size,
            source: 'agent',
            position: store.pickNextPosition(parentIds.length > 0 ? parentIds : undefined),
            createdAt: Date.now(),
            elapsedMs: result.elapsedMs,
          })
          for (let i = 0; i < parentNodes.length; i++) {
            await store.connectEdge({
              source: parentNodes[i]!.node.id,
              target: node.id,
              sourceIndex: parentNodes[i]!.sourceIndex,
              role: parentNodes[i]!.role,
            })
          }
        }
      }

      return {
        filePaths: result.filePaths,
        model: result.model,
        elapsedMs: result.elapsedMs,
        credentialSource: endpoint.apiKeyRef,
        submittedParams: result.submittedParams,
        ...(result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {}),
      }
    },
  })
}
