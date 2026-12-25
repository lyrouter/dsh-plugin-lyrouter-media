import assert from 'node:assert/strict'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { CanvasStore } from '../dist/canvas-store.js'
import { LyRouterApiError, shouldRetryWithImageHostOnUpstreamError } from '../dist/reference-contract.js'
import { createStudioRequestHandler } from '../dist/server/routes.js'
import { describeStudioError } from '../dist/studio-error.js'
import { createEditImageTool } from '../dist/tools/edit-image.js'
import { makeMockStudio, png, until } from './helpers/polish-mock.mjs'

const qwen = 'qwen/qwen-image-3.0'
const gpt = 'openai/gpt-image-2'
const otherPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const inline = bytes => 'data:image/png;base64,' + bytes.toString('base64')
const original = { model:gpt, imagePath:'source.png', prompt:'局部改成绿色' }
const maskRef = { role:'mask', path:'mask.png', index:1 }

async function setup(t) {
  const s = await makeMockStudio({ persistedBoard:{ nodes:[] }, imageDelay:0,
    extraModels:[qwen,gpt].map(id => ({ id, api_types:['images_generations','images_edits'],
      input_modalities:['text','image'], output_modalities:['image'] })) })
  const { root, workspace, config, calls } = s
  const other = join(root, 'other')
  const board = join(root, 'dsh', 'lyrouter-board.json')
  t.after(async () => {
    s.close()
    await rm(root, { recursive:true, force:true })
    assert.deepEqual(calls.blocked, [])
  })
  await mkdir(other)
  for (const name of ['source.png','mask.png']) {
    await writeFile(join(workspace, name), png)
    await writeFile(join(other, name), otherPng)
  }
  const ctx = { get(key) {
    if (key === 'credentials') return { resolve:async () => ({ value:'sk-test-offline-only' }) }
    if (key === 'workingDirectory') return { defaultDirectory:workspace, ensure:async () => workspace, get:s => s.header.cwd }
    if (key === 'sessions') return { get:id => ({ header:{ cwd:id === 'b' ? other : workspace } }) }
  } }
  const tool = createEditImageTool(ctx, config, s.store)
  const agent = async args => {
    const result = await tool.execute(args, { agent:{}, signal:new AbortController().signal })
    return s.store.findNodeByFilePath(result.filePaths[0])
  }
  let store = s.store
  const reopen = async () => {
    store = new CanvasStore(other, config.outputDir, { globalBoardPath:board })
    await store.ensureLoaded()
    return store
  }
  const post = async (path, data, session = 'a') => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method:'POST', url:'/api/lyrouter-media' + path,
      headers:{ 'content-type':'application/json', 'x-lyrouter-session':session },
    })
    let status, body
    await createStudioRequestHandler(ctx, config, store)(req, {
      writeHead(code) { status = code }, end(chunk) { body = JSON.parse(String(chunk)) },
    })
    assert.equal(status, 202, JSON.stringify(body))
    return until(async () => {
      const card = store.getNode(body.node.id)
      if (!['completed','failed'].includes(card.status)) return false
      // Terminal status becomes visible before the queued atomic board write.
      // Reopen or remove the workspace only after that same revision is durable.
      const saved = JSON.parse(await readFile(board, 'utf8'))
      return saved.updatedAt === store.getSnapshot().updatedAt &&
        saved.nodes.some(n => n.id === card.id && n.status === card.status) && card
    })
  }
  return { ...s, other, board, reopen, agent, post, redo:id => post('/nodes/' + id + '/run', {}, 'b') }
}

test('只有生成提交明确拒绝内联输入时才允许转托管', () => {
  const retry = (phase, status, rawMessage) => shouldRetryWithImageHostOnUpstreamError(
    new LyRouterApiError({ phase, status, rawMessage, formattedMessage:rawMessage, action:'test' }),
    { model:qwen, hasUnhostedLocals:true, hostStatus:{ uploadMode:'auto' } })
  for (const [status, text] of [[413,'Request payload too large'], [400,'Only HTTPS URL'], [422,'Base64 not allowed']]) {
    assert.equal(retry('submission', status, text), true)
    assert.equal(retry('request', status, text), false)
    assert.equal(retry(undefined, status, text), false)
  }
  assert.equal(retry('submission', 502, 'HTTP 400 Base64 not allowed'), false)
})

for (const entry of ['Agent','画布']) {
  test(entry + ' 改图成功后结果图下载失败，单张或多张都不重新上传或提交', async t => {
    const s = await setup(t)
    const mock = globalThis.fetch
    for (const [index,status] of [[1,413],[2,413],[1,422],[1,0]]) {
      const counts = { submits:0, downloads:0, uploads:0 }
      globalThis.fetch = async (input, init) => {
        const url = new URL(input)
        if (url.pathname === '/v1/images/edits' && init.method === 'POST') {
          counts.submits++
          const data = Array.from({ length:index }, () => ({ url:'https://cdn.example.invalid/blob?signature=private-marker' }))
          return Response.json({ data })
        }
        if (url.hostname === 'cdn.example.invalid') {
          if (++counts.downloads < index) return new Response(png, { headers:{ 'content-type':'image/png' } })
          if (!status) throw new Error('network private-marker')
          return new Response('Base64 not allowed private-marker', { status })
        }
        if (url.hostname === 'assets.lyrouter.com') {
          counts.uploads++
          return new Response(null, { status:503 })
        }
        return mock(input, init)
      }
      const args = { ...original, model:qwen }
      let error
      if (entry === 'Agent') {
        await assert.rejects(s.agent({ ...args, n:index }), err => { error = err.message; return true })
      } else {
        const card = await s.post('/tasks/edit', { ...args, params:{ n:index } })
        assert.equal(card.status, 'failed')
        error = card.error
      }
      assert.deepEqual(counts, { submits:1, downloads:index, uploads:0 })
      assert.match(error, new RegExp('下载第 ' + index + ' 张生成图片.*再次计费'))
      assert.doesNotMatch(error, /private-marker|体积诊断|Base64/)
      assert.match(describeStudioError(error).message, /再次计费/)
    }
  })

  test(entry + ' 改图后跨会话重开画布，底图和蒙版均来自原工作区，原件缺失时不提交', async t => {
    const s = await setup(t)
    // A registered image in B has the very same relative name as A's unlinked mask.
    await s.store.upsertNode({
      id:'mask-b', kind:'image', source:'upload', status:'completed', model:'local-upload', prompt:'',
      fileWorkspaceDir:s.other, filePath:join(s.other,'mask.png'), params:{}, position:{x:0,y:0}, createdAt:1,
    })
    const card = entry === 'Agent' ? await s.agent({ ...original, maskPath:maskRef.path })
      : await s.post('/tasks/edit', { ...original, params:{ _agentUnlinkedImageRefs:[maskRef] } })
    assert.equal(card.status, 'completed', card.error)
    assert.equal(card.params._agentUnlinkedImageRefs.find(r => r.role === 'mask').path, join(s.workspace, 'mask.png'))
    await s.reopen()
    const replay = await s.redo(card.id)
    assert.equal(replay.status, 'completed', replay.error)
    assert.equal(replay.fileWorkspaceDir, s.other)
    assert.equal(s.calls.images.length, 2)
    for (const sent of s.calls.images) {
      assert.equal(sent.images[0].image_url, inline(png))
      assert.equal(sent.mask.image_url, inline(png))
    }
    await unlink(join(s.workspace, 'mask.png'))
    const failed = await s.redo(card.id)
    assert.equal(failed.status, 'failed')
    assert.equal(s.calls.images.length, 2)
  })
}

test('历史相对蒙版仅按原工作区恢复，来源不明时标记待补并阻止重做', async t => {
  const s = await setup(t)
  const card = await s.agent({ ...original, maskPath:maskRef.path })
  const snapshot = JSON.parse(await readFile(s.board, 'utf8'))
  const legacy = snapshot.nodes.find(n => n.id === card.id)
  legacy.params._agentUnlinkedImageRefs.find(r => r.role === 'mask').path = maskRef.path
  snapshot.nodes.push({ ...legacy, id:'no-origin', fileWorkspaceDir:undefined })
  await writeFile(s.board, JSON.stringify(snapshot))
  const restored = await s.reopen()
  assert.equal(restored.getNode('no-origin').params._needsMask, true)
  const missing = await s.redo('no-origin')
  assert.match(missing.error, /重新添加蒙版/)
  assert.equal(s.calls.images.length, 1)
  const replay = await s.redo(card.id)
  assert.equal(replay.status, 'completed', replay.error)
  assert.equal(s.calls.images.at(-1).mask.image_url, inline(png))
})
