import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CanvasStore } from '../dist/canvas-store.js'

const card = i => ({
  id: 'n' + i, kind: 'image', status: 'draft', source: 'canvas',
  model: 'bytedance/doubao-seedream-5.5', params: {}, prompt: '合成素材画面和构图'.repeat(39),
  position: { x: i * 410, y: 0 }, createdAt: 100 + i,
})
const snapshot = nodes => JSON.stringify({ version: 1, nodes, edges: [], updatedAt: 1 })
const read = file => readFile(file, 'utf8')

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'lyrouter-board-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'lyrouter-board.json')
  return {
    root, file,
    create: () => new CanvasStore(root, 'outputs', { globalBoardPath: file }),
  }
}

test('concurrent first edits share the load and atomic saves never expose partial or stale boards', async t => {
  const { file, create } = await fixture(t)
  await writeFile(file, snapshot(Array.from({ length: 54 }, (_, i) => card(i))))
  const store = create()
  const expected = new Map()
  for (const parallel of [2, 4, 8]) {
    for (let round = 0; round < 4; round++) {
      let saving = true
      const saves = Array.from({ length: parallel }, (_, i) => {
        const prompt = (round % 2 ? '短' : '逐帧描述'.repeat(200)) + parallel + '-' + round + '-' + i
        expected.set('n' + i, prompt)
        return store.patchNode('n' + i, { prompt })
      })
      await Promise.all([
        Promise.all(saves).finally(() => { saving = false }),
        (async () => {
          // A reader opening the file mid-save must see a complete snapshot.
          do { assert.equal(JSON.parse(await read(file)).nodes.length, 54) } while (saving)
        })(),
      ])
      const reloaded = create()
      await reloaded.ensureLoaded()
      assert.equal(reloaded.getPersistenceWarning(), undefined)
      assert.equal(reloaded.getSnapshot().nodes.length, 54)
      for (const [id, value] of expected) assert.equal(reloaded.getNode(id).prompt, value)
    }
  }
})

test('corrupt main is archived byte-for-byte before a verified backup is restored', async t => {
  const { root, file, create } = await fixture(t)
  const store = create()
  await store.upsertNode(card(0))
  await store.upsertNode(card(1))
  await store.connectEdge({ source: 'n0', target: 'n1' })
  const previous = await read(file)
  await store.patchNode('n1', { prompt: '最后一次修改' })
  assert.equal(await read(file + '.bak'), previous)

  const damaged = Buffer.from([0x7b, 0x22, 0xff, 0x00])
  await writeFile(file, damaged)
  const restored = create()
  const warnings = []
  restored.subscribe(event => { if (event.type === 'board:warning') warnings.push(event.message) })
  await Promise.all(Array.from({ length: 8 }, () => restored.ensureLoaded()))
  assert.equal(warnings.length, 1)
  assert.match(restored.getPersistenceWarning(), /备份恢复/)
  assert.equal(restored.getSnapshot().nodes.length, 2)
  assert.equal(restored.getIncomingEdges('n1').length, 1)
  assert.equal(await read(file), previous)
  const archived = (await readdir(root)).filter(name => name.includes('.corrupt-'))
  assert.equal(archived.length, 1)
  assert.deepEqual(await readFile(join(root, archived[0])), damaged)
  await restored.patchNode('n0', { prompt: '恢复后修改' })
  assert.equal(JSON.parse(await read(file)).nodes[0].prompt, '恢复后修改')
  assert.equal(restored.getPersistenceWarning(), undefined)
})

test('an unreadable board blocks mutations instead of replacing user data with an empty or unrelated board', async t => {
  const { root, file, create } = await fixture(t)
  await mkdir(join(root, 'outputs'))
  await writeFile(join(root, 'outputs', 'board.json'), snapshot([card(8)]))
  for (const broken of ['', '{"nodes":', '{}', '{"nodes":[null],"edges":[]}']) {
    await writeFile(file, broken)
    await writeFile(file + '.bak', '{')
    const store = create()
    await store.ensureLoaded()
    assert.match(store.getPersistenceWarning(), /暂停写入/)
    assert.throws(() => store.assertWritable(), /暂停写入/)
    await assert.rejects(store.clearBoard(), /暂停写入/)
    await assert.rejects(store.upsertNode(card(9)), /暂停写入/)
    assert.equal(store.getSnapshot().nodes.length, 0)
    assert.equal(await read(file), broken)
    assert.equal(await read(file + '.bak'), '{')
  }
  const future = JSON.stringify({ version: 2, nodes: [], edges: [] })
  await writeFile(file, future)
  await writeFile(file + '.bak', snapshot([card(0)]))
  const store = create()
  await assert.rejects(store.clearBoard(), /暂停写入/)
  assert.equal(await read(file), future)
})

test('a failed save warns without losing a paid task, then a later save retries the full state', async t => {
  const { file, root, create } = await fixture(t)
  const original = snapshot([{ ...card(0), kind: 'video' }])
  await writeFile(file, original)
  const store = create()
  const warnings = []
  store.subscribe(event => { if (event.type === 'board:warning') warnings.push(event.message) })
  await store.ensureLoaded()
  // A directory prevents the atomic .bak rename even on privileged test runners.
  await mkdir(file + '.bak')
  await store.patchNode('n0', { status: 'running', taskId: 'mock-existing-job' })
  await store.patchNode('n0', { progress: 42 })
  assert.equal(store.getNode('n0').taskId, 'mock-existing-job')
  assert.equal(await read(file), original)
  assert.match(store.getPersistenceWarning(), /未保存到磁盘/)
  assert.throws(() => store.assertWritable(), /未保存到磁盘/)
  assert.equal(warnings.length, 1)
  assert.equal((await readdir(root)).some(entry => entry.endsWith('.tmp')), false)
  await rmdir(file + '.bak')
  await store.patchNode('n0', { progress: 70 })
  assert.equal(store.getPersistenceWarning(), undefined)
  store.assertWritable()
  const actual = JSON.parse(await read(file)).nodes[0]
  assert.equal(actual.taskId, 'mock-existing-job')
  assert.equal(actual.progress, 70)
})

test('a stale store cannot overwrite another live store, and workspace switches do not leak nodes', async t => {
  const { root, file, create } = await fixture(t)
  const local = new CanvasStore(root, 'outputs')
  await local.upsertNode(card(0))
  const shared = create()
  await shared.ensureLoaded()
  assert.equal(shared.getNode('n0').id, 'n0')
  const stale = create()
  await stale.ensureLoaded()
  await shared.patchNode('n0', { prompt: '新版内容' })
  await stale.upsertNode(card(1))
  assert.match(stale.getPersistenceWarning(), /其他窗口/)
  const reloaded = create()
  await reloaded.ensureLoaded()
  assert.equal(reloaded.getNode('n1'), undefined)
  assert.equal(reloaded.getNode('n0').prompt, '新版内容')
  await assert.rejects(stale.clearBoard(), /其他窗口/)
  local.setWorkspaceDir(join(root, 'other'))
  await local.upsertNode(card(2))
  assert.deepEqual(local.getSnapshot().nodes.map(n => n.id), ['n2'])
  assert.equal(JSON.parse(await read(file)).nodes[0].prompt, '新版内容')
})

test('a save conflict blocks new generation but an accepted job can still report completion', async t => {
  const { file, create } = await fixture(t)
  const store = create()
  await store.upsertNode({ ...card(0), kind: 'video', status: 'running', taskId: 'paid-1' })
  const external = snapshot([card(1)])
  await writeFile(file, external)
  const owner = new AbortController()
  store.registerTaskController('n0', owner)
  await store.patchNode('n0', { progress: 42 }, owner)
  assert.throws(() => store.assertWritable(), /其他窗口/)
  await store.patchNode('n0', { status: 'completed' }, owner, 'paid-1')
  assert.equal(store.getNode('n0').status, 'completed')
  const agent = { ...card(2), kind: 'video', source: 'agent', status: 'running', taskId: 'paid-2' }
  await store.upsertNode(agent)
  await store.connectEdge({ source: 'n0', target: agent.id })
  await store.patchNode(agent.id, { status: 'completed' }, undefined, 'paid-2')
  assert.equal(store.getNode(agent.id).status, 'completed')
  assert.equal(await read(file), external)
})
