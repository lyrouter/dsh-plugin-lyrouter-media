import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { LyRouterClient } from '../dist/client.js'
import { createGenerateVideoTool } from '../dist/tools/generate-video.js'
import { createQueryVideoTool } from '../dist/tools/query-video.js'
import { makeMockStudio, until } from './helpers/polish-mock.mjs'

const video = { prompt: 'offline test', model: 'qwen/happywan' }

async function setup(t, options) {
  const studio = await makeMockStudio(options)
  t.after(() => studio.close())
  const ctx = { get(name) {
    if (name === 'workingDirectory') return { defaultDirectory: studio.workspace, get: () => studio.workspace }
    if (name === 'credentials') return { resolve: async () => ({ value: 'sk-test-offline-only' }) }
  }}
  const generate = createGenerateVideoTool(ctx, studio.config, studio.store)
  const query = createQueryVideoTool(ctx, studio.config, studio.store)
  const exec = { agent: {}, signal: new AbortController().signal }
  return {
    ...studio,
    submit: (wait = false) => generate.execute({ ...video, wait }, exec),
    query: (taskId, wait = false) => query.execute({ taskId, wait }, exec),
    find: taskId => studio.store.findNodeByTaskId(taskId),
    async post(path, payload = {}) {
      const req = Readable.from([Buffer.from(JSON.stringify(payload))])
      Object.assign(req, { method: 'POST', url: '/api/lyrouter-media' + path, headers: { 'content-type': 'application/json' } })
      let status, body
      await studio.handler(req, {
        writeHead(code) { status = code },
        end(chunk) { body = JSON.parse(String(chunk)) },
      })
      return { status, ...body }
    },
  }
}

test('重启按原任务恢复查询或下载，拒绝重复生成，兼容旧版中断记录', async t => {
  const node = {
    ...video, kind: 'video', status: 'running', source: 'canvas', params: {},
    position: { x: 1, y: 1 }, createdAt: Date.now(), progress: 42,
  }
  const s = await setup(t, { persistedBoard: { nodes: [
    { ...node, id: 'render', taskId: 'remote-a', taskStage: 'rendering' },
    { ...node, id: 'download', taskId: 'remote-b', taskStage: 'downloading' },
    { ...node, id: 'legacy', taskId: 'remote-c', status: 'failed' },
    { ...node, id: 'terminal', taskId: 'remote-d', status: 'failed', errorCode: 'GENERIC' },
    { ...node, id: 'no-id' },
  ] } })
  assert.equal(s.store.getNode('no-id').status, 'failed')
  assert.equal(s.store.getNode('no-id').errorCode, undefined)
  assert.equal(s.store.getNode('terminal').errorCode, 'GENERIC')
  assert.equal(s.store.getNode('legacy').errorCode, 'VIDEO_POLL_FAILED')
  for (const id of ['render', 'download']) {
    const before = s.store.getNode(id)
    assert.equal(before.status, 'failed')
    assert.equal(before.progress, undefined)
    assert.equal(before.errorCode, id === 'render' ? 'VIDEO_POLL_FAILED' : 'VIDEO_DOWNLOAD_FAILED')
    const path = '/nodes/' + id
    assert.equal((await s.post(path + '/run')).status, 409)
    assert.equal((await s.post(path + '/retry-download')).status, 202)
    assert.equal((await s.post(path + '/retry-download')).status, 409)
    await until(() => s.store.getNode(id)?.status === 'completed')
    const after = s.store.getNode(id)
    assert.equal(after.taskId, before.taskId)
    assert.ok(after.filePath)
    assert.equal(after.errorCode, undefined)
  }
  assert.equal(s.calls.videos.length, 0)
})

test('画布停止本地轮询仍可找回原任务，不产生第二笔生成请求', async t => {
  const s = await setup(t, { pollMs: 60 })
  const { node } = await s.post('/tasks/video', video)
  const path = '/nodes/' + node.id
  const taskId = await until(() => s.store.getNode(node.id)?.taskId)
  assert.equal((await s.post(path + '/cancel')).cancelled, true)
  await until(() => !s.store.hasActiveTask(node.id))
  assert.equal(s.find(taskId).errorCode, 'VIDEO_POLL_FAILED')
  assert.equal((await s.post(path + '/run')).status, 409)
  assert.equal((await s.post(path + '/retry-download')).status, 202)
  await until(() => s.find(taskId)?.status === 'completed')
  assert.equal(s.calls.videos.length, 1)
})

test('下载中断保留已完成状态，恢复只下载原视频', async t => {
  const s = await setup(t)
  const mock = globalThis.fetch
  let downloading = false
  globalThis.fetch = async (url, init) => {
    if (!String(url).endsWith('/content')) return mock(url, init)
    downloading = true
    return new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  }
  const { node } = await s.post('/tasks/video', video)
  const path = '/nodes/' + node.id
  await until(() => downloading)
  const taskId = s.store.getNode(node.id).taskId
  assert.equal((await s.post(path + '/cancel')).cancelled, true)
  await until(() => !s.store.hasActiveTask(node.id))
  assert.equal(s.find(taskId).errorCode, 'VIDEO_DOWNLOAD_FAILED')
  globalThis.fetch = mock
  assert.equal((await s.post(path + '/retry-download')).status, 202)
  await until(() => s.find(taskId)?.status === 'completed')
  assert.equal(s.calls.videos.length, 1)
})

test('Agent 单次查询同步排队、进度和终止状态，终止后清除进度', async t => {
  const s = await setup(t)
  const { taskId } = await s.submit()
  assert.equal((await s.query(taskId)).status, 'queued')
  assert.equal(s.find(taskId).taskStage, 'queued')
  for (let i = 0; i < 3; i++) await s.query(taskId)
  assert.equal(s.find(taskId).taskStage, 'rendering')
  assert.equal(s.find(taskId).progress, 42)
  s.setPollMode('failed')
  assert.equal((await s.query(taskId)).status, 'failed')
  assert.equal(s.find(taskId).status, 'failed')
  assert.equal(s.find(taskId).errorCode, 'GENERIC')
  assert.equal(s.find(taskId).progress, undefined)
  assert.equal(s.find(taskId).taskStage, undefined)
  const next = await s.submit()
  await assert.rejects(s.query(next.taskId, true))
  assert.equal(s.find(next.taskId).errorCode, 'GENERIC')
})

test('Agent 轮询中断引导继续查询，下载失败保留原任务，恢复成功后清理错误', async t => {
  const s = await setup(t)
  const mock = globalThis.fetch
  const failPoll = (url, init) => String(url).includes('/v1/videos/')
    ? new Response(null, { status: 503 }) : mock(url, init)
  globalThis.fetch = failPoll
  await assert.rejects(s.submit(true), /mock-video-1.*lyrouter_query_video_task/)
  const taskId = 'mock-video-1'
  assert.equal(s.find(taskId).errorCode, 'VIDEO_POLL_FAILED')
  await assert.rejects(s.query(taskId))
  assert.equal(s.find(taskId).errorCode, 'VIDEO_POLL_FAILED')
  globalThis.fetch = mock
  await s.query(taskId)
  assert.equal(s.find(taskId).status, 'running')
  assert.equal(s.find(taskId).errorCode, undefined)
  s.rejectDownload(true)
  for (const wait of [true, false]) {
    await assert.rejects(s.query(taskId, wait))
    assert.equal(s.find(taskId).errorCode, 'VIDEO_DOWNLOAD_FAILED')
  }
  globalThis.fetch = failPoll
  await assert.rejects(s.query(taskId, true))
  assert.equal(s.find(taskId).errorCode, 'VIDEO_DOWNLOAD_FAILED')
  globalThis.fetch = mock
  s.rejectDownload(false)
  const done = await s.query(taskId)
  assert.equal(s.find(taskId).status, 'completed')
  assert.equal(s.find(taskId).filePath, done.filePath)
  assert.equal(s.find(taskId).errorCode, undefined)
  globalThis.fetch = failPoll
  await assert.rejects(s.query(taskId))
  assert.equal(s.find(taskId).status, 'completed')
  assert.equal(s.calls.videos.length, 1)
})

test('查询响应缺 ID 时沿用请求 ID，异号时停止下载，失效任务允许重新生成', async t => {
  const s = await setup(t)
  const { taskId } = await s.submit()
  globalThis.fetch = async () => Response.json({ id: 'other', status: 'completed' })
  await assert.rejects(s.query(taskId), /其他任务/)
  assert.equal(s.find(taskId).errorCode, 'VIDEO_POLL_FAILED')
  const mockRead = []
  globalThis.fetch = async url => {
    mockRead.push(String(url))
    if (String(url).endsWith('/content')) return new Response(null, { status: 503 })
    return Response.json({ status: 'completed' })
  }
  const client = new LyRouterClient({ baseUrl: 'https://api.lyrouter.com/v1', apiKey: 'sk-test-offline-only' }, s.config)
  assert.equal((await client.getVideoTask(taskId)).id, taskId)
  await assert.rejects(s.query(taskId))
  assert.ok(mockRead.some(url => url.endsWith('/videos/' + taskId + '/content')))
  assert.equal(s.find(taskId).errorCode, 'VIDEO_DOWNLOAD_FAILED')
  for (const status of [404, 410]) {
    globalThis.fetch = async () => new Response(null, { status })
    await assert.rejects(s.query(taskId))
    assert.equal(s.find(taskId).errorCode, 'GENERIC')
  }
})

test('同任务并发恢复时，迟到的查询失败不能覆盖另一路已下载的文件', async t => {
  const s = await setup(t)
  const { taskId } = await s.submit()
  const id = s.find(taskId).id
  const mock = globalThis.fetch
  let failPoll
  globalThis.fetch = async () => new Promise(resolve => {
    failPoll = () => resolve(new Response(null, { status: 503 }))
  })
  // Hold the canvas query open until the Agent has saved the same task.
  assert.equal((await s.post('/nodes/' + id + '/retry-download')).status, 202)
  await until(() => failPoll)
  globalThis.fetch = mock
  const done = await s.query(taskId, true)
  failPoll()
  await until(() => !s.store.hasActiveTask(id))
  assert.equal(s.find(taskId).status, 'completed')
  assert.equal(s.find(taskId).filePath, done.filePath)
  assert.equal(s.find(taskId).errorCode, undefined)
  assert.equal(s.calls.videos.length, 1)
})

test('过期的查询不能覆盖同一卡片后续任务', async t => {
  const s = await setup(t)
  const { taskId } = await s.submit()
  const nodeId = s.find(taskId).id
  globalThis.fetch = async () => {
    await s.store.patchNode(nodeId, { taskId: 'replacement', status: 'running', taskStage: 'queued' })
    return Response.json({ id: taskId, status: 'expired' })
  }
  assert.equal((await s.query(taskId)).status, 'expired')
  assert.equal(s.find('replacement').status, 'running')
  assert.equal(s.find('replacement').errorCode, undefined)
})
