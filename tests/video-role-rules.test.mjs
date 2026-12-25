import assert from 'node:assert/strict'
import test from 'node:test'
import {
  canvasExtraParams, resolveModelParamProfile, videoOverrideError, videoReferenceError, videoReferenceProfile,
} from '../dist/param-profiles.js'
import { ReferenceContractError, validateVideoReferencePreFlight } from '../dist/reference-contract.js'
import { hasLastFrame, resolveVideoDimensions, videoSourceMode } from '../dist/video-dimensions.js'

const seedance = version => 'bytedance/doubao-seedance-' + version
const happy = ['qwen/happywan', 'qwen/happywan-prime']
const wan = ['qwen/wan3.0-video', 'qwen/wan3.0-video-prime']
const h3 = 'minimax/minimax-h3', max = h3 + '-max', magi = 'sandai/magi-2'

// Independent fixtures from each vendor's media-combination tables and the
// supported gateway route. H3 Max starts with a conservative first-frame route.
const models = [
  ...['2.0', '2.0-fast', '2.0-mini'].map(v => [seedance(v), 9, 3, 3]),
  ...['2.5', '2.6'].map(v => [seedance(v), 30, 10, 10]),
  ...['2.5-flash', '2.6-flash'].map(v => [seedance(v), 10, 5, 5]),
  ...happy.map(id => [id, 50, 10, 10]), ...wan.map(id => [id, 10, 5, 5]),
  [magi, 10, 5, 5], [h3, 9, 3, 3], [max, 0, 0, 0],
]

const blank = { first: 0, last: 0, images: 0, videos: 0, audios: 0 }
const urls = (count, ext) => Array.from({ length: count }, (_, i) => 'https://assets.example.invalid/' + i + '.' + ext)

function check(model, counts, allowed, task) {
  const media = { ...blank, ...counts }
  const warning = videoReferenceError(model, media, task)
  const run = () => validateVideoReferencePreFlight({
    model, taskType: task,
    firstFrameInputs: urls(media.first, 'png'), lastFrameInputs: urls(media.last, 'jpg'),
    referenceImageInputs: urls(media.images, 'webp'), inputReferenceInputs: urls(media.videos, 'mp4'),
    referenceAudioInput: urls(media.audios, 'wav'),
  })
  const name = JSON.stringify({ model, counts, task })
  if (allowed) {
    assert.equal(warning, undefined, name)
    assert.doesNotThrow(run, name)
  } else {
    assert.ok(warning, name)
    assert.throws(run, err => err instanceof ReferenceContractError && err.message === warning, name)
  }
}

test('14 款视频模型的 32 种角色组合在画布和上传前预检结果一致', () => {
  for (const [model] of models) {
    for (let bits = 0; bits < 32; bits++) {
      const [first, last, images, videos, audios] = [1, 2, 4, 8, 16].map(mask => Number(Boolean(bits & mask)))
      const refs = images + videos + audios
      const legal = model === max ? !last && !refs
        : first || last ? !refs && (first || happy.includes(model) || model === h3)
        : !model.includes('seedance-2.0') || !audios || images || videos
      check(model, { first, last, images, videos, audios }, legal)
    }
    check(model, { first: 2 }, false)
    check(model, { first: 1, last: 2 }, false)
    check(model, { first: 1, last: 1, images: 3 }, false)
    check(model, { images: 5 }, model !== max)
  }
})

test('图片、视频和音频分别验证上限，MiniMax H3 还需验证总量', () => {
  for (const [model, images, videos, audios] of models) {
    const profile = videoReferenceProfile(model)
    assert.deepEqual([profile.maxImages, profile.maxVideos, profile.maxAudios], [images, videos, audios])
    const fields = resolveModelParamProfile({ id: model, output_modalities: ['video'] }).supportedParams
    for (const field of ['reference_image', 'reference_audio', 'input_reference', 'last_frame']) {
      assert.equal(fields.includes(field), model !== max, model + ' ' + field)
    }
    for (const [role, limit] of Object.entries({ images, videos, audios })) {
      const base = role === 'audios' && model.includes('seedance-2.0') ? { images: 1 } : {}
      check(model, { ...base, [role]: limit }, true)
      check(model, { ...base, [role]: limit + 1 }, false)
    }
  }
  check(h3, { images: 9, videos: 2, audios: 1 }, true)
  check(h3, { images: 9, videos: 3, audios: 1 }, false)
})

test('HappyWan 延长只收视频，编辑允许图和音频，Seedance 的延长规则独立', () => {
  for (const model of happy) {
    check(model, { last: 1 }, true, 'auto')
    check(model, { last: 1 }, false, 'reference')
    check(model, {}, false, 'reference')
    check(model, { audios: 1 }, true, 'reference')
    check(model, { videos: 2 }, true, 'extend')
    check(model, { videos: 2, images: 1 }, false, 'extend')
    check(model, { videos: 1, audios: 1 }, false, 'extend')
    check(model, { videos: 1, images: 1, audios: 1 }, true, 'edit')
    check(model, { images: 1 }, false, 'edit')
  }
  for (const v of ['2.5','2.5-flash','2.6','2.6-flash']) {
    check(seedance(v), { videos: 2, audios: 2 }, true, 'extend')
    check(seedance(v), { first: 1 }, false, 'reference')
  }
  check(magi, { videos: 1 }, false, 'edit')
  check(magi, { videos: 1 }, true, 'auto')
})

test('已知型号保护原始路径和音频顺序，不会把旧渠道不支持的角色悄悄滤掉', () => {
  const sounds = urls(2, 'wav')
  for (const [model] of models) {
    const params = { reference_audio: sounds }
    assert.deepEqual(canvasExtraParams(model, {
      ...params, _inputReferencePath: '/tmp/private', _agentUnlinkedVideoRefs: [],
    }), params)
    assert.match(videoOverrideError(model, params, { reference_audio: [...sounds].reverse() }), /reference_audio/)
    assert.equal(videoOverrideError(model, params, params), undefined)
  }
})

test('未识别的渠道和预览型号不继承同名模型的角色限制', () => {
  for (const model of ['other/happywan', 'other/minimax-h3', h3 + '-image', 'sandai/magi-2-preview',
    'qwen/wan3.0-video-preview', seedance('2.6-flash-preview'), 'other/doubao-seedance-2.5']) {
    assert.equal(videoReferenceProfile(model), undefined)
    check(model, { first: 1, images: 1 }, true)
  }
})

test('H3 恢复单尾帧时忽略旧固定比例，首尾帧同时存在时按首帧处理', () => {
  const [url] = urls(1, 'jpg')
  for (const params of [{ last_frame: url }, { last_frame: true }, { last_frame: [url] },
    { _lastFramePath: url }, { _agentUnlinkedVideoRefs: [{ role: 'last_frame', path: url }] }]) {
    assert.equal(hasLastFrame(params), true)
    assert.equal(videoSourceMode(h3, params), 'last')
    assert.equal(videoSourceMode(h3, { ...params, first_frame: true }), 'frame')
    assert.deepEqual(resolveVideoDimensions(h3, { ...params, size: '768P', ratio: '9:16' }), { size: '768P' })
  }
  for (const last_frame of [undefined, ' ', false, [], ['']]) assert.equal(hasLastFrame({ last_frame }), false)
})
