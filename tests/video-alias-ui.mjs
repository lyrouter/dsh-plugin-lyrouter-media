import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { enhanced, makeMockStudio, until } from './helpers/polish-mock.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const happy = 'qwen/happywan'
const h3 = 'minimax/minimax-h3'
const max = h3 + '-max'
const magi = 'sandai/magi-2'
const seedance = ['2.0', '2.5', '2.5-flash', '2.6', '2.6-flash'].map(x => 'bytedance/doubao-seedance-' + x)
const models = [happy, happy + '-prime', ...seedance, 'qwen/wan3.0-video', magi, h3, max]
const extraModels = models.slice(1).map(id => ({ id, api_types: ['videos'],
  input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'] }))
const studio = await makeMockStudio({ extraModels, pollMs: 1, downloadDelay: 1 })
const { store, root, calls } = studio
const server = createServer((req, res) => void studio.handler(req, res))
let browser, base, movie
const clip = id => 'https://assets.example.invalid/' + id + '.webm'
const target = 'original'
const incoming = (id = target) => store.getIncomingEdges(id)
const point = i => ({ x: -510, y: 420 * i })
const connect = (source, role, label, sourceIndex = 0) =>
  store.connectEdge({ source, target, role, label, sourceIndex })
const slots = edges => edges.map(e => [e.source, e.sourceIndex, e.role, e.label])

// A decodable synthetic clip lets enhancement extract real frames. Browser requests
// for the fake HTTPS asset URLs are fulfilled in memory, including cross-origin seeks.
async function recordClip(page) {
  return Buffer.from(await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 320
    canvas.height = 180
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(16)
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' })
    const chunks = []
    recorder.ondataavailable = e => chunks.push(e.data)
    const done = new Promise((resolve, reject) => {
      recorder.onstop = resolve
      recorder.onerror = reject
    })
    recorder.start()
    for (let i = 0; i < 8; i++) {
      const sky = ctx.createLinearGradient(0, 0, 0, 180)
      sky.addColorStop(0, '#365698')
      sky.addColorStop(0.65, '#ffbd7e')
      sky.addColorStop(1, '#d47e69')
      ctx.fillStyle = sky
      ctx.fillRect(0, 0, 320, 180)
      ctx.fillStyle = '#fff2c9'
      ctx.beginPath()
      ctx.arc(226, 72 + i * 3, 26, 0, Math.PI * 2)
      ctx.fill()
      for (const [peak, height, color] of [[113, 45, '#53578a'], [261, 88, '#333c6a'], [45, 77, '#18294d']]) {
        ctx.fillStyle = color
        ctx.beginPath()
        ctx.moveTo(peak - 210, 180)
        ctx.lineTo(peak, height)
        ctx.lineTo(peak + 210, 180)
        ctx.fill()
      }
      await new Promise(resolve => setTimeout(resolve, 75))
    }
    recorder.stop()
    await done
    stream.getTracks().forEach(track => track.stop())
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))
  }))
}

async function video(id, position, options = {}) {
  return store.upsertNode({
    id, kind: 'video', model: happy, position, status: 'completed', source: 'agent',
    prompt: id === target ? '缓慢推进' : '片段' + id, params: {}, filePath: clip(id),
    createdAt: Date.now(), ...options,
  })
}

async function scenario(name, seed, run) {
  await store.clearBoard()
  await seed()
  const original = structuredClone(incoming())
  const originalNode = structuredClone(store.getNode(target))
  const originalCount = store.getSnapshot().nodes.length
  const before = calls.videos.length
  const page = await browser.newPage({ viewport: { width: 1480, height: 1040 } })
  page.setDefaultTimeout(9000)
  const errors = []
  const mutations = []
  page.on('pageerror', e => errors.push(e.message))
  const model = page.locator('select[title="选择 LYRouter 模型"]')
  const text = page.locator('.dock-textarea')
  const submit = page.locator('.dock-submit-btn')
  const tags = page.locator('.ref-role-static')
  const mentions = page.locator('.mention-role-badge.wired')
  const alert = page.getByRole('alert')
  const reopen = async () => {
    await page.goto(base + '/api/lyrouter-media/studio')
    await model.locator('option[value="google/gemini-nano-banana-3"]').waitFor({ state: 'attached' })
    await page.locator('.react-flow__node[data-id="original"] .card-prompt').click()
    await until(async () => await model.inputValue() === originalNode.model)
    assert.equal(await page.locator('.ref-thumb-box').count(), original.length)
  }
  const unchanged = () => {
    assert.deepEqual(mutations, [], '查看卡片、刷新或切模型不应触发写卡或改边')
    assert.equal(store.getSnapshot().nodes.length, originalCount)
    assert.deepEqual(incoming(), original)
    assert.equal(calls.videos.length, before)
  }
  const enhance = async (expected = enhanced) => {
    const pending = page.waitForRequest(request => request.url().endsWith('/prompt/enhance'))
    await page.locator('.enhance-pill').click()
    const request = await pending
    await until(async () => await text.inputValue() === expected)
    return request.postDataJSON().referenceDescriptors
  }
  const branch = async (action, expected, submitted = false) => {
    const response = page.waitForResponse(res => res.url().endsWith('/nodes/draft'))
    await action()
    const { node } = await (await response).json()
    assert.notEqual(node.id, target)
    assert.equal(store.getSnapshot().nodes.length, originalCount + 1)
    assert.deepEqual(slots(incoming(node.id)), expected)
    if (submitted) {
      const final = await until(() => {
        const current = store.getNode(node.id)
        return ['completed', 'failed'].includes(current.status) && current
      })
      assert.equal(final.status, 'completed', final.error)
    } else {
      assert.equal(store.getNode(node.id).status, 'draft')
    }
    assert.equal(calls.videos.length, before + Number(submitted))
    return store.getNode(node.id)
  }
  try {
    await page.route('**/*', route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.host === 'assets.example.invalid') {
        return route.fulfill({ body: movie, contentType: 'video/webm', headers: { 'access-control-allow-origin': '*' } })
      }
      if (url.origin !== base) return route.abort()
      if (url.pathname.endsWith('/version-check')) return route.fulfill({ json: { state: 'unavailable', retryAfterMs: 60_000 } })
      if (req.method() !== 'GET' && /\/(nodes|edges|tasks|upload)(\/|$)/.test(url.pathname)) mutations.push(req.method() + ' ' + url.pathname)
      return route.continue()
    })
    await page.addInitScript(() => {
      localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
      sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
    })
    await reopen()
    await run({ page, model, text, submit, alert, tags, mentions, enhance, original, unchanged, reopen, branch })
    assert.deepEqual(incoming(), original)
    assert.deepEqual(store.getNode(target), originalNode)
    assert.deepEqual(errors, [])
    console.log('PASS', name)
  } catch (error) {
    process.exitCode = 1
    console.error('FAIL', name, error)
    await page.screenshot({ path: join(root, 'failed-' + name + '.png') }).catch(() => {})
  } finally {
    await page.close()
  }
}

const origin = { x: 0, y: 0 }
const wireVideos = async (count, options = {}) => {
  await video(target, origin, options)
  for (let i = 0; i < count; i++) {
    const id = 'v' + i
    await video(id, point(i), i === 0 ? { filePaths: [clip('other'), clip(id)], selectedIndex: 0 } : {})
    await connect(id, i % 2 ? 'video_reference' : 'input_reference', i === 2 ? '风吹麦浪' : undefined, i === 0 ? 1 : 0)
  }
}
const images = [
  ['a', 1, 'first_frame', '远景'],
  ['b', 0, 'last_frame', '尾帧'],
  ['c', 0, 'reference_image', '色调'],
]
async function wireImages() {
  await video(target, origin, { model: seedance.at(-1), prompt: '@图1 开始，@图2 结束，参考 @图3 的色彩' })
  for (const [i, [id, index, role, label]] of images.entries()) {
    await studio.seedImage(id, point(i), index + 1)
    await connect(id, role, label, index)
  }
  await studio.seedImage('spare', { x: 450, y: 0 })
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
  const fixturePage = await browser.newPage()
  movie = await recordClip(fixturePage)
  await fixturePage.close()

  await scenario('UX-05 旧蒙版与截帧标签、搜索及原始润色角色', async () => {
    await studio.seedImage(target, origin)
    await studio.seedImage('base', point(0))
    await studio.seedImage('mask', point(1))
    await video('scene', { x: -1000, y: 0 })
    await store.connectEdge({ source: 'scene', target: 'base', label: '截帧' })
    await connect('base', 'edit_source', '原始构图')
    await store.addEdge('mask', target, '遮罩')
  }, async ({ page, text, mentions, enhance, unchanged, reopen }) => {
    await reopen()
    await page.locator('.react-flow__edge-text').first().waitFor()
    assert.deepEqual((await page.locator('.react-flow__edge-text').allTextContents()).sort(), ['截帧','原始构图','蒙版'].sort())
    assert.deepEqual(await page.locator('.ref-role-select option:checked').allTextContents(), ['源图','蒙版'])
    for (const query of ['遮罩','蒙版','原始构图']) {
      await text.fill('@' + query)
      assert.deepEqual(await mentions.allTextContents(), [query === '原始构图' ? query : '蒙版'])
    }
    await text.fill('保留原始构图')
    const refs = await enhance()
    assert.deepEqual(refs.map(r => [r.tag,r.roleLabel]), [['@图1','原始构图'],['@图2','遮罩']])
    assert.match(JSON.stringify(calls.chats.at(-1)), /@图2 · 遮罩/)
    unchanged()
  })

  await scenario('UX-05·06·19 真实视频卡混排、编号、重复项及生成新版本', () =>
    wireVideos(3, { params: { _agentUnlinkedVideoRefs: [
      { path: clip('hidden'), index: 1, role: 'video_reference' },
      { path: clip('v0'), index: 3, role: 'input_reference' },
    ] } }), async ({ page, text, tags, mentions, submit, enhance, unchanged, reopen, branch, original }) => {
    await reopen()
    assert.deepEqual(await tags.allTextContents(), ['参考视频', '参考视频', '参考视频 · 风吹麦浪'])
    assert.equal(await page.locator('.ref-role-select').count(), 0)
    assert.deepEqual((await page.locator('.react-flow__edge-text').allTextContents()).sort(), ['参考视频','参考视频','风吹麦浪'].sort())
    for (const query of ['输入参考','参考视频']) {
      await text.fill('@' + query)
      assert.deepEqual(await mentions.allTextContents(), ['参考视频','参考视频','风吹麦浪'])
      assert.deepEqual(await page.locator('.mention-token-tag').allTextContents(), ['@视频1','@视频2','@视频3'])
    }
    await text.fill('@风吹')
    assert.deepEqual(await mentions.allTextContents(), ['风吹麦浪'])
    await text.press('Enter')
    assert.equal((await text.inputValue()).trim(), '@视频3')
    const refs = await enhance('@视频3\n' + enhanced)
    assert.deepEqual(refs.map(r => [r.tag, r.roleLabel, r.kind]), [
      ['@视频1','输入参考 (原片: 片段v0)','video-frame'],
      ['@视频2','参考视频 (原片: 片段v1)','video-frame'],
      ['@视频3','风吹麦浪 (原片: 片段v2)','video-frame'],
    ])
    assert.match(JSON.stringify(calls.chats.at(-1)), /@视频1 · 输入参考/)
    assert.match(JSON.stringify(calls.chats.at(-1)), /@视频3 · 风吹麦浪/)
    unchanged()
    await text.fill('@视频1 到 @视频2，跟随 @视频3')
    await text.press('Escape')
    await page.locator('.dock-container').screenshot({ path: join(root, 'video-roles.png') })
    assert.equal(await submit.innerText(), '生成新版本')
    const card = await branch(() => submit.click(), slots(original), true)
    assert.equal(card.prompt, '视频1 到 视频2，跟随 视频3')
    assert.deepEqual(calls.videos.at(-1).input_reference, ['v0','hidden','v1','v0','v2'].map(clip))
  })

  await scenario('UX-07 运行卡切换视频模型、任务类型、上限和移除', async () => {
    await wireVideos(4, { status: 'running', filePath: undefined })
    await video('spare', { x: 450, y: 0 })
  }, async ({ page, model, text, submit, tags, alert, unchanged, branch, original }) => {
    for (const id of models) {
      await model.selectOption(id)
      assert.equal(await tags.count(), 4)
      assert.equal(await page.locator('.ref-role-select').count(), 0)
      await page.locator('[data-advanced-params]').click()
      const key = id.startsWith(happy) ? 'reference_task_type'
        : seedance.slice(1).includes(id) || id === magi ? 'omni_reference_task_type' : undefined
      const tasks = page.getByRole('combobox', { name: '视频任务' })
      if (key) {
        assert.equal(await page.locator('[data-param-key="' + key + '"] select').count(), 1)
        const options = await tasks.locator('option').evaluateAll(items => items.map(x => x.value))
        assert.deepEqual(options, id === magi ? ['','auto'] : ['','auto','reference','edit','extend'])
      } else assert.equal(await tasks.count(), 0)
      await page.locator('.drawer-header button').click()
      if ([seedance[0], h3, max].includes(id)) {
        assert.match(await alert.innerText(), id === max ? /仅支持纯文生视频或单张首帧/ : /3 段视频/)
        assert.ok(await submit.isDisabled())
      } else assert.equal(await alert.count(), 0)
      unchanged()
    }
    await page.locator('.ref-plus-tile').click()
    assert.equal(await page.locator('.asset-picker .asset-video').count(), 0)
    assert.equal(await page.locator('.dock-container input[type=file]').getAttribute('accept'), 'image/*')
    await page.getByRole('button', { name: '关闭素材选择' }).click()
    await text.fill('@')
    assert.equal(await page.locator('.mention-item').count(), 4)
    assert.equal(await page.locator('.mention-role-badge.wired').count(), 4)
    await text.press('Escape')
    await text.fill('缓慢推进')
    await page.locator('.react-flow__node[data-id="spare"] .wire-handle-out')
      .dragTo(page.locator('.react-flow__node[data-id="original"] .wire-handle-in'))
    await page.locator('.toast-bar').filter({ hasText: '当前模型不支持参考视频' }).waitFor()
    unchanged()
    const card = await branch(() => page.locator('.ref-remove-btn').first().click(), slots(original.slice(1)))
    assert.equal(card.model, max)
  })

  await scenario('UX-07 H3 Max 批量连线不留下半组素材', async () => {
    await video(target, origin, { model: max })
    await studio.seedImage('still', point(0))
    await video('spare', point(1))
  }, async ({ page, unchanged }) => {
    const card = id => page.locator('.react-flow__node[data-id="' + id + '"] .card-prompt')
    await card('still').click()
    await card('spare').click({ modifiers: ['ControlOrMeta'] })
    await page.getByRole('button', { name: '连接到已有卡片' }).click()
    await card(target).click()
    await page.locator('.toast-bar').filter({ hasText: '当前模型不支持参考视频' }).waitFor()
    unchanged()
  })

  await scenario('UX-07 H3 Max 文件选择器拒绝视频', () =>
    video(target, origin, { model: max }), async ({ page, unchanged }) => {
    await page.locator('.dock-container input[type=file]').setInputFiles({
      name: 'synthetic.webm', mimeType: 'video/webm', buffer: movie,
    })
    await page.locator('.toast-bar').filter({ hasText: '当前模型不支持参考视频' }).waitFor()
    unchanged()
  })

  for (const role of ['input_reference','video_reference']) {
    await scenario('UX-18 仅有未连线视频时可编辑 ' + role, () =>
      video(target, origin, { params: {
        reference_task_type: 'edit', _agentUnlinkedVideoRefs: [{ role, index: 0, path: clip('hidden') }],
      } }), async ({ submit, alert, tags, branch }) => {
      assert.equal(await tags.count(), 0)
      assert.equal(await alert.count(), 0)
      assert.ok(await submit.isEnabled())
      await branch(() => submit.click(), [], true)
      assert.equal(calls.videos.at(-1).input_reference, clip('hidden'))
      assert.equal(calls.videos.at(-1).reference_task_type, 'edit')
    })
  }

  await scenario('UX-19 加素材', wireImages, async ({ page, branch }) => {
    await page.locator('.ref-plus-tile').click()
    await branch(() => page.locator('.asset-tile[title^="spare"]').click(),
      [...images, ['spare',0,'reference_image','参考图']])
  })
  await scenario('UX-19 转参考图', wireImages, async ({ page, branch }) => {
    await branch(() => page.getByRole('button', { name: '全部转为参考图' }).click(),
      [['a',1,'reference_image','远景'], ['b',0,'reference_image','参考图'], images[2]])
  })
  await scenario('UX-19 交换首尾帧', wireImages, async ({ page, branch }) => {
    await branch(() => page.locator('.ref-role-select').first().selectOption('last_frame'),
      [['a',1,'last_frame','远景'], ['b',0,'first_frame','首帧'], images[2]])
  })
  await scenario('UX-19 移除素材', wireImages, async ({ page, branch }) => {
    const node = await branch(() => page.locator('.ref-remove-btn').nth(1).click(), [images[0],images[2]])
    assert.match(node.prompt, /@图1.*@图2 的色彩/)
    assert.doesNotMatch(node.prompt, /@图3/)
  })
  assert.deepEqual(calls.blocked, [])
  assert.equal(calls.images.length, 0)
  console.log('Video role screenshots', root)
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  studio.close()
}
