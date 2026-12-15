#!/usr/bin/env node
/**
 * Triggers an immediate sync on China mainland npm mirror (registry.npmmirror.com)
 * right after `npm publish`, and polls until the published version is live.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'))
const pkgName = pkg.name
const targetVersion = pkg.version

const SYNC_URL = `https://registry-direct.npmmirror.com/${encodeURIComponent(pkgName)}/sync`
const LATEST_URL = `https://registry.npmmirror.com/${encodeURIComponent(pkgName)}/latest`

const officialRes = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/${targetVersion}`)
if (!officialRes.ok) throw new Error(`官方源尚未提供该版本 (HTTP ${officialRes.status})`)
const official = await officialRes.json()
if (!official.dist?.integrity) throw new Error('官方源缺少完整性校验值')

console.log(`🔄 正在触发中国大陆镜像源 (registry.npmmirror.com) 同步 ${pkgName}@${targetVersion} ...`)

const syncRes = await fetch(SYNC_URL, { method: 'PUT' })
if (!syncRes.ok) {
  console.error(`❌ 触发同步失败: HTTP ${syncRes.status} ${await syncRes.text()}`)
  process.exit(1)
}
const syncBody = await syncRes.json().catch(() => ({}))
console.log(`📡 同步任务已受理:`, JSON.stringify(syncBody))

const deadline = Date.now() + 360_000
while (Date.now() < deadline) {
  try {
    const checkRes = await fetch(`${LATEST_URL}?_t=${Date.now()}`, {
      headers: { Accept: 'application/json' },
    })
    if (checkRes.ok) {
      const latest = await checkRes.json()
      if (latest?.version === targetVersion && latest?.dist?.integrity === official.dist.integrity) {
        console.log(
          `\n✅ 中国大陆镜像源 (registry.npmmirror.com) 已同步至最新版本 v${targetVersion}！`,
        )
        console.log(
          `   请在 DeepSeek Harness 核对已安装版本。观察期内如需该版本，请先确认来源并指定 ${pkgName}@${targetVersion}。`,
        )
        process.exit(0)
      }
      console.log(`   当前镜像最新为 v${latest?.version ?? 'unknown'}，等待同步至 v${targetVersion}...`)
    }
  } catch {
    // Retry until deadline.
  }
  await new Promise(r => setTimeout(r, 10000))
}

console.warn(
  `⚠️ 6 分钟内未确认镜像版本和完整性，可稍后访问 https://npmmirror.com/package/${pkgName} 查看同步进度。`,
)
process.exitCode = 1
