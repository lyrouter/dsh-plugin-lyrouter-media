import { audioLimits } from '../audio-references.js'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { resolveLyRouterEndpoint } from '../auth.js'
import { LyRouterClient } from '../client.js'
import type { LyRouterMediaConfig } from '../config.js'
import { seedance26Profile, videoReferenceProfile } from '../param-profiles.js'

export function createListMediaModelsTool(
  ctx: Context,
  config: LyRouterMediaConfig,
): ToolDefinition {
  return defineTool({
    name: 'lyrouter_list_media_models',
    description:
      'List ALL image generation, image editing, and video generation models currently available on LYRouter (api.lyrouter.com) along with their official aspect ratios, resolution tiers, quality/duration ranges, and personalized supported_params. Always call this tool first before asking the user to choose a model or parameters.',
    timeoutMs: 35_000,
    isConcurrencySafe: () => true,
    parameters: {
      category: {
        type: 'string',
        enum: ['all', 'image', 'edit', 'video'],
        description: 'Filter models by media capability: "all" (default), "image", "edit", or "video".',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'number', required: true },
          models: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                displayName: { type: 'string' },
                apiTypes: { type: 'array', items: { type: 'string' } },
                supportedParams: { type: 'array', items: { type: 'string' } },
                personalizedParams: { type: 'array', items: { type: 'string' } },
                ratios: { type: 'array', items: { type: 'string' } },
                tiers: { type: 'array', items: { type: 'string' } },
                primaryOptionsSummary: { type: 'string' },
                defaultForCategories: { type: 'array', items: { type: 'string' } },
                prefersPublicUrl: { type: 'boolean' },
              },
            },
          },
        },
      },
      render(args, value) {
        const cat = args?.category ?? 'all'
        const lines = value.models.map(m => {
          const defTag =
            m.defaultForCategories && m.defaultForCategories.length > 0
              ? ` ⭐[默认:${m.defaultForCategories.join('/')}]`
              : ''
          const nameTag = m.displayName && m.displayName !== m.id ? ` (${m.displayName})` : ''
          const ratioTag = m.ratios?.length ? ` | 比例: ${m.ratios.join(',')}` : ''
          const tierTag = m.tiers?.length ? ` | 清晰度档位: ${m.tiers.join(',')}` : ''
          const optTag = m.primaryOptionsSummary ? ` | ${m.primaryOptionsSummary}` : ''
          const custom = m.personalizedParams?.length
            ? ` | 扩展: ${m.personalizedParams.join(', ')}`
            : ''
          const urlHint = m.prefersPublicUrl ? ' [偏好公网URL]' : ''
          return `- ${m.id}${nameTag}${defTag}${ratioTag}${tierTag}${optTag}${custom}${urlHint}`
        })
        return [
          {
            type: 'text',
            text: [
              `Available LYRouter media models (category=${cat}, total=${value.count}):`,
              ...lines,
              '提示：向用户询问模型与参数时，因为交互式提问卡片通常只支持最多 4 个快捷选项，请务必【先在普通对话正文里完整列出上方全部可用模型】（一行一个带简短定位，标出默认推荐），再在提问卡片中放 4 个跨厂商差异化快捷代表（第 1 项放默认模型），并告知用户如需选择正文中的其他模型，可在卡片底部「输入你的答案」直接填入模型 ID。同时请严格按照所选模型的合法比例、清晰度档位与参数范围提供后续选项。',
            ].join('\n'),
          },
        ]
      },
    },
    async execute(args, exec) {
      const endpoint = await resolveLyRouterEndpoint(ctx)
      const client = new LyRouterClient(endpoint, config, { clientSource: 'agent' })
      const profiles = await client.listMediaModelProfiles(args.category ?? 'all', exec.signal)

      return {
        count: profiles.length,
        models: profiles.map(p => {
          const defaultForCategories: string[] = []
          if (p.id === config.defaultImageModel) defaultForCategories.push('文生图')
          if (p.id === config.defaultEditModel) defaultForCategories.push('改图')
          if (p.id === config.defaultVideoModel) defaultForCategories.push('生视频')

          const primarySummaries: string[] = []
          for (const f of p.primaryFields) {
            if (f.min !== undefined && f.max !== undefined) {
              primarySummaries.push(`${f.key}: ${f.min}~${f.max}${f.key === 'seconds' ? 's' : ''}`)
            } else if (f.options && f.options.length > 0) {
              primarySummaries.push(`${f.key}: ${f.options.map(o => o.value).join('/')}`)
            }
          }

          if (seedance26Profile(p.id)) primarySummaries.push('可选 -1 自动时长')
          const refs = videoReferenceProfile(p.id)
          if (refs) {
            if (!refs.maxImages) primarySummaries.push('仅支持纯文本或单张首帧')
            else {
              const frames = refs.allowLastOnly ? '首帧、尾帧或首尾帧' : '首帧或首尾帧'
              primarySummaries.push(`${frames}不能与参考素材混用`)
              primarySummaries.push(`最多 ${refs.maxImages} 张参考图、${refs.maxVideos} 段视频、${refs.maxAudios} 段音频`)
              const limit = audioLimits(p.id)
              if (limit && refs.maxAudios) primarySummaries.push(
                `音频 MP3/WAV，每段 ≤15 MB、${limit.minMs/1000}–${limit.maxMs/1000} 秒，合计 ≤${limit.totalMs/1000} 秒，重复引用重复计时`,
              )
              if (refs.maxTotal) primarySummaries.push(`素材合计不超过 ${refs.maxTotal} 份`)
              if (refs.audioNeedsVisual) primarySummaries.push('音频需搭配参考图或视频')
              if (refs.taskKey === 'reference_task_type') primarySummaries.push('延长时仅允许参考视频')
            }
          }
          return {
            id: p.id,
            displayName: p.displayName,
            apiTypes: p.apiTypes,
            supportedParams: p.supportedParams,
            personalizedParams: p.advancedFields.map(f => f.key),
            ratios: p.dimensionConfig.ratios.map(r => r.value),
            tiers: p.dimensionConfig.tiers.map(t => t.value),
            ...(primarySummaries.length > 0
              ? { primaryOptionsSummary: primarySummaries.join(', ') }
              : {}),
            ...(defaultForCategories.length > 0 ? { defaultForCategories } : {}),
            prefersPublicUrl: p.prefersPublicUrl,
          }
        }),
      }
    },
  })
}
