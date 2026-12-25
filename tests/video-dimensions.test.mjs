import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { resolveDockDimensions } from '../dist/canvas-dimensions.js'
import { LyRouterClient, invalidateModelCatalog } from '../dist/client.js'
import { DEFAULT_CONFIG } from '../dist/config.js'
import { resolveDimensionApiPatch, resolveModelParamProfile } from '../dist/param-profiles.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { resolveCanvasVideoRatio, videoSourceMode } from '../dist/video-dimensions.js'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const seedance = ['2.0', '2.0-fast', '2.0-mini', '2.5', '2.5-flash', '2.6'].map(id => 'bytedance/doubao-seedance-' + id)
const miniMax = ['minimax/minimax-h3', 'minimax/minimax-h3-max']
const happyWan = ['qwen/happywan', 'qwen/happywan-prime']
const wan = ['qwen/wan3.0-video', 'qwen/wan3.0-video-prime', ...happyWan]
const magi = 'sandai/magi-2'
const catalog = [...seedance, ...miniMax, ...wan, magi].map(id => ({
  id, api_types:['videos'], output_modalities:['video'], input_modalities:['text','image','video','audio'],
}))
const frame = 'https://media.example.invalid/first.png'
const clip = 'https://media.example.invalid/clip.mp4'
const fixed = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']
const seedancePixels = {
  '480p':['854x480','480x854','480x480','640x480','480x640','1120x480'],
  '720p':['1280x720','720x1280','720x720','960x720','720x960','1680x720'],
  '1080p':['1920x1080','1080x1920','1080x1080','1440x1080','1080x1440','2520x1080'],
}
const magiPixels = ['1920x1080','1080x1920','1440x1440','1664x1248','1248x1664','2206x946']
const profile = model => resolveModelParamProfile(catalog.find(item => item.id === model))

function mockVideo(t) {
  const previous = globalThis.fetch
  const calls = []
  invalidateModelCatalog()
  t.after(() => { globalThis.fetch = previous; invalidateModelCatalog() })
  globalThis.fetch = async (url, options) => {
    if (url === 'https://api.lyrouter.com/v1/models') return Response.json({ data:catalog })
    assert.equal(url, 'https://api.lyrouter.com/v1/videos')
    assert.equal(options.method, 'POST')
    calls.push(JSON.parse(options.body))
    return Response.json({ id:'mock-' + calls.length, status:'queued' })
  }
  const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'test-offline' }, DEFAULT_CONFIG)
  return async (model, args = {}) => {
    const before = calls.length
    const state = await client.submitVideoTask({ prompt:'海边', model, ...args })
    assert.equal(calls.length, before + 1)
    const sent = calls.at(-1)
    const { prompt, model: id, first_frame, last_frame, reference_image, input_reference, ...options } = sent
    assert.deepEqual(state.submittedParams, options, '卡片参数必须与最终请求一致且不携带素材')
    return sent
  }
}

test('在架视频型号的全部比例和清晰度都能从最终请求恢复', async t => {
  const submit = mockVideo(t)
  for (const { id } of catalog) {
    const config = profile(id).dimensionConfig
    const ratios = miniMax.includes(id) || id === magi ? fixed : ['adaptive', ...fixed]
    assert.deepEqual(config.ratios.map(r => r.value), ratios)
    for (const { value: tier } of config.tiers) {
      for (const ratio of ratios) {
        const size = tier.toUpperCase() === tier ? tier.toLowerCase() : tier.toUpperCase()
        const index = fixed.indexOf(ratio)
        const expected = id === magi ? { size:magiPixels[index] }
          : seedance.includes(id) && !id.endsWith('2.6') ? { size:index < 0 ? tier : seedancePixels[tier][index] }
          : { size:tier, ratio }
        assert.deepEqual(resolveDimensionApiPatch(config, ratio, size), expected)
        const submitted = await submit(id, { size, ratio, extraParams:{ _uiRatio:'4:3', _uiTier:'wrong', api_key:'do-not-save' } })
        assert.equal(submitted.size, expected.size)
        assert.equal(submitted.ratio, expected.ratio)
        assert.equal(submitted.api_key, undefined)
        assert.equal(submitted._uiRatio, undefined)
        assert.equal(resolveCanvasVideoRatio(id, submitted), ratio)
      }
    }
  }
})

test('首帧与普通参考图分开处理，首尾帧保留清晰度，普通参考图仍可指定竖屏', async t => {
  const submit = mockVideo(t)
  for (const id of [...seedance, ...miniMax]) {
    const size = miniMax.includes(id) ? '768P' : '720p'
    const args = { ratio:'9:16', size }
    const text = await submit(id, args)
    assert.equal(resolveCanvasVideoRatio(id, text), '9:16')
    if (!id.endsWith('-max')) {
      const ref = await submit(id, { ...args, referenceImage:frame })
      assert.equal(resolveCanvasVideoRatio(id, ref), '9:16')
      assert.equal(ref.size, text.size)
      assert.equal(ref.ratio, text.ratio)
      const both = await submit(id, { firstFrame:frame, lastFrame:frame, size:text.size, ratio:text.ratio })
      assert.equal(both.size, size)
      assert.equal(both.ratio, undefined)
    }
    const first = await submit(id, { extraParams:{ ...args, first_frame:frame } })
    assert.equal(first.size, size)
    assert.equal(first.ratio, undefined)
    assert.equal(resolveCanvasVideoRatio(id, first), 'adaptive')
    assert.equal(videoSourceMode(id, { _agentUnlinkedVideoRefs:[{ role:'first_frame' }] }), 'frame')
  }
  for (const id of [...wan, magi]) {
    const first = await submit(id, { firstFrame:frame, ratio:'9:16' })
    assert.equal(resolveCanvasVideoRatio(id, first), '9:16')
  }
})

test('编辑随源时长，延长保留请求时长，普通参考视频保留比例', async t => {
  const submit = mockVideo(t)
  for (const id of [...seedance.slice(3), ...happyWan]) {
    const happy = happyWan.includes(id)
    const key = happy ? 'reference_task_type' : 'omni_reference_task_type'
    const field = profile(id).advancedFields.find(f => f.key === key)
    assert.equal(field.control, 'select')
    assert.deepEqual(field.options.map(o => o.value), ['auto', 'reference', 'edit', 'extend'])
    for (const task of ['auto', 'reference', 'edit', 'extend']) {
      const sent = await submit(id, { extraParams:{ input_reference:clip, [key]:task, seconds:7, size:'720X1280' } })
      const follows = task === 'edit' || task === 'extend'
      assert.equal(sent[key], task)
      assert.equal(sent.seconds, task === 'edit' ? undefined : 7)
      assert.equal(resolveCanvasVideoRatio(id, sent), follows ? 'adaptive' : '9:16')
      if (follows) {
        assert.equal(sent.size, happy ? '720P' : '720p')
        assert.equal(sent.ratio, happy ? 'adaptive' : undefined)
        await assert.rejects(submit(id, { extraParams:{ [key]:task } }), /参考视频/)
      }
    }
    await assert.rejects(submit(id, { extraParams:{ [key]:'subject' } }), /任务类型/)
  }
})

test('视频像素别名经档位和比例反查，冲突和超范围规格在提交前失败', async t => {
  const submit = mockVideo(t)
  for (const id of [...wan, ...seedance, magi]) {
    const size = id === magi ? '1080×1920' : '720*1280'
    const args = { extraParams:{ size } }
    const sent = await submit(id, args)
    const normalized = wan.includes(id) || id.endsWith('2.6')
    assert.equal(sent.ratio, normalized ? '9:16' : undefined)
    assert.equal(sent.size, normalized ? (wan.includes(id) ? '720P' : '720p') : size.replace(/[*×]/, 'x'))
    assert.equal(resolveCanvasVideoRatio(id, { size, ratio:'16:9', _uiRatio:'4:3' }), '9:16')
    await assert.rejects(submit(id, { size, ratio:'16:9' }), /冲突/)
    await assert.rejects(submit(id, { size:'111x222' }), /不支持所选分辨率/)
    await assert.rejects(submit(id, { ratio:'5:4' }), /不支持所选视频比例/)
  }
  assert.equal((await submit(seedance[0], { size:'720x1280', resolution:'720P' })).size, '720x1280')
  await assert.rejects(submit(seedance[0], { size:'720x1280', resolution:'1080p' }), /冲突/)
  await assert.rejects(submit(happyWan[0], { extraParams:{ size:'480p', resolution:'720P' } }), /冲突/)
  assert.equal((await submit(happyWan[0], { size:'480p', extraParams:{ resolution:'720P' } })).size, '480P')
  for (const id of [seedance[1], seedance[2], seedance[4]]) {
    assert.deepEqual(profile(id).dimensionConfig.tiers.map(t => t.value), ['480p', '720p'])
    assert.equal(resolveCanvasVideoRatio(id, { size:'1080x1920' }), '9:16')
    for (const size of ['1080P', '1080x1920']) {
      await assert.rejects(submit(id, { extraParams:{ size } }), /不支持所选分辨率/)
    }
  }
})

test('MiniMax 历史档位、Magi-2 固定像素和其他型号的兼容请求', async t => {
  const submit = mockVideo(t)
  for (const id of miniMax) {
    for (const resolution of ['720p', '1080P', '768p']) {
      const sent = await submit(id, { resolution, ratio:'9:16' })
      assert.equal(sent.size, '768P')
      assert.equal(sent.ratio, '9:16')
    }
    assert.equal((await submit(id, { size:'480p' })).size, '480P')
  }
  await assert.rejects(submit(miniMax[1], { size:'2k' }), /不支持所选分辨率/)
  const options = profile(magi).advancedFields.find(f => f.key === 'omni_reference_task_type').options
  assert.deepEqual(options.map(o => o.value), ['auto'])
  for (const task of ['edit','extend','subject']) {
    await assert.rejects(submit(magi, { extraParams:{ omni_reference_task_type:task } }), /auto/)
  }
  const sent = await submit(magi, { ratio:'9:16', extraParams:{ resolution:'1080P', omni_reference_task_type:'auto' } })
  assert.equal(sent.size, '1080x1920')
  assert.equal(sent.omni_reference_task_type, 'auto')
  assert.equal((await submit('alibaba/wan3.0-preview', { size:'720p' })).size, '720P')
  assert.equal((await submit('alibaba/happyhorse-1.1-i2v', { size:'720p', firstFrame:frame, ratio:'9:16' })).ratio, '9:16')
  assert.equal((await submit('future/video', { size:'4K' })).size, '4K')
  assert.equal(resolveCanvasVideoRatio('future/video', {}), 'adaptive')
})

async function videoStudio(t) {
  const studio = await makeMockStudio({ extraModels:[...catalog, {
    id:'other/video-motion', api_types:['videos'], output_modalities:['video'], input_modalities:['text'],
    supported_params:['prompt','size','camera_motion','frame_rate','first_frame','watermark'],
  }], pollMs:1, downloadDelay:1 })
  const { store, config, workspace, calls } = studio
  t.after(() => {
    studio.close()
    assert.deepEqual(calls.blocked, [])
  })
  const ctx = { get(name) {
    if (name === 'workingDirectory') return { defaultDirectory:workspace, get:() => workspace }
    if (name === 'credentials') return { resolve:async () => ({ value:'sk-test-offline-only' }) }
  } }
  const tool = createGenerateVideoTool(ctx, config, store)
  const chat = async args => {
    const job = await tool.execute({ ...args, wait:true }, { agent:{}, signal:new AbortController().signal })
    const summary = tool.output.render(args, job)[0].text
    return { node:store.findNodeByTaskId(job.taskId), submitted:job.submittedParams, summary }
  }
  const post = async (path, data, expected = 'completed') => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method:'POST', url:'/api/lyrouter-media' + path, headers:{ 'content-type':'application/json' },
    })
    let status, body
    await studio.handler(req, { writeHead(code) { status = code }, end(chunk) { body = JSON.parse(String(chunk)) } })
    if (expected === 400) {
      assert.equal(status, 400, JSON.stringify(body))
      return body
    }
    assert.equal(status, path === '/nodes/draft' ? 200 : 202, JSON.stringify(body))
    if (status === 200) return body.node
    const node = await until(() => {
      const current = store.getNode(body.node.id)
      return ['completed','failed'].includes(current.status) && current
    })
    assert.equal(node.status, expected, node.error)
    return node
  }
  return { ...studio, chat, post }
}

test('非目标型号保留目录已声明的标量选项，未知字段与凭证不写入结果', async t => {
  const { calls, post } = await videoStudio(t)
  const model = 'other/video-motion'
  const params = { size:'720p', camera_motion:'pan', frame_rate:24 }
  const card = await post('/tasks/video', {
    prompt:'海风', model, params, extraParams:{ apiKey:'sk-test-offline-only', unrelated:'ignore' },
  })
  assert.deepEqual(card.params, { ...params, watermark:false })
  await post('/nodes/' + card.id + '/run', {})
  assert.deepEqual(calls.videos[1], calls.videos[0])
})

test('聊天视频在画布独立生成和草稿重跑时沿用实际提交规格', async t => {
  const { calls, chat, post } = await videoStudio(t)
  const cases = [
    [miniMax[0], { size:'768p', ratio:'9:16' }, '9:16'],
    [miniMax[1], { size:'768p', ratio:'9:16', firstFramePath:frame }, 'adaptive', 'frame'],
    [miniMax[0], { size:'768p', ratio:'9:16', lastFramePath:frame }, 'adaptive', 'last'],
    [happyWan[0], { lastFramePath:frame }, 'adaptive'],
    [seedance[1], { size:'720P', ratio:'9:16', referenceImagePath:frame }, '9:16'],
    [seedance[3], { size:'720x1280', inputReferencePath:clip, extraParams:{ omni_reference_task_type:'edit' } }, 'adaptive', 'edit'],
    [seedance[5], { size:'4K', ratio:'9:16', firstFramePath:frame }, 'adaptive', 'frame'],
    [happyWan[0], {}, 'adaptive'],
    [happyWan[1], { size:'720x1280', inputReferencePath:clip, extraParams:{ reference_task_type:'extend' } }, 'adaptive', 'extend'],
    [wan[0], { size:'720x1280' }, '9:16'],
    [magi, { resolution:'1080P', ratio:'9:16' }, '9:16'],
  ]
  for (const [model, args, expected, source] of cases) {
    const before = calls.videos.length
    const common = { model, prompt:'海边' }
    const { node:initial, submitted, summary } = await chat({
      ...common, ...args, seconds:7,
      extraParams:{ ...args.extraParams, apiKey:'sk-test-offline-only', unrelated:'ignore', _uiRatio:'4:3' },
    })
    const wire = calls.videos[before]
    const label = source === 'frame' ? '跟随首帧' : source === 'last' ? '跟随尾帧' : source ? '跟随源视频' : expected === 'adaptive' ? '自适应' : expected
    assert.ok(summary.includes('比例: ' + label), summary)
    assert.doesNotMatch(summary, /sk-test-offline-only|unrelated|_uiRatio|data:image/)
    const { model:id, prompt, input_reference, reference_image, first_frame, last_frame, ...options } = wire
    if (args.lastFramePath) {
      assert.equal(first_frame, undefined)
      assert.equal(last_frame, args.lastFramePath)
      assert.equal(wire.ratio, model === miniMax[0] ? undefined : 'adaptive')
    }
    assert.deepEqual(submitted, options, model)
    const params = resolveDockDimensions(profile(model).dimensionConfig, initial.params)
    const standalone = await post('/tasks/video', { ...common, params })
    const draft = await post('/nodes/draft', { ...common, kind:'video', params })
    const rerun = await post('/nodes/' + draft.id + '/run', {})
    for (const node of [initial, standalone, draft, rerun]) {
      assert.equal(node.aspectRatio, expected, model)
      assert.equal(node.dimensionSource, source, model)
      for (const key of ['size','ratio','seconds','omni_reference_task_type','reference_task_type']) {
        assert.equal(node.params[key], wire[key], model + ' ' + key)
      }
      assert.doesNotMatch(JSON.stringify(node.params), /sk-test-offline-only|unrelated|_uiRatio|data:image/)
    }
    assert.deepEqual(calls.videos.slice(before), [wire, wire, wire], model)
  }
})

test('Seedance 草稿修改素材角色后重跑，首帧自适应和参考图固定比例不串用', async t => {
  const { store, seedImage, post, calls } = await videoStudio(t)
  const source = await seedImage('base', { x:0, y:0 })
  const draft = await post('/nodes/draft', {
    kind:'video', model:seedance[3], prompt:'周末',
    params:{ size:'720x1280', _uiRatio:'16:9', ratio:'4:3' },
    connectFrom:[{ sourceNodeId:source.id, role:'first_frame' }],
  })
  assert.equal(draft.aspectRatio, 'adaptive')
  assert.equal(draft.dimensionSource, 'frame')
  const [edge] = store.getIncomingEdges(draft.id)
  await store.updateEdgeRole(edge.id, 'reference_image')
  assert.equal(store.getNode(draft.id).aspectRatio, '9:16')
  const path = '/nodes/' + draft.id + '/run'
  const fixedCard = await post(path, { params:resolveDockDimensions(profile(draft.model).dimensionConfig, draft.params) })
  assert.equal(fixedCard.aspectRatio, '9:16')
  assert.equal(calls.videos[0].size, '720x1280')
  await store.updateEdgeRole(edge.id, 'first_frame')
  const adaptiveCard = await post(path, {})
  assert.equal(adaptiveCard.aspectRatio, 'adaptive')
  assert.equal(adaptiveCard.dimensionSource, 'frame')
  assert.equal(calls.videos[1].size, '720p')
  assert.equal(calls.videos[1].ratio, undefined)
})

test('历史视频的宽高和比例别名在直接重做与选择器重做时一致', async t => {
  const { store, post, calls } = await videoStudio(t)
  for (const [model, params, size, ratio] of [
    [seedance[3], { size:'480P', aspect_ratio:'9:16' }, '480x854', undefined],
    [happyWan[0], { size:'480P', aspect_ratio:'9:16' }, '480P', '9:16'],
    [wan[0], { resolution:'720x1280', ratio:'16:9' }, '720P', '9:16'],
  ]) {
    const card = await post('/nodes/draft', { kind:'video', prompt:'海风', model, params })
    await store.patchNode(card.id, { status:'completed' })
    await post('/nodes/' + card.id + '/run', {})
    const wire = calls.videos.at(-1)
    assert.equal(wire.size, size)
    assert.equal(wire.ratio, ratio)
    await post('/tasks/video', { prompt:'海风', model, params:resolveDockDimensions(profile(model).dimensionConfig, params) })
    assert.deepEqual(calls.videos.at(-1), wire)
  }
})

test('视频高级参数的比例别名生效，不可覆盖明确的画幅或任务', async t => {
  const { post, calls } = await videoStudio(t)
  for (const model of [seedance[3], seedance[4], ...happyWan]) {
    const input = { prompt:'海风', model, extraParams:{ aspect_ratio:'9:16' } }
    const result = await post('/tasks/video', input)
    assert.equal(result.aspectRatio, '9:16')
    const key = happyWan.includes(model) ? 'reference_task_type' : 'omni_reference_task_type'
    const err = await post('/tasks/video', { ...input, params:{ [key]:'edit', input_reference:clip },
      extraParams:{ [key]:'reference' } }, 400)
    assert.match(err.error, /冲突/)
  }
  const failed = await post('/tasks/video', {
    prompt:'海风', model:wan[0], params:{ ratio:'16:9', aspect_ratio:'9:16' },
  }, 'failed')
  assert.match(failed.error, /冲突/)
  assert.equal(calls.videos.length, 4)
})

test('直接重跑旧视频识别档位别名，失败重试和新草稿不自动抹掉显式冲突', async t => {
  const { store, post, calls } = await videoStudio(t)
  const common = { model:seedance[3], kind:'video', prompt:'行云' }
  for (const params of [{ _uiTier:'480P', _uiRatio:'9:16' }, { resolution:'480p', aspect_ratio:'9:16' }]) {
    const draft = await post('/nodes/draft', { ...common, params })
    const rendered = await post('/nodes/' + draft.id + '/run', {})
    assert.equal(rendered.aspectRatio, '9:16')
    assert.equal(calls.videos.at(-1).size, '480x854')
  }
  const old = await post('/nodes/draft', { ...common, model:seedance[1], params:{ size:'1080x1920' } })
  await store.patchNode(old.id, { status:'completed' })
  const error = await post('/nodes/' + old.id + '/run', {}, 400)
  assert.match(error.error, /重新选择/)
  const params = { size:'720x1280', ratio:'16:9' }
  const draft = await post('/nodes/draft', { ...common, model:wan[0], params })
  for (const body of [{}, { params }]) {
    const failed = await post('/nodes/' + draft.id + '/run', body, 'failed')
    assert.match(failed.error, /冲突/)
  }
  assert.equal(calls.videos.length, 2)
})
