import assert from 'node:assert/strict'
import test from 'node:test'
import { LyRouterClient, invalidateModelCatalog } from '../dist/client.js'
import { resolveImageDimensions } from '../dist/image-dimensions.js'
import {
  hasImageDimensionContract, resolveDimensionApiPatch, resolveModelDimensionConfig, resolveModelParamProfile,
} from '../dist/param-profiles.js'
import { makeMockStudio, png } from './helpers/polish-mock.mjs'

const gpt = ['2', '2.5-flare', '2.5-sunburst', '2.6-flare', '2.6-sunburst'].map(v => 'openai/gpt-image-' + v)
const gemini = ['3-pro-image', '3.1-flash-image', 'nano-banana-2.1'].map(v => 'google/gemini-' + v)
const seedream = ['bytedance/doubao-seedream-5.0-pro', 'bytedance/doubao-seedream-5.5']
const miniMax = ['minimax/minimax-h3-image', 'minimax/minimax-h3-image-highspeed']
const nano = 'google/gemini-nano-banana-3'
const qwen = 'qwen/qwen-image-3.0'
const models = [...gpt, ...gemini, ...seedream, ...miniMax, nano, qwen]
const image = 'data:image/png;base64,' + png.toString('base64')
const specs = obj => Object.fromEntries(['size', 'aspect_ratio', 'area', 'ratio']
  .filter(k => obj[k] !== undefined).map(k => [k, obj[k]]))

async function fixture(t) {
  invalidateModelCatalog()
  const studio = await makeMockStudio({ imageDelay: 0, extraModels: models.map(id => ({
    id, api_types: seedream.includes(id) ? ['images_generations'] : ['images_generations', 'images_edits'],
    input_modalities: ['text', 'image'], output_modalities: ['image'],
  })) })
  const { workspace, config, calls } = studio
  const client = new LyRouterClient({ baseUrl: 'https://api.lyrouter.com/v1', apiKey: 'sk-test-offline-only' }, config)
  t.after(() => {
    studio.close()
    invalidateModelCatalog()
    assert.deepEqual(calls.blocked, [])
  })
  return async (model, editing, fields, expected) => {
    const before = calls.images.length
    const input = { model, prompt: '海面', workspaceDir: workspace, ...fields }
    const operation = editing ? client.editImage({ ...input, image }) : client.generateImage(input)
    if (expected instanceof RegExp) {
      await assert.rejects(operation, expected)
      assert.equal(calls.images.length, before, 'invalid options must not reach the generation endpoint')
      return
    }
    const result = await operation
    assert.equal(calls.images.length, before + 1)
    const request = calls.images.at(-1)
    assert.deepEqual(specs(request), expected, model)
    assert.deepEqual(specs(result.submittedParams), expected, model)
    for (const key of ['prompt', 'image', 'images', 'mask', '_uiRatio', '_uiTier', 'api_key', 'irrelevant']) {
      assert.ok(!(key in result.submittedParams), key)
    }
    return request
  }
}

test('14 款图片模型的画幅选择在生图、改图请求中保持一致', () => {
  for (const model of models) {
    assert.ok(hasImageDimensionContract(model), model)
    const config = resolveModelDimensionConfig(model, false)
    for (const { value: ratio } of config.ratios) {
      const tiers = model === qwen && ratio === 'auto' ? [{}] : config.tiers
      for (const { value: tier } of tiers) {
        const patch = resolveDimensionApiPatch(config, ratio, tier)
        for (const editing of [false, true]) {
          const request = resolveImageDimensions(model, { ...patch, _uiRatio: ratio, _uiTier: tier }, editing)
          assert.deepEqual(specs(request), patch, [model, editing, ratio, tier].join(' '))
        }
      }
    }
  }
})

test('保留自定义宽高和预设名称，冲突的显式比例在发出前报错', async t => {
  const check = await fixture(t)
  for (const editing of [false, true]) {
    for (const model of [...gpt, ...gemini, ...seedream, qwen]) {
      const config = resolveModelDimensionConfig(model, false)
      const size = config.pixelMap[config.tiers[0].value]['2:3']
      await check(model, editing, { size, aspectRatio: '9:16' }, /比例冲突/)
      await check(model, editing, { size, extraParams: { aspect_ratio: '9:16' } }, /比例冲突/)
      await check(model, editing, { size: '1536×864', extraParams: {
        _uiRatio: '1:1', _uiTier: '1K', api_key: 'sk-test-offline-only', irrelevant: 'test',
      } }, { size: '1536x864' })
    }
    for (const model of [...seedream, qwen]) {
      await check(model, editing, { size: '1536x640', aspectRatio: '21:9' }, { size: '1536x640' })
    }
    for (const model of gemini) {
      await check(model, editing, { size: '1584x672' }, { size: '1584x672' })
      await check(model, editing, { extraParams: { size: '1584x672', _uiRatio: '21:9', _uiTier: '1K' } }, { size: '1344x576' })
    }
    await check(gpt.at(-1), editing, { size: 'auto' }, { size: 'auto' })
    await check(gpt.at(-1), editing, {}, {})
    await check(gpt.at(-1), editing, { size: '1024x1536', extraParams: { size: '1024x1824' } }, /冲突/)
    await check(gpt.at(-1), editing, { size: '1024x1824', aspectRatio: '9:16' }, { size: '1024x1824' })
    await check(qwen, editing, { size: 'auto' }, {})
    await check(nano, editing, { size: '1536x864' }, { size: '1536x864' })
  }
})

test('MiniMax H3 Image 两款型号走一致的宽高、面积和提示词增强规则', async t => {
  const check = await fixture(t)
  for (const model of miniMax) {
    const profile = resolveModelParamProfile({ id: model, output_modalities: ['image'] })
    assert.ok(profile.supportedParams.includes('size'))
    for (const editing of [false, true]) {
      const size = '2720x1536'
      const off = { disable_prompt_enhanced: true }
      await check(model, editing, { size, extraParams: off }, { size })
      await check(model, editing, { extraParams: { size } }, { size })
      await check(model, editing, { size: '1k', aspectRatio: '9:16' }, { area: '1K', aspect_ratio: '9:16' })
      await check(model, editing, { extraParams: { area: '2k', aspect_ratio: '3:1', ...off } },
        { area: '2K', aspect_ratio: '3:1' })
      await check(model, editing, { size: 'auto' }, { area: '4K', aspect_ratio: 'auto' })
      await check(model, editing, { size, aspectRatio: 'auto' }, /互斥/)
      await check(model, editing, { size, extraParams: { area: '2K' } }, /互斥/)
      await check(model, editing, { size: '1K', extraParams: { area: '2K' } }, /冲突/)
      await check(model, editing, { size: '128x128' }, /总像素/)
      await check(model, editing, { extraParams: off }, /自动比例/)
      await check(model, editing, { extraParams: { ...off, area: '4K', aspect_ratio: 'auto' } }, /自动比例/)
    }
  }
})

test('仅蒙版、超分和拆层锁定图片规格，额外字段不能重新加入无效参数', async t => {
  const check = await fixture(t)
  for (const size of ['1K', '2K', '4K', '8K']) {
    const fields = { size, aspect_ratio: '9:16' }
    const masked = await check(nano, true, { mask: image, extraParams: fields }, {})
    assert.equal(masked.mask, image)
    const up = await check(nano, true, { extraParams: { ...fields, task: 'UPSCALE', prompt: 'override' } }, { size })
    assert.equal(up.task, 'UPSCALE')
    assert.ok(!('prompt' in up))
    await check(nano, true, { extraParams: fields }, fields)
  }
  await check(nano, true, { size: '1024x1024', extraParams: { task: 'UPSCALE' } }, /档位/)
  await check(nano, true, { mask: image, extraParams: { task: 'UPSCALE' } }, /互斥/)
  await check(nano, false, { extraParams: { task: 'UPSCALE' } }, /参考图/)
  for (const model of seedream) {
    const extraParams = { layer_decomposition: true, aspect_ratio: '9:16' }
    for (const [size, expected] of [[undefined, 'auto'], ['auto', 'auto'], ['720x1280', '1K'], ['1.5k', '1.5K'], ['2K', '2K']]) {
      const request = await check(model, true, { size, extraParams }, { size: expected })
      assert.equal(request.layer_decomposition, true)
    }
    await check(model, true, { size: '1536x864', extraParams }, /档位/)
    await check(model, true, { size: '1k', aspectRatio: '9:16' }, { size: '720x1280' })
    await check(model, false, { extraParams }, /底图/)
  }
})

test('高级 JSON 的图片比例和尺寸别名与预览一致，同义参数冲突时拒绝', async t => {
  const check = await fixture(t)
  for (const editing of [false, true]) {
    await check(gpt[0], editing, { extraParams:{ ratio:'9:16' } }, { size:'1024x1824' })
    await check(gemini[0], editing, { extraParams:{ resolution:'4K' } }, { size:'4K' })
    await check(miniMax[1], editing, { extraParams:{ ratio:'9:16', area:'2K' } }, { aspect_ratio:'9:16', area:'2K' })
    await check(gpt[0], editing, { size:'1024x1536', extraParams:{ resolution:'1024×1536' } }, { size:'1024x1536' })
    await check(gpt[0], editing, { size:'1024x1536', extraParams:{ resolution:'1536x864' } }, /冲突/)
    await check(gpt[0], editing, { aspectRatio:'9:16', extraParams:{ ratio:'16:9' } }, /冲突/)
  }
})

test('非目标型号不套用当前型号的限制', async t => {
  const check = await fixture(t)
  for (const editing of [false, true]) {
    await check('alibaba/qwen-image-2.0', editing, { size: '1K', aspectRatio: '9:16' }, { size: '720x1280' })
    await check('future/image', editing, { size: '7K' }, { size: '7K' })
  }
})
