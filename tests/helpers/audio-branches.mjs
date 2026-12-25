import assert from 'node:assert/strict'

export async function verifyAudioBranches({ scenario, store, calls, button, until, happy, clip }) {
  const sound = n => ({ kind: 'url', url: clip(n), slotId: 'voice_' + n })
  const move = async (page, n, direction) => {
    await button(page, '管理音频 ' + n).click()
    await button(page, direction).click()
    await button(page, '关闭音频详情').click()
  }

  await scenario('AUD-08/13 JSON 独立音频按出现次数重排，输入中断不吞标记', {},
    async ({ page, text, adv, chips, noNewVideos }) => {
      await adv.click()
      const field = page.locator('#extra-params-json')
      const json = list => JSON.stringify({ reference_audio: list.map(clip) })
      await field.fill(json([1, 2, 1]))
      assert.equal(await chips.count(), 3)
      await text.fill('镜头 @图1 按 @音频1 @音频2 @音频3 切换')
      await field.fill('{"reference_audio":[')
      assert.equal(await text.inputValue(), '镜头 @图1 按 @音频1 @音频2 @音频3 切换')
      await field.fill(json([1, 1, 2]))
      assert.equal(await text.inputValue(), '镜头 @图1 按 @音频1 @音频3 @音频2 切换')
      await field.fill(json([2]))
      assert.equal(await text.inputValue(), '镜头 @图1 按 @音频1 切换')
      noNewVideos()
    })

  await scenario('AUD-16 运行卡还原后重锁，改变顺序才允许开分支，旧卡不变', {
    modelId: happy, card: { status: 'running', prompt: '落日节奏', params: { _audioSlots: [sound(1), sound(2)] } },
  }, async ({ page, text, submit, noNewVideos, adv, manual, close, screenshot }) => {
    const checkLock = async locked => {
      await until(async () => await submit.isDisabled() === locked)
      assert.match(await submit.innerText(), locked ? /生成中/ : /并行生成/)
    }
    await checkLock(true)
    await adv.click()
    await manual.fill([clip(3), clip(2)].join('\n'))
    await checkLock(false)
    await manual.fill([clip(1), clip(2)].join('\n'))
    await checkLock(true)
    await close()
    await move(page, 2, '前移')
    await checkLock(false)
    await move(page, 1, '后移')
    await checkLock(true)
    await button(page, '移除音频 2').click()
    await checkLock(false)
    await adv.click()
    await manual.fill([clip(1), clip(2)].join('\n'))
    await close()
    await checkLock(true)
    for (const key of ['Control+Enter', 'Meta+Enter']) await text.press(key)
    await page.waitForTimeout(230)
    noNewVideos()
    assert.equal(store.getSnapshot().nodes.length, 1)
    await move(page, 1, '后移')
    await checkLock(false)
    await screenshot('audio-parallel')
    const before = calls.videos.length
    await submit.click()
    await until(() => store.getSnapshot().nodes.some(n => n.id !== 'target' && n.status === 'completed'))
    assert.equal(calls.videos.length, before + 1)
    assert.deepEqual(calls.videos.at(-1).reference_audio, [clip(2), clip(1)])
    assert.deepEqual(store.getNode('target').params._audioSlots.map(s => s.url), [clip(1), clip(2)])
    assert.equal(store.getNode('target').status, 'running')
  })

  await scenario('AUD-14 完成卡生成新版本后保留音频标记，下一版可继续调整顺序', {
    card: { status: 'completed', prompt: '先听 @音频1 再听 @音频2', params: { _audioSlots: [sound(1), sound(2)] } },
  }, async ({ page, text, submit, noNewVideos, screenshot }) => {
    const before = calls.videos.length
    await move(page, 2, '前移')
    assert.equal(await text.inputValue(), '先听 @音频2 再听 @音频1')
    noNewVideos()
    await submit.click()
    await until(() => store.getSnapshot().nodes.some(n => n.id !== 'target' && n.status === 'completed'))
    assert.equal(calls.videos.length, before + 1)
    const wire = calls.videos.at(-1)
    assert.equal(wire.prompt, '先听 音频2 再听 音频1')
    assert.deepEqual(wire.reference_audio, [clip(2), clip(1)])
    assert.equal(await text.inputValue(), '先听 @音频2 再听 @音频1')
    await button(page, '移除音频 1').click()
    assert.equal(await text.inputValue(), '先听 @音频1 再听 ')
    assert.equal(store.getNode('target').prompt, '先听 @音频1 再听 @音频2')
    await screenshot('audio-branch')
  })
}
