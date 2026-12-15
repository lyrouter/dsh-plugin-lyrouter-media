export {
  checkHostConfigCompleteness,
  describeImageHostStatus,
  getImageHostConfigPath,
  isSupportedProvider,
  loadEffectiveImageHostConfig,
  loadEffectiveImageHostState,
  maskAccessKeyId,
  normalizeOssRegion,
  redactSensitiveUrls,
  REMOVED_LEGACY_PROVIDERS,
  resolveDraftImageHostConfig,
  resolveImageHostSecret,
  saveImageHostConfig,
  SUPPORTED_IMAGE_HOST_PROVIDERS,
  type LoadedImageHostState,
} from './image-host/config.js'
export {
  defaultHostConsentManager,
  executePlannedHostUploads,
  HostConsentManager,
  ImageHostConsentRequiredError,
  ImageHostRequiredError,
  type ApprovedSlotRecord,
  type ApprovedUploadGrant,
  type PlannedUploadFile,
} from './image-host/policy.js'
export { runHostConnectivityProbe as testImageHostConnectivity } from './image-host/probe.js'
export { createHostAdapter, getHostDisplayName } from './image-host/registry.js'
export {
  HostAdapterError,
  type ConsentPlanFileSummary,
  type HostAdapter,
  type HostConsentPlanSummary,
  type HostId,
  type HostObject,
  type HostProbeResult,
  type HostUploadPayload,
  type ImageHostStatus,
  type MediaKind,
  type MigrationSuggestion,
  type ProbeStageResult,
} from './image-host/types.js'

/**
 * Legacy helper retained for backwards compatibility with `src/index.ts` exports.
 * Strictly rejects field names, `image_url_unsupported`, MIME/mask/role/parameter errors.
 */
export function isImageHostRejectionError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  if (
    msg.includes('image_url_unsupported') ||
    msg.includes('must be an https url') ||
    msg.includes('unsupported parameter') ||
    msg.includes('unknown field') ||
    msg.includes('unknown parameter') ||
    msg.includes('mime') ||
    msg.includes('mask') ||
    msg.includes('aspect_ratio') ||
    msg.includes('mutually exclusive')
  ) {
    return false
  }
  if (msg.includes('http 413') || msg.includes('payload too large') || msg.includes('entity too large')) {
    return true
  }
  if (msg.includes('http 400') || msg.includes('http 422')) {
    return (
      /base64\s+(?:is\s+)?not\s+(?:supported|allowed)/i.test(msg) ||
      /data[\s_-]*uri\s+(?:is\s+)?not\s+(?:supported|allowed)/i.test(msg) ||
      /only\s+https?(?:\/https)?\s+url/i.test(msg) ||
      /must\s+be\s+a\s+valid\s+https?\s+url/i.test(msg) ||
      /scheme\s+must\s+be\s+https?/i.test(msg)
    )
  }
  return false
}
