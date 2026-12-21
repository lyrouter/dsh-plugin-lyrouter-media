import type { Context } from '@deepseek-ai/cordis'
import { isAbsolute } from 'node:path'

interface Session {
  header?: { cwd?: string }
}
interface Observation extends Session {
  projections?: { values?: { workingDirectory?: string | null } }
  [Symbol.dispose]?: () => void
}
interface HostServices {
  get(name: 'sessions'): { get(id: string): Session | undefined } | undefined
  get(name: 'workingDirectory'): { get(session: Session): string } | undefined
  get(name: 'sessionQuery'): {
    observeSession(id: string, options: { projectionMode: 'all' }): Promise<Observation | undefined>
  } | undefined
}

function directory(value: unknown): string | undefined {
  return typeof value === 'string' && isAbsolute(value) && !value.includes('\0') ? value : undefined
}

/** Trust only a directory supplied by Harness. Never accept a path from the iframe. */
export async function resolveStudioWorkspace(
  ctx: Context, id: string | string[] | undefined, fallback: string,
): Promise<string> {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,191}$/.test(id)) return fallback
  const host = ctx as unknown as HostServices
  try {
    const session = host.get('sessions')?.get(id)
    if (session) {
      return directory(host.get('workingDirectory')?.get?.(session)) ?? directory(session.header?.cwd) ?? fallback
    }
    // Restored conversations may not have an agent running yet. Read the
    // committed projection without starting an agent or retaining the session.
    const obs = await host.get('sessionQuery')?.observeSession(id, { projectionMode: 'all' })
    try {
      return directory(obs?.projections?.values?.workingDirectory) ?? directory(obs?.header?.cwd) ?? fallback
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  } catch {
    // Older hosts and new, unsaved conversations may not have a session yet.
    return fallback
  }
}
