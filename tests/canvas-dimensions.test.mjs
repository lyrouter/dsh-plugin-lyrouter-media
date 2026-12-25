import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { CanvasStore } from '../dist/canvas-store.js'
import { describeDimensions, resolveDockDimensions, restoreDockParams } from '../dist/canvas-dimensions.js'
import { resolveModelDimensionConfig } from '../dist/param-profiles.js'
import { createEditImageTool } from '../dist/tools/edit-image.js'
import { createGenerateImageTool } from '../dist/tools/generate-image.js'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const gpt = 'openai/gpt-image-2.6-sunburst'
const gemini = 'google/gemini-3-pro-image'
const seedream = 'bytedance/doubao-seedream-5.5'
const mini = 'minimax/minimax-h3-image-highspeed'
const nano = 'google/gemini-nano-banana-3'
const qwen = 'qwen/qwen-image-3.0'
const secret = 'sk-test-offline-only'
const imageModel = id => ({
  id, api_types:['images_generations','images_edits'], input_modalities:['text','image'], output_modalities:['image'],
})
const oldCard = (id, model, params) => ({
  id, model, kind:'image', source:'agent', status:'completed', params, prompt:'海边',
  position:{ x:0,y:0 }, createdAt:1, aspectRatio:'9:16',
})

async function scenario(t, nodes = []) {
  const studio = await makeMockStudio({
    imageDelay:0, persistedBoard:{ nodes }, extraModels:[gpt, gemini, mini, qwen, nano].map(imageModel),
  })
  const { store, config, workspace, calls, root } = studio
  const file = join(root, 'dsh', 'lyrouter-board.json')
  t.after(() => {
    studio.close()
    assert.deepEqual(calls.blocked, [])
  })
  const ctx = { get(key) {
    if (key === 'credentials') return { resolve:async () => ({ value:secret }) }
    if (key === 'workingDirectory') return { defaultDirectory:workspace, get:() => workspace }
  }}
  const post = async (path, data, expectedStatus = 202) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method:'POST', url:'/api/lyrouter-media' + path, headers:{ 'content-type':'application/json' },
    })
    let code, body
    await studio.handler(req, { writeHead(status) { code = status }, end(chunk) { body = JSON.parse(String(chunk)) } })
    assert.equal(code, expectedStatus, JSON.stringify(body))
    if (code !== 202) return body
    return until(() => {
      const node = store.getNode(body.node.id)
      return ['completed','failed'].includes(node.status) && node
    })
  }
  const chat = async args => {
    const tool = (args.imagePath ? createEditImageTool : createGenerateImageTool)(ctx, config, store)
    const result = await tool.execute(args, { agent:{}, signal:new AbortController().signal })
    const summary = tool.output.render(args, result)[0].text
    assert.doesNotMatch(summary, /sk-test-offline-only|irrelevant|data:image|_uiRatio/)
    return { node:store.findNodeByFilePath(result.filePaths[0]), result, summary }
  }
  const reload = async () => {
    const reader = new CanvasStore(workspace, config.outputDir, { globalBoardPath:file })
    await reader.ensureLoaded()
    return reader
  }
  return { ...studio, file, chat, post, reload }
}

test('历史卡只读反查，保存其他节点不会迁移原始画幅或规格', async t => {
  const stale = { _uiRatio:'9:16', _uiTier:'hd', aspect_ratio:'9:16' }
  const nodes = [
    oldCard('portrait', gpt, { ...stale, size:'1024x1536' }),
    oldCard('custom', gpt, { ...stale, size:'1536*864' }),
    oldCard('legacy', gemini, { size:'1584x672', _uiRatio:'21:9', _uiTier:'1K' }),
    oldCard('manual', gemini, { size:'1584x672' }),
    oldCard('wide', seedream, { size:'1536x640' }),
    { ...oldCard('video', 'bytedance/doubao-seedance-2.0', { size:'720x1280' }), kind:'video', aspectRatio:'16:9' },
    { ...oldCard('draft', gpt, { size:'1536x864', customDraftOption:42 }), status:'draft' },
  ]
  const { file, store, seedImage, reload, post, calls } = await scenario(t, nodes)
  const expected = ['2:3','16:9','21:9','33:14','21:9','9:16','16:9']
  assert.deepEqual(store.getSnapshot().nodes.map(n => n.aspectRatio), expected)
  assert.equal(describeDimensions(store.getNode('portrait')), '2:3 · 1024x1536')
  await store.patchNode('portrait', { selectedIndex:0 })
  await seedImage('unrelated', { x:10,y:10 })
  const disk = JSON.parse(await readFile(file, 'utf8')).nodes
  for (const old of nodes) {
    const saved = disk.find(n => n.id === old.id)
    if (old.status === 'completed') assert.equal(saved.aspectRatio, old.aspectRatio)
    assert.deepEqual(saved.params, old.params)
  }
  const reader = await reload()
  assert.deepEqual(nodes.map(n => reader.getNode(n.id).aspectRatio), expected)
  const result = await post('/nodes/portrait/run', { extraParams:{ quality:'low' } })
  assert.equal(result.status, 'completed', result.error)
  assert.equal(calls.images[0].size, '1024x1536')
  assert.equal(result.params.aspect_ratio, undefined)
  assert.equal(result.aspectRatio, '2:3')
})

test('聊天生图及改图通过真实路由重做，卡片、回执和最终请求一致', async t => {
  const { chat, calls, post, seedImage, reload, file } = await scenario(t)
  const source = await seedImage('source', { x:50,y:0 })
  for (const [model, args, expected, ratio] of [
    [gpt, { size:'1024x1536' }, { size:'1024x1536' }, '2:3'],
    [gpt, { size:'1536×864' }, { size:'1536x864' }, '16:9'],
    [gpt, {}, {}, 'auto'],
    [gpt, { size:'auto' }, { size:'auto' }, 'auto'],
    [gemini, { size:'2K', aspectRatio:'21:9' }, { size:'2688x1152' }, '21:9'],
    [nano, { aspectRatio:'9:16' }, { aspect_ratio:'9:16' }, '9:16'],
    [mini, { size:'2720x1536' }, { size:'2720x1536' }, '85:48'],
    [mini, { size:'1k', aspectRatio:'9:16' }, { area:'1K', aspect_ratio:'9:16' }, '9:16'],
    [qwen, { size:'auto' }, {}, 'auto'],
  ]) {
    for (const editing of [false, true]) {
      const before = calls.images.length
      const common = { model, prompt:'海边' }
      const { node, result } = await chat({
        ...common, ...args, ...(editing && { imagePath:source.filePath }),
        extraParams:{ api_key:secret, irrelevant:true, _uiRatio:'4:3' },
      })
      const first = calls.images[before]
      assert.deepEqual(result.submittedParams, node.params)
      const saved = (await reload()).getNode(node.id)
      assert.equal(saved.aspectRatio, ratio, model)
      for (const key of ['size','aspect_ratio','area']) {
        assert.equal(first[key], expected[key], model + ' ' + key)
        assert.equal(saved.params[key], first[key])
      }
      const params = resolveDockDimensions(resolveModelDimensionConfig(model, false), restoreDockParams(saved))
      const copy = await post(editing ? '/tasks/edit' : '/tasks/image', {
        ...common, params, ...(editing && { parentNodeIds:[source.id] }),
      })
      assert.equal(copy.status, 'completed', copy.error)
      assert.equal(copy.aspectRatio, ratio)
      assert.deepEqual(copy.params, node.params)
      assert.deepEqual(calls.images[before + 1], first)
    }
  }
  assert.doesNotMatch(await readFile(file, 'utf8'), /sk-test-offline-only|irrelevant|data:image|_uiRatio/)
})

test('视频素材连线不会被旧的首帧角色误判成按图片比例生成', async t => {
  const model = 'bytedance/doubao-seedance-2.5'
  const video = id => ({ ...oldCard(id, model, { size:'720x1280' }), kind:'video' })
  const { store, reload } = await scenario(t, [video('source'), { ...video('draft'), status:'draft' }])
  await store.connectEdge({ source:'source', target:'draft', role:'first_frame' })
  for (const reader of [store, await reload()]) {
    assert.equal(reader.getNode('draft').aspectRatio, '9:16')
    assert.equal(reader.getNode('draft').dimensionSource, undefined)
  }
})

test('Flash 旧草稿从磁盘重开后按连线切换画幅，直接重跑不提交旧像素', async t => {
  const model = 'bytedance/doubao-seedance-2.6-flash'
  const params = { size:'960x720', aspect_ratio:'16:9', _uiRatio:'16:9', seconds:4, generate_audio:false }
  const draft = { ...oldCard('flash', model, params), kind:'video', status:'draft', source:'canvas' }
  const { store, seedImage, reload, post, calls } = await scenario(t, [draft])
  const source = await seedImage('portrait', { x:10,y:10 })
  const connect = () => store.connectEdge({ source:source.id, target:draft.id, role:'first_frame' })
  const edge = await connect()
  const check = async (ratio, mode) => {
    const reader = await reload()
    const saved = reader.getNode(draft.id)
    assert.deepEqual(saved.params, params)
    assert.equal(saved.aspectRatio, ratio)
    assert.equal(saved.dimensionSource, mode)
    if (mode) assert.equal(describeDimensions(saved), '跟随首帧 · 720p')
  }
  await check('adaptive', 'frame')
  await store.updateEdgeRole(edge.id, 'reference_image')
  await check('4:3')
  await store.deleteEdge(edge.id)
  await check('4:3')
  await connect()
  await check('adaptive', 'frame')
  const result = await post('/nodes/flash/run', {})
  assert.equal(result.status, 'completed', result.error)
  const { first_frame, ...wire } = calls.videos[0]
  assert.match(first_frame, /^data:image\/png/)
  assert.deepEqual(wire, { model, prompt:draft.prompt, size:'720p', seconds:4, watermark:false, generate_audio:false })
  const saved = (await reload()).getNode(draft.id)
  assert.equal(saved.dimensionSource, 'frame')
  assert.equal(saved.aspectRatio, 'adaptive')
  assert.deepEqual(saved.params, { size:'720p', seconds:4, watermark:false, generate_audio:false })
  const fresh = await post('/nodes/draft', {
    kind:'video', model, prompt:'海边', params:{ size:'1280x720', ratio:'9:16' },
  }, 200)
  const failed = await post('/nodes/' + fresh.node.id + '/run', {})
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /冲突/)
  assert.equal(calls.videos.length, 1)
})

test('未指定尺寸的结果转改图草稿，刷新后继续省略尺寸且不传界面标记', async t => {
  const { chat, store, reload, post, calls } = await scenario(t)
  for (const model of [gpt, gemini, seedream]) {
    const { node } = await chat({ model, prompt:'海边' })
    const draft = await store.upsertNode({
      ...oldCard('draft-' + node.id, model, restoreDockParams(node)), source:'canvas',
      status:'draft', aspectRatio:undefined,
    })
    await store.connectEdge({ source:node.id, target:draft.id, role:'edit_source' })
    const restored = (await reload()).getNode(draft.id)
    assert.equal(restored.aspectRatio, 'auto', model)
    const params = resolveDockDimensions(resolveModelDimensionConfig(model, false), restored.params)
    assert.equal(params.size, undefined, model)
    assert.equal(params._uiModelDefault, undefined)
    const result = await post('/nodes/' + draft.id + '/run', { params })
    assert.equal(result.status, 'completed', result.error)
    assert.equal(calls.images.at(-1).size, undefined)
    assert.equal(result.aspectRatio, 'auto')
  }
})

test('新输入冲突不会发出生成请求，蒙版和拆层不会记录普通改图规格', async t => {
  const { calls, chat, post, seedImage, file } = await scenario(t)
  const source = await seedImage('base', { x:0,y:0 })
  const mask = await seedImage('mask', { x:200,y:0 })
  const input = { model:gpt, prompt:'清晨', size:'1024x1536', aspectRatio:'9:16' }
  await assert.rejects(chat(input), /比例冲突/)
  await assert.rejects(chat({ ...input, imagePath:source.filePath }), /比例冲突/)
  const invalid = await post('/tasks/image', {
    model:gpt, prompt:'清晨', params:{ size:'1024x1536', aspect_ratio:'9:16' },
    extraParams:{ apiKey:secret, irrelevant:'discard', image:'data:image/png;base64,ignored' },
  })
  assert.equal(invalid.status, 'failed')
  assert.match(invalid.error, /比例冲突/)
  const retried = await post('/nodes/' + invalid.id + '/run', { params:invalid.params })
  assert.equal(retried.status, 'failed')
  assert.match(retried.error, /比例冲突/)
  for (const route of ['/tasks/image', '/tasks/edit', '/nodes/' + invalid.id + '/run']) {
    const conflict = await post(route, {
      model:gpt, prompt:'海边', imagePath:source.filePath, params:{ size:'1024x1536' }, extraParams:{ size:'1024x1824' },
    }, 400)
    assert.match(conflict.error, /冲突/)
  }
  assert.equal(calls.images.length, 0)
  const clean = await post('/tasks/image', {
    model:gpt, prompt:'海边', extraParams:{ first_frame:'ignored', reference_audio:'https://unused.invalid/private.wav' },
  })
  assert.equal(clean.status, 'completed')
  assert.equal(clean.params.first_frame, undefined)
  assert.equal(clean.params.reference_audio, undefined)
  for (const [model, args, sourceMode, expected] of [
    [nano, { maskPath:mask.filePath, size:'8K' }, 'mask', undefined],
    [nano, { extraParams:{ task:'UPSCALE' }, size:'2K' }, 'upscale', '2K'],
    [seedream, { extraParams:{ layer_decomposition:true }, size:'720x1280' }, 'layers', '1K'],
  ]) {
    const { node, summary } = await chat({ model, imagePath:source.filePath, prompt:'清晨', aspectRatio:'9:16', ...args })
    assert.equal(node.dimensionSource, sourceMode)
    assert.equal(node.aspectRatio, 'auto')
    assert.equal(node.params.size, expected)
    assert.equal(node.params.aspect_ratio, undefined)
    assert.doesNotMatch(summary, /9:16|8K|720x1280/)
  }
  for (const path of [file, file + '.bak']) {
    assert.doesNotMatch(await readFile(path, 'utf8'), /sk-test-offline-only|irrelevant|data:image/)
  }
})
