import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { audioSlots } from '../dist/audio-references.js'
import { canvasInputRole, runningRequestKey } from '../dist/canvas-dimensions.js'
import { CanvasStore } from '../dist/canvas-store.js'
import { createCanvasActionTool } from '../dist/tools/canvas-action.js'

const video = (id = 'target', params = {}) => ({
  id, kind: 'video', source: 'canvas', status: 'draft', model: 'qwen/happywan', params, prompt: '',
  position: { x: 480, y: 0 }, createdAt: 2,
})
const bytes = Buffer.alloc(48, 37)
const audio = (path, id = 'sound') => ({
  id, kind: 'audio', source: 'upload', status: 'completed', model: 'local-upload', params: {},
  prompt: 'sample.wav', filePaths: [path], durationMs: 3000, sha256: createHash('sha256').update(bytes).digest('hex'),
  position: { x: 0, y: 0 }, createdAt: 1,
})
const read = path => readFile(path, 'utf8')
const snapshot = nodes => JSON.stringify({ version: 1, nodes, edges: [], updatedAt: 1 })
const publicClip = 'https://example.org/voice.mp3'
const connect = { source: 'sound', target: 'target' }
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lyrouter-audio-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'lyrouter-board.json')
  const path = join(root, 'upload-20261225-000000-00aa.wav')
  await writeFile(path, bytes)
  const create = () => new CanvasStore(root, 'outputs', { globalBoardPath: file })
  return { root, file, path, backup: join(root, 'lyrouter-board.v1.bak'), create, store: create() }
}

test('plain legacy audio stays v1 until the first audio card, then the exact v1 backup is kept once', async t => {
  const { file, backup, store, create, path } = await fixture(t)
  const legacy = snapshot([video('target', { reference_audio: [publicClip] })])
  await writeFile(file, legacy)
  await store.ensureLoaded()
  assert.equal(await read(file), legacy)
  assert.deepEqual(store.getNode('target').params.reference_audio, [publicClip])
  await store.updatePositions({ target: { x: 8, y: 6 } })
  const before = await read(file)
  assert.equal(JSON.parse(before).version, 1)
  await assert.rejects(read(backup), { code: 'ENOENT' })
  await store.upsertNode(audio(path))
  assert.equal(JSON.parse(await read(file)).version, 2)
  assert.equal(await read(backup), before)
  const next = create()
  await next.ensureLoaded()
  assert.equal(next.getNode('sound').durationMs, 3000)
  await next.clearBoard()
  assert.equal(JSON.parse(await read(file)).version, 2)
  // A manual rollback to v1 and another upgrade must not replace the original.
  await writeFile(file, legacy)
  const restored = create()
  await restored.upsertNode(video('new', { _audioSlots: [{ slotId: 'a', kind: 'url', url: publicClip }] }))
  assert.equal(JSON.parse(await read(file)).version, 2)
  assert.equal(await read(backup), before)
})

test('moving a legacy card preserves an exact v1 backup before saving nonportable audio as missing', async t => {
  for (const path of ['voice.mp3', publicClip + '?X-Amz-Signature=offline']) {
    const { file, backup, store, create } = await fixture(t)
    const original = snapshot([video('target', { reference_audio: [path] })])
    await writeFile(file, original)
    await store.ensureLoaded()
    assert.equal(await read(file), original)
    await store.updatePositions({ target: { x: 10, y: 20 } })
    assert.equal(await read(backup), original)
    const saved = JSON.parse(await read(file))
    assert.equal(saved.version, 2)
    assert.equal(saved.nodes[0].params.reference_audio, undefined)
    assert.equal(JSON.stringify(saved).includes(path), false)
    const reopened = create()
    await reopened.ensureLoaded()
    assert.deepEqual(audioSlots(reopened.getNode('target').params).map(s => s.kind), ['missing'])
  }
})

test('failed v1 backup blocks overwrite, later edits retry the complete graph', async t => {
  const { file, backup, store, path } = await fixture(t)
  const legacy = snapshot([video()])
  await writeFile(file, legacy)
  await mkdir(backup)
  await store.upsertNode(audio(path))
  assert.match(store.getPersistenceWarning(), /未保存/)
  assert.equal(await read(file), legacy)
  await rm(backup, { recursive: true })
  await store.updatePositions({ sound: { x: 42, y: 9 } })
  assert.equal(store.getPersistenceWarning(), undefined)
  assert.equal(await read(backup), legacy)
  assert.equal(JSON.parse(await read(file)).version, 2)
})

test('AUD-19 empty controls do not upgrade v1 and recovery of the first v2 write cannot downgrade it', async t => {
  const { file, backup, store, path, create } = await fixture(t)
  await store.upsertNode(video('target', { _audioSlots: [] }))
  const legacy = await read(file)
  assert.equal(JSON.parse(legacy).version, 1)
  assert.doesNotMatch(legacy, /_audioSlots/)
  await store.upsertNode(audio(path))
  assert.equal(await read(backup), legacy)
  await writeFile(file, '{')
  const restored = create()
  await restored.ensureLoaded()
  assert.match(restored.getPersistenceWarning(), /恢复/)
  assert.equal(restored.getSnapshot().version, 2)
  assert.equal(restored.getNode('sound').filePath, path)
  assert.equal(await read(backup), legacy)
})

test('transient audio is redacted in every card state, including the submitted params of completed cards', async t => {
  const { file, store, create } = await fixture(t)
  const params = { reference_audio: [publicClip, 'data:audio/wav;base64,dW5zYWZl', 'https://example.org/x?X-Amz-Signature=private', './old.mp3'] }
  for (const status of ['draft', 'pending', 'running', 'failed', 'completed']) {
    await store.upsertNode({ ...video(status, params), status })
  }
  for (const name of [file, file + '.bak']) {
    const raw = await read(name)
    assert.doesNotMatch(raw, /dW5zYWZl|Signature|old\.mp3|reference_audio/)
    for (const node of JSON.parse(raw).nodes) {
      assert.deepEqual(node.params._audioSlots.map(s => s.kind), ['url', 'missing', 'missing', 'missing'])
    }
  }
  const next = create()
  await next.ensureLoaded()
  assert.equal(next.getNode('completed').params._audioSlots[0].url, publicClip)
})

test('audio is import-only, valid only as a video reference, and batch validation is atomic', async t => {
  const { path, store } = await fixture(t)
  await assert.rejects(store.upsertNode({ ...audio(path), status: 'draft' }))
  await assert.rejects(store.createDraftWithEdges(audio(path), []))
  await store.upsertNode(audio(path))
  await assert.rejects(store.patchNode('sound', { filePath: path + '.changed' }))
  await store.upsertNode({ ...video('image'), kind: 'image', model: 'openai/gpt-image-2' })
  await store.upsertNode({ ...video('max'), model: 'minimax/minimax-h3-max' })
  await store.upsertNode(video())
  for (const item of [
    { ...connect, target: 'image' }, { ...connect, target: 'max' },
    { ...connect, role: 'first_frame' }, { ...connect, sourceIndex: 1 },
    { source: 'image', target: 'sound' }, { ...connect, source: 'image', role: 'reference_audio' },
  ]) await assert.rejects(store.connectEdge(item))
  assert.equal(canvasInputRole('video', 'audio'), 'reference_audio')
  assert.equal(store.assignDefaultRole('target', 'sound'), 'reference_audio')
  await assert.rejects(store.createDraftWithEdges(video('invalid'), [{ sourceNodeId: 'sound' }, { sourceNodeId: 'gone' }]))
  assert.equal(store.getNode('invalid'), undefined)
  assert.deepEqual(store.getSnapshot().edges, [])
  const { edges } = await store.createDraftWithEdges(video('batch'), [{ sourceNodeId: 'image' }, { sourceNodeId: 'sound' }])
  assert.deepEqual(edges.map(e => e.role), ['reference_image', 'reference_audio'])
  await assert.rejects(store.updateEdgeRole(edges[0].id, 'reference_audio'))
  await assert.rejects(store.updateEdgeRole(edges[1].id, 'first_frame'))
})

test('batch additions on an existing draft are all-or-nothing, including the model count limit', async t => {
  const { store, file, path } = await fixture(t)
  await store.upsertNode({ ...video('target', { reference_audio: [publicClip, publicClip] }), model: 'minimax/minimax-h3' })
  await store.upsertNode({ ...video('pic'), kind: 'image', model: 'openai/gpt-image-2' })
  await store.upsertNode(audio(path))
  await store.upsertNode(audio(path, 'other'))
  const before = await read(file)
  const observed = []
  store.subscribe(event => {
    if (event.type === 'edge:upsert') observed.push([store.getIncomingEdges('target').length, audioSlots(store.getNode('target').params).length])
  })
  const items = [{ sourceNodeId: 'pic' }, { sourceNodeId: 'sound' }]
  await assert.rejects(store.connectBatch('target', [...items, { sourceNodeId: 'other' }]), /最多支持 3 段/)
  await assert.rejects(store.connectBatch('target', [...items, { sourceNodeId: 'missing' }]))
  assert.deepEqual(observed, [])
  assert.equal(await read(file), before)
  assert.equal(store.getIncomingEdges('target').length, 0)
  assert.deepEqual(store.getNode('target').params.reference_audio, [publicClip, publicClip])
  const edges = await store.connectBatch('target', [...items, items[1]])
  assert.deepEqual(edges.map(e => e.role), ['reference_image', 'reference_audio'])
  assert.deepEqual(await store.connectBatch('target', items), edges)
  assert.deepEqual(observed, [[2, 3], [2, 3]])
  assert.equal(audioSlots(store.getNode('target').params)[2].edgeId, edges[1].id)
})

test('wired A, URL B, wired A survive a branch and restart; detach removes only one slot and reindexes only audio', async t => {
  const { path, store, create } = await fixture(t)
  await store.upsertNode(audio(path))
  await store.upsertNode(video())
  const edge = await store.connectEdge(connect)
  assert.equal((await store.connectEdge(connect)).id, edge.id)
  assert.equal('audioSlotId' in edge, false)
  const first = audioSlots(store.getNode('target').params)
  assert.equal(first.length, 1)
  await store.patchNode('target', { params: { _audioSlots: [...first, { kind: 'url', slotId: 'b', url: publicClip }] } })
  const last = await store.connectEdge({ ...connect, preserveSlot: true })
  assert.notEqual(last.id, edge.id)
  const original = store.getNode('target')
  const prompt = '@图1|@音频1|@音频2|@视频2|@音频3|@音频10'
  const copy = { ...original, id: 'copy', prompt }
  await assert.rejects(store.createDraftWithEdges(copy, [{ sourceNodeId: 'sound', edgeId: edge.id }]))
  const { node, edges } = await store.createDraftWithEdges(copy, [last, edge].map(e => ({ sourceNodeId: e.source, edgeId: e.id })))
  assert.equal('reference_audio' in node.params, false)
  assert.deepEqual(audioSlots(node.params).map(s => s.edgeId ?? s.url), [edges[1].id, publicClip, edges[0].id])
  assert.ok(edges.every(e => e.id !== edge.id && e.id !== last.id))
  const next = create()
  await next.ensureLoaded()
  const slots = audioSlots(next.getNode('copy').params)
  assert.deepEqual(slots, audioSlots(node.params))
  await assert.rejects(next.patchNode('copy', { params: original.params }))
  await next.patchNode('copy', { params: { seconds: 5 } })
  assert.deepEqual(audioSlots(next.getNode('copy').params), slots)
  await next.deleteEdge(edges[1].id)
  assert.equal(next.getNode('copy').prompt, '@图1||@音频1|@视频2|@音频2|@音频10')
  await next.patchNode('copy', { params: { _audioSlots: [slots[2], slots[1]] } })
  assert.equal(next.getNode('copy').prompt, '@图1||@音频2|@视频2|@音频1|@音频10')
  await next.patchNode('copy', { params: { _audioSlots: [slots[1]] } })
  assert.equal(next.getEdge(edges[0].id), undefined)
  assert.equal(next.getIncomingEdges('target').length, 2)
  assert.equal(next.getIncomingEdges('copy').length, 0)
})

test('running submission key ignores slot IDs, branch edge IDs and metadata but keeps audio content and order', () => {
  const wired = { slotId: 'one', kind: 'wired', edgeId: 'e1', durationMs: 2300 }
  const other = { slotId: 'two', kind: 'url', url: publicClip }
  const key = slots => runningRequestKey(undefined, { _audioSlots: slots }, [], id => id === 'e3' ? 'different' : 'same')
  assert.equal(key([wired, other]), key([{ ...wired, slotId: 'fresh', edgeId: 'e2', durationMs: 3000 }, other]))
  assert.notEqual(key([wired, other]), key([other, wired]))
  assert.notEqual(key([wired]), key([{ ...wired, edgeId: 'e3' }]))
  assert.equal(key([]), runningRequestKey(undefined, {}, []))
})

test('deleting an audio source keeps a referenced file, slot position and historical prompt intact', async t => {
  const { path, store, create } = await fixture(t)
  await store.upsertNode(audio(path))
  await store.upsertNode(video('target', { reference_audio: [publicClip] }))
  await store.connectEdge(connect)
  const prompt = '@音频1 @音频2'
  await store.patchNode('target', { status: 'completed', prompt })
  const { preservedFiles } = await store.deleteNode('sound', { deleteFiles: true })
  assert.deepEqual(preservedFiles, [path])
  assert.deepEqual(await readFile(path), bytes)
  const next = create()
  await next.ensureLoaded()
  const target = next.getNode('target')
  assert.equal(target.prompt, prompt)
  assert.deepEqual(audioSlots(target.params).map(s => s.kind), ['url', 'missing'])
  assert.deepEqual(next.getIncomingEdges('target'), [])
})

test('AUD-20 removal is atomic for multiple cards, including a request awaiting its paid task ID', async t => {
  const { path, store, create } = await fixture(t)
  await store.upsertNode(audio(path))
  const refs = [{ sourceNodeId: 'sound' }, { sourceNodeId: 'sound' }]
  const { node, edges } = await store.createDraftWithEdges(video('waiting'), refs)
  const { edges: completedEdges } = await store.createDraftWithEdges(video('done'), refs.slice(0, 1))
  await store.patchNode('done', { status: 'completed', taskId: 'old', filePath: path + '.mp4' })
  await store.patchNode('waiting', { status: 'running' })
  const controller = new AbortController()
  store.registerTaskController('waiting', controller)
  await assert.rejects(store.deleteEdge(edges[0].id), /新建版本/)
  await assert.rejects(store.deleteEdge(completedEdges[0].id), /新建版本/)
  const events = [], states = []
  const unsubscribe = store.subscribe(event => {
    events.push(event)
    states.push([store.getSnapshot().edges.length, ...['done', 'waiting'].map(id =>
      audioSlots(store.getNode(id).params).filter(s => s.kind === 'missing').length)])
  })
  const result = await store.deleteNode('sound', { deleteFiles: true })
  unsubscribe()
  assert.deepEqual(result.preservedFiles, [path])
  assert.equal(controller.signal.aborted, false)
  assert.deepEqual(events.filter(e => e.type === 'node:upsert').map(e => e.node.id).sort(), ['done', 'waiting'])
  assert.equal(events.filter(e => e.type === 'edge:delete').length, 3)
  for (const state of states) assert.deepEqual(state, [0, 1, 2])
  // Simulate the API returning the task ID and old submitted references after removal.
  await store.patchNode('waiting', { taskId: 'accepted', params: { ...node.params, seconds: 6 } }, controller)
  const fresh = create()
  await fresh.ensureLoaded()
  assert.equal(fresh.getNode('done').filePath, path + '.mp4')
  assert.equal(fresh.getNode('done').taskId, 'old')
  assert.equal(fresh.getNode('waiting').taskId, 'accepted')
  assert.equal(fresh.getNode('waiting').errorCode, 'VIDEO_POLL_FAILED')
  assert.equal(fresh.getNode('waiting').params.seconds, 6)
  assert.deepEqual(audioSlots(fresh.getNode('waiting').params).map(s => s.kind), ['missing', 'missing'])
})

test('AUD-12/20 Agent cannot treat audio as an image, or report an out-of-scope file as deleted', async t => {
  const { path, root, store } = await fixture(t)
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = join(root, 'dsh')
  t.after(() => { if (originalHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = originalHome })
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const ctx = { get: key => key === 'workingDirectory' ? { ensure: async () => workspace } : undefined }
  const tool = createCanvasActionTool(ctx, { outputDir: 'outputs', defaultVideoModel: 'qwen/happywan' }, store)
  const run = args => tool.execute(args, { agent: {} })
  await store.upsertNode(audio(path))
  await assert.rejects(run({ action: 'create_draft', sourceNodeId: 'sound', kind: 'image' }))
  await assert.rejects(run({ action: 'create_draft', kind: 'audio' }))
  assert.equal(store.getSnapshot().nodes.length, 1)
  const { nodeId, edgeId } = await run({ action: 'create_draft', kind: 'video', sourceNodeId: 'sound' })
  assert.equal(store.getEdge(edgeId).role, 'reference_audio')
  assert.equal(audioSlots(store.getNode(nodeId).params)[0].edgeId, edgeId)
  await run({ action: 'disconnect_edge', edgeId })
  assert.deepEqual(audioSlots(store.getNode(nodeId).params), [])
  const res = await run({ action: 'delete_node', nodeId: 'sound', deleteFiles: true })
  assert.deepEqual(res.preservedFiles, [path])
  assert.match(res.summary, /已保留/)
  assert.doesNotMatch(res.summary, /已删除/)
  assert.deepEqual(await readFile(path), bytes)
})

test('only an unshared, unchanged plugin import may be deleted with the file option', async t => {
  const { root, path, store } = await fixture(t)
  const original = join(root, 'voice.wav')
  await writeFile(original, bytes)
  await store.upsertNode(audio(original))
  assert.deepEqual((await store.deleteNode('sound', { deleteFiles: true })).preservedFiles, [original])
  await store.upsertNode(audio(path))
  await writeFile(path, 'changed')
  assert.deepEqual((await store.deleteNode('sound', { deleteFiles: true })).preservedFiles, [path])
  await writeFile(path, bytes)
  await store.upsertNode(audio(path))
  await store.upsertNode(video('local', { reference_audio: [path] }))
  assert.deepEqual((await store.deleteNode('sound', { deleteFiles: true })).preservedFiles, [path])
  await store.deleteNode('local')
  await store.upsertNode(audio(path))
  assert.deepEqual((await store.deleteNode('sound', { deleteFiles: true })).deletedFiles, [path])
  await assert.rejects(read(path), { code: 'ENOENT' })
  assert.deepEqual(await readFile(original), bytes)
})
