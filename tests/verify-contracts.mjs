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
const { saveImageHostConfig, testImageHostConnectivity } = await import(
  join(ROOT, 'dist/image-host.js'),
)
const { signOssV4HeaderRequest, signOssV4PresignedGetUrl } = await import(
  join(ROOT, 'dist/image-host/providers/oss.js'),
)
const { resolveModelDimensionConfig } = await import(join(ROOT, 'dist/param-profiles.js'))
const { createStudioRequestHandler } = await import(join(ROOT, 'dist/server/routes.js'))
const { validateImageBuffer, validateVideoFile } = await import(join(ROOT, 'dist/storage.js'))
const { createCanvasActionTool } = await import(join(ROOT, 'dist/tools/canvas-action.js'))
const { createConfigureImageHostTool } = await import(join(ROOT, 'dist/tools/configure-image-host.js'))
const { createEditImageTool } = await import(join(ROOT, 'dist/tools/edit-image.js'))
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
let releasedObservations = 0
const chatA = join(tempRoot, '会话 A')
const chatB = join(tempRoot, '会话 B')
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
    if (name === 'sessions') return { get: id => id === 'chat-A' ? { header:{ cwd: workspaceDir } } : undefined }
    if (name === 'sessionQuery') return { observeSession: async id => id === 'chat-B' ? {
      header: {cwd: workspaceDir}, projections: { values: { workingDirectory: chatB } },
      [Symbol.dispose]() { releasedObservations++ },
    } : undefined }
    if (name === 'workingDirectory') {
      return {
        defaultDirectory: workspaceDir,
        get: () => chatA,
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
const officialAssets = new Map()
let officialUploads = []
let assetSerial = 0
let assetUploadHook
let assetRejectAt
let imageSubmitError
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

  // Official asset API. Every request remains inside this mock.
  if (url === 'https://assets.lyrouter.com/v1/assets/presign') {
    assert.equal(headers.authorization, 'Bearer sk-test-offline-only')
    assert.equal(init.redirect, 'error')
    assert.ok(headers['idempotency-key'])
    const spec = JSON.parse(init.body)
    assert.ok(!spec.filename.includes('/'))
    const id = 'asset_' + (++assetSerial).toString(16).padStart(32, '0')
    officialAssets.set(id, spec)
    return Response.json({ id, status: 'pending', upload: { method: 'POST', url: 'https://storage.lyrouter.com/', fields: { key: id, 'Content-Type': spec.content_type }, expires_at: new Date(Date.now()+60000).toISOString() }, complete_by: new Date(Date.now()+120000).toISOString() })
  }
  if (url === 'https://storage.lyrouter.com/' && method === 'POST') {
    assert.equal(headers.authorization, undefined)
    assert.equal(headers.cookie, undefined)
    assert.equal(init.redirect, 'manual')
    assert.equal([...init.body.keys()].at(-1), 'file')
    if (assetRejectAt === officialUploads.length + 1) return new Response(null,{status:500})
    const id = init.body.get('key'), spec = officialAssets.get(id)
    const file = init.body.get('file')
    assert.equal(file.type, spec.content_type)
    spec.bytes = Buffer.from(await file.arrayBuffer())
    assert.equal(spec.bytes.length, spec.size)
    officialUploads.push(id)
    await assetUploadHook?.()
    return new Response(null, { status: 204 })
  }
  if (url.startsWith('https://assets.lyrouter.com/v1/assets/') && url.endsWith('/complete')) {
    assert.equal(headers.authorization, 'Bearer sk-test-offline-only')
    assert.equal(init.body, undefined)
    const id = url.split('/').at(-2), spec = officialAssets.get(id)
    return Response.json({ id, status: 'ready', type: spec.content_type.split('/')[0], content_type: spec.content_type, size: spec.size, url: `https://storage.lyrouter.com/ready/${spec.filename}?signature=${id}`, download_expires_at: new Date(Date.now()+3600000).toISOString(), expires_at: new Date(Date.now()+7200000).toISOString() })
  }
  if (url.startsWith('https://storage.lyrouter.com/ready/')) {
    assert.equal(headers.authorization, undefined)
    const spec = officialAssets.get(new URL(url).searchParams.get('signature'))
    return new Response(spec.bytes, { headers: { 'Content-Type': spec.content_type } })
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
      if (imageSubmitError) { const failure=imageSubmitError; imageSubmitError=undefined; return Response.json({error:{code:failure.code,message:failure.message}},{status:failure.status}) }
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
// Match the desktop's shared board when the simulated chat workspace changes.
const store = new CanvasStore(workspaceDir, 'outputs/lyrouter', {
  globalBoardPath: join(process.env.DSH_HOME, 'lyrouter-board.json'),
})
await store.ensureLoaded()
const handler = createStudioRequestHandler(fakeCtx, fastConfig, store)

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
  // 0.2.2 shared whole-image-group decisions and task guards.
  const { prepareImageEditGroup, prepareVideoReferences } = await import(join(ROOT, 'dist/reference-contract.js'))
  const sized = async (name, size, fill) => {
    const path = join(workspaceDir, name)
    const bytes = Buffer.alloc(size, fill)
    VALID_PNG.copy(bytes)
    await writeFile(path, bytes)
    return path
  }
  const smallA = await sized('2m.png', 2*1024*1024, 1)
  const bigB = await sized('5m.png', 5*1024*1024, 2)
  const six = await sized('6m.png', 6*1024*1024, 3)
  const sixMinus = await sized('6m-minus.png', 6*1024*1024-1, 4)
  const sixPlus = await sized('6m-plus.png', 6*1024*1024+1, 5)
  const seven = await sized('7m.png', 7*1024*1024, 6)
  await saveImageHostConfig(fakeCtx, { provider: 'lyrouter-assets', uploadMode: 'auto' })
  // UX-15. One quota-bearing synthetic upload per manual official probe, even
  // when generation is configured for direct submission. No user media or URL.
  officialUploads = []
  const officialProbe = await testImageHostConnectivity({
    ctx: fakeCtx, baseConfig: fastConfig.imageHost,
    draftPatch: { provider: 'lyrouter-assets', uploadMode: 'data-uri-only' },
  })
  assert.equal(officialProbe.ok, true)
  assert.ok(officialProbe.upload.ok && officialProbe.read.ok && officialProbe.verify.ok)
  assert.equal(officialUploads.length, 1)
  const testImage = officialAssets.get(officialUploads[0])
  assert.equal(testImage.content_type, 'image/png')
  assert.equal(testImage.bytes.readUInt32BE(16), 1)
  assert.equal(testImage.bytes.readUInt32BE(20), 1)
  assert.doesNotMatch(JSON.stringify(officialProbe), /signature=|storage\.lyrouter\.com|sk-test-/)
  const prepare = sourceInputs => prepareImageEditGroup({ ctx: fakeCtx, baseConfig: fastConfig.imageHost, workspaceDir, model: 'alibaba/qwen-image-2.0', sourceInputs })
  for (const [inputs, uploadCount] of [[[smallA,bigB],0], [[bigB,smallA],0], [[six,sixMinus],0], [[six,six],0], [[six,sixPlus],2], [[seven,seven],1]]) {
    officialUploads = []
    const group = await prepare(inputs)
    assert.equal(officialUploads.length, uploadCount)
    assert.equal(group.sources.length, inputs.length)
    assert.ok(group.sources.every(item => item.isPublicUrl === Boolean(uploadCount)))
  }
  assert.ok((await prepare([six])).sources.every(item=>!item.isPublicUrl))
  const four = await Promise.all([0,1,2,3].map(index=>sized(`3.25m-${index}.png`,3.25*1024*1024,100+index)))
  officialUploads=[]
  const fourGroup=await prepareImageEditGroup({ctx:fakeCtx,baseConfig:fastConfig.imageHost,workspaceDir,model:'google/gemini-nano-banana-3',sourceInputs:four})
  assert.equal(officialUploads.length,4)
  assert.ok(fourGroup.sources.every(item=>item.isPublicUrl))
  officialUploads=[]
  const inlineOnly=await prepareImageEditGroup({ctx:fakeCtx,baseConfig:fastConfig.imageHost,workspaceDir,model:'google/gemini-3.1-flash-image',sourceInputs:[seven,six]})
  assert.ok(inlineOnly.sources.every(item=>!item.isPublicUrl))
  assert.equal(officialUploads.length,0)
  await saveImageHostConfig(fakeCtx,{provider:'lyrouter-assets',uploadMode:'data-uri-only'})
  assert.ok((await prepare([seven,six])).sources.every(item=>!item.isPublicUrl))
  await assert.rejects(()=>prepare(['https://example.test/input.png',smallA]),/HTTPS/)
  assert.equal(officialUploads.length,0)
  await saveImageHostConfig(fakeCtx,{provider:'lyrouter-assets',uploadMode:'auto'})
  const data = 'data:image/png;base64,' + VALID_PNG.toString('base64')
  officialUploads = []
  const mixed = await prepare(['https://example.test/a.png?token=unchanged', smallA, data])
  assert.equal(mixed.sources[0].value, 'https://example.test/a.png?token=unchanged')
  assert.ok(mixed.sources.every(item => item.isPublicUrl))
  assert.equal(officialUploads.length, 2)
  const mask = await prepareImageEditGroup({ ctx: fakeCtx, baseConfig: fastConfig.imageHost, workspaceDir, model: 'google/gemini-nano-banana-3', sourceInputs: [seven,six], maskInput: data })
  assert.ok(mask.sources.every(item => item.isPublicUrl))
  assert.equal(mask.maskValue, data)
  const video = await prepareVideoReferences({ ctx: fakeCtx, baseConfig: fastConfig.imageHost, workspaceDir, model: 'bytedance/doubao-seedance-2.5', firstFrameInputs:[seven], lastFrameInputs:[six], referenceImageInputs:[],inputReferenceInputs:[] })
  assert.ok(video.firstFrame.isPublicUrl && video.lastFrame.isPublicUrl)
  const createSource = (id,path,y) => store.upsertNode({ id, kind:'image', status:'completed', prompt:id, model:'local-upload', params:{}, filePaths:[path], selectedIndex:0, source:'upload',position:{x:0,y},createdAt:Date.now() })
  const nodeA = await createSource('n_small_a', smallA,0)
  const nodeB = await createSource('n_big_b', bigB,100)
  const nodeC = await createSource('n_large_c',seven,200)
  const nodeD = await createSource('n_large_d',six,300)
  for (const [sources, hosted] of [[[nodeA,nodeB],false], [[nodeB,nodeA],false], [[nodeC,nodeD],true]]) {
    const draft = (await callRoute('POST','/nodes/draft',{ kind:'image', model:'alibaba/qwen-image-2.0',prompt:'group request',connectFrom:sources.map((source,index)=>({sourceNodeId:source.id,role:index?'edit_extra':'edit_source'}))})).json().node
    gatewayCalls.length=0
    officialUploads=[]
    const duplicate = await Promise.all([callRoute('POST',`/nodes/${draft.id}/run`,{prompt:'group request'}),callRoute('POST',`/nodes/${draft.id}/run`,{prompt:'group request'})])
    assert.deepEqual(duplicate.map(result=>result.status).sort(),[202,409])
    const done=await waitNodeTerminal(draft.id)
    assert.equal(done.status,'completed', done.error)
    assert.equal(gatewayCalls.length,1)
    assert.ok(gatewayCalls[0].body.image.every(value=>value.startsWith(hosted?'https:':'data:')))
    assert.equal(officialUploads.length,hosted?2:0)
    assert.equal((await callRoute('POST',`/nodes/${draft.id}/host-decision`,{decision:'approve',planId:'old'})).status,410)
    assert.equal(store.getNode(draft.id).status,'completed')
  }
  const agentEdit = createEditImageTool(fakeCtx,fastConfig,store)
  for (const [paths,hosted] of [[[smallA,bigB],false], [[seven,six],true]]) {
    officialUploads=[]
    gatewayCalls.length=0
    await agentEdit.execute({ imagePath:paths[0],extraImagePaths:[paths[1]],model:'alibaba/qwen-image-2.0',prompt:'agent group' },{signal:undefined,agent:{}})
    assert.equal(gatewayCalls.length,1)
    assert.ok(gatewayCalls[0].body.image.every(value=>value.startsWith(hosted?'https:':'data:')))
    assert.equal(gatewayCalls[0].body.watermark,false)
    assert.equal(officialUploads.length,hosted?2:0)
  }
  // Retry one confirmed pre-acceptance payload rejection as an entire URL group.
  const agentArgs={imagePath:smallA,extraImagePaths:[bigB],model:'alibaba/qwen-image-2.0',prompt:'whole-group retry'}
  officialUploads=[];gatewayCalls.length=0
  imageSubmitError={status:413,code:'request_body_too_large',message:'Request payload too large'}
  await agentEdit.execute(agentArgs,{signal:undefined,agent:{}})
  assert.equal(gatewayCalls.length,2)
  assert.ok(gatewayCalls[0].body.image.every(value=>value.startsWith('data:')))
  assert.ok(gatewayCalls[1].body.image.every(value=>value.startsWith('https:')))
  assert.equal(officialUploads.length,2)
  officialUploads=[];gatewayCalls.length=0
  imageSubmitError={status:503,code:'service_unavailable',message:'Temporary service failure'}
  await assert.rejects(()=>agentEdit.execute(agentArgs,{signal:undefined,agent:{}}))
  assert.equal(gatewayCalls.length,1)
  assert.equal(officialUploads.length,0)
  officialUploads=[];gatewayCalls.length=0;assetRejectAt=2
  try {
    await assert.rejects(()=>agentEdit.execute({...agentArgs,imagePath:seven,extraImagePaths:[six]},{signal:undefined,agent:{}}),/已完成 1\/2/)
    assert.equal(gatewayCalls.length,0)
    assert.equal(officialUploads.length,1)
  } finally { assetRejectAt=undefined }
  officialUploads=[];gatewayCalls.length=0
  const agentVideo=createGenerateVideoTool(fakeCtx,fastConfig,store)
  await agentVideo.execute({prompt:'agent first and last frame',model:'bytedance/doubao-seedance-2.5-flash',firstFramePath:seven,lastFramePath:six,wait:false},{signal:undefined,agent:{}})
  assert.equal(officialUploads.length,2)
  const videoPost=gatewayCalls.find(call=>call.path==='/videos')
  assert.ok(videoPost.body.first_frame.startsWith('https:')&&videoPost.body.last_frame.startsWith('https:'))
  assert.equal(videoPost.body.watermark,false)
  // All files must be preflighted before the first upload.
  const bad = join(workspaceDir,'bad.png')
  await writeFile(bad, 'invalid')
  officialUploads=[]
  await assert.rejects(()=>prepare([seven,bad]),/图片|素材/)
  assert.equal(officialUploads.length,0)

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
  const retryRes = await callRoute('POST', `/nodes/${vidDraft.node.id}/retry-download`, {}, { 'x-lyrouter-session': 'chat-B' })
  assert.equal(retryRes.status, 202)
  await new Promise(r => setTimeout(r, 180))
  const recoveredNode = store.getNode(vidDraft.node.id)
  assert.equal(recoveredNode.status, 'completed')
  assert.ok(recoveredNode.filePath && recoveredNode.filePath.endsWith('.mp4'))
  assert.equal(dirname(recoveredNode.filePath),join(chatB,'outputs/lyrouter'))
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

  // A retained right tab must never follow another session's latest Agent request.
  {
    const a = { 'x-lyrouter-session': 'chat-A' }
    const b = { 'x-lyrouter-session': 'chat-B' }
    const out = dir => join(dir, 'outputs/lyrouter')
    const pathFor = async headers => (await callRoute('GET', '/storage', undefined, headers)).json().effectiveDir
    const before = releasedObservations
    assert.deepEqual(await Promise.all([pathFor(a), pathFor(b)]), [out(chatA), out(chatB)])
    assert.equal(releasedObservations, before + 1)
    assert.equal(await pathFor({'x-lyrouter-session':'/tmp/not-a-session'}), out(workspaceDir))
    const submitted = (await callRoute('POST','/tasks/image',{prompt:'workspace',model:'google/gemini-3.1-flash-image'},a)).json()
    store.setWorkspaceDir(chatB)
    try {
      assert.equal(await pathFor({}),out(workspaceDir))
      const done = await waitNodeTerminal(submitted.node.id)
      assert.equal(done.status, 'completed', done.error)
      assert.equal(dirname(done.filePath),out(chatA))
      assert.equal(dirname(done.relativePath),join('outputs','lyrouter'))
      assert.deepEqual(await readFile(done.filePath), VALID_PNG)
      const body = {dataUri:'data:image/png;base64,' + VALID_PNG.toString('base64')}
      const imported = (await callRoute('POST','/upload',body,b)).json()
      assert.equal(dirname(imported.node.filePath),out(chatB))
      const fixed=join(tempRoot,'fixed')
      await callRoute('POST','/storage',{mode:'custom',customDir:fixed,separateByType:true},a)
      assert.equal(await pathFor(b),fixed)
      const frame = (await callRoute('POST','/upload',{...body,source:'frame-capture'},b)).json()
      assert.equal(dirname(frame.node.filePath),join(fixed,'images'))
      await callRoute('POST','/storage',{mode:'workspace',separateByType:false,customDir:''},a)
      const profile=join(process.env.DSH_HOME,'profiles','desktop')
      const { describeStorageStatus } = await import(join(ROOT,'dist/storage-config.js'))
      const fallback = await describeStorageStatus(profile,'outputs/lyrouter')
      assert.equal(fallback.workspaceFallback,true)
      assert.equal(fallback.effectiveDir,join(process.env.HOME,'Pictures','LYRouter'))
    } finally {
      store.setWorkspaceDir(workspaceDir)
    }
    console.log('Session workspace, generated image, video retry, local import, custom folders and fallback passed')
  }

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

  // Mutating the graph during a real upload must stop model submission.
  await saveImageHostConfig(fakeCtx, { provider:'lyrouter-assets', uploadMode:'always-host' })
  {
    const draft = (await callRoute('POST','/nodes/draft',{kind:'image',model:'alibaba/qwen-image-2.0',prompt:'race',connectFrom:[{sourceNodeId:nodeA.id,role:'edit_source'}]})).json()
    const before=gatewayCalls.length
    assetUploadHook=async()=>{await store.deleteEdge(draft.edges[0].id)}
    try {
      await callRoute('POST',`/nodes/${draft.node.id}/run`,{prompt:'race'})
      const terminal=await waitNodeTerminal(draft.node.id)
      assert.equal(terminal.status,'failed')
      assert.match(terminal.error,/参考素材或托管配置已变化/)
      assert.equal(gatewayCalls.length,before)
    } finally {assetUploadHook=undefined}
  }
  // Cancel while the first hosted file is in flight. No remaining upload or model POST.
  {
    const draft = (await callRoute('POST','/nodes/draft',{
      kind:'image',model:'alibaba/qwen-image-2.0',prompt:'cancel upload',
      connectFrom:[{sourceNodeId:nodeA.id,role:'edit_source'},{sourceNodeId:nodeB.id,role:'edit_extra'}],
    })).json().node
    officialUploads=[]
    const before=gatewayCalls.length
    assetUploadHook=async()=>{
      const cancel=await callRoute('POST',`/nodes/${draft.id}/cancel`)
      assert.equal(cancel.json().cancelled,true)
    }
    try {
      assert.equal((await callRoute('POST',`/nodes/${draft.id}/run`,{prompt:'cancel upload'})).status,202)
      const terminal=await waitNodeTerminal(draft.id)
      assert.equal(terminal.status,'failed')
      for(let i=0;i<50&&store.hasActiveTask(draft.id);i++) await new Promise(resolve=>setTimeout(resolve,10))
      assert.equal(store.hasActiveTask(draft.id),false)
      assert.equal(officialUploads.length,1)
      assert.equal(gatewayCalls.length,before)
    } finally {assetUploadHook=undefined}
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

  // =========================================================================
  // D-01, D-02, D-03 REGRESSION SUITE:
  // D-01: Provider switch omitting uploadMode preserves data-uri-only / always-host without inheriting secrets
  // D-02: Reverse-order @ mention numbering, repeated picks, deletion renumbering, @图1 vs @图10 boundary
  // D-03: In-place edge:upsert order preservation & video role change order consistency
  // =========================================================================
  {
    const hostTool = createConfigureImageHostTool(fakeCtx, fastConfig, store)

    // D-01a: free-temp(data-uri-only) -> oss/cos/s3/none/free-temp omitting uploadMode preserves data-uri-only & 0 uploads!
    await hostTool.execute({ action: 'configure', provider: 'lyrouter-assets', uploadMode: 'data-uri-only' }, mockExec)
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

    // D-01c: Explicit uploadMode override ('always-host') works and persists when switching to 'none' or 'lyrouter-assets'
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
    const freeKeepAlways = await hostTool.execute({ action: 'configure', provider: 'lyrouter-assets' }, mockExec)
    assert.equal(freeKeepAlways.uploadMode, 'always-host')

    // D-02 & D-03 static + functional checks on PromptDock.tsx & App.tsx
    const dockSrc = await readFile(join(ROOT, 'client/studio/dock/PromptDock.tsx'), 'utf8')
    assert.ok(dockSrc.includes("connectedRefs.filter(ref => ref.sourceNode.kind !== 'audio')"), 'D-02: visual numbering excludes audio')
    assert.ok(dockSrc.includes("const nextUnwiredNum = (asset.kind === 'audio' ? audioItems.length : visualRefs.length) + 1"),
      'D-02: unwired audio has its own sequence, images and videos share visual numbering')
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
      assert.equal(h3Req.body.ratio, '16:9')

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

      const beforeConflictingRefs = gatewayCalls.length
      const editWithClip = {
        prompt: 'reject conflicting structured and raw video, allow exact duplicate',
        model: 'bytedance/doubao-seedance-2.5-flash',
        inputReference: 'https://cdn.example.com/primary.mp4',
        seconds: 8,
      }
      const clipParams = input_reference => ({ input_reference, seconds: 8, omni_reference_task_type: 'edit' })
      await assert.rejects(client.submitVideoTask({
        ...editWithClip, extraParams: clipParams('https://cdn.example.com/hijack.mp4'),
      }), /input_reference/)
      assert.equal(gatewayCalls.length, beforeConflictingRefs)
      await client.submitVideoTask({ ...editWithClip, extraParams: clipParams(editWithClip.inputReference) })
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
      // A 202 leaves the worker running. Reload through the same board queue
      // so the last save finishes before teardown removes the workspace.
      const runId = runStatusDraft.node.id
      assert.equal((await waitNodeTerminal(runId)).status, 'completed')
      const reloaded = new CanvasStore(workspaceDir, 'outputs/lyrouter', {
        globalBoardPath: join(process.env.DSH_HOME, 'lyrouter-board.json'),
      })
      await reloaded.ensureLoaded()
      assert.equal(reloaded.getNode(runId)?.status, 'completed')

      const editRenderExplicit = tEdit.output.render(
        { prompt: 'watercolor', imagePath: '/tmp/a.png', extraImagePaths: ['/tmp/b.png'], maskPath: '/tmp/m.png', model: 'google/gemini-nano-banana-3', size: '2K', aspectRatio: '16:9' },
        { filePaths: ['/tmp/out.png'], model: 'google/gemini-nano-banana-3', elapsedMs: 5100, credentialSource: 'LYROUTER_API_KEY' },
      )[0].text
      assert.ok(editRenderExplicit.includes('参考图: 2 张 + 蒙版'))
      assert.ok(editRenderExplicit.includes('沿用底图尺寸'))
      assert.ok(!editRenderExplicit.includes('16:9'))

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
