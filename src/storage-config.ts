import { execFile, spawn } from 'node:child_process'
import { access, constants, mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type MediaStorageMode = 'workspace' | 'custom'

export interface MediaStorageSettings {
  mode: MediaStorageMode
  /** Custom absolute folder path when mode === 'custom' (e.g. ~/Pictures/LYRouter or D:\LYRouter). */
  customDir?: string
  /** Relative output directory inside session workspace when mode === 'workspace'. */
  workspaceSubDir: string
  /** When true, stores images under `images/` and videos under `videos/`. */
  separateByType: boolean
}

export interface StoragePresetItem {
  id: string
  label: string
  path: string
}

export interface StorageStatusSnapshot {
  workspaceFallback?: boolean
  mode: MediaStorageMode
  customDir?: string
  workspaceSubDir: string
  separateByType: boolean
  /** Currently active resolved directory where new media files will be saved. */
  effectiveDir: string
  /** Platform identifier ('darwin' | 'win32' | 'linux' | etc.) for OS-native UI labels. */
  platform: string
  presets: StoragePresetItem[]
}

export const DEFAULT_MEDIA_STORAGE_SETTINGS: MediaStorageSettings = {
  mode: 'workspace',
  workspaceSubDir: 'outputs/lyrouter',
  separateByType: false,
}

export function getDshHomeDir(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

export function getGlobalBoardFilePath(): string {
  return join(getDshHomeDir(), 'lyrouter-board.json')
}

export function getStorageConfigPath(): string {
  return join(getDshHomeDir(), 'lyrouter-storage.json')
}

export function expandUserHomePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return trimmed
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function getStoragePresets(): StoragePresetItem[] {
  const home = homedir()
  return [
    {
      id: 'pictures',
      label: '系统图片目录',
      path: join(home, 'Pictures', 'LYRouter'),
    },
    {
      id: 'downloads',
      label: '下载目录',
      path: join(home, 'Downloads', 'LYRouter'),
    },
    {
      id: 'desktop',
      label: '桌面目录',
      path: join(home, 'Desktop', 'LYRouter'),
    },
  ]
}

export async function loadMediaStorageSettings(
  defaultWorkspaceSubDir = DEFAULT_MEDIA_STORAGE_SETTINGS.workspaceSubDir,
): Promise<MediaStorageSettings> {
  try {
    const raw = await readFile(getStorageConfigPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<MediaStorageSettings>
    if (parsed && typeof parsed === 'object') {
      const mode: MediaStorageMode = parsed.mode === 'custom' ? 'custom' : 'workspace'
      const customDir =
        typeof parsed.customDir === 'string' && parsed.customDir.trim()
          ? parsed.customDir.trim()
          : undefined
      const workspaceSubDir =
        typeof parsed.workspaceSubDir === 'string' && parsed.workspaceSubDir.trim()
          ? parsed.workspaceSubDir.trim()
          : defaultWorkspaceSubDir
      return {
        mode: mode === 'custom' && customDir ? 'custom' : 'workspace',
        ...(customDir ? { customDir } : {}),
        workspaceSubDir,
        separateByType: parsed.separateByType === true,
      }
    }
  } catch {
    // No persisted storage override yet.
  }
  return {
    ...DEFAULT_MEDIA_STORAGE_SETTINGS,
    workspaceSubDir: defaultWorkspaceSubDir,
  }
}

/**
 * Validates and persists user storage settings (creating and verifying write permissions
 * on the custom folder when `mode === 'custom'`).
 */
export async function saveMediaStorageSettings(
  patch: Partial<MediaStorageSettings>,
  defaultWorkspaceSubDir = DEFAULT_MEDIA_STORAGE_SETTINGS.workspaceSubDir,
): Promise<MediaStorageSettings> {
  const current = await loadMediaStorageSettings(defaultWorkspaceSubDir)
  const nextMode: MediaStorageMode =
    patch.mode === 'custom' || patch.mode === 'workspace' ? patch.mode : current.mode

  let nextCustomDir =
    patch.customDir !== undefined ? patch.customDir.trim() || undefined : current.customDir
  if (nextCustomDir) {
    if (nextCustomDir.includes('\0')) {
      throw new Error('存储路径包含非法空字符。')
    }
    const expanded = expandUserHomePath(nextCustomDir)
    if (!isAbsolute(expanded)) {
      throw new Error('自定义存储目录必须是完整的本地绝对路径（如 ~/Pictures/LYRouter 或 D:\\LYRouter）。')
    }
    nextCustomDir = normalize(expanded)
  }

  if (nextMode === 'custom') {
    if (!nextCustomDir) {
      throw new Error('请选择或输入自定义存储文件夹路径。')
    }
    // Validate directory creation & write access cross-platform
    await mkdir(nextCustomDir, { recursive: true })
    await access(nextCustomDir, constants.W_OK)
  }

  const nextWorkspaceSubDir =
    typeof patch.workspaceSubDir === 'string' && patch.workspaceSubDir.trim()
      ? patch.workspaceSubDir.trim().replace(/^[/\\]+/, '')
      : current.workspaceSubDir

  const next: MediaStorageSettings = {
    mode: nextMode,
    ...(nextCustomDir ? { customDir: nextCustomDir } : {}),
    workspaceSubDir: nextWorkspaceSubDir || defaultWorkspaceSubDir,
    separateByType:
      typeof patch.separateByType === 'boolean' ? patch.separateByType : current.separateByType,
  }

  const cfgPath = getStorageConfigPath()
  await mkdir(dirname(cfgPath), { recursive: true })
  await writeFile(cfgPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/**
 * Computes the effective `(workspaceDir, defaultOutputDir)` pair for saving generated images/videos
 * while respecting both `custom` fixed directory mode and `separateByType` (`images/` vs `videos/`).
 */
export async function resolveEffectiveMediaSaveTarget(options: {
  sessionWorkspaceDir: string
  defaultOutputDir: string
  mediaKind?: 'image' | 'video'
}): Promise<{
  settings: MediaStorageSettings
  rootDir: string
  outputSubDir: string
  effectiveDir: string
  workspaceFallback?: boolean
}> {
  const settings = await loadMediaStorageSettings(options.defaultOutputDir)
  const typeSub =
    settings.separateByType && options.mediaKind
      ? options.mediaKind === 'video'
        ? 'videos'
        : 'images'
      : ''

  if (settings.mode === 'custom' && settings.customDir) {
    const rootDir = resolve(expandUserHomePath(settings.customDir))
    const outputSubDir = typeSub || '.'
    const effectiveDir = typeSub ? join(rootDir, typeSub) : rootDir
    return { settings, rootDir, outputSubDir, effectiveDir }
  }

  const rootDir = resolve(options.sessionWorkspaceDir)
  // In a standalone desktop panel the process cwd can be the package profile.
  // Never silently save a user's media with the host's dependencies.
  if (dirname(rootDir) === resolve(getDshHomeDir(), 'profiles')) {
    const pictures = join(homedir(), 'Pictures', 'LYRouter')
    return {
      settings, rootDir: pictures, outputSubDir: typeSub || '.',
      effectiveDir: join(pictures, typeSub), workspaceFallback: true,
    }
  }
  const outputSubDir = typeSub
    ? join(settings.workspaceSubDir || options.defaultOutputDir, typeSub)
    : settings.workspaceSubDir || options.defaultOutputDir
  const effectiveDir = resolve(rootDir, outputSubDir)
  return { settings, rootDir, outputSubDir, effectiveDir }
}

export async function describeStorageStatus(
  sessionWorkspaceDir: string,
  defaultOutputDir: string,
): Promise<StorageStatusSnapshot> {
  const target = await resolveEffectiveMediaSaveTarget({
    sessionWorkspaceDir,
    defaultOutputDir,
  })
  return {
    mode: target.settings.mode,
    ...(target.settings.customDir ? { customDir: target.settings.customDir } : {}),
    workspaceSubDir: target.settings.workspaceSubDir,
    separateByType: target.settings.separateByType,
    effectiveDir: target.effectiveDir,
    ...(target.workspaceFallback ? { workspaceFallback: true } : {}),
    platform: process.platform,
    presets: getStoragePresets(),
  }
}

/**
 * Opens an OS-native folder picker dialog on macOS, Windows (UTF-8 safe PowerShell), or Linux.
 */
export async function pickLocalFolderDialog(): Promise<{
  cancelled: boolean
  path?: string
  unsupported?: boolean
}> {
  const platform = process.platform
  if (platform === 'darwin') {
    try {
      const { stdout } = await execFileAsync(
        'osascript',
        ['-e', 'POSIX path of (choose folder with prompt "选择 LYRouter 图片与视频保存目录")'],
        { timeout: 120_000 },
      )
      const picked = stdout.trim().replace(/\/+$/, '') || '/'
      return picked ? { cancelled: false, path: picked } : { cancelled: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('-128') || msg.toLowerCase().includes('cancel')) {
        return { cancelled: true }
      }
      throw new Error(`无法打开 macOS 文件夹选择窗口: ${msg}`)
    }
  }

  if (platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = '选择 LYRouter 图片与视频保存目录'",
      '$dlg.ShowNewFolderButton = $true',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dlg.SelectedPath }',
    ].join('; ')
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-STA', '-Command', psScript],
        { timeout: 120_000 },
      )
      const picked = stdout.trim()
      return picked ? { cancelled: false, path: picked } : { cancelled: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`无法打开 Windows 文件夹选择窗口: ${msg}`)
    }
  }

  // Linux best-effort (zenity / kdialog)
  for (const [bin, args] of [
    ['zenity', ['--file-selection', '--directory', '--title=选择 LYRouter 保存目录']],
    ['kdialog', ['--getexistingdirectory', homedir()]],
  ] as const) {
    try {
      const { stdout } = await execFileAsync(bin, [...args], { timeout: 120_000 })
      const picked = stdout.trim()
      return picked ? { cancelled: false, path: picked } : { cancelled: true }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') continue
      return { cancelled: true }
    }
  }
  return { cancelled: false, unsupported: true }
}

/**
 * Reveals a local directory in macOS Finder, Windows Explorer, or Linux file manager.
 */
export async function revealDirectoryInOs(dirPath: string): Promise<void> {
  const abs = resolve(expandUserHomePath(dirPath))
  await mkdir(abs, { recursive: true })
  const platform = process.platform
  const child =
    platform === 'darwin'
      ? spawn('open', [abs], { detached: true, stdio: 'ignore' })
      : platform === 'win32'
        ? spawn('explorer.exe', [abs], { detached: true, stdio: 'ignore' })
        : spawn('xdg-open', [abs], { detached: true, stdio: 'ignore' })
  child.unref()
}

/**
 * Opens an HTTP(S) URL in the user's default system browser cross-platform,
 * bypassing Electron WebView's popup restrictions on localhost URLs.
 */
export function openUrlInSystemBrowser(rawUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('无效的浏览器打开地址。')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅允许在系统浏览器中打开 http:// 或 https:// 地址。')
  }
  const safeUrl = parsed.toString()
  const platform = process.platform
  const child =
    platform === 'darwin'
      ? spawn('open', [safeUrl], { detached: true, stdio: 'ignore' })
      : platform === 'win32'
        ? spawn('rundll32', ['url.dll,FileProtocolHandler', safeUrl], {
            detached: true,
            stdio: 'ignore',
          })
        : spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' })
  child.unref()
}
