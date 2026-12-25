import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { resolveDockDimensions } from '../dist/canvas-dimensions.js'
import { canvasReferences, draftOptions } from '../dist/canvas-params.js'
import { safeDraftSettings } from '../dist/draft-storage.js'
import { missingReferences, missingReferenceWarning, resolveMissingReference } from '../dist/replay-references.js'
import { resolveModelDimensionConfig } from '../dist/param-profiles.js'
import { createEditImageTool } from '../dist/tools/edit-image.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { hasFirstFrame, videoSourceMode } from '../dist/video-dimensions.js'
import { makeMockStudio, png, until } from './helpers/polish-mock.mjs'

const h3 = 'minimax/minimax-h3-max'
const seedance = 'bytedance/doubao-seedance-2.5'
const standard = 'bytedance/doubao-seedance-2.6'
const flash = standard + '-flash'
const gpt = 'openai/gpt-image-2'
const nano = 'google/gemini-nano-banana-3'
const inline = 'data:image/png;base64,' + png.toString('base64')
const url = 'https://example.invalid/frame.png'
const prompt = '海边'

async function scenario(t) {
  const studio = await makeMockStudio({
    persistedBoard:{ nodes:[] }, pollMs:1, imageDelay:0, downloadDelay:1,
    extraModels:[
      { id:gpt, api_types:['images_generations','images_edits'], input_modalities:['text','image'], output_modalities:['image'] },
      ...[h3, seedance, standard, flash].map(id => ({
        id, api_types:['videos'], input_modalities:['text','image','video'], output_modalities:['video'],
      })),
    ],
  })
  const { store, config, workspace, calls, root } = studio
  const board = async () => readFile(join(root, 'dsh', 'lyrouter-board.json'), 'utf8')
  t.after(async () => {
    studio.close()
    assert.deepEqual(calls.blocked, [])
    assert.doesNotMatch(await board(), /data:image|sk-test-offline-only/)
  })
  const ctx = { get(key) {
    if (key === 'credentials') return { resolve:async () => ({ value:'sk-test-offline-only' }) }
    if (key === 'workingDirectory') return { defaultDirectory:workspace, get:() => workspace }
  } }
  const chat = async args => {
    const tool = (args.imagePath ? createEditImageTool : createGenerateVideoTool)(ctx, config, store)
    const result = await tool.execute({ prompt, ...args }, { agent:{}, signal:new AbortController().signal })
    const node = args.imagePath ? store.findNodeByFilePath(result.filePaths[0]) : store.findNodeByTaskId(result.taskId)
    return { node, summary:tool.output.render(args, result)[0].text }
  }
  const request = async (path, data, method = 'POST') => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method, url:'/api/lyrouter-media' + path, headers:{ 'content-type':'application/json' },
    })
    let status, body
    await studio.handler(req, { writeHead(code) { status = code }, end(chunk) { body = JSON.parse(String(chunk)) } })
    return { status, body }
  }
  const post = async (path, data, expected = 'completed') => {
    const {status, body} = await request(path, data)
    assert.equal(status, path === '/nodes/draft' ? 200 : 202, JSON.stringify(body))
    if (status === 200) return body.node
    const node = await until(() => {
      const current = store.getNode(body.node.id)
      return ['completed','failed'].includes(current.status) && !store.hasActiveTask(current.id) && current
    })
    assert.equal(node.status, expected, node.error)
    return node
  }
  const missing = async (path, data, message) => {
    const before = [calls.images.length, calls.videos.length]
    const node = await post(path, data, 'failed')
    assert.match(node.error, message)
    assert.deepEqual([calls.images.length, calls.videos.length], before)
  }
  const blocked = async (path, data, message) => {
    const before = [calls.images.length, calls.videos.length]
    const {status, body} = await request(path, data)
    assert.equal(status, 400)
    assert.match(body.error, message)
    assert.deepEqual([calls.images.length, calls.videos.length], before)
  }
  return { ...studio, board, chat, request, post, missing, blocked }
}

test('首帧必须有实际内容或来自连线，不保存空素材数组或无关字段', () => {
  for (const first_frame of [undefined, null, false, ' ', [], [' '], [{}], {}]) {
    assert.equal(videoSourceMode(h3, { first_frame }), undefined)
    assert.equal(hasFirstFrame({ first_frame }), false)
  }
  for (const first_frame of [url, [url], true]) assert.equal(videoSourceMode(seedance, { first_frame }), 'frame')
  assert.equal(hasFirstFrame({ _needsFirstFrame:true }), false)
  assert.equal(hasFirstFrame({ _firstFramePath:url }), true)
  assert.deepEqual(canvasReferences('video', { first_frame:[], last_frame:[], input_reference:[], reference_image:[] }), {})
  assert.deepEqual(canvasReferences('image', { image:inline, mask:inline, first_frame:inline }), {})
  assert.deepEqual(draftOptions(nano, { _needsMask:true, _needsSourceImage:true, _uiModelDefault:true }),
    { _needsMask:true, _needsSourceImage:true, _uiModelDefault:true })
  assert.deepEqual(draftOptions(h3, { _needsFirstFrame:true, first_frame:[url] }), { first_frame:[url] })
  assert.deepEqual(draftOptions(h3, { _firstFramePath:inline, first_frame:url }), { _needsFirstFrame:true })
  assert.deepEqual(draftOptions(nano, { _imagePath:inline, _agentUnlinkedImageRefs:[{ role:'mask', path:inline }] }),
    { _needsSourceImage:true, _needsMask:true })
})

test('空首帧列表在聊天、画布和重做中保留竖屏比例', async t => {
  const { calls, chat, post } = await scenario(t)
  for (const model of [h3, seedance]) {
    const start = calls.videos.length
    const extraParams = { first_frame:[] }
    const { node, summary } = await chat({ model, ratio:'9:16', extraParams })
    assert.match(summary, /比例: 9:16/)
    const card = await post('/tasks/video', { prompt, model, params:{ ratio:'9:16' }, extraParams })
    const params = resolveDockDimensions(resolveModelDimensionConfig(model, true), card.params)
    const redo = await post('/nodes/' + card.id + '/run', { params })
    for (const item of [node, card, redo]) {
      assert.equal(item.aspectRatio, '9:16')
      assert.equal(item.dimensionSource, undefined)
      assert.equal(item.params.first_frame, undefined)
    }
    const wire = calls.videos[start]
    assert.equal(wire.first_frame, undefined)
    assert.deepEqual(calls.videos.slice(start), [wire, wire, wire])
  }
})

test('内联首帧只保留缺失标记，重做必须补回首帧，路径和连线都可恢复', async t => {
  const { calls, chat, post, missing, seedImage, store, board } = await scenario(t)
  const base = await seedImage('base', { x:0, y:0 })
  const { node } = await chat({ model:h3, firstFramePath:inline })
  const card = await post('/tasks/video', { model:h3, prompt, extraParams:{ first_frame:[inline] } })
  for (const item of [node, card]) {
    assert.equal(item.params._needsFirstFrame, true)
    assert.equal(item.dimensionSource, 'frame')
    assert.doesNotMatch(JSON.stringify(item.params), /data:image/)
    await missing('/tasks/video', { model:h3, prompt, params:item.params }, /重新添加首帧/)
    await missing('/nodes/' + item.id + '/run', { params:{ size:'768P' } }, /重新添加首帧/)
  }
  const draft = await post('/nodes/draft', { kind:'video', model:h3, prompt, params:node.params })
  const saved = JSON.parse(await board()).nodes.find(n => n.id === draft.id)
  assert.equal(saved.params._needsFirstFrame, true)
  await store.connectEdge({ source:base.id, target:draft.id, role:'first_frame' })
  const connected = await post('/nodes/' + draft.id + '/run', {})
  assert.equal(connected.params._needsFirstFrame, undefined)
  assert.equal(calls.videos.at(-1).first_frame, inline)
  const path = '/nodes/' + node.id + '/run'
  const linked = await post(path, { extraParams:{ first_frame:url } })
  assert.equal(linked.params._needsFirstFrame, undefined)
  await post(path, {})
  assert.equal(calls.videos.at(-1).first_frame, url)
  const local = await post('/tasks/video', { model:h3, prompt, firstFramePath:base.filePath, extraParams:{ first_frame:inline } })
  assert.equal(local.params._needsFirstFrame, undefined)
  assert.equal(local.params._firstFramePath, base.filePath)
})

test('内联蒙版或底图缺失时不提交，真实素材补齐后仅按改图请求重做', async t => {
  const { calls, chat, post, missing, seedImage, store } = await scenario(t)
  const base = await seedImage('base', { x:0, y:0 })
  const mask = await seedImage('mask', { x:200, y:0 })
  const { node } = await chat({ model:nano, imagePath:base.filePath, maskPath:inline })
  assert.equal(node.params._needsMask, true)
  assert.equal(node.params._needsSourceImage, undefined)
  assert.equal(node.dimensionSource, 'mask')
  const path = '/nodes/' + node.id + '/run'
  await missing(path, { params:{} }, /重新添加蒙版/)
  await store.connectEdge({ source:mask.id, target:node.id, role:'mask' })
  const restored = await post(path, {})
  assert.equal(restored.params._needsMask, undefined)
  assert.equal(calls.images.at(-1).mask, inline)

  const card = await post('/tasks/edit', {
    model:nano, prompt, imagePath:inline, params:{ _agentUnlinkedImageRefs:[{ role:'mask', path:inline }] },
  })
  assert.equal(card.params._needsSourceImage, true)
  assert.equal(card.params._needsMask, true)
  const retry = '/nodes/' + card.id + '/run'
  await missing(retry, {}, /重新添加底图/)
  await missing(retry, { params:{ _imagePath:base.filePath } }, /重新添加蒙版/)
  await store.connectEdge({ source:mask.id, target:card.id, role:'mask' })
  const fixed = await post(retry, {})
  assert.equal(fixed.params._needsSourceImage, undefined)
  assert.equal(fixed.params._needsMask, undefined)
  assert.equal(fixed.params._imagePath, base.filePath)
  assert.equal(calls.images.at(-1).image, inline)
  assert.equal(calls.images.at(-1).mask, inline)
  const { node:group } = await chat({ model:nano, imagePath:inline, extraImagePaths:[base.filePath] })
  const groupPath = '/nodes/' + group.id + '/run'
  await missing(groupPath, {}, /重新添加底图/)
  const groupRedo = await post(groupPath, { params:{ _imagePath:mask.filePath } })
  assert.equal(groupRedo.params._needsSourceImage, undefined)
  await post(groupPath, {})
  assert.equal(calls.images.at(-1).image.length, 2)
  assert.ok(calls.imagePaths.every(path => path === '/v1/images/edits'))
})

test('视频内联参考图首次可用，聊天和画布重做需明确补回或移除，普通规格修改不能丢失待补项', async t => {
  const { chat, post, request, blocked, calls, board, seedImage } = await scenario(t)
  const source = await seedImage('replacement', { x:0, y:0 })
  for (const model of ['qwen/happywan', standard, flash]) {
    const { node } = await chat({ model, referenceImagePaths:[inline], wait:true })
    const card = await post('/tasks/video', { model, prompt, extraParams:{ reference_image:[inline] } })
    for (const original of [node,card]) {
      assert.deepEqual(missingReferences(original.params), [{ role:'reference_image', index:0 }])
      assert.doesNotMatch(JSON.stringify(original.params), /data:image/)
      const retry = '/nodes/' + original.id + '/run'
      await blocked(retry, {}, /第 1 张参考图未保存/)
      await blocked(retry, { params:{ size:'720p' } }, /请补回或移除/)
      await blocked('/tasks/video', { model, prompt, params:original.params }, /第 1 张参考图/)
    }
    for (const wire of calls.videos.slice(-2)) assert.deepEqual([wire.reference_image].flat(), [inline])
    const draft = await post('/nodes/draft', { kind:'video', model, prompt, params:card.params })
    const path = '/nodes/' + draft.id
    const {body} = await request(path, { params:{ size:'720p' } }, 'PATCH')
    assert.deepEqual(body.node.params._missingReferences, card.params._missingReferences)
    assert.deepEqual(JSON.parse(await board()).nodes.find(n => n.id === draft.id).params._missingReferences,
      card.params._missingReferences)
    const slot = missingReferences(body.node.params)[0]
    const resolved = { ...body.node.params, ...resolveMissingReference(body.node.params, slot, source.filePath) }
    const repaired = await post(path + '/run', { params:resolved })
    assert.equal(repaired.params._missingReferences, undefined)
    await post(path + '/run', {})
    for (const wire of calls.videos.slice(-2)) assert.deepEqual([wire.reference_image].flat(), [inline])
    const removed = { ...node.params, ...resolveMissingReference(node.params, slot) }
    assert.deepEqual(removed._missingReferences, [])
    await post('/nodes/' + node.id + '/run', { params:removed })
    assert.equal(calls.videos.at(-1).reference_image, undefined)
  }
})

test('聊天多图改图的内联附图不能在重做时丢失，原底图连线保留', async t => {
  const { chat, post, blocked, calls, seedImage } = await scenario(t)
  const source = await seedImage('base', { x:0, y:0 })
  const replacement = await seedImage('more', { x:0, y:300 })
  for (const model of [nano, gpt]) {
    const {node} = await chat({ model, imagePath:source.filePath, extraImagePaths:[inline] })
    const original = calls.images.at(-1)
    const retry = '/nodes/' + node.id + '/run'
    assert.deepEqual(missingReferences(node.params), [{role:'edit_extra',index:1}])
    assert.equal((original.image ?? original.images).length, 2)
    await blocked(retry, {}, /第 1 张附图未保存/)
    await blocked(retry, { params:{ n:1 } }, /第 1 张附图未保存/)
    const params = { ...node.params, ...resolveMissingReference(node.params, missingReferences(node.params)[0], replacement.filePath) }
    await post(retry, { params })
    await post(retry, {})
    for (const wire of calls.images.slice(-2)) assert.deepEqual(wire.image ?? wire.images, original.image ?? original.images)
  }
})

test('混合内联图片、签名视频和可用 URL 时，独立草稿与画布重开保留有序补位，移除只调整对应角色的索引', async t => {
  const { post, blocked, calls, board } = await scenario(t)
  const signed = 'https://example.invalid/transient.mp4?X-Amz-Signature=expire_signature'
  const clip = 'https://example.invalid/clip.mp4'
  const extra = { reference_image:[url, inline, inline, url], input_reference:[signed, clip], seed:5 }
  const settings = { 'video:sample': { params:{}, extra:JSON.stringify(extra) } }
  const saved = safeDraftSettings(settings)['video:sample']
  assert.deepEqual(JSON.parse(saved.extra), { seed:5 })
  assert.deepEqual(JSON.parse(settings['video:sample'].extra), extra)
  const expected = [{role:'reference_image',index:1},{role:'reference_image',index:2},{role:'input_reference',index:0}]
  assert.deepEqual(missingReferences(saved.params), expected)
  const restored = draftOptions(flash, extra)
  assert.deepEqual(restored, { ...saved.params, seed:5 })
  assert.deepEqual(draftOptions(flash, restored), restored)
  assert.deepEqual(canvasReferences('video', { _referenceImagePaths:extra.reference_image, _inputReferencePath:extra.input_reference }),
    saved.params)
  const anchored = canvasReferences('video', {
    _agentUnlinkedVideoRefs:[{role:'reference_image',index:0,path:url}],
    _referenceImagePaths:[inline, url],
  })
  assert.deepEqual(missingReferences(anchored), [expected[0]])
  assert.deepEqual(anchored._agentUnlinkedVideoRefs.map(ref => ref.index), [0,2])
  const draft = await post('/nodes/draft', { model:flash, kind:'video', prompt, params:extra })
  const disk = JSON.parse(await board()).nodes.find(n => n.id === draft.id).params
  assert.deepEqual(disk, restored)
  assert.doesNotMatch(await board(), /expire_signature|data:image/)
  const remove = { ...disk, ...resolveMissingReference(disk, expected[0]) }
  assert.deepEqual(missingReferences(remove), [expected[0], expected[2]])
  const other = 'https://example.invalid/different.png'
  const image = { ...remove, ...resolveMissingReference(remove, expected[0], other) }
  assert.match(missingReferenceWarning(image), /第 1 段参考视频/)
  await blocked('/tasks/video', {model:flash, prompt, params:image}, /参考视频未保存/)
  const next = 'https://example.invalid/other.mp4'
  const fixed = { ...image, ...resolveMissingReference(image, expected[2], next) }
  const card = await post('/tasks/video', {model:flash, prompt, params:fixed})
  await post('/nodes/' + card.id + '/run', {})
  for (const wire of calls.videos) {
    assert.deepEqual(wire.reference_image,[url, other, url])
    assert.deepEqual(wire.input_reference,[next, clip])
  }
})
