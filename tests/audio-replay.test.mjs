import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { audioDurationError } from '../dist/audio-references.js'
import { remainingExtraJson } from '../dist/canvas-dimensions.js'
import { CanvasStore } from '../dist/canvas-store.js'
import { safeDraftSettings } from '../dist/draft-storage.js'
import { createStudioRequestHandler } from '../dist/server/routes.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { wavFixture } from './helpers/audio-fixtures.mjs'
import { makeMockStudio, png, until } from './helpers/polish-mock.mjs'

const task = { model: 'sandai/magi-2', prompt: '海边日出' }
const url = 'https://assets.example.invalid/ambient.wav'
const signed = 'https://storage.lyrouter.com/ready/media.wav?X-Amz-Signature=private-audio-marker'
const bytes = wavFixture(3000, 440)
const inline = 'data:audio/wav;base64,' + bytes.toString('base64')
const sha = data => createHash('sha256').update(data).digest('hex')
const aged = {
  kind: 'video', status: 'completed', source: 'agent', createdAt: 1, position: { x: 0, y: 0 }, ...task,
}

async function setup(t, nodes = []) {
  const s = await makeMockStudio({ persistedBoard: { nodes }, pollMs: 1, downloadDelay: 1 })
  const { root, workspace, store, calls, config } = s
  const board = join(root, 'dsh', 'lyrouter-board.json')
  const other = join(root, 'workspace-b')
  await mkdir(other)
  t.after(async () => {
    s.close()
    await rm(root, { recursive: true, force: true })
    assert.deepEqual(calls.blocked, [])
  })
  const ctx = { get(name) {
    if (name === 'credentials') return { resolve: async () => ({ value: 'sk-test-offline-only' }) }
    if (name === 'workingDirectory') return {
      defaultDirectory: workspace, ensure: async () => workspace, get: session => session.header.cwd,
    }
    if (name === 'sessions') return { get: id => ({ header: { cwd: id === 'session-b' ? other : workspace } }) }
  } }
  const generate = createGenerateVideoTool(ctx, config, store)
  const chat = async params => {
    const result = await generate.execute({ ...task, wait: true, ...params }, {
      agent: {}, signal: new AbortController().signal,
    })
    const node = store.findNodeByTaskId(result.taskId)
    assert.equal(node?.status, 'completed', node?.error)
    return node
  }
  // Re-open the actual global snapshot so a test cannot accidentally reuse an
  // in-memory audio buffer, a previous session's directory or an old handler.
  let current = store
  let handler = s.handler
  let session = 'session-a'
  const reopen = async () => {
    current = new CanvasStore(workspace, config.outputDir, { globalBoardPath: board })
    await current.ensureLoaded()
    handler = createStudioRequestHandler(ctx, config, current)
    session = 'session-b'
    return current
  }
  async function post(path, payload = {}, expected = 202) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
      method: 'POST', url: '/api/lyrouter-media' + path,
      headers: { 'content-type': 'application/json', 'x-lyrouter-session': session },
    })
    let status, body
    await handler(req, { writeHead(code) { status = code }, end(data) { body = JSON.parse(String(data)) } })
    assert.equal(status, expected, body?.error)
    if (status !== 202) return body
    const result = await until(() => {
      const node = current.getNode(body.node.id)
      return node && ['completed', 'failed'].includes(node.status) && !current.hasActiveTask(node.id) && node
    })
    // A completed card is visible in memory before its final write finishes.
    await new CanvasStore(workspace, config.outputDir, { globalBoardPath: board }).ensureLoaded()
    return result
  }
  const run = (id, params, expected) => post('/nodes/' + id + '/run', params, expected)
  const disk = async (id, suffix = '') => {
    const text = await readFile(board + suffix, 'utf8')
    assert.equal(/data:audio|private-audio-marker|storage\.lyrouter\.com|X-Amz-Signature/.test(text), false)
    const node = JSON.parse(text).nodes.find(n => n.id === id)
    assert.ok(node)
    assert.equal(Object.hasOwn(node.params, 'reference_audio'), false)
    return node.params._audioSlots
  }
  return { ...s, other, chat, reopen, post, run, disk }
}

test('AUD-01 全局画布跨会话重试沿用聊天时的源音频和指纹，不误用另一工作区的同名文件', async t => {
  const s = await setup(t)
  const first = join(s.workspace, 'same.wav')
  const other = join(s.other, 'same.wav')
  await writeFile(first, bytes)
  await writeFile(other, wavFixture(3000, 880))
  const node = await s.chat({ referenceAudioPath: 'same.wav' })
  const [slot] = await s.disk(node.id)
  assert.equal(slot.kind, 'local')
  assert.equal(slot.path, first)
  assert.equal(slot.sha256, sha(bytes))
  await s.reopen()
  const replay = await s.run(node.id, { params: { seconds: 5 } })
  assert.equal(replay.status, 'completed', replay.error)
  assert.equal(replay.fileWorkspaceDir, s.other)
  assert.equal(s.calls.videos.length, 2)
  for (const wire of s.calls.videos) {
    assert.equal(sha(Buffer.from(wire.reference_audio.split(',')[1], 'base64')), sha(bytes))
    assert.equal(wire._audioSlots, undefined)
  }
  assert.equal((await s.disk(node.id))[0].path, first)
})

test('AUD-02 原件缺失、同路径内容被替换和无来源的旧相对路径均阻止新任务', async t => {
  const s = await setup(t, [{ ...aged, id: 'old', params: { reference_audio: 'same.wav' } }])
  const path = join(s.workspace, 'same.wav')
  await writeFile(path, bytes)
  await writeFile(join(s.other, 'same.wav'), wavFixture(3000, 660))
  const { id } = await s.post('/tasks/video', { ...task, referenceAudioPath: 'same.wav' })
  assert.equal((await s.disk(id))[0].sha256, sha(bytes))
  await s.reopen()
  for (const action of ['replace', 'remove', 'legacy']) {
    if (action === 'replace') await writeFile(path, wavFixture(3000, 220))
    if (action === 'remove') await unlink(path)
    const failure = await s.run(action === 'legacy' ? 'old' : id)
    assert.equal(failure.status, 'failed')
    assert.match(failure.error, /音频\s*1/)
    assert.equal(s.calls.videos.length, 1)
  }
})

test('AUD-03 聊天和画布首次可提交内联音频及签名链接，持久化后原有顺序和缺失位置不变', async t => {
  const s = await setup(t)
  const paths = [inline, url, signed]
  const chat = await s.chat({ referenceAudioPaths: paths })
  const canvas = await s.post('/tasks/video', { ...task, extraParams: { reference_audio: paths } })
  assert.equal(canvas.status, 'completed', canvas.error)
  assert.equal(s.calls.videos.length, 2)
  for (const wire of s.calls.videos) {
    assert.equal(JSON.stringify(wire.reference_audio) === JSON.stringify(paths), true)
  }
  for (const id of [chat.id, canvas.id]) {
    const saved = await s.disk(id)
    assert.deepEqual(saved.map(slot => slot.kind), ['missing', 'url', 'missing'])
    assert.equal(saved[1].url, url)
    assert.equal(new Set(saved.map(slot => slot.slotId)).size, 3)
  }
  await s.disk(chat.id, '.bak')
  const store = await s.reopen()
  for (const id of [chat.id, canvas.id]) {
    assert.deepEqual(store.getNode(id).params._audioSlots, await s.disk(id))
    const failure = await s.run(id)
    assert.equal(failure.status, 'failed')
    assert.match(failure.error, /音频\s*1/)
    assert.equal(s.calls.videos.length, 2)
  }
  const slots = await s.disk(canvas.id)
  const replacements = ['https://assets.example.invalid/1.wav', url, 'https://assets.example.invalid/3.wav']
  const replaced = slots.map(({ slotId }, i) => ({ kind: 'url', slotId, url: replacements[i] }))
  const retry = await s.run(canvas.id, { params: { _audioSlots: replaced } })
  assert.equal(retry.status, 'completed', retry.error)
  assert.deepEqual(s.calls.videos.at(-1).reference_audio, replacements)
  assert.equal(s.calls.videos.length, 3)
})

test('AUD-03 独立草稿和扩展 JSON 移除敏感原文，保留可用链接及原有占位', () => {
  const input = { reference_audio: [inline, url, 'https://example.invalid/clip?sig=private-audio-marker'] }
  for (const draft of [
    { params: input, extra: '' },
    { params: {}, extra: JSON.stringify({ ...input, seed: 7 }) },
  ]) {
    const original = structuredClone(draft)
    const saved = safeDraftSettings({ 'video:magi': draft })['video:magi']
    assert.deepEqual(draft, original)
    assert.equal(/data:audio|private-audio-marker|reference_audio/.test(JSON.stringify(saved)), false)
    assert.deepEqual(saved.params._audioSlots.map(slot => slot.kind), ['missing', 'url', 'missing'])
    assert.equal(saved.params._audioSlots[1].url, url)
    if (draft.extra) assert.deepEqual(JSON.parse(saved.extra), { seed: 7 })
  }
})

test('AUD-08 复用同一组有序音频只提交一次，冲突、换序或显式清空被拦截', async t => {
  const s = await setup(t)
  const refs = [url, 'https://example.invalid/2.mp3', url]
  const extraParams = { reference_audio: refs }
  const card = await s.post('/tasks/video', { ...task, referenceAudioPaths: refs, extraParams })
  assert.equal(card.status, 'completed', card.error)
  await s.reopen()
  const replay = await s.run(card.id, { extraParams })
  assert.equal(replay.status, 'completed', replay.error)
  for (const wire of s.calls.videos) assert.deepEqual(wire.reference_audio, refs)
  const slots = await s.disk(card.id)
  assert.deepEqual(slots.map(slot => slot.url), refs)
  for (const conflicting of [null, [], [refs[1], url, url], url]) {
    const failure = await s.run(card.id, { extraParams: { reference_audio: conflicting } }, 400)
    assert.match(failure.error, /reference_audio|音频/)
    assert.deepEqual(await s.disk(card.id), slots)
  }
  assert.equal(s.calls.videos.length, 2)
})

test('AUD-08 聊天单复数和画布路径初次提交也拒绝 JSON 显式清空，旧卡重试转换为有序列表', async t => {
  const s = await setup(t, [{ ...aged, id: 'old', params: { reference_audio: url } }])
  const same = { referenceAudioPath: url, referenceAudioPaths: [url] }
  for (const reference_audio of [null, [], '', 'https://example.invalid/another.wav']) {
    const input = { ...task, ...same, extraParams: { reference_audio } }
    await assert.rejects(s.chat(input), /音频|reference_audio/)
    await s.post('/tasks/video', input, 400)
  }
  assert.equal(s.calls.videos.length, 0)
  const input = { ...task, ...same, extraParams: { reference_audio: [url] } }
  for (const node of [await s.chat(input), await s.post('/tasks/video', input), await s.run('old')]) {
    assert.equal(node.status, 'completed', node.error)
    assert.deepEqual((await s.disk(node.id)).map(slot => slot.url), [url])
  }
  assert.deepEqual(s.calls.videos.map(wire => wire.reference_audio), [url, url, url])
})

test('AUD-08 已导入音频经聊天、重试和新版本保持连线与顺序，单独音频不能触发空词生成', async t => {
  const s = await setup(t)
  const path = join(s.workspace, 'voice.wav')
  await writeFile(path, bytes)
  await s.store.upsertNode({
    ...aged, kind: 'audio', id: 'voice', source: 'upload', model: 'local-upload', prompt: 'voice.wav',
    params: {}, filePaths: [path], durationMs: 3000, sha256: sha(bytes), selectedIndex: 0,
  })
  const paths = [path, url, path]
  const first = await s.chat({ referenceAudioPaths: paths })
  const store = await s.reopen()
  const incoming = store.getIncomingEdges(first.id)
  const slots = await s.disk(first.id)
  assert.deepEqual(slots.map(slot => slot.kind), ['wired', 'url', 'wired'])
  assert.equal(incoming.length, 2)
  assert.equal(new Set(incoming.map(e => e.id)).size, 2)
  assert.deepEqual(incoming.map(e => e.source), ['voice', 'voice'])
  const connectFrom = incoming.map(e => ({ sourceNodeId: e.source, edgeId: e.id, role: e.role }))
  const draft = await s.post('/nodes/draft', { kind: 'video', ...task, params: first.params, connectFrom }, 200)
  const branch = draft.node.id
  const conflict = await s.run(branch, { extraParams: { reference_audio: paths } }, 400)
  assert.match(conflict.error, /reference_audio/)
  const noText = await s.run(branch, { model: 'qwen/wan3.0-video', prompt: '' }, 400)
  assert.match(noText.error, /提示词/)
  assert.equal(s.calls.videos.length, 1)
  for (const id of [first.id, branch]) {
    const replay = await s.run(id)
    assert.equal(replay.status, 'completed', replay.error)
  }
  assert.equal(s.calls.videos.length, 3)
  for (const wire of s.calls.videos) {
    assert.ok(JSON.stringify(wire.reference_audio) === JSON.stringify([inline, url, inline]))
    assert.equal(wire.first_frame, undefined)
  }
})

test('AUD-18 重启后缺少原音频也可继续查询或下载已有视频任务，不另行提交', async t => {
  const nodes = ['rendering', 'downloading'].map(id => ({
    ...aged, id, status: 'running', taskId: 'paid-' + id, taskStage: id,
    params: { _audioSlots: [{ kind: 'missing', slotId: 'lost' }] },
  }))
  const s = await setup(t, nodes)
  for (const { id, taskId } of nodes) {
    assert.equal(s.store.getNode(id).errorCode, id === 'rendering' ? 'VIDEO_POLL_FAILED' : 'VIDEO_DOWNLOAD_FAILED')
    await s.run(id, {}, 409)
    const recovered = await s.post('/nodes/' + id + '/retry-download')
    assert.equal(recovered.status, 'completed', recovered.error)
    assert.equal(recovered.taskId, taskId)
    assert.ok(s.calls.videoReads.some(request => request.path === '/v1/videos/' + taskId + '/content'))
  }
  assert.equal(s.calls.videos.length, 0)
})

test('AUD-10 十三款模型按毫秒分别校验单段和累计时长，未知时长不按零秒计', () => {
  const seedance = variants => variants.map(v => 'bytedance/doubao-seedance-' + v)
  for (const [models, min, max] of [
    [[...seedance(['2.0', '2.0-fast', '2.0-mini']), 'minimax/minimax-h3'], 2000, 15000],
    [[...seedance(['2.5', '2.5-flash', '2.6', '2.6-flash']), task.model], 2000, 30000],
    [['qwen/happywan', 'qwen/happywan-prime'], 2000, 45000],
    [['qwen/wan3.0-video', 'qwen/wan3.0-video-prime'], 1000, 15000],
  ]) {
    for (const model of models) {
      assert.equal(audioDurationError(model, [max]), undefined)
      assert.equal(audioDurationError(model, [min, undefined, max - min]), undefined)
      assert.match(audioDurationError(model, [undefined, min - 1]), /音频 2/)
      assert.match(audioDurationError(model, [max + 1]), /音频 1/)
      assert.match(audioDurationError(model, [min, max - min + 1]), /累计/)
    }
  }
})

// Keep the real authorization, upload, completion and model request logic.
// Each completed upload produces a different short-lived link.
function mockAssets(validForSeconds = 3600, mime = 'audio/wav') {
  const original = globalThis.fetch
  const uploads = []
  const api = 'https://assets.lyrouter.com/v1/assets'
  const host = 'https://storage.lyrouter.com/'
  const after = seconds => new Date(Date.now() + seconds * 1000).toISOString()
  globalThis.fetch = async (input, init) => {
    const target = String(input)
    if (target === api + '/presign') {
      const spec = JSON.parse(init.body)
      assert.equal(spec.content_type, mime)
      const id = 'asset_' + String(uploads.length + 1).padStart(32, '0')
      uploads.push({ ...spec, id })
      return Response.json({ id, status: 'pending', complete_by: after(120),
        upload: { method: 'POST', url: host, expires_at: after(60), fields: { key: id, 'Content-Type': spec.content_type } } })
    }
    if (target === host) {
      assert.equal(new Headers(init.headers).has('authorization'), false)
      const spec = uploads.find(item => item.id === init.body.get('key'))
      const file = init.body.get('file')
      assert.equal(file.size, spec.size)
      spec.hash = sha(Buffer.from(await file.arrayBuffer()))
      return new Response(null, { status: 204 })
    }
    if (target.startsWith(api + '/') && target.endsWith('/complete')) {
      const spec = uploads.find(item => target === api + '/' + item.id + '/complete')
      spec.link = host + 'ready/file.' + mime.split('/')[1] + '?signature=' + spec.id
      return Response.json({ id: spec.id, status: 'ready', type: mime.split('/')[0], content_type: spec.content_type,
        size: spec.size, url: spec.link, download_expires_at: after(validForSeconds), expires_at: after(7200) })
    }
    return original(input, init)
  }
  return uploads
}

test('AUD-10/17 上传前阻止超限，重复引用按次计时、只传一次文件，重试重签且不保存临时链接', async t => {
  const s = await setup(t)
  const uploads = mockAssets()
  const path = join(s.workspace, 'reference.wav')
  const model = 'qwen/wan3.0-video'
  const references = [path, url, path]
  await writeFile(path, wavFixture(7501))
  await assert.rejects(s.chat({ model, referenceAudioPaths: references }), /累计/)
  await writeFile(path, wavFixture(1000))
  await assert.rejects(s.chat({ referenceAudioPath: path }), /音频 1/)
  assert.equal(uploads.length, 0)
  assert.equal(s.calls.videos.length, 0)
  const exact = wavFixture(7500)
  await writeFile(path, exact)
  const node = await s.chat({ model, referenceAudioPaths: references })
  assert.equal(uploads.length, 1)
  await s.reopen()
  const replay = await s.run(node.id)
  assert.equal(replay.status, 'completed', replay.error)
  assert.equal(uploads.length, 2)
  assert.notEqual(uploads[0].link, uploads[1].link)
  assert.equal(s.calls.videos.length, 2)
  for (const [i, { link, hash }] of uploads.entries()) {
    assert.equal(hash, sha(exact))
    assert.deepEqual(s.calls.videos[i].reference_audio, [link, url, link])
  }
  for (const suffix of ['', '.bak']) {
    const slots = await s.disk(node.id, suffix)
    assert.deepEqual(slots.map(slot => slot.path ?? slot.url), references)
  }
})

test('AUD-17 Magi-2 文件到达 4 MiB 才自动托管，仅直传模式不会退回官方托管', async t => {
  const s = await setup(t)
  const uploads = mockAssets()
  const path = join(s.workspace, 'large.wav')
  for (const size of [4 * 1024 ** 2 - 2, 4 * 1024 ** 2]) {
    const junk = Buffer.alloc(size - bytes.length)
    junk.write('JUNK')
    junk.writeUInt32LE(junk.length - 8, 4)
    const wav = Buffer.concat([bytes.subarray(0, 36), junk, bytes.subarray(36)])
    wav.writeUInt32LE(size - 8, 4)
    await writeFile(path, wav)
    await s.chat({ referenceAudioPath: path })
  }
  assert.equal(uploads.length, 1)
  assert.ok(s.calls.videos[0].reference_audio.startsWith('data:audio/wav;base64,'))
  assert.ok(s.calls.videos[1].reference_audio === uploads[0].link)
  s.config.imageHost = { ...s.config.imageHost, uploadMode: 'data-uri-only' }
  await s.chat({ referenceAudioPath: path })
  assert.ok(s.calls.videos[2].reference_audio.startsWith('data:audio/wav;base64,'))
  await assert.rejects(s.chat({ model: 'qwen/happywan', referenceAudioPath: path }), /直传|托管|https/i)
  assert.equal(s.calls.videos.length, 3)
  assert.equal(uploads.length, 1)
})

test('AUD-17 官方签名即将过期时不提交，不改走其他服务；自有存储只接收文件', async t => {
  const s = await setup(t)
  const uploads = mockAssets(45)
  const path = join(s.workspace, 'ambient.wav')
  await writeFile(path, bytes)
  const input = { model: 'qwen/happywan', referenceAudioPath: path }
  await assert.rejects(s.chat(input), /过期/)
  assert.equal(uploads.length, 1)
  assert.equal(s.calls.videos.length, 0)
  const endpoint = 'https://assets.example.invalid/upload'
  s.config.imageHost = { schemaVersion: 2, provider: 'webhook', uploadMode: 'always-host', endpoint }
  const original = globalThis.fetch
  let received = 0
  globalThis.fetch = async (input, init) => {
    if (String(input) !== endpoint) return original(input, init)
    assert.equal(new Headers(init.headers).has('authorization'), false)
    const file = init.body.get('file')
    assert.equal(file.type, 'audio/wav')
    assert.equal(sha(Buffer.from(await file.arrayBuffer())), sha(bytes))
    received++
    return new Response(url)
  }
  const card = await s.chat(input)
  assert.equal(received, 1)
  assert.equal(uploads.length, 1)
  assert.equal(s.calls.videos.length, 1)
  assert.equal(s.calls.videos[0].reference_audio, url)
  assert.equal((await s.disk(card.id))[0].path, path)
})

test('AUD-16 同时提交两次含本地音频的草稿，读取源文件前锁定，只有一次生成', async t => {
  const s = await setup(t)
  const path = join(s.workspace, 'music.wav')
  await writeFile(path, bytes)
  const { node } = await s.post('/nodes/draft', { ...task, kind: 'video' }, 200)
  const body = { ...task, referenceAudioPath: path }
  const [result, rejected] = await Promise.all([s.run(node.id, body), s.run(node.id, body, 409)])
  assert.match(rejected.error, /正在执行/)
  assert.equal(result.status, 'completed', result.error)
  assert.equal(s.calls.videos.length, 1)
})

test('AUD-16 只刷新音频签名不解锁，切换文件版本才解锁', async () => {
  const { runningRequestKey } = await import('../dist/canvas-dimensions.js')
  const key = (version, signature) => runningRequestKey(undefined, { reference_audio:
    url + '?versionId=' + version + '&X-Amz-Signature=' + signature + '&Expires=' + signature }, [])
  assert.equal(key(1, 'old'), key(1, 'new'))
  assert.notEqual(key(1, 'old'), key(2, 'new'))
})

test('AUD-03 清空音频栏后输入含签名的 JSON，旧空列表不丢有效项和原位置', () => {
  const draft = extra => safeDraftSettings({ 'video:example': { params: { _audioSlots: [] }, extra } })['video:example']
  const saved = draft(JSON.stringify({ reference_audio: [signed, url] }))
  assert.deepEqual(saved.params._audioSlots.map(s => s.kind), ['missing', 'url'])
  assert.equal(saved.params._audioSlots[1].url, url)
  assert.doesNotMatch(JSON.stringify(saved), /private-audio-marker/)
  assert.equal(draft('{"reference_audio":"https://example.invalid/a?X-Amz-Signature=unfinished').extra, '')
})

test('跨工作区从画布高级 JSON 重做首尾帧、参考图只读原文件，继承设置不再重复传相对路径', async t => {
  const s = await setup(t)
  const model = 'qwen/happywan'
  const path = join(s.workspace, 'same.png')
  await writeFile(path, png)
  await writeFile(join(s.other, 'same.png'), Buffer.from('wrong file'))
  const cards = []
  for (const role of ['reference_image', 'first_frame', 'last_frame']) {
    const extraParams = { [role]: ['same.png'], seed: 5 }
    const card = await s.post('/tasks/video', { ...task, model, extraParams })
    assert.equal(card.status, 'completed', card.error)
    assert.deepEqual(card.params[role], [path])
    assert.deepEqual(JSON.parse(remainingExtraJson(extraParams, true)), { seed: 5 })
    cards.push([role, card])
  }
  await s.reopen()
  for (const [role, card] of cards) {
    const replay = await s.run(card.id)
    assert.equal(replay.status, 'completed', replay.error)
    assert.deepEqual([s.calls.videos.at(-1)[role]].flat(), ['data:image/png;base64,' + png.toString('base64')])
  }
  await unlink(path)
  assert.equal((await s.run(cards[0][1].id)).status, 'failed')
  assert.equal(s.calls.videos.length, 6)
})

test('参考视频的上传内容跨工作区保持一致，重新签发的链接不写回卡片', async t => {
  const s = await setup(t)
  const model = 'qwen/happywan'
  const video = await s.post('/tasks/video', { ...task, model })
  const bytes = await readFile(video.filePath)
  const other = Buffer.from(bytes)
  other[36] ^= 1
  const path = join(s.workspace, 'same.mp4')
  await writeFile(path, bytes)
  await writeFile(join(s.other, 'same.mp4'), other)
  const uploads = mockAssets(3600, 'video/mp4')
  const card = await s.post('/tasks/video', { ...task, model, extraParams: { input_reference: 'same.mp4' } })
  assert.equal(card.status, 'completed', card.error)
  await s.reopen()
  const replay = await s.run(card.id)
  assert.equal(replay.status, 'completed', replay.error)
  assert.equal(replay.params.input_reference, path)
  assert.deepEqual(uploads.map(item => item.hash), [sha(bytes), sha(bytes)])
  assert.equal(remainingExtraJson({ input_reference: 'same.mp4' }, true), '')
  await s.disk(card.id)
})

test('历史视频草稿的路径别名、未连线引用及连线输出仅按原目录恢复，缺来源按序待补', async t => {
  const params = {
    _firstFramePath: 'first.png', _lastFramePath: 'last.png',
    _referenceImagePaths: ['https://example.invalid/stable.png', 'extra.png'],
    _inputReferencePath: 'clip.mp4',
    _agentUnlinkedVideoRefs: [{ role: 'video_reference', path: 'second.mp4', index: 1 }],
  }
  const s = await setup(t, [{ ...aged, id: 'unknown', params, filePath: 'out.mp4' }])
  const known = { ...aged, id: 'known', params, filePath: 'out.mp4', fileWorkspaceDir: s.workspace }
  await s.store.upsertNode(known)
  const restored = await s.reopen()
  const safe = restored.getNode('known').params
  assert.equal(safe._firstFramePath, join(s.workspace, 'first.png'))
  assert.equal(safe._lastFramePath, join(s.workspace, 'last.png'))
  assert.equal(safe._referenceImagePaths[1], join(s.workspace, 'extra.png'))
  assert.equal(safe._inputReferencePath, join(s.workspace, 'clip.mp4'))
  assert.equal(safe._agentUnlinkedVideoRefs[0].path, join(s.workspace, 'second.mp4'))
  assert.equal(restored.resolveNodeOutputFile('known'), join(s.workspace, 'out.mp4'))
  assert.equal(restored.resolveNodeOutputFile('unknown'), undefined)
  const missing = restored.getNode('unknown').params
  assert.ok(missing._needsFirstFrame && missing._needsLastFrame)
  assert.deepEqual(missing._agentUnlinkedVideoRefs, [
    { role: 'reference_image', index: 0, path: params._referenceImagePaths[0] },
  ])
  assert.deepEqual(missing._missingReferences, [
    { role: 'reference_image', index: 1 },
    { role: 'input_reference', index: 0 },
    { role: 'input_reference', index: 1 },
  ])
  await s.run('unknown', {}, 400)
  assert.equal(s.calls.videos.length, 0)
})
