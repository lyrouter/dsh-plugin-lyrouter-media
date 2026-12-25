import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { describeStorageStatus } from '../dist/storage-config.js'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeMockStudio, png, until } from './helpers/polish-mock.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
  : 'playwright')
const imageModel = 'bytedance/doubao-seedream-5.5'
const nano = 'google/gemini-nano-banana-3'
const videoModel = 'qwen/happywan'
const comparisonModel = 'alibaba/wan3.0-preview'
const seedance = 'bytedance/doubao-seedance-2.6'
const qwen = 'qwen/qwen-image-3.0'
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
  extraModels:[
    { id:seedance, api_types:['videos'], input_modalities:['text','image','video','audio'], output_modalities:['video'], supported_params:[] },
    { id:qwen, api_types:['images_generations','images_edits'], input_modalities:['text','image'], output_modalities:['image'] },
    { id:comparisonModel, api_types:['videos'], input_modalities:['text','image'], output_modalities:['video'] }],
})
const { store, calls, root } = studio
// Keep the actual Studio probe and Webhook adapter in the test path. Only the
// upload service and its download URL are fixtures on the same loopback server.
const server = createServer((req, res) => {
  if (req.method === 'POST' && ['/probe/deny', '/probe/partial', '/probe/upload'].includes(req.url)) {
    req.resume()
    if (req.url === '/probe/deny') return res.writeHead(403).end('Access denied')
    if (req.url === '/probe/partial') return res.end(base + '/probe/truncated.png')
    return res.end(base + '/probe/image.png')
  }
  if (req.method === 'GET' && req.url === '/probe/truncated.png') {
    res.writeHead(200, { 'Content-Type':'image/png', 'Content-Length':png.length })
    res.write(png.subarray(0, 8))
    return setTimeout(() => res.destroy(), 80)
  }
  if (req.method === 'GET' && req.url === '/probe/image.png') {
    return res.writeHead(200, { 'Content-Type':'image/png' }).end(png)
  }
  void studio.handler(req, res)
})
const cases = []
let base, browser

// Keep the model mock on the server side. Assertions read the final upstream JSON,
// after the browser, canvas routes, parameter whitelist and client normalization.
async function scenario(name, run, deviceScaleFactor = 1, { fresh = false, width = 1480 } = {}) {
  const context = await browser.newContext({ viewport:{ width, height:width < 600 ? 740 : 1000 }, deviceScaleFactor })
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
    await context.addInitScript(fresh => {
      if (!fresh) localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
      sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
    }, fresh)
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
    assert.match(await card.locator('.card-error-text').innerText(), /查询原任务/)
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

  const staleEnhancement = (changeName, change, endsInVideo = false) => scenario('润色时' + changeName + '，过期结果不覆盖原词', async dock => {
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
    const videoDraft = '镜头沿着海岸线平移'
    await tab('生视频')
    await prompt.fill(videoDraft)
    await tab('生图')
    await prompt.fill(original)
    await page.locator('.enhance-pill').click()
    try {
      await until(() => calls.chats.length > count)
      await change(dock)
      assert.equal(await prompt.inputValue(), endsInVideo ? videoDraft : original)
    } finally {
      resume()
    }
    await page.locator('.enhance-spinner').waitFor({ state:'hidden' })
    assert.equal(await prompt.inputValue(), endsInVideo ? videoDraft : original)
    await tab('生图')
    assert.equal(await prompt.inputValue(), original)
    await tab('生视频')
    assert.equal(await prompt.inputValue(), videoDraft)
  })
  await staleEnhancement('切换到生视频', ({ tab }) => tab('生视频'), true)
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
    assert.equal(await submit.innerText(), '重新生成')
    assert.equal(calls.videos.length, before)
    await retry.click()
    await card.locator('.card-status-ok').waitFor()
    assert.equal(calls.videos.length, before + 1)
    assert.equal(calls.videos[before].prompt, interrupted.prompt)
    assert.equal(store.getNode(interrupted.id).taskId, 'mock-video-' + (before + 1))
  })

  await scenario('异步失败卡用中文解释限流，重开仍可展开安全详情，不触发重试', async ({ page, prompt, ready }) => {
    const before = calls.videos.length
    const error = 'LYRouter POST /videos 请求失败 (HTTP 429): [rate_limit_exceeded] Bearer sk-test-private https://assets.example.invalid/a?sig=private'
    await store.patchNode(interrupted.id, { status:'failed', errorCode:'GENERIC', error, filePath:undefined })
    const card = page.locator('.react-flow__node[data-id="interrupted"]')
    const summary = card.locator('.card-error-text')
    await until(async () => (await summary.innerText()).includes('请求过于频繁'))
    await page.reload()
    await ready()
    await summary.waitFor()
    assert.match(await summary.innerText(), /请求过于频繁/)
    assert.doesNotMatch(await card.innerText(), /HTTP|rate_limit|Bearer/)
    const previous = await prompt.inputValue()
    await card.locator('.media-card').screenshot({ path:join(root, 'error-card.png') })
    await card.getByText('错误详情', { exact:true }).click()
    await card.locator('.error-details code').waitFor()
    assert.equal(await card.locator('.error-details code').innerText(), 'HTTP 429 · rate_limit_exceeded')
    assert.doesNotMatch(await card.textContent(), /Bearer|private|assets\.example/)
    assert.equal(store.getNode(interrupted.id).error, error)
    assert.equal(calls.videos.length, before)
    assert.equal(await prompt.inputValue(), previous)
    await card.locator('.media-card').screenshot({ path:join(root, 'error-card-details.png') })
  }, 3)

  await scenario('润色接口嵌套报错保留文案，窄屏的详情可展开和关闭', async ({ page, prompt }) => {
    await page.setViewportSize({ width:400, height:820 })
    await prompt.fill('海边的小灯塔')
    await page.route('**/api/lyrouter-media/prompt/enhance', route => route.fulfill({
      status:401, json:{ error:{ code:'invalid_api_key', message:'Invalid API key sk-test-private' } },
    }), { times:1 })
    await page.locator('.enhance-pill').click()
    const toast = page.locator('.toast-bar').filter({ hasText:'身份验证失败' })
    await toast.waitFor()
    assert.match(await toast.innerText(), /AI 润色失败[\s\S]*API Key/)
    assert.doesNotMatch(await toast.innerText(), /HTTP|invalid_api_key/)
    await toast.locator('summary').click()
    await toast.locator('code').waitFor()
    assert.equal(await toast.locator('code').innerText(), 'HTTP 401 · invalid_api_key')
    assert.doesNotMatch(await toast.textContent(), /sk-test-private/)
    const box = await toast.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= 400)
    await toast.screenshot({ path:join(root, 'error-toast.png') })
    await toast.getByRole('button', { name:'关闭提示' }).click()
    assert.equal(await prompt.inputValue(), '海边的小灯塔')
    await toast.waitFor({ state:'hidden' })
  })

  await scenario('缺少密钥时润色指向顶部钥匙图标，保留草稿且不调用模型', async ({ page, prompt }) => {
    const draft = '海边的灯塔，远处有一艘白帆船'
    const before = calls.chats.length
    studio.setCredentialEnabled(false)
    try {
      await page.setViewportSize({ width:620, height:820 })
      await page.reload()
      const dismiss = page.getByRole('button', { name:'暂不配置' })
      await dismiss.click()
      await prompt.fill(draft)
      await page.locator('.enhance-pill').click()
      const toast = page.locator('.toast-bar').filter({ hasText:'AI 润色失败' })
      await toast.filter({ hasText:'请点击画布顶部的钥匙图标，配置 LYRouter API Key。' }).waitFor()
      assert.doesNotMatch(await toast.innerText(), /右上角|HTTP|LYROUTER_API_KEY/)
      assert.equal(await prompt.inputValue(), draft)
      assert.equal(calls.chats.length, before)
      await toast.screenshot({ path:join(root, 'error-key-hint.png') })
      await page.locator('.studio-topbar button:has(.lucide-key-round)').click()
      await dismiss.click()
      assert.equal(await prompt.inputValue(), draft)
    } finally {
      studio.setCredentialEnabled(true)
    }
  })

  await scenario('托管验证区分失败、成功和已跳过，保留未读、未校验和未清理的原因', async ({ page }) => {
    await page.locator('.studio-topbar button:has(.lucide-server)').click()
    const modal = page.locator('.modal-card').filter({ hasText:'参考素材托管' })
    await modal.locator('select:has(option[value="webhook"])').selectOption('webhook')
    const endpoint = modal.getByPlaceholder('https://upload.example.com/api/upload')
    const probe = modal.getByRole('button', { name:'测试连通性' })
    const rows = modal.locator('[data-stage-status]')
    const result = rows.first().locator('..')
    const statuses = () => rows.evaluateAll(items => items.map(row => row.dataset.stageStatus))
    await endpoint.fill(base + '/probe/deny')
    await probe.click()
    await modal.getByText(/连通性验证未通过/).waitFor()
    assert.deepEqual(await statuses(), ['error','skipped','skipped','skipped'])
    assert.match(await rows.first().innerText(), /素材服务拒绝了访问/)
    assert.equal(await result.locator('.lucide-circle-x').count(), 1)
    assert.equal(await result.locator('.lucide-circle-check').count(), 0)
    const skipped = modal.locator('[data-stage-status="skipped"]')
    assert.equal(await skipped.locator('.lucide-circle-minus').count(), 3)
    for (const [index, reason] of ['因前置阶段失败未执行读取','因前置阶段失败未执行校验','该服务不支持自动删除测试对象'].entries()) {
      const row = skipped.nth(index)
      assert.ok((await row.innerText()).includes('已跳过（' + reason + '）'))
      const rgb = await row.locator('svg').evaluate(el => getComputedStyle(el).stroke.match(/\d+/g).map(Number))
      assert.ok(Math.max(...rgb) - Math.min(...rgb) < 40, '跳过步骤使用中性灰色图标')
    }
    await result.screenshot({ path:join(root, 'probe-skipped.png') })
    await endpoint.fill(base + '/probe/partial')
    await probe.click()
    await modal.getByText(/未能完整读取测试图片/).waitFor()
    assert.deepEqual(await statuses(), ['success','error','skipped','skipped'])
    assert.equal(await result.locator('.lucide-circle-x').count(), 1)
    assert.doesNotMatch(await result.innerText(), /terminated|READ_INCOMPLETE/)
    await result.screenshot({ path:join(root, 'probe-partial.png') })
    await endpoint.fill(base + '/probe/upload')
    await probe.click()
    await modal.getByText(/连通性验证通过/).waitFor()
    assert.deepEqual(await statuses(), ['success','success','success','skipped'])
    assert.equal(await result.locator('.lucide-circle-check').count(), 3)
    assert.equal(await result.locator('.lucide-circle-x').count(), 0)
    assert.match(await skipped.innerText(), /已跳过.*不支持自动删除/)
    await result.screenshot({ path:join(root, 'probe-success.png') })
    await modal.getByRole('button', { name:'取消', exact:true }).click()
  })

  await scenario('提交遇到非 JSON 服务错误或断网时提示先检查任务，保留草稿', async ({ page, prompt, submit }) => {
    const before = calls.images.length
    await prompt.fill('河岸边的森林')
    const path = '**/api/lyrouter-media/tasks/image'
    await page.route(path, route => route.fulfill({ status:503, contentType:'text/html', body:'<html>private</html>' }), { times:1 })
    await submit.click()
    const toast = page.locator('.toast-bar')
    await toast.filter({ hasText:'服务暂时不可用' }).waitFor()
    assert.doesNotMatch(await toast.innerText(), /HTTP|503|private/)
    await page.route(path, route => route.abort(), { times:1 })
    await submit.click()
    await toast.filter({ hasText:'网络连接中断' }).waitFor()
    assert.match(await toast.innerText(), /避免重复计费/)
    assert.equal(await prompt.inputValue(), '河岸边的森林')
    assert.equal(calls.images.length, before)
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

  await scenario('Qwen 3.0 选档默认方图，切回自动不发送尺寸', async ({ page, model, prompt, pill, tier, generate }) => {
    await model.selectOption(qwen)
    assert.equal(await pill.innerText(), '自动')
    await tier('2K 高清')
    assert.match(await pill.innerText(), /1:1.*2K/)
    assert.match(await pill.getAttribute('title'), /所选规格.*2048 × 2048/)
    await pill.click()
    const preview = page.locator('.ratio-api-preview')
    assert.equal(await preview.locator('.ratio-summary').innerText(), '2048 × 2048')
    assert.ok(await preview.locator('code').isHidden())
    await preview.getByText('查看画幅参数').click()
    assert.equal(await preview.locator('code').innerText(), 'size="2048x2048"')
    await page.locator('.ratio-card').filter({ hasText:'自动' }).click()
    await pill.click()
    assert.equal(await pill.innerText(), '自动')
    await prompt.fill('夕阳')
    await page.locator('[data-advanced-params]').click()
    const thinking = page.locator('.field-card[data-param-key="enable_thinking"]')
    assert.doesNotMatch(await thinking.innerText(), /enable_thinking/)
    await thinking.getByText('参数说明').click()
    assert.equal(await thinking.locator('code').innerText(), 'enable_thinking')
    await thinking.locator('input').check()
    await page.locator('[data-param-key="prompt_extend_mode"] select').selectOption('agent')
    await page.locator('.drawer-header button').click()
    const body = await generate(calls.images, { model:qwen, enable_thinking:true, prompt_extend_mode:'agent' })
    assert.ok(!('size' in body))
    assert.equal(calls.imagePaths.at(-1), '/v1/images/generations')
  })

  await scenario('Qwen 3.0 画布参考图改图，2K 竖图与张数一致', async ({ page, model, prompt, pill, tier, submit, snapshot }) => {
    const source = await studio.seedImage('qwen-source', { x:0, y:0 })
    const draft = await store.upsertNode({ id:'qwen-edit', kind:'image', source:'canvas', status:'draft',
      model:qwen, prompt:'改图', params:{}, position:{ x:440, y:0 }, createdAt:Date.now() })
    await store.connectEdge({ source:source.id, target:draft.id, role:'edit_source' })
    await page.locator('.react-flow__node[data-id="qwen-edit"] .card-prompt').click()
    await until(async () => await model.inputValue() === qwen)
    await prompt.fill('竖版构图')
    await tier('2K 高清')
    await pill.click()
    await page.locator('.ratio-card').filter({ hasText:'9:16' }).click()
    await pill.click()
    await page.getByLabel('生成张数', { exact:true }).selectOption('6')
    await page.locator('[data-advanced-params]').click()
    assert.equal(await page.locator('.advanced-drawer option[value="agent"]').count(), 0)
    const extend = page.locator('[data-param-key="prompt_extend"] input')
    await extend.check()
    await extend.uncheck()
    await page.locator('.drawer-header button').click()
    await snapshot('qwen-3-edit')
    const before = calls.images.length
    await submit.click()
    await until(() => calls.images.length > before)
    assert.equal(calls.imagePaths.at(-1), '/v1/images/edits')
    assert.match(calls.images[before].image, /^data:image/)
    assert.equal(calls.images[before].size, '1440x2560')
    assert.equal(calls.images[before].prompt_extend, false)
    assert.equal(calls.images[before].n, 6)
    assert.equal(store.getNode(draft.id).aspectRatio, '9:16')
  })

  await scenario('Seedance 2.6 编辑沿用源时长，4K 和多视频、多音频保序', async ({ page, model, prompt, pill, tab, generate, snapshot }) => {
    await tab('生视频')
    await model.selectOption(seedance)
    await prompt.fill('改为夜景')
    await pill.click()
    assert.equal(await page.locator('.tier-pill').count(), 3)
    await page.locator('.tier-pill').filter({ hasText:'4K' }).click()
    await page.locator('.ratio-card').filter({ hasText:'1:1' }).click()
    await pill.click()
    await page.locator('[data-duration-select]').selectOption('10')
    await page.locator('[data-advanced-params]').click()
    const videos = ['https://assets.example.invalid/b.mp4','https://assets.example.invalid/a.mp4']
    const audio = ['https://assets.example.invalid/b.wav','https://assets.example.invalid/a.wav']
    await page.locator('[data-param-key="omni_reference_task_type"] select').selectOption('edit')
    assert.ok(await page.locator('.dock-submit-btn').isDisabled())
    assert.match(await page.getByRole('alert').innerText(), /视频编辑和延长需要参考视频，请连接视频卡片。/)
    await page.getByLabel('参考音频', { exact:true }).fill(audio.join('\n'))
    const extra = page.locator('#extra-params-json')
    await extra.fill(JSON.stringify({ input_reference:videos, omni_reference_task_type:null }))
    assert.ok(await page.locator('.dock-submit-btn').isDisabled())
    await extra.fill(JSON.stringify({ input_reference:videos }))
    await page.locator('.drawer-header button').click()
    assert.equal(await page.locator('[data-duration-select]').count(), 0)
    assert.match(await pill.innerText(), /跟随源视频.*4K/)
    await snapshot('seedance-26-edit')
    const body = await generate(calls.videos, { model:seedance, size:'4k', omni_reference_task_type:'edit' })
    assert.deepEqual(body.input_reference, videos)
    assert.deepEqual(body.reference_audio, audio)
    assert.ok(!('seconds' in body) && !('ratio' in body))
  })

  await scenario('参考图润色被截断时保留草稿，完整回复从头显示、可滚动并还原', async ({ page, prompt, snapshot }) => {
    const source = await studio.seedImage('polish-source', { x:0, y:0 })
    const original = '在圣诞树左侧加一位圣诞老人，保留原有文案。'
    const draft = await store.upsertNode({ id:'polish-edit', kind:'image', source:'canvas', status:'draft',
      model:imageModel, prompt:original, params:{}, position:{ x:440, y:0 }, createdAt:Date.now() })
    await store.connectEdge({ source:source.id, target:draft.id, role:'edit_source' })
    await page.locator('.react-flow__node[data-id="polish-edit"] .card-prompt').click()
    await until(async () => await prompt.inputValue() === original)
    const polish = page.locator('.enhance-pill')
    const undo = page.getByRole('button', { name:'还原', exact:true })
    const before = calls.chats.length
    const shortHeight = await prompt.evaluate(el => el.clientHeight)
    const partial = '保留海报中“平安喜乐”和“MERRY CHRISTMAS”的文字与排版，保留金顶圣诞树、金白球饰、金色树座和原镜头机位。在树左侧留白处加入一位写实圣诞老人，红白绒袍、白胡须、金扣腰带、黑靴，侧'
    studio.setChatResponse('[意图:精准改图]\n' + partial, 'length')
    await polish.click()
    await page.locator('.toast-bar').filter({ hasText:'已保留原文' }).waitFor()
    assert.equal(await prompt.inputValue(), original)
    assert.equal(store.getNode(draft.id).prompt, original)
    assert.equal(await undo.count(), 0)
    assert.equal(calls.chats.length, before + 1)
    assert.ok(calls.chats.at(-1).messages[1].content.some(part => part.type === 'image_url'))
    // Soft wrapping depends on the runner's CJK fonts. Three explicit lines
    // exceed the two-line minimum without reaching the scrolling limit.
    const full = [
      partial + '身面向镜头，微笑招手。',
      '脚下的阴影与树座方向一致。',
      '人物和背景的光线保持一致。',
    ].join('\n')
    studio.setChatResponse('[意图:精准改图]\n' + full, 'stop')
    await polish.click()
    await until(async () => await prompt.inputValue() === full && store.getNode(draft.id).prompt === full)
    assert.ok(await prompt.evaluate(el => el.clientHeight > 0 && el.scrollHeight <= el.clientHeight + 1))
    assert.ok(await prompt.evaluate(el => el.clientHeight) > shortHeight)
    await snapshot('polish-complete')
    await undo.click()
    await until(async () => await prompt.inputValue() === original && store.getNode(draft.id).prompt === original)
    const long = Array.from({ length:12 }, (_, i) => '镜头 ' + (i + 1) + '：保持圣诞树与人物的位置关系。').join('\n')
    studio.setChatResponse(long, 'stop')
    await polish.click()
    await until(async () => await prompt.inputValue() === long)
    const scroll = await prompt.evaluate(el => {
      const top = el.scrollTop
      el.scrollTop = el.scrollHeight
      return { top, end:el.scrollTop, height:el.clientHeight, total:el.scrollHeight }
    })
    assert.equal(scroll.top, 0)
    assert.ok(scroll.height <= 126 && scroll.end > 0 && scroll.end + scroll.height >= scroll.total - 1)
    await undo.click()
    await until(async () => await prompt.inputValue() === original)
    assert.equal(calls.chats.length, before + 3)
  })

  for (const width of [360, 420, 1480]) {
    await scenario(`UX-11 首次引导、关闭及收起后重开 ${width}px`, async ({ page, ready }) => {
      const tour = page.locator('.tour-card')
      const seen = () => page.evaluate(() => localStorage.getItem('lyrouter_studio_tour_seen_v1'))
      assert.equal(await seen(), null)
      const steps = [
        ['熟悉顶部工具', 'topbar', /密钥、素材托管和保存目录/],
        ['开始创作', 'dock', /输入 @.*自动连线/],
        ['润色或看图写词', 'enhance', /看图写词.*[\s\S]*还原/],
        ['从已有作品继续创作', null, /拖线引用[\s\S]*双击空白处/],
      ]
      for (const [index, [title, anchor, expected]] of steps.entries()) {
        await tour.getByRole('heading', { name:title, exact:true }).waitFor()
        assert.match(await tour.locator('.tour-points').innerText(), expected)
        assert.equal(await tour.locator('.tour-step-badge').innerText(), `第 ${index + 1} / 4 步`)
        if (anchor) {
          // Wait for the animated spotlight to settle on the visible control.
          await page.waitForFunction(anchor => {
            const target = document.querySelector('[data-tour="' + anchor + '"]')?.getBoundingClientRect()
            const spot = document.querySelector('.tour-spotlight')?.getBoundingClientRect()
            if (!target || !spot || !target.width || !target.height) return false
            return target.top >= 0 && target.bottom <= innerHeight &&
              target.left >= 0 && target.right <= innerWidth &&
              Math.abs(spot.top - Math.max(4, target.top - 6)) < 1 &&
              Math.abs(spot.width - Math.min(innerWidth - 8, target.width + 12)) < 1
          }, anchor)
          const target = await page.locator(`[data-tour="${anchor}"]`).boundingBox()
          const card = await tour.boundingBox()
          assert.ok(card.y + card.height <= target.y || card.y >= target.y + target.height,
            '指引卡片遮挡了 ' + anchor)
        } else {
          await page.locator('.tour-spotlight').waitFor({ state:'hidden' })
        }
        const advance = tour.getByRole('button', { name:index < 3 ? '下一步' : '开始创作' })
        assert.ok(await advance.evaluate(btn => {
          const r = btn.getBoundingClientRect()
          return btn.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
        }), '下一步或完成按钮不可用')
        if (width === 360) await page.screenshot({ path:join(root, 'tour-' + (index + 1) + '.png') })
        await advance.click()
      }
      await tour.waitFor({ state:'hidden' })
      assert.equal(await seen(), '1')
      await page.reload()
      await ready()
      assert.equal(await tour.count(), 0)
      await page.getByTitle('收起底部创作台，扩大画布浏览空间').click()
      await page.locator('.dock-collapsed-bar').waitFor()
      await page.getByRole('button', { name:'功能操作指引' }).click()
      await tour.getByRole('heading', { name:'熟悉顶部工具' }).waitFor()
      await page.keyboard.press('ArrowRight')
      await tour.getByRole('heading', { name:'开始创作' }).waitFor()
      await page.locator('[data-tour="dock"]').waitFor()
      await page.keyboard.press('Escape')
      await tour.waitFor({ state:'hidden' })
    }, 1, { fresh:true, width })
  }

  await scenario('UX-14 移除卡片默认保留所有原文件，明确展示路径与删除范围', async ({ page }) => {
    const node = await studio.seedImage('keep-local', { x:0, y:0 }, 2)
    const card = page.locator('.react-flow__node[data-id="keep-local"]')
    const requests = []
    page.on('request', req => { if (req.method() === 'DELETE') requests.push(new URL(req.url())) })
    await card.getByTitle('删除卡片').click()
    const modal = page.locator('.modal-card')
    assert.deepEqual((await modal.locator('pre').innerText()).split('\n'), node.filePaths)
    assert.match(await modal.innerText(), /2 个本地文件/)
    assert.equal(await modal.locator('.danger').innerText(), '同时删除本地文件')
    assert.equal(await modal.locator('.primary').innerText(), '仅从画布移除（保留文件）')
    await modal.getByText('取消').click()
    assert.deepEqual(requests, [])
    assert.ok(store.getNode(node.id))
    await card.getByTitle('删除卡片').click()
    await modal.locator('.primary').click()
    await card.waitFor({ state:'detached' })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].pathname, '/api/lyrouter-media/nodes/' + node.id)
    assert.equal(requests[0].search, '')
    assert.ok(!store.getNode(node.id))
    for (const file of node.filePaths) assert.deepEqual(await readFile(file), png)
  })

  await scenario('检查更新只显示一次当前版本，横幅和弹窗直达插件页，宿主导航失败可手动定位', async ({ page }) => {
    let state = 'latest'
    await page.route('**/version-check?*', route => route.fulfill({json:{
      currentVersion:'0.2.2', latestVersion:state === 'latest' ? '0.2.2' : '0.2.3',
      hasUpdate:state === 'update', state, retryAfterMs:300000, lastSuccessAt:Date.now(),
    }}))
    await page.route(base + '/plugins-host', route => route.fulfill({
      contentType:'text/html',
      body:'<div data-sidebar-right-panel="push"><iframe width="360" height="700" src="/api/lyrouter-media/studio?mode=right"></iframe></div>',
    }))
    await page.goto(base + '/plugins-host')
    const frame=page.frameLocator('iframe')
    await frame.locator('.dock-textarea').waitFor()
    await page.evaluate(() => {
      window.visits=0
      const child=document.querySelector('iframe').contentWindow
      window.addEventListener('message', e=>{
        if(e.source!==child || e.data?.type!=='lyrouter:open-plugin')return
        window.visits++
        if(window.visits===3)child.postMessage({type:'lyrouter:plugin-navigation-failed'},location.origin)
      })
      child.postMessage({type:'lyrouter:host-state',visible:true,canNavigate:true},location.origin)
    })
    const dialog=frame.getByRole('dialog',{name:'检查更新'})
    const top=frame.locator('.version-button')
    const banner=frame.locator('.version-banner')
    await top.click()
    await dialog.getByText('已是最新版本').waitFor()
    assert.equal((await dialog.innerText()).match(/v0\.2\.2/g)?.length,1)
    assert.doesNotMatch(await dialog.innerText(),/已安装|注册表|本地安装/)
    await dialog.getByText('前往插件页').click()
    await until(()=>page.evaluate(()=>window.visits===1))
    await dialog.waitFor({state:'hidden'})
    await top.click()
    state='unavailable'
    await dialog.getByText('重新检查').click()
    await dialog.getByText('暂时无法检查更新').waitFor()
    assert.equal(await banner.count(),0)
    state='update'
    await dialog.getByText('重新检查').click()
    await dialog.getByText('发现新版').waitFor()
    assert.ok(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    await banner.getByText('去插件页更新').click()
    await until(()=>page.evaluate(()=>window.visits===2))
    await banner.waitFor({state:'hidden'})
    await top.click()
    await dialog.getByText('去插件页更新').click()
    await dialog.getByText(/未能打开插件页.*已安装/).waitFor()
    assert.equal(await dialog.getByText('去插件页更新').count(),0)
    assert.equal(await page.evaluate(()=>window.visits),3)
  })

  await scenario('UX-15 顶栏更新、模型上新与配置入口并存，宽窄屏均可用', async ({ page, ready }) => {
    await page.route('**/version-check?*', route => route.fulfill({
      json:{ currentVersion:'0.2.2', latestVersion:'0.2.3', hasUpdate:true, state:'update', retryAfterMs:300000 },
    }))
    await page.evaluate(() => localStorage.setItem('lyrouter_studio_seen_models_v1', '[]'))
    await page.reload()
    await ready()
    const top = page.locator('.studio-topbar')
    const banner = page.locator('.version-banner')
    const host = top.locator('button:has(.lucide-server)')
    await banner.getByText(/v0\.2\.3 已发布/).waitFor()
    await top.locator('.new-model-chip').waitFor()
    assert.match(await host.getAttribute('aria-label'), /参考素材托管.*LYRouter 官方素材库.*智能自动/)
    assert.equal(await host.innerText(), '素材托管')
    assert.ok(await host.locator('.status-dot.ok').isVisible())
    await host.hover()
    await page.locator('.instant-tooltip').filter({ hasText:'LYRouter 官方素材库 · 智能自动' }).waitFor()
    for (const width of [1480, 1371, 1280, 1101, 980, 820, 620, 541, 420, 360]) {
      await page.setViewportSize({ width, height:820 })
      await page.waitForFunction(width => {
        const top = document.querySelector('.studio-topbar')
        return top.classList.contains('compact') === (width < 980) &&
          top.querySelector('button.pin-chip').classList.contains('icon-only') === (width < 820) &&
          !top.getAnimations({ subtree:true }).some(animation => animation.playState === 'running')
      }, width)
      assert.ok(await top.locator('.topbar-left').evaluate(el => el.scrollWidth <= el.clientWidth + 1),
        '设置项不应超出可用区域 ' + width)
      const clipped = await top.locator('button').evaluateAll(buttons => buttons.filter(button => {
        const r = button.getBoundingClientRect()
        return r.width < 20 || r.left < 0 || r.right > innerWidth ||
          !button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      }).map(button => button.getAttribute('aria-label')))
      assert.deepEqual(clipped, [], '顶栏控件被遮挡 ' + width)
      assert.equal(await host.innerText(), width < 980 ? '托管' : '素材托管')
      assert.ok(await banner.evaluate(el => el.getBoundingClientRect().top >= document.querySelector('.studio-topbar').getBoundingClientRect().bottom))
    }
    await page.screenshot({ path:join(root, 'update-narrow.png') })
    await top.getByRole('button', { name:'查看更新' }).click()
    await page.locator('.modal-card').getByText('发现新版').waitFor()
    await page.locator('.version-dialog').getByText(/插件 → 已安装/).waitFor()
    assert.equal(await page.locator('.version-dialog .plugin-link').count(),0)
    await page.locator('.modal-title button').click()
    await banner.getByRole('button', { name:'稍后' }).click()
    await top.locator('.new-model-chip').click()
    await top.locator('.new-model-chip').waitFor({ state:'hidden' })
    assert.ok(await top.getByRole('button', { name:'查看更新' }).isVisible())
    await top.locator('button:has(.lucide-key-round)').click()
    await page.locator('.onboarding-card').getByTitle('关闭').click()
    await host.click()
    const modal = page.locator('.host-settings')
    assert.ok(await modal.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    const mode = modal.getByLabel('本地参考素材策略')
    assert.equal(await mode.locator('option:checked').innerText(), '智能自动（默认）')
    const guidance = modal.locator('.callout-box')
    assert.match(await guidance.innerText(), /合计超过 12 MiB、组内已有 HTTPS 链接或模型要求链接/)
    assert.match(await guidance.innerText(), /仅支持直传的模型除外。[\s\S]*已有链接不重复上传。视频、音频和蒙版/)
    assert.match(await modal.innerText(), /上传一张合成图，占用一次免费素材上传额度。有效签名链接可被持有者读取/)
    await mode.selectOption('data-uri-only')
    assert.match(await guidance.innerText(), /仅直传，不上传到托管服务/)
    await mode.selectOption('always-host')
    assert.match(await guidance.innerText(), /先托管本地图片.*仅支持直传的模型仍直传/)
    await modal.getByRole('button', { name:'取消' }).click()
    assert.equal(await host.innerText(), '托管')
  })

  await scenario('UX-15 自有存储、仅直传、始终托管和已停用的服务状态可区分', async ({ page, ready }) => {
    let patch
    await page.route('**/api/lyrouter-media/status', async route => {
      const response = await route.fetch()
      const json = await response.json()
      Object.assign(json.imageHost, patch)
      await route.fulfill({ response, json })
    })
    const host = page.locator('.studio-topbar button:has(.lucide-server)')
    for (const [settings, visible, description] of [
      [{ provider:'s3', configured:true }, 'S3', '自有存储 S3 · 智能自动'],
      [{ uploadMode:'data-uri-only' }, '仅直传', 'LYRouter 官方素材库 · 仅直传'],
      [{ uploadMode:'always-host' }, '始终托管', 'LYRouter 官方素材库 · 始终托管'],
      [{ provider:'none', configured:false, migrationNotice:'配置损坏' }, '托管待配置', '托管已停用，请检查配置'],
    ]) {
      patch = settings
      await page.reload()
      await ready()
      await page.locator('.studio-topbar button:has(.lucide-server)').filter({ hasText:visible }).waitFor()
      assert.equal(await host.innerText(), visible)
      assert.ok((await host.getAttribute('aria-label')).includes(description))
      assert.equal(await host.locator('.status-dot.warn').count(), settings.migrationNotice ? 1 : 0)
    }
  })

  await scenario('UX-15 工作区回退目录可见，自定义目录保存后仍可恢复', async ({ page, ready }) => {
    const folder = page.locator('.studio-topbar button:has(.lucide-folder-open)')
    const modal = page.locator('.modal-card')
    const fallback = await describeStorageStatus(join(root, 'dsh', 'profiles', 'offline'), 'outputs/lyrouter')
    assert.equal(fallback.workspaceFallback, true)
    assert.equal(fallback.effectiveDir, join(root, 'home', 'Pictures', 'LYRouter'))
    await page.route('**/api/lyrouter-media/storage', route => route.fulfill({ json:fallback }), { times:1 })
    await page.setViewportSize({ width:360, height:820 })
    await folder.click()
    await modal.getByText('工作区不可用，当前保存到系统图片目录').waitFor()
    assert.equal(await modal.locator('.storage-path-code').innerText(), fallback.effectiveDir)
    assert.match(await modal.locator('[aria-pressed=true]').innerText(), /跟随当前工作区（默认）/)
    assert.match(await modal.innerText(), /更改仅影响后续.*已有文件保留在原目录/)
    await modal.getByText('自定义固定目录').click()
    assert.match(await modal.locator('[aria-pressed=true]').innerText(), /跨工作区统一归档/)
    const dir = join(root, 'archive')
    await modal.getByLabel('自定义文件夹绝对路径').fill(dir)
    await modal.getByRole('checkbox').check()
    await modal.getByText('保存存储设置').click()
    await modal.waitFor({ state:'hidden' })
    await page.reload()
    await ready()
    await folder.click()
    assert.match(await modal.locator('[aria-pressed=true]').innerText(), /自定义固定目录/)
    assert.equal(await modal.getByLabel('自定义文件夹绝对路径').inputValue(), dir)
    assert.ok(await modal.getByRole('checkbox').isChecked())
    assert.equal(await modal.locator('.storage-path-code').innerText(), dir)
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
