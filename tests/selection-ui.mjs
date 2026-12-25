import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeMockStudio, png, seedPreviews, until } from './helpers/polish-mock.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const studio = await makeMockStudio()
const { store, calls, root } = studio
const server = createServer((req, res) => void studio.handler(req, res))
const board = () => store.getSnapshot()
const wide = { width: 1440, height: 1000 }
const errors = []
const posts = []
let browser, page, passed = 0
const checked = name => { passed++; console.log('PASS', name) }
const screenshot = name => page.screenshot({ path:join(root, name + '.png') })
const card = id => page.locator('.react-flow__node[data-id="' + id + '"]')
const fit = async () => {
  await page.getByRole('button', { name:'适应画布居中' }).click()
  await page.waitForTimeout(360) // End of the 280ms canvas pan.
}
const choose = async id => {
  await fit()
  await card(id).locator('.card-prompt').click()
}
const model = () => page.locator('select[title="选择 LYRouter 模型"]')
const text = () => page.locator('.dock-textarea')
const submit = () => page.locator('.dock-submit-btn')
const tab = mode => page.locator('.mode-tabs').getByRole('button', { name:mode, exact:true }).click()
const exit = () => page.getByRole('button', { name:'退出选中', exact:true }).click()
const status = () => page.locator('.dock-asset-status')
const edit = () => page.locator('[data-dock-spawn-edit]')
const plus = () => page.locator('.ref-plus-tile')
const tier = () => page.locator('.ratio-trigger-pill')
const json = async (expected, write = false) => {
  await page.locator('[data-advanced-params]').click()
  const field = page.locator('#extra-params-json')
  if (write) await field.fill(expected)
  assert.equal(await field.inputValue(), expected)
  await page.locator('.advanced-drawer').getByRole('button', { name:'收起' }).click()
}
const nano = 'google/gemini-nano-banana-3'
const ready = () => model().locator('option:enabled').first().waitFor({ state:'attached' })
const image = { mode:'生图', model:nano, extra:'{ "seed": 71 }', prompt:'保留山峰的轮廓，把天空换成日落时的橘红色。'.repeat(32) }
const video = { mode:'生视频', model:'qwen/happywan', extra:'{ "seed": 83 }', prompt:'镜头沿山脊向前推进，云层缓慢翻卷，保留风声。'.repeat(32) }

async function checkDraft(draft) {
  assert.equal(await page.locator('.mode-tab.active').innerText(), draft.mode)
  assert.equal(await text().inputValue(), draft.prompt)
  assert.equal(await model().inputValue(), draft.model)
  if (draft === video) {
    assert.equal(await page.locator('[data-duration-custom]').inputValue(), '7')
    assert.equal(await page.locator('.dock-toggle select').inputValue(), 'true')
  } else assert.match(await tier().innerText(), /4K/)
  await json(draft.extra)
}

// Measure actual hit targets, including both tabs, the plus label and the icon-only exit.
async function checkRows(width, asset = true) {
  await page.setViewportSize({ width, height: 910 })
  await until(async () => await page.locator('.dock-container.compact').count() === Number(width < 980))
  await fit()
  await page.mouse.move(2, 2)
  const geometry = await page.locator('.dock-panel').evaluate(panel => {
    const row = panel.querySelector('.dock-top-row')
    const buttons = [...row.querySelectorAll('button')]
    const boxes = buttons.map(button => button.getBoundingClientRect())
    const center = b => b.y + b.height / 2
    const status = panel.querySelector('.dock-asset-status')
    return {
      count: buttons.length,
      sameLine: boxes.every(b => Math.abs(center(b) - center(boxes[0])) < 2),
      hit: boxes.every((b, i) => b.width >= 24 && b.height >= 24 &&
        (!i || boxes[i-1].right <= b.left) && buttons[i].contains(document.elementFromPoint(b.x+b.width/2, center(b)))),
      fits: [panel, row, ...panel.querySelectorAll('.dock-controls-row, .dock-asset-status, .dock-input-warning')]
        .every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().left >= 0 &&
          el.getBoundingClientRect().right <= innerWidth),
      status: status && status.nextElementSibling === row &&
        status.getBoundingClientRect().bottom <= row.getBoundingClientRect().top && status.offsetHeight <= 28,
    }
  })
  assert.equal(geometry.fits, true, JSON.stringify({ width, geometry }))
  assert.ok(geometry.hit && geometry.sameLine, JSON.stringify({ width, geometry }))
  if (asset) {
    assert.equal(geometry.count, 6)
    assert.equal(geometry.status, true)
    assert.equal(await plus().innerText(), width <= 440 ? '添加' : await plus().getAttribute('aria-label'))
    assert.match(await plus().getAttribute('aria-label'), /^添加参考(图|素材)$/)
    assert.ok(await text().evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight <= 126))
    assert.ok(await status().locator('[data-dock-spawn-edit]').isVisible())
  } else {
    assert.equal(await status().count(), 0)
    assert.ok(await edit().isVisible())
    assert.ok(await page.locator('.ref-thumb-box').isVisible())
  }
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const base = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({
    executablePath:process.env.CHROME_BIN || undefined, headless:true,
    env:{ ...process.env, HOME:join(root, 'home'), TMPDIR:process.env.RUNNER_TEMP || join(root,'tmp') },
    args:['--disable-background-networking','--disable-component-update','--no-first-run','--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  })
  page = await browser.newPage({ viewport:wide })
  page.setDefaultTimeout(8000)
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await page.route('**/api/lyrouter-media/version-check?*', route =>
    route.fulfill({ json:{ state:'unavailable', hasUpdate:false, retryAfterMs:300000 } }))
  page.on('pageerror', e => errors.push(e.message))
  page.on('request', req => {
    if (req.method() === 'POST') posts.push(new URL(req.url()).pathname)
  })
  await page.addInitScript(() => {
    localStorage.setItem('lyrouter_studio_tour_seen_v1','1')
    sessionStorage.setItem('lyrouter_initial_layout_checked','1')
  })
  const upload = await studio.seedImage('upload', { x:0, y:0 })
  const large = await studio.seedImage('result', { x:450, y:0 })
  await seedPreviews(page, studio, [upload.filePath, large.filePath])
  await store.patchNode(upload.id, { source:'upload', model:'local-upload', prompt:'日出.png' })
  await store.patchNode(large.id, { prompt:'让太阳在山后落下', model:nano, params:{ task:'UPSCALE', size:'4K' } })
  await store.connectEdge({ source:upload.id, target:large.id, role:'edit_source', sourceIndex:0 })
  const clip = 'video-preview'
  await store.patchNode(clip, { source:'upload', model:'local-upload', prompt:'远山.webm' })
  await page.goto(base + '/api/lyrouter-media/studio')
  await ready()
  await card(clip).locator('video').evaluate(async v => { await v.play(); v.pause() })
  await card(clip).getByRole('button', { name:'截帧', exact:true }).click()
  const frame = await until(() => board().nodes.find(n => n.source === 'frame-capture'))
  await status().waitFor()
  await exit()
  assert.equal(store.getIncomingEdges(frame.id)[0].label, '截帧')
  const original = structuredClone(board())
  await model().selectOption(nano)
  await tier().click()
  await page.getByRole('button', { name:'4K 超清' }).click()
  await tier().click()
  await text().fill(image.prompt)
  await json(image.extra, true)
  await tab('生视频')
  assert.equal(await text().inputValue(), '')
  await page.locator('[data-duration-select]').selectOption('__custom__')
  await page.locator('[data-duration-custom]').fill('7')
  await page.locator('.dock-toggle select').selectOption('true')
  await text().fill(video.prompt)
  await json(video.extra, true)
  posts.length = 0
  for (const draft of [image, video]) {
    await tab(draft.mode)
    for (const id of [clip, upload.id, frame.id]) {
      await choose(id)
      await status().waitFor()
      assert.match(await status().innerText(), /仅选中，尚未引用/)
      assert.equal(await page.locator('.ref-thumb-box').count(), 0)
      assert.equal(await submit().innerText(), '生成')
      assert.equal(await edit().count(), Number(id !== clip))
      await checkDraft(draft)
      if (id === clip) {
        assert.match(await status().innerText(), draft === image ? /切换到生视频/ : /用 \+ 或 @ 添加/)
      } else {
        assert.match(await edit().getAttribute('title'), /新建图片改图草稿.*保留.*退出选中/)
        for (const width of [1440, 420, 360]) {
          await checkRows(width)
          await screenshot('asset-' + draft.mode + '-' + id.split('_')[0] + '-' + width)
        }
        await page.setViewportSize(wide)
      }
      await exit()
      await checkDraft(draft)
    }
    await page.reload()
    await ready()
    await checkDraft(draft)
  }
  assert.deepEqual(board().nodes, original.nodes)
  assert.deepEqual(board().edges, original.edges)
  assert.deepEqual(posts.filter(p => /upload|edges|tasks|nodes|enhance/.test(p)), [])
  checked('UX-01 上传图、上传视频、真实截帧单击只定位，无自动连线、上传或生成')
  checked('UX-02 两种独立长描述、模型、参数和扩展 JSON 退出与刷新后完整恢复')
  checked('UX-17 360/420/1440px 独立状态行、长描述、六个操作热区同排不遮挡')

  for (const draft of [image, video]) {
    await tab(draft.mode)
    for (const asset of [upload, frame]) {
      await choose(asset.id)
      const before = board().nodes.length
      const saved = await page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft'))
      await edit().click()
      await submit().filter({ hasText:'开始生成' }).waitFor()
      const created = await until(() => board().nodes.find(n => n.status === 'draft' &&
        store.getIncomingEdges(n.id)[0]?.source === asset.id))
      assert.equal(board().nodes.length, before + 1)
      assert.equal(created.kind, 'image')
      assert.equal(created.prompt, '')
      assert.equal(await text().inputValue(), '')
      await json('')
      assert.deepEqual(store.getIncomingEdges(created.id).map(e => [e.source, e.role, e.sourceIndex]),
        [[asset.id, 'edit_source', 0]])
      assert.match(await card(created.id).innerText(), /待生成图片[\s\S]*开始生成/)
      assert.equal(await card(created.id).locator('.card-prompt').count(), 0)
      assert.equal(await page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft')), saved)
      await exit()
      await checkDraft(draft)
      await store.deleteNode(created.id)
    }
  }
  await page.reload()
  await ready()
  await checkDraft(video)
  await tab('生图')
  await checkDraft(image)
  assert.equal(calls.images.length + calls.videos.length + calls.chats.length, 0)
  checked('UX-16 生图和生视频各从上传图、截帧图改图，四份空词图片草稿与原输入隔离')

  await choose(large.id)
  assert.equal(await submit().innerText(), '生成新版本')
  assert.match(await submit().getAttribute('title'), /保留原作品.*原参考素材/)
  for (const width of [1440, 420, 360]) await checkRows(width, false)
  checked('UX-12 完成卡单图超分在三种宽度目标和加号中心差小于 2px')
  await page.setViewportSize(wide)
  await exit()
  await choose(upload.id)
  let release
  const hold = new Promise(resolve => { release = resolve })
  await page.route('**/tasks/image', async route => { await hold; await route.continue() }, { times:1 })
  try {
    await submit().click()
    await page.locator('.dock-running-banner').waitFor()
    assert.equal(await status().count(), 0)
    assert.equal(await page.locator('.dock-panel > :is(.dock-running-banner,.dock-input-warning)').count(), 1)
  } finally { release() }
  const generated = await until(() => board().nodes.find(n => n.prompt === image.prompt && n.status === 'completed'))
  assert.deepEqual(store.getIncomingEdges(generated.id), [])
  assert.equal(calls.imagePaths.at(-1), '/v1/images/generations')
  assert.equal(calls.images[0].prompt, image.prompt)
  assert.equal(calls.images[0].size, '4K')
  assert.ok(!('image' in calls.images[0]))
  checked('UX-01 提交时单横幅，已选但未引用的素材不进入模拟生成请求')

  await exit()
  await text().fill('')
  for (let i = 0; i < 9; ++i) {
    await studio.seedImage('gallery-' + i, { x:450*(i%3), y:1000 + 460*Math.floor(i/3) })
  }
  await page.setViewportSize({ width:420, height:950 })
  await until(async () => await card('gallery-8').count())
  await plus().click()
  const strip = page.locator('.asset-strip-items')
  const tiles = strip.locator('button')
  const box = await strip.boundingBox()
  const fromX = box.x + box.width * .76
  const y = box.y + box.height / 2
  const beforeDrag = board()
  await page.mouse.move(fromX,y)
  await page.mouse.down()
  await page.mouse.move(box.x + 16,y,{ steps:12 })
  await page.mouse.up()
  const dragged = await strip.evaluate(el => el.scrollLeft)
  assert.ok(dragged > 50)
  await page.mouse.wheel(0,130)
  await until(async () => await strip.evaluate(el => el.scrollLeft) > dragged)
  await tiles.nth(6).focus()
  await page.keyboard.press('ArrowRight')
  assert.ok(await tiles.nth(7).evaluate(el => el === document.activeElement))
  await page.keyboard.press('ArrowLeft')
  assert.ok(await tiles.nth(6).evaluate(el => el === document.activeElement))
  await page.getByRole('button', { name:'关闭素材选择' }).click()
  assert.deepEqual(board().edges, beforeDrag.edges)
  assert.deepEqual(board().nodes, beforeDrag.nodes)
  await text().fill('依据 @')
  const options = page.getByRole('option').and(page.locator('.mention-item'))
  for (let i = 0; i < 8; i++) await text().press('ArrowDown')
  const ninth = options.nth(8)
  assert.equal(await ninth.getAttribute('aria-selected'), 'true')
  assert.ok(await ninth.evaluate(el => {
    const row = el.getBoundingClientRect(), list = el.parentElement.getBoundingClientRect()
    return el.parentElement.scrollTop > 0 && row.top >= list.top && row.bottom <= list.bottom
  }))
  const name = await ninth.locator('.mention-item-desc').innerText()
  const source = board().nodes.find(n => n.prompt === name)
  assert.ok(source)
  await screenshot('mention-nine')
  await text().press('Enter')
  // The route persists the card first, then the edge. Wait for the whole operation.
  const target = await until(() => board().nodes.find(n => n.status === 'draft' &&
    n.prompt.includes('@图1') && store.getIncomingEdges(n.id).length === 1))
  await page.locator('.ref-thumb-box').waitFor()
  await submit().filter({ hasText:'开始生成' }).waitFor()
  assert.equal(store.getIncomingEdges(target.id)[0].source, source.id)
  const thumbs = page.locator('.ref-thumb-box')
  for (const id of ['gallery-7','gallery-8']) {
    await plus().click()
    await tiles.filter({ hasText:id }).click()
    await until(() => store.getIncomingEdges(target.id).some(e => e.source === id))
  }
  await until(async () => await thumbs.count() === 3)
  await text().fill('甲@图1 乙@图2 丙@图3')
  await page.locator('.mention-list').waitFor()
  await text().press('Escape')
  await page.locator('.mention-list').waitFor({ state:'hidden' })
  await thumbs.nth(1).locator('select').selectOption('edit_source')
  await until(() => store.getNode(target.id).prompt === '甲@图2 乙@图1 丙@图3')
  await until(async () => await thumbs.first().locator('select').inputValue() === 'edit_source' &&
    await thumbs.nth(1).locator('select').inputValue() === 'edit_extra')
  assert.equal(store.getIncomingEdges(target.id).find(e => e.role === 'edit_source').source, 'gallery-7')
  await thumbs.nth(1).locator('.ref-remove-btn').click()
  await until(() => store.getIncomingEdges(target.id).length === 2 && store.getNode(target.id).prompt === '甲 乙@图1 丙@图2')
  assert.equal(await text().inputValue(), '甲 乙@图1 丙@图2')
  await page.setViewportSize(wide)
  await exit()
  await choose(target.id)
  assert.equal(await text().inputValue(), '甲 乙@图1 丙@图2')
  assert.deepEqual(await thumbs.locator('.ref-num-badge').allTextContents(), ['1','2'])
  checked('UX-13 拖动不误选、滚轮与方向键滚动、键盘选择第九项、交换和移除后重排并恢复编号')
  assert.deepEqual(errors, [])
  assert.equal(calls.images.length, 1)
  assert.equal(calls.videos.length, 0)
  await exit()
  await store.clearBoard()
  const baseCard = await studio.seedImage('base', { x:0, y:0 })
  const gap = { role:'edit_extra', index:1 }
  const fixed = await studio.seedImage('comparison', { x:470, y:0 }, 1, { _missingReferences:[gap] })
  await store.patchNode(fixed.id, { model:nano })
  await store.connectEdge({ source:baseCard.id, target:fixed.id, role:'edit_source' })
  await page.reload()
  await ready()
  await choose(fixed.id)
  const warning = page.locator('.dock-input-warning')
  const repair = warning.locator('input[type="file"]')
  const removeGap = warning.getByRole('button', { name:'移除此项', exact:true })
  const placeholder = new RegExp('第 1 张附图未保存')
  await warning.filter({ hasText:placeholder }).waitFor()
  assert.ok(await submit().isDisabled())
  const beforeRepair = posts.length
  await text().press('Control+Enter')
  await page.setViewportSize({ width:360, height:800 })
  assert.ok(await warning.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
  assert.equal(await repair.getAttribute('accept'), 'image/*')
  assert.equal(posts.length, beforeRepair)
  await screenshot('replay-missing-extra')
  await repair.setInputFiles({ name:'extra.png', mimeType:'image/png', buffer:png })
  await warning.waitFor({ state:'hidden' })
  assert.equal(calls.images.length, 1)
  assert.ok(await submit().isEnabled())
  await submit().click()
  await until(() => calls.images.length === 2)
  await until(() => board().nodes.some(n => n.status === 'completed' && n.model === nano && n.id !== fixed.id))
  assert.equal(calls.images.at(-1).image.length, 2)
  assert.deepEqual(store.getNode(fixed.id).params._missingReferences, [gap])
  checked('重做附图待补时拦截快捷键。360px 可补回并生成两图新版本，原卡不变')

  await page.setViewportSize(wide)
  await store.clearBoard()
  await store.upsertNode({ id:'retry-ref', source:'agent', status:'failed', kind:'video',
    prompt:'海浪', model:video.model, error:'生成失败', position:{ x:0, y:0 }, createdAt:Date.now(),
    params:{ _missingReferences:[{ role:'input_reference', index:0 }, { role:'reference_image', index:0 }] } })
  await page.reload()
  await ready()
  await fit()
  await card('retry-ref').locator('[data-card-retry]').click()
  await warning.filter({ hasText:'第 1 段参考视频' }).waitFor()
  assert.equal(await repair.getAttribute('accept'), 'video/*')
  await removeGap.click()
  await warning.filter({ hasText:'第 1 张参考图' }).waitFor()
  assert.ok(await submit().isDisabled())
  assert.equal(calls.videos.length, 0)
  await repair.setInputFiles({ name:'wave.png', mimeType:'image/png', buffer:png })
  await warning.waitFor({ state:'hidden' })
  await submit().click()
  await until(() => calls.videos.length === 1)
  assert.equal(calls.videos[0].input_reference, undefined)
  assert.deepEqual([calls.videos[0].reference_image].flat(), ['data:image/png;base64,' + png.toString('base64')])
  await until(() => store.getNode('retry-ref').status === 'completed')
  checked('失败卡原参数重试定位待补项。逐项移除视频、补回参考图后仅提交一次')

  await exit()
  await tab('生视频')
  await model().selectOption(video.model)
  const stable = 'https://example.invalid/stable.png'
  const value = JSON.stringify({ reference_image:[stable, 'data:image/png;base64,' + png.toString('base64')] })
  await text().fill('草稿里的两张图')
  await json(value, true)
  await until(async () => {
    const saved = await page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft'))
    return saved?.includes('_missingReferences') && !saved.includes('data:image') && saved.includes(stable)
  })
  await page.reload()
  await ready()
  await warning.filter({ hasText:'第 2 张参考图' }).waitFor()
  assert.ok(await submit().isDisabled())
  await removeGap.click()
  await warning.waitFor({ state:'hidden' })
  await submit().click()
  await until(() => calls.videos.length === 2)
  assert.deepEqual([calls.videos[1].reference_image].flat(), [stable])
  await until(() => board().nodes.some(n => n.prompt === '草稿里的两张图' && n.status === 'completed'))
  await exit()
  await until(async () => {
    const saved = await page.evaluate(() => localStorage.getItem('lyrouter_studio_standalone_draft'))
    return !saved?.includes(stable)
  })
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.blocked, [])
  checked('独立草稿重开后按原位置标记缺图，保留 HTTPS，提交完成后不向下次创作串用参考图')
  console.log('SELECTION_CASES_PASSED', passed, root)
} catch (error) {
  await screenshot('failure').catch(() => {})
  console.error('SELECTION_FAILURE', root, error)
  process.exitCode = 1
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
