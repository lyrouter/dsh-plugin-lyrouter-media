import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
  : 'playwright')
const imageModel = 'bytedance/doubao-seedream-5.5'
const nano = 'google/gemini-nano-banana-3'
const videoModel = 'qwen/happywan'
const comparisonModel = 'alibaba/wan3.0-preview'
const interrupted = {
  id:'interrupted', kind:'video', source:'canvas', model:videoModel, prompt:'重启前的视频',
  status:'running', taskStage:'rendering', taskId:'mock-old-job', position:{ x:0, y:0 },
  params:{ seconds:4, size:'720P' }, createdAt:Date.now(),
}
const downloading = {
  ...interrupted, id:'downloading', taskId:'mock-old-download', taskStage:'downloading', position:{ x:-445, y:0 },
}
// Load interrupted jobs from disk so this exercises the real recovery path.
const studio = await makeMockStudio({
  persistedBoard:{ nodes:[interrupted, downloading] },
  extraModels:[{ id:comparisonModel, api_types:['videos'], input_modalities:['text','image'], output_modalities:['video'] }],
})
const { store, calls, root } = studio
const server = createServer((req, res) => void studio.handler(req, res))
const cases = []
let base, browser

// Keep the model mock on the server side. Assertions read the final upstream JSON,
// after the browser, canvas routes, parameter whitelist and client normalization.
async function scenario(name, run) {
  const context = await browser.newContext({ viewport:{ width:1480, height:1000 } })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', err => errors.push(err.message))
  page.setDefaultTimeout(8000)
  const model = page.locator('select[title="选择 LYRouter 模型"]')
  const prompt = page.locator('.dock-textarea')
  const submit = page.locator('.dock-submit-btn')
  const pill = page.locator('.ratio-trigger-pill')
  const tab = label => page.locator('.mode-tabs').getByRole('button', { name:label, exact:true }).click()
  const tier = async label => {
    await pill.click()
    await page.getByRole('button', { name:label, exact:true }).click()
    await pill.click()
  }
  const ready = async () => {
    await prompt.waitFor()
    await model.locator('option[value="' + imageModel + '"], option[value="' + videoModel + '"]').first().waitFor({ state:'attached' })
  }
  const snapshot = label => page.locator('.dock-container').screenshot({ path:join(root, label + '.png') })
  const generate = async (requests, expected) => {
    assert.equal(await model.inputValue(), expected.model)
    assert.ok(await submit.isEnabled())
    const count = requests.length
    const ids = new Set(store.getSnapshot().nodes.map(node => node.id))
    await submit.click()
    const newNode = await until(() => store.getSnapshot().nodes.find(node =>
      !ids.has(node.id) && ['completed','failed'].includes(node.status)))
    assert.equal(newNode.status, 'completed', newNode.error)
    assert.equal(requests.length, count + 1)
    const payload = requests[count]
    for (const [key, value] of Object.entries(expected)) assert.equal(payload[key], value, key + ' 与当前界面不一致')
    return payload
  }
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
    await context.addInitScript(() => {
      localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
      sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
    })
    await page.goto(base + '/api/lyrouter-media/studio')
    await ready()
    await run({ page, model, prompt, submit, pill, tab, tier, ready, snapshot, generate })
    assert.deepEqual(errors, [])
    cases.push({ name, passed:true })
    console.log('PASS', name)
  } catch (err) {
    cases.push({ name, passed:false, reason:String(err) })
    await page.screenshot({ path:join(root, 'failure-' + cases.length + '.png') }).catch(() => {})
    console.error('FAIL', name, err)
    process.exitCode = 1
  } finally {
    await context.close()
  }
}

try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  base = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined, headless: true,
    env: {
      ...process.env,
      HOME: join(root, 'home'),
      // The checkout path on GitHub Actions exceeds Chrome's Unix socket limit.
      TMPDIR: process.env.RUNNER_TEMP || join(root, 'tmp'),
    },
    args: ['--disable-background-networking','--disable-component-update','--no-first-run','--disable-sync',
      '--disable-features=OptimizationHints,MediaRouter','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })

  await scenario('视频重启后只查询和下载原任务，不重新提交', async ({ page, submit }) => {
    const card = page.locator('.react-flow__node[data-id="interrupted"]')
    await card.locator('.card-error-text').waitFor()
    await card.locator('.media-card').screenshot({ path:join(root, 'restart.png') })
    assert.equal(await card.locator('[data-card-retry]').count(), 0, '已有任务号不能显示原参数重试')
    const recover = card.locator('[data-card-recover-video]')
    assert.match(await recover.textContent(), /查询.*无需重新生成/)
    await card.locator('.card-prompt').click()
    assert.match(await submit.textContent(), /继续查询/)
    await recover.click()
    await card.locator('.card-status-ok').waitFor()
    const node = store.getNode(interrupted.id)
    assert.equal(node.taskId, interrupted.taskId)
    assert.ok(node.filePath)
    const taskPath = '/v1/videos/' + interrupted.taskId
    assert.ok(calls.videoReads.some(r => r.method === 'GET' && r.path === taskPath))
    assert.deepEqual(calls.videoReads.at(-1), { method:'GET', path:taskPath + '/content' })
    assert.equal(calls.videos.length, 0)
  })

  await scenario('重启时下载中断，从输入栏重试沿用原任务取回文件', async ({ page, submit }) => {
    const card = page.locator('.react-flow__node[data-id="downloading"]')
    await card.locator('.card-error-text').waitFor()
    assert.match(await card.locator('[data-card-recover-video]').textContent(), /重新下载.*无需重新生成/)
    await card.locator('.card-prompt').click()
    assert.match(await submit.textContent(), /重新下载/)
    const before = calls.videoReads.length
    await submit.click()
    await card.locator('.card-status-ok').waitFor()
    assert.equal(store.getNode(downloading.id).taskId, downloading.taskId)
    const taskPath = '/v1/videos/' + downloading.taskId
    const reads = calls.videoReads.slice(before)
    assert.ok(reads.every(r => r.method === 'GET' && (r.path === taskPath || r.path === taskPath + '/content')))
    assert.equal(reads.filter(r => r.path === taskPath + '/content').length, 1)
    assert.equal(calls.videos.length, 0)
  })

  await scenario('运行卡的进度和完成事件保留未提交对比稿的文案、模型、档位与独立草稿', async ({ page, model, tier, pill, prompt, submit, snapshot }) => {
    const original = '正在执行的请求'
    const comparison = '未提交的对比方案，增加海浪声'
    const independent = '独立新建中的内容'
    await prompt.fill(independent)
    const video = await store.upsertNode({ ...interrupted, id:'parallel', taskId:'mock-active-job',
      prompt:original, position:{ x:445, y:0 }, createdAt:Date.now() })
    const card = page.locator('.react-flow__node[data-id="parallel"]')
    const enter = () => card.locator('.card-prompt').click()
    const leave = page.locator('[title="退出当前卡片编辑，回到新建模式"]')
    const checkReselect = async () => {
      assert.equal(await prompt.inputValue(), comparison)
      await leave.click()
      assert.equal(await prompt.inputValue(), independent)
      await enter()
      assert.equal(await prompt.inputValue(), comparison, '切回卡片后对比文案丢失')
      assert.equal(await model.inputValue(), comparisonModel)
      assert.match(await pill.innerText(), /1080P/)
      assert.equal(store.getNode(video.id).prompt, original)
      assert.equal(store.getNode(video.id).model, videoModel)
      assert.equal(store.getNode(video.id).params.size, '720P')
      assert.ok(await submit.isEnabled())
    }
    await enter()
    assert.equal(await prompt.inputValue(), original)
    await prompt.fill(comparison)
    await model.selectOption(comparisonModel)
    await tier('1080P 超清')
    await store.patchNode(video.id, { progress:42 })
    await until(async () => (await card.innerText()).includes('42%'))
    await checkReselect()
    await store.patchNode(video.id, { status:'completed', filePath:store.getNode(interrupted.id).filePath })
    await card.locator('.card-status-ok').waitFor()
    await checkReselect()
    await snapshot('comparison-after-completion')
    assert.equal(calls.videos.length, 0)
  })

  await scenario('Gemini 4K 切到 HappyWan，画面和请求均为 720P', async ({ model, prompt, pill, tier, tab, generate, snapshot }) => {
    await model.selectOption(nano)
    await tier('4K 超清')
    assert.match(await pill.innerText(), /4K/)
    await tab('生视频')
    await prompt.fill('海浪轻轻翻滚')
    assert.match(await pill.innerText(), /自适应.*720P/)
    await snapshot('image-to-video')
    await generate(calls.videos, { model:videoModel, size:'720P' })
  })

  await scenario('HappyWan 1080P 切到 Seedream，画面和请求均为 2K', async ({ page, prompt, pill, tier, tab, generate, snapshot }) => {
    await tab('生视频')
    await tier('1080P 超清')
    assert.match(await pill.innerText(), /1080P/)
    await page.locator('[data-duration-select]').selectOption('10')
    await tab('生图')
    await prompt.fill('海边灯塔')
    assert.match(await pill.innerText(), /自动.*2K/)
    await snapshot('video-to-image')
    const payload = await generate(calls.images, { model:imageModel, size:'2K' })
    assert.ok(!('seconds' in payload))
  })

  await scenario('切换模式并刷新后保留各自的档位和视频时长', async ({ page, model, prompt, pill, tier, tab, ready, generate }) => {
    await model.selectOption(nano)
    await tier('4K 超清')
    await tab('生视频')
    await tier('1080P 超清')
    const duration = page.locator('[data-duration-select]')
    await duration.selectOption('10')
    await tab('生图')
    assert.match(await pill.innerText(), /4K/)
    await page.reload()
    await ready()
    assert.equal(await model.inputValue(), nano)
    assert.match(await pill.innerText(), /4K/)
    await tab('生视频')
    assert.match(await pill.innerText(), /1080P/)
    assert.equal(await duration.inputValue(), '10')
    await prompt.fill('灯塔运镜')
    await generate(calls.videos, { model:videoModel, size:'1080P', seconds:10 })
  })

  await scenario('迁移曾混入图片档位的旧版视频草稿，保留原词与时长并按界面档位提交', async ({ page, prompt, pill, ready, generate }) => {
    await page.evaluate(draft => localStorage.setItem('lyrouter_studio_standalone_draft', JSON.stringify(draft)), {
      kind:'video', prompt:'升级前尚未提交', model:{ image:nano, edit:imageModel, video:videoModel },
      params:{ size:'4K', seconds:10 }, extra:'',
    })
    await page.reload()
    await ready()
    assert.equal(await prompt.inputValue(), '升级前尚未提交')
    assert.match(await pill.innerText(), /720P/)
    assert.equal(await page.locator('[data-duration-select]').inputValue(), '10')
    await generate(calls.videos, { model:videoModel, size:'720P', seconds:10 })
  })

  await scenario('草稿模型下架后禁用按钮和快捷键，必须显式重选', async ({ page, model, prompt, submit, ready, snapshot, generate }) => {
    await model.selectOption(nano)
    await prompt.fill('切换账号后保留的描述')
    await page.route('**/api/lyrouter-media/models', async route => {
      const response = await route.fetch()
      const catalog = await response.json()
      catalog.models = catalog.models.filter(item => item.id !== nano)
      catalog.count = catalog.models.length
      await route.fulfill({ response, json:catalog })
    })
    await page.reload()
    await ready()
    await snapshot('model-unavailable')
    assert.equal(await prompt.inputValue(), '切换账号后保留的描述')
    assert.ok(await submit.isDisabled(), '模型不可用时不能默默使用旧模型或首个可用模型')
    assert.equal(await model.inputValue(), nano)
    assert.match(await model.locator('option:checked').innerText(), /不可用.*重新选择/)
    assert.ok(await model.locator('option:checked').isDisabled())
    const before = calls.images.length
    const taskRequests = []
    page.on('request', req => { if (req.method() === 'POST' && req.url().includes('/tasks/')) taskRequests.push(req.url()) })
    await prompt.press('Control+Enter')
    await prompt.press('Meta+Enter')
    await model.selectOption(imageModel)
    assert.deepEqual(taskRequests, [])
    assert.equal(calls.images.length, before)
    await generate(calls.images, { model:imageModel, prompt:'切换账号后保留的描述' })
    assert.equal(taskRequests.length, 1)
  })

  const staleEnhancement = (changeName, change) => scenario('润色时' + changeName + '，过期结果不覆盖原词', async dock => {
    const { page, prompt, tab } = dock
    let resume
    const hold = new Promise(resolve => { resume = resolve })
    const count = calls.chats.length
    await page.route('**/prompt/enhance', async route => {
      const response = await route.fetch()
      await hold
      await route.fulfill({ response })
    })
    const original = '海边的鸟'
    await prompt.fill(original)
    await page.locator('.enhance-pill').click()
    try {
      await until(() => calls.chats.length > count)
      await change(dock)
      assert.equal(await prompt.inputValue(), original)
    } finally {
      resume()
    }
    await page.locator('.enhance-spinner').waitFor({ state:'hidden' })
    assert.equal(await prompt.inputValue(), original)
    await tab('生图')
    assert.equal(await prompt.inputValue(), original)
  })
  await staleEnhancement('切换到生视频', ({ tab }) => tab('生视频'))
  await staleEnhancement('切换视频再返回生图', async ({ tab }) => {
    await tab('生视频')
    await tab('生图')
  })
  await staleEnhancement('更换目标模型', ({ model }) => model.selectOption(nano))

  await scenario('明确终止的视频重试标明新任务和计费风险', async ({ page, submit }) => {
    const before = calls.videos.length
    await store.patchNode(interrupted.id, {
      status:'failed', errorCode:'GENERIC', error:'上游已明确终止任务', filePath:undefined,
    })
    const card = page.locator('.react-flow__node[data-id="interrupted"]')
    const retry = card.locator('[data-card-retry]')
    await retry.waitFor()
    assert.match(await retry.innerText(), /新任务.*计费/)
    assert.equal(await card.locator('[data-card-recover-video]').count(), 0)
    await card.locator('.card-prompt').click()
    assert.match(await submit.getAttribute('title'), /新视频任务.*计费/)
    assert.equal(calls.videos.length, before)
  })

  await scenario('模型列表临时加载失败时保留草稿，恢复后可继续编辑', async ({ page, model, prompt, submit, ready }) => {
    const before = calls.images.length
    await model.selectOption(nano)
    await prompt.fill('断网前的文案')
    await page.route('**/api/lyrouter-media/models', route => route.fulfill({
      status:503, json:{ error:'temporary error' },
    }), { times:1 })
    await page.reload()
    await until(async () => (await submit.getAttribute('title'))?.includes('模型加载失败'))
    assert.ok(await submit.isDisabled())
    assert.equal(await prompt.inputValue(), '断网前的文案')
    await prompt.press('Meta+Enter')
    await page.reload()
    await ready()
    assert.equal(await model.inputValue(), nano)
    assert.ok(await submit.isEnabled())
    assert.equal(calls.images.length, before)
  })

  console.log('RELEASE_UI_CASES_PASSED', cases.filter(item => item.passed).length, '/', cases.length, root)
} finally {
  await writeFile(join(root, 'ui-result.json'), JSON.stringify({ cases, passed: !process.exitCode }, null, 2))
  await browser?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  for (const node of store.getSnapshot().nodes) store.cancelNodeTask(node.id)
  studio.close()
}
