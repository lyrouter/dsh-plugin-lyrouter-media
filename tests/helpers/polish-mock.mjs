import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { CanvasStore } from '../../dist/canvas-store.js'
import { DEFAULT_CONFIG } from '../../dist/config.js'
import { createStudioRequestHandler } from '../../dist/server/routes.js'

const repo = fileURLToPath(new URL('../../', import.meta.url))
export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const box = (type, content) => {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + content.length)
  header.write(type, 4, 'ascii')
  return Buffer.concat([header, content])
}
const mp4 = Buffer.concat([
  box('ftyp', Buffer.from('isom\0\0\x02\0isomiso2mp41', 'latin1')),
  box('mdat', Buffer.alloc(64, 0xaa)),
  box('moov', box('mvhd', Buffer.alloc(48))),
])
const imageModels = ['bytedance/doubao-seedream-5.5','google/gemini-nano-banana-3'].map(id => ({
  id, api_types: ['images_generations', 'images_edits'],
  input_modalities: ['text', 'image'], output_modalities: ['image'],
  supported_params: ['size', 'aspect_ratio', 'background', 'task', 'n'],
}))
export const enhanced = '45度等轴测杭州西湖微缩立体剖面景观，断桥与雷峰塔相映。'

export async function makeMockStudio({ pollMs = 20, imageDelay = 20, downloadDelay = 20, persistedBoard, extraModels = [] } = {}) {
  const parent = join(repo, '.internal/v022-polish/runs')
  await mkdir(parent, { recursive: true })
  const root = await mkdtemp(join(parent, 'mock-'))
  const workspace = join(root, 'workspace')
  for (const path of ['home', 'dsh', 'tmp', 'workspace']) await mkdir(join(root, path))
  process.env.HOME = join(root, 'home')
  process.env.DSH_HOME = join(root, 'dsh')
  process.env.TMPDIR = join(root, 'tmp')
  process.env.LYROUTER_API_KEY = 'sk-test-offline-only'
  const config = { ...DEFAULT_CONFIG, videoPollIntervalMs: pollMs, videoTimeoutMs: 30_000 }
  const ctx = { get(name) {
    if (name === 'credentials') return { resolve: async () => ({ value: 'sk-test-offline-only' }) }
    return undefined
  }}
  const globalBoardPath = join(root, 'dsh', 'lyrouter-board.json')
  const store = new CanvasStore(workspace, config.outputDir, persistedBoard ? { globalBoardPath } : undefined)
  if (persistedBoard) await writeFile(globalBoardPath, JSON.stringify({ ...store.getSnapshot(), ...persistedBoard }))
  await store.ensureLoaded()
  const calls = { chats: [], videos: [], videoReads: [], images: [], blocked: [] }
  let chatResponse = `\`\`\`text\n[意图:微缩城市立体剖面]\n${enhanced}\n\`\`\``
  let rejectVision = false
  let rejectDownload = false
  let pollMode = 'normal'
  const polls = new Map()
  const fetchBefore = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    const method = init?.method ?? 'GET'
    if (url.hostname === '127.0.0.1') return fetchBefore(input, init)
    if (url.host !== 'api.lyrouter.com') {
      calls.blocked.push(url.host)
      return new Response(null, { status: 503 })
    }
    const path = url.pathname
    if (path === '/v1/models') return Response.json({ data: [...imageModels,
      { id:'google/gemini-3.5-flash', api_types:['chat_completions'], input_modalities:['text','image'], output_modalities:['text'] },
      { id:'qwen/happywan', api_types:['videos'], input_modalities:['text','image','video','audio'], output_modalities:['video'] },
      ...extraModels,
    ] })
    if (path === '/v1/chat/completions') {
      const payload = JSON.parse(init.body)
      calls.chats.push(payload)
      if (rejectVision && Array.isArray(payload.messages[1].content)) {
        return Response.json({ error: { message: 'image input is unsupported' } }, { status: 400 })
      }
      return Response.json({ choices: [{ message: { content: chatResponse } }] })
    }
    if (path === '/v1/videos' && method === 'POST') {
      calls.videos.push(JSON.parse(init.body))
      const id = 'mock-video-' + calls.videos.length
      polls.set(id, 0)
      return Response.json({ id, status: 'queued', progress: 0 })
    }
    const match = /^\/v1\/videos\/([^/]+)(\/content)?$/.exec(path)
    if (match) {
      const id = match[1]
      calls.videoReads.push({ method, path })
      if (match[2]) {
        await delay(downloadDelay)
        return rejectDownload ? new Response(null, { status: 503 }) : new Response(mp4, { headers: { 'Content-Type': 'video/mp4' } })
      }
      if (pollMode === 'failed') return Response.json({ id, status: 'failed', error: { message: 'stub failed' } })
      const index = (polls.get(id) ?? 0) + 1
      polls.set(id, index)
      if (index < 2) return Response.json({ id, status: 'queued', progress: 0 })
      if (index < 4) return Response.json({ id, status: 'in_progress', progress: 0 })
      if (index < 5) return Response.json({ id, status: 'in_progress', progress: 42 })
      if (pollMode === 'intermittent' && index === 5) {
        return Response.json({ id, status: 'in_progress', progress: 0 })
      }
      return Response.json({ id, status: 'completed', progress: 100 })
    }
    if (path === '/v1/images/generations' || path === '/v1/images/edits') {
      calls.images.push(JSON.parse(init.body))
      await delay(imageDelay)
      return Response.json({ data: [{ b64_json: png.toString('base64') }] })
    }
    throw new Error(`BLOCKED_UNMOCKED_FETCH: ${method} ${url}`)
  }
  const handler = createStudioRequestHandler(ctx, config, store)
  const seedImage = async (id, position, files = 1, params = {}) => {
    const paths = []
    for (let i = 0; i < files; i++) {
      const path = join(workspace, id + '-' + i + '.png')
      await writeFile(path, png)
      paths.push(path)
    }
    return store.upsertNode({
      id, kind: 'image', status: 'completed', prompt: id + ' 原提示词',
      model: imageModels[0].id, params, filePath: paths[0], filePaths: paths,
      selectedIndex: 0, source: 'canvas', position, createdAt: Date.now(),
    })
  }
  return { root, workspace, store, handler, config, calls, seedImage,
    setChatResponse(value) { chatResponse = value },
    rejectVision(value) { rejectVision = value },
    rejectDownload(value) { rejectDownload = value },
    setPollMode(value) { pollMode = value },
    close() { globalThis.fetch = fetchBefore },
  }
}

export async function until(check, timeout = 8_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const result = await check()
    if (result) return result
    await delay(25)
  }
  throw new Error('Timed out awaiting condition')
}
