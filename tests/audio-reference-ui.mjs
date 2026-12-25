import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { makeMockStudio, seedPreviews, until } from './helpers/polish-mock.mjs'
import { mp3Fixture, wavFixture } from './helpers/audio-fixtures.mjs'
import { verifyAudioUx } from './helpers/audio-ux.mjs'
import { verifyAudioBranches } from './helpers/audio-branches.mjs'

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : 'playwright')
const happy = 'qwen/happywan'
const h3 = 'minimax/minimax-h3'
const max = h3 + '-max'
const magi = 'sandai/magi-2'
const seed = 'bytedance/doubao-seedance-2.0'
const wan = 'qwen/wan3.0-video'
const extraModels = [h3, max, magi, seed, wan].map(id => ({
  id, api_types: ['videos'], input_modalities: ['text', 'image', 'video', 'audio'], output_modalities: ['video'],
}))
const studio = await makeMockStudio({ extraModels, pollMs: 1, downloadDelay: 1 })
const { store, root, calls } = studio
const server = createServer((req, res) => void studio.handler(req, res))
const clip = n => 'https://assets.example.invalid/sound-' + n + '.wav'
const pending = { slotId: 'pending', kind: 'missing' }
const existing = { slotId: 'existing', kind: 'url', url: clip(2) }
const wav = { name: '节拍.wav', mimeType: 'audio/wav', buffer: wavFixture() }
const mp3 = { name: '伴奏.mp3', mimeType: 'audio/mpeg', buffer: mp3Fixture() }
const target = 'target'
const button = (root, name) => root.getByRole('button', { name, exact: true })
let browser, base

async function scenario(name, options, run) {
  await store.clearBoard()
  const { card, modelId = happy } = options
  if (card) await store.upsertNode({
    id: target, kind: 'video', source: 'agent', model: modelId, status: 'draft',
    prompt: '参考 @音频1 的节奏', params: {}, position: { x: 0, y: 0 }, createdAt: Date.now(), ...card,
  })
  const page = await browser.newPage({ viewport: { width: 1420, height: 980 } })
  page.setDefaultTimeout(6000)
  const errors = []
  const external = []
  page.on('pageerror', e => errors.push(e.message))
  const model = page.locator('select[title="选择 LYRouter 模型"]')
  const text = page.locator('.dock-textarea')
  const submit = page.locator('.dock-submit-btn')
  const chips = page.locator('.audio-chip')
  const warn = page.locator('.dock-input-warning')
  const adv = page.locator('[data-advanced-params]')
  const manual = page.locator('#manual-audio-paths')
  const manage = button(warn, '管理参考音频')
  const close = async () => {
    await adv.click()
    await page.locator('.audio-fields').waitFor({ state: 'hidden' })
  }
  const start = calls.videos.length
  const noNewVideos = () => assert.equal(calls.videos.length, start)
  const screenshot = file => page.screenshot({ path: join(root, file + '.png'), animations: 'disabled' })
  const select = async () => {
    await model.locator('option[value="google/gemini-nano-banana-3"]').waitFor({ state: 'attached' })
    if (card) {
      await page.locator('.react-flow__node[data-id="target"] .card-prompt').click()
      await until(async () => await model.inputValue() === modelId)
    } else {
      await button(page.locator('.mode-tabs'), '生视频').click()
      await model.selectOption(modelId)
    }
  }
  try {
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin !== base) {
        external.push(url.hostname)
        return route.abort()
      }
      if (url.pathname.endsWith('/version-check')) {
        return route.fulfill({ json: { state: 'unavailable', retryAfterMs: 60000 } })
      }
      return route.continue()
    })
    await page.addInitScript(() => {
      localStorage.setItem('lyrouter_studio_tour_seen_v1', '1')
      sessionStorage.setItem('lyrouter_initial_layout_checked', '1')
    })
    if (options.seed) await options.seed(page)
    await page.goto(base + '/api/lyrouter-media/studio')
    await select()
    await run({ page, model, text, submit, chips, warn, adv, manual, manage, close, noNewVideos, screenshot, select })
    assert.deepEqual(errors, [])
    assert.deepEqual(external, [], '不应后台请求外链')
    assert.deepEqual(calls.blocked, [])
    console.log('PASS', name)
  } catch (error) {
    process.exitCode = 1
    console.error('FAIL', name, error)
    await screenshot('failed-' + name).catch(() => {})
  } finally {
    await page.close()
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
  console.log('参考音频验收目录', root)

  await scenario('AUD-04 H3 声音说明、切换 Max 保留并可移除', {
    modelId: h3, card: { params: { reference_audio: clip(1) } },
  }, async ({ page, model, adv, manual, manage, close, chips, warn, submit, screenshot, noNewVideos }) => {
    await adv.click()
    assert.equal(await manual.inputValue(), clip(1))
    assert.doesNotMatch(await page.locator('.audio-fields').innerText(), /声音开关/)
    await close()
    await model.selectOption(max)
    assert.match(await warn.innerText(), /不支持参考音频/)
    assert.ok(await submit.isDisabled())
    await screenshot('audio-conflict')
    await model.selectOption(h3)
    assert.match(await chips.innerText(), /sound-1.wav/)
    assert.ok(await submit.isEnabled())
    await model.selectOption(max)
    await manage.click()
    await button(page, '移除参考音频').click()
    await chips.waitFor({ state: 'hidden' })
    assert.ok(await submit.isEnabled())
    assert.ok(await warn.isHidden())
    noNewVideos()
  })

  await scenario('AUD-03 待补充位置原位恢复、保留可用链接', {
    card: { params: { _audioSlots: [pending, existing] }, prompt: '保留 @音频1 和 @音频2' },
  }, async ({ page, chips, manage, warn, manual, submit, text, screenshot, noNewVideos }) => {
    assert.match(await warn.innerText(), /音频 1 待补充/)
    assert.ok(await submit.isDisabled())
    assert.match(await chips.nth(1).innerText(), /sound-2.wav/)
    await manage.click()
    assert.ok(await button(page, '清空全部（2 段）').isVisible())
    const replacement = page.getByLabel('补充音频 1', { exact: true })
    await replacement.fill(clip(1))
    await screenshot('audio-replacement')
    await button(page, '补充').click()
    assert.equal(await manual.inputValue(), [clip(1), clip(2)].join('\n'))
    assert.equal(await text.inputValue(), '保留 @音频1 和 @音频2')
    assert.ok(await submit.isEnabled())
    noNewVideos()
  })

  await scenario('AUD-06/08 空槽、扩展 JSON 冲突和 Seedance 视觉预检', {
    modelId: seed,
  }, async ({ page, text, adv, manual, warn, submit, noNewVideos }) => {
    await text.fill('根据节奏推动镜头')
    await adv.click()
    await manual.fill(clip(1))
    const json = page.locator('#extra-params-json')
    await json.fill(JSON.stringify({ reference_audio: clip(2) }))
    await button(page, '定位到扩展 JSON 中的参考音频').click()
    assert.equal(await json.evaluate(e => e.value.slice(e.selectionStart, e.selectionEnd)), '"reference_audio"')
    assert.ok(await submit.isDisabled())
    await button(page, '移除参考音频').click()
    assert.match(await warn.innerText(), /参考图|参考视频|画面/)
    assert.ok(await submit.isDisabled())
    await json.fill('')
    assert.ok(await submit.isEnabled())
    noNewVideos()
  })

  await scenario('AUD-13/15/21 键盘选第九段、重排、删除、窄屏和纯音频润色', {},
    async ({ page, adv, manual, close, text, chips, submit, noNewVideos, screenshot }) => {
      const values = Array.from({ length: 10 }, (_, i) => clip(i + 1))
      await adv.click()
      await manual.fill(values.join('\n'))
      await close()
      assert.equal(await chips.count(), 10)
      const polish = page.locator('.enhance-pill')
      assert.ok(await polish.isDisabled())
      assert.doesNotMatch(await polish.innerText(), /看图写词/)
      await text.press('@')
      const mentions = page.locator('.mention-list .mention-item')
      await mentions.first().waitFor()
      assert.equal(await mentions.count(), 10)
      for (let i = 0; i < 8; i++) await text.press('ArrowDown')
      assert.match(await page.locator('.mention-item.active').innerText(), /@音频9/)
      assert.ok(await page.locator('.mention-list').evaluate(e => e.scrollTop > 0))
      await text.press('Enter')
      assert.equal((await text.inputValue()).trim(), '@音频9')
      await text.fill('镜头 @图1 @视频2 与 @音频9 @音频10 同步')
      for (const width of [420, 360]) {
        await page.setViewportSize({ width, height: 760 })
        const thumbs = page.locator('.ref-thumbs-list')
        assert.ok(await thumbs.evaluate(el => el.scrollHeight > el.clientHeight && el.clientHeight <= 96))
        assert.ok(await submit.isVisible())
        assert.ok(await adv.isVisible())
        assert.ok(await page.locator('.dock-container').evaluate(e => e.scrollWidth <= e.clientWidth + 1))
        await button(page, '管理音频 10').click()
        const controls = page.locator('.audio-controls')
        await controls.waitFor()
        assert.ok(await controls.evaluate(e => e.scrollWidth <= e.clientWidth + 1))
        assert.ok(await button(controls, '后移').isDisabled())
        assert.ok(await controls.getByRole('slider').isVisible())
        assert.equal(await button(page, '管理音频 10').locator('svg').isVisible(), width > 380)
        if (width === 360) {
          await screenshot('audio-360')
          await button(controls, '前移').click()
          assert.equal(await text.inputValue(), '镜头 @图1 @视频2 与 @音频10 @音频9 同步')
          assert.match(await chips.nth(8).innerText(), /sound-10.wav/)
        }
        await button(controls, '关闭音频详情').click()
      }
      await button(page, '移除音频 1').click()
      assert.equal(await text.inputValue(), '镜头 @图1 @视频2 与 @音频9 @音频8 同步')
      assert.equal(await chips.count(), 9)
      noNewVideos()
    })

  await scenario('AUD-18 原视频恢复不检查已丢失的音频', {
    card: { params: { _audioSlots: [pending] }, status: 'failed', taskId: 'mock-audio-job',
      taskStage: 'rendering', errorCode: 'VIDEO_POLL_FAILED', error: '查询中断' },
  }, async ({ page, submit, screenshot, noNewVideos }) => {
    assert.match(await submit.innerText(), /继续查询/)
    assert.ok(await submit.isEnabled())
    await screenshot('audio-recovery')
    await submit.click()
    await page.locator('.react-flow__node[data-id="target"] .card-status-ok').waitFor()
    assert.ok(calls.videoReads.some(r => r.path === '/v1/videos/mock-audio-job/content'))
    assert.equal(store.getNode(target).taskId, 'mock-audio-job')
    noNewVideos()
  })

  await scenario('AUD-09/11 WAV 拖入、MP3 上传、真实解码、进度和互斥播放', {},
    async ({ page, text, chips, noNewVideos }) => {
      await text.fill('保留原有草稿')
      const cards = page.locator('.audio-card-body')
      await page.locator('.studio-root').evaluate((root, encoded) => {
        const transfer = new DataTransfer()
        const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0))
        transfer.items.add(new File([bytes], '节拍.wav', { type: 'audio/x-wav' }))
        root.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      }, wav.buffer.toString('base64'))
      await cards.first().waitFor()
      await page.locator('.studio-root > input[type=file]').setInputFiles(mp3)
      await cards.nth(1).waitFor()
      assert.equal(await cards.locator('audio[src]').count(), 0)
      assert.equal(await chips.count(), 0)
      const wave = cards.filter({ hasText: wav.name })
      const music = cards.filter({ hasText: mp3.name })
      const audioNodeText = await page.locator('.react-flow__node').filter({ has: wave }).innerText()
      assert.doesNotMatch(audioNodeText, /续拍|截帧/)
      assert.equal(audioNodeText.split(wav.name).length - 1, 1)
      const playing = card => until(() => card.locator('audio').evaluate(el => !el.paused && el.currentTime > 0))
      const playColor = card => card.locator('.audio-play').evaluate(el => getComputedStyle(el).backgroundColor)
      const idle = await playColor(wave)
      await wave.locator('.audio-play').click()
      await playing(wave)
      await page.mouse.move(2, 2)
      await until(async () => await playColor(wave) !== idle)
      const slider = wave.locator('input[type=range]')
      await until(async () => await slider.evaluate(el => Number(el.value) > 500))
      await page.locator('.react-flow__node').filter({ has: wave }).screenshot({ path: join(root, 'audio-playing.png') })
      await slider.press('End')
      await until(() => wave.locator('audio').evaluate(el => el.ended))
      await wave.locator('.audio-play').click()
      await playing(wave)
      await music.locator('.audio-play').click()
      await playing(music)
      assert.ok(await wave.locator('audio').evaluate(el => el.paused))
      await until(async () => await playColor(wave) === idle)
      assert.ok(await page.locator('.dock-asset-status').isHidden())
      assert.equal(await text.inputValue(), '保留原有草稿')
      assert.equal(store.getSnapshot().nodes.filter(n => n.kind === 'audio').length, 2)
      assert.equal(store.getSnapshot().edges.length, 0)
      noNewVideos()
    })

  await scenario('AUD-12/14/15 加号、@、重复引用、润色、排序与实际生成载荷', {
    modelId: magi,
  }, async ({ page, text, chips, submit, screenshot, noNewVideos }) => {
    await page.locator('.studio-root > input[type=file]').setInputFiles(mp3)
    await page.locator('.audio-card-body').waitFor()
    await text.fill('按节拍编舞 ')
    await page.setViewportSize({ width: 360, height: 760 })
    await page.locator('.ref-plus-tile').click()
    await page.locator('.asset-picker .asset-audio').waitFor()
    assert.ok(await page.locator('.asset-picker').evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await screenshot('audio-picker-360')
    const chooser = page.waitForEvent('filechooser')
    await button(page, '添加本地音频').click()
    const input = await chooser
    const accepts = await input.element().getAttribute('accept')
    assert.match(accepts, /\.mp3/)
    assert.match(accepts, /\.wav/)
    assert.doesNotMatch(accepts, /image/)
    await input.setFiles(wav)
    await chips.first().waitFor()
    assert.match(await chips.first().innerText(), /节拍/)
    await chips.locator('.audio-play').click()
    await until(() => chips.locator('audio').evaluate(el => !el.paused && el.currentTime > 0))
    await chips.locator('.audio-play').click()
    await page.setViewportSize({ width: 1420, height: 980 })
    await text.press('End')
    await text.press('@')
    const candidate = page.locator('.mention-item').filter({ hasText: mp3.name })
    assert.match(await candidate.innerText(), /@音频2/)
    await candidate.click()
    await chips.nth(1).waitFor()
    await until(async () => (await text.inputValue()).includes('@音频2'))
    await button(page, '管理音频 1').click()
    await button(page, '再次引用').click()
    await chips.nth(2).waitFor()
    const node = store.getSnapshot().nodes.find(n => n.kind === 'video')
    const edges = store.getIncomingEdges(node.id)
    assert.equal(edges.length, 3)
    assert.ok(edges.every(e => e.role === 'reference_audio'))
    assert.equal(edges[0].source, edges[2].source)
    assert.notEqual(edges[0].id, edges[2].id)
    const prompt = '依次按 @音频1 @音频2 @音频3 节奏跳舞'
    await text.fill(prompt)
    studio.setChatResponse('先按 @音频2 再按 @音频1 @音频3 跳舞。')
    await page.locator('.enhance-pill').click()
    await page.getByText('润色结果打乱了音频引用顺序，已保留原提示词').waitFor()
    assert.equal(await text.inputValue(), prompt)
    const polished = prompt + '，背景有舞台灯光变换。'
    studio.setChatResponse(polished)
    await page.locator('.enhance-pill').click()
    await until(async () => await text.inputValue() === polished)
    assert.doesNotMatch(JSON.stringify(calls.chats.at(-1)), /data:audio|节拍\.wav|伴奏\.mp3|reference_audio/)
    await button(page, '还原').click()
    assert.equal(await text.inputValue(), prompt)
    await button(page, '管理音频 2').click()
    await button(page, '前移').click()
    await button(page, '关闭音频详情').click()
    assert.equal(await text.inputValue(), '依次按 @音频2 @音频1 @音频3 节奏跳舞')
    await screenshot('audio-ordered')
    await page.locator('.dock-container').screenshot({ path: join(root, 'audio-dock.png') })
    noNewVideos()
    const before = calls.videos.length
    await submit.click()
    await until(() => calls.videos.length > before)
    const body = calls.videos.at(-1)
    assert.equal(body.prompt, '依次按 音频2 音频1 音频3 节奏跳舞')
    assert.equal(body.reference_audio.length, 3)
    for (const [i, fixture] of [mp3, wav, wav].entries()) {
      const data = body.reference_audio[i]
      assert.ok(data.startsWith('data:audio/'))
      assert.ok(Buffer.from(data.split(',')[1], 'base64').equals(fixture.buffer))
    }
    await until(() => store.getNode(node.id).status === 'completed')
    const saved = store.getNode(node.id)
    assert.ok(!('reference_audio' in saved.params))
    assert.ok(!('reference_audio' in (saved.submittedParams ?? {})))
    assert.doesNotMatch(JSON.stringify(saved), /data:audio/)
  })

  await scenario('AUD-10/15 Wan 纯音频空词禁用、已知时长和未知时长分开计算', {
    modelId: wan,
    card: { params: { _audioSlots: [
      { slotId: 'first', kind: 'url', url: clip(1), durationMs: 10000 },
      existing, { slotId: 'last', kind: 'url', url: clip(3), durationMs: 5001 },
    ] } },
  }, async ({ page, warn, text, submit, noNewVideos }) => {
    assert.match(await warn.innerText(), /累计时长/)
    await button(page, '移除音频 3').click()
    assert.ok(await warn.isHidden())
    await text.fill('')
    assert.ok(await submit.isDisabled())
    assert.ok(await page.locator('.enhance-pill').isDisabled())
    await text.fill('根据节奏切换镜头')
    assert.ok(await submit.isEnabled())
    noNewVideos()
  })

  await scenario('AUD-06/13/14 视频、图、已连音频和未连音频混排，独立重排', {
    card: { params: { reference_audio: clip(1) }, prompt: '按 @音频1 伴奏，使用 @图1 与 @视频2。' },
    async seed(page) {
      const picture = await studio.seedImage('sun', { x: -560, y: 0 })
      await seedPreviews(page, studio, [picture.filePath])
      await store.connectEdge({ source: picture.id, target, role: 'first_frame' })
      await store.connectEdge({ source: 'video-preview', target, role: 'input_reference' })
    },
  }, async ({ page, warn, text, chips, submit, noNewVideos, screenshot, select }) => {
    assert.match(await warn.innerText(), /首帧|首尾帧/)
    await button(warn, '全部转为参考图').click()
    await warn.waitFor({ state: 'hidden' })
    assert.match(await chips.first().innerText(), /sound-1.wav/)
    assert.equal(await text.inputValue(), '按 @音频1 伴奏，使用 @图1 与 @视频2。')
    await page.locator('.studio-root > input[type=file]').setInputFiles(wav)
    await page.locator('.audio-card-body').waitFor()
    await text.press('End')
    await text.press('@')
    const tokens = page.locator('.mention-token-tag')
    await tokens.nth(3).waitFor()
    assert.deepEqual(await tokens.allTextContents(), ['@图1', '@视频2', '@音频1', '@音频2'])
    await page.locator('.mention-item').filter({ hasText: wav.name }).click()
    await chips.nth(1).waitFor()
    await until(async () => (await text.inputValue()).trim().endsWith('@音频2'))
    await text.fill('@图1 @视频2 @音频1 @音频2 混合示例')
    await button(page, '管理音频 1').click()
    await button(page, '后移').click()
    await button(page, '关闭音频详情').click()
    const reordered = '@图1 @视频2 @音频2 @音频1 混合示例'
    assert.equal(await text.inputValue(), reordered)
    await until(() => store.getNode(target).prompt === reordered)
    assert.equal(store.getNode(target).params._audioSlots[0].kind, 'wired')
    await page.reload()
    await select()
    await chips.nth(1).waitFor()
    assert.equal(await text.inputValue(), reordered)
    assert.match(await chips.first().innerText(), /节拍/)
    assert.ok(await submit.isEnabled())
    await screenshot('audio-mixed')
    await button(page, '移除音频 1').click()
    await until(() => store.getIncomingEdges(target).length === 2)
    assert.equal(await text.inputValue(), '@图1 @视频2 @音频1 混合示例')
    assert.equal(store.getNode(target).params._audioSlots[0].url, clip(1))
    assert.equal(store.getSnapshot().nodes.filter(n => n.kind === 'audio').length, 1)
    noNewVideos()
  })

  await scenario('AUD-08/13 多行输入删除与连线交错的第一段，保留其他段的次序', {
    card: { params: { reference_audio: clip(1) } },
  }, async ({ page, text, chips, adv, manual, close, noNewVideos }) => {
    await page.locator('.dock-container input[type=file]').setInputFiles(wav)
    await chips.nth(1).waitFor()
    await adv.click()
    await manual.fill([clip(1), clip(3)].join('\n'))
    await close()
    await chips.nth(2).waitFor()
    assert.match(await chips.nth(1).innerText(), /节拍/)
    await text.fill('按 @音频2 @音频3 的节拍')
    await adv.click()
    await manual.fill(clip(3))
    await close()
    assert.match(await chips.first().innerText(), /节拍/)
    assert.match(await chips.nth(1).innerText(), /sound-3.wav/)
    assert.equal(await text.inputValue(), '按 @音频1 @音频2 的节拍')
    noNewVideos()
  })

  await verifyAudioBranches({ scenario, store, calls, button, until, happy, clip })
  await verifyAudioUx({ scenario, studio, button, clip, wav, max })
} finally {
  await browser?.close()
  server.close()
  studio.close()
}
