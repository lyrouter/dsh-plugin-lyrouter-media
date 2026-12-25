import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { videoCanvasWarning } from '../dist/canvas-params.js'
import { CanvasStore } from '../dist/canvas-store.js'
import { LyRouterClient } from '../dist/client.js'
import { resolveModelParamProfile, videoReferenceProfile } from '../dist/param-profiles.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { wavFixture } from './helpers/audio-fixtures.mjs'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const seedance = v => 'bytedance/doubao-seedance-' + v
const needsVisual = ['2.0', '2.0-fast', '2.0-mini'].map(seedance)
const happy = ['qwen/happywan', 'qwen/happywan-prime']
const h3 = 'minimax/minimax-h3'
const max = h3 + '-max'
const limits = [
  ...needsVisual.map(model => [model, 3]),
  ...['2.5', '2.6'].map(v => [seedance(v), 10]),
  ...['2.5-flash', '2.6-flash'].map(v => [seedance(v), 5]),
  ...happy.map(model => [model, 10]),
  ['qwen/wan3.0-video', 5], ['qwen/wan3.0-video-prime', 5],
  ['sandai/magi-2', 5], [h3, 3], [max, 0],
]
const prompt = '音乐节拍配合海面日出'
const urls = (n, ext) => Array.from({ length: n }, (_, i) => 'https://assets.example.invalid/' + i + '.' + ext)
const images = urls(9, 'png')
const clips = urls(3, 'mp4')
const [sound] = urls(1, 'wav')
const soundCard = (path, bytes) => ({
  id: 'audio', kind: 'audio', source: 'upload', status: 'completed', model: 'local-upload', params: {},
  prompt: 'voice.wav', filePaths: [path], durationMs: 3000, sha256: createHash('sha256').update(bytes).digest('hex'),
  position: { x: 0, y: 0 }, createdAt: 1,
})

async function setup(t) {
  const s = await makeMockStudio({ pollMs: 1, downloadDelay: 1 })
  t.after(async () => {
    s.close()
    await rm(s.root, { recursive: true, force: true })
    assert.deepEqual(s.calls.blocked, [])
  })
  const apiKey = 'sk-test-offline-only'
  const client = new LyRouterClient({ baseUrl: 'https://api.lyrouter.com/v1', apiKey }, s.config)
  const ctx = { get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: s.workspace, get: () => s.workspace }
    if (name === 'credentials') return { resolve: async () => ({ value: apiKey }) }
  } }
  const tool = createGenerateVideoTool(ctx, s.config)
  const chat = args => tool.execute({ prompt, wait: false, ...args }, { agent: {}, signal: new AbortController().signal })
  const submit = async args => {
    const count = s.calls.videos.length
    await client.submitVideoTask({ prompt, ...args })
    assert.equal(s.calls.videos.length, count + 1)
    return s.calls.videos.at(-1)
  }
  const canvas = async args => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ prompt, ...args }))]), {
      method: 'POST', url: '/api/lyrouter-media/tasks/video', headers: { 'content-type': 'application/json' },
    })
    let status, body
    await s.handler(req, { writeHead(code) { status = code }, end(data) { body = JSON.parse(String(data)) } })
    assert.equal(status, 202, body?.error)
    const result = await until(() => {
      const node = s.store.getNode(body.node.id)
      return node && ['failed', 'completed'].includes(node.status) && !s.store.hasActiveTask(node.id) && node
    })
    // The terminal event precedes the atomic write. Queue a read on the same
    // board before the next request or temporary directory cleanup.
    await new CanvasStore(s.workspace, s.config.outputDir).ensureLoaded()
    return result
  }
  return { ...s, chat, submit, canvas }
}

test('AUD-05/07 逐型号提交零段、单段、最大段数，生成声音默认、开、关不增删音频，超限无请求', async t => {
  const { submit, calls } = await setup(t)
  for (const [model, limit] of limits) {
    const controls = resolveModelParamProfile({ id: model, output_modalities: ['video'] }).supportedParams
    const toggle = model !== h3 && model !== max
    assert.equal(controls.includes('generate_audio'), toggle, model)
    assert.equal(controls.includes('reference_audio'), limit > 0, model)
    const visual = needsVisual.includes(model) ? { referenceImage: images[0] } : {}
    for (const count of limit ? [0, 1, limit] : [0]) {
      const sounds = urls(count, 'wav')
      if (count > 1) sounds[count - 1] = sounds[0]
      const expected = count > 1 ? sounds : sounds[0]
      for (const generateAudio of [undefined, true, false]) {
        const wire = await submit({ model, ...visual, referenceAudio: sounds, generateAudio })
        assert.equal(wire.model, model)
        assert.equal(Object.hasOwn(wire, 'reference_audio'), count > 0, model)
        assert.deepEqual(wire.reference_audio, expected, model)
        assert.equal(Object.hasOwn(wire, 'generate_audio'), toggle && generateAudio !== undefined, model)
        assert.equal(wire.generate_audio, toggle ? generateAudio : undefined, model)
      }
    }
    const before = calls.videos.length
    await assert.rejects(submit({ model, ...visual, referenceAudio: urls(limit + 1, 'wav') }), /最多|仅支持/)
    assert.equal(calls.videos.length, before)
  }
  const twelve = { model: h3, referenceImages: images, inputReference: clips.slice(0, 2), referenceAudio: sound }
  assert.equal((await submit(twelve)).reference_audio, sound)
  const before = calls.videos.length
  await assert.rejects(submit({ ...twelve, inputReference: clips }), /12/)
  assert.equal(calls.videos.length, before)
})

test('AUD-05 未声明型号和仅有输出音轨的型号不能通过画布连入音频', async t => {
  const s = await setup(t)
  const path = join(s.workspace, 'voice.wav')
  const data = wavFixture()
  await writeFile(path, data)
  await s.store.upsertNode(soundCard(path, data))
  for (const model of [...limits.map(([id]) => id + '-preview'), 'other/happywan', 'other/minimax-h3', 'unknown/audio-output']) {
    assert.equal(videoReferenceProfile(model), undefined)
    const profile = resolveModelParamProfile({ id: model, api_types: ['videos'], input_modalities: ['text'],
      output_modalities: ['video', 'audio'], supported_params: ['prompt', 'generate_audio'] })
    assert.equal(profile.supportedParams.includes('reference_audio'), false, model)
    assert.equal(profile.referenceFields.some(item => item.key === 'reference_audio'), false, model)
    const card = { id: 'unknown', model, prompt, kind: 'video', status: 'draft', source: 'canvas',
      params: {}, position: { x: 0, y: 0 }, createdAt: 2 }
    await assert.rejects(s.store.createDraftWithEdges(card, [{ sourceNodeId: 'audio' }]), /不支持参考音频/)
    assert.equal(s.store.getNode(card.id), undefined)
  }
  assert.deepEqual(s.store.getSnapshot().edges, [])
  assert.equal(s.calls.videos.length, 0)
})

test('AUD-06 各入口首尾帧与音频互斥，Seedance 2.0 要求视觉素材，编辑和延长不能以声音代替视频', async t => {
  const s = await setup(t)
  const reject = async (model, extraParams) => {
    const warning = videoCanvasWarning(model, extraParams, [])
    assert.ok(warning, model)
    const before = s.calls.videos.length
    const args = { model, extraParams }
    await assert.rejects(s.submit(args), err => err.message === warning)
    await assert.rejects(s.chat(args), err => err.message === warning)
    const node = await s.canvas(args)
    assert.equal(node.status, 'failed', model)
    assert.ok(node.error.includes(warning), node.error)
    assert.equal(s.calls.videos.length, before)
  }
  const audio = { reference_audio: sound }
  for (const [model] of limits) {
    await reject(model, { ...audio, first_frame: images[0], last_frame: images[1] })
  }
  for (const model of needsVisual) {
    await reject(model, audio)
    const wire = await s.submit({ model, referenceAudio: sound, inputReference: clips[0] })
    assert.equal(wire.input_reference, clips[0])
    assert.equal(wire.reference_audio, sound)
  }
  for (const model of happy) {
    await reject(model, { ...audio, reference_task_type: 'extend', input_reference: clips[0] })
    await reject(model, { ...audio, reference_task_type: 'edit' })
    const args = { model, referenceAudioPath: sound, inputReferencePath: clips[0],
      extraParams: { reference_task_type: 'edit', generate_audio: false } }
    const card = await s.canvas(args)
    assert.equal(card.status, 'completed', card.error)
    await s.chat(args)
    for (const wire of s.calls.videos.slice(-2)) {
      assert.equal(wire.generate_audio, false)
      assert.equal(wire.reference_audio, sound)
      assert.equal(wire.reference_task_type, 'edit')
      assert.equal(wire.input_reference, clips[0])
    }
  }
  for (const model of ['2.5', '2.6', '2.5-flash', '2.6-flash'].map(seedance)) {
    for (const omni_reference_task_type of ['edit', 'extend']) await reject(model, { ...audio, omni_reference_task_type })
  }
})

test('AUD-06 全部转为参考图保留音频卡、原有链接和编号，不自动提交', async t => {
  const s = await setup(t)
  const path = join(s.workspace, 'voice.wav')
  const data = wavFixture()
  await writeFile(path, data)
  await s.store.upsertNode(soundCard(path, data))
  for (const id of ['head', 'tail']) await s.seedImage(id, { x: 0, y: 0 })
  const draft = { kind: 'video', id: 'video', status: 'draft', source: 'canvas', model: seedance('2.0'),
    params: { reference_audio: sound }, prompt: '@图1 @图2 @音频1 @音频2', position: { x: 0, y: 0 }, createdAt: 2 }
  const { node, edges } = await s.store.createDraftWithEdges(draft, [
    { sourceNodeId: 'head', role: 'first_frame' }, { sourceNodeId: 'audio', role: 'reference_audio' },
    { sourceNodeId: 'tail', role: 'last_frame' },
  ])
  assert.match(videoCanvasWarning(node.model, node.params, edges.map(e => e.role)), /首尾帧/)
  const after = await s.store.convertVideoFrames(node.id, edges.map(e => [e.id, e.role, e.sourceIndex ?? 0]), {})
  assert.deepEqual(after.edges.map(e => e.role), ['reference_image', 'reference_audio', 'reference_image'])
  assert.deepEqual(after.node.params._audioSlots, node.params._audioSlots)
  assert.equal(after.node.params._audioSlots[0].url, sound)
  assert.equal(after.node.params._audioSlots[1].edgeId, edges[1].id)
  assert.equal(after.node.prompt, draft.prompt)
  assert.equal(videoCanvasWarning(node.model, after.node.params, after.edges.map(e => e.role)), undefined)
  assert.equal(s.calls.videos.length, 0)
})

test('AUD-16 托管上传中替换文件、删项或换序后不再用旧签名继续上传或提交生成', async t => {
  const s = await setup(t)
  const paths = ['a.wav', 'b.wav'].map(name => join(s.workspace, name))
  const endpoint = 'https://assets.example.invalid/upload'
  s.config.imageHost = { schemaVersion: 2, provider: 'webhook', uploadMode: 'always-host', endpoint }
  const original = globalThis.fetch
  for (const mutation of ['replace', 'remove', 'reorder', 'replace-final']) {
    await writeFile(paths[0], wavFixture(3000, 440))
    await writeFile(paths[1], wavFixture(3000, 660))
    const changeAt = mutation === 'replace-final' ? 2 : 1
    let uploads = 0, changed = false
    globalThis.fetch = async (input, init) => {
      if (String(input) !== endpoint) return original(input, init)
      if (++uploads === changeAt) {
        const node = s.store.getSnapshot().nodes.find(n => n.status === 'running')
        assert.ok(node)
        const slots = node.params._audioSlots
        if (mutation.startsWith('replace')) await writeFile(paths[0], wavFixture(3000, 880))
        else await s.store.patchNode(node.id, { params: { ...node.params,
          _audioSlots: mutation === 'remove' ? slots.slice(1) : [...slots].reverse() } })
        changed = true
      }
      return new Response('https://assets.example.invalid/voice-' + uploads + '.wav?signature=temp')
    }
    const result = await s.canvas({ model: happy[0], referenceAudioPaths: paths })
    assert.equal(changed, true, result.error)
    assert.equal(result.status, 'failed', mutation)
    assert.match(result.error, /变化|重新选择|重新发起/)
    assert.equal(uploads, changeAt, mutation)
    assert.equal(s.calls.videos.length, 0, mutation)
  }
})
