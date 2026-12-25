import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Readable } from 'node:stream'
import { readFile } from 'node:fs/promises'
import { LYROUTER_PLUGIN_VERSION, LyRouterClient, parseEnhancedPromptResponse, PRESET_LABELS } from '../dist/client.js'
import { createGenerateImageTool } from '../dist/tools/generate-image.js'
import { createEditImageTool } from '../dist/tools/edit-image.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { DEFAULT_CONFIG } from '../dist/config.js'
import { ENHANCEMENT_MAX_TOKENS, IncompleteEnhancementError, readEnhancementContent } from '../dist/prompt-enhance.js'
import { makeMockStudio, enhanced, png, until } from './helpers/polish-mock.mjs'

async function request(studio, method, path, payload) {
  const req = Readable.from(payload ? [Buffer.from(JSON.stringify(payload))] : [])
  Object.assign(req, { method, url: '/api/lyrouter-media' + path, headers: { 'content-type': 'application/json' } })
  let status
  let body = ''
  const res = {
    writeHead(code) { status = code },
    end(chunk) { if (chunk) body += chunk },
  }
  await studio.handler(req, res)
  assert.ok(status < 300, `${status}: ${body}`)
  return JSON.parse(body)
}

test('enhance endpoint forwards recipe and model context; cleans labels, preserves visual tags and retries text-only', async () => {
  const studio = await makeMockStudio()
  try {
    const payload = {
      prompt: '杭州微缩景观 @图1 @图2', mode: 'video', preset: 'auto',
      targetModel: 'bytedance/doubao-seedance-2.5-flash',
      aspectRatio: '9:16', size: '720P', transparentBackground: true, generateAudio: true,
      referenceDescriptors: [
        { tag: '@图1', roleLabel: '首帧', dataUri: 'data:image/png;base64,' + png.toString('base64') },
        { tag: '@图2', roleLabel: '尾帧', dataUri: 'data:image/png;base64,' + png.toString('base64') },
      ],
    }
    studio.setChatResponse(`\`\`\`text\n[意图:微缩城市立体剖面]\n${enhanced} @图1 到 @图2\n\`\`\``)
    const result = await request(studio, 'POST', '/prompt/enhance', payload)
    assert.equal(result.intentLabel, '微缩城市立体剖面')
    assert.equal(result.enhancedPrompt, enhanced + ' @图1 到 @图2')
    assert.equal(result.usedVision, true)
    const messages = studio.calls.chats.at(-1).messages
    for (const value of [payload.targetModel, '9:16', '720P', 'transparentBackground=true', 'generateAudio=true', '拟音音效', '90°垂直俯拍']) {
      assert.ok(messages[0].content.includes(value), value)
    }
    assert.deepEqual(messages[1].content.filter(p => p.type === 'image_url').map(p => p.image_url.url),
      payload.referenceDescriptors.map(r => r.dataUri))
    assert.match(messages[1].content[0].text, /@图1 · 首帧/)
    assert.match(messages[1].content[2].text, /@图2 · 尾帧/)

    studio.rejectVision(true)
    studio.setChatResponse('润色后提示词：“纯净画面”')
    const fallback = await request(studio, 'POST', '/prompt/enhance', { ...payload, preset:'surgical_edit' })
    assert.equal(fallback.usedVision, false)
    assert.equal(fallback.intentLabel, PRESET_LABELS.surgical_edit)
    assert.ok(fallback.enhancedPrompt.includes('@图1 @图2'))
    assert.match(studio.calls.chats.at(-1).messages[1].content, /@图1 · 首帧/)
    assert.equal(parseEnhancedPromptResponse('独立提示词').intentLabel, undefined)
    assert.equal(parseEnhancedPromptResponse('独立提示词').enhancedPrompt, '独立提示词')
    assert.deepEqual(parseEnhancedPromptResponse('  [风格：商业广告海报]\n润色后提示词：“主标题「咖啡」”'), {
      enhancedPrompt: '主标题「咖啡」', intentLabel: '商业广告海报',
    })
    for (const preset of Object.keys(PRESET_LABELS)) {
      const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'sk-test-offline-only', apiKeyRef:'test' }, studio.config)
      const res = await client.enhancePrompt({ draftPrompt:' test ', mode:'image', preset })
      assert.equal(res.intentLabel, preset === 'auto' ? undefined : PRESET_LABELS[preset])
    }
  } finally { studio.close() }
})

test('AI 润色达到长度上限时拒绝残缺正文，不向模型自动重发', async () => {
  const studio = await makeMockStudio()
  try {
    const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'sk-test-offline-only' }, studio.config)
    const args = { draftPrompt:'给 @图1 加一个圣诞老人', mode:'edit', referenceImages:['data:image/png;base64,' + png.toString('base64')] }
    for (const reason of ['length', 'MAX_TOKENS', 'max_output_tokens']) {
      const before = studio.calls.chats.length
      studio.setChatResponse('[意图:局部改图]\n红白绒袍、白胡须、黑靴，侧', reason)
      await assert.rejects(client.enhancePrompt(args), IncompleteEnhancementError)
      assert.equal(studio.calls.chats.length, before + 1)
      const sent = studio.calls.chats.at(-1)
      assert.equal(sent.max_tokens, ENHANCEMENT_MAX_TOKENS)
      assert.ok(sent.max_tokens > 400)
      assert.ok(Array.isArray(sent.messages[1].content))
    }
    const full = '保留 @图1 中的圣诞树和原有文字。' + '松枝上点缀金色铃铛，'.repeat(50) + '侧身面向镜头'
    studio.setChatResponse('[意图:节日海报]\n' + full, 'stop')
    assert.equal((await client.enhancePrompt(args)).enhancedPrompt, full)
    assert.deepEqual(studio.calls.blocked, [])
  } finally { studio.close() }
})

test('兼容缺少结束标记的润色回复，不按标点或正文长度猜测截断', () => {
  const choice = { message:{ content:'柔和侧光，暖色调' } }
  const usage = { completion_tokens:ENHANCEMENT_MAX_TOKENS }
  assert.equal(readEnhancementContent({ choices:[choice] }), choice.message.content)
  assert.equal(readEnhancementContent({ choices:[{ ...choice, finish_reason:'stop' }], usage }), choice.message.content)
  assert.throws(() => readEnhancementContent({ choices:[choice], usage }), IncompleteEnhancementError)
  assert.throws(() => readEnhancementContent({ choices:[choice], stop_reason:'max_tokens' }), IncompleteEnhancementError)
  assert.throws(() => readEnhancementContent({ choices:[{ ...choice, finish_reason:'content_filter' }] }), IncompleteEnhancementError)
})

test('real canvas route emits queued/rendering/42/downloading, clears stage at completion and retry', async () => {
  const studio = await makeMockStudio()
  const events = []
  const unsub = studio.store.subscribe(ev => { if (ev.type === 'node:upsert') events.push(ev.node) })
  try {
    const { node } = await request(studio, 'POST', '/tasks/video', { prompt: '测试电影', model: 'qwen/happywan' })
    assert.equal(node.taskStage, 'submitting')
    await until(() => studio.store.getNode(node.id)?.status === 'completed')
    const states = events.filter(n => n.id === node.id)
    for (const stage of ['queued','rendering','downloading']) assert.ok(states.some(n => n.taskStage === stage))
    assert.ok(states.some(n => n.taskStage === 'queued' && n.progress === undefined))
    assert.ok(states.some(n => n.taskStage === 'rendering' && n.progress === undefined))
    assert.ok(states.some(n => n.taskStage === 'rendering' && n.progress === 42))
    assert.ok(states.every(n => n.progress !== 0))
    assert.equal(studio.store.getNode(node.id).taskStage, undefined)

    studio.rejectDownload(true)
    const { node: failed } = await request(studio, 'POST', '/tasks/video', { prompt:'下载失败后重试', model:'qwen/happywan' })
    await until(() => studio.store.getNode(failed.id)?.status === 'failed')
    assert.equal(studio.store.getNode(failed.id).errorCode, 'VIDEO_DOWNLOAD_FAILED')
    assert.equal(studio.store.getNode(failed.id).taskStage, undefined)
    studio.rejectDownload(false)
    const previousCount = studio.calls.videos.length
    await request(studio, 'POST', `/nodes/${failed.id}/retry-download`, {})
    await until(() => studio.store.getNode(failed.id)?.status === 'completed')
    assert.equal(studio.calls.videos.length, previousCount)
    assert.equal(studio.store.getNode(failed.id).taskStage, undefined)
    assert.ok(events.some(n => n.id === failed.id && n.taskStage === 'downloading'))
  } finally { unsub(); studio.close() }
})

test('package version, runtime dependency and runtime file whitelist remain bounded', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const build = JSON.parse(await readFile(new URL('../dist/plugin-version.json', import.meta.url), 'utf8'))
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(build.version, pkg.version)
  assert.equal(LYROUTER_PLUGIN_VERSION, pkg.version)
  assert.equal(changelog.match(/^## (\d+\.\d+\.\d+)\b/m)?.[1], pkg.version)
  assert.doesNotMatch(changelog, /\]\((?:\.\/)?docs\//, 'The npm tarball ships documentation under dist/docs')
  assert.deepEqual(pkg.dependencies, { yaml: '^2.7.0' })
  assert.deepEqual(pkg.files.sort(), ['dist','cordis.patch.yml','README.md','CHANGELOG.md','LICENSE'].sort())
  for (const file of ['THIRD_PARTY_NOTICES.md','PRIVACY.md','docs/installation.md','docs/tools.md','docs/image-host.md']) {
    assert.deepEqual(await readFile(new URL('../dist/' + file, import.meta.url)),
      await readFile(new URL('../' + file, import.meta.url)), file)
  }
})

test('all three creative Agent tools preserve the confirmation policy and define the example and prompt policies', () => {
  const ctx = { get() { return undefined } }
  for (const factory of [createGenerateImageTool, createEditImageTool, createGenerateVideoTool]) {
    const { description } = factory(ctx, DEFAULT_CONFIG)
    for (const policy of ['User Confirmation Policy', 'Dialog Etiquette', 'Try-Example Fast Path', 'Prompt Crafting Policy']) {
      assert.ok(description.includes('[' + policy + ']'))
    }
    assert.match(description, /explicitly requests actual generation or editing/)
    assert.match(description, /still follow the User Confirmation Policy/)
    assert.match(description, /disable_prompt_enhanced/)
    assert.match(description, /COMPLETE list/)
  }
})
