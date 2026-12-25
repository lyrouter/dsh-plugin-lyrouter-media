import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { LyRouterClient } from '../dist/client.js'
import { LyRouterApiError, shouldRetryWithImageHostOnUpstreamError } from '../dist/reference-contract.js'
import { resolveDimensionApiPatch, resolveModelParamProfile } from '../dist/param-profiles.js'
import { videoCanvasWarning } from '../dist/canvas-params.js'
import { createListMediaModelsTool } from '../dist/tools/list-models.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { createQueryVideoTool } from '../dist/tools/query-video.js'
import { createGenerateImageTool } from '../dist/tools/generate-image.js'
import { createEditImageTool } from '../dist/tools/edit-image.js'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const seedance = 'bytedance/doubao-seedance-2.6'
const flash = 'bytedance/doubao-seedance-2.6-flash'
const qwen = 'qwen/qwen-image-3.0'
const image = { model:qwen, prompt:'海面' }
const catalog = [
  ...[seedance, flash, 'bytedance/doubao-seedance-2.5-flash','bytedance/doubao-seedance-2.0'].map(id => ({
    id, api_types:['videos'], input_modalities:['text','image','video','audio'], output_modalities:['video'], supported_params:[],
  })),
  ...[qwen,'openai/gpt-image-2','openai/gpt-image-2.6-sunburst','minimax/minimax-h3-image'].map(id => ({
    id, api_types:['images','images_generations','images_edits'], input_modalities:['text','image'], output_modalities:['image'],
  })),
]
const urls = (n, ext) => Array.from({ length:n }, (_, i) => 'https://assets.example.invalid/' + (n-i) + '.' + ext)
const images = urls(3, 'jpg'), clips = urls(2, 'mp4'), sounds = urls(2, 'wav')
const task = omni_reference_task_type => ({ omni_reference_task_type })

async function setup(t) {
  const studio = await makeMockStudio({ extraModels:catalog, imageDelay:0, pollMs:1, downloadDelay:1 })
  const { config, store, workspace } = studio
  t.after(() => {
    studio.close()
    assert.deepEqual(studio.calls.blocked, [])
  })
  const ctx = { get(name) {
    if (name === 'workingDirectory') return { defaultDirectory:workspace, get:() => workspace }
    if (name === 'credentials') return { resolve:async () => ({ value:'sk-test-offline-only' }) }
  }}
  const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'sk-test-offline-only' }, config)
  const run = factory => args => factory(ctx, config, store).execute(args, { agent:{}, signal:new AbortController().signal })
  return {
    ...studio, client, list:run(createListMediaModelsTool), video:run(createGenerateVideoTool),
    renderVideo:createGenerateVideoTool(ctx, config, store).output.render,
    image:run(createGenerateImageTool), edit:run(createEditImageTool),
    async post(path, params, expected = 202) {
      const req = Readable.from([Buffer.from(JSON.stringify(params))])
      Object.assign(req, { method:'POST', url:'/api/lyrouter-media' + path, headers:{ 'content-type':'application/json' } })
      let status, body
      await studio.handler(req, { writeHead(code) { status = code }, end(chunk) { body = JSON.parse(String(chunk)) } })
      assert.equal(status, expected, JSON.stringify(body))
      if (status !== 202) return body
      return until(() => {
        const node = store.getNode(body.node.id)
        return ['completed','failed'].includes(node.status) && node
      })
    },
  }
}

test('Seedance 2.5 Flash 混用首尾帧和三张参考图时，聊天、画布和客户端都不提交', async t => {
  const s = await setup(t)
  const video = { model:'bytedance/doubao-seedance-2.5-flash', prompt:'雨中森林', size:'480p', seconds:5 }
  const refs = urls(5, 'png')
  const extraParams = { first_frame:refs[0], last_frame:refs[1], reference_image:refs.slice(2) }
  const conflict = /首尾帧.*参考图/
  await assert.rejects(s.video({ ...video, wait:false, firstFramePath:refs[0], lastFramePath:refs[1],
    referenceImagePaths:refs.slice(2) }), conflict)
  await assert.rejects(s.client.submitVideoTask({ ...video, extraParams }), conflict)
  const rejected = await s.post('/tasks/video', { ...video, extraParams })
  assert.equal(rejected.status, 'failed')
  assert.match(rejected.error, conflict)
  assert.equal(s.calls.videos.length, 0)
  assert.deepEqual(s.calls.blocked, [])
  await s.client.submitVideoTask({ ...video, referenceImages:refs })
  assert.deepEqual(s.calls.videos[0].reference_image, refs)
  assert.ok(!('first_frame' in s.calls.videos[0]) && !('last_frame' in s.calls.videos[0]))
  await s.client.submitVideoTask({ ...video, firstFrame:refs[0], lastFrame:refs[1] })
  const wire = s.calls.videos[1]
  assert.deepEqual([wire.first_frame, wire.last_frame, wire.size, wire.seconds], [refs[0],refs[1],'480p',5])
  assert.ok(!('reference_image' in wire) && !('ratio' in wire))
})

test('Seedance 角色互斥覆盖连线、聊天路径与高级参数，不改变其他型号', async t => {
  const s = await setup(t)
  for (const version of ['2.0','2.0-mini','2.0-fast','2.5','2.5-flash','2.6','2.6-flash']) {
    const model = 'bytedance/doubao-seedance-' + version
    const first = { _agentUnlinkedVideoRefs:[{ role:'first_frame', path:images[0] }] }
    assert.match(videoCanvasWarning(model, first, ['reference_image']), /首尾帧.*参考图/)
    assert.match(videoCanvasWarning(model, { reference_image:images }, ['first_frame']), /首尾帧.*参考图/)
    assert.match(videoCanvasWarning(model, { _firstFramePath:images[0] }, ['video_reference']), /首尾帧/)
    assert.equal(videoCanvasWarning(model, {}, ['first_frame','last_frame']), undefined)
    assert.equal(videoCanvasWarning(model, {}, ['reference_image','reference_image']), undefined)
    await assert.rejects(s.client.submitVideoTask({ model, prompt:'镜头推进', firstFrame:images[0],
      referenceImages:images.slice(1) }), /首尾帧.*参考图/)
  }
  for (const other of ['other/doubao-seedance-2.5-flash', flash + '-preview', 'other/happywan']) {
    assert.equal(videoCanvasWarning(other, {}, ['first_frame','reference_image']), undefined)
  }
  assert.equal(s.calls.videos.length, 0)
})

test('Seedance 2.6 标准版、Flash 和 Qwen 3.0 精确匹配模型能力', async t => {
  const { client, list } = await setup(t)
  const profiles = await client.listMediaModelProfiles('all')
  assert.deepEqual(profiles.find(p => p.id === qwen).categories, ['image','edit'])
  assert.deepEqual(profiles.find(p => p.id === seedance).dimensionConfig.tiers.map(t => t.value), ['720p','1080p','4k'])
  const profile = profiles.find(p => p.id === flash)
  assert.deepEqual(profile.categories, ['video'])
  assert.equal(profile.dimensionConfig.defaultTier, '720p')
  const seconds = profile.primaryFields.find(f => f.key === 'seconds')
  assert.deepEqual([seconds.min, seconds.max], [4, 30])
  assert.ok(seconds.options.some(o => o.value === -1))
  const item = (await list({ category:'video' })).models.find(m => m.id === flash)
  assert.match(item.displayName, /flash/i)
  assert.match(item.primaryOptionsSummary, /4~30s.*-1.*10 张参考图.*5 段视频.*5 段音频/)
  assert.deepEqual(item.tiers, ['480p','720p','1080p'])
  assert.deepEqual(item.ratios, ['adaptive','16:9','9:16','1:1','4:3','3:4','21:9'])
  for (const key of ['first_frame','last_frame','reference_image','input_reference','reference_audio','generate_audio',
    'omni_reference_task_type','return_last_frame','output_format','seed','watermark']) assert.ok(item.supportedParams.includes(key), key)
  for (const id of [flash + '-preview', 'other/doubao-seedance-2.6-flash', 'other/doubao-seedance-2.6',
    'bytedance/doubao-seedance-2.5', 'bytedance/doubao-seedance-2.0']) {
    const p = resolveModelParamProfile({ ...catalog[0], id })
    assert.deepEqual(p.dimensionConfig.tiers.map(t => t.value), ['480p','720p','1080p'])
    assert.equal(p.supportedParams.includes('reference_audio'), id.startsWith('bytedance/') && !id.endsWith('-preview'))
    assert.equal(p.supportedParams.includes('omni_reference_task_type'), id.endsWith('2.5'))
    await assert.rejects(client.submitVideoTask({ prompt:'海浪', model:id, size:'4K' }), /分辨率/)
  }
  for (const id of [qwen + '-preview', 'alibaba/qwen-image-2.0', 'other/qwen-image-3.0']) {
    const p = resolveModelParamProfile({ ...catalog.find(m => m.id === qwen), id })
    assert.ok(!p.supportedParams.includes('enable_thinking'))
    assert.deepEqual(resolveDimensionApiPatch(p.dimensionConfig, 'auto','1K'), { size:'1K' })
  }
})

for (const { model, tiers, tier, widescreen, cinema, unsupported, maxImages, maxClips } of [
  { model:seedance, tiers:['720p','1080p','4k'], tier:'4k', widescreen:'3840x2160', cinema:'4398*1886',
    unsupported:'480p', maxImages:30, maxClips:10 },
  { model:flash, tiers:['480p','720p','1080p'], tier:'480p', widescreen:'854x480', cinema:'992*432',
    unsupported:'4K', maxImages:10, maxClips:5 },
]) {
  const video = { model, prompt:'海浪' }

  test(model + ' 全部档位、比例与六种任务在最终请求中保留语义', async t => {
    const { client, calls } = await setup(t)
    const config = resolveModelParamProfile(catalog.find(m => m.id === model)).dimensionConfig
    for (const size of tiers) {
      for (const ratio of ['adaptive','16:9','9:16','1:1','4:3','3:4','21:9']) {
        const patch = resolveDimensionApiPatch(config, ratio, size)
        for (const mode of ['text','first','both','reference','edit','extend']) {
          const frame = mode === 'first' || mode === 'both'
          const omni = ['reference','edit','extend'].includes(mode)
          await client.submitVideoTask({ ...video, ...patch, seconds:30,
            firstFrame:frame ? images[0] : undefined, lastFrame:mode === 'both' ? images[1] : undefined,
            inputReference:omni ? clips : undefined, extraParams:omni ? task(mode) : undefined })
          const b = calls.videos.at(-1)
          assert.equal(b.size, size)
          assert.equal(b.ratio, mode === 'text' || mode === 'reference' ? ratio : undefined)
          assert.equal(b.seconds, mode === 'edit' ? undefined : 30)
          assert.equal(b.omni_reference_task_type, omni ? mode : undefined)
          assert.deepEqual(b.input_reference, omni ? clips : undefined)
          assert.equal(b.first_frame, frame ? images[0] : undefined)
          assert.equal(b.last_frame, mode === 'both' ? images[1] : undefined)
        }
      }
    }
    await client.submitVideoTask({ ...video, size:widescreen, seconds:-1 })
    assert.deepEqual(calls.videos.at(-1), { ...video, size:tier, ratio:'16:9', seconds:-1, watermark:false })
  })

  test(model + ' 聊天到画布的多素材保序，含重复输入、最大数量、音频和原生声音', async t => {
    const s = await setup(t)
    const referenceImagePaths = urls(maxImages, 'png'), inputReferencePaths = urls(maxClips, 'mp4'), referenceAudioPaths = urls(maxClips, 'wav')
    referenceImagePaths[2] = referenceImagePaths[0]
    const job = await s.video({ ...video, wait:true, size:tier.toUpperCase(), seconds:8, generateAudio:false, referenceImagePaths,
      inputReferencePaths, referenceAudioPaths, extraParams:task('edit') })
    const expected = { ...video, ...task('edit'), size:tier, reference_image:referenceImagePaths, input_reference:inputReferencePaths,
      reference_audio:referenceAudioPaths, generate_audio:false, watermark:false }
    assert.deepEqual(s.calls.videos[0], expected)
    const node = s.store.findNodeByTaskId(job.taskId)
    assert.equal(node.status, 'completed')
    assert.ok(node.filePath)
    const copy = await s.post('/tasks/video', { ...video, params:node.params })
    assert.equal(copy.status, 'completed', copy.error)
    assert.deepEqual(s.calls.videos[1], expected)
    await s.video({ ...video, wait:false, extraParams:{ ...task('extend'), seconds:4, input_reference:clips, reference_audio:sounds } })
    assert.deepEqual(s.calls.videos[2], { ...video, ...task('extend'), size:'720p', seconds:4,
      input_reference:clips, reference_audio:sounds, watermark:false })
  })

  test(model + ' 从聊天卡片重新生成沿用首次请求参数，冲突 JSON 不会替换素材或清空模式', async t => {
    const s = await setup(t)
    const args = {
      ...video, wait:true, seconds:8, size:'1080p', ratio:'9:16', seed:0, watermark:false,
      inputReferencePaths:clips, referenceAudioPaths:sounds, generateAudio:false, returnLastFrame:true,
      extraParams:{ ...task('reference'), output_format:'mov', prompt:'override', size:'4k', ratio:'1:1', seconds:20,
        seed:123, generate_audio:true, watermark:true, return_last_frame:false, _inputReferencePath:clips[0] },
    }
    await assert.rejects(s.video(args), /seconds.*冲突/)
    args.extraParams.seconds = args.seconds
    await assert.rejects(s.video(args), /generate_audio.*冲突/)
    args.extraParams.generate_audio = args.generateAudio
    assert.equal(s.calls.videos.length, 0)
    const job = await s.video(args)
    const node = s.store.findNodeByTaskId(job.taskId)
    const expected = { ...video, ...task('reference'), output_format:'mov', size:'1080p', ratio:'9:16', seconds:8,
      input_reference:clips, reference_audio:sounds, seed:0, generate_audio:false, watermark:false, return_last_frame:true }
    assert.deepEqual(s.calls.videos[0], expected)
    assert.ok(!('_inputReferencePath' in node.params))
    const res = await s.post('/tasks/video', { ...video, params:node.params })
    assert.equal(res.status, 'completed', res.error)
    assert.deepEqual(s.calls.videos[1], expected)
    for (const extraParams of [task(null), { reference_audio:null }, { reference_audio:[...sounds].reverse() }]) {
      await s.post('/nodes/' + node.id + '/run', { ...video, params:node.params, extraParams }, 400)
    }
    assert.equal(s.calls.videos.length, 2)
  })

  test(model + ' 手填像素、种子和输出格式按模型校验，音视频报错不触发参考图重传', async t => {
    const s = await setup(t)
    for (const [px,size,ratio] of [['1112x834','720p','4:3'], ['1248x1664','1080p','3:4'], [cinema,tier,'21:9']]) {
      await s.client.submitVideoTask({ ...video, size:px, seed:4294967295, extraParams:{ output_format:'mp4' } })
      assert.deepEqual(s.calls.videos.at(-1), { ...video, size, ratio, seed:4294967295, output_format:'mp4', watermark:false })
    }
    for (const extraParams of [{ seed:-2 }, { seed:4294967296 }, { mode:'edit' }, { output_format:'webp' },
      { size:widescreen, ratio:'1:1' }, { return_last_frame:1 }, { generate_audio:'false' }]) {
      await assert.rejects(s.client.submitVideoTask({ ...video, extraParams }))
    }
    assert.equal(s.calls.videos.length, 3)
    for (const param of ['input_reference[0]', 'reference_audio', 'reference_image']) {
      const error = new LyRouterApiError({ phase:'submission', status:400, param, rawMessage:'must be a valid https url', formattedMessage:'invalid URL', action:'submit' })
      assert.equal(shouldRetryWithImageHostOnUpstreamError(error, {
        model, hasUnhostedLocals:true, hostStatus:{ uploadMode:'auto' },
      }), param === 'reference_image')
    }
  })

  test(model + ' 非法视频任务在请求前阻止，聊天与画布均不降级', async t => {
    const s = await setup(t)
    for (const extraParams of [task('edit'), task('extend'), task('subject'), { first_frame:images[0], reference_audio:sounds },
      { first_frame:images[0], reference_image:images[1] }, { first_frame:images[0], input_reference:clips },
      { first_frame:images[0], last_frame:images.slice(1) }, { last_frame:images[1] }, { first_frame:images.slice(0,2) },
      { reference_image:urls(maxImages+1,'jpg') }, { input_reference:urls(maxClips+1,'mp4') },
      { reference_audio:urls(maxClips+1,'wav') }, { reference_audio:[sounds[0], 1] },
      { size:unsupported }, { seconds:3 }, { seconds:31 }, { seconds:5.2 }, { ratio:'8:1' }]) {
      await assert.rejects(s.video({ ...video, wait:false, extraParams }))
      const node = await s.post('/tasks/video', { ...video, extraParams })
      assert.equal(node.status, 'failed', JSON.stringify(extraParams))
    }
    await assert.rejects(s.video({ ...video, inputReferencePath:clips[0], extraParams:{ input_reference:clips } }), /一种方式/)
    assert.equal(s.calls.videos.length, 0)
  })
}

test('Seedance 2.6 Flash 六组 480p 像素预设映射为档位和比例，拒绝 4K 像素', async t => {
  const { client, calls } = await setup(t)
  const video = { model:flash, prompt:'海面' }
  for (const [size, ratio] of [
    ['854x480','16:9'], ['752x560','4:3'], ['640x640','1:1'], ['560x752','3:4'], ['480x854','9:16'], ['992x432','21:9'],
  ]) {
    await client.submitVideoTask({ ...video, size })
    assert.deepEqual(calls.videos.at(-1), { ...video, size:'480p', ratio, watermark:false })
  }
  await assert.rejects(client.submitVideoTask({ ...video, size:'3840x2160' }), /分辨率/)
  await assert.rejects(client.submitVideoTask({ ...video, size:'960x720' }), /分辨率/)
  await assert.rejects(client.submitVideoTask({ ...video, extraParams:{ watermark:'false' } }), /布尔值/)
  assert.equal(calls.videos.length, 6)
})

test('Flash 首帧、编辑和延长忽略旧画幅冲突，普通参考仍检查冲突和档位', async t => {
  const { client, calls, post } = await setup(t)
  const video = { model:flash, prompt:'海边' }
  const old = { size:'1280x720', ratio:'9:16', aspect_ratio:'1:1', seconds:7 }
  for (const mode of ['first','edit','extend']) {
    const refs = mode === 'first' ? { first_frame:images[0] } : { ...task(mode), input_reference:clips }
    await client.submitVideoTask({ ...video, extraParams:{ ...old, ...refs } })
    assert.deepEqual(calls.videos.at(-1), {
      ...video, ...refs, size:'720p', watermark:false, ...(mode === 'edit' ? {} : { seconds:7 }),
    })
  }
  await assert.rejects(client.submitVideoTask({ ...video, referenceImage:images[0], extraParams:old }), /冲突/)
  await assert.rejects(client.submitVideoTask({ ...video, firstFrame:images[0], size:'4K' }), /分辨率/)
  const node = await post('/tasks/video', { ...video, params:{ size:'720p' },
    extraParams:{ duration:20, _firstFramePath:images[0], content:[], images, reference_task_type:'edit' } })
  assert.equal(node.status, 'completed', node.error)
  assert.deepEqual(calls.videos.at(-1), { ...video, size:'720p', ratio:'adaptive', watermark:false })
  assert.equal(calls.videos.length, 4)
})

test('Seedance 2.6 Flash 首帧接管旧横屏像素，聊天、画布重做均过滤旧字段并保留声音和水印', async t => {
  const { video, calls, store, post, renderVideo } = await setup(t)
  const common = { model:flash, prompt:'灯塔' }
  const args = {
    ...common, wait:true, size:'1280x720', ratio:'16:9', seconds:4, firstFramePath:images[0],
    generateAudio:true, watermark:true, seed:-1, returnLastFrame:false,
    extraParams:{
      model:seedance, prompt:'override', size:'4k', resolution:'1080p', ratio:'1:1', aspect_ratio:'16:9', duration:20,
      image:images[1], images, content:[{ type:'text', text:'override' }], enhance_prompt:true, _uiRatio:'4:3',
      generate_audio:false, watermark:false, aigc_watermark:false, return_last_frame:true, seed:8, output_format:'mp4',
    },
  }
  await assert.rejects(video(args), /generate_audio.*冲突/)
  assert.equal(calls.videos.length, 0)
  args.extraParams.generate_audio = args.generateAudio
  const job = await video(args)
  const summary = renderVideo(args, job)[0].text
  assert.match(summary, /720p.*跟随首帧/)
  assert.doesNotMatch(summary, /1280x720|16:9|_uiRatio|override/)
  const options = { size:'720p', seconds:4, generate_audio:true, watermark:true, seed:-1, return_last_frame:false, output_format:'mp4' }
  const expected = { ...common, ...options, first_frame:images[0] }
  assert.deepEqual(job.submittedParams, options)
  const node = store.findNodeByTaskId(job.taskId)
  assert.equal(node.dimensionSource, 'frame')
  assert.equal(node.aspectRatio, 'adaptive')
  const replay = await post('/nodes/' + node.id + '/run', {})
  assert.equal(replay.status, 'completed', replay.error)
  assert.equal(replay.dimensionSource, 'frame')
  assert.equal(replay.aspectRatio, 'adaptive')
  assert.deepEqual(calls.videos, [expected, expected])
})

test('Qwen 3.0 生成和改图保留响应格式与种子，错误参数不提交', async t => {
  const s = await setup(t)
  await assert.rejects(s.image({ ...image, prompt:'   ' }), /提示词/)
  await assert.rejects(s.edit({ model:qwen, imagePath:images[0] }), /提示词/)
  for (const response_format of ['url','b64_json']) {
    const args = { ...image, size:'1024*768', n:2, extraParams:{ response_format, seed:0, prompt:'override' } }
    await s.image(args)
    await s.edit({ ...args, imagePath:images[0] })
    const expected = { ...image, size:'1024x768', n:2, seed:0, response_format, watermark:false }
    assert.deepEqual(s.calls.images.at(-2), expected)
    assert.deepEqual(s.calls.images.at(-1), { ...expected, image:images[0] })
  }
  for (const extraParams of [{ seed:-1 }, { seed:2147483648 }, { negative_prompt:2 }, { response_format:'jpg' }]) {
    await assert.rejects(s.image({ ...image, extraParams }))
  }
  assert.equal(s.calls.images.length, 4)
})

test('Qwen 生成与改图尺寸矩阵、自动模式、扩写与三图顺序', async t => {
  const s = await setup(t)
  const ratios = ['1:1','16:9','9:16','4:3','3:4','3:2','2:3','21:9']
  const expected = {
    '1K':['1024x1024','1280x720','720x1280','1152x864','864x1152','1248x832','832x1248','1536x640'],
    '2K':['2048x2048','2560x1440','1440x2560','2304x1728','1728x2304','2496x1664','1664x2496','3024x1296'],
  }
  for (const editing of [false,true]) {
    const submit = editing ? opts => s.edit({ ...image, imagePath:images[0], extraImagePaths:images.slice(1), ...opts }) :
      opts => s.image({ ...image, ...opts })
    for (const size of [undefined,'1K','2K']) {
      for (const aspectRatio of size ? [undefined, ...ratios] : [undefined]) {
        const mode = editing ? 'direct' : 'agent'
        await submit({ ...(size && { size }), ...(aspectRatio && { aspectRatio }), n:6, extraParams:{ enable_thinking:false, prompt_extend:true, prompt_extend_mode:mode } })
        assert.equal(s.calls.imagePaths.at(-1), '/v1/images/' + (editing ? 'edits' : 'generations'))
        assert.deepEqual(s.calls.images.at(-1), { ...image, n:6, watermark:false, enable_thinking:false,
          prompt_extend:true, prompt_extend_mode:mode, ...(editing ? { image:images } : {}),
          ...(size ? { size:expected[size][ratios.indexOf(aspectRatio ?? '1:1')] } : {}) })
      }
    }
  }
  await s.image({ ...image, extraParams:{ size:'2K', aspect_ratio:'16:9' } })
  assert.equal(s.calls.images.at(-1).size, '2560x1440')
  await s.image({ ...image, size:'auto' })
  assert.ok(!('size' in s.calls.images.at(-1)))
})

test('聊天生图、改图与视频先拦截计费冲突，不读取素材、不上传、不提交', async t => {
  const s = await setup(t)
  const originalFetch = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => { requests++; throw new Error('意外请求') }
  try {
    for (const model of [qwen,'openai/gpt-image-2','openai/gpt-image-2.6-sunburst','minimax/minimax-h3-image']) {
      const args = { ...image, model, n:1, extraParams:{ n:2 } }
      await assert.rejects(s.image(args), /n.*冲突/)
      await assert.rejects(s.edit({ ...args, imagePath:'missing.png' }), /n.*冲突/)
    }
    for (const model of ['qwen/happywan','bytedance/doubao-seedance-2.5-flash',seedance,flash]) {
      const args = { model, prompt:'海面', firstFramePath:'missing.png', wait:false }
      await assert.rejects(s.video({ ...args, seconds:5, extraParams:{ seconds:30 } }), /seconds.*冲突/)
      await assert.rejects(s.video({ ...args, generateAudio:false, extraParams:{ generate_audio:true } }), /generate_audio.*冲突/)
      await assert.rejects(s.video({ ...args, extraParams:{ generate_audio:'false' } }), /generate_audio.*true/)
      await assert.rejects(s.video({ ...args, extraParams:{ seconds:'30' } }), /seconds.*数字/)
    }
    await assert.rejects(s.video({ model:'qwen/happywan', prompt:'海面', seconds:5, extraParams:{ duration:30 } }), /seconds.*冲突/)
    await assert.rejects(s.image({ ...image, n:1, extraParams:{ n:null } }), /n.*冲突/)
    assert.equal(requests, 0)
    assert.equal(s.store.getSnapshot().nodes.length, 0)
  } finally { globalThis.fetch = originalFetch }
})

test('聊天计费参数支持单传和同值双传，保持编辑继承时长及模型限幅', async t => {
  const s = await setup(t)
  for (const mode of ['top','extra','both']) {
    const top = mode !== 'extra'
    const extra = mode !== 'top'
    const count = { ...(top && { n:2 }), ...(extra && { extraParams:{ n:2 } }) }
    await s.image({ ...image, model:'openai/gpt-image-2', ...count })
    await s.edit({ ...image, imagePath:images[0], ...count })
    assert.deepEqual(s.calls.images.slice(-2).map(wire => wire.n), [2,2])
    for (const model of ['qwen/happywan','bytedance/doubao-seedance-2.5-flash',seedance,flash]) {
      await s.video({ model, prompt:'海面', wait:false,
        ...(top && { seconds:5, generateAudio:false }),
        ...(extra && { extraParams:{ seconds:5, generate_audio:false } }) })
      const wire = s.calls.videos.at(-1)
      assert.equal(wire.seconds, 5)
      assert.equal(wire.generate_audio, false)
    }
  }
  await s.video({ model:seedance, prompt:'海面', wait:false, inputReferencePath:clips[0],
    seconds:5, extraParams:{ ...task('edit'), seconds:25 } })
  assert.ok(!('seconds' in s.calls.videos.at(-1)))
  await s.video({ model:'bytedance/doubao-seedance-2.0', prompt:'海面', wait:false,
    seconds:30, extraParams:{ seconds:30 } })
  assert.equal(s.calls.videos.at(-1).seconds, 15)
})

test('聊天视频生成与查询工具说明实际下载容器，不再承诺只保存 MP4', async t => {
  const { config } = await setup(t)
  const generate = createGenerateVideoTool({}, config)
  const query = createQueryVideoTool({}, config)
  for (const tool of [generate,query]) assert.match(tool.parameters.properties.outputPath.description, /MP4.*MOV.*WebM/)
  assert.doesNotMatch(generate.parameters.properties.wait.description + query.description, /download (?:the resulting )?MP4/i)
})

test('画布时长、生成声音与张数冲突在创建任务前拦截，包括重做和旧时长别名', async t => {
  const { post, calls, store } = await setup(t)
  const conflict = async (path, data, key) => {
    const before = [calls.images.length, calls.videos.length, store.getSnapshot().nodes.length]
    const rejected = await post(path, data, 400)
    assert.match(rejected.error, new RegExp(key + '.*冲突'))
    assert.deepEqual([calls.images.length, calls.videos.length, store.getSnapshot().nodes.length], before)
  }
  for (const model of [seedance, flash, 'qwen/happywan', 'qwen/wan3.0-video', 'bytedance/doubao-seedance-2.5-flash', 'sandai/magi-2']) {
    const video = { model, prompt:'海面', params:{ seconds:5, generate_audio:false } }
    for (const extraParams of [{ seconds:30 }, { generate_audio:true }, { seconds:null }]) {
      await conflict('/tasks/video', { ...video, extraParams }, Object.keys(extraParams)[0])
    }
  }
  await conflict('/tasks/video', { model:seedance, prompt:'海面', params:{ duration:5 }, extraParams:{ seconds:30 } }, 'seconds')
  await conflict('/tasks/video', { model:'qwen/happywan', prompt:'海面', params:{ seconds:5 }, extraParams:{ duration:30 } }, 'seconds')
  for (const extraParams of [{ seconds:'30' }, { generate_audio:'false' }]) {
    await post('/tasks/video', { model:'qwen/happywan', prompt:'海面', extraParams }, 400)
  }
  await post('/tasks/image', { ...image, extraParams:{ n:'6' } }, 400)
  for (const model of [qwen, 'openai/gpt-image-2', 'minimax/minimax-h3-image']) {
    const data = { ...image, model, params:{ n:1 }, extraParams:{ n:6 } }
    await conflict('/tasks/image', data, 'n')
    await conflict('/tasks/edit', { ...data, imagePath:images[0] }, 'n')
  }
  const video = await post('/tasks/video', { model:seedance, prompt:'海面', extraParams:{ seconds:10, generate_audio:false } })
  assert.equal(video.status, 'completed', video.error)
  assert.equal(calls.videos[0].seconds, 10)
  assert.equal(calls.videos[0].generate_audio, false)
  await conflict('/nodes/' + video.id + '/run', { extraParams:{ generate_audio:true } }, 'generate_audio')
  const card = await post('/tasks/image', { ...image, params:{ n:2 }, extraParams:{ n:2 } })
  assert.equal(card.status, 'completed', card.error)
  assert.equal(calls.images[0].n, 2)
  await conflict('/nodes/' + card.id + '/run', { extraParams:{ n:6 } }, 'n')
  assert.equal(store.getNode(card.id).params.n, 2)
  assert.equal(store.getNode(card.id).status, 'completed')
})

test('视频编辑沿用源时长，不让已隐藏的旧秒数与扩展参数阻断提交', async t => {
  const { post, calls } = await setup(t)
  const video = await post('/tasks/video', {
    model:seedance, prompt:'海面', params:{ ...task('edit'), seconds:5 },
    extraParams:{ seconds:20, input_reference:clips[0] },
  })
  assert.equal(video.status, 'completed', video.error)
  assert.equal(calls.videos[0].seconds, undefined)
})

test('Qwen 画布生图、改图与重跑保存正确比例，模型仍然只接收像素尺寸', async t => {
  const s = await setup(t)
  const params = { _uiRatio:'16:9', _uiTier:'1K', size:'1280x720', n:1 }
  const source = await s.post('/tasks/image', { ...image, params })
  assert.equal(source.status, 'completed', source.error)
  assert.equal(source.aspectRatio, '16:9')
  const edit = await s.post('/tasks/edit', { ...image, params, parentNodeIds:[source.id] })
  assert.equal(edit.status, 'completed', edit.error)
  assert.equal(edit.aspectRatio, '16:9')
  const rerun = await s.post('/nodes/' + edit.id + '/run', { ...image, params:{ size:'1440x2560' } })
  assert.equal(rerun.status, 'completed', rerun.error)
  assert.equal(rerun.aspectRatio, '9:16')
  assert.deepEqual(s.calls.images.map(body => body.size), ['1280x720','1280x720','1440x2560'])
  for (const body of s.calls.images) {
    for (const key of ['aspect_ratio','aspectRatio','ratio','_uiRatio','_uiTier']) assert.ok(!(key in body), key)
  }
})

test('Qwen 拒绝多余素材、蒙版、改图 agent 模式及不合法的像素和张数', async t => {
  const s = await setup(t)
  for (const args of [{ n:0 }, { n:7 }, { n:1.5 }, { size:'1024x100' }, { size:'4096x2048' }, { size:'4608x512' },
    { size:'4K' }, { extraParams:{ image:images } }, { extraParams:{ prompt_extend_mode:'invalid' } }]) {
    await assert.rejects(s.image({ ...image, ...args }))
  }
  for (const args of [{ n:7 }, { maskPath:images[1] }, { extraImagePaths:images }, { extraParams:{ prompt_extend_mode:'agent' } }]) {
    await assert.rejects(s.edit({ ...image, imagePath:images[0], ...args }))
  }
  const node = await s.post('/tasks/edit', { ...image, imagePath:images[0], params:{ prompt_extend_mode:'agent' } })
  assert.equal(node.status, 'failed')
  assert.equal(s.calls.images.length, 0)
})

test('Qwen 聊天同一张源图引用三次，画布重跑保留全部位置', async t => {
  const s = await setup(t)
  const source = await s.seedImage('repeat', { x:0, y:0 })
  const path = source.filePaths[0]
  const result = await s.edit({ ...image, imagePath:path, extraImagePaths:[path,path], size:'2K', aspectRatio:'4:3' })
  const original = s.calls.images[0]
  const edited = s.store.findNodeByFilePath(result.filePaths[0])
  assert.equal(edited.params._agentUnlinkedImageRefs.length, 2)
  const rerun = await s.post('/nodes/' + edited.id + '/run', { ...image, params:edited.params })
  assert.equal(rerun.status, 'completed', rerun.error)
  assert.deepEqual(s.calls.images[1], original)
  assert.equal(original.image.length, 3)
  assert.equal(original.size, '2304x1728')
})
