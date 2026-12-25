import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const gpt = 'openai/gpt-image-2.6-sunburst'
const nano = 'google/gemini-nano-banana-3'
const qwen = 'qwen/qwen-image-3.0'
const minimax = 'minimax/minimax-h3-image'
const seedream = ['bytedance/doubao-seedream-5.5', 'bytedance/doubao-seedream-5.0-pro']
const seedance = version => 'bytedance/doubao-seedance-' + version
const flash26 = seedance('2.6-flash')
const h3 = ['minimax/minimax-h3', 'minimax/minimax-h3-max']
const magi = 'sandai/magi-2'
const wan = 'qwen/wan3.0-video'
const happy = ['qwen/happywan', 'qwen/happywan-prime']
const links = (n, ext) => Array.from({ length: n }, (_, i) => 'https://assets.example.invalid/' + i + '.' + ext)
const convertImages = page => page.getByRole('button', { name: '全部转为参考图', exact: true })
const flash = ['2.0-fast', '2.0-mini', '2.5-flash'].map(seedance)
const imageIds = [gpt, 'openai/gpt-image-2', 'openai/gpt-image-2.5-flare', 'openai/gpt-image-2.5-sunburst',
  'openai/gpt-image-2.6-flare', nano, 'google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image',
  'google/gemini-3.1-flash-image', minimax, minimax + '-highspeed', ...seedream, qwen]
const videoIds = [...h3, magi, ...happy, wan, wan + '-prime', ...flash, ...['2.0', '2.5', '2.6'].map(seedance), flash26]
const studio = await makeMockStudio({
  pollMs: 1, downloadDelay: 1,
  extraModels: [
    ...imageIds.filter(id => id !== nano && id !== seedream[0]).map(id => ({
      id, api_types: ['images_generations', 'images_edits'], input_modalities: ['text', 'image'], output_modalities: ['image'],
    })),
    ...videoIds.filter(id => id !== happy[0]).map(id => ({
      id, api_types: ['videos'], input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'],
      // Catalog labels can omit the variant. The two 2.6 entries must still be distinguishable.
      ...(id === flash26 && { display_name: 'Seedance 2.6' }),
    })),
  ],
})
const { root, store, calls } = studio
const server = createServer((req, res) => void studio.handler(req, res))
let browser, base
let passed = 0

// Exercise the real board, routes and client with fresh browser storage.
// The mock captures the final upstream payload instead of the UI's preview.
async function scenario(name, run) {
  await store.clearBoard()
  const context = await browser.newContext({ viewport: { width: 1480, height: 1000 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const model = page.locator('select[title="选择 LYRouter 模型"]')
  const pill = page.locator('.ratio-trigger-pill')
  const ratios = page.locator('.ratio-card-label')
  const tiers = page.locator('.tier-pill')
  const submit = page.locator('.dock-submit-btn')
  const field = key => page.locator('.field-card[data-param-key="' + key + '"]')
  const inspect = async (summary, fields, extra = false) => {
    await pill.click()
    const preview = page.locator('.ratio-api-preview')
    const toggle = preview.locator('summary')
    const code = preview.locator('code')
    assert.equal(await pill.getAttribute('aria-expanded'), 'true')
    assert.match(await pill.getAttribute('title'), /^所选规格/)
    assert.equal(await toggle.innerText(), '查看画幅参数')
    assert.equal(await code.isVisible(), false)
    assert.doesNotMatch(await page.locator('.ratio-popover').innerText(), /API 提交|size=|ratio=|area=/)
    const text = await preview.locator('.ratio-summary').innerText()
    if (typeof summary === 'string') assert.equal(text, summary)
    else assert.match(text, summary)
    await toggle.press('Enter')
    assert.ok(await code.isVisible())
    if (typeof fields === 'string') assert.equal(await code.innerText(), fields)
    else assert.match(await code.innerText(), fields)
    const warning = preview.locator('.ratio-json-note')
    assert.equal(await warning.isVisible(), extra)
    if (extra) assert.match(await warning.innerText(), /扩展 JSON 含画幅字段.*校验互斥关系/)
    assert.doesNotMatch(await preview.innerText(), /https?:|sk-test|\/Users\/|data:image/)
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    assert.ok(await pill.evaluate(el => el === document.activeElement))
  }
  const ready = () => model.locator('option[value="' + gpt + '"]').waitFor({ state: 'attached' })
  const video = async id => {
    await page.locator('.mode-tabs').getByRole('button', { name: '生视频' }).click()
    await model.selectOption(id)
    await page.locator('.dock-textarea').fill('镜头缓慢推进')
  }
  const reopen = async id => {
    await page.reload()
    await ready()
    await page.locator('.react-flow__node[data-id="target"] .card-prompt').click()
    await until(async () => await model.inputValue() === id)
  }
  const open = async (id, kind, roles = [], history) => {
    const position = { x: 0, y: 0 }
    const node = history && kind === 'image' ? await studio.seedImage('target', position) : {}
    await store.upsertNode({
      ...node, id: 'target', kind, model: id, position, prompt: '海边日出', createdAt: Date.now(),
      source: history ? 'agent' : 'canvas', status: history ? 'completed' : 'draft', params: structuredClone(history ?? {}),
    })
    for (const [index, role] of roles.entries()) {
      const source = await studio.seedImage('source-' + index, { x: -450, y: index * 550 })
      await store.connectEdge({ source: source.id, target: 'target', role })
    }
    await reopen(id)
    assert.equal(await page.locator('.ref-role-select').count(), roles.length)
  }
  const choose = async (ratio, tier) => {
    await pill.click()
    if (ratio) await page.locator('.ratio-card').filter({ hasText: ratio }).click()
    if (tier) await tiers.filter({ hasText: tier }).click()
    await pill.click()
  }
  const locked = async (message, tier) => {
    await until(async () => message.test(await pill.innerText()))
    assert.doesNotMatch(await pill.innerText(), /\d+:\d+/)
    await pill.click()
    assert.ok((await ratios.allTextContents()).every(label => !/\d+:\d+/.test(label)))
    assert.ok(await tiers.count() > 0)
    if (tier) await tiers.filter({ hasText: tier }).click()
    await pill.click()
    assert.match(await pill.innerText(), message)
  }
  const advanced = async action => {
    await page.locator('[data-advanced-params]').click()
    await action()
    await page.locator('.drawer-header button').click()
  }
  const fillExtra = params => page.locator('.advanced-drawer textarea:not([aria-label])').fill(JSON.stringify(params))
  const start = async (id, extra) => {
    if (videoIds.includes(id)) await video(id)
    else {
      await model.selectOption(id)
      await page.locator('.dock-textarea').fill('秋日落叶')
    }
    if (extra) await advanced(() => fillExtra(extra))
  }
  const generate = async (requests, expected, ratio) => {
    const count = requests.length
    const before = new Set(store.getSnapshot().nodes.filter(n => n.status === 'completed').map(n => n.id))
    assert.ok(await submit.isEnabled(), await submit.getAttribute('title'))
    // A retry can reuse an already failed card. Wait for acceptance so the
    // previous failure cannot satisfy the terminal status check below.
    const [accepted] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'POST' &&
        /\/(?:tasks\/(?:image|video)|nodes\/[^/]+\/run)$/.test(response.url())),
      submit.click(),
    ])
    assert.equal(accepted.status(), 202)
    const { node } = await accepted.json()
    assert.ok(!before.has(node.id))
    const card = await until(() => store.getSnapshot().nodes.find(n =>
      n.id === node.id && ['failed', 'completed'].includes(n.status)))
    assert.equal(card.status, 'completed', card.error)
    assert.equal(requests.length, count + 1)
    const wire = requests[count]
    for (const [key, value] of Object.entries(expected)) assert.equal(wire[key], value, key)
    for (const key of ['size', 'ratio', 'aspect_ratio', 'area', 'seconds', 'task', 'layer_decomposition',
      'omni_reference_task_type', 'reference_task_type']) {
      assert.equal(card.params[key], wire[key], '保存的 ' + key + ' 应与请求一致')
    }
    assert.doesNotMatch(JSON.stringify(card.params), /data:image|sk-test-offline-only/)
    if (ratio) assert.equal(card.aspectRatio, ratio)
    else assert.doesNotMatch(String(card.aspectRatio), /\d+:\d+/)
    return wire
  }
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== base) return route.abort()
      if (url.pathname.endsWith('/version-check')) {
        return route.fulfill({ json: { state: 'unavailable', retryAfterMs: 60_000 } })
      }
      return route.continue()
    })
    await context.addInitScript(() => {
      localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
      sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
    })
    await page.goto(base + '/api/lyrouter-media/studio')
    await ready()
    await run({ page, model, pill, ratios, tiers, submit, field, inspect, open, reopen, video, choose, locked, advanced, fillExtra, start, generate })
    assert.deepEqual(errors, [])
    console.log('PASS', name)
    passed++
  } catch (error) {
    process.exitCode = 1
    console.error('FAIL', name, error)
    await page.screenshot({ path: join(root, 'failure-' + name + '.png') }).catch(() => {})
  } finally {
    await context.close()
  }
}

try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  base = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined, headless: true,
    env: { ...process.env, TMPDIR: process.env.RUNNER_TEMP || join(root, 'tmp') },
    args: ['--disable-background-networking', '--disable-component-update', '--no-first-run', '--disable-sync',
      '--disable-features=OptimizationHints,MediaRouter', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })

  await scenario('在架模型菜单、画幅与清晰度', async ({ model, pill, ratios, tiers, video, field, advanced }) => {
    const ids = () => model.locator('option').evaluateAll(options => options.map(o => o.value).filter(Boolean).sort())
    assert.deepEqual(await ids(), [...imageIds].sort())
    for (const id of imageIds) {
      await model.selectOption(id)
      await pill.click()
      const labels = await ratios.allTextContents()
      assert.ok(labels.includes('9:16') && labels.includes('21:9'), id)
      assert.equal(labels.length, id.startsWith('openai/') ? 8 : id.startsWith('google/') ? 11 : 9, id)
      const levels = (await tiers.allTextContents()).map(t => t.split(' ')[0])
      if (id === nano) assert.deepEqual(levels, ['1K', '2K', '4K', '8K'])
      if (seedream.includes(id)) assert.deepEqual(levels, ['1K', '1.5K', '2K'])
      await pill.click()
    }
    await video(magi)
    assert.deepEqual(await ids(), [...videoIds].sort())
    await advanced(async () => {
      const options = field('omni_reference_task_type').locator('option')
      assert.ok(await options.evaluateAll(items => items.every(o => !o.value || o.value === 'auto')))
    })
    for (const id of videoIds) {
      await model.selectOption(id)
      await pill.click()
      const labels = await ratios.allTextContents()
      assert.deepEqual(labels.filter(v => v.includes(':')).sort(), ['16:9', '1:1', '21:9', '3:4', '4:3', '9:16'], id)
      const levels = (await tiers.allTextContents()).map(t => t.split(' ')[0].toLowerCase())
      if (id === flash26) {
        assert.match(await model.locator('option:checked').innerText(), /2\.6.*flash/i)
        assert.deepEqual(levels, ['480p', '720p', '1080p'])
        assert.ok(labels.includes('自适应'))
      } else if (flash.includes(id)) assert.deepEqual(levels, ['480p', '720p'])
      else if (id === seedance('2.6')) assert.deepEqual(levels, ['720p', '1080p', '4k'])
      else if (!h3.includes(id)) assert.ok(levels.includes('1080p'), id)
      await pill.click()
    }
  })

  // UX-09 / UX-20. Check both disclosure states against the real normalized
  // mock request. In particular an omitted tier does not imply an omitted ratio.
  for (const [id, old, summary, details, size, ratio] of [
    [gpt, { size: '1024x1024' }, '1024 × 1024', 'size="1024x1024"', '1024x1024', '1:1'],
    [gpt, { size: 'auto' }, '由模型自动决定', 'size="auto"', 'auto'],
    [gpt, {}, '由模型自动决定', '未传画幅字段（使用模型默认）'],
    [qwen, undefined, '由模型自动决定', '未传画幅字段（使用模型默认）'],
    [seedream[0], undefined, '自动比例 · 2K', 'size="2K"', '2K'],
    [nano, { aspect_ratio: '9:16' }, '9:16 · 默认清晰度', 'aspect_ratio="9:16"', undefined, '9:16'],
  ]) {
    await scenario('UX-09 UX-20 ' + id.split('/')[1] + ' ' + details, async ({ start, open, inspect, generate }) => {
      if (old) await open(id, 'image', [], old)
      else await start(id)
      await inspect(summary, details)
      await generate(calls.images, { model: id, size, resolution: undefined, area: undefined,
        aspect_ratio: id === nano ? ratio : undefined }, ratio)
      if (old) assert.deepEqual(store.getNode('target').params, old)
    })
  }

  for (const [id, task, summary, resolution, expectedSize] of [
    [seedream[0], { layer_decomposition: true }, '图层拆分 · 自动', undefined, 'auto'],
    [seedream[0], { layer_decomposition: true }, '图层拆分 · 1K', '1K', '1K'],
    [nano, { task: 'UPSCALE' }, '按原图比例 · 4K', undefined, '4K'],
    [nano, { task: 'UPSCALE' }, '按原图比例 · 2K', '2K', '2K'],
  ]) {
    await scenario('UX-20 ' + summary + ' 保留旧卡档位', async ({ open, inspect, generate }) => {
      const history = { ...task, ...(resolution && { resolution }) }
      await open(id, 'image', ['edit_source'], history)
      await inspect(summary, 'size="' + expectedSize + '"')
      await generate(calls.images, { model: id, ...task, size: expectedSize, resolution: undefined, aspect_ratio: undefined })
      assert.deepEqual(store.getNode('target').params, history)
    })
    if (!resolution) continue
    await scenario('UX-21 仅扩展 JSON 指定 resolution · ' + summary, async ({ open, advanced, fillExtra, inspect, generate }) => {
      await open(id, 'image', ['edit_source'])
      await advanced(() => fillExtra({ ...task, resolution }))
      await inspect(summary, 'size="' + expectedSize + '"', true)
      await generate(calls.images, { model: id, ...task, size: expectedSize, resolution: undefined, aspect_ratio: undefined })
    })
  }

  const stale = { aspect_ratio: '9:16', _uiRatio: '9:16', _uiTier: 'hd', apiKey: 'sk-test-offline-only' }
  for (const [id, old, label, ratio, size = old.size] of [
    [gpt, { ...stale, size: '1024x1536' }, /2:3.*标准/, '2:3'],
    [gpt, { ...stale, size: '1536x864' }, /1536[x×]864/, '16:9'],
    [gpt, { size: 'auto' }, /自动/],
    [gpt, {}, /自动|默认/],
    [minimax + '-highspeed', { size: '2720x1536' }, /2720[x×]1536/, '85:48'],
    [seedream[0], { ...stale, size: '1536x640' }, /21:9.*1K/, '21:9'],
    ['google/gemini-3-pro-image', { size: '1584x672', _uiRatio: '21:9', _uiTier: '1K' }, /21:9.*1K/, '21:9', '1344x576'],
  ]) {
    await scenario('聊天旧卡重做 ' + (size ?? '未指定尺寸'), async ({ page, open, pill, submit, generate }) => {
      await open(id, 'image', [], old)
      assert.match(await pill.innerText(), label)
      if (size === '1024x1536') {
        const card = page.locator('.react-flow__node[data-id="target"]')
        assert.match(await card.locator('.card-badges .meta').innerText(), /2:3.*1024x1536/)
        await card.locator('.preview-zoom-btn').click({ force: true })
        // The mock returns a 1 × 1 PNG, regardless of the requested pixel size.
        const info = page.locator('.lightbox-meta')
        await until(async () => (await info.innerText()).includes('文件 1×1'))
        assert.match(await info.innerText(), /请求 2:3.*1024x1536/)
        await page.keyboard.press('Escape')
        await info.waitFor({ state: 'hidden' })
      }
      assert.equal(await submit.innerText(), '生成新版本')
      await generate(calls.images, { model: id, size, area: undefined, aspect_ratio: undefined, apiKey: undefined }, ratio)
      assert.deepEqual(store.getNode('target').params, old)
    })
  }

  for (const [id, params] of [
    [seedance('2.5'), { size: '720x1280' }],
    [seedance('2.6'), { size: '720p', ratio: '9:16' }],
    [flash26, { size: '720p', ratio: '9:16' }],
    [h3[1], { size: '768P', ratio: '9:16' }],
  ]) {
    await scenario(id.split('/')[1] + ' 改回原画幅后重新锁定', async ({ open, choose, submit }) => {
      // Keep the card running without depending on the speed of the mock video download.
      await open(id, 'video', [], params)
      await store.patchNode('target', { status: 'running', params: { ...params, watermark: false } })
      await until(async () => await submit.innerText() === '生成中')
      assert.ok(await submit.isDisabled())
      await choose('16:9')
      assert.equal(await submit.innerText(), '并行生成')
      assert.ok(await submit.isEnabled())
      await choose('9:16')
      assert.equal(await submit.innerText(), '生成中')
      assert.ok(await submit.isDisabled())
    })
  }

  for (const [id, extra] of [
    [gpt, { aspect_ratio: '9:16' }],
    [seedance('2.5'), { ratio: '9:16' }],
    [seedance('2.6'), undefined],
  ]) {
    const action = extra ? '高级 JSON 改回原画幅' : '切回原模型和默认规格'
    await scenario(id.split('/')[1] + ' ' + action + '后防止重复提交', async ({ start, submit, model, choose, pill }) => {
      await start(id, extra)
      const requests = id === gpt ? calls.images : calls.videos
      const before = requests.length
      // Hold just the mock result while the real card is running. Let video
      // submission and polling update the card with the final request fields.
      const mockFetch = globalThis.fetch
      let resume
      const gate = new Promise(resolve => { resume = resolve })
      globalThis.fetch = async (input, init) => {
        const response = await mockFetch(input, init)
        const url = new URL(input.url ?? input)
        if (url.pathname.endsWith('/images/generations') || url.pathname.endsWith('/content')) await gate
        return response
      }
      try {
        await submit.click()
        await until(async () => requests.length === before + 1 && await submit.innerText() === '生成中')
        const initial = await pill.innerText()
        assert.ok(await submit.isDisabled())
        if (extra) await choose('16:9')
        else await model.selectOption(seedance('2.5'))
        assert.ok(await submit.isEnabled())
        if (extra) await choose('9:16')
        else await model.selectOption(id)
        assert.equal(await pill.innerText(), initial)
        assert.equal(await submit.innerText(), '生成中')
        assert.ok(await submit.isDisabled())
      } finally {
        resume()
        globalThis.fetch = mockFetch
      }
      await until(() => store.getSnapshot().nodes.some(node => node.status === 'completed'))
      assert.equal(requests.length, before + 1)
    })
  }

  await scenario('Wan 旧像素卡重做', async ({ open, pill, generate }) => {
    await open(wan, 'video', [], { size: '720x1280', _uiRatio: 'adaptive' })
    assert.match(await pill.innerText(), /9:16.*720P/)
    await generate(calls.videos, { model: wan, size: '720P', ratio: '9:16' }, '9:16')
  })

  await scenario('未指定尺寸的 GPT 图片连续重做不补方图', async ({ open, pill, submit, generate }) => {
    await open(gpt, 'image', [], {})
    for (let i = 0; i < 2; i++) {
      await submit.filter({ hasText: '生成新版本' }).waitFor()
      assert.match(await pill.innerText(), /自动/)
      await generate(calls.images, { model: gpt, size: undefined, aspect_ratio: undefined })
    }
  })

  await scenario('内联首帧原图未保存，补回首帧后才可以重做', async ({ open, pill, submit, advanced, fillExtra, generate }) => {
    await open(h3[1], 'video', [], { size: '768P', _needsFirstFrame: true })
    assert.match(await pill.innerText(), /跟随首帧/)
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /重新添加首帧/)
    const first_frame = 'https://assets.example.invalid/frame.png'
    await advanced(() => fillExtra({ first_frame }))
    await generate(calls.videos, { model: h3[1], size: '768P', ratio: undefined, first_frame })
  })

  await scenario('缺少原蒙版时不允许悄悄改为普通编辑', async ({ open, submit }) => {
    await open(nano, 'image', ['edit_source'], { _needsMask: true })
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /重新添加蒙版/)
  })

  await scenario('独立视频草稿过滤密钥和内联首帧，刷新后可主动取消首帧', async ({ page, start, submit, pill, generate }) => {
    await start(h3[1], { api_key: 'sk-test-offline-only', first_frame: 'data:image/png;base64,AAABBB' })
    const saved = await page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft'))
    assert.doesNotMatch(saved, /api_key|sk-test|AAABBB|data:image/)
    assert.match(saved, /_needsFirstFrame/)
    await page.reload()
    const cancel = page.getByRole('button', { name: '取消首帧' })
    await cancel.waitFor()
    assert.ok(await submit.isDisabled())
    await cancel.click()
    await until(async () => await submit.isEnabled())
    assert.match(await pill.innerText(), /16:9/)
    await generate(calls.videos, { model: h3[1], ratio: '16:9', first_frame: undefined }, '16:9')
  })

  for (const [label, field, keep, privateUrl] of [
    ['首帧', 'first_frame', 'last_frame', ['https://assets.example.invalid/start.png?X-Auth=offline-marker']],
    ['尾帧', 'last_frame', 'first_frame', 'https://offline:offline-marker@assets.example.invalid/end.png'],
  ]) {
    await scenario('独立视频草稿过滤带凭证的' + label + '，重开后保留另一帧并提示补回', async ({ page, start, advanced, submit }) => {
      const stable = 'https://assets.example.invalid/keep.png'
      const before = calls.videos.length
      await start(happy[0], { [field]: privateUrl, [keep]: stable })
      const saved = () => page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft'))
      const draft = await saved()
      assert.doesNotMatch(draft, /offline-marker/)
      assert.ok(draft.includes(stable))
      await page.reload()
      const cancel = page.getByRole('button', { name: '取消' + label })
      await cancel.waitFor()
      await until(async () => (await submit.getAttribute('title'))?.includes('重新添加' + label))
      assert.ok(await submit.isDisabled())
      await advanced(async () => {
        const extra = await page.locator('#extra-params-json').inputValue()
        assert.deepEqual(JSON.parse(extra), { [keep]: stable })
      })
      await cancel.click()
      await until(async () => await submit.isEnabled())
      assert.doesNotMatch(await saved(), /offline-marker/)
      assert.equal(calls.videos.length, before)
    })
  }

  await scenario('附图不能自动代替未保存的底图', async ({ page, open, submit }) => {
    await open(nano, 'image', ['edit_extra'], { _needsSourceImage: true })
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /重新添加底图/)
    await page.locator('.ref-role-select').selectOption('edit_source')
    await until(async () => await submit.isEnabled())
  })

  await scenario('UX-09 旧版 Seedance Mini 档位必须明确重选', async ({ page, open, pill, submit, tiers, generate, inspect }) => {
    const id = seedance('2.0-mini')
    await open(id, 'video', [], { size: '1080x1920' })
    assert.ok(await submit.isDisabled())
    assert.match(await pill.innerText(), /1080p/i)
    await inspect('请重新选择清晰度档位', '原清晰度档位不可用')
    await pill.click()
    assert.ok(await page.locator('.ratio-card').first().isDisabled())
    await tiers.filter({ hasText: '720p' }).click()
    await pill.click()
    assert.match(await pill.innerText(), /9:16.*720p/)
    await generate(calls.videos, { model: id, size: '720x1280', ratio: undefined }, '9:16')
  })

  await scenario('UX-20 旧档位不可用时，首帧锁定不能预选新档位', async ({ page, open, pill, submit, tiers, generate, inspect }) => {
    const id = seedance('2.0-mini')
    await open(id, 'video', ['first_frame'], { size: '1080x1920', ratio: '9:16' })
    assert.ok(await submit.isDisabled())
    assert.match(await pill.innerText(), /跟随首帧.*1080p 不可用/)
    await inspect('请重新选择清晰度档位', '原清晰度档位不可用')
    await pill.click()
    assert.equal(await page.locator('.tier-pill.selected, .ratio-card').count(), 0)
    await tiers.filter({ hasText: '720p' }).click()
    await pill.click()
    await inspect('跟随首帧 · 720p', 'size="720p"')
    const wire = await generate(calls.videos, { model: id, size: '720p', ratio: undefined, aspect_ratio: undefined })
    assert.ok(wire.first_frame)
  })

  await scenario('Nano 超分与常规改图切换', async ({ page, open, choose, locked, pill, generate }) => {
    await open(nano, 'image', ['edit_source'])
    await choose('9:16', '4K')
    const task = page.locator('[data-task-select]')
    await task.selectOption('UPSCALE')
    await locked(/原图比例/, '2K')
    await task.selectOption('')
    assert.match(await pill.innerText(), /9:16/)
    await task.selectOption('UPSCALE')
    await locked(/原图比例/, '2K')
    await generate(calls.images, { model: nano, task: 'UPSCALE', size: '2K', aspect_ratio: undefined, prompt: undefined })
  })

  await scenario('UX-09 Nano 蒙版角色切换与移除', async ({ page, open, choose, pill, generate }) => {
    await open(nano, 'image', ['edit_source', 'edit_extra'])
    await choose('9:16', '4K')
    const mask = async () => {
      await page.locator('.ref-role-select').last().selectOption('mask')
      await page.locator('.dock-panel').getByText('沿用底图尺寸', { exact: true }).waitFor()
      assert.equal(await pill.count(), 0)
    }
    await mask()
    await page.locator('.ref-remove-btn').last().click()
    await until(async () => await page.locator('.ref-role-select').count() === 1)
    assert.match(await pill.innerText(), /9:16.*4K/)
    await store.connectEdge({ source: 'source-1', target: 'target', role: 'edit_extra' })
    await until(async () => await page.locator('.ref-role-select').count() === 2)
    await mask()
    const wire = await generate(calls.images, { model: nano, size: undefined, aspect_ratio: undefined })
    assert.match(wire.mask, /^data:image\/png/)
  })

  for (const id of seedream) {
    await scenario(id.split('/')[1] + ' 拆层仅使用档位', async ({ page, open, choose, advanced, field, locked, pill, generate }) => {
      await open(id, 'image', ['edit_source'])
      await choose('9:16', '2K')
      const split = enabled => advanced(() => field('layer_decomposition').locator('input').setChecked(enabled))
      await split(true)
      await locked(/原图比例|图层拆分/, '1K')
      await split(false)
      assert.match(await pill.innerText(), /9:16/)
      await split(true)
      await page.locator('.ref-remove-btn').click()
      await until(async () => /9:16/.test(await pill.innerText()) && !store.getNode('target').params.layer_decomposition)
      await store.connectEdge({ source: 'source-0', target: 'target', role: 'edit_source' })
      await page.locator('.ref-role-select').waitFor()
      await split(true)
      await locked(/原图比例|图层拆分/, '1K')
      await generate(calls.images, { model: id, layer_decomposition: true, size: '1K', aspect_ratio: undefined })
    })
  }

  // UX-10. Turning an option off may send false or remove the key. Cover
  // both contracts and compare the mock request before/after a check cycle.
  for (const [id, key, offValue, watermark] of [
    [qwen, 'enable_thinking', false, 'watermark'],
    [flash26, 'return_last_frame', false, 'watermark'],
    [minimax, 'disable_prompt_enhanced', undefined, 'aigc_watermark'],
  ]) {
    await scenario('UX-10 ' + key + ' 默认、开启与关闭', async ({ start, advanced, field, submit, generate }) => {
      const requests = videoIds.includes(id) ? calls.videos : calls.images
      const option = field(key)
      const box = option.getByRole('checkbox')
      const state = () => option.locator('label span').innerText()
      await start(id)
      await advanced(async () => {
        assert.equal(await state(), '默认')
        assert.equal(await box.isChecked(), false)
        assert.ok(!((await option.innerText()).includes(key)))
        await option.locator('summary').click()
        assert.equal(await option.locator('code').innerText(), key)
        assert.equal(await field(watermark).locator('label span').innerText(), '默认')
      })
      const first = await generate(requests, { model: id, [key]: undefined, [watermark]: false })
      assert.ok(!Object.hasOwn(first, key))
      await submit.filter({ hasText: '生成新版本' }).waitFor()
      await advanced(async () => {
        await box.check()
        assert.equal(await state(), '已开启')
        await box.uncheck()
        assert.equal(await state(), offValue === undefined ? '默认' : '已关闭')
        const stamp = field(watermark)
        await stamp.getByRole('checkbox').check()
        assert.equal(await stamp.locator('label span').innerText(), '已开启')
        await stamp.getByRole('checkbox').uncheck()
        assert.equal(await stamp.locator('label span').innerText(), '已关闭')
      })
      const second = await generate(requests, { model: id, [key]: offValue, [watermark]: false })
      assert.equal(Object.hasOwn(second, key), offValue !== undefined)
    })
  }

  await scenario('UX-10 MiniMax 图片自动与使用原提示词互斥', async ({ page, model, advanced, field, submit, choose, generate }) => {
    await model.selectOption(minimax)
    await page.locator('.dock-textarea').fill('黄昏的海滩')
    await advanced(() => field('disable_prompt_enhanced').getByRole('checkbox', { name: '使用原提示词' }).check())
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /固定比例.*像素/)
    await choose('9:16', '1K')
    await generate(calls.images, { model: minimax, area: '1K', aspect_ratio: '9:16', size: undefined, disable_prompt_enhanced: true }, '9:16')
  })

  await scenario('UX-21 高级 JSON 不得悄悄覆盖选定像素', async ({ page, model, choose, advanced, fillExtra, submit }) => {
    await model.selectOption(gpt)
    await page.locator('.dock-textarea').fill('秋日落叶')
    await choose('9:16')
    await advanced(() => fillExtra({ size: '1024x1536' }))
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /扩展 JSON 中的 size.*冲突/)
    await advanced(() => fillExtra({}))
    assert.ok(await submit.isEnabled())
  })

  await scenario('UX-21 不回显异常尺寸，扩展 JSON 的画幅字段先于白名单识别', async ({
    page, start, inspect, advanced, fillExtra, submit, generate,
  }) => {
    const hidden = 'https://assets.example.invalid/sk-test?signature=secret'
    await start(flash26, { size: hidden })
    assert.ok(await submit.isDisabled())
    assert.doesNotMatch(await page.locator('.dock-panel').innerText(), /https?:|sk-test|signature/)
    await inspect('请重新选择清晰度档位', '原清晰度档位不可用', true)
    // Flash filters area before submission. The disclosure should still
    // point out the field without leaking its value or changing the payload.
    await advanced(() => fillExtra({ area: hidden }))
    await inspect('自适应比例 · 720p', 'ratio="adaptive" · size="720p"', true)
    await generate(calls.videos, { model: flash26, ratio: 'adaptive', size: '720p', area: undefined })
  })

  for (const [id, extra, summary, details, error, recovered] of [
    [minimax, { size: '2720x1536' }, '9:16 · 1K', 'aspect_ratio="9:16" · area="1K"',
      /size.*area.*aspect_ratio.*互斥/, { area: '1K', aspect_ratio: '9:16', size: undefined }],
    [gpt, { resolution: '1536x864' }, '1024 × 1824', 'size="1024x1824"',
      /size.*resolution.*冲突/, { size: '1024x1824', resolution: undefined }],
  ]) {
    await scenario('UX-21 ' + id.split('/')[1] + ' 跨字段冲突提示、刷新与修正', async ({
      page, start, choose, advanced, fillExtra, submit, inspect, generate,
    }) => {
      const before = calls.images.length
      await start(id)
      await choose('9:16', id === minimax ? '1K' : undefined)
      await advanced(() => fillExtra(extra))
      await inspect(summary, details, true)
      await submit.click()
      const failed = await until(() => store.getSnapshot().nodes.find(n => n.status === 'failed'))
      assert.match(failed.error, error)
      const card = page.locator('.react-flow__node[data-id="' + failed.id + '"]')
      await card.locator('.card-error-text').waitFor()
      assert.match(await card.locator('.card-error-text').innerText(), error)
      assert.equal(calls.images.length, before)
      await page.reload()
      await card.locator('.card-prompt').click()
      assert.match(await card.locator('.card-error-text').innerText(), error)
      assert.equal(await page.locator('.dock-textarea').inputValue(), '秋日落叶')
      await choose('9:16', id === minimax ? '1K' : undefined)
      await inspect(summary, details)
      const wire = await generate(calls.images, { model: id, ...recovered }, '9:16')
      assert.equal(calls.images.length, before + 1)
      assert.equal(store.getNode(failed.id).status, 'completed')
      assert.equal(store.getNode(failed.id).params.size, wire.size)
      assert.equal(store.getNode(failed.id).error, undefined)
    })
  }

  for (const [id, extra, preview, size, ratio, wireRatio] of [
    [minimax, { size: '2720x1536' }, /2720[x×]1536/, '2720x1536', '85:48'],
    [gpt, { aspect_ratio: '9:16' }, /9:16/, '1024x1824', '9:16'],
    [gpt, { ratio: '9:16' }, /9:16/, '1024x1824', '9:16'],
    [seedream[0], { resolution: '1K', aspect_ratio: '9:16' }, /9:16.*1K/, '720x1280', '9:16'],
    [seedance('2.5'), { aspect_ratio: '9:16' }, /9:16.*720p/, '720x1280', '9:16'],
    [flash26, { size: '1080P', aspect_ratio: '9:16' }, /9:16.*1080p/, '1080p', '9:16', '9:16'],
    [h3[1], { aspect_ratio: '9:16' }, /9:16.*768P/, '768P', '9:16', '9:16'],
  ]) {
    await scenario(id.split('/')[1] + ' 高级 JSON 指定 ' + Object.keys(extra).join(' 和 '), async ({ start, pill, generate, inspect }) => {
      await start(id, extra)
      assert.match(await pill.innerText(), preview)
      await inspect(size.includes('x') ? size.replace('x', ' × ') : '9:16 · ' + size,
        wireRatio ? 'ratio="' + wireRatio + '" · size="' + size + '"' : 'size="' + size + '"', true)
      const requests = videoIds.includes(id) ? calls.videos : calls.images
      await generate(requests, { model: id, size, ratio: wireRatio, area: undefined, aspect_ratio: undefined, resolution: undefined }, ratio)
    })
  }

  for (const [id, extra, original, changed] of [
    [gpt, { size: 'hd', aspect_ratio: '9:16' }, '1536x2752', '2752x1536'],
    [seedance('2.5'), { size: '720P', ratio: '9:16' }, '720x1280', '1280x720'],
  ]) {
    await scenario(id.split('/')[1] + ' 高级 JSON 生成后直接重做、重选原卡与改画幅', async ({ page, start, submit, choose, generate }) => {
      await start(id, extra)
      const requests = id === gpt ? calls.images : calls.videos
      const run = async (size, ratio) => {
        await generate(requests, { model: id, size, ratio: undefined, aspect_ratio: undefined }, ratio)
        await submit.filter({ hasText: '生成新版本' }).waitFor()
      }
      await run(original, '9:16')
      const first = store.getSnapshot().nodes[0]
      await run(original, '9:16')
      await page.locator('[aria-label="退出选中"]').click()
      await page.locator('.react-flow__node[data-id="' + first.id + '"] .card-prompt').click()
      await run(original, '9:16')
      await choose('16:9')
      await run(changed, '16:9')
      assert.equal(store.getNode(first.id).params.size, original)
      assert.equal(store.getSnapshot().nodes.length, 4)
    })
  }

  await scenario('Seedance 2.6 Flash 横版草稿接入竖版首帧、切换角色、断线重连、重开和重做', async ({
    page, pill, ratios, reopen, submit, generate, inspect,
  }) => {
    await store.upsertNode({
      id: 'target', kind: 'video', source: 'canvas', status: 'draft', model: flash26, prompt: '海边日出',
      position: { x: 0, y: 0 }, createdAt: Date.now(),
      params: { size: '720p', ratio: '16:9', seconds: 4, generate_audio: false },
    })
    await reopen(flash26)
    assert.match(await pill.innerText(), /16:9.*720p/)
    // Use the real upload and edge paths with a synthetic portrait PNG.
    const portrait = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 720
      canvas.height = 1280
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#74b8dd'
      ctx.fillRect(0, 0, 720, 1280)
      return canvas.toDataURL()
    })
    await page.locator('.dock-container input[type=file]').setInputFiles({
      name: 'portrait.png', mimeType: 'image/png', buffer: Buffer.from(portrait.split(',')[1], 'base64'),
    })
    const role = page.locator('.ref-role-select')
    const followsFrame = async (capture = false) => {
      await until(async () => /跟随首帧.*720p/.test(await pill.innerText()))
      const badge = page.locator('.react-flow__node[data-id="target"] .badge.video')
      assert.match(await badge.innerText(), /Seedance 2\.6 Flash/)
      assert.equal(await badge.getAttribute('title'), flash26)
      assert.equal(await role.inputValue(), 'first_frame')
      assert.equal(store.getNode('target').dimensionSource, 'frame')
      assert.equal(store.getNode('target').aspectRatio, 'adaptive')
      await pill.click()
      assert.equal(await ratios.count(), 0)
      const preview = page.locator('.ratio-api-preview')
      assert.equal(await preview.locator('.ratio-summary').innerText(), '跟随首帧 · 720p')
      assert.equal(await preview.locator('code').isVisible(), false)
      await preview.locator('summary').click()
      assert.equal(await preview.locator('code').innerText(), 'size="720p"')
      if (capture) await page.screenshot({ path: join(root, 'seedance-26-flash-frame.png'), animations: 'disabled' })
      await pill.click()
    }
    await followsFrame()
    await role.selectOption('reference_image')
    await until(async () => /16:9/.test(await pill.innerText()))
    assert.equal(store.getNode('target').aspectRatio, '16:9')
    await inspect('16:9 · 720p', 'ratio="16:9" · size="720p"')
    await role.selectOption('first_frame')
    await followsFrame()
    await page.locator('.ref-remove-btn').click()
    await until(async () => (await role.count()) === 0 && /16:9/.test(await pill.innerText()))
    assert.equal(store.getNode('target').dimensionSource, undefined)
    await page.locator('.ref-plus-tile').click()
    await page.locator('.asset-tile[title="portrait.png"]').click()
    await followsFrame()
    await reopen(flash26)
    await followsFrame(true)
    const submitFrame = async () => {
      const wire = await generate(calls.videos, { model: flash26, size: '720p', seconds: 4, generate_audio: false,
        watermark: false, ratio: undefined, aspect_ratio: undefined, resolution: undefined, reference_image: undefined })
      assert.ok(wire.first_frame === portrait, '必须原样提交 720×1280 首帧')
      return wire
    }
    const first = await submitFrame()
    await reopen(flash26)
    await followsFrame()
    assert.equal(await submit.innerText(), '生成新版本')
    assert.deepEqual(await submitFrame(), first)
    assert.equal(store.getSnapshot().nodes.filter(n => n.model === flash26 && n.dimensionSource === 'frame').length, 2)
    await writeFile(join(root, 'seedance-26-flash-mock.json'), JSON.stringify({
      ...first, first_frame: '[720×1280 PNG data URI omitted]',
    }, null, 2) + '\n')
  })

  await scenario('Seedance 2.6 Flash 旧像素卡的首帧优先，原始参数不变', async ({ open, locked, generate }) => {
    const old = { size: '1280x720', aspect_ratio: '16:9', _uiRatio: '16:9' }
    await open(flash26, 'video', ['first_frame'], old)
    await locked(/跟随首帧.*720p/)
    const wire = await generate(calls.videos, { model: flash26, size: '720p', ratio: undefined,
      aspect_ratio: undefined, resolution: undefined, _uiRatio: undefined })
    assert.ok(wire.first_frame)
    assert.deepEqual(store.getNode('target').params, old)
  })

  await scenario('Seedance 2.6 Flash 旧版普通参考图的短边像素恢复为档位和比例', async ({ open, pill, generate }) => {
    await open(flash26, 'video', ['reference_image'], { size: '960x720', _uiRatio: '16:9' })
    assert.match(await pill.innerText(), /4:3.*720p/)
    const wire = await generate(calls.videos, { model: flash26, size: '720p', ratio: '4:3', first_frame: undefined }, '4:3')
    assert.ok(wire.reference_image)
  })

  await scenario('Seedance 2.6 Flash 已完成卡片交换首尾帧，润色与重做沿用素材画幅', async ({
    page, open, locked, generate,
  }) => {
    await open(flash26, 'video', ['first_frame', 'last_frame'], { size: '1280x720', ratio: '16:9' })
    const original = store.getIncomingEdges('target')
    await page.locator('.ref-role-select').first().selectOption('last_frame')
    const branch = await until(() => store.getSnapshot().nodes.find(n => n.model === flash26 && n.status === 'draft' &&
      store.getIncomingEdges(n.id).length === 2))
    const sources = id => Object.fromEntries(store.getIncomingEdges(id).map(e => [e.role, e.source]))
    assert.deepEqual(sources(branch.id), { first_frame: 'source-1', last_frame: 'source-0' })
    assert.deepEqual(store.getIncomingEdges('target'), original)
    await locked(/跟随首帧.*720p/)
    const count = calls.chats.length
    await page.locator('.enhance-pill').click()
    await until(() => calls.chats.length > count)
    const instruction = calls.chats.at(-1).messages[0].content
    assert.match(instruction, /跟随首帧.*720p/)
    assert.doesNotMatch(instruction, /16:9|1280x720/)
    await page.getByRole('button', { name: '还原', exact: true }).click()
    const wire = await generate(calls.videos, { model: flash26, size: '720p', ratio: undefined })
    assert.ok(wire.first_frame && wire.last_frame)
  })

  for (const id of [seedance('2.6'), happy[0], flash26]) {
    await scenario(id + ' 高级 JSON 不得覆盖主控时长或声音，手动修改只清理对应字段', async ({
      page, start, submit, advanced, fillExtra, generate,
    }) => {
      await start(id)
      const duration = page.locator('[data-duration-select]')
      const sound = page.locator('.dock-toggle select')
      const warning = page.locator('.dock-input-warning')
      await duration.selectOption('5')
      await sound.selectOption('false')
      const count = calls.videos.length
      await advanced(() => fillExtra({ seconds: 30, generate_audio: true, watermark: true }))
      assert.match(await warning.innerText(), /seconds.*冲突/)
      assert.equal(await duration.inputValue(), '5')
      assert.equal(await sound.inputValue(), 'false')
      assert.ok(await submit.isDisabled())
      await page.locator('.dock-textarea').press('Control+Enter')
      await duration.selectOption('10')
      assert.match(await warning.innerText(), /generate_audio.*冲突/)
      assert.ok(await submit.isDisabled())
      assert.equal(calls.videos.length, count)
      await sound.selectOption('true')
      await advanced(async () => {
        assert.deepEqual(JSON.parse(await page.locator('#extra-params-json').inputValue()), { watermark: true })
      })
      await generate(calls.videos, { model: id, seconds: 10, generate_audio: true, watermark: true })
    })
  }

  await scenario('仅在 JSON 指定的秒数和声音在切换、生成和重做时保持准确', async ({
    page, model, start, submit, advanced, generate,
  }) => {
    const id = seedance('2.6')
    await start(id, { seconds: 30, generate_audio: false })
    const duration = page.locator('[data-duration-select]')
    const sound = page.locator('.dock-toggle select')
    await model.selectOption(happy[0])
    assert.equal(await duration.inputValue(), '')
    await model.selectOption(id)
    assert.equal(await duration.inputValue(), '30')
    assert.equal(await sound.inputValue(), 'false')
    await generate(calls.videos, { model: id, seconds: 30, generate_audio: false })
    await submit.filter({ hasText: '生成新版本' }).waitFor()
    await advanced(async () => assert.equal(await page.locator('#extra-params-json').inputValue(), ''))
    await duration.selectOption('5')
    await sound.selectOption('true')
    await generate(calls.videos, { model: id, seconds: 5, generate_audio: true })
  })

  await scenario('旧卡时长别名和 JSON 秒数冲突，超出模型上限不得静默夹紧', async ({
    page, open, submit, advanced, fillExtra, generate,
  }) => {
    await open(h3[0], 'video', [], { duration: 5 })
    const duration = page.locator('[data-duration-select]')
    assert.equal(await duration.inputValue(), '5')
    await advanced(() => fillExtra({ seconds: 10 }))
    assert.match(await submit.getAttribute('title'), /seconds.*冲突/)
    await duration.selectOption('')
    await advanced(() => fillExtra({ seconds: 30 }))
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /seconds.*范围/)
    await duration.selectOption('10')
    await generate(calls.videos, { model: h3[0], seconds: 10, ratio: '16:9' }, '16:9')
  })

  await scenario('Qwen Image 3.0 高级 JSON 张数回显，手动覆盖与冲突拦截', async ({
    page, start, choose, submit, advanced, fillExtra, generate,
  }) => {
    await start(qwen, { n: 6 })
    const count = page.getByLabel('生成张数')
    assert.equal(await count.inputValue(), '6')
    await count.selectOption('1')
    await advanced(async () => {
      assert.equal(await page.locator('#extra-params-json').inputValue(), '')
      await fillExtra({ n: 6 })
    })
    assert.equal(await count.inputValue(), '1')
    assert.match(await page.locator('.dock-input-warning').innerText(), /n.*冲突/)
    assert.ok(await submit.isDisabled())
    await count.selectOption('2')
    await choose('16:9', '1K')
    await generate(calls.images, { model: qwen, n: 2 }, '16:9')
  })

  await scenario('Seedance 2.6 Flash 高级 JSON 与声音、时长和水印控件一致，重做可改选', async ({
    page, start, submit, field, advanced, fillExtra, generate,
  }) => {
    await start(flash26, { generate_audio: false, seconds: 10, watermark: true, duration: 5, _firstFramePath: 'ignore.png' })
    assert.equal(await page.locator('.dock-toggle select').inputValue(), 'false')
    assert.equal(await page.locator('[data-duration-select]').inputValue(), '10')
    await advanced(async () => assert.ok(await field('watermark').locator('input').isChecked()))
    await generate(calls.videos, { model: flash26, seconds: 10, watermark: true, generate_audio: false,
      size: '720p', ratio: 'adaptive', first_frame: undefined, duration: undefined })
    await submit.filter({ hasText: '生成新版本' }).waitFor()
    await page.locator('.dock-toggle select').selectOption('true')
    await advanced(async () => {
      await fillExtra({ generate_audio: false })
      assert.ok(await submit.isDisabled())
      assert.match(await submit.getAttribute('title'), /generate_audio.*冲突/)
      await fillExtra({})
      await field('watermark').locator('input').uncheck()
    })
    await generate(calls.videos, { model: flash26, seconds: 10, watermark: false, generate_audio: true })
  })

  await scenario('Seedance 2.6 标准版 4K 切到 Flash，参考图可选 480p、自动时长、声音和水印', async ({
    page, open, model, locked, choose, pill, advanced, field, generate,
  }) => {
    await open(seedance('2.6'), 'video', ['first_frame'])
    await locked(/跟随首帧/, '4K')
    assert.match(await pill.innerText(), /4K/)
    await model.selectOption(flash26)
    await locked(/跟随首帧.*720p/)
    await page.locator('.ref-role-select').selectOption('reference_image')
    await until(async () => !/首帧/.test(await pill.innerText()))
    await choose('9:16', '480p')
    await page.locator('[data-duration-select]').selectOption('-1')
    await page.locator('.dock-toggle select').selectOption('true')
    await advanced(() => field('watermark').locator('input').check())
    assert.match(await pill.innerText(), /9:16.*480p/)
    const wire = await generate(calls.videos, { model: flash26, size: '480p', ratio: '9:16', seconds: -1,
      first_frame: undefined, generate_audio: true, watermark: true }, '9:16')
    assert.ok(wire.reference_image)
  })

  await scenario('UX-08 UX-12 Seedance 2.5 Flash 五图冲突一键转换，保留顺序和提示词，等待明确提交', async ({
    page, reopen, submit, generate,
  }) => {
    const id = seedance('2.5-flash')
    const roles = ['first_frame', 'last_frame', 'reference_image', 'reference_image', 'reference_image']
    const prompt = '以图1为首帧，依次经过图3、图4和图5的场景，以图2为尾帧。'
    await store.upsertNode({
      id: 'target', kind: 'video', source: 'canvas', status: 'draft', model: id, prompt,
      position: { x: 0, y: 0 }, createdAt: Date.now(), params: { size: '480p', seconds: 5 },
    })
    // Distinct PNGs make the final wire-order assertion sensitive to reordering and omission.
    const images = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 64
      const ctx = canvas.getContext('2d')
      return ['#367b63', '#cf8c47', '#c4d9f7', '#479db6', '#a9bc67'].map(color => {
        ctx.fillStyle = color
        ctx.fillRect(0, 0, 64, 64)
        return canvas.toDataURL()
      })
    })
    for (const [index, role] of roles.entries()) {
      const source = await studio.seedImage('source-' + index, { x: -450, y: index * 350 })
      await writeFile(source.filePath, Buffer.from(images[index].split(',')[1], 'base64'))
      await store.connectEdge({ source: source.id, target: 'target', role })
    }
    await reopen(id)
    const before = calls.videos.length
    const submissions = []
    page.on('request', request => {
      if (request.method() === 'POST' && /\/(?:tasks\/video|nodes\/[^/]+\/run)$/.test(request.url())) submissions.push(request.url())
    })
    const warning = page.locator('.dock-panel [role="alert"]')
    assert.match(await warning.innerText(), /首尾帧/)
    assert.match(await warning.innerText(), /参考图/)
    assert.ok(await submit.isDisabled())
    const editor = page.locator('.dock-textarea')
    await editor.press('Control+Enter')
    await editor.press('Meta+Enter')
    assert.equal(await editor.inputValue(), prompt)
    const panel = page.locator('.dock-panel')
    for (const width of [360, 420, 1480]) {
      await page.setViewportSize({ width, height: width === 1480 ? 1000 : 850 })
      await until(async () => await page.locator('.dock-container.compact').isVisible() === (width < 500))
      const geometry = await panel.evaluate(el => {
        const rows = [el, ...el.querySelectorAll('.dock-input-warning, .dock-top-row, .dock-controls-row')]
        const actions = el.querySelectorAll('.convert-refs, [data-duration-select], .dock-submit-btn, .ref-role-select, .ref-remove-btn')
        return {
          rows: rows.map(row => [row.className, row.scrollWidth - row.clientWidth]),
          actions: [...actions].map(action => {
            const box = action.getBoundingClientRect()
            const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
            return box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight && action.contains(center)
          }),
        }
      })
      assert.equal(geometry.rows.length, 4)
      for (const [name, overflow] of geometry.rows) assert.ok(overflow <= 1, width + 'px ' + name + ' 溢出 ' + overflow)
      assert.deepEqual(geometry.actions, Array(13).fill(true), width + 'px 角色、删除、转换、时长和提交按钮均可见且互不遮挡')
      assert.ok(await submit.isDisabled())
      assert.ok(await convertImages(page).isEnabled())
      const suffix = width === 1480 ? '' : '-' + width
      await panel.screenshot({ path: join(root, 'seedance-25-conflict' + suffix + '.png'), animations: 'disabled' })
    }
    const edited = prompt + ' 保持手绘风格。'
    await editor.fill(edited)
    await convertImages(page).click()
    await until(async () => await submit.isEnabled())
    await warning.waitFor({ state: 'hidden' })
    assert.equal(await editor.inputValue(), edited)
    assert.deepEqual(await page.locator('.ref-role-select').evaluateAll(items => items.map(el => el.value)),
      roles.map(() => 'reference_image'))
    assert.deepEqual(store.getIncomingEdges('target').map(e => [e.source, e.role]),
      roles.map((_, i) => ['source-' + i, 'reference_image']))
    assert.equal(store.getNode('target').status, 'draft')
    await page.locator('.dock-panel').screenshot({ path: join(root, 'seedance-25-converted.png'), animations: 'disabled' })
    assert.deepEqual(submissions, [])
    assert.equal(calls.videos.length, before)
    const wire = await generate(calls.videos, { model: id, prompt: edited, size: '480p', seconds: 5,
      first_frame: undefined, last_frame: undefined, input_reference: undefined, reference_audio: undefined })
    assert.deepEqual(wire.reference_image, images)
  })

  await scenario('Seedance 2.5 Flash 旧失败卡解释尾帧冲突，原参数重试不提交且保留草稿', async ({
    page, open, reopen,
  }) => {
    const id = seedance('2.5-flash')
    await open(id, 'video', ['first_frame', 'last_frame', 'reference_image'])
    await store.patchNode('target', {
      status: 'failed', errorCode: 'GENERIC',
      error: '请求失败 (HTTP 400): [InvalidParameter] last frame image content cannot be mixed with reference image or draft_task content. Request id: mock-private (field: content)',
    })
    await reopen(id)
    const card = page.locator('.react-flow__node[data-id="target"]')
    assert.match(await card.locator('.card-error-text').innerText(), /首尾帧.*参考图/)
    await card.locator('summary').click()
    assert.equal(await card.locator('.error-details code').innerText(), 'HTTP 400 · InvalidParameter')
    assert.doesNotMatch(await card.innerText(), /mock-private|draft_task/)
    const editor = page.locator('.dock-textarea')
    await editor.fill('保留这一版提示词')
    const runs = []
    page.on('request', req => {
      if (req.url().endsWith('/nodes/target/run')) runs.push(req.url())
    })
    await card.locator('[data-card-retry]').click()
    await page.locator('.toast-bar').filter({ hasText: '参考图' }).waitFor()
    assert.deepEqual(runs, [])
    assert.equal(await editor.inputValue(), '保留这一版提示词')
    assert.equal(store.getNode('target').status, 'failed')
    assert.equal(store.getIncomingEdges('target').length, 3)
  })

  await scenario('HappyWan 旧失败卡禁止原参数重试，可直接修复当前卡并保留未提交的文字', async ({
    page, open, reopen, submit,
  }) => {
    const before = calls.videos.length
    await open(happy[0], 'video', ['first_frame', 'last_frame', 'reference_image'])
    await store.patchNode('target', { status: 'failed', errorCode: 'GENERIC', error: 'HTTP 400 InvalidParameter' })
    await reopen(happy[0])
    const editor = page.locator('.dock-textarea')
    await editor.fill('改完再提交，保持三张图片的顺序。')
    const runs = []
    page.on('request', req => {
      if (req.url().endsWith('/nodes/target/run')) runs.push(req.url())
    })
    await page.locator('[data-card-retry]').click()
    await page.locator('.toast-bar').filter({ hasText: /帧/ }).waitFor()
    assert.ok(await submit.isDisabled())
    await convertImages(page).click()
    await until(async () => await submit.isEnabled())
    assert.equal(await editor.inputValue(), '改完再提交，保持三张图片的顺序。')
    assert.deepEqual(store.getIncomingEdges('target').map(e => e.role), Array(3).fill('reference_image'))
    assert.equal(store.getSnapshot().nodes.filter(n => n.kind === 'video').length, 1)
    assert.deepEqual(runs, [])
    assert.equal(calls.videos.length, before)
  })

  for (const status of ['completed', 'running']) {
    await scenario('转换' + (status === 'completed' ? '已完成' : '运行中') + '卡只新建一个对比草稿，原连线不变', async ({
      page, open, submit,
    }) => {
      const before = calls.videos.length
      await open(wan, 'video', ['first_frame', 'reference_image'], { size: '720P' })
      if (status === 'running') {
        await store.patchNode('target', { status })
        await page.locator('.dock-target-thumb[title*="生成中"]').waitFor()
        assert.ok(await submit.isDisabled())
        assert.match(await page.locator('.dock-input-warning').innerText(), /首尾帧/)
        assert.equal(await page.locator('.dock-running-banner').count(), 0, '素材冲突优先，不能叠加运行横幅')
      }
      const original = structuredClone(store.getIncomingEdges('target'))
      await page.locator('.dock-textarea').fill('保留原卡，创建新的镜头。')
      await convertImages(page).click()
      const branch = await until(() => store.getSnapshot().nodes.find(n => n.model === wan && n.status === 'draft' &&
        store.getIncomingEdges(n.id).length === 2))
      await until(async () => await submit.isEnabled())
      assert.equal(store.getNode('target').status, status)
      assert.equal(store.getNode('target').prompt, '海边日出')
      assert.deepEqual(store.getIncomingEdges('target'), original)
      assert.equal(branch.prompt, '保留原卡，创建新的镜头。')
      assert.deepEqual(store.getIncomingEdges(branch.id).map(e => [e.source, e.role]),
        original.map(e => [e.source, 'reference_image']))
      assert.equal(store.getSnapshot().nodes.filter(n => n.kind === 'video').length, 2)
      assert.equal(calls.videos.length, before)
    })
  }

  await scenario('UX-08 切换视频模型后重新校验连线，H3 Max 不开放全部转为参考图', async ({
    page, open, model, submit,
  }) => {
    const before = calls.videos.length
    await open(happy[0], 'video', ['first_frame', 'reference_image'])
    for (const id of [...happy, wan, wan + '-prime', magi, h3[0], h3[1]]) {
      await model.selectOption(id)
      assert.ok(await submit.isDisabled(), id)
      assert.match(await page.locator('.dock-panel [role="alert"]').innerText(), /帧|参考图/, id)
      const convert = convertImages(page)
      if (id === h3[1]) assert.equal(await convert.count(), 0)
      else assert.ok(await convert.isVisible() && await convert.isEnabled(), id)
      await page.locator('.dock-textarea').press('Control+Enter')
    }
    assert.equal(calls.videos.length, before)
    assert.deepEqual(store.getIncomingEdges('target').map(e => e.role), ['first_frame', 'reference_image'])
  })

  for (const id of [...happy, wan, wan + '-prime', magi, h3[0]]) {
    await scenario(id.split('/')[1] + ' 首帧连线与高级参数中的视频或音频互斥', async ({
      page, open, submit, advanced, fillExtra,
    }) => {
      const before = calls.videos.length
      await open(id, 'video', ['first_frame'])
      assert.ok(await submit.isEnabled())
      for (const extra of [{ input_reference: links(1, 'mp4')[0] }, { reference_audio: links(1, 'wav')[0] }]) {
        await advanced(() => fillExtra(extra))
        assert.ok(await submit.isDisabled(), JSON.stringify(extra))
        assert.match(await page.locator('.dock-panel [role="alert"]').innerText(), /帧/)
        await page.locator('.dock-textarea').press('Meta+Enter')
      }
      await advanced(() => fillExtra({}))
      assert.ok(await submit.isEnabled())
      assert.equal(calls.videos.length, before)
    })
  }

  for (const id of [...happy, h3[0]]) {
    await scenario('UX-09 ' + id.split('/')[1] + ' 单尾帧独立提交，不添加首帧或参考图', async ({
      open, generate, inspect,
    }) => {
      await open(id, 'video', ['last_frame'])
      if (id === h3[0]) await inspect('跟随尾帧 · 768P', 'size="768P"')
      const wire = await generate(calls.videos, { model: id, first_frame: undefined, reference_image: undefined })
      assert.ok(wire.last_frame)
      assert.ok(wire.ratio === undefined || wire.ratio === 'adaptive')
    })
  }

  await scenario('Wan、Magi-2 和 Seedance 的尾帧必须配首帧', async ({ open, model, submit }) => {
    await open(wan, 'video', ['last_frame'])
    for (const id of [wan, wan + '-prime', magi, seedance('2.5-flash')]) {
      await model.selectOption(id)
      assert.ok(await submit.isDisabled(), id)
      assert.match(await submit.getAttribute('title'), /首帧/, id)
    }
  })

  await scenario('单独修改素材角色后，最后一个冲突消除才允许生成', async ({ page, open, submit }) => {
    await open(seedance('2.5-flash'), 'video', ['first_frame', 'last_frame', 'reference_image'])
    const slots = page.locator('.ref-role-select')
    await slots.nth(1).selectOption('reference_image')
    await until(async () => await slots.nth(1).inputValue() === 'reference_image' &&
      store.getIncomingEdges('target')[1].role === 'reference_image')
    assert.ok(await submit.isDisabled())
    await slots.first().selectOption('reference_image')
    await until(async () => await submit.isEnabled())
    assert.ok(await convertImages(page).isHidden())
  })

  for (const [id, maxImages, maxVideos, maxAudio] of [
    [seedance('2.0'), 9, 3, 3], [seedance('2.5-flash'), 10, 5, 5],
    [happy[1], 50, 10, 10], [wan, 10, 5, 5], [magi, 10, 5, 5], [h3[0], 9, 3, 3],
  ]) {
    await scenario(id.split('/')[1] + ' 阻止超限，保留多段音视频的输入顺序', async ({
      video, choose, submit, advanced, fillExtra, generate,
    }) => {
      await video(id)
      await choose('4:3')
      const before = calls.videos.length
      const valid = {
        reference_image: links(2, 'png'), input_reference: links(2, 'mp4').reverse(), reference_audio: links(2, 'wav').reverse(),
      }
      await advanced(async () => {
        const invalid = [
          { reference_image: links(maxImages + 1, 'png') },
          { input_reference: links(maxVideos + 1, 'mp4') },
          { reference_image: links(1, 'png')[0], reference_audio: links(maxAudio + 1, 'wav') },
        ]
        if (id === h3[0]) invalid.push({
          reference_image: links(9, 'png'), input_reference: links(3, 'mp4'), reference_audio: links(1, 'wav')[0],
        })
        if (id === seedance('2.0')) invalid.push({ reference_audio: links(1, 'wav')[0] })
        for (const params of invalid) {
          await fillExtra(params)
          assert.ok(await submit.isDisabled(), JSON.stringify(params))
        }
        await fillExtra(valid)
      })
      assert.equal(calls.videos.length, before)
      const wire = await generate(calls.videos, { model: id, first_frame: undefined, last_frame: undefined }, '4:3')
      for (const [key, list] of Object.entries(valid)) assert.deepEqual(wire[key], list, key)
    })
  }

  await scenario('Seedance 2.6 Flash 阻止首尾帧混用普通参考，修正连线后按首帧提交', async ({
    page, open, submit, locked, generate,
  }) => {
    const before = calls.videos.length
    await open(flash26, 'video', ['first_frame', 'reference_image'])
    assert.ok(await submit.isDisabled())
    assert.match(await submit.getAttribute('title'), /首.*帧/)
    await page.locator('.ref-role-select').last().selectOption('last_frame')
    await until(async () => await submit.isEnabled())
    await locked(/跟随首帧/, '1080p')
    assert.equal(calls.videos.length, before)
    const wire = await generate(calls.videos, { model: flash26, size: '1080p', ratio: undefined, reference_image: undefined })
    assert.ok(wire.first_frame && wire.last_frame)
  })

  await scenario('Seedance 2.6 Flash 参考图、视频和音频分别限 10、5、5，超限不提交', async ({
    video, advanced, fillExtra, submit, choose, generate,
  }) => {
    await video(flash26)
    await choose('4:3')
    const before = calls.videos.length
    const refs = { reference_image: links(10, 'png'), input_reference: links(5, 'mp4'), reference_audio: links(5, 'wav') }
    await advanced(async () => {
      for (const [key, list] of Object.entries(refs)) {
        await fillExtra({ ...refs, [key]: [...list, list[0]] })
        assert.ok(await submit.isDisabled(), key)
        assert.match(await submit.getAttribute('title'), new RegExp(String(list.length)))
      }
      await fillExtra(refs)
    })
    assert.equal(calls.videos.length, before)
    const wire = await generate(calls.videos, { model: flash26, size: '720p', ratio: '4:3' }, '4:3')
    for (const [key, list] of Object.entries(refs)) assert.deepEqual(wire[key], list)
  })

  await scenario('Seedance 2.6 Flash 多视频和多音频延长，保留时长并跟随源视频', async ({
    page, video, choose, advanced, field, fillExtra, locked, generate,
  }) => {
    await video(flash26)
    await choose('9:16', '1080p')
    await page.locator('[data-duration-select]').selectOption('30')
    await page.locator('.dock-toggle select').selectOption('false')
    const videos = ['https://assets.example.invalid/b.mp4', 'https://assets.example.invalid/a.mp4']
    const audio = ['https://assets.example.invalid/b.wav', 'https://assets.example.invalid/a.wav']
    await advanced(async () => {
      await field('omni_reference_task_type').locator('select').selectOption('extend')
      assert.match(await page.getByRole('alert').innerText(), /视频编辑和延长需要参考视频，请连接视频卡片。/)
      const audioField = page.getByLabel('参考音频', { exact: true })
      assert.match(await field('reference_audio').innerText(), /最多\s*5\s*段/)
      await audioField.fill(audio.join('\n'))
      await fillExtra({ input_reference: videos })
    })
    await locked(/跟随源视频.*1080p/)
    const wire = await generate(calls.videos, { model: flash26, size: '1080p', ratio: undefined,
      omni_reference_task_type: 'extend', generate_audio: false, seconds: 30 })
    assert.deepEqual(wire.input_reference, videos)
    assert.deepEqual(wire.reference_audio, audio)
  })

  for (const id of [seedance('2.6'), flash26]) {
    await scenario(id.split('/')[1] + ' 首帧不能通过高级 JSON 覆盖比例', async ({ open, advanced, fillExtra, locked, generate }) => {
      await open(id, 'video', ['first_frame'])
      await advanced(() => fillExtra({ ratio: '9:16' }))
      await locked(/首帧|自适应/)
      const wire = await generate(calls.videos, { model: id, size: '720p', ratio: undefined })
      assert.ok(wire.first_frame)
    })
  }

  for (const id of [...h3, seedance('2.0-fast'), seedance('2.5'), seedance('2.6')]) {
    await scenario(id.split('/')[1] + ' 首帧与断线', async ({ page, open, choose, locked, pill, generate }) => {
      await open(id, 'video', [id === h3[1] ? 'first_frame' : 'reference_image'])
      if (id !== h3[1]) {
        await choose('9:16')
        await page.locator('.ref-role-select').selectOption('first_frame')
      }
      await locked(/首帧|自适应/)
      await page.locator('.ref-remove-btn').click()
      await until(async () => await page.locator('.ref-role-select').count() === 0)
      if (id === h3[1]) await choose('9:16')
      assert.match(await pill.innerText(), /9:16/)
      if (h3.includes(id)) {
        await generate(calls.videos, { model: id, size: '768P', ratio: '9:16', first_frame: undefined }, '9:16')
      } else {
        const role = id === seedance('2.0-fast') ? 'reference_image' : 'first_frame'
        await store.connectEdge({ source: 'source-0', target: 'target', role })
        await page.locator('.ref-role-select').waitFor()
        const follows = role === 'first_frame'
        if (follows) await locked(/首帧|自适应/)
        else assert.match(await pill.innerText(), /9:16/)
        const wire = await generate(calls.videos, { model: id, size: follows ? '720p' : '720x1280', ratio: undefined },
          follows ? undefined : '9:16')
        assert.ok(wire[role])
      }
    })
  }

  for (const id of [...happy, seedance('2.5'), seedance('2.5-flash'), flash26]) {
    await scenario('UX-20 ' + id.split('/')[1] + ' 编辑与延长', async ({ page, video, choose, advanced, field, fillExtra, locked, pill, submit, generate, inspect }) => {
      await video(id)
      await choose('9:16')
      const duration = page.locator('[data-duration-select]')
      await duration.selectOption('10')
      const key = happy.includes(id) ? 'reference_task_type' : 'omni_reference_task_type'
      const input = 'https://assets.example.invalid/source.mp4'
      const task = value => advanced(async () => {
        await fillExtra({ input_reference: input })
        await field(key).locator('select').selectOption(value)
      })
      await task('edit')
      await locked(/源视频|自适应/)
      assert.equal(await duration.count(), 0)
      await task('extend')
      await locked(/源视频|自适应/)
      assert.equal(await duration.inputValue(), '10')
      if (happy.includes(id)) {
        await advanced(async () => {
          for (const extra of [{ reference_image: links(1, 'png')[0] }, { reference_audio: links(1, 'wav')[0] }]) {
            await fillExtra({ input_reference: input, ...extra })
            assert.ok(await submit.isDisabled())
          }
          await field(key).locator('select').selectOption('edit')
          assert.ok(await submit.isEnabled(), '编辑视频允许参考音频')
        })
      }
      await task('')
      assert.match(await pill.innerText(), /9:16/)
      const finalTask = id === happy[1] || id === seedance('2.5-flash') ? 'extend' : 'edit'
      await task(finalTask)
      await inspect(happy.includes(id) ? '跟随源视频 · 720P' : '跟随源视频 · 720p',
        happy.includes(id) ? 'size="720P" · ratio="adaptive"' : 'size="720p"')
      const wire = await generate(calls.videos, { model: id, [key]: finalTask, input_reference: input,
        size: happy.includes(id) ? '720P' : '720p' })
      if (id === flash26) assert.equal(wire.seconds, undefined)
      else if (finalTask === 'edit') assert.ok(wire.seconds === undefined || wire.seconds === -1)
      else assert.equal(wire.seconds, 10)
      assert.equal(wire.ratio, happy.includes(id) ? 'adaptive' : undefined)
    })
  }
  assert.deepEqual(calls.blocked, [])
  console.log('DIMENSIONS_UI_CASES_PASSED', passed, root)
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  for (const node of store.getSnapshot().nodes) store.cancelNodeTask(node.id)
  studio.close()
}
