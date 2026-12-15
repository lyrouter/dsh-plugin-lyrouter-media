import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  credentialKey,
  credentialRef,
  isCredentialKeySegment,
  isCredentialRefName,
} from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import YAML from 'yaml'
import {
  isStrictLyRouterBaseUrl,
  LYROUTER_ALLOWED_HOST,
  LYROUTER_ALLOWED_ORIGIN,
  LYROUTER_API_BASE_URL,
  normalizeLyRouterBaseUrl,
} from './config.js'

/**
 * Built-in credential reference names belonging to other LLM vendors.
 * This plugin refuses to read them even if misconfigured, guaranteeing strict key isolation.
 */
const FORBIDDEN_OTHER_VENDOR_REFS = new Set([
  'DEEPSEEK_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'DASHSCOPE_API_KEY',
  'MOONSHOT_API_KEY',
  'MINIMAX_API_KEY',
  'ZHIPU_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'FAL_KEY',
  'REPLICATE_API_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
])

const STANDARD_LYROUTER_REF = 'LYROUTER_API_KEY'

export interface ResolvedLyRouterEndpoint {
  /** Normalized gateway root strictly pinned to `https://api.lyrouter.com/v1`. */
  baseUrl: string
  /** Secret API key resolved for this single operation (never log, persist, or expose to client). */
  apiKey: string
  /** Non-secret diagnostic identifier of the credential binding (safe for UI/logs). */
  apiKeyRef: string
  /** Diagnostic label indicating how the `api.lyrouter.com` provider was verified. */
  discoverySource: string
}

export interface LyRouterCredentialStatus {
  configured: boolean
  baseUrl: string
  apiKeyRef?: string
  discoverySource?: string
  preferredChatModel?: string
  reason?: string
}

interface VerifiedLyRouterProvider {
  ownerScope: string
  providerId: string
  apiKeyRef?: string
  baseUrl: string
  preferredChatModel?: string
  source: string
}

function isAllowedLyRouterRefName(refName: string): boolean {
  const upper = refName.trim().toUpperCase()
  if (!upper) return false
  if (FORBIDDEN_OTHER_VENDOR_REFS.has(upper)) {
    return false
  }
  return isCredentialRefName(refName.trim())
}

/**
 * Extracts ONLY a provider whose `baseURL` strictly resolves to `https://api.lyrouter.com`.
 * Never matches by arbitrary provider name alone, preventing accidental access to other providers' keys.
 */
function extractStrictLyRouterProvider(
  providers: unknown,
  sourceLabel: string,
  ownerScope: string,
): VerifiedLyRouterProvider | undefined {
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) {
    return undefined
  }
  for (const [providerId, rawEntry] of Object.entries(providers as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const entry = rawEntry as Record<string, unknown>
    const rawBase =
      typeof entry.baseURL === 'string'
        ? entry.baseURL
        : typeof entry.baseUrl === 'string'
          ? entry.baseUrl
          : ''

    // Strict invariant: baseURL hostname MUST equal `api.lyrouter.com` over HTTPS.
    if (!isStrictLyRouterBaseUrl(rawBase)) continue

    const rawApiKeyEnv =
      typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv.trim().length > 0
        ? entry.apiKeyEnv.trim()
        : undefined
    const safeApiKeyRef =
      rawApiKeyEnv && isAllowedLyRouterRefName(rawApiKeyEnv) ? rawApiKeyEnv : undefined

    let preferredChatModel: string | undefined
    if (Array.isArray(entry.models)) {
      for (const m of entry.models) {
        if (m && typeof m === 'object' && typeof (m as Record<string, unknown>).id === 'string') {
          preferredChatModel = (m as Record<string, unknown>).id as string
          break
        }
      }
    }

    return {
      ownerScope,
      providerId,
      apiKeyRef: safeApiKeyRef,
      baseUrl: normalizeLyRouterBaseUrl(rawBase),
      preferredChatModel,
      source: `${sourceLabel}:${providerId}`,
    }
  }
  return undefined
}

function discoverFromLiveSettings(ctx: Context): VerifiedLyRouterProvider | undefined {
  const settings = ctx.get('settings')
  if (!settings || typeof settings.describe !== 'function') {
    return undefined
  }
  try {
    const descriptors = settings.describe({ redactSecrets: true })
    for (const desc of descriptors) {
      if (!desc.value || typeof desc.value !== 'object') continue
      const val = desc.value as Record<string, unknown>
      const ns = String(desc.ns)
      const hit = extractStrictLyRouterProvider(val.providers, `ctx.settings(${ns})`, ns)
      if (hit) return hit
    }
  } catch {
    // Fall through to profile patch inspection.
  }
  return undefined
}

async function discoverFromPatchFile(
  filePath: string,
  label: string,
): Promise<VerifiedLyRouterProvider | undefined> {
  try {
    const text = await readFile(filePath, 'utf8')
    const parsed = YAML.parse(text) as unknown
    if (Array.isArray(parsed)) {
      let defaultProviderId: string | undefined
      let defaultModelId: string | undefined
      for (const row of parsed) {
        if (!row || typeof row !== 'object') continue
        const obj = row as Record<string, unknown>
        if (obj.id === 'agent-default-model' && obj.config && typeof obj.config === 'object') {
          const cfg = obj.config as Record<string, unknown>
          if (typeof cfg.provider === 'string') defaultProviderId = cfg.provider.trim()
          if (typeof cfg.model === 'string') defaultModelId = cfg.model.trim()
        }
      }
      for (const row of parsed) {
        if (!row || typeof row !== 'object') continue
        const obj = row as Record<string, unknown>
        const rowId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : 'llm-pi-ai'
        const cfg =
          obj.config && typeof obj.config === 'object'
            ? (obj.config as Record<string, unknown>)
            : undefined
        const hit = extractStrictLyRouterProvider(cfg?.providers, label, rowId)
        if (hit) {
          if (defaultModelId && (!defaultProviderId || defaultProviderId === hit.providerId)) {
            hit.preferredChatModel = defaultModelId
          }
          return hit
        }
      }
    } else if (parsed && typeof parsed === 'object') {
      for (const [sectionKey, sectionVal] of Object.entries(parsed as Record<string, unknown>)) {
        if (!sectionVal || typeof sectionVal !== 'object') continue
        const sec = sectionVal as Record<string, unknown>
        const hit =
          extractStrictLyRouterProvider(sec.providers, `${label}:${sectionKey}`, sectionKey) ??
          extractStrictLyRouterProvider(
            (sec.config as Record<string, unknown> | undefined)?.providers,
            `${label}:${sectionKey}`,
            sectionKey,
          )
        if (hit) return hit
      }
    }
  } catch {
    // Ignore missing or unreadable patch files.
  }
  return undefined
}

async function discoverVerifiedLyRouterProvider(
  ctx: Context,
): Promise<VerifiedLyRouterProvider | undefined> {
  const liveHit = discoverFromLiveSettings(ctx)
  if (liveHit) return liveHit

  const settings = ctx.get('settings')
  const candidateFiles: Array<{ path: string; label: string }> = []
  if (settings && typeof settings.documentPath === 'string' && settings.documentPath.length > 0) {
    candidateFiles.push({ path: settings.documentPath, label: 'settings.documentPath' })
  }

  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  for (const profile of ['desktop', 'web', 'headless']) {
    candidateFiles.push({
      path: join(dshHome, 'profiles', profile, 'cordis.patch.yml'),
      label: `profile(${profile})`,
    })
  }
  candidateFiles.push({
    path: join(dshHome, 'settings.yaml'),
    label: 'settings.yaml',
  })

  const seen = new Set<string>()
  for (const item of candidateFiles) {
    if (seen.has(item.path)) continue
    seen.add(item.path)
    const hit = await discoverFromPatchFile(item.path, item.label)
    if (hit) return hit
  }
  return undefined
}

/**
 * Reads ONLY the exact `<ownerScope>/<providerId>` `ApiKeyRecord` belonging to the
 * verified `api.lyrouter.com` provider. Never enumerates unrelated plugin records.
 */
async function readVerifiedProviderRecord(
  ctx: Context,
  verified: VerifiedLyRouterProvider,
): Promise<{ secret: string; keyLabel: string } | undefined> {
  const credentials = ctx.get('credentials')
  if (!credentials) return undefined

  const normalizedId = verified.providerId.toLowerCase()
  const scopes = Array.from(
    new Set([verified.ownerScope, 'llm-pi-ai'].filter(s => isCredentialKeySegment(s))),
  )
  if (!isCredentialKeySegment(normalizedId)) return undefined

  for (const scope of scopes) {
    const key = credentialKey(scope, normalizedId)
    const record = await credentials.readRecord(key)
    if (record?.kind === 'api-key') {
      if (typeof record.key === 'string' && record.key.trim().length > 0) {
        return { secret: record.key.trim(), keyLabel: `${scope}/${normalizedId}` }
      }
      if (
        verified.apiKeyRef &&
        record.env &&
        typeof record.env[verified.apiKeyRef] === 'string' &&
        record.env[verified.apiKeyRef]!.trim().length > 0
      ) {
        return {
          secret: record.env[verified.apiKeyRef]!.trim(),
          keyLabel: `${scope}/${normalizedId}#${verified.apiKeyRef}`,
        }
      }
    }
  }
  return undefined
}

async function resolveAllowedRefName(ctx: Context, refName: string): Promise<string | undefined> {
  if (!isAllowedLyRouterRefName(refName)) {
    return undefined
  }
  const credentials = ctx.get('credentials')
  if (credentials) {
    const hit = await credentials.resolve(credentialRef(refName))
    if (hit && hit.value.trim().length > 0) {
      return hit.value.trim()
    }
  }
  const envVal = process.env[refName]
  if (typeof envVal === 'string' && envVal.trim().length > 0) {
    return envVal.trim()
  }
  return undefined
}

/**
 * Hard outbound host-pinning guard: ensures the LYRouter Bearer API key is NEVER attached
 * to any HTTP request whose origin is not `https://api.lyrouter.com`.
 */
export function assertLyRouterAuthorizedUrl(targetUrl: string): void {
  const parsed = new URL(targetUrl)
  if (parsed.origin !== LYROUTER_ALLOWED_ORIGIN) {
    throw new Error(
      `安全拦截：禁止向非 LYRouter 域名 (${parsed.origin}) 发送 LYRouter API Key，仅允许 ${LYROUTER_ALLOWED_ORIGIN}。`,
    )
  }
}

/**
 * Strictly resolves ONLY the API key bound to `https://api.lyrouter.com` in DeepSeek Harness.
 * Will NEVER read or transmit keys belonging to DeepSeek, OpenAI, Anthropic, or other providers.
 */
export async function resolveLyRouterEndpoint(ctx: Context): Promise<ResolvedLyRouterEndpoint> {
  // 1. Locate a provider strictly verified to point at `https://api.lyrouter.com`.
  const verified = await discoverVerifiedLyRouterProvider(ctx)
  if (verified) {
    const recordHit = await readVerifiedProviderRecord(ctx, verified)
    if (recordHit) {
      return {
        baseUrl: verified.baseUrl,
        apiKey: recordHit.secret,
        apiKeyRef: recordHit.keyLabel,
        discoverySource: `${verified.source}(record)`,
      }
    }
    if (verified.apiKeyRef) {
      const refSecret = await resolveAllowedRefName(ctx, verified.apiKeyRef)
      if (refSecret) {
        return {
          baseUrl: verified.baseUrl,
          apiKey: refSecret,
          apiKeyRef: verified.apiKeyRef,
          discoverySource: `${verified.source}(ref)`,
        }
      }
    }
  }

  // 2. Fallback strictly limited to the dedicated `LYROUTER_API_KEY` reference.
  const fallbackSecret = await resolveAllowedRefName(ctx, STANDARD_LYROUTER_REF)
  if (fallbackSecret) {
    return {
      baseUrl: verified?.baseUrl ?? LYROUTER_API_BASE_URL,
      apiKey: fallbackSecret,
      apiKeyRef: STANDARD_LYROUTER_REF,
      discoverySource: 'strict-fallback:LYROUTER_API_KEY',
    }
  }

  throw new Error(
    `未找到绑定到 ${LYROUTER_ALLOWED_HOST} 的 LYRouter API Key（出于安全隔离限制，本插件仅读取 baseURL 为 https://${LYROUTER_ALLOWED_HOST} 的 Provider 凭证或 ${STANDARD_LYROUTER_REF}，不会读取其他厂商密钥）。请在 DeepSeek Harness「Settings -> Models」中配置 LYRouter 或设置环境变量 ${STANDARD_LYROUTER_REF}。`,
  )
}

/**
 * Securely persists a user-provided LYRouter API key into DeepSeek Harness's local credential
 * store under the dedicated `LYROUTER_API_KEY` reference (never written to plaintext plugin files).
 */
export async function saveLyRouterApiKey(ctx: Context, rawApiKey: string): Promise<void> {
  const cleaned = rawApiKey.trim()
  if (!cleaned || /\s/.test(cleaned)) {
    throw new Error('请输入有效的 LYRouter API Key（不能包含空格或换行）。')
  }
  const credentials = ctx.get('credentials')
  if (credentials) {
    await credentials.set(credentialRef(STANDARD_LYROUTER_REF), cleaned)
  } else {
    process.env[STANDARD_LYROUTER_REF] = cleaned
  }
}

/**
 * Non-secret status check safe for exposing to the Studio UI status bar.
 */
export async function describeLyRouterCredentialStatus(
  ctx: Context,
): Promise<LyRouterCredentialStatus> {
  try {
    const [ep, verified] = await Promise.all([
      resolveLyRouterEndpoint(ctx),
      discoverVerifiedLyRouterProvider(ctx),
    ])
    return {
      configured: true,
      baseUrl: ep.baseUrl,
      apiKeyRef: ep.apiKeyRef,
      discoverySource: ep.discoverySource,
      preferredChatModel: verified?.preferredChatModel,
    }
  } catch (err) {
    return {
      configured: false,
      baseUrl: LYROUTER_API_BASE_URL,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}
