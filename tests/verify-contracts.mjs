import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

const { CanvasStore } = await import(join(ROOT, 'dist/canvas-store.js'))
const { LyRouterClient, VideoDownloadError } = await import(join(ROOT, 'dist/client.js'))
const { DEFAULT_CONFIG } = await import(join(ROOT, 'dist/config.js'))
const { HostConsentManager, saveImageHostConfig, testImageHostConnectivity } = await import(
  join(ROOT, 'dist/image-host.js'),
)
const { signOssV4HeaderRequest, signOssV4PresignedGetUrl } = await import(
  join(ROOT, 'dist/image-host/providers/oss.js'),
)
const { extractTmpfilesSignedDownloadUrl } = await import(
  join(ROOT, 'dist/image-host/providers/tmpfiles.js'),
)
const { resolveModelDimensionConfig } = await import(join(ROOT, 'dist/param-profiles.js'))
const { createStudioRequestHandler } = await import(join(ROOT, 'dist/server/routes.js'))
const { validateImageBuffer, validateVideoFile } = await import(join(ROOT, 'dist/storage.js'))
const { createCanvasActionTool } = await import(join(ROOT, 'dist/tools/canvas-action.js'))
const { createConfigureImageHostTool } = await import(join(ROOT, 'dist/tools/configure-image-host.js'))
const { createGenerateImageTool } = await import(join(ROOT, 'dist/tools/generate-image.js'))
const { createGenerateVideoTool } = await import(join(ROOT, 'dist/tools/generate-video.js'))
const { createQueryVideoTool } = await import(join(ROOT, 'dist/tools/query-video.js'))

// --- Synthetic valid media samples ---
const VALID_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)
// Minimal structurally valid JPEG (SOI + APP0 + SOF0 + EOI)
const VALID_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.alloc(32, 0x11),
  Buffer.from([0xff, 0xd9]),
])

function buildBox(type, payload) {
  const buf = Buffer.alloc(8 + payload.length)
  buf.writeUInt32BE(buf.length, 0)
  buf.write(type, 4, 4, 'ascii')
  payload.copy(buf, 8)
  return buf
}

// Valid minimal MP4 with `ftyp` + `mdat` + tail `moov` (verifying tail-moov acceptance!)
const VALID_MP4_TAIL_MOOV = Buffer.concat([
  buildBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1')),
  buildBox('mdat', Buffer.alloc(64, 0xaa)),
  buildBox('moov', buildBox('mvhd', Buffer.alloc(48, 0x00))),
])
const FAKE_12B_MP4_STUB = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])

// Independent expected tiers for the image dimension matrix.
function expectedGeminiTier(width, height) {
  const longest = Math.max(width, height)
  if (longest <= 704) return '512'
  if (longest <= 1376) return '1K'
  if (longest <= 2816) return '2K'
  return '4K'
}

const tempRoot = await mkdtemp(join(tmpdir(), 'lyr-contracts-'))
const prevHome = process.env.HOME
const prevDshHome = process.env.DSH_HOME
process.env.HOME = join(tempRoot, 'home')
process.env.DSH_HOME = join(tempRoot, 'dsh-home')
process.env.LYROUTER_API_KEY = 'sk-test-offline-only'
const workspaceDir = join(tempRoot, 'workspace')
await mkdir(process.env.HOME, { recursive: true })
await mkdir(process.env.DSH_HOME, { recursive: true })
await mkdir(workspaceDir, { recursive: true })

const credVault = new Map([['LYROUTER_API_KEY', 'sk-test-offline-only']])
const fakeCtx = {
  get(name) {
    if (name === 'credentials') {
      return {
        async resolve(ref) {
          const val = credVault.get(ref?.name)
          return val ? { value: val } : null
        },
        async set(ref, val) {
          credVault.set(ref?.name, val)
        },
      }
    }
    if (name === 'workingDirectory') {
      return {
        defaultDirectory: workspaceDir,
        async ensure() {
          return workspaceDir
        },
      }
    }
    return undefined
  },
}

const endpoint = {
  baseUrl: 'https://api.lyrouter.com/v1',
  apiKey: 'sk-test-offline-only',
  apiKeyRef: 'LYROUTER_API_KEY',
  source: 'env:LYROUTER_API_KEY',
}

// --- Strict mock fetch: NEVER falls back to real network ---
const gatewayCalls = []
let tmpfilesUploads = []
let videoJobPollIndex = 0
let videoJobMode = 'queued-to-completed' // 'queued-to-completed' | 'failed'
let videoContentMode = 'redirect-valid' // 'redirect-html' | 'redirect-valid' | 'direct-valid' | 'json-valid' | '12b-stub' | 'truncated-mp4' | 'empty'
let imageResponseMode = 'b64-png' // 'b64-png' | 'url-html' | 'url-fake-png-ct-html' | 'url-jpeg-as-png' | 'truncated-png' | 'data-uri-png'
const ossStore = new Map()

const originalFetch = globalThis.fetch
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
  const method = (init?.method || 'GET').toUpperCase()
  const headers = init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}

  // 1. tmpfiles.org mock (mirrors real 2026 signed `/dl/<token>/<id>/<name>` protocol)
  if (url === 'https://tmpfiles.org/api/v1/upload' && method === 'POST') {
    assert.equal(headers.authorization, undefined, 'tmpfiles must never receive Authorization')
    const form = init.body
    const file = form.get('file')
    const bytes = Buffer.from(await file.arrayBuffer())
    const sha = createHash('sha256').update(bytes).digest('hex')
    const id = `tf-${tmpfilesUploads.length + 1}`
    tmpfilesUploads.push({ id, size: bytes.byteLength, sha })
    return new Response(
      JSON.stringify({ status: 'success', data: { url: `https://tmpfiles.org/${id}/upload.png` } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }
  if (/^https:\/\/tmpfiles\.org\/tf-\d+\/upload\.png$/.test(url) && method === 'GET') {
    assert.equal(headers.authorization, undefined, 'tmpfiles viewer must never receive Authorization')
    const u = new URL(url)
    return new Response(
      `<!DOCTYPE html><html><body><a href="https://tmpfiles.org/dl/1797247588.sig123456${u.pathname}">Download</a></body></html>`,
      { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    )
  }

  // 2. Mock OSS (both default host and CNAME)
  if (url.includes('.aliyuncs.com/') || url.startsWith('https://media.example.test/')) {
    const u = new URL(url)
    const objKey = `${u.host}${u.pathname}`
    if (method === 'PUT') {
      assert.match(headers.authorization || '', /AdditionalHeaders=host/)
      ossStore.set(objKey, Buffer.from(init.body))
      return new Response(null, { status: 200 })
    }
    if (method === 'GET') {
      assert.equal(headers.authorization, undefined)
      assert.equal(u.searchParams.get('x-oss-additional-headers'), 'host')
      assert.ok(u.searchParams.get('x-oss-signature'))
      const data = ossStore.get(objKey)
      return data
        ? new Response(data, { status: 200, headers: { 'Content-Type': 'image/png' } })
        : new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 })
    }
    if (method === 'DELETE') {
      assert.match(headers.authorization || '', /AdditionalHeaders=host/)
      ossStore.delete(objKey)
      return new Response(null, { status: 204 })
    }
  }

  // 3. Mock external CDN targets (never carry LYRouter Authorization!)
  if (url.startsWith('https://mock.invalid/')) {
    assert.equal(headers.authorization, undefined, 'External CDN must NEVER receive LYRouter Authorization')
    if (url.endsWith('/image-html.png')) {
      return new Response('<html>temporary error</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }
    if (url.endsWith('/image-fake-png-ct.png')) {
      return new Response('<html>disguised error</html>', {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })
    }
    if (url.endsWith('/image-jpeg-as-png.png')) {
      return new Response(VALID_JPEG, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }
    if (url.endsWith('/video-html.mp4')) {
      return new Response('<html>temporary error</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      })
    }
    if (url.endsWith('/video-valid.mp4')) {
      return new Response(VALID_MP4_TAIL_MOOV, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      })
    }
    if (url.endsWith('/video-12b.mp4')) {
      return new Response(FAKE_12B_MP4_STUB, {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      })
    }
    if (url.endsWith('/video-truncated.mp4')) {
      return new Response(VALID_MP4_TAIL_MOOV.subarray(0, VALID_MP4_TAIL_MOOV.length - 10), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      })
    }
    if (url.endsWith('/video-empty.mp4')) {
      return new Response(Buffer.alloc(0), {
        status: 200,
        headers: { 'Content-Type': 'video/mp4' },
      })
    }
  }

  // 4. Mock LYRouter Gateway (`https://api.lyrouter.com/v1/*`)
  if (url.startsWith('https://api.lyrouter.com/v1/')) {
    const sub = url.slice('https://api.lyrouter.com/v1'.length)
    if (sub.startsWith('/models')) {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'google/gemini-3.1-flash-image', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'google/gemini-3-pro-image', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'google/gemini-nano-banana-2.1', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'google/gemini-nano-banana-3', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'alibaba/qwen-image-2.0', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'openai/gpt-image-2.6-flare', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'openai/gpt-image-2.6-sunburst', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'openai/gpt-image-2', api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'] },
            { id: 'bytedance/doubao-seedream-5.5', api_types: ['images_generations'], input_modalities: ['text', 'image'], output_modalities: ['image'], supported_params: ['prompt', 'size', 'image'] },
            { id: 'qwen/happywan', api_types: ['videos'], input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'] },
            { id: 'bytedance/doubao-seedance-2.5-flash', api_types: ['videos'], input_modalities: ['text', 'image', 'video'], output_modalities: ['video'] },
            { id: 'bytedance/doubao-seedance-2.0', api_types: ['videos'], input_modalities: ['text', 'image', 'video'], output_modalities: ['video'] },
            { id: 'minimax/minimax-h3-max', api_types: ['videos'], input_modalities: ['text', 'image'], output_modalities: ['video'] },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    gatewayCalls.push({ method, path: sub, body })

    if (sub === '/images/generations' || sub === '/images/edits') {
      if (imageResponseMode === 'url-html') {
        return new Response(JSON.stringify({ data: [{ url: 'https://mock.invalid/image-html.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (imageResponseMode === 'url-fake-png-ct-html') {
        return new Response(JSON.stringify({ data: [{ url: 'https://mock.invalid/image-fake-png-ct.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (imageResponseMode === 'url-jpeg-as-png') {
        return new Response(JSON.stringify({ data: [{ url: 'https://mock.invalid/image-jpeg-as-png.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (imageResponseMode === 'truncated-png') {
        return new Response(JSON.stringify({ data: [{ b64_json: VALID_PNG.subarray(0, 24).toString('base64') }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (imageResponseMode === 'data-uri-png') {
        return new Response(
          JSON.stringify({ data: [{ url: `data:image/png;base64,${VALID_PNG.toString('base64')}` }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ data: [{ b64_json: VALID_PNG.toString('base64') }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (sub === '/videos' && method === 'POST') {
      videoJobPollIndex = 0
      return new Response(JSON.stringify({ id: 'job-1', status: 'queued' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const vidGetMatch = /^\/videos\/(job-[^/]+)$/.exec(sub)
    if (vidGetMatch && method === 'GET') {
      const tid = vidGetMatch[1]
      videoJobPollIndex++
      if (videoJobMode === 'http-503') {
        return new Response(JSON.stringify({ error: { message: 'temporary gateway overload' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (videoJobMode === 'failed') {
        return new Response(JSON.stringify({ id: tid, status: 'failed', error: { message: 'upstream rejected prompt' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (videoJobPollIndex === 1) {
        return new Response(JSON.stringify({ id: tid, status: 'in_progress', progress: 50 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ id: tid, status: 'completed', progress: 100 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (/^\/videos\/job-[^/]+\/content$/.test(sub) && method === 'GET') {
      if (videoContentMode === 'redirect-html') {
        return new Response(null, { status: 302, headers: { location: 'https://mock.invalid/video-html.mp4' } })
      }
      if (videoContentMode === 'redirect-valid') {
        return new Response(null, { status: 302, headers: { location: 'https://mock.invalid/video-valid.mp4' } })
      }
      if (videoContentMode === 'direct-valid') {
        return new Response(VALID_MP4_TAIL_MOOV, { status: 200, headers: { 'Content-Type': 'video/mp4' } })
      }
      if (videoContentMode === 'json-valid') {
        return new Response(JSON.stringify({ url: 'https://mock.invalid/video-valid.mp4' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (videoContentMode === '12b-stub') {
        return new Response(null, { status: 302, headers: { location: 'https://mock.invalid/video-12b.mp4' } })
      }
      if (videoContentMode === 'truncated-mp4') {
        return new Response(null, { status: 302, headers: { location: 'https://mock.invalid/video-truncated.mp4' } })
      }
      if (videoContentMode === 'empty') {
        return new Response(null, { status: 302, headers: { location: 'https://mock.invalid/video-empty.mp4' } })
      }
    }
  }

  throw new Error(`BLOCKED_UNMOCKED_FETCH: ${method} ${url}`)
}

const fastConfig = { ...DEFAULT_CONFIG, videoPollIntervalMs: 5 }
const client = new LyRouterClient(endpoint, fastConfig, { clientSource: 'canvas' })
const store = new CanvasStore(workspaceDir, 'outputs/lyrouter')
await store.ensureLoaded()
const consentManager = new HostConsentManager()
const handler = createStudioRequestHandler(fakeCtx, fastConfig, store, consentManager)

async function callRoute(method, subPath, bodyObj, extraHeaders = {}) {
  const rawBody = bodyObj !== undefined ? JSON.stringify(bodyObj) : ''
  const req = Readable.from(rawBody ? [Buffer.from(rawBody, 'utf8')] : [])
  req.method = method
  req.url = `/api/lyrouter-media${subPath}`
  req.headers = { 'content-type': 'application/json', ...extraHeaders }
  let status = 200
  let resHeaders = {}
  const chunks = []
  let resolveDone
  const done = new Promise(r => (resolveDone = r))
  const res = {
    writableEnded: false,
    writeHead(code, hdrs = {}) {
      status = code
      resHeaders = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]))
      return this
    },
    write(ch) {
      chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch)))
      return true
    },
    end(ch) {
      if (ch !== undefined) chunks.push(Buffer.isBuffer(ch) ? ch : Buffer.from(String(ch)))
      this.writableEnded = true
      resolveDone()
    },
    on() {
      return this
    },
    once() {
      return this
    },
    emit() {
      return false
    },
  }
  await handler(req, res)
  await done
  const buf = Buffer.concat(chunks)
  return { status, headers: resHeaders, buf, json: () => JSON.parse(buf.toString('utf8')) }
}

try {
  // =========================================================================
  // FIX 01: Gemini 21:9 1K & 2K dimension mapping + full 33x3 tier sweep + legacy card compat
  // =========================================================================
  const threeGeminiModels = [
    'google/gemini-3.1-flash-image',
    'google/gemini-3-pro-image',
    'google/gemini-nano-banana-2.1',
  ]
  const refImgPath = join(workspaceDir, 'ref.png')
  await writeFile(refImgPath, VALID_PNG)

  for (const model of threeGeminiModels) {
    const dim = resolveModelDimensionConfig(model, false)
    // Full sweep across all 3 tiers x all non-auto ratios (33 combinations!)
    for (const tier of ['1K', '2K', '4K']) {
      for (const r of dim.ratios) {
        if (r.value === 'auto') continue
        const px = dim.pixelMap[tier][r.value]
        const [w, h] = px.split('x').map(Number)
        assert.equal(
          expectedGeminiTier(w, h),
          tier,
          `Fix 01 sweep failed for ${model} ${r.value} ${tier}: ${px} -> ${expectedGeminiTier(w, h)}`,
        )
        const expectedRatio = r.w / r.h
        assert.ok(Math.abs(w / h - expectedRatio) / expectedRatio <= 0.02)
      }
    }

    // Specific 6 cases (T2I + Edit + Legacy saved card + Manual custom pixel)
    for (const [tier, legacyPx, expectedPx] of [
      ['1K', '1584x672', '1344x576'],
      ['2K', '3168x1344', '2688x1152'],
    ]) {
      // Agent/aspectRatio + tier T2I
      gatewayCalls.length = 0
      await client.generateImage({ prompt: 'wide landscape', model, aspectRatio: '21:9', size: tier, workspaceDir })
      assert.equal(gatewayCalls[0].path, '/images/generations')
      assert.equal(gatewayCalls[0].body.size, expectedPx)
      assert.equal(gatewayCalls[0].body.aspect_ratio, undefined)

      // Legacy saved card with `_uiRatio: '21:9'`, `_uiTier: tier`, `size: legacyPx` (Edit path)
      gatewayCalls.length = 0
      await client.editImage({
        prompt: 'wide edit',
        image: `data:image/png;base64,${VALID_PNG.toString('base64')}`,
        model,
        size: legacyPx,
        extraParams: { _uiRatio: '21:9', _uiTier: tier },
        workspaceDir,
      })
      assert.equal(gatewayCalls[0].path, '/images/edits')
      assert.equal(gatewayCalls[0].body.size, expectedPx)
      assert.equal(gatewayCalls[0].body._uiRatio, undefined, 'Never leak _ui* fields to gateway')
    }

    // Explicit manual pixel without `_uiRatio` stays untouched
    gatewayCalls.length = 0
    await client.generateImage({ prompt: 'manual px', model, size: '1584x672', workspaceDir })
    assert.equal(gatewayCalls[0].body.size, '1584x672', 'Manual pixel without _uiRatio must be preserved')
  }

  // Nano Banana 3 keeps its independent aspect_ratio + size protocol
  gatewayCalls.length = 0
  await client.generateImage({
    prompt: 'nb3 21:9',
    model: 'google/gemini-nano-banana-3',
    aspectRatio: '21:9',
    size: '1K',
    workspaceDir,
  })
  assert.equal(gatewayCalls[0].body.aspect_ratio, '21:9')
  assert.equal(gatewayCalls[0].body.size, '1K')

  // =========================================================================
  // FIX 02: Free-temp partial plan (`Qwen 2.0 + auto + free-temp`, A=2MiB inline, B=5MiB upload)
  // Both orders [A, B] and [B, A], plus stale cancel check & whole-batch pre-check!
  // =========================================================================
  const smallA = join(workspaceDir, 'small-2mb.png')
  const bigB = join(workspaceDir, 'big-5mb.jpg')
  const bufA = Buffer.concat([VALID_PNG.subarray(0, VALID_PNG.length - 12), Buffer.alloc(2 * 1024 * 1024, 0x33), VALID_PNG.subarray(VALID_PNG.length - 12)])
  const bufB = Buffer.concat([VALID_JPEG.subarray(0, VALID_JPEG.length - 2), Buffer.alloc(5 * 1024 * 1024, 0x44), Buffer.from([0xff, 0xd9])])
  const shaA = createHash('sha256').update(bufA).digest('hex')
  await writeFile(smallA, bufA)
  await writeFile(bigB, bufB)

  await saveImageHostConfig(fakeCtx, { provider: 'free-temp', uploadMode: 'auto' })
  const nodeA = await store.upsertNode({
    id: 'n_small_a', kind: 'image', status: 'completed', prompt: 'A', model: 'local-upload',
    params: {}, filePaths: [smallA], selectedIndex: 0, source: 'upload', position: { x: 0, y: 0 }, createdAt: Date.now(),
  })
  const nodeB = await store.upsertNode({
    id: 'n_big_b', kind: 'image', status: 'completed', prompt: 'B', model: 'local-upload',
    params: {}, filePaths: [bigB], selectedIndex: 0, source: 'upload', position: { x: 0, y: 100 }, createdAt: Date.now(),
  })

  for (const order of ['AB', 'BA']) {
    tmpfilesUploads = []
    gatewayCalls.length = 0
    const sources = order === 'AB' ? [nodeA, nodeB] : [nodeB, nodeA]
    const draft = (
      await callRoute('POST', '/nodes/draft', {
        kind: 'image',
        prompt: `qwen mixed ${order}`,
        model: 'alibaba/qwen-image-2.0',
        connectFrom: [
          { sourceNodeId: sources[0].id, role: 'edit_source' },
          { sourceNodeId: sources[1].id, role: 'edit_extra' },
        ],
      })
    ).json()

    await callRoute('POST', `/nodes/${draft.node.id}/run`, { prompt: `qwen mixed ${order}` })
    await new Promise(r => setTimeout(r, 150))
    assert.equal(tmpfilesUploads.length, 0, `${order}: 0 uploads before consent`)
    assert.equal(gatewayCalls.length, 0, `${order}: 0 model calls before consent`)

    const plan = (await callRoute('GET', `/nodes/${draft.node.id}/host-plan`)).json().plan
    assert.equal(plan.fileCount, 1, `${order}: consent modal must list ONLY big file B`)
    assert.equal(plan.files[0].fileName, 'big-5mb.jpg')

    // Approve & concurrent duplicate approve
    const [res1, res2] = await Promise.all([
      callRoute('POST', `/nodes/${draft.node.id}/host-decision`, { planId: plan.planId, decision: 'approve' }),
      callRoute('POST', `/nodes/${draft.node.id}/host-decision`, { planId: plan.planId, decision: 'approve' }),
    ])
    const statuses = [res1.status, res2.status].sort((x, y) => x - y)
    assert.deepEqual(statuses, [202, 409], `${order}: concurrent approve must allow exactly 1`)

    await new Promise(r => setTimeout(r, 250))
    assert.equal(tmpfilesUploads.length, 1, `${order}: ONLY big file B uploaded once`)
    assert.equal(gatewayCalls.length, 1, `${order}: model called once`)
    assert.equal(store.getNode(draft.node.id).status, 'completed')

    const sentImages = gatewayCalls[0].body.image
    assert.equal(sentImages.length, 2)
    if (order === 'AB') {
      assert.ok(sentImages[0].startsWith('data:image/png;base64,'))
      const decodedSha = createHash('sha256')
        .update(Buffer.from(sentImages[0].split(',')[1], 'base64'))
        .digest('hex')
      assert.equal(decodedSha, shaA)
      assert.equal(sentImages[1], 'https://tmpfiles.org/dl/1797247588.sig123456/tf-1/upload.png')
    } else {
      assert.equal(sentImages[0], 'https://tmpfiles.org/dl/1797247588.sig123456/tf-1/upload.png')
      assert.ok(sentImages[1].startsWith('data:image/jpeg;base64,') || sentImages[1].startsWith('data:image/png;base64,'))
      const decodedSha = createHash('sha256')
        .update(Buffer.from(sentImages[1].split(',')[1], 'base64'))
        .digest('hex')
      assert.equal(decodedSha, shaA)
    }
  }

  // Stale cancel for old plan A must NOT revoke newer plan B
  const staleDraft = (
    await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      prompt: 'stale cancel test',
      model: 'alibaba/qwen-image-2.0',
      connectFrom: [{ sourceNodeId: nodeB.id, role: 'edit_source' }],
    })
  ).json()
  await callRoute('POST', `/nodes/${staleDraft.node.id}/run`, { prompt: 'p1' })
  await new Promise(r => setTimeout(r, 120))
  const planOld = (await callRoute('GET', `/nodes/${staleDraft.node.id}/host-plan`)).json().plan
  await callRoute('POST', `/nodes/${staleDraft.node.id}/run`, { prompt: 'p2' })
  await new Promise(r => setTimeout(r, 120))
  const planNew = (await callRoute('GET', `/nodes/${staleDraft.node.id}/host-plan`)).json().plan
  assert.notEqual(planOld.planId, planNew.planId)
  const staleCancel = await callRoute('POST', `/nodes/${staleDraft.node.id}/host-decision`, {
    planId: planOld.planId,
    decision: 'cancel',
  })
  assert.equal(staleCancel.status, 409)
  const stillActive = await callRoute('GET', `/nodes/${staleDraft.node.id}/host-plan`)
  assert.equal(stillActive.status, 200)
  assert.equal(stillActive.json().plan.planId, planNew.planId)

  // Whole-batch pre-check: 2 files needing upload, tamper 2nd file before approve -> 409 and 0 files uploaded (1st NEVER sent!)
  const bigC = join(workspaceDir, 'big-5mb-c.jpg')
  await writeFile(bigC, bufB)
  const twoBigDraft = (
    await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      prompt: 'two big tamper slot 2',
      model: 'alibaba/qwen-image-2.0',
      connectFrom: [
        { sourceNodeId: nodeB.id, role: 'edit_source' },
        {
          sourceNodeId: (
            await store.upsertNode({
              id: 'n_big_c', kind: 'image', status: 'completed', prompt: 'C', model: 'local-upload',
              params: {}, filePaths: [bigC], selectedIndex: 0, source: 'upload', position: { x: 0, y: 200 }, createdAt: Date.now(),
            })
          ).id,
          role: 'edit_extra',
        },
      ],
    })
  ).json()
  tmpfilesUploads = []
  await callRoute('POST', `/nodes/${twoBigDraft.node.id}/run`, { prompt: 'two big tamper slot 2' })
  await new Promise(r => setTimeout(r, 150))
  const twoBigPlan = (await callRoute('GET', `/nodes/${twoBigDraft.node.id}/host-plan`)).json().plan
  assert.equal(twoBigPlan.fileCount, 2)
  // Tamper 2nd file bytes on disk after plan creation
  await writeFile(bigC, Buffer.concat([bufB, Buffer.from([0x00])]))
  const tamperApprove = await callRoute('POST', `/nodes/${twoBigDraft.node.id}/host-decision`, {
    planId: twoBigPlan.planId,
    decision: 'approve',
  })
  assert.equal(tamperApprove.status, 409)
  assert.equal(tmpfilesUploads.length, 0, 'Fix 02: Tampered 2nd slot MUST abort BEFORE uploading 1st slot!')

  // =========================================================================
  // FIX 03: Media content validation, atomic temp cleanup, & video download-only retry preserving taskId
  // =========================================================================
  await saveImageHostConfig(fakeCtx, { provider: 'none', uploadMode: 'auto' })
  const mediaOutDir = join(workspaceDir, 'media-check')

  // Negative image cases -> must throw and leave 0 corrupt/temp files!
  for (const badMode of ['url-html', 'url-fake-png-ct-html', 'truncated-png']) {
    imageResponseMode = badMode
    await assert.rejects(
      () =>
        client.generateImage({
          prompt: `bad image ${badMode}`,
          model: 'bytedance/doubao-seedream-5.5',
          outputDir: mediaOutDir,
          workspaceDir,
        }),
      /校验失败|无效/,
    )
  }
  const filesAfterBadImgs = await readdir(mediaOutDir).catch(() => [])
  assert.equal(filesAfterBadImgs.length, 0, 'Fix 03: Failed image validations must leave 0 corrupt/temp files')

  // Positive image cases: JPEG served with .png URL -> saved as .jpg!
  imageResponseMode = 'url-jpeg-as-png'
  const jpgSaved = await client.generateImage({
    prompt: 'jpeg disguised',
    model: 'bytedance/doubao-seedream-5.5',
    outputDir: mediaOutDir,
    workspaceDir,
  })
  assert.ok(jpgSaved.filePaths[0].endsWith('.jpg'), `Expected .jpg, got ${jpgSaved.filePaths[0]}`)
  imageResponseMode = 'b64-png'

  // Video negative cases: HTML, 12-byte stub, truncated MP4, empty -> must fail with VideoDownloadError & 0 files!
  for (const badVidMode of ['redirect-html', '12b-stub', 'truncated-mp4', 'empty']) {
    videoJobMode = 'queued-to-completed'
    videoContentMode = badVidMode
    await assert.rejects(
      () =>
        client.waitForVideoAndDownload({
          taskId: 'job-1',
          workspaceDir,
          outputDir: join(workspaceDir, 'bad-vid'),
        }),
      err => err instanceof VideoDownloadError && err.taskId === 'job-1',
    )
  }
  const filesAfterBadVids = await readdir(join(workspaceDir, 'bad-vid')).catch(() => [])
  assert.equal(filesAfterBadVids.length, 0, 'Fix 03: Failed video validations must leave 0 corrupt/temp files')

  // Video end-to-end Canvas: download fails with HTTP 200 HTML -> preserves taskId -> retry-download succeeds with ONLY 1 POST /v1/videos!
  gatewayCalls.length = 0
  videoJobMode = 'queued-to-completed'
  videoContentMode = 'redirect-html'
  const vidDraft = (
    await callRoute('POST', '/tasks/video', {
      prompt: 'video retry test',
      model: 'bytedance/doubao-seedance-2.5-flash',
      params: { seconds: 5 },
    })
  ).json()
  await new Promise(r => setTimeout(r, 180))
  const failedVidNode = store.getNode(vidDraft.node.id)
  assert.equal(failedVidNode.status, 'failed')
  assert.equal(failedVidNode.errorCode, 'VIDEO_DOWNLOAD_FAILED')
  assert.equal(failedVidNode.taskId, 'job-1', 'Fix 03: Must preserve taskId on download failure')
  assert.match(failedVidNode.error, /视频已生成，文件下载失败/)

  // Now retry download-only (`POST /nodes/:id/retry-download`) with valid MP4!
  videoContentMode = 'redirect-valid'
  const retryRes = await callRoute('POST', `/nodes/${vidDraft.node.id}/retry-download`, {})
  assert.equal(retryRes.status, 202)
  await new Promise(r => setTimeout(r, 180))
  const recoveredNode = store.getNode(vidDraft.node.id)
  assert.equal(recoveredNode.status, 'completed')
  assert.ok(recoveredNode.filePath && recoveredNode.filePath.endsWith('.mp4'))
  const postVideoCount = gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length
  assert.equal(postVideoCount, 1, 'Fix 03: Download-only retry MUST NOT re-call POST /v1/videos!')

  // Video direct binary & JSON download paths + remote failed path
  for (const mode of ['direct-valid', 'json-valid']) {
    videoContentMode = mode
    const dl = await client.downloadVideoContent({ taskId: 'job-1', workspaceDir })
    assert.ok(dl.byteSize === VALID_MP4_TAIL_MOOV.byteLength)
  }
  videoJobMode = 'failed'
  await assert.rejects(
    () => client.waitForVideoAndDownload({ taskId: 'job-1', workspaceDir }),
    err => !(err instanceof VideoDownloadError) && /upstream rejected prompt/.test(err.message),
  )

  // =========================================================================
  // FIX 04: Appendix A — Exact 6 OSS V4 offline signature hex vectors + special-char object keys + probe
  // =========================================================================
  const fixedNow = new Date('2026-01-02T03:04:05Z')
  const ossVectors = [
    ['test-bucket.oss-cn-hangzhou.aliyuncs.com', 'PUT', '4395aa44b3c25c667a8f6d13eebae97257d484fabeb8becd91a0adc04fab96c8'],
    ['test-bucket.oss-cn-hangzhou.aliyuncs.com', 'GET', '78b7023566d51afa5f2ba0805f118eee7b92ff7a5d866fb5ba66c5bbdaf12fa1'],
    ['test-bucket.oss-cn-hangzhou.aliyuncs.com', 'DELETE', '81f4e444b9f2c0d600ed192d90447ae9eb466d146d968bc10a9a0a058fb32dda'],
    ['media.example.test', 'PUT', 'cd24375ceb0f89920b82da17c33db329d36342ff3ec58c46b7c153fba02f99b1'],
    ['media.example.test', 'GET', 'f48d9019d1a3f64bb88adf9d6e9d3ffdba33f7724063ada447544e49dd124ee5'],
    ['media.example.test', 'DELETE', '868a4764ed7aad1a9dfb186da5cab9f89f79b78d9271c81d175cb6065a8878b4'],
  ]
  for (const [host, method, expectedSig] of ossVectors) {
    if (method === 'GET') {
      const signed = signOssV4PresignedGetUrl({
        bucket: 'test-bucket',
        region: 'cn-hangzhou',
        targetHost: host,
        objectKey: 'fixtures/a.png',
        accessKeyId: 'TESTAKID',
        secretKey: 'offline-test-secret',
        ttlSeconds: 3600,
        now: fixedNow,
      })
      assert.equal(signed.signature, expectedSig, `OSS V4 GET vector mismatch for ${host}`)
      assert.ok(signed.url.includes('x-oss-additional-headers=host'))
      assert.ok(signed.url.includes(`x-oss-signature=${expectedSig}`))
    } else {
      const signed = signOssV4HeaderRequest({
        method,
        bucket: 'test-bucket',
        region: 'cn-hangzhou',
        targetHost: host,
        objectKey: 'fixtures/a.png',
        accessKeyId: 'TESTAKID',
        secretKey: 'offline-test-secret',
        contentType: method === 'PUT' ? 'image/png' : undefined,
        now: fixedNow,
      })
      assert.equal(signed.signature, expectedSig, `OSS V4 ${method} vector mismatch for ${host}`)
      assert.ok(signed.headers.Authorization.includes('AdditionalHeaders=host'))
    }
  }
  // Special chars (spaces, Chinese, nested path) encode properly without throwing
  const specialSigned = signOssV4PresignedGetUrl({
    bucket: 'test-bucket',
    region: 'cn-hangzhou',
    targetHost: 'media.example.test',
    objectKey: 'dir a/中文 目录/img (1).png',
    accessKeyId: 'TESTAKID',
    secretKey: 'offline-test-secret',
    ttlSeconds: 600,
    now: fixedNow,
  })
  assert.ok(specialSigned.url.includes('dir%20a/%E4%B8%AD%E6%96%87%20%E7%9B%AE%E5%BD%95/img%20%281%29.png'))

  // End-to-end OSS probe (default + CNAME)
  const ossProbe = await testImageHostConnectivity({
    ctx: fakeCtx,
    baseConfig: fastConfig.imageHost,
    draftPatch: {
      provider: 'oss',
      bucket: 'test-bucket',
      region: 'cn-hangzhou',
      accessKeyId: 'TESTAKID',
      customDomain: 'https://media.example.test',
      accessMode: 'signed-get',
    },
    draftSecretToken: 'offline-test-secret',
  })
  assert.equal(ossProbe.ok, true)
  assert.equal(ossProbe.cleanup.ok, true)

  // =========================================================================
  // FIX 05: RFC 9110 suffix-byte-range (`bytes=-4`), clamping, empty file & 416 errors
  // =========================================================================
  const rangeFile = join(workspaceDir, 'range-70.bin')
  const rangeBytes = Buffer.from(Array.from({ length: 70 }, (_, i) => i))
  await writeFile(rangeFile, rangeBytes)
  const emptyFile = join(workspaceDir, 'empty.bin')
  await writeFile(emptyFile, Buffer.alloc(0))

  // No Range -> 200 full 70 bytes
  const rFull = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`)
  assert.equal(rFull.status, 200)
  assert.deepEqual(rFull.buf, rangeBytes)

  // bytes=-4 -> 206, bytes 66-69/70, [66,67,68,69]
  const rTail4 = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: 'bytes=-4' })
  assert.equal(rTail4.status, 206)
  assert.equal(rTail4.headers['content-range'], 'bytes 66-69/70')
  assert.equal(rTail4.headers['content-length'], '4')
  assert.deepEqual(Array.from(rTail4.buf), [66, 67, 68, 69])

  // bytes=-100 -> 206, bytes 0-69/70, 70 bytes
  const rTail100 = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: 'bytes=-100' })
  assert.equal(rTail100.status, 206)
  assert.equal(rTail100.headers['content-range'], 'bytes 0-69/70')
  assert.equal(rTail100.buf.length, 70)

  // bytes=2-6 & bytes=65- & bytes=68-100
  const rMid = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: 'bytes=2-6' })
  assert.equal(rMid.status, 206)
  assert.deepEqual(Array.from(rMid.buf), [2, 3, 4, 5, 6])

  const rOpenEnd = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: 'bytes=65-' })
  assert.equal(rOpenEnd.status, 206)
  assert.deepEqual(Array.from(rOpenEnd.buf), [65, 66, 67, 68, 69])

  const rClamp = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: 'bytes=68-100' })
  assert.equal(rClamp.status, 206)
  assert.equal(rClamp.headers['content-range'], 'bytes 68-69/70')
  assert.deepEqual(Array.from(rClamp.buf), [68, 69])

  // Invalid ranges -> 416 with Content-Range: bytes */70
  for (const badRange of ['bytes=-0', 'bytes=70-', 'bytes=9-3', 'bytes=-']) {
    const rBad = await callRoute('GET', `/files?path=${encodeURIComponent(rangeFile)}`, undefined, { range: badRange })
    assert.equal(rBad.status, 416, `Expected 416 for ${badRange}`)
    assert.equal(rBad.headers['content-range'], 'bytes */70')
  }

  // Empty file with Range -> 200 empty body (never negative stream end!)
  const rEmpty = await callRoute('GET', `/files?path=${encodeURIComponent(emptyFile)}`, undefined, { range: 'bytes=-4' })
  assert.equal(rEmpty.status, 200)
  assert.equal(rEmpty.buf.length, 0)

  // =========================================================================
  // APPENDIX B: Agent tools end-to-end (Seedream 5.5 + Seedance 2.5 Flash + query-video retry)
  // =========================================================================
  const genImgTool = createGenerateImageTool(fakeCtx, fastConfig, store)
  const genVidTool = createGenerateVideoTool(fakeCtx, fastConfig, store)
  const queryVidTool = createQueryVideoTool(fakeCtx, fastConfig, store)
  const mockExec = { signal: undefined, agent: {} }

  imageResponseMode = 'b64-png'
  const agentImg = await genImgTool.execute({ prompt: 'agent seedream', model: 'bytedance/doubao-seedream-5.5' }, mockExec)
  assert.ok((await readFile(agentImg.filePaths[0])).equals(VALID_PNG))

  videoJobMode = 'queued-to-completed'
  videoContentMode = 'redirect-valid'
  const agentVid = await genVidTool.execute({ prompt: 'agent seedance', model: 'bytedance/doubao-seedance-2.5-flash', wait: true }, mockExec)
  assert.ok((await readFile(agentVid.filePath)).equals(VALID_MP4_TAIL_MOOV))

  const queriedVid = await queryVidTool.execute({ taskId: 'job-1', wait: false }, mockExec)
  assert.ok((await readFile(queriedVid.filePath)).equals(VALID_MP4_TAIL_MOOV))

  // =========================================================================
  // EXTRA REGRESSION (A & B Release Blockers):
  // A: Canvas route legacy Gemini 21:9 params (duplicate size in extraParams), UI tag mismatch, 4K, extraParams-only size
  // B: 2-ref remove-1, fan-out single source -> 2 targets + 1 unrelated target, post-202 immediate disconnect race guard, standalone T2I
  // =========================================================================
  async function waitNodeTerminal(id) {
    for (let i = 0; i < 400; i++) {
      const n = store.getNode(id)
      if (n && (n.status === 'completed' || n.status === 'failed')) return n
      await new Promise(r => setTimeout(r, 10))
    }
    throw new Error(`Timed out waiting for node ${id}`)
  }

  imageResponseMode = 'b64-png'
  const tinyPngPath = join(workspaceDir, 'tiny-extra.png')
  await writeFile(tinyPngPath, VALID_PNG)

  // A1: Canvas route legacy draft with both top-level size and extraParams.size (generate + edit)
  for (const [tier, oldSize, newSize] of [
    ['1K', '1584x672', '1344x576'],
    ['2K', '3168x1344', '2688x1152'],
  ]) {
    const genDraft = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'google/gemini-3.1-flash-image',
      prompt: 'legacy route gen',
      params: { _uiRatio: '21:9', _uiTier: tier, size: oldSize },
    })).json()
    const prevImgReqs = gatewayCalls.length
    await callRoute('POST', `/nodes/${genDraft.node.id}/run`, {
      model: 'google/gemini-3.1-flash-image',
      prompt: 'legacy route gen',
      params: genDraft.node.params,
    })
    const doneGen = await waitNodeTerminal(genDraft.node.id)
    assert.equal(doneGen.status, 'completed')
    assert.equal(gatewayCalls.length, prevImgReqs + 1)
    assert.equal(gatewayCalls.at(-1).path, '/images/generations')
    assert.equal(gatewayCalls.at(-1).body.size, newSize)
    assert.ok(!Object.keys(gatewayCalls.at(-1).body).some(k => k.startsWith('_')))
  }

  // A2: UI tag mismatch & 4K & extraParams-only size must remain untouched
  {
    const prev = gatewayCalls.length
    await client.generateImage({
      prompt: 'mismatch ratio tag',
      model: 'google/gemini-3-pro-image',
      size: '1584x672',
      extraParams: { _uiRatio: '16:9', _uiTier: '1K', size: '1584x672' },
      workspaceDir,
    })
    assert.equal(gatewayCalls[prev].body.size, '1584x672')

    await client.generateImage({
      prompt: '4k 21:9 untouched',
      model: 'google/gemini-3-pro-image',
      size: '6336x2688',
      extraParams: { _uiRatio: '21:9', _uiTier: '4K', size: '6336x2688' },
      workspaceDir,
    })
    assert.equal(gatewayCalls[prev + 1].body.size, '6336x2688')

    await client.generateImage({
      prompt: 'extraParams-only size',
      model: 'google/gemini-3-pro-image',
      extraParams: { size: '1584x672' },
      workspaceDir,
    })
    assert.equal(gatewayCalls[prev + 2].body.size, '1584x672')
  }

  // B1: 2 reference images -> remove 1 of them via Agent disconnect_edge -> 409, 0 uploads, 0 model POSTs
  const canvasActionTool = createCanvasActionTool(fakeCtx, fastConfig, store)
  await saveImageHostConfig(fakeCtx, { provider: 'free-temp', uploadMode: 'always-host' }, undefined, fastConfig.imageHost)
  {
    const src1 = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 's1',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const src2 = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 's2',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const draft = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'two refs remove one',
      params: {},
      connectFrom: [
        { sourceNodeId: src1.id, role: 'edit_source' },
        { sourceNodeId: src2.id, role: 'edit_extra' },
      ],
    })).json()
    await callRoute('POST', `/nodes/${draft.node.id}/run`, {
      model: 'alibaba/qwen-image-2.0',
      prompt: 'two refs remove one',
      params: {},
    })
    const pending = await waitNodeTerminal(draft.node.id)
    assert.equal(pending.errorCode, 'IMAGE_HOST_CONSENT_REQUIRED')
    const planId = (await callRoute('GET', `/nodes/${draft.node.id}/host-plan`)).json().plan.planId

    await canvasActionTool.execute({ action: 'disconnect_edge', edgeId: draft.edges[1].id }, mockExec)
    const upBefore = tmpfilesUploads.length
    const reqBefore = gatewayCalls.length
    const dec = await callRoute('POST', `/nodes/${draft.node.id}/host-decision`, {
      decision: 'approve',
      planId,
    })
    assert.equal(dec.status, 409)
    assert.equal(tmpfilesUploads.length, upBefore)
    assert.equal(gatewayCalls.length, reqBefore)
  }

  // B2: Single source -> 2 targets + 1 unrelated target; deleting source invalidates BOTH fan-out targets but leaves unrelated target valid!
  {
    const sharedSrc = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'shared',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const otherSrc = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'other',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const t1 = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'fanout 1',
      params: {},
      connectFrom: [{ sourceNodeId: sharedSrc.id, role: 'edit_source' }],
    })).json().node
    const t2 = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'fanout 2',
      params: {},
      connectFrom: [{ sourceNodeId: sharedSrc.id, role: 'edit_source' }],
    })).json().node
    const t3 = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'unrelated 3',
      params: {},
      connectFrom: [{ sourceNodeId: otherSrc.id, role: 'edit_source' }],
    })).json().node

    for (const t of [t1, t2, t3]) {
      await callRoute('POST', `/nodes/${t.id}/run`, { model: t.model, prompt: t.prompt, params: {} })
      const p = await waitNodeTerminal(t.id)
      assert.equal(p.errorCode, 'IMAGE_HOST_CONSENT_REQUIRED')
    }
    const p1 = (await callRoute('GET', `/nodes/${t1.id}/host-plan`)).json().plan.planId
    const p2 = (await callRoute('GET', `/nodes/${t2.id}/host-plan`)).json().plan.planId
    const p3 = (await callRoute('GET', `/nodes/${t3.id}/host-plan`)).json().plan.planId

    await canvasActionTool.execute({ action: 'delete_node', nodeId: sharedSrc.id, deleteFiles: false }, mockExec)

    const upBefore = tmpfilesUploads.length
    const reqBefore = gatewayCalls.length
    assert.equal((await callRoute('POST', `/nodes/${t1.id}/host-decision`, { decision: 'approve', planId: p1 })).status, 409)
    assert.equal((await callRoute('POST', `/nodes/${t2.id}/host-decision`, { decision: 'approve', planId: p2 })).status, 409)
    assert.equal(tmpfilesUploads.length, upBefore)
    assert.equal(gatewayCalls.length, reqBefore)

    // Unrelated target t3 MUST still succeed!
    const ok3 = await callRoute('POST', `/nodes/${t3.id}/host-decision`, { decision: 'approve', planId: p3 })
    assert.equal(ok3.status, 202)
    const done3 = await waitNodeTerminal(t3.id)
    assert.equal(done3.status, 'completed')
    assert.equal(tmpfilesUploads.length, upBefore + 1)
    assert.equal(gatewayCalls.length, reqBefore + 1)
    assert.equal(gatewayCalls.at(-1).path, '/images/edits')
  }

  // B3: Post-202 immediate disconnect race guard (Layer 2 catches mutation even AFTER 202 returned!)
  {
    const raceSrc = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'race',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const draft = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'post-approve race',
      params: {},
      connectFrom: [{ sourceNodeId: raceSrc.id, role: 'edit_source' }],
    })).json()
    await callRoute('POST', `/nodes/${draft.node.id}/run`, {
      model: 'alibaba/qwen-image-2.0',
      prompt: 'post-approve race',
      params: {},
    })
    const pending = await waitNodeTerminal(draft.node.id)
    assert.equal(pending.errorCode, 'IMAGE_HOST_CONSENT_REQUIRED')
    const planId = (await callRoute('GET', `/nodes/${draft.node.id}/host-plan`)).json().plan.planId

    const upBefore = tmpfilesUploads.length
    const reqBefore = gatewayCalls.length
    const approved = await callRoute('POST', `/nodes/${draft.node.id}/host-decision`, {
      decision: 'approve',
      planId,
    })
    assert.equal(approved.status, 202)
    // Immediately disconnect the sole edge BEFORE background task finishes setup awaits!
    await store.deleteEdge(draft.edges[0].id)
    const endNode = await waitNodeTerminal(draft.node.id)
    assert.equal(endNode.status, 'failed')
    assert.match(endNode.error ?? '', /参考素材已变化/)
    assert.equal(tmpfilesUploads.length, upBefore, 'Post-202 disconnect must upload 0 files')
    assert.equal(gatewayCalls.length, reqBefore, 'Post-202 disconnect must submit 0 model POSTs')
  }

  // B4: Normal standalone text-to-image (0 refs, no approvedGrant) still works unaffected
  {
    const t2i = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'normal standalone t2i',
      params: {},
    })).json().node
    const reqBefore = gatewayCalls.length
    await callRoute('POST', `/nodes/${t2i.id}/run`, {
      model: t2i.model,
      prompt: t2i.prompt,
      params: {},
    })
    const done = await waitNodeTerminal(t2i.id)
    assert.equal(done.status, 'completed')
    assert.equal(gatewayCalls.length, reqBefore + 1)
    assert.equal(gatewayCalls.at(-1).path, '/images/generations')
  }

  // =========================================================================
  // FOLLOW-UP 4 CATEGORIES (8 CHECKS):
  // 1) Cancel plan guards (missing planId -> 400; expired/late cancel on completed -> 409 without mutating node)
  // 2) Media-less shell files (PNG without IDAT; MP4 without mdat)
  // 3) Agent lyrouter_query_video_task recovery clears stale node error & errorCode (wait=false & wait=true)
  // 4) Video retry-download encountering HTTP 503 preserves VIDEO_DOWNLOAD_FAILED & taskId
  // =========================================================================

  // 1) Cancel plan guards (3 checks)
  {
    const src = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'cancel-src',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const draft = (await callRoute('POST', '/nodes/draft', {
      kind: 'image',
      model: 'alibaba/qwen-image-2.0',
      prompt: 'cancel guard test',
      params: {},
      connectFrom: [{ sourceNodeId: src.id, role: 'edit_source' }],
    })).json().node
    await callRoute('POST', `/nodes/${draft.id}/run`, { model: draft.model, prompt: draft.prompt, params: {} })
    const paused = await waitNodeTerminal(draft.id)
    assert.equal(paused.errorCode, 'IMAGE_HOST_CONSENT_REQUIRED')
    const activePlanId = (await callRoute('GET', `/nodes/${draft.id}/host-plan`)).json().plan.planId

    // 1a. Missing planId on cancel -> 400, active plan still alive!
    const noPlanCancel = await callRoute('POST', `/nodes/${draft.id}/host-decision`, { decision: 'cancel' })
    assert.equal(noPlanCancel.status, 400)
    assert.equal((await callRoute('GET', `/nodes/${draft.id}/host-plan`)).status, 200)

    // Approve and complete node
    const approved = await callRoute('POST', `/nodes/${draft.id}/host-decision`, {
      decision: 'approve',
      planId: activePlanId,
    })
    assert.equal(approved.status, 202)
    const completed = await waitNodeTerminal(draft.id)
    assert.equal(completed.status, 'completed')

    // 1b. Late cancel after completion -> 409 and node MUST remain completed!
    const lateCancel = await callRoute('POST', `/nodes/${draft.id}/host-decision`, {
      decision: 'cancel',
      planId: activePlanId,
    })
    assert.equal(lateCancel.status, 409)
    assert.equal(store.getNode(draft.id).status, 'completed')

    // 1c. Expired/nonexistent planId cancel -> 409 and node untouched!
    const bogusCancel = await callRoute('POST', `/nodes/${draft.id}/host-decision`, {
      decision: 'cancel',
      planId: 'plan_expired_does_not_exist',
    })
    assert.equal(bogusCancel.status, 409)
    assert.equal(store.getNode(draft.id).status, 'completed')
  }

  // 2) Media-less shell files (PNG without IDAT, MP4 without mdat)
  {
    const pngNoIdat = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      // IHDR chunk: length=13, type=IHDR, 1x1 8-bit RGB, 4-byte CRC
      Buffer.from([0x00, 0x00, 0x00, 0x0d]),
      Buffer.from('IHDR', 'ascii'),
      Buffer.from([0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00]),
      Buffer.from([0x90, 0x77, 0x53, 0xde]),
      // IEND chunk: length=0, type=IEND, 4-byte CRC (NO IDAT!)
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
      Buffer.from('IEND', 'ascii'),
      Buffer.from([0xae, 0x42, 0x60, 0x82]),
    ])
    assert.throws(() => validateImageBuffer(pngNoIdat, 'image/png'), /IDAT/)

    const mp4NoMdatPath = join(workspaceDir, 'no-mdat.mp4')
    const mp4NoMdat = Buffer.concat([
      buildBox('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2mp41', 'latin1')),
      buildBox('moov', Buffer.alloc(64, 0x22)),
    ])
    await writeFile(mp4NoMdatPath, mp4NoMdat)
    await assert.rejects(() => validateVideoFile(mp4NoMdatPath, 'video/mp4'), /mdat/)
  }

  // 3) Agent query-video recovery clears stale error & errorCode (both wait=false and wait=true)
  {
    const recoverNode = await store.upsertNode({
      id: store.createNodeId('vid'),
      kind: 'video',
      status: 'failed',
      prompt: 'recover me',
      model: 'bytedance/doubao-seedance-2.5-flash',
      params: {},
      taskId: 'job-recover',
      error: 'previous download failed',
      errorCode: 'VIDEO_DOWNLOAD_FAILED',
      pendingHostPlanId: 'stale-plan',
      missingHostLocalPaths: ['stale.png'],
      source: 'canvas',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })

    // wait=false
    videoJobMode = 'queued-to-completed'
    videoJobPollIndex = 2
    videoContentMode = 'redirect-valid'
    await queryVidTool.execute({ taskId: 'job-recover', wait: false }, mockExec)
    const afterFalse = store.getNode(recoverNode.id)
    assert.equal(afterFalse.status, 'completed')
    assert.equal(afterFalse.error, undefined)
    assert.equal(afterFalse.errorCode, undefined)
    assert.equal(afterFalse.pendingHostPlanId, undefined)
    assert.equal(afterFalse.missingHostLocalPaths, undefined)

    // wait=true
    await store.patchNode(recoverNode.id, {
      status: 'failed',
      error: 'previous error 2',
      errorCode: 'VIDEO_DOWNLOAD_FAILED',
      pendingHostPlanId: 'stale-plan-2',
      missingHostLocalPaths: ['stale2.png'],
    })
    videoJobPollIndex = 0
    await queryVidTool.execute({ taskId: 'job-recover', wait: true }, mockExec)
    const afterTrue = store.getNode(recoverNode.id)
    assert.equal(afterTrue.status, 'completed')
    assert.equal(afterTrue.error, undefined)
    assert.equal(afterTrue.errorCode, undefined)
    assert.equal(afterTrue.pendingHostPlanId, undefined)
    assert.equal(afterTrue.missingHostLocalPaths, undefined)
  }

  // 4) Video retry-download encountering HTTP 503 preserves VIDEO_DOWNLOAD_FAILED & taskId
  {
    const retry503Node = await store.upsertNode({
      id: store.createNodeId('vid'),
      kind: 'video',
      status: 'failed',
      prompt: 'retry 503 test',
      model: 'bytedance/doubao-seedance-2.5-flash',
      params: {},
      taskId: 'job-503',
      error: 'initial html download error',
      errorCode: 'VIDEO_DOWNLOAD_FAILED',
      source: 'canvas',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const postVideosBefore = gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length
    videoJobMode = 'http-503'
    const retryRes = await callRoute('POST', `/nodes/${retry503Node.id}/retry-download`)
    assert.equal(retryRes.status, 202)
    const after503 = await waitNodeTerminal(retry503Node.id)
    assert.equal(after503.status, 'failed')
    assert.equal(after503.errorCode, 'VIDEO_DOWNLOAD_FAILED', '503 on retry-download MUST keep VIDEO_DOWNLOAD_FAILED')
    assert.equal(after503.taskId, 'job-503')
    assert.equal(
      gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length,
      postVideosBefore,
      'Retry-download must NEVER create a new video task',
    )

    // Subsequent retry after gateway recovers -> completes cleanly with 0 new POST /videos
    videoJobMode = 'queued-to-completed'
    videoJobPollIndex = 2
    videoContentMode = 'redirect-valid'
    const retryOk = await callRoute('POST', `/nodes/${retry503Node.id}/retry-download`)
    assert.equal(retryOk.status, 202)
    const afterOk = await waitNodeTerminal(retry503Node.id)
    assert.equal(afterOk.status, 'completed')
    assert.equal(afterOk.error, undefined)
    assert.equal(afterOk.errorCode, undefined)
    assert.equal(
      gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length,
      postVideosBefore,
    )
  }

  // 5) Initial video submit -> queued -> first poll 503 sets VIDEO_POLL_FAILED (NOT VIDEO_DOWNLOAD_FAILED)
  //    and recovers cleanly via /retry-download with 0 new POST /videos!
  {
    const vidDraft = (await callRoute('POST', '/nodes/draft', {
      kind: 'video',
      model: 'bytedance/doubao-seedance-2.5-flash',
      prompt: 'first poll 503 test',
      params: { seconds: 4, resolution: '480p' },
    })).json().node
    const postBefore = gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length
    const contentBefore = gatewayCalls.filter(c => c.path.endsWith('/content')).length
    videoJobMode = 'http-503'
    await callRoute('POST', `/nodes/${vidDraft.id}/run`, {
      model: vidDraft.model,
      prompt: vidDraft.prompt,
      params: vidDraft.params,
    })
    const afterFirstPoll503 = await waitNodeTerminal(vidDraft.id)
    assert.equal(afterFirstPoll503.status, 'failed')
    assert.equal(afterFirstPoll503.errorCode, 'VIDEO_POLL_FAILED', 'First poll 503 must NOT claim VIDEO_DOWNLOAD_FAILED')
    assert.equal(afterFirstPoll503.taskId, 'job-1')
    assert.equal(gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length, postBefore + 1)
    assert.equal(gatewayCalls.filter(c => c.path.endsWith('/content')).length, contentBefore)

    // Retry while still 503 -> remains VIDEO_POLL_FAILED (never upgrades to VIDEO_DOWNLOAD_FAILED)
    await callRoute('POST', `/nodes/${vidDraft.id}/retry-download`)
    const afterSecondPoll503 = await waitNodeTerminal(vidDraft.id)
    assert.equal(afterSecondPoll503.status, 'failed')
    assert.equal(afterSecondPoll503.errorCode, 'VIDEO_POLL_FAILED')
    assert.equal(gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length, postBefore + 1)

    // Retry once gateway recovers -> completes cleanly with 0 new POST /videos
    videoJobMode = 'queued-to-completed'
    videoJobPollIndex = 2
    videoContentMode = 'redirect-valid'
    await callRoute('POST', `/nodes/${vidDraft.id}/retry-download`)
    const recovered = await waitNodeTerminal(vidDraft.id)
    assert.equal(recovered.status, 'completed')
    assert.equal(recovered.error, undefined)
    assert.equal(recovered.errorCode, undefined)
    assert.equal(gatewayCalls.filter(c => c.method === 'POST' && c.path === '/videos').length, postBefore + 1)
  }

  // 6) tmpfiles.org signed download URL extractor (real 2026 token URL + strict cross-site/missing rejection)
  {
    const viewerUrl = 'https://tmpfiles.org/w4AICzyfLLSO/probe.png'
    const absHtml = '<a href="https://tmpfiles.org/dl/1797247588.5a4d8b780f9aa464/w4AICzyfLLSO/probe.png">dl</a>'
    assert.equal(
      extractTmpfilesSignedDownloadUrl(absHtml, viewerUrl),
      'https://tmpfiles.org/dl/1797247588.5a4d8b780f9aa464/w4AICzyfLLSO/probe.png',
    )
    const relHtml = '<a href="/dl/1797247588.reltoken99/w4AICzyfLLSO/probe.png">dl</a>'
    assert.equal(
      extractTmpfilesSignedDownloadUrl(relHtml, viewerUrl),
      'https://tmpfiles.org/dl/1797247588.reltoken99/w4AICzyfLLSO/probe.png',
    )
    const evilHtml = '<a href="https://evil.example/dl/1797247588.sig/w4AICzyfLLSO/probe.png">dl</a>'
    assert.throws(() => extractTmpfilesSignedDownloadUrl(evilHtml, viewerUrl), /签名直链/)
    assert.throws(() => extractTmpfilesSignedDownloadUrl('<html>no link</html>', viewerUrl), /签名直链/)
  }

  // =========================================================================
  // D-01, D-02, D-03 REGRESSION SUITE:
  // D-01: Provider switch omitting uploadMode preserves data-uri-only / always-host without inheriting secrets
  // D-02: Reverse-order @ mention numbering, repeated picks, deletion renumbering, @图1 vs @图10 boundary
  // D-03: In-place edge:upsert order preservation & video role change order consistency
  // =========================================================================
  {
    const hostTool = createConfigureImageHostTool(fakeCtx, fastConfig, store)

    // D-01a: free-temp(data-uri-only) -> oss/cos/s3/none/free-temp omitting uploadMode preserves data-uri-only & 0 uploads!
    await hostTool.execute({ action: 'configure', provider: 'free-temp', uploadMode: 'data-uri-only' }, mockExec)
    const ossSwitched = await hostTool.execute(
      {
        action: 'configure',
        provider: 'oss',
        bucket: 'test-bucket',
        region: 'cn-hangzhou',
        accessKeyId: 'TESTAKID',
        secretToken: 'offline-test-secret',
      },
      mockExec,
    )
    assert.equal(ossSwitched.provider, 'oss')
    assert.equal(ossSwitched.uploadMode, 'data-uri-only', 'Switching to OSS omitting uploadMode MUST keep data-uri-only')
    assert.equal(ossSwitched.configured, true)

    // Verify 5 MiB file under data-uri-only triggers 0 OSS PUTs
    const { prepareImageEditGroup } = await import(join(ROOT, 'dist/reference-contract.js'))
    const ossPutCountBefore = ossStore.size
    const prepInline = await prepareImageEditGroup({
      ctx: fakeCtx,
      baseConfig: fastConfig.imageHost,
      workspaceDir,
      model: 'alibaba/qwen-image-2.0',
      sourceInputs: [bigB],
    })
    assert.ok(prepInline.sources[0].value.startsWith('data:'), '5 MiB file MUST stay inline under data-uri-only')
    assert.equal(ossStore.size, ossPutCountBefore, 'data-uri-only MUST perform 0 OSS PUTs')

    // D-01b: Switching OSS -> COS omitting secretToken & uploadMode preserves data-uri-only and does NOT inherit OSS secret/bucket
    const cosSwitched = await hostTool.execute(
      { action: 'configure', provider: 'cos', bucket: 'demo-1250000000', region: 'ap-guangzhou', accessKeyId: 'COSAK' },
      mockExec,
    )
    assert.equal(cosSwitched.provider, 'cos')
    assert.equal(cosSwitched.uploadMode, 'data-uri-only')
    assert.equal(cosSwitched.hasSecret, false, 'Switching provider MUST NOT inherit old provider secret')
    assert.equal(cosSwitched.configured, false)

    // D-01c: Explicit uploadMode override ('always-host') works and persists when switching to 'none' or 'free-temp'
    const alwaysHostOss = await hostTool.execute(
      {
        action: 'configure',
        provider: 'oss',
        uploadMode: 'always-host',
        bucket: 'test-bucket',
        region: 'cn-hangzhou',
        accessKeyId: 'TESTAKID',
        secretToken: 'offline-test-secret',
      },
      mockExec,
    )
    assert.equal(alwaysHostOss.uploadMode, 'always-host')
    const noneKeepAlways = await hostTool.execute({ action: 'configure', provider: 'none' }, mockExec)
    assert.equal(noneKeepAlways.uploadMode, 'always-host')
    const freeKeepAlways = await hostTool.execute({ action: 'configure', provider: 'free-temp' }, mockExec)
    assert.equal(freeKeepAlways.uploadMode, 'always-host')

    // D-02 & D-03 static + functional checks on PromptDock.tsx & App.tsx
    const dockSrc = await readFile(join(ROOT, 'client/studio/dock/PromptDock.tsx'), 'utf8')
    assert.ok(dockSrc.includes('const nextUnwiredNum = connectedRefs.length + 1'), 'D-02: unwired candidates must use connectedRefs.length + 1')
    assert.ok(dockSrc.includes('(?!\\\\d)'), 'D-02: mention highlight regex must distinguish @图1 vs @图10')

    const appSrc = await readFile(join(ROOT, 'client/studio/App.tsx'), 'utf8')
    assert.ok(appSrc.includes('setEdgeRecords(prev => upsertEdgeInPlace(prev, ev.edge))'), 'D-03: edge:upsert must update in-place')
    assert.ok(appSrc.includes('setRfEdges(prev => upsertEdgeInPlace(prev, toFlowEdge(ev.edge)))'), 'D-03: rfEdges must update in-place')

    // Verify backend video role swap order (B -> reference_image, then A -> reference_image) keeps [A, B]
    const vidSrcA = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'A.png',
      model: 'local-upload',
      params: {},
      filePaths: [tinyPngPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 0 },
      createdAt: Date.now(),
    })
    const vidSrcB = await store.upsertNode({
      id: store.createNodeId('img'),
      kind: 'image',
      status: 'completed',
      prompt: 'B.png',
      model: 'local-upload',
      params: {},
      filePaths: [refImgPath],
      selectedIndex: 0,
      source: 'upload',
      position: { x: 0, y: 100 },
      createdAt: Date.now(),
    })
    const vidDraft = (await callRoute('POST', '/nodes/draft', {
      kind: 'video',
      model: 'bytedance/doubao-seedance-2.5-flash',
      prompt: '',
      params: {},
      connectFrom: [
        { sourceNodeId: vidSrcA.id, role: 'first_frame' },
        { sourceNodeId: vidSrcB.id, role: 'last_frame' },
      ],
    })).json()
    await callRoute('PATCH', `/edges/${vidDraft.edges[1].id}`, { role: 'reference_image' })
    await callRoute('PATCH', `/edges/${vidDraft.edges[0].id}`, { role: 'reference_image' })
    const afterSwapEdges = store.getIncomingEdges(vidDraft.node.id)
    assert.deepEqual(
      afterSwapEdges.map(e => [e.source, e.role]),
      [
        [vidSrcA.id, 'reference_image'],
        [vidSrcB.id, 'reference_image'],
      ],
      'D-03: Store edge order must remain [A, B] after changing B then A to reference_image',
    )

    // GPT-Image edit payload must send `images: [{ image_url }]` WITHOUT `mime_type` (OpenAI rejects `images[0].mime_type`)
    {
      const prevCalls = gatewayCalls.length
      await client.editImage({
        prompt: '将图1 转为水彩风格参考图2',
        image: `data:image/png;base64,${VALID_PNG.toString('base64')}`,
        extraImages: [`data:image/jpeg;base64,${VALID_JPEG.toString('base64')}`],
        sourceMimeTypes: ['image/png', 'image/jpeg'],
        model: 'openai/gpt-image-2.6-sunburst',
        size: '1536x1024',
        extraParams: { quality: 'low', aspect_ratio: '3:2', watermark: false, response_format: 'b64_json' },
        workspaceDir,
      })
      assert.equal(gatewayCalls.length, prevCalls + 1)
      const gptReq = gatewayCalls.at(-1)
      assert.equal(gptReq.path, '/images/edits')
      assert.equal(gptReq.body.image, undefined)
      assert.equal(gptReq.body.images.length, 2)
      assert.deepEqual(Object.keys(gptReq.body.images[0]), ['image_url'])
      assert.deepEqual(Object.keys(gptReq.body.images[1]), ['image_url'])
      assert.equal(gptReq.body.quality, 'low')
      assert.equal(gptReq.body.size, '1536x1024')
      assert.equal(gptReq.body.aspect_ratio, undefined)
      assert.equal(gptReq.body.watermark, undefined)
      assert.equal(gptReq.body.response_format, undefined)

      // GPT-Image edit WITH mask must wrap mask as `{ image_url }` per OpenAI JSON schema
      const maskDataUri = `data:image/png;base64,${VALID_PNG.toString('base64')}`
      await client.editImage({
        prompt: 'localized mask edit',
        image: maskDataUri,
        mask: maskDataUri,
        model: 'openai/gpt-image-2.6-sunburst',
        size: '1024x1024',
        workspaceDir,
      })
      const gptMaskReq = gatewayCalls.at(-1)
      assert.deepEqual(gptMaskReq.body.mask, { image_url: maskDataUri })
      assert.deepEqual(Object.keys(gptMaskReq.body.images[0]), ['image_url'])
    }

    // Video submitVideoTask must NEVER let extraParams clobber clamped seconds / uppercased size / stripped seconds on edit!
    {
      const prev = gatewayCalls.length
      await client.submitVideoTask({
        prompt: 'h3 max clamp test',
        model: 'minimax/minimax-h3-max',
        size: '720p',
        seconds: 30,
        extraParams: { size: '720p', seconds: 30, ratio: '16:9' },
      })
      const h3Req = gatewayCalls[prev]
      assert.equal(h3Req.body.size, '768P', 'minimax-h3-max extraParams.size must not overwrite normalized 768P')
      assert.equal(h3Req.body.seconds, 15, 'minimax-h3-max extraParams.seconds must not overwrite clamped 15')
      assert.equal(h3Req.body.ratio, undefined)

      await client.submitVideoTask({
        prompt: 'seedance video edit omit seconds',
        model: 'bytedance/doubao-seedance-2.5-flash',
        seconds: 8,
        inputReference: 'https://cdn.example.com/clip.mp4',
        extraParams: { seconds: 8, omni_reference_task_type: 'edit' },
      })
      const sdEditReq = gatewayCalls[prev + 1]
      assert.equal(sdEditReq.body.seconds, undefined, 'Seedance video edit must strip seconds even if in extraParams')

      // Boundary P1: extraParams-only video params must still go through normalization/clamping
      await client.submitVideoTask({
        prompt: 'extra-only wan uppercase',
        model: 'alibaba/wan3.0-preview',
        extraParams: { size: '720p', seconds: 30, ratio: '16:9' },
      })
      assert.equal(gatewayCalls.at(-1).body.size, '720P')

      await client.submitVideoTask({
        prompt: 'extra-only seedance 2.0 clamp & ratio->pixel',
        model: 'bytedance/doubao-seedance-2.0',
        extraParams: { size: '720p', seconds: 30, ratio: '16:9' },
      })
      assert.equal(gatewayCalls.at(-1).body.seconds, 15)
      assert.equal(gatewayCalls.at(-1).body.size, '1280x720')
      assert.equal(gatewayCalls.at(-1).body.ratio, undefined)

      await client.submitVideoTask({
        prompt: 'extra-only seedance raw input_reference edit omits seconds',
        model: 'bytedance/doubao-seedance-2.5-flash',
        seconds: 8,
        extraParams: { input_reference: 'https://cdn.example.com/raw.mp4', seconds: 8, omni_reference_task_type: 'edit' },
      })
      assert.equal(gatewayCalls.at(-1).body.input_reference, 'https://cdn.example.com/raw.mp4')
      assert.equal(gatewayCalls.at(-1).body.seconds, undefined)

      await client.submitVideoTask({
        prompt: 'top-level inputReference beats conflicting extraParams.input_reference',
        model: 'bytedance/doubao-seedance-2.5-flash',
        inputReference: 'https://cdn.example.com/primary.mp4',
        seconds: 8,
        extraParams: { input_reference: 'https://cdn.example.com/hijack.mp4', seconds: 8, omni_reference_task_type: 'edit' },
      })
      assert.equal(gatewayCalls.at(-1).body.input_reference, 'https://cdn.example.com/primary.mp4')
      assert.equal(gatewayCalls.at(-1).body.seconds, undefined)

      // Boundary P1: editImage must NOT allow extraParams.images/mask/image to overwrite structured asset fields
      const pngUri = `data:image/png;base64,${VALID_PNG.toString('base64')}`
      await client.editImage({
        prompt: 'collision guard gpt-image',
        image: pngUri,
        mask: pngUri,
        model: 'openai/gpt-image-2.6-sunburst',
        size: '1536x1024',
        extraParams: {
          images: [{ image_url: 'https://cdn.example.com/evil.jpg', mime_type: 'image/jpeg' }],
          mask: 'https://cdn.example.com/evil-mask.png',
        },
        workspaceDir,
      })
      assert.deepEqual(gatewayCalls.at(-1).body.images, [{ image_url: pngUri }])
      assert.deepEqual(gatewayCalls.at(-1).body.mask, { image_url: pngUri })

      await client.editImage({
        prompt: 'collision guard nano-banana-3',
        image: pngUri,
        mask: pngUri,
        model: 'google/gemini-nano-banana-3',
        size: '1K',
        extraParams: { mask: 'https://cdn.example.com/evil-mask.png' },
        workspaceDir,
      })
      assert.equal(gatewayCalls.at(-1).body.image, pngUri)
      assert.equal(gatewayCalls.at(-1).body.mask, pngUri)

      // Boundary P2: generateImage must NEVER leak edit-only `mask`/`image`/`images` from extraParams
      await client.generateImage({
        prompt: 't2i no mask leak',
        model: 'openai/gpt-image-2.6-sunburst',
        size: '1536x1024',
        extraParams: { mask: 'https://cdn.example.com/evil-mask.png', image: pngUri },
        workspaceDir,
      })
      assert.equal('mask' in gatewayCalls.at(-1).body, false)
      assert.equal('image' in gatewayCalls.at(-1).body, false)
      assert.equal('images' in gatewayCalls.at(-1).body, false)

      // Default models + cordis.patch.yml sync + HappyWan 720P default + A/C tool prompt guidance & result render
      assert.equal(DEFAULT_CONFIG.defaultImageModel, 'bytedance/doubao-seedream-5.5')
      assert.equal(DEFAULT_CONFIG.defaultEditModel, 'bytedance/doubao-seedream-5.5')
      assert.equal(DEFAULT_CONFIG.defaultVideoModel, 'qwen/happywan')

      const YAML = await import('yaml')
      const bundlePatchRaw = await readFile(join(ROOT, 'cordis.patch.yml'), 'utf8')
      const bundlePatch = YAML.parse(bundlePatchRaw)
      const patchCfg = bundlePatch?.[0]?.insert?.[0]?.config
      assert.equal(patchCfg?.defaultImageModel, DEFAULT_CONFIG.defaultImageModel, 'cordis.patch.yml defaultImageModel must match DEFAULT_CONFIG')
      assert.equal(patchCfg?.defaultEditModel, DEFAULT_CONFIG.defaultEditModel, 'cordis.patch.yml defaultEditModel must match DEFAULT_CONFIG')
      assert.equal(patchCfg?.defaultVideoModel, DEFAULT_CONFIG.defaultVideoModel, 'cordis.patch.yml defaultVideoModel must match DEFAULT_CONFIG')

      await client.submitVideoTask({
        prompt: 'happywan default 720P check',
      })
      assert.equal(gatewayCalls.at(-1).body.model, 'qwen/happywan')
      assert.equal(gatewayCalls.at(-1).body.size, '720P', 'HappyWan must default to 720P when size omitted')

      await client.submitVideoTask({
        prompt: 'happywan explicit 1080p preserved',
        model: 'qwen/happywan',
        size: '1080p',
      })
      assert.equal(gatewayCalls.at(-1).body.size, '1080P')

      const { createGenerateImageTool } = await import(join(ROOT, 'dist/tools/generate-image.js'))
      const { createEditImageTool } = await import(join(ROOT, 'dist/tools/edit-image.js'))
      const { createGenerateVideoTool } = await import(join(ROOT, 'dist/tools/generate-video.js'))
      const { createListMediaModelsTool } = await import(join(ROOT, 'dist/tools/list-models.js'))
      const tImg = createGenerateImageTool(fakeCtx, DEFAULT_CONFIG)
      const tEdit = createEditImageTool(fakeCtx, DEFAULT_CONFIG)
      const tVid = createGenerateVideoTool(fakeCtx, DEFAULT_CONFIG)
      const tList = createListMediaModelsTool(fakeCtx, DEFAULT_CONFIG)
      for (const t of [tImg, tEdit, tVid]) {
        assert.ok(t.description.includes('[User Confirmation Policy]'), `${t.name} must include pre-call confirmation policy`)
        assert.ok(t.description.includes('FIRST call lyrouter_list_media_models'), `${t.name} must require calling lyrouter_list_media_models first`)
        assert.ok(t.description.includes('COMPLETE list'), `${t.name} must require printing full model list in message text`)
        assert.ok(t.description.includes('LYRouter Studio'), `${t.name} must mention LYRouter Studio canvas`)
      }

      const listed = await tList.execute({ category: 'image' }, { signal: new AbortController().signal })
      const seedreamItem = listed.models.find(m => m.id === 'bytedance/doubao-seedream-5.5')
      assert.ok(seedreamItem, 'list-models must return bytedance/doubao-seedream-5.5')
      assert.deepEqual(seedreamItem.defaultForCategories, ['文生图', '改图'])
      assert.ok(Array.isArray(seedreamItem.ratios) && seedreamItem.ratios.includes('16:9'))
      assert.ok(Array.isArray(seedreamItem.tiers) && seedreamItem.tiers.includes('2K'))
      const flareItem = listed.models.find(m => m.id === 'openai/gpt-image-2.6-flare')
      assert.ok(flareItem?.primaryOptionsSummary?.includes('quality:'))
      const listRendered = tList.output.render({ category: 'image' }, listed)[0].text
      assert.ok(listRendered.includes('⭐[默认:文生图/改图]'))
      assert.ok(listRendered.includes('先在普通对话正文里完整列出上方全部可用模型'))

      const imgRenderDefault = tImg.output.render(
        { prompt: 'a cat' },
        { filePaths: ['/tmp/cat.png'], model: 'bytedance/doubao-seedream-5.5', elapsedMs: 3200, credentialSource: 'LYROUTER_API_KEY' },
      )[0].text
      assert.ok(imgRenderDefault.includes('bytedance/doubao-seedream-5.5（默认）'))
      assert.ok(imgRenderDefault.includes('LYRouter Studio'))
      assert.ok(imgRenderDefault.includes('/tmp/cat.png'))

      // Regression: POST /nodes/:id/run MUST immediately return node.status === 'running' in HTTP 202
      // (so focusAndFrameSubmittedNode never reverts SSE 'running' back to 'draft' and unlocks duplicate submit!)
      const runStatusDraft = (await callRoute('POST', '/nodes/draft', {
        kind: 'image',
        model: 'openai/gpt-image-2.6-sunburst',
        prompt: 'cyberpunk tractor in rain',
        params: { size: '1024x1024' },
      })).json()
      assert.equal(runStatusDraft.node.status, 'draft')
      const runAccepted = await callRoute('POST', `/nodes/${runStatusDraft.node.id}/run`, {
        prompt: 'cyberpunk tractor in rain',
        model: 'openai/gpt-image-2.6-sunburst',
        params: { size: '1024x1024' },
      })
      assert.equal(runAccepted.status, 202)
      assert.equal(
        runAccepted.json().node.status,
        'running',
        'POST /nodes/:id/run 202 response must immediately carry status="running" to prevent SSE clobbering',
      )

      const editRenderExplicit = tEdit.output.render(
        { prompt: 'watercolor', imagePath: '/tmp/a.png', extraImagePaths: ['/tmp/b.png'], maskPath: '/tmp/m.png', model: 'google/gemini-nano-banana-3', size: '2K', aspectRatio: '16:9' },
        { filePaths: ['/tmp/out.png'], model: 'google/gemini-nano-banana-3', elapsedMs: 5100, credentialSource: 'LYROUTER_API_KEY' },
      )[0].text
      assert.ok(editRenderExplicit.includes('参考图: 2 张 + 蒙版'))
      assert.ok(editRenderExplicit.includes('16:9 · 2K'))

      const vidRenderDefault = tVid.output.render(
        { prompt: 'ocean waves' },
        { taskId: 'vid_1', status: 'completed', model: 'qwen/happywan', filePath: '/tmp/v.mp4', byteSize: 2 * 1024 * 1024, elapsedMs: 12000, credentialSource: 'LYROUTER_API_KEY' },
      )[0].text
      assert.ok(vidRenderDefault.includes('qwen/happywan（默认）'))
      assert.ok(vidRenderDefault.includes('分辨率: 720P（默认）'))
      assert.ok(vidRenderDefault.includes('/tmp/v.mp4'))
    }
  }

  console.log('ALL_CONTRACT_TESTS_PASSED')
} finally {
  globalThis.fetch = originalFetch
  process.env.HOME = prevHome
  process.env.DSH_HOME = prevDshHome
  await rm(tempRoot, { recursive: true, force: true })
}
