import { LYROUTER_PLUGIN_VERSION } from '../client.js'

const PACKAGE = 'dsh-plugin-lyrouter-media'
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

export interface VersionCheckResult {
  currentVersion: string
  latestVersion?: string
  hasUpdate: boolean
  state: 'update' | 'latest' | 'unavailable'
  registry?: 'npmjs' | 'npmmirror'
  mirrorLagging?: boolean
  lastSuccessAt?: number
  retryAfterMs: number
}

function compare(a: string, b: string): number {
  const parts = a.split('.').map(Number)
  const other = b.split('.').map(Number)
  return parts[0] - other[0] || parts[1] - other[1] || parts[2] - other[2]
}

export function createVersionChecker(currentVersion = LYROUTER_PLUGIN_VERSION) {
  let cached: VersionCheckResult | undefined
  let expires = 0
  let failures = 0
  let pending: Promise<VersionCheckResult> | undefined
  async function versionFrom(origin: string): Promise<string | undefined> {
    try {
      const res = await fetch(`${origin}/${PACKAGE}/latest`, {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' }, redirect: 'error', credentials: 'omit',
        signal: AbortSignal.timeout(3500),
      })
      if (!res.ok) return undefined
      const data = await res.json() as { name?: string; version?: string }
      return data.name === PACKAGE && typeof data.version === 'string' && VERSION.test(data.version) ? data.version : undefined
    } catch { return undefined }
  }
  async function query(): Promise<VersionCheckResult> {
    const [official, mirror] = await Promise.all([versionFrom('https://registry.npmjs.org'), versionFrom('https://registry.npmmirror.com')])
    const latestVersion = official ?? mirror
    if (latestVersion && VERSION.test(currentVersion)) {
      failures = 0
      const hasUpdate = compare(latestVersion, currentVersion) > 0
      cached = {
        currentVersion, latestVersion, hasUpdate, state: hasUpdate ? 'update' : 'latest',
        registry: official ? 'npmjs' : 'npmmirror', mirrorLagging: Boolean(official && mirror && compare(official, mirror) > 0),
        lastSuccessAt: Date.now(), retryAfterMs: 30 * 60_000,
      }
    } else {
      const retryAfterMs = [60_000, 5 * 60_000, 15 * 60_000][Math.min(failures++, 2)]
      cached = { ...cached, currentVersion, hasUpdate: cached?.hasUpdate ?? false, state: 'unavailable', retryAfterMs }
    }
    expires = Date.now() + cached.retryAfterMs
    return cached
  }
  return (force = false): Promise<VersionCheckResult> => {
    if (pending) return pending
    // Switching between the two canvases must not restart a full interval
    // for cached results (including failed checks with a shorter backoff).
    const remainingMs = expires - Date.now()
    if (!force && cached && remainingMs > 0) {
      return Promise.resolve({ ...cached, retryAfterMs: remainingMs })
    }
    pending = query().finally(() => { pending = undefined })
    return pending
  }
}

export const checkPluginLatestVersion = createVersionChecker()
