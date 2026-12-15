import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CanvasStore } from './canvas-store.js'
import { resolveConfig } from './config.js'
import { createStudioRequestHandler } from './server/routes.js'
import { getGlobalBoardFilePath } from './storage-config.js'

const port = Number.parseInt(process.env.STUDIO_PORT || '3842', 10)
const host = process.env.STUDIO_HOST || '127.0.0.1'
const workspaceDir = resolve(process.env.STUDIO_WORKSPACE || process.cwd())

const config = resolveConfig({
  outputDir: process.env.STUDIO_OUTPUT_DIR || 'outputs/lyrouter',
})
const ctx = new Context()
const store = new CanvasStore(workspaceDir, config.outputDir, {
  globalBoardPath:
    process.env.STUDIO_ISOLATED_BOARD === '1' ? undefined : getGlobalBoardFilePath(),
})
await store.ensureLoaded()

const handler = createStudioRequestHandler(ctx, config, store)

const server = createServer((req, res) => {
  const url = req.url ?? '/'
  if (url === '/' || url === '/studio') {
    res.writeHead(302, { Location: '/api/lyrouter-media/studio' })
    res.end()
    return
  }
  void handler(req, res)
})

server.listen(port, host, () => {
  console.log(`LYRouter Studio standalone server listening on http://${host}:${port}/api/lyrouter-media/studio`)
  console.log(`Workspace: ${workspaceDir}`)
})
