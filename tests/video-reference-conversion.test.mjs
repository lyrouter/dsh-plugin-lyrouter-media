import assert from 'node:assert/strict'
import test from 'node:test'
import { canvasReferences, planReferenceImages, videoCanvasWarning } from '../dist/canvas-params.js'
import { dimensionSource } from '../dist/canvas-dimensions.js'
import { safeDraftSettings } from '../dist/draft-storage.js'
import { makeMockStudio } from './helpers/polish-mock.mjs'

const model = 'bytedance/doubao-seedance-2.5-flash'
const five = ['first_frame', 'last_frame', 'reference_image', 'reference_image', 'reference_image']
const [a,b,c] = ['a','b','c'].map(name => 'https://assets.example.invalid/' + name + '.png')

test('高级参数和聊天历史转参考图时保留顺序、重复图片和音视频，不更改原始参数', () => {
  const extra = { first_frame:a, last_frame:b, reference_image:[c,c], seconds:5 }
  const params = { reference_audio:['clip.wav'], input_reference:'source.mp4' }
  const conversion = planReferenceImages(model, params, [], extra)
  assert.deepEqual(conversion, { params, extra:{ reference_image:[a,b,c,c], seconds:5 } })
  assert.equal(extra.first_frame, a)
  const refs = [a,b,c].map((path,i) => ({ role:five[i], index:0, path }))
  assert.deepEqual(planReferenceImages(model, { _agentUnlinkedVideoRefs:refs }, []).params, { reference_image:[a,b,c] })
  const mixed = planReferenceImages(model, { _agentUnlinkedVideoRefs:[refs[1],refs[2]] }, ['first_frame','reference_image'])
  assert.deepEqual(mixed.params._agentUnlinkedVideoRefs, [
    { path:b, role:'reference_image', index:1 }, { path:c, role:'reference_image', index:2 },
  ])
  assert.equal(refs[1].role,'last_frame')
})

test('无冲突、数量超限、渠道不支持、输入歧义或转换仍冲突时不提供快捷操作', () => {
  assert.equal(planReferenceImages(model, {}, five.slice(0,2)),undefined)
  assert.equal(planReferenceImages(model, {}, [...five,...Array(6).fill('reference_image')]),undefined)
  assert.equal(planReferenceImages('minimax/minimax-h3-max', {}, five),undefined)
  assert.equal(planReferenceImages(model, {}, five, { first_frame:b }),undefined)
  assert.equal(planReferenceImages(model, {}, five, { last_frame:[false] }),undefined)
  assert.equal(planReferenceImages('qwen/happywan', { reference_task_type:'extend' }, [...five,'video_reference']),undefined)
})

test('转换只改目标草稿，一次提交全部连线，过期操作与运行卡不改动', async t => {
  const studio = await makeMockStudio()
  t.after(() => studio.close())
  const {store} = studio
  await store.upsertNode({ id:'video',kind:'video',source:'canvas',model,params:{seconds:5},prompt:'保持图1，最后落在图2',
    position:{ x:300,y:0 },status:'draft',createdAt:Date.now() })
  const source = await studio.seedImage('same',{ x:0,y:0 },3)
  for(const [i,role] of five.slice(0,3).entries()) {
    await store.connectEdge({source:source.id,target:'video',role,sourceIndex:i})
  }
  const original = store.getIncomingEdges('video')
  const snapshot = original.map(e=>[e.id,e.role,e.sourceIndex])
  assert.equal(await store.convertVideoFrames('video',snapshot.slice(1),{}),undefined)
  await store.patchNode('video',{status:'running'})
  assert.equal(await store.convertVideoFrames('video',snapshot,{}),undefined)
  assert.deepEqual(store.getIncomingEdges('video'),original)
  await store.patchNode('video',{status:'draft'})
  const data = await store.convertVideoFrames('video',snapshot,{})
  assert.deepEqual(data.edges.map(e=>[e.id,e.role,e.sourceIndex]),snapshot.map(([id,_,i])=>[id,'reference_image',i]))
  assert.equal(data.node.dimensionSource,undefined)
  assert.equal(data.node.params.seconds,5)
  assert.equal(data.node.prompt,'保持图1，最后落在图2')
  assert.equal(await store.convertVideoFrames('video',snapshot,{}),undefined)
  assert.equal(studio.calls.videos.length,0)
})

test('内联尾帧不落盘，重开后提示补回，尾帧连线恢复 H3 画幅', () => {
  const item = {last_frame:'data:image/png;base64,YQ=='}
  const h3 = 'minimax/minimax-h3'
  const params = canvasReferences('video',item)
  assert.deepEqual(params,{_needsLastFrame:true})
  assert.deepEqual(safeDraftSettings({'video:h3':{params:{},extra:JSON.stringify(item)}})['video:h3'].params,params)
  assert.match(videoCanvasWarning(h3,params,[]),/重新添加尾帧/)
  assert.equal(videoCanvasWarning(h3,params,['last_frame']),undefined)
  assert.equal(dimensionSource(h3,'video',{},['last_frame']),'last')
})
