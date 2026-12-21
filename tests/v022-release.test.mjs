import assert from 'node:assert/strict'
import test from 'node:test'
import { LyRouterClient, invalidateModelCatalog } from '../dist/client.js'
import { DEFAULT_CONFIG } from '../dist/config.js'

function mockCatalog(t, resolveModels) {
  invalidateModelCatalog()
  const original = globalThis.fetch
  const sent = []
  const reads = []
  globalThis.fetch = async (url, init) => {
    if (url !== 'https://api.lyrouter.com/v1/models' || init.method !== 'GET') {
      sent.push(url)
      throw Error('unexpected request')
    }
    reads.push(init.headers.Authorization)
    const id = await resolveModels(reads.length)
    return Response.json({ data: [{ id, output_modalities: ['image'] }] })
  }
  t.after(() => {
    globalThis.fetch = original
    invalidateModelCatalog()
    assert.deepEqual(sent, [])
  })
  return reads
}

function client(apiKey, beforeSubmit) {
  return new LyRouterClient({ apiKey, baseUrl: 'https://api.lyrouter.com/v1' }, DEFAULT_CONFIG, { beforeSubmit })
}

test('模型缓存只在同一凭证内复用，刷新后重新读取', async t => {
  const reads = mockCatalog(t, n => 'model-' + n)
  const get = async key => (await client(key).listMediaModels())[0].id
  assert.equal(await get('mock-a'), 'model-1')
  assert.equal(await get('mock-b'), 'model-2')
  assert.equal(await get('mock-a'), 'model-1')
  invalidateModelCatalog()
  assert.equal(await get('mock-a'), 'model-3')
  assert.deepEqual(reads, ['Bearer mock-a', 'Bearer mock-b', 'Bearer mock-a'])
})

test('切换凭证或刷新后，迟到的旧列表不能写回缓存', async t => {
  const pending = Promise.withResolvers()
  const reads = mockCatalog(t, n => n === 1 ? pending.promise : 'new')
  const api = client('mock-a')
  const first = api.listMediaModels()
  assert.equal(reads.length, 1)
  invalidateModelCatalog()
  assert.equal((await api.listMediaModels())[0].id, 'new')
  pending.resolve('old')
  await first
  assert.equal((await api.listMediaModels())[0].id, 'new')
  assert.equal(reads.length, 2)
})

test('生图、改图和视频的错误档位在提交前拦截，包括高级参数', async t => {
  mockCatalog(t, () => 'bytedance/doubao-seedream-5.5')
  let started = 0
  const api = client('mock', async () => { started++ })
  const image = { prompt: 'example', model: 'bytedance/doubao-seedream-5.5', size: '1080P' }
  const video = { prompt: 'example', model: 'qwen/happywan' }
  const unsupported = /不支持所选分辨率/
  await assert.rejects(api.generateImage(image), unsupported)
  await assert.rejects(api.editImage({ ...image, image: 'https://example.invalid/ref.png' }), unsupported)
  await assert.rejects(api.submitVideoTask({ ...video, size: '4K' }), unsupported)
  await assert.rejects(api.submitVideoTask({ ...video, extraParams: { size: '4K' } }), unsupported)
  assert.equal(started, 0)
})

test('合法像素值、新模型和合法视频档位仍进入提交步骤', async t => {
  mockCatalog(t, () => 'bytedance/doubao-seedream-5.5')
  const api = client('mock', async () => { throw Error('reached preflight') })
  await assert.rejects(api.generateImage({ prompt: 'example', model: 'bytedance/doubao-seedream-5.5', size: '2048x2048' }), /reached preflight/)
  await assert.rejects(api.submitVideoTask({ prompt: 'example', model: 'future/video', size: '4K' }), /reached preflight/)
  await assert.rejects(api.submitVideoTask({ prompt: 'example', model: 'qwen/happywan', size: '1080p' }), /reached preflight/)
})
