import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { LyRouterClient } from '../dist/client.js'
import { videoCanvasWarning } from '../dist/canvas-params.js'
import { displayRoleLabel } from '../dist/canvas-roles.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { createListMediaModelsTool } from '../dist/tools/list-models.js'
import { makeMockStudio, png, until } from './helpers/polish-mock.mjs'

const seedance = ['2.0', '2.0-fast', '2.0-mini', '2.5', '2.5-flash', '2.6', '2.6-flash']
  .map(v => 'bytedance/doubao-seedance-' + v)
const happy = ['qwen/happywan', 'qwen/happywan-prime']
const wan = ['qwen/wan3.0-video', 'qwen/wan3.0-video-prime']
const magi = 'sandai/magi-2'
const h3 = 'minimax/minimax-h3'
const max = h3 + '-max'
const multi = [...happy, ...wan, h3, magi, ...seedance]
const prompt = '海边黄昏'
const images = ['2.png', '1.png', '2.png'].map(x => 'https://assets.example.invalid/' + x)
const clips = ['b.mp4', 'a.mp4'].map(x => 'https://assets.example.invalid/' + x)
const sounds = ['b.wav', 'a.wav'].map(x => 'https://assets.example.invalid/' + x)
const raw = { reference_image:images, input_reference:clips, reference_audio:sounds }
const paths = { referenceImagePaths:images, inputReferencePaths:clips, referenceAudioPaths:sounds }

async function setup(t) {
  const extraModels = [...multi, max].filter(id => id !== happy[0]).map(id => ({
    id, api_types:['videos'], input_modalities:['text','image','video','audio'], output_modalities:['video'],
  }))
  const studio = await makeMockStudio({ extraModels, pollMs:1, downloadDelay:1 })
  const { config, store, calls, workspace } = studio
  t.after(() => {
    studio.close()
    assert.deepEqual(calls.blocked, [])
  })
  const ctx = { get(name) {
    if (name === 'workingDirectory') return { defaultDirectory:workspace, get:() => workspace }
    if (name === 'credentials') return { resolve:async () => ({ value:'sk-test-offline-only' }) }
  }}
  const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'sk-test-offline-only' }, config)
  const exec = { agent:{}, signal:new AbortController().signal }
  const tool = createGenerateVideoTool(ctx, config, store)
  const list = createListMediaModelsTool(ctx, config)
  async function post(path, data, expected = 202) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method:'POST', url:'/api/lyrouter-media' + path, headers:{ 'content-type':'application/json' },
    })
    let status, body
    await studio.handler(req, { writeHead(code) { status = code }, end(chunk) { body = JSON.parse(String(chunk)) } })
    assert.equal(status, expected, JSON.stringify(body))
    if (status !== 202) return body
    return until(() => {
      const node = store.getNode(body.node.id)
      return ['completed','failed'].includes(node.status) && node
    })
  }
  return { ...studio, client, post, render:tool.output.render, chat:args => tool.execute({ prompt, ...args }, exec),
    list:() => list.execute({ category:'video' }, exec) }
}

test('全部支持多素材的型号保留原顺序及重复项，聊天、画布和原参数重试提交一致', async t => {
  const s = await setup(t)
  const { models } = await s.list()
  for (const model of multi) {
    const info = models.find(item => item.id === model)
    assert.match(info.primaryOptionsSummary, /张参考图.*段视频.*段音频/, model)
    const before = s.calls.videos.length
    const job = await s.chat({ model, ...paths, wait:true })
    const node = s.store.findNodeByTaskId(job.taskId)
    assert.equal(node.status, 'completed', node.error)
    const replay = await s.post('/nodes/' + node.id + '/run', {})
    assert.equal(replay.status, 'completed', replay.error)
    const canvas = await s.post('/tasks/video', { model, prompt, extraParams:raw })
    assert.equal(canvas.status, 'completed', canvas.error)
    await s.client.submitVideoTask({ model, prompt, extraParams:raw })
    assert.equal(s.calls.videos.length, before + 4)
    for (const wire of s.calls.videos.slice(before)) {
      for (const [key, value] of Object.entries(raw)) assert.deepEqual(wire[key], value, model + ' ' + key)
    }
  }
  assert.match(models.find(item => item.id === max).primaryOptionsSummary, /单张首帧/)
  assert.match(models.find(item => item.id === h3).primaryOptionsSummary, /合计.*12/)
})

test('画布路径数组和聊天扩展 JSON 保持一致，显式冲突和错误格式不发出请求', async t => {
  const s = await setup(t)
  const model = wan[0]
  const task = { model, prompt }
  const card = await s.post('/tasks/video', { ...task, ...paths })
  assert.equal(card.status, 'completed', card.error)
  const replay = await s.post('/nodes/' + card.id + '/run', {})
  assert.equal(replay.status, 'completed', replay.error)
  const args = { ...task, extraParams:raw, wait:false }
  const job = await s.chat(args)
  assert.match(s.render(args, job)[0].text, /参考图×3.*参考视频×2.*参考音频×2/)
  for (const wire of s.calls.videos) {
    for (const [key, value] of Object.entries(raw)) assert.deepEqual(wire[key], value)
  }
  assert.equal(s.calls.videos.length, 3)
  await s.post('/nodes/' + card.id + '/run', { extraParams:{ reference_audio:null } }, 400)
  await assert.rejects(s.chat({ model, ...paths, extraParams:{ input_reference:[...clips].reverse() } }), /一种方式/)
  await assert.rejects(s.client.submitVideoTask({ ...task, referenceAudio:sounds, extraParams:{ reference_audio:sounds[1] } }), /一种方式/)
  for (const extraParams of [{ reference_audio:[sounds[0], 2] }, { first_frame:images }, { last_frame:images }]) {
    await assert.rejects(s.chat({ model, extraParams }))
    await assert.rejects(s.client.submitVideoTask({ ...task, extraParams }))
    assert.equal((await s.post('/tasks/video', { ...task, extraParams })).status, 'failed')
  }
  assert.equal(s.calls.videos.length, 3)
})

test('十四款模型的首尾帧与参考图、视频、音频互斥，多个入口均禁止提交', async t => {
  const s = await setup(t)
  for (const model of [...multi, max]) {
    for (const extraParams of [
      { first_frame:images[0], last_frame:images[1], reference_image:images },
      { first_frame:images[0], input_reference:clips },
      { first_frame:images[0], reference_audio:sounds },
    ]) {
      await assert.rejects(s.chat({ model, extraParams, wait:false }), /首帧|首尾帧/)
      await assert.rejects(s.client.submitVideoTask({ model, prompt, extraParams }), /首帧|首尾帧/)
      const node = await s.post('/tasks/video', { model, prompt, extraParams })
      assert.equal(node.status, 'failed', model)
      assert.match(node.error, /首帧|首尾帧/)
    }
  }
  assert.equal(s.calls.videos.length, 0)
})

test('单尾帧仅在允许的型号提交，H3 跟随尾帧，内联尾帧缺失时禁止无图重试', async t => {
  const s = await setup(t)
  for (const model of [...happy, h3]) {
    const args = { model, lastFramePath:images[0], ratio:'9:16' }
    const job = await s.chat(args)
    const node = s.store.findNodeByTaskId(job.taskId)
    if (model === h3) {
      assert.equal(s.calls.videos.at(-1).ratio, undefined)
      assert.match(s.render(args, job)[0].text, /跟随尾帧/)
      assert.equal(node.dimensionSource, 'last')
    }
    const replay = await s.post('/nodes/' + node.id + '/run', {})
    assert.equal(replay.status, 'completed', replay.error)
    for (const wire of s.calls.videos.slice(-2)) {
      assert.equal(wire.last_frame, images[0])
      assert.equal(wire.first_frame, undefined)
    }
  }
  const inline = 'data:image/png;base64,' + png.toString('base64')
  const job = await s.chat({ model:h3, lastFramePath:inline })
  const chat = s.store.findNodeByTaskId(job.taskId)
  const card = await s.post('/tasks/video', { model:h3, prompt, extraParams:{ last_frame:inline } })
  const before = s.calls.videos.length
  for (const node of [chat, card]) {
    assert.equal(node.params._needsLastFrame, true)
    assert.doesNotMatch(JSON.stringify(node.params), /data:image/)
    const retry = await s.post('/nodes/' + node.id + '/run', { params:{ size:'768P' } })
    assert.equal(retry.status, 'failed')
    assert.match(retry.error, /尾帧/)
  }
  for (const model of [...wan, magi, max, ...seedance]) {
    await assert.rejects(s.chat({ model, lastFramePath:images[0], wait:false }))
  }
  assert.equal(s.calls.videos.length, before)
})

test('UX-18 两种未连线视频角色均参与编辑校验、数量限制和历史卡重试', async t => {
  const { store, post, calls } = await setup(t)
  for (const role of ['input_reference', 'video_reference']) {
    const refs = [{ role, path:clips[0], index:0 }]
    const params = { _agentUnlinkedVideoRefs:refs }
    const edit = { ...params, reference_task_type:'edit' }
    assert.equal(videoCanvasWarning(happy[0], edit, []), undefined)
    assert.match(videoCanvasWarning(happy[0], { reference_task_type:'edit' }, []), /需要参考视频/)
    assert.match(videoCanvasWarning(max, params, []), /仅支持/)
    assert.equal(videoCanvasWarning(h3, params, ['input_reference','video_reference']), undefined)
    assert.match(videoCanvasWarning(h3, params, ['input_reference','video_reference','video_reference']), /3 段视频/)
    assert.match(videoCanvasWarning(h3, params, ['first_frame']), /首尾帧/)
    const id = 'agent-' + role
    await store.upsertNode({ id, kind:'video', source:'agent', prompt, model:h3, params,
      status:'completed', position:{ x:0, y:0 }, createdAt:Date.now() })
    const run = data => post('/nodes/' + id + '/run', data)
    for (const data of [{}, {}, { model:happy[0], params:edit }]) {
      const before = calls.videos.length
      const result = await run(data)
      assert.equal(result.status, 'completed', result.error)
      assert.deepEqual(result.params._agentUnlinkedVideoRefs, refs)
      assert.equal(calls.videos.length, before + 1)
      assert.deepEqual(calls.videos.at(-1).input_reference, data.model ? clips[0] : [clips[0]])
      assert.equal(calls.videos.at(-1).reference_task_type, data.model ? 'edit' : undefined)
    }
    const over = { _agentUnlinkedVideoRefs:Array.from({ length:4 }, (_,index) => ({ role, path:clips[index%2], index })) }
    const before = calls.videos.length
    const rejected = await run({ model:h3, params:over })
    assert.equal(rejected.status, 'failed')
    assert.match(rejected.error, /3 段视频/)
    assert.equal(calls.videos.length, before)
  }
})

test('UX-05 / UX-19 中文角色兼容，草稿交换角色和转参考图只替换内置标签', async t => {
  const { store, seedImage } = await setup(t)
  for (const id of ['source','mask','target']) await seedImage(id, { x:0, y:0 })
  for (const label of ['蒙版','遮罩','参考视频','输入参考']) {
    const edge = await store.addEdge('mask','target',label)
    assert.equal(edge.label, label)
    assert.equal(edge.role, ({ 蒙版:'mask', 遮罩:'mask', 参考视频:'video_reference', 输入参考:'input_reference' })[label])
  }
  const base = await store.connectEdge({ source:'source', target:'target', role:'edit_source', label:'夜景' })
  const extra = await store.connectEdge({ source:'mask', target:'target', role:'edit_extra', label:'天空' })
  await store.updateEdgeRole(extra.id, 'edit_source')
  assert.deepEqual([base,extra].map(edge => [store.getEdge(edge.id).role, store.getEdge(edge.id).label]),
    [['edit_extra','夜景'],['edit_source','天空']])
  await store.upsertNode({ id:'vid', kind:'video', source:'canvas', model:seedance.at(-1), params:{}, prompt,
    status:'draft', position:{ x:500,y:0 }, createdAt:Date.now() })
  const first = await store.connectEdge({ source:'source', target:'vid', role:'first_frame', label:'海面' })
  await store.connectEdge({ source:'mask', target:'vid', role:'last_frame' })
  await store.connectEdge({ source:'target', target:'vid', role:'reference_image', label:'山脉' })
  await store.updateEdgeRole(first.id, 'last_frame')
  const swapped = store.getIncomingEdges('vid')
  assert.deepEqual(swapped.map(e => [e.role,e.label]), [['last_frame','海面'],['first_frame','首帧'],['reference_image','山脉']])
  const converted = await store.convertVideoFrames('vid', swapped.map(e => [e.id,e.role,e.sourceIndex]), {})
  assert.deepEqual(converted.edges.map(e => [e.role,e.label]), [['reference_image','海面'],['reference_image','参考图'],['reference_image','山脉']])
})

test('UX-06 同一视频同一子项可占多槽，克隆、JSON 校验与重试不合并或重排', async t => {
  const { store, post, calls } = await setup(t)
  await store.upsertNode({ id:'clip', kind:'video', source:'agent', prompt, model:happy[0], params:{},
    status:'completed', position:{ x:0, y:0 }, filePaths:clips, selectedIndex:0, filePath:clips[0], createdAt:Date.now() })
  const connectFrom = [
    { sourceNodeId:'clip', sourceIndex:1, role:'input_reference', label:'输入参考' },
    { sourceNodeId:'clip', sourceIndex:0, role:'video_reference', label:'天空' },
    { sourceNodeId:'clip', sourceIndex:1, role:'video_reference', label:'重复天空' },
  ]
  const result = await post('/nodes/draft', { kind:'video', model:happy[0], prompt, connectFrom }, 200)
  const read = () => store.getIncomingEdges(result.node.id).map(({ role,label,source,sourceIndex }) =>
    ({ sourceNodeId:source, role, label, sourceIndex }))
  assert.deepEqual(read(), connectFrom)
  const run = data => post('/nodes/' + result.node.id + '/run', data)
  const ordered = [clips[1],clips[0],clips[1]]
  for (const override of [{ extraParams:{ input_reference:ordered } },{}]) {
    const node = await run(override)
    assert.equal(node.status,'completed',node.error)
    assert.deepEqual(calls.videos.at(-1).input_reference,ordered)
    assert.deepEqual(read(), connectFrom)
  }
  const bad = await run({ params:{ input_reference:[clips[0],clips[1],clips[1]] } })
  assert.equal(bad.status,'failed')
  assert.match(bad.error,/input_reference/)
  assert.equal(calls.videos.length,2)
})

test('UX-05 旧画布显示新名称，移动卡片后存盘仍保留每条历史边', async t => {
  const nodes = ['source','target','mask','base'].map((id,i) => ({
    id, kind:i < 2 ? 'video' : 'image', source:'agent', status:'completed', prompt,
    model:i < 2 ? happy[0] : 'google/gemini-nano-banana-3', params:{}, createdAt:i + 1, position:{ x:i * 400, y:0 },
  }))
  const edges = [
    { id:'old', source:'source', target:'target', role:'input_reference', label:'输入参考', sourceIndex:1 },
    { id:'custom', source:'source', target:'target', role:'video_reference', label:'镜头二', sourceIndex:0 },
    { id:'mask', source:'mask', target:'base', role:'mask', label:'遮罩' },
    { id:'capture', source:'source', target:'mask', role:'video_reference', label:'截帧' },
  ]
  const studio = await makeMockStudio({ persistedBoard:{ nodes,edges } })
  t.after(() => studio.close())
  assert.deepEqual(studio.store.getSnapshot().edges.map(displayRoleLabel), ['参考视频','镜头二','蒙版','截帧'])
  await studio.store.updatePositions({ source:{ x:121, y:34 } })
  const disk = JSON.parse(await readFile(join(studio.root,'dsh','lyrouter-board.json'), 'utf8'))
  assert.deepEqual(disk.nodes.find(node => node.id === 'source').position,{ x:121, y:34 })
  assert.deepEqual(disk.edges, edges)
})
