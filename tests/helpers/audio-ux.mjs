import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { until } from './polish-mock.mjs'

export async function verifyAudioUx({ scenario, studio, button, clip, wav, max }) {
  const { store, calls } = studio
  await scenario('AUD-UX-01/04 音频入口、选中反馈、模式提示与退出恢复草稿', {},
    async ({ page, model, text, chips, screenshot, noNewVideos }) => {
      await button(page, '上传本地素材').hover()
      await page.getByText(/图片、视频或音频（MP3 \/ WAV）/).waitFor()
      await page.locator('.react-flow__pane').click({ button: 'right', position: { x: 450, y: 160 } })
      const picker = page.waitForEvent('filechooser')
      await button(page, '上传本地图片 / 视频 / 音频').click()
      await (await picker).setFiles(wav)
      const card = page.locator('.audio-card-body')
      await card.waitFor()
      assert.match(await page.locator('.wire-handle-out').getAttribute('title'), /用此音频新建视频卡/)
      await text.fill('独立视频草稿')
      await card.getByText(wav.name).click()
      const status = page.locator('.dock-asset-status')
      assert.match(await status.innerText(), /仅选中，尚未引用.*用 \+ 或 @ 添加/)
      assert.ok(await page.locator('.dock-target-thumb svg[class*="music"]').isVisible())
      await page.locator('.dock-target-thumb').click()
      assert.equal(await text.inputValue(), '独立视频草稿')
      await model.selectOption(max)
      assert.match(await status.innerText(), /当前模型不支持参考音频/)
      await button(page.locator('.mode-tabs'), '生图').click()
      assert.match(await status.innerText(), /切换到生视频后可引用/)
      await text.fill('独立图片草稿')
      await screenshot('audio-selected')
      await button(page, '退出选中').click()
      assert.ok(await status.isHidden())
      assert.equal(await text.inputValue(), '独立图片草稿')
      await button(page.locator('.mode-tabs'), '生视频').click()
      assert.equal(await text.inputValue(), '独立视频草稿')
      assert.equal(await chips.count(), 0)
      assert.equal(store.getSnapshot().edges.length, 0)
      noNewVideos()
    })

  const local = join(studio.workspace, '节奏样本.wav')
  await writeFile(local, wav.buffer)
  await scenario('AUD-UX-01 从视频创作卡切到音频素材，试听不切换目标、单击不串词', {
    card: { prompt: '仅属于原视频卡的提示词' },
    async seed() {
      await store.upsertNode({
        id: 'sample', source: 'upload', kind: 'audio', status: 'completed', prompt: wav.name,
        model: 'local-upload', filePaths: [local], selectedIndex: 0, position: { x: -500, y: 0 }, params: {}, createdAt: Date.now(),
      })
    },
  }, async ({ page, text, chips, noNewVideos }) => {
    const audio = page.locator('.audio-card-body')
    await audio.locator('.audio-play').click()
    await until(() => audio.locator('audio').evaluate(a => !a.paused && a.currentTime > 0))
    assert.equal(await text.inputValue(), '仅属于原视频卡的提示词')
    await audio.getByText(wav.name).click()
    await page.locator('.dock-asset-status').waitFor()
    assert.equal(await text.inputValue(), '')
    assert.equal(await chips.count(), 0)
    await text.fill('仅属于独立草稿')
    await page.locator('.react-flow__node[data-id="target"] .card-prompt').click()
    assert.equal(await text.inputValue(), '仅属于原视频卡的提示词')
    await button(page, '退出选中').click()
    assert.equal(await text.inputValue(), '仅属于独立草稿')
    assert.equal(store.getSnapshot().edges.length, 0)
    noNewVideos()
  })

  const localRequests = []
  await scenario('AUD-UX-02 未连线本地音频按需加载、拖动续播与收起释放', {
    card: { params: { reference_audio: local } },
    async seed(page) {
      page.on('request', request => {
        const url = new URL(request.url())
        if (url.pathname === '/api/lyrouter-media/files' && url.searchParams.get('path') === local) {
          localRequests.push(request.resourceType())
        }
      })
      await page.addInitScript(() => {
        const revoke = URL.revokeObjectURL.bind(URL)
        window.revokedAudioUrls = []
        URL.revokeObjectURL = url => {
          window.revokedAudioUrls.push(url)
          revoke(url)
        }
      })
    },
  }, async ({ page, chips, noNewVideos, screenshot }) => {
    const name = button(chips, '管理音频 1')
    assert.match(await name.getAttribute('title'), /点击展开音频详情/)
    assert.ok(await name.locator('svg').isVisible())
    await name.click()
    assert.equal(await name.getAttribute('aria-expanded'), 'true')
    const details = page.locator('.audio-controls')
    const slider = details.getByRole('slider')
    const audio = details.locator('audio')
    const play = details.locator('.audio-play')
    assert.ok(await slider.isDisabled())
    assert.equal(await audio.getAttribute('src'), null)
    assert.deepEqual(localRequests, [])
    await play.click()
    await until(() => slider.isEnabled())
    await until(() => audio.evaluate(a => !a.paused && a.seekable.length && a.seekable.end(0) > 2.4))
    const objectUrl = await audio.evaluate(a => a.currentSrc)
    assert.match(objectUrl, /^blob:/)
    await play.click()
    const box = await slider.boundingBox()
    await page.mouse.move(box.x + 8, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width * .7, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    // Harness may accept the slider input but snap back to zero on seek completion.
    await until(() => audio.evaluate(a => a.paused && !a.seeking && a.currentTime > 1.8 && a.currentTime < 2.4))
    assert.equal(await details.locator('.audio-time').innerText(), '0:02 / 0:03')
    await screenshot('audio-detail')
    await play.click()
    await until(() => audio.evaluate(a => !a.paused && a.currentTime > 2))
    assert.equal(await audio.evaluate(a => a.currentSrc), objectUrl)
    assert.deepEqual(localRequests, ['fetch'])
    await slider.press('Escape')
    await details.waitFor({ state: 'hidden' })
    await until(() => page.evaluate(url => window.revokedAudioUrls.includes(url), objectUrl))
    assert.equal(await name.getAttribute('aria-expanded'), 'false')
    assert.equal(store.getSnapshot().edges.length, 0)
    noNewVideos()
  })

  await scenario('AUD-UX-02/03 JSON 外链按需试听、播放器互斥、原文保留及合法补标', {},
    async ({ page, text, adv, close, chips, noNewVideos }) => {
      let requests = 0
      await page.route(clip(1), route => {
        requests++
        const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '')
        if (range) {
          const start = Number(range[1])
          const end = Math.min(Number(range[2] || Infinity), wav.buffer.length - 1)
          return route.fulfill({
            status: 206, contentType: wav.mimeType, body: wav.buffer.subarray(start, end + 1),
            headers: { 'Accept-Ranges': 'bytes', 'Content-Range': 'bytes ' + start + '-' + end + '/' + wav.buffer.length },
          })
        }
        return route.fulfill({ contentType: wav.mimeType, body: wav.buffer })
      })
      await adv.click()
      const field = page.locator('#extra-params-json')
      const json = JSON.stringify({ reference_audio: [clip(1)] }, null, 2)
      await field.fill(json)
      await close()
      await button(page, '管理音频 1').click()
      const details = page.locator('.audio-controls')
      await details.getByRole('slider').waitFor()
      assert.equal(await page.locator('audio[src]').count(), 0)
      assert.equal(requests, 0)
      await details.locator('.audio-play').click()
      await until(() => details.getByRole('slider').isEnabled())
      assert.ok(requests > 0)
      assert.equal(await details.locator('audio').evaluate(a => a.currentSrc), clip(1))
      await chips.locator('.audio-play').click()
      await until(() => chips.locator('audio').evaluate(a => !a.paused && a.currentTime > 0))
      assert.ok(await details.locator('audio').evaluate(a => a.paused))
      await chips.locator('.audio-play').click()
      await details.getByRole('slider').press('End')
      await until(() => details.locator('audio').evaluate(a => a.paused && a.currentTime === a.duration))
      await button(details, '编辑扩展 JSON').click()
      await until(() => field.evaluate(el => document.activeElement === el))
      assert.equal(await field.inputValue(), json)
      await close()
      await text.fill('鼓手在霓虹舞台演奏')
      const expanded = '鼓手按 @音频1 的节奏在霓虹舞台上演奏。'
      studio.setChatResponse(expanded)
      await page.locator('.enhance-pill').click()
      await until(async () => await text.inputValue() === expanded)
      assert.doesNotMatch(JSON.stringify(calls.chats.at(-1)), /assets\.example|reference_audio|data:audio/)
      noNewVideos()
    })

  await scenario('AUD-UX-03 同段合并允许还原，丢标、越界保留原词', {
    card: { params: { reference_audio: clip(1) }, prompt: '按 @音频1 铺垫，按 @音频1 收束' },
  }, async ({ page, text, noNewVideos }) => {
    const original = await text.inputValue()
    const simplified = '采用 @音频1 贯穿全片，尾声自然淡出。'
    const polish = page.locator('.enhance-pill')
    studio.setChatResponse(simplified)
    await polish.click()
    await until(async () => await text.inputValue() === simplified)
    await button(page, '还原').click()
    assert.equal(await text.inputValue(), original)
    for (const [response, warning] of [
      ['尾声自然淡出。', '遗漏了音频引用'],
      ['按 @音频1 和 @音频2 交替演奏。', '包含无效的音频编号'],
    ]) {
      studio.setChatResponse(response)
      await polish.click()
      await page.getByText('润色结果' + warning + '，已保留原提示词').waitFor()
      assert.equal(await text.inputValue(), original)
    }
    noNewVideos()
  })

  await scenario('AUD-UX-05 多段逐行移除、计数更新和一键清空', {
    modelId: max, card: { params: { reference_audio: [clip(1), clip(2), clip(3)] } },
  }, async ({ page, manage, chips, screenshot, noNewVideos }) => {
    await manage.click()
    assert.ok(await button(page, '清空全部（3 段）').isVisible())
    const remove = button(page, '移除第 2 段音频')
    assert.equal(await remove.innerText(), '移除')
    await remove.click()
    assert.deepEqual(await chips.locator('.audio-details').allTextContents(), ['sound-1.wav', 'sound-3.wav'])
    await screenshot('audio-clear')
    await button(page, '清空全部（2 段）').click()
    await chips.first().waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.audio-field-row').count(), 0)
    noNewVideos()
  })
}
