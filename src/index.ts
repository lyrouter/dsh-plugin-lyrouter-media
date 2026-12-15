import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-tools'
import { CanvasStore } from './canvas-store.js'
import { resolveConfig, type LyRouterMediaConfig } from './config.js'
import { registerWebServerRoutes } from './server/routes.js'
import { getGlobalBoardFilePath } from './storage-config.js'
import { createCanvasActionTool } from './tools/canvas-action.js'
import { createConfigureImageHostTool } from './tools/configure-image-host.js'
import { createEditImageTool } from './tools/edit-image.js'
import { createGenerateImageTool } from './tools/generate-image.js'
import { createGenerateVideoTool } from './tools/generate-video.js'
import { createListMediaModelsTool } from './tools/list-models.js'
import { createQueryVideoTool } from './tools/query-video.js'

export const name = 'lyrouter-media'
export const inject = ['tools']

export function apply(ctx: Context, rawConfig?: Partial<LyRouterMediaConfig>): void {
  const config = resolveConfig(rawConfig)

  const wd = ctx.get('workingDirectory')
  const initialWorkspace =
    (wd && typeof wd.defaultDirectory === 'string' && wd.defaultDirectory) || process.cwd()
  const store = new CanvasStore(initialWorkspace, config.outputDir, {
    globalBoardPath: getGlobalBoardFilePath(),
  })

  const settings = ctx.get('settings')
  if (settings && typeof settings.configure === 'function') {
    try {
      ctx.effect(() => settings.configure({ auto: true }))
    } catch {
      // Optional UI settings policy registration.
    }
  }

  // Register all 7 Agent tools (wired to unified global CanvasStore for real-time Chat <-> Canvas sync).
  const tools = [
    createGenerateImageTool(ctx, config, store),
    createEditImageTool(ctx, config, store),
    createGenerateVideoTool(ctx, config, store),
    createQueryVideoTool(ctx, config, store),
    createListMediaModelsTool(ctx, config),
    createConfigureImageHostTool(ctx, config, store),
    createCanvasActionTool(ctx, config, store),
  ]

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool))
  }

  // Mount `/api/lyrouter-media/*` REST, SSE, Range media streaming, and Studio SPA routes.
  registerWebServerRoutes(ctx, config, store)
}

export default {
  name,
  inject,
  apply,
}

export {
  assertLyRouterAuthorizedUrl,
  describeLyRouterCredentialStatus,
  resolveLyRouterEndpoint,
  type LyRouterCredentialStatus,
  type ResolvedLyRouterEndpoint,
} from './auth.js'
export { CanvasStore, type CanvasBoardSnapshot, type CanvasEdge, type CanvasNode } from './canvas-store.js'
export {
  buildLyRouterClientHeaders,
  LYROUTER_PLUGIN_VERSION,
  LyRouterClient,
  type LyRouterClientOptions,
  type LyRouterClientSource,
  type LyRouterModelItem,
} from './client.js'
export {
  describeStorageStatus,
  getGlobalBoardFilePath,
  loadMediaStorageSettings,
  resolveEffectiveMediaSaveTarget,
  saveMediaStorageSettings,
  type MediaStorageMode,
  type MediaStorageSettings,
  type StoragePresetItem,
  type StorageStatusSnapshot,
} from './storage-config.js'
export {
  DEFAULT_CONFIG,
  isStrictLyRouterBaseUrl,
  LYROUTER_ALLOWED_HOST,
  LYROUTER_ALLOWED_ORIGIN,
  LYROUTER_API_BASE_URL,
  normalizeLyRouterBaseUrl,
  resolveConfig,
  type ImageHostConfig,
  type LyRouterMediaConfig,
} from './config.js'
export {
  describeImageHostStatus,
  ImageHostRequiredError,
  isImageHostRejectionError,
  saveImageHostConfig,
  type ImageHostStatus,
} from './image-host.js'
export {
  buildMergedPayload,
  resolveModelParamProfile,
  type ModelParamProfile,
  type ParamFieldSpec,
} from './param-profiles.js'
export { createStudioRequestHandler } from './server/routes.js'
