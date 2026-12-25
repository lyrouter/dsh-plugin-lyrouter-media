import assert from 'node:assert/strict'
import test from 'node:test'
import { safeDraftSettings } from '../dist/draft-storage.js'

test('独立草稿的存盘副本去掉嵌套密钥、授权和内联媒体，保留正常规格与原编辑内容', () => {
  const data = 'data:image/png;base64,AAABBB'
  const image = {
    params: {
      size: '1024x1536', _uiRatio: '2:3', _uiTier: 'standard', n: 1,
      apiKey: 'private', nested: { 'X-API-KEY': 'private', source: data, image: 'mountain.png' },
      list: [data, false, { Authorization: 'private', enabled: true }],
    },
    extra: JSON.stringify({
      quality: 'medium', api_key: 'private', headers: { 'Proxy-Authorization': 'private', locale: 'zh' },
      inputs: [{ url: data, role: 'main' }, { access_token: 'private', weight: 0 }],
      nested: { secretKey: 'private', password: 'private', apiToken: 'private', auth: { token: 'private' } },
    }),
  }
  const video = {
    params: { ratio: 'adaptive', seconds: -1, reference_audio: 'data:audio/wav;base64,AAABBB' },
    extra: '{"apiKey":"private","return_last_frame":false}',
  }
  const live = { 'image:example': image, 'video:example': video }
  const original = structuredClone(live)
  const saved = safeDraftSettings(live)
  assert.deepEqual(live, original)
  assert.doesNotMatch(JSON.stringify(saved), /private|AAABBB|Authorization|api.?key/i)
  assert.deepEqual(saved['image:example'].params, {
    size: '1024x1536', _uiRatio: '2:3', _uiTier: 'standard', n: 1,
    nested: { image: 'mountain.png' }, list: [false, { enabled: true }],
  })
  assert.deepEqual(JSON.parse(saved['image:example'].extra), {
    quality: 'medium', headers: { locale: 'zh' }, inputs: [{ role: 'main' }, { weight: 0 }], nested: {},
  })
  assert.deepEqual(saved['video:example'].params, { ratio: 'adaptive', seconds: -1,
    _audioSlots: [{ slotId:'audio_0', kind:'missing' }] })
  assert.deepEqual(JSON.parse(saved['video:example'].extra), { return_last_frame: false })
})

test('独立视频草稿过滤内联首帧后有明确的补帧提示标记', () => {
  const draft = { params:{ size:'720p' }, extra:'{"first_frame":"data:image/png;base64,AAABBB","seed":7}' }
  const saved = safeDraftSettings({ 'video:example':draft })['video:example']
  assert.deepEqual(saved.params, { size:'720p', _needsFirstFrame:true })
  assert.deepEqual(JSON.parse(saved.extra), { seed:7 })
  assert.deepEqual(draft.params, { size:'720p' })
})

test('普通自定义 JSON 和未写完的草稿保留空格、换行与用户字段', () => {
  for (const extra of [
    '  {\n  "size" : "2K", "x-vendor" : {"max_tokens": 40, "key": "value", "tokenizer":"small"}\n}  ',
    '{ "seed": 0, "image": "https://example.invalid/ref.png", "text":"secret garden" }',
    '{"size":"2K","layer_decomposition":', ' {\n "hint": "一座山', '', '   ',
  ]) {
    const settings = { image: { params: { watermark: false, seed: 0, hints: ['3:2', null] }, extra } }
    assert.deepEqual(safeDraftSettings(settings), settings)
  }
})

test('尚未闭合的敏感 JSON 不会写出，包括转义字段和嵌套媒体', () => {
  for (const extra of [
    '{"headers":{"Authorization":"Bearer partial', '{"api_key": "private',
    '{"list":[{"access-token": "private', '{"api\\u004bey":"private',
    '{"images":["data:image\\/png;base64,AAABBB', '{"mask":"DATA:IMAGE/PNG;base64,AAABBB',
    '{"source":"https://example.invalid/image?token=private', '{"note":"sk-test-offline-only',
  ]) {
    const live = { image: { params: { size: '1K' }, extra } }
    assert.deepEqual(safeDraftSettings(live).image, { params: { size: '1K' }, extra: '' })
    assert.equal(live.image.extra, extra)
  }
})

test('后写入的同名属性不能让原始图片或凭证残留在存储文本中', () => {
  const extra = '{"ref":"data:image/png;base64,AAABBB","ref":"test.png","headers":{"apiKey":"private"},"headers":{}}'
  const saved = safeDraftSettings({ image: { params: {}, extra } })
  assert.equal(saved.image.extra, '{"ref":"test.png","headers":{}}')
})

test('单个旧草稿的参数损坏时，仍可恢复其他模型的设置并过滤高级 JSON', () => {
  const keep = { params: { seconds: 5, generate_audio: false }, extra: '{"seed":7}' }
  for (const params of [false, 7, 'bad', ['invalid'], null]) {
    const saved = safeDraftSettings({
      'video:ok': keep,
      'video:broken': { params, extra: '{"last_frame":"https://example.invalid/a?X-Auth=offline-marker"}' },
    })
    assert.deepEqual(saved['video:ok'], keep)
    assert.deepEqual(saved['video:broken'].params, { _needsLastFrame: true })
    assert.doesNotMatch(JSON.stringify(saved), /offline-marker/)
  }
})

test('视频草稿不保存带访问凭证的首尾帧，或跨会话无法确定来源的相对路径', () => {
  const stable = 'https://example.invalid/keep.png'
  for (const source of [
    'https://example.invalid/a.png?X-Auth=offline-marker',
    'https://example.invalid/a.png?user-token=offline-marker',
    'https://offline:offline-marker@example.invalid/a.png',
    'offline-marker.png',
  ]) {
    const refs = { first_frame: [source], last_frame: source, reference_image: [stable, source], input_reference: source }
    for (const draft of [{ params: refs, extra: '' }, { params: {}, extra: JSON.stringify(refs) }]) {
      const saved = safeDraftSettings({ 'video:example': draft })['video:example']
      assert.doesNotMatch(JSON.stringify(saved), /offline-marker/)
      assert.ok(saved.params._needsFirstFrame && saved.params._needsLastFrame)
      assert.deepEqual(saved.params._agentUnlinkedVideoRefs, [{ role: 'reference_image', index: 0, path: stable }])
      assert.deepEqual(saved.params._missingReferences, [{ role: 'reference_image', index: 1 }, { role: 'input_reference', index: 0 }])
      assert.deepEqual(safeDraftSettings({ 'video:example': saved })['video:example'], saved)
    }
    if (source.startsWith('https://')) {
      const draft = { params: {}, extra: '{"first_frame":"' + source }
      assert.equal(safeDraftSettings({ 'video:example': draft })['video:example'].extra, '')
    }
  }
})
