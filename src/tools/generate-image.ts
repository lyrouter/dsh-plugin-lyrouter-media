import { billingOverrideError, imageSpecSummary } from '../canvas-dimensions.js'
import { ReferenceContractError } from '../reference-contract.js'
import { canvasOptions } from '../param-profiles.js'
import { DIALOG_POLICY, RESULT_GUIDANCE } from './dialog-policy.js'
import { stat } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import type { CanvasStore } from '../canvas-store.js'
import { LyRouterClient } from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import { resolveWorkspaceDir } from '../storage.js'
import { resolveEffectiveMediaSaveTarget } from '../storage-config.js'

export function createGenerateImageTool(
  ctx: Context,
  config: LyRouterMediaConfig,
  store?: CanvasStore,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_generate_image',
    description:
      `Generate one or more images from a text prompt via LYRouter (https://api.lyrouter.com/v1/images/generations), ` +
      `strictly reusing ONLY the locally configured api.lyrouter.com API key. ` +
      `Use either exact pixels or a ratio and tier. MiniMax H3 Image pixel size excludes area and aspect_ratio. ` +
      `For qwen/qwen-image-3.0 use size auto/1K/2K or pixels, n=1–6, extraParams.enable_thinking and prompt_extend_mode=direct/agent (agent only for text). ` +
      `Supports model-specific personalized parameters via extraParams (e.g. layer_decomposition, background, output_format, output_compression, area, disable_prompt_enhanced, aigc_watermark). ` +
      `Default model: ${config.defaultImageModel}. ` +
      `[User Confirmation Policy] If the user did NOT specify a model or key preferences (aspect ratio/size, quality, count) AND did NOT explicitly ask to generate immediately or use defaults: ` +
      `(1) FIRST call lyrouter_list_media_models(category="image") to fetch the live full list of available image models and their supported ratios/tiers/quality; ` +
      `(2) Because interactive question cards only hold ~4 options, FIRST output the COMPLETE list of live available image models in your text message (one concise line per model with its positioning, marking ${config.defaultImageModel} as default), then in the interactive question card offer 4 diverse cross-vendor quick picks (e.g. default ${config.defaultImageModel}, openai/gpt-image-2.6-flare, google/gemini-nano-banana-3, and alibaba/qwen-image-2.0 or minimax/minimax-h3-image-highspeed — using only models present in the live list, avoiding two variants of the same family) plus aspect ratio/size and quality choices aligned to valid model specs, and tell the user they can paste any model ID from the full list into "输入你的答案", reply "使用默认", or open the right-side LYRouter Studio canvas for visual selection. ` +
      `Skip asking and call immediately whenever the user already specified the model/parameters, explicitly said to generate directly or use defaults, just confirmed in the previous turn, or is running an automated/batch task. ` + DIALOG_POLICY,
    timeoutMs: config.imageTimeoutMs + 30_000,
    isConcurrencySafe: args => !args.outputPath,
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'Detailed text description of the image to generate.',
      },
      model: {
        type: 'string',
        description: `Optional LYRouter image model ID (defaults to "${config.defaultImageModel}"). Call lyrouter_list_media_models to inspect all models and their supported_params.`,
      },
      size: {
        type: 'string',
        description: 'Optional image resolution or preset (e.g. "1024x1024", "1536x1024", "2K", "4K").',
      },
      aspectRatio: {
        type: 'string',
        description: 'Optional aspect ratio supported by some models (e.g. "16:9", "1:1", "9:16").',
      },
      quality: {
        type: 'string',
        description: 'Optional quality setting for models that support it (e.g. "low", "medium", "high").',
      },
      n: {
        type: 'integer',
        description: 'Optional number of images to generate (default 1).',
      },
      watermark: {
        type: 'boolean',
        description: 'Optional watermark toggle for models supporting watermark control.',
      },
      extraParams: {
        type: 'object',
        additionalProperties: true,
        description:
          'Set n in only one place. Optional model-specific parameters (e.g. { "layer_decomposition": true, "background": "transparent", "output_format": "webp", "output_compression": 85 }).',
      },
      outputPath: {
        type: 'string',
        description:
          'Optional output file path (relative to session workspace or absolute). Defaults to outputs/lyrouter/img-<timestamp>.png.',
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
        const params = value.submittedParams ?? {
          ...args?.extraParams, size: args?.size ?? args?.extraParams?.size,
          aspect_ratio: args?.aspectRatio ?? args?.extraParams?.aspect_ratio,
        }
        const paramItems: string[] = [
          `模型: ${value.model}${usedDefaultModel ? '（默认）' : ''}`,
          `尺寸/比例: ${imageSpecSummary(value.model, params)}`,
        ]
        const options = value.submittedParams ?? args
        if (options?.quality) paramItems.push(`画质: ${options.quality}`)
        if (typeof options?.n === 'number') paramItems.push(`张数: ${options.n}`)
        if (typeof options?.watermark === 'boolean') paramItems.push(`水印: ${options.watermark ? '开启' : '关闭'}`)
        const extra = canvasOptions(value.submittedParams ?? args?.extraParams ?? {})
        for (const key of ['size', 'area', 'ratio', 'aspect_ratio', 'seconds', 'quality', 'n', 'watermark']) delete extra[key]
        if (Object.keys(extra).length) paramItems.push(`扩展参数: ${JSON.stringify(extra)}`)
        const lines = [
          `Image generated successfully via LYRouter (model: ${value.model}, ${(value.elapsedMs / 1000).toFixed(1)}s):`,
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
      const model = args.model?.trim() || config.defaultImageModel
      const extraParams = args.extraParams as Record<string, unknown> | undefined
      const conflict = billingOverrideError(model, { n: args.n }, extraParams)
      if (conflict) throw new ReferenceContractError(conflict)
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const workspaceDir = await resolveWorkspaceDir(ctx, exec)
      store?.setWorkspaceDir(workspaceDir)
      await store?.ensureLoaded()
      store?.assertWritable()
      const saveTarget = await resolveEffectiveMediaSaveTarget({
        sessionWorkspaceDir: workspaceDir,
        defaultOutputDir: config.outputDir,
        mediaKind: 'image',
      })

      const client = new LyRouterClient(endpoint, config, { clientSource: 'agent' })
      const result = await client.generateImage(
        {
          prompt: args.prompt,
          model,
          size: args.size,
          aspectRatio: args.aspectRatio,
          quality: args.quality,
          n: args.n,
          watermark: args.watermark,
          extraParams,
          outputPath: args.outputPath,
          outputDir: saveTarget.effectiveDir,
          workspaceDir,
        },
        exec.signal,
      )

      if (store) {
        for (const filePath of result.filePaths) {
          const info = await stat(filePath).catch(() => undefined)
          await store.upsertNode({
            id: store.createNodeId('img'),
            kind: 'image',
            status: 'completed',
            prompt: args.prompt,
            model: result.model,
            params: result.submittedParams ?? {},
            filePath,
            fileWorkspaceDir: workspaceDir,
            byteSize: info?.size,
            source: 'agent',
            position: store.pickNextPosition(),
            createdAt: Date.now(),
            elapsedMs: result.elapsedMs,
          })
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
