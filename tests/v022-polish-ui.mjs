import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { makeMockStudio, enhanced, png, until } from './helpers/polish-mock.mjs'

// Test runner only. Use an installed Playwright, or point to an external module explicitly.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href
  : 'playwright')
const studio = await makeMockStudio({ pollMs: 1000, imageDelay: 3000, downloadDelay: 1300 })
const cases = []
const server = createServer((req, res) => void studio.handler(req, res))
let context, page
const checked = (name) => { cases.push(name); console.log('PASS', name) }
const node = id => page.locator(`.react-flow__node[data-id="${id}"]`)
const textarea = () => page.locator('.dock-textarea')
const submit = () => page.locator('.dock-submit-btn')
const board = () => studio.store.getSnapshot()
const newestDraft = (previous) => until(() => board().nodes.find(n => !previous.has(n.id) && n.status === 'draft'))
const ids = () => new Set(board().nodes.map(n => n.id))
const screenshot = async label => page.screenshot({ path: join(studio.root, label + '.png') })
const dockScreenshot = async label => {
  await page.locator('.dock-container').evaluate(async el => {
    const transitions = el.getAnimations({ subtree:true }).filter(a => a instanceof CSSTransition)
    await Promise.allSettled(transitions.map(a => a.finished))
  })
  const dock = await page.locator('.dock-container').boundingBox()
  const popup = await page.locator('.enhance-popover').first().isVisible()
    ? await page.locator('.enhance-popover').boundingBox() : null
  const top = Math.max(0, Math.floor(Math.min(dock.y, popup?.y ?? dock.y)) - 10)
  await page.screenshot({ path: join(studio.root, label + '.png'), clip: {
    x: dock.x - 10, y: top, width: dock.width + 20, height: Math.ceil(dock.y + dock.height) - top + 10,
  } })
}
const textContains = async (locator, text) => until(async () => (await locator.textContent())?.includes(text))
const toast = async text => textContains(page.locator('.toast-bar'), text)
const nano = 'google/gemini-nano-banana-3'

// Distinct gallery items expose selection mistakes. The mocked download is a container
// stub, so create a short, decodable video locally to exercise the actual picker preview.
async function seedPreviews(images) {
  const { stills, movie } = await page.evaluate(async () => {
    const c = document.createElement('canvas')
    c.width = 320
    c.height = 180
    const ctx = c.getContext('2d')
    function paint(hue, x = 208) {
      const sky = ctx.createLinearGradient(0, 0, 0, 160)
      sky.addColorStop(0, `hsl(${hue}, 65%, 55%)`)
      sky.addColorStop(1, '#fac89c')
      ctx.fillStyle = sky
      ctx.fillRect(0, 0, c.width, c.height)
      ctx.beginPath()
      ctx.arc(x, 73, 32, 0, Math.PI * 2)
      ctx.fillStyle = '#fff2ce'
      ctx.fill()
      for (const [cx, cy, color] of [[110, 74, '#385079'], [250, 94, '#1a2846']]) {
        ctx.beginPath()
        ctx.moveTo(cx - 175, 180)
        ctx.lineTo(cx, cy)
        ctx.lineTo(cx + 175, 180)
        ctx.fillStyle = color
        ctx.fill()
      }
    }
    const stills = [220, 355, 175, 275].map(hue => {
      paint(hue)
      return c.toDataURL().split(',')[1]
    })
    const stream = c.captureStream(15)
    const recorder = new MediaRecorder(stream, { mimeType:'video/webm;codecs=vp8' })
    const chunks = []
    recorder.ondataavailable = e => chunks.push(e.data)
    const finished = new Promise((resolve, reject) => {
      recorder.onstop = resolve
      recorder.onerror = reject
    })
    recorder.start()
    for (let i = 0; i < 5; i++) {
      paint(24, 160 + 10 * i)
      await new Promise(resolve => setTimeout(resolve, 75))
    }
    recorder.stop()
    await finished
    stream.getTracks().forEach(t => t.stop())
    return { stills, movie: Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer())) }
  })
  for (const [i, path] of images.entries()) {
    await writeFile(path, Buffer.from(stills[i % stills.length], 'base64'))
  }
  const filePath = join(studio.workspace, 'preview.webm')
  await writeFile(filePath, Buffer.from(movie))
  await studio.store.upsertNode({
    id:'video-preview', kind:'video', status:'completed', model:'qwen/happywan', params:{ seconds:7 },
    source:'canvas', prompt:'视频首帧样例', filePath, byteSize:movie.length,
    position:{ x:0, y:470 }, createdAt:Date.now(),
  })
}

async function checkActions(id, labels) {
  const bar = node(id).locator('.card-actions-bar')
  const tools = bar.locator('.card-actions-tools .mini-btn.icon-only')
  assert.deepEqual((await bar.locator('.card-actions-primary button').allTextContents()).map(t => t.trim()), labels)
  assert.equal(await tools.count(), labels.length)
  assert.ok(await tools.evaluateAll(items => items.every(item =>
    !item.textContent.trim() && item.title && item.getAttribute('aria-label') &&
    item.offsetWidth === 25 && item.offsetHeight === 25)), '工具需要图标、提示、无障碍名称及 25px 命中区')
  assert.ok(await bar.evaluate(el => {
    const frame = el.getBoundingClientRect()
    const boxes = [...el.querySelectorAll('button, a')].map(n => n.getBoundingClientRect())
    return boxes.every((b, i) => b.width > 0 && b.left >= frame.left && b.right <= frame.right &&
      Math.abs(b.y - boxes[0].y) < 1 && (!i || boxes[i - 1].right <= b.left))
  }), id + ' 操作栏不应换行、遮挡或溢出')
}

async function checkPopover() {
  const trigger = page.locator('[data-enhance-config-trigger]')
  const panel = page.locator('.enhance-popover')
  await trigger.click()
  await panel.waitFor()
  await until(async () => {
    const b = await panel.boundingBox()
    const anchor = await trigger.boundingBox()
    return b && anchor && b.x >= 0 && b.y >= 0 && b.x + b.width <= page.viewportSize().width + 1 &&
      b.y + b.height <= anchor.y + 1
  })
  assert.match(await panel.innerText(), /润色模型/)
  return panel
}

const paste = (selector, count, text = '') => page.evaluate(({ selector, count, text, bytes }) => {
  const target = selector ? document.querySelector(selector) : document.body
  if (selector) target.focus()
  else document.activeElement?.blur()
  const data = new DataTransfer()
  for (let i = 0; i < count; i++) data.items.add(new File([new Uint8Array(bytes)], `clipboard-${i}.png`, { type:'image/png' }))
  if (text) data.setData('text/plain', text)
  const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
  target.dispatchEvent(event)
  return event.defaultPrevented
}, { selector, count, text, bytes: [...png] })

try {
  const first = await studio.seedImage('first', { x: 0, y: 0 })
  const single = await studio.seedImage('single', { x: 450, y: 0 })
  const second = await studio.seedImage('second', { x: 900, y: 0 }, 2)
  const failed = await studio.store.upsertNode({
    id:'retry-card', kind:'image', status:'failed', error:'offline mock failure', errorCode:'GENERIC',
    prompt:'原参数重试测试', model:'bytedance/doubao-seedream-5.5', params:{ n:1, size:'2K' },
    source:'canvas', position:{ x:1350, y:0 }, createdAt:Date.now(),
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const base = `http://127.0.0.1:${server.address().port}`
  context = await chromium.launchPersistentContext(join(studio.root, 'browser'), {
    executablePath: process.env.CHROME_BIN || undefined,
    headless: true, viewport: { width: 1500, height: 1080 },
    env: {
      ...process.env,
      HOME: join(studio.root, 'home'),
      // The checkout path on GitHub Actions exceeds Chrome's Unix socket limit.
      TMPDIR: process.env.RUNNER_TEMP || join(studio.root, 'tmp'),
    },
    args: ['--disable-background-networking','--disable-component-update','--no-first-run','--disable-sync',
      '--disable-features=OptimizationHints,MediaRouter','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.addInitScript(() => {
    localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
    sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
  })
  page = context.pages()[0] || await context.newPage()
  const pageErrors = []
  page.on('pageerror', err => pageErrors.push(err.message))
  const enlarged = await studio.seedImage('enlarged', { x:450, y:470 })
  const blank = await studio.seedImage('blank', { x:900, y:470 })
  await seedPreviews([first.filePath, single.filePath, ...second.filePaths, enlarged.filePath, blank.filePath])
  await studio.store.patchNode(enlarged.id, {
    prompt:'', model:nano, params:{ task:'UPSCALE', size:'4K' }, elapsedMs:26_900, byteSize:5*1024*1024,
  })
  await studio.store.patchNode(blank.id, { prompt:'' })
  const originalWire = await studio.store.connectEdge({
    source:first.id, target:enlarged.id, role:'edit_source', sourceIndex:0,
  })
  await page.goto(base + '/api/lyrouter-media/studio')
  await node(first.id).waitFor()
  await textarea().waitFor()
  const mediaModel = page.locator('select[title="选择 LYRouter 模型"]')
  const advanced = page.locator('.dock-pills-left [data-advanced-params]')
  const pickerButton = page.locator('.ref-plus-tile')
  const picker = page.locator('.asset-picker')
  const task = page.locator('select[data-task-select]')
  const upscale = task.locator('option[value="UPSCALE"]')
  const enhanceButton = page.locator('.enhance-pill')
  const settings = page.locator('.enhance-popover')
  const exitSelection = page.locator('[title="退出当前卡片编辑，回到新建模式"]')
  const duration = page.locator('select[data-duration-select]')
  const seconds = page.locator('input[data-duration-custom]')
  const audio = page.locator('.dock-toggle select').filter({ has:page.locator('option', { hasText:'带声音' }) })
  const extra = page.locator('.advanced-drawer .field-textarea')
  const closeAdvanced = page.locator('.advanced-drawer').getByRole('button', { name:'收起' })
  await mediaModel.locator(`option[value="${nano}"]`).waitFor({ state:'attached' })
  await page.waitForTimeout(500)
  assert.equal(await submit().innerText(), '生成')
  assert.ok(!(await submit().isEnabled()))
  assert.equal(await page.locator('.mode-tab.active').innerText(), '生图')
  assert.match(await pickerButton.innerText(), /添加参考图/)
  assert.doesNotMatch(await page.locator('.dock-top-row').innerText(), /单独新建|已连线|独立生/)
  assert.match(await textarea().getAttribute('placeholder'), /描述画面.*@.*粘贴/)
  assert.equal(await enhanceButton.innerText(), 'AI 润色')
  assert.equal(await page.locator('.enhance-select:visible, [data-enhance-preset]:visible').count(), 0)
  await screenshot('00-overview')
  await dockScreenshot('18-create')
  await pickerButton.click()
  await textContains(picker, '选择画布参考图')
  await textContains(picker, '上传本地图片')
  assert.equal(await picker.locator('video').count(), 0)
  await pickerButton.click()
  await picker.waitFor({ state:'hidden' })
  checked('生图入口、添加参考图、素材抽屉与默认润色入口')

  await checkActions(first.id, ['改图','生视频','超分'])
  await checkActions('video-preview', ['续拍','截帧'])
  const completed = node(enlarged.id)
  const status = await completed.locator('.card-status-footer').innerText()
  assert.match(status, /已完成\s*·\s*26\.9秒\s*5\.0 MB/)
  assert.doesNotMatch(status, /真实|已用时|1\s*\/\s*1/)
  assert.match(await completed.locator('.card-upscale-label').innerText(), /高清超分.*4K/)
  assert.doesNotMatch(await completed.innerText(), /暂未填写提示词/)
  assert.equal(await node(blank.id).locator('.card-prompt').count(), 0)
  assert.match(await node(second.id).locator('.card-status-footer').innerText(), /共\s*2\s*张/)
  assert.match(await completed.locator('[data-card-copy-image]').getAttribute('title'), /复制图片/)
  assert.match(await completed.locator('[aria-label="引用给 Agent"]').getAttribute('title'), /路径.*Agent/)
  assert.match(await completed.locator('a[download]').getAttribute('title'), /下载原文件.*5\.0 MB/)
  await completed.locator('.media-card').screenshot({ path:join(studio.root, '11-upscale-complete.png') })
  checked('图片和视频动作单排、工具提示、完成状态、无词超分说明及多图数量')

  // Opening results is a temporary inspection, including when a second result replaces the first.
  const baseModel = await mediaModel.inputValue()
  const beforeInspect = board()
  const videoPrompt = '镜头绕过白色灯塔，保留海浪声'
  const assertVideoDraft = async () => {
    assert.equal(await page.locator('.mode-tab.active').innerText(), '生视频')
    assert.equal(await textarea().inputValue(), videoPrompt, '退出选中后保留未提交的视频描述')
    assert.equal(await mediaModel.inputValue(), 'qwen/happywan')
    assert.equal(await duration.inputValue(), '__custom__')
    assert.equal(await seconds.inputValue(), '4')
    assert.equal(await audio.inputValue(), 'true')
    assert.match(await page.locator('.ratio-trigger-pill').innerText(), /16:9.*1080P/)
    assert.ok(await submit().isEnabled())
  }
  await page.locator('.mode-tabs').getByRole('button', { name:'生视频', exact:true }).click()
  await mediaModel.selectOption('qwen/happywan')
  await duration.selectOption('__custom__')
  await seconds.fill('4')
  await seconds.blur()
  await audio.selectOption('true')
  await page.locator('.ratio-trigger-pill').click()
  await page.locator('.ratio-card').filter({ hasText:'16:9' }).click()
  await page.getByRole('button', { name:'1080P 超清' }).click()
  await page.locator('.ratio-trigger-pill').click()
  await textarea().fill(videoPrompt)
  await assertVideoDraft()
  await completed.locator('.card-upscale-label').click()
  assert.equal(await task.inputValue(), 'UPSCALE')
  assert.equal(await textarea().inputValue(), '')
  await exitSelection.click()
  await assertVideoDraft()
  await node(single.id).locator('.card-prompt').click()
  assert.equal(await textarea().inputValue(), single.prompt)
  await completed.locator('.card-upscale-label').click()
  assert.equal(await task.inputValue(), 'UPSCALE')
  await exitSelection.click()
  await assertVideoDraft()
  await page.reload()
  await node(first.id).waitFor()
  await mediaModel.locator('option[value="qwen/happywan"]').waitFor({ state:'attached' })
  await assertVideoDraft()
  await dockScreenshot('25-restored-video-draft')
  checked('视频草稿单次选超分、连续换卡、退出选中与刷新后保留描述、模型、时长、声音和画幅')

  await duration.selectOption('')
  await audio.selectOption('')
  await page.locator('.mode-tabs').getByRole('button', { name:'生图', exact:true }).click()
  await mediaModel.selectOption(nano)
  const imagePrompt = '灯塔下的橙色帆船，清晨逆光'
  const imageExtra = '{ "seed": 407 }'
  await textarea().fill(imagePrompt)
  await advanced.click()
  await extra.fill(imageExtra)
  await closeAdvanced.click()
  await node(single.id).locator('.card-prompt').click()
  assert.equal(await textarea().inputValue(), single.prompt)
  assert.equal(await mediaModel.inputValue(), single.model)
  await advanced.click()
  assert.equal(await extra.inputValue(), '', '独立生图的高级 JSON 不应进入选中的节点')
  const cardExtra = '{"seed":908}'
  await extra.fill(cardExtra)
  await closeAdvanced.click()
  await page.locator('.react-flow__pane').click({ position:{ x:70, y:270 } })
  assert.equal(await page.locator('.mode-tab.active').innerText(), '生图')
  assert.equal(await textarea().inputValue(), imagePrompt)
  assert.equal(await mediaModel.inputValue(), nano)
  await advanced.click()
  assert.equal(await extra.inputValue(), imageExtra, '点击空白处后逐字恢复独立生图 JSON')
  await dockScreenshot('26-restored-image-draft')
  await extra.fill('')
  await closeAdvanced.click()
  await node(single.id).locator('.card-prompt').click()
  await advanced.click()
  assert.equal(await extra.inputValue(), cardExtra, '再次查看同一张卡时只显示该卡自己的 JSON')
  await extra.fill('')
  await closeAdvanced.click()
  await exitSelection.click()
  assert.equal(await textarea().inputValue(), imagePrompt)
  await textarea().fill('')
  await mediaModel.selectOption(baseModel)
  assert.deepEqual(board().nodes, beforeInspect.nodes)
  assert.deepEqual(board().edges, beforeInspect.edges)
  assert.equal(studio.calls.images.length + studio.calls.videos.length + studio.calls.chats.length, 0)
  checked('生图草稿和卡片 JSON 隔离，点击空白处恢复原词、模型及参数，未更改画布或触发生成')

  // Deliberately use visually identical thumbnails. Removing the reference from a result
  // must create a regular draft, keeping the completed UPSCALE and its original edge intact.
  await textarea().fill(imagePrompt)
  await completed.locator('.card-upscale-label').click()
  await until(async () => await task.inputValue() === 'UPSCALE')
  const targetThumb = page.locator('.dock-target-thumb')
  const divider = page.locator('.dock-top-divider')
  const refThumb = page.locator('.ref-thumb-box')
  assert.equal(await targetThumb.locator('img').count(), 1)
  assert.equal(await refThumb.locator('img').count(), 1)
  const [targetRect, lineRect, refRect] = await Promise.all([targetThumb, divider, refThumb].map(el => el.boundingBox()))
  assert.equal(lineRect.width, 1)
  assert.ok(targetRect.x + targetRect.width <= lineRect.x && lineRect.x + lineRect.width <= refRect.x)
  assert.ok(await enhanceButton.isDisabled())
  assert.equal(await submit().innerText(), '重做新版')
  await dockScreenshot('19-result-target')
  await page.setViewportSize({ width:360, height:850 })
  await until(async () => await page.locator('.dock-container.compact').count() === 1)
  await dockScreenshot('19-result-target-360')
  const [addBox, targetBox] = await Promise.all([pickerButton.boundingBox(), targetThumb.boundingBox()])
  assert.ok(Math.abs(addBox.y + addBox.height / 2 - targetBox.y - targetBox.height / 2) < 2,
    '单图超分的目标、参考和加号应在一行')
  assert.ok(await exitSelection.isVisible())
  assert.equal(await exitSelection.innerText(), '')
  await page.setViewportSize({ width:1500, height:1080 })
  await until(async () => await page.locator('.dock-container.compact').count() === 0)
  const beforeDisconnect = ids()
  await refThumb.locator('.ref-remove-btn').click()
  const disconnected = await newestDraft(beforeDisconnect)
  await until(() => !studio.store.getNode(disconnected.id).params.task)
  assert.equal(studio.store.getNode(enlarged.id).params.task, 'UPSCALE')
  assert.equal(studio.store.getNode(enlarged.id).status, 'completed')
  assert.ok(board().edges.some(e => e.id === originalWire.id && e.target === enlarged.id))
  assert.ok(!board().edges.some(e => e.target === disconnected.id))
  assert.equal(await submit().isEnabled(), false)
  checked('已完成超分卡与源图物理分隔，断线只回退新草稿，旧卡与原线完整')
  await studio.store.deleteNode(disconnected.id)
  await exitSelection.waitFor({ state:'hidden' })
  assert.equal(await textarea().inputValue(), imagePrompt, '外部删除当前分支后应恢复独立草稿')
  assert.equal(await mediaModel.inputValue(), baseModel)
  await textarea().fill('')
  checked('断开成品引用、切到新分支再经画布事件删除分支，仍能恢复最初的独立草稿')

  await mediaModel.selectOption(nano)
  assert.equal(await task.inputValue(), '')
  assert.equal(await task.locator('option[value=""]').innerText(), '常规生成')
  assert.equal(await task.locator('option[value="SVG_LAYERING"]').innerText(), '矢量分层 (SVG)')
  assert.equal(await upscale.isDisabled(), true)
  assert.match(await upscale.innerText(), /高清超分.*需先加参考图/)
  await textarea().fill('超分输入校验')
  assert.equal(await submit().isEnabled(), true)
  await advanced.click()
  await extra.fill('{"task":"UPSCALE"}')
  assert.equal(await submit().isEnabled(), false)
  await textContains(page.locator('.advanced-drawer'), '参考图')
  await extra.fill('{"seed":42}')
  assert.match(await advanced.innerText(), /参数\s*\(1\)/)
  assert.equal(await submit().isEnabled(), true)
  await extra.fill('')
  await closeAdvanced.click()
  await mediaModel.selectOption(baseModel)
  checked('任务短标签、无参考图禁用超分、底栏高级参数入口与计数')

  // Recipe choice, clean result, exact undo.
  await textarea().fill('杭州微缩景观')
  await checkPopover()
  assert.equal(await settings.locator('button[data-enhance-preset]').count(), 10)
  await settings.locator('.enhance-select').selectOption('google/gemini-3.5-flash')
  await screenshot('12-enhance-settings')
  await dockScreenshot('20-enhance')
  await page.keyboard.press('Escape')
  await settings.waitFor({ state:'hidden' })
  assert.ok(await page.locator('[data-enhance-config-trigger]').evaluate(el => document.activeElement === el))
  await checkPopover()
  await textarea().click({ position:{ x:6, y:8 } })
  await settings.waitFor({ state:'hidden' })
  await checkPopover()
  assert.equal(await settings.locator('.enhance-select').inputValue(), 'google/gemini-3.5-flash')
  await settings.locator('[data-enhance-preset="isometric_diorama"]').click()
  await settings.waitFor({ state:'hidden' })
  assert.match(await enhanceButton.innerText(), /微缩/)
  assert.equal(await mediaModel.inputValue(), baseModel)
  assert.equal(studio.calls.chats.length, 0)
  checked('润色浮层在按钮上方、方向切换不发请求、模型隔离、Esc 与外部点击关闭')
  await enhanceButton.click()
  await until(async () => await textarea().inputValue() === enhanced)
  assert.equal(studio.calls.chats.length, 1)
  assert.equal(studio.calls.chats[0].model, 'google/gemini-3.5-flash')
  await toast('微缩城市立体剖面')
  await screenshot('01-enhance')
  await node(single.id).locator('.card-prompt').click()
  await exitSelection.click()
  assert.equal(await textarea().inputValue(), enhanced)
  await page.locator('.prompt-tools-bar').getByRole('button', { name:/还原/ }).click()
  assert.equal(await textarea().inputValue(), '杭州微缩景观')
  await checkPopover()
  await settings.locator('[data-enhance-preset="auto"]').click()
  checked('润色预设、纯净正文、意图 Toast 和原词恢复')

  // Global paste while modal open must not import. Text paste passes through.
  assert.equal(await paste('.dock-textarea', 0, '纯文本'), false)
  const beforePaste = ids()
  assert.equal(await paste('.dock-textarea', 2), true)
  const draft = await newestDraft(beforePaste)
  await until(() => board().edges.filter(e => e.target === draft.id).length === 2)
  await until(async () => await page.locator('.ref-thumb-box').count() === 2)
  assert.equal(board().nodes.filter(n => n.source === 'upload' && !beforePaste.has(n.id)).length, 2)
  assert.match(await textarea().getAttribute('placeholder'), /多图.*@图1.*@图2/)
  assert.equal(await pickerButton.getAttribute('title'), '继续添加参考素材')
  assert.equal((await pickerButton.innerText()).trim(), '')
  assert.doesNotMatch(await page.locator('.dock-top-row').innerText(), /已连线|单独新建/)
  assert.equal(await page.locator('.dock-top-divider').isVisible(), true)
  await toast('挂载为参考素材')
  await screenshot('02-reference-paste')
  checked('输入框多图粘贴、真实参考连线与原生文本粘贴')
  const beforeCanvas = ids()
  assert.equal(await paste(null, 1), true)
  await until(() => board().nodes.some(n => !beforeCanvas.has(n.id) && n.source === 'upload'))
  assert.equal(board().edges.filter(e => !beforeCanvas.has(e.source)).length, 0)
  await toast('粘贴图片到画布')
  checked('画布粘贴产生独立素材卡')

  // Use the built-in fit control after canvas paste to show the initial cards.
  const fit = page.getByRole('button', { name:'适应画布' })
  if (await fit.count()) await fit.click()
  await page.waitForTimeout(400)
  await node(first.id).locator('.media-preview-box.zoomable').dblclick()
  await page.locator('.lightbox-backdrop').waitFor()
  assert.match(await page.locator('.lightbox-meta').innerText(), /卡片 1 \/ /)
  const beforeModalPaste = ids()
  assert.equal(await paste(null, 1), false)
  assert.equal(ids().size, beforeModalPaste.size)
  await page.keyboard.press('ArrowRight')
  await textContains(page.locator('.lightbox-meta'), '卡片 2 /')
  await textContains(page.locator('.lightbox-backdrop'), single.prompt)
  await page.keyboard.press('ArrowLeft')
  await textContains(page.locator('.lightbox-meta'), '卡片 1 /')
  await textContains(page.locator('.lightbox-backdrop'), first.prompt)
  checked('双击图片进入灯箱，两张单图卡双向切换')
  await page.keyboard.press('ArrowRight')
  await textContains(page.locator('.lightbox-meta'), '卡片 2 /')
  await page.keyboard.press('ArrowRight')
  await textContains(page.locator('.lightbox-meta'), '卡片 3 /')
  await page.keyboard.press('ArrowRight')
  await textContains(page.locator('.lightbox-meta'), '子图 #2 / 2')
  await page.locator('[data-lightbox-action="copy-image"]').click()
  await toast('图片已复制到剪贴板')
  assert.ok(await page.evaluate(async () => (await navigator.clipboard.read()).some(item => item.types.includes('image/png'))))
  await screenshot('03-lightbox-grid')
  const beforeEdit = ids()
  await page.locator('[data-lightbox-action="spawn-edit"]').click()
  await page.locator('.lightbox-backdrop').waitFor({ state:'hidden' })
  const editDraft = await newestDraft(beforeEdit)
  await until(() => board().edges.some(e => e.target === editDraft.id && e.source === second.id && e.sourceIndex === 1 && e.role === 'edit_source'))
  await until(async () => await textarea().evaluate(el => document.activeElement === el))
  assert.match(await textarea().getAttribute('placeholder'), /修改要求/)
  assert.match(await enhanceButton.innerText(), /看图写词/)
  checked('灯箱跨卡、卡内、复制 PNG、弹窗粘贴隔离和精确子图改图')
  if (await fit.count()) await fit.click()
  await page.waitForTimeout(400)
  await node(second.id).locator('.preview-zoom-btn').nth(1).click({ force:true })
  await page.locator('.lightbox-backdrop').waitFor()
  const beforeVideo = ids()
  await page.locator('[data-lightbox-action="spawn-video"]').click()
  const videoDraft = await newestDraft(beforeVideo)
  await until(() => board().edges.some(e => e.target === videoDraft.id && e.source === second.id && e.sourceIndex === 1 && e.role === 'first_frame'))
  await until(async () => (await textarea().getAttribute('placeholder')).includes('运镜过渡'))
  checked('灯箱图生视频精确子图首帧绑定')

  // Actual video request uses standalone mode to avoid a mock-hosted reference dependency.
  assert.match(await exitSelection.innerText(), /退出选中/)
  await exitSelection.click()
  await page.locator('.mode-tabs').getByRole('button', { name:'生视频', exact:true }).click()
  assert.match(await pickerButton.innerText(), /添加参考素材/)
  assert.match(await textarea().getAttribute('placeholder'), /主体动作.*运镜/)
  await pickerButton.click()
  await textContains(picker, '选择参考素材（图片 / 视频）')
  await textContains(picker, '上传本地素材')
  const preview = picker.locator('.asset-tile video')
  await preview.scrollIntoViewIfNeeded()
  await until(() => preview.evaluate(v => v.muted && v.playsInline && v.preload === 'metadata' &&
    v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && v.videoWidth === 320 && v.videoHeight === 180))
  await screenshot('13-video-picker')
  await dockScreenshot('21-video-assets')
  await picker.getByRole('button', { name:'关闭素材选择' }).click()
  checked('退出选中、视频模式文案和可解码 WebM 首帧缩略图')

  assert.equal(await seconds.isVisible(), false)
  await duration.selectOption('__custom__')
  await seconds.fill('')
  await seconds.pressSequentially('12')
  await seconds.blur()
  assert.equal(await seconds.inputValue(), '12')
  await duration.selectOption('5')
  assert.equal(await seconds.isVisible(), false)
  await duration.selectOption('__custom__')
  await seconds.fill('7')
  await seconds.blur()
  assert.equal(await seconds.inputValue(), '7')
  await screenshot('14-video-custom')
  await dockScreenshot('22-video-duration')
  checked('视频时长输入按需展开、逐字输入两位数、切回预设收起、再次自定义')
  await textarea().fill('视频阶段验收')
  const beforeRun = ids()
  studio.setPollMode('intermittent')
  await submit().click()
  const running = await until(() => board().nodes.find(n => !beforeRun.has(n.id) && n.kind === 'video'))
  await textContains(node(running.id), '云端队列调度中')
  assert.equal(Number(studio.calls.videos[0].seconds), 7)
  assert.equal(await seconds.inputValue(), '7')
  assert.doesNotMatch(await node(running.id).innerText(), /进度：0%/)
  assert.ok(await node(running.id).locator('.media-running-progress-fill').evaluate(el => parseFloat(el.style.width)>0))
  await textContains(submit(), '生成中')
  assert.equal(await submit().isEnabled(), false)
  await screenshot('04-video-queued')
  await textContains(node(running.id), 'AI 视频逐帧渲染中')
  await textarea().fill('修改为并行版本')
  await textContains(submit(), '并行生成')
  assert.equal(await submit().isEnabled(), true)
  await screenshot('05-parallel-ready')
  const beforeFork = ids()
  await submit().click()
  await until(() => board().nodes.some(n => !beforeFork.has(n.id) && n.prompt === '修改为并行版本'))
  await textContains(node(running.id), '进度：42%')
  await until(async () => {
    const text = await node(running.id).innerText()
    return text.includes('AI 视频逐帧渲染中') && !text.includes('进度：')
  })
  const width = await node(running.id).locator('.media-running-progress-fill').evaluate(el => parseFloat(el.style.width))
  assert.ok(width >= 42, '上游临时停止返回真实百分比时，视觉进度条不应倒退')
  await textContains(node(running.id), '成片已就绪')
  await screenshot('06-video-download')
  await until(() => studio.store.getNode(running.id).status === 'completed')
  assert.equal(studio.store.getNode(running.id).taskStage, undefined)
  checked('视频真实阶段、无 0%、真实 42%、下载、锁定与并行生成')
  await exitSelection.click()
  assert.equal(await textarea().inputValue(), '', '成功提交过的独立创作和并行分支不能覆盖下一份草稿')
  assert.equal(await seconds.inputValue(), '7')
  checked('独立任务提交成功后清除已提交描述，保留视频时长')

  // Reset viewport to find the original completed card. Clicking the target anchor refocuses it.
  if (await fit.count()) await fit.click()
  await page.waitForTimeout(400)
  await node(first.id).locator('.card-prompt').click({ force:true })
  await textContains(submit(), '重做新版')
  const thumb = page.locator('.dock-target-thumb')
  await thumb.waitFor()
  const size = await thumb.boundingBox()
  assert.equal(Math.round(size.width), 32)
  assert.equal(Math.round(size.height), 32)
  await thumb.click()
  await screenshot('09-target-anchor')
  await textarea().fill('只改背景颜色')
  const original = studio.store.getNode(first.id).prompt
  const beforeDockEdit = ids()
  await page.locator('[data-dock-spawn-edit]').click()
  const dockDraft = await newestDraft(beforeDockEdit)
  assert.equal(dockDraft.prompt, '只改背景颜色')
  assert.equal(studio.store.getNode(first.id).prompt, original)
  await until(() => board().edges.some(e => e.target === dockDraft.id && e.source === first.id && e.role === 'edit_source'))
  await textContains(submit(), '开始生成')
  checked('创作台定位缩略图、分流草稿、未提交指令及原卡保护')

  if (await fit.count()) await fit.click()
  await page.waitForTimeout(400)
  await node(second.id).locator('[data-grid-select="1"]').click({ force:true })
  await until(() => studio.store.getNode(second.id).selectedIndex === 1)
  const selectedPath = second.filePaths[1]
  const tools = node(second.id).locator('.card-actions-tools')
  await until(async () => new URL(await tools.locator('a[download]').getAttribute('href'), base).searchParams.get('path') === selectedPath)
  await tools.getByRole('button', { name:'引用给 Agent' }).click()
  await until(() => page.evaluate(async path => await navigator.clipboard.readText() === path, selectedPath))
  checked('宫格主图切换后下载与引用路径一致')
  const beforeUpscale = ids()
  // The card's plus handle is the existing derivation menu.
  await node(second.id).locator('.wire-handle-out').click({ force:true })
  await page.locator('.spawn-menu [data-spawn-action="upscale"]').click()
  const up = await newestDraft(beforeUpscale)
  assert.equal(up.model, 'google/gemini-nano-banana-3')
  assert.equal(up.params.task, 'UPSCALE')
  assert.equal(up.params.size, '4K')
  await until(() => board().edges.some(e => e.target === up.id && e.source === second.id && e.sourceIndex === 1))
  await until(async () => await task.inputValue() === 'UPSCALE')
  assert.equal(await upscale.isDisabled(), false)
  assert.equal(await upscale.innerText(), '高清超分')
  assert.match(await textarea().getAttribute('placeholder'), /高清超分.*无需填写提示词/)
  assert.doesNotMatch(await enhanceButton.innerText(), /看图写词/)
  assert.equal(await submit().isEnabled(), true)
  await screenshot('07-upscale-draft')
  await pickerButton.click()
  const galleryPreview = picker.locator('.asset-tile').filter({ hasText:second.prompt }).locator('img')
  await galleryPreview.scrollIntoViewIfNeeded()
  await galleryPreview.evaluate(img => img.decode())
  assert.equal(new URL(await galleryPreview.getAttribute('src'), base).searchParams.get('path'), selectedPath)
  await screenshot('15-image-picker')
  await picker.getByRole('button', { name:'关闭素材选择' }).click()
  await page.locator('.ratio-trigger-pill').click()
  await page.getByRole('button', {name:'8K 极清'}).click()
  await until(() => studio.store.getNode(up.id).params.size === '8K')
  checked('加号菜单 4K 超分模型、参数、主图绑定、素材预览及 8K 切换')

  await page.locator('.ref-remove-btn').click()
  await until(() => !board().edges.some(e => e.target === up.id) && studio.store.getNode(up.id).params.task === undefined)
  assert.equal(await task.inputValue(), '')
  assert.equal(await upscale.isDisabled(), true)
  assert.equal(await submit().isEnabled(), false)
  assert.match(await textarea().getAttribute('placeholder'), /描述画面/)
  const requests = []
  const recordPost = r => { if (r.method() === 'POST') requests.push(r.url()) }
  page.on('request', recordPost)
  await textarea().press('Control+Enter')
  await textarea().press('Meta+Enter')
  await screenshot('16-upscale-disconnected')
  page.off('request', recordPost)
  assert.deepEqual(requests, [], '断开源图后快捷键也不能提交空任务')
  assert.equal(studio.store.getNode(up.id).status, 'draft')
  checked('断开最后一张图时恢复常规生成、草稿同步清除 task、阻止空任务快捷提交')

  if (await fit.count()) await fit.click()
  await page.waitForTimeout(400)
  await node(failed.id).locator('.card-prompt').click({ force:true })
  await textContains(submit(), '重新生成')
  await node(failed.id).locator('[data-card-retry]').click({ force:true })
  await until(() => studio.store.getNode(failed.id).status === 'running')
  assert.equal(studio.store.getNode(failed.id).prompt, failed.prompt)
  assert.equal(studio.store.getNode(failed.id).model, failed.model)
  assert.deepEqual(studio.store.getNode(failed.id).params, failed.params)
  await until(() => studio.calls.images.length > 0)
  checked('普通失败卡原位原参数重试')

  // Copy JPEG and WebP from the card action after actual binary clipboard import.
  for (const mime of ['image/jpeg','image/webp']) {
    const previous = ids()
    assert.equal(await page.evaluate(async mime => {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 14
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = 'red'
      ctx.fillRect(0, 0, 14, 14)
      const blob = await new Promise(resolve => canvas.toBlob(resolve, mime))
      if (blob.type !== mime) throw new Error('Browser encoding fallback: ' + blob.type)
      const data = new DataTransfer()
      data.items.add(new File([blob], mime === 'image/jpeg' ? 'copy.jpg' : 'copy.webp', { type:mime }))
      document.activeElement?.blur()
      const event = new ClipboardEvent('paste', { clipboardData:data, bubbles:true, cancelable:true })
      document.body.dispatchEvent(event)
      return event.defaultPrevented
    }, mime), true)
    const uploaded = await until(() => board().nodes.find(n => !previous.has(n.id) && n.source === 'upload'))
    await node(uploaded.id).waitFor()
    await page.waitForTimeout(400)
    await node(uploaded.id).locator('[data-card-copy-image]').click()
    await toast('图片已复制到剪贴板')
    const result = await page.evaluate(async () => {
      const image = (await navigator.clipboard.read()).find(item => item.types.includes('image/png'))
      const bitmap = await createImageBitmap(await image.getType('image/png'))
      return [bitmap.width, bitmap.height]
    })
    assert.deepEqual(result, [14,14])
  }
  checked('图片卡复制 JPEG / WebP 转为标准 PNG')

  if (await exitSelection.isVisible()) await exitSelection.click()
  await page.locator('.mode-tabs').getByRole('button', { name:'生图', exact:true }).click()
  await mediaModel.selectOption(nano)
  await textarea().fill('')
  for (const width of [420, 360]) {
    await page.setViewportSize({ width, height: 850 })
    await page.waitForTimeout(500)
    const buttonBox = await submit().boundingBox()
    const ratioBox = await page.locator('.ratio-trigger-pill').boundingBox()
    assert.ok(buttonBox.x >= 0 && buttonBox.x + buttonBox.width <= width)
    assert.equal(Math.round(buttonBox.height), 36)
    assert.ok(ratioBox.x + ratioBox.width <= buttonBox.x, '参数与提交按钮不能重叠')
    assert.ok(Math.abs(ratioBox.y + ratioBox.height / 2 - buttonBox.y - buttonBox.height / 2) < 3)
    await screenshot(width === 420 ? '08-narrow' : '10-narrow-360')
    await dockScreenshot('23-narrow-' + width)
    await checkActions(first.id, ['改图','生视频','超分'])
    await checkPopover()
    await screenshot('17-enhance-' + width)
    await page.keyboard.press('Escape')
    await settings.waitFor({ state:'hidden' })
    await advanced.click()
    await extra.waitFor()
    await closeAdvanced.click()
    await pickerButton.click()
    await picker.getByRole('button', { name:'关闭素材选择' }).click()
    await page.locator('.mode-tabs').getByRole('button', { name:'生视频', exact:true }).click()
    await duration.selectOption('__custom__')
    await seconds.fill('7')
    await seconds.blur()
    await page.locator('.mode-tabs').getByRole('button', { name:'生图', exact:true }).click()
    await page.locator('.mode-tabs').getByRole('button', { name:'生视频', exact:true }).click()
    await until(async () => await seconds.isVisible())
    assert.equal(await seconds.inputValue(), '7')
    const controls = page.locator('.dock-controls-row')
    assert.ok(await controls.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await dockScreenshot('24-video-' + width)
    await page.locator('.mode-tabs').getByRole('button', { name:'生图', exact:true }).click()
    checked(width + 'px 窄屏参数与提交同排、操作栏无溢出、润色设置与参数及素材可用')
  }
  // Harness can show a restored sidebar before its first visibility notification.
  const cold = await context.newPage()
  cold.on('pageerror', err => pageErrors.push(err.message))
  const draftKey = 'lyrouter_studio_standalone_draft'
  const coldText = '冷启动后首次切换全屏，保留刚输入的分镜'
  await cold.route(base + '/draft-host', route => route.fulfill({
    contentType:'text/html',
    body:'<iframe width="1250" height="900" src="/api/lyrouter-media/studio?mode=right"></iframe>',
  }))
  await cold.goto(base + '/draft-host')
  const frame = cold.frameLocator('iframe')
  const coldPrompt = frame.locator('.dock-textarea')
  const notifyVisibility = visible => cold.evaluate(visible => new Promise(resolve => {
    const child = document.querySelector('iframe').contentWindow
    child.addEventListener('message', () => requestAnimationFrame(() => requestAnimationFrame(() => resolve())), { once:true })
    child.postMessage({ type:'lyrouter:host-state', visible }, location.origin)
  }), visible)
  await coldPrompt.fill(coldText)
  await notifyVisibility(true)
  assert.equal(await coldPrompt.inputValue(), coldText, '首次全屏不能覆盖宿主通知前输入的草稿')
  assert.equal(await cold.evaluate(key => JSON.parse(localStorage.getItem(key)).prompt, draftKey), coldText)
  await notifyVisibility(false)
  const newer = '另一侧画布中新输入的提示词'
  await textarea().fill(newer)
  await notifyVisibility(true)
  await until(async () => await coldPrompt.inputValue() === newer)
  await cold.close()
  checked('侧栏首次接收全屏通知前的输入可恢复，重新显示时同步另一画布的新草稿')
  assert.deepEqual(pageErrors, [])
  console.log('UI_CASES_PASSED', cases.length, studio.root)
} catch (err) {
  if (page) await screenshot('failure').catch(() => {})
  console.error('UI_FAILURE', studio.root, err)
  process.exitCode = 1
} finally {
  await writeFile(join(studio.root, 'ui-result.json'), JSON.stringify({ cases, passed: !process.exitCode }, null, 2))
  await context?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  // Keep the offline fetch stub installed until this process exits, including
  // any asynchronous task cleanup after an assertion fails.
  for (const pending of board().nodes.filter(n => n.status === 'running' || n.status === 'pending')) {
    studio.store.cancelNodeTask(pending.id)
  }
}
