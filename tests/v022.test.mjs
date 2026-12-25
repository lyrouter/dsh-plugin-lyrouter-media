import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CanvasStore } from '../dist/canvas-store.js'
import { resolveConfig } from '../dist/config.js'
import { loadEffectiveImageHostState, describeImageHostStatus } from '../dist/image-host/config.js'
import { createLyRouterAssetsAdapter, validateOfficialAsset } from '../dist/image-host/providers/lyrouter-assets.js'
import { createVersionChecker } from '../dist/server/version-check.js'
import { applyWatermark } from '../dist/param-profiles.js'

const fixture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64')
const key = 'sk-test-only'
const id = 'asset_0123456789abcdef0123456789abcdef'
const url = 'https://storage.lyrouter.com/ready/example.png?signature=a%2Bb%2F&token=mock'
const future = minutes => new Date(Date.now() + minutes*60000).toISOString()
const file = {bytes:fixture,mime:'image/png',kind:'image'}

test('official upload retries the original presign, confirms ambiguous storage write, preserves exact signed URL', async t => {
  const original = globalThis.fetch
  t.after(()=>{globalThis.fetch=original})
  const requests=[]
  let presigns=0
  globalThis.fetch=async (target, init)=>{
    requests.push([target,init])
    if (target.endsWith('/presign')) {
      if (!presigns++) throw new Error('lost response')
      return Response.json({id,status:'pending',upload:{method:'POST',url:'https://storage.lyrouter.com/',fields:{key:'pending/example','Content-Type':'image/png',policy:'test-policy'},expires_at:future(5)},complete_by:future(20)})
    }
    if (target==='https://storage.lyrouter.com/') {
      assert.equal(init.headers,undefined)
      assert.equal(init.credentials,'omit')
      assert.equal(init.redirect,'manual')
      assert.deepEqual([...init.body.keys()],['key','Content-Type','policy','file'])
      assert.deepEqual(Buffer.from(await init.body.get('file').arrayBuffer()),fixture)
      return new Response(null,{status:409})
    }
    assert.ok(target.endsWith('/complete'))
    assert.equal(init.body,undefined)
    assert.equal(init.headers.Authorization,'Bearer '+key)
    return Response.json({id,status:'ready',type:'image',content_type:'image/png',size:fixture.length,url,download_expires_at:future(60),expires_at:future(120)})
  }
  const adapter=createLyRouterAssetsAdapter(key)
  const object=await adapter.upload(file)
  assert.equal((await adapter.getReadUrl(object,3600)).url,url)
  assert.equal(requests.length,4)
  assert.equal(requests[0][1].headers['Idempotency-Key'],requests[1][1].headers['Idempotency-Key'])
  assert.equal(requests[0][1].body,requests[1][1].body)
})

test('official upload rejects foreign storage origin and expired download, enforces media-specific limits',async t=>{
  const original=globalThis.fetch
  t.after(()=>{globalThis.fetch=original})
  for(const [kind,mime,limit] of [['image','image/png',20],['video','video/mp4',100],['audio','audio/wav',50]]) {
    assert.doesNotThrow(()=>validateOfficialAsset(kind,mime,limit*1024*1024))
    assert.throws(()=>validateOfficialAsset(kind,mime,limit*1024*1024+1))
  }
  assert.throws(()=>validateOfficialAsset('image','image/gif',100))
  let count=0
  globalThis.fetch=async ()=>{count++;return Response.json({id,status:'pending',upload:{method:'POST',url:'https://storage.lyrouter.com.evil.test/',fields:{'Content-Type':'image/png'},expires_at:future(5)},complete_by:future(20)})}
  await assert.rejects(()=>createLyRouterAssetsAdapter(key).upload(file),/无效/)
  assert.equal(count,1)
  globalThis.fetch=async target => {
    if(target.endsWith('/presign'))return Response.json({id,status:'pending',upload:{method:'POST',url:'https://storage.lyrouter.com/',fields:{'Content-Type':'image/png'},expires_at:future(5)},complete_by:future(20)})
    if(target.endsWith('/complete'))return Response.json({id,status:'ready',type:'image',content_type:'image/png',size:fixture.length,url,download_expires_at:future(-1),expires_at:future(120)})
    return new Response(null,{status:204})
  }
  await assert.rejects(()=>createLyRouterAssetsAdapter(key).upload(file),/过期/)
  count=0
  globalThis.fetch=async()=>{count++;return Response.json({error:{code:'quota_exceeded',retryable:true}},{status:429})}
  await assert.rejects(()=>createLyRouterAssetsAdapter(key).upload(file),/额度/)
  assert.equal(count,1)
})

test('migration preserves explicit choices, old temp switches to official auto, bad JSON stays disabled',async t=>{
  const prior=process.env.DSH_HOME
  const priorKey=process.env.LYROUTER_API_KEY
  const root=await mkdtemp(join(tmpdir(),'lyr022-config-'))
  t.after(async()=>{if(prior===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=prior;if(priorKey===undefined)delete process.env.LYROUTER_API_KEY;else process.env.LYROUTER_API_KEY=priorKey;await rm(root,{recursive:true,force:true})})
  process.env.DSH_HOME=root
  process.env.LYROUTER_API_KEY=key
  const cfg=resolveConfig().imageHost
  const path=join(root,'lyrouter-image-host.json')
  assert.equal((await loadEffectiveImageHostState(cfg)).config.provider,'lyrouter-assets')
  const status=await describeImageHostStatus({get(){return undefined}},cfg)
  assert.equal(status.configured,true)
  assert.equal(status.requiresPerUseConsent,false)
  for(const [input, provider,mode] of [
    [{provider:'free-temp',uploadMode:'always-host'},'lyrouter-assets','auto'],
    [{provider:'free-temp',uploadMode:'data-uri-only'},'lyrouter-assets','data-uri-only'],
    [{provider:'none',uploadMode:'auto'},'none','auto'],
    [{provider:'oss',uploadMode:'always-host',bucket:'test'},'oss','always-host'],
    [{provider:'unknown'},'none','auto'],
  ]) {
    await writeFile(path,JSON.stringify(input))
    const loaded=await loadEffectiveImageHostState(cfg)
    assert.equal(loaded.config.provider,provider)
    assert.equal(loaded.config.uploadMode,mode)
  }
  await writeFile(path,'{invalid')
  assert.equal((await loadEffectiveImageHostState(cfg)).config.provider,'none')
  assert.ok((await loadEffectiveImageHostState(cfg)).migrationNotice)
})

test('version cache official priority, failure backoff, manual coalescing and withdrawal',async t=>{
  const orig=globalThis.fetch
  const origNow=Date.now
  t.after(()=>{globalThis.fetch=orig;Date.now=origNow})
  let now=origNow(),count=0,official='0.2.3',mirror='0.2.2'
  Date.now=()=>now
  globalThis.fetch=async target=>{
    count++
    const value=target.includes('npmjs')?official:mirror
    if(!value)throw new Error('offline')
    return Response.json({name:'dsh-plugin-lyrouter-media',version:value})
  }
  const check=createVersionChecker('0.2.2')
  const [first,second]=await Promise.all([check(),check(true)])
  assert.equal(count,2)
  assert.deepEqual(first,second)
  assert.equal(first.hasUpdate,true)
  assert.equal(first.mirrorLagging,true)
  now+=29*60000
  assert.equal((await check()).retryAfterMs,60000)
  assert.equal(first.retryAfterMs,30*60000)
  assert.equal(count,2)
  official=mirror=undefined
  now+=60000
  const failed=await check()
  assert.equal(failed.state,'unavailable')
  assert.equal(failed.hasUpdate,true)
  assert.equal(failed.lastSuccessAt,first.lastSuccessAt)
  assert.equal(failed.retryAfterMs,60000)
  assert.equal(count,4)
  now+=45000
  assert.equal((await check()).retryAfterMs,15000)
  assert.equal(count,4)
  official='0.2.2';mirror='0.2.4'
  now+=15000
  const recovered=await check()
  assert.equal(recovered.state,'latest')
  assert.equal(recovered.hasUpdate,false)
  assert.equal(recovered.latestVersion,'0.2.2')
  official=undefined
  const backup=await check(true)
  assert.equal(backup.registry,'npmmirror')
  assert.equal(backup.latestVersion,'0.2.4')
})

test('watermark is model-scoped, defaults false, and retains explicit boolean',()=>{
  for(const [model,video,explicit,extra,expected] of [
    ['alibaba/qwen-image-2.0',false,undefined,{}, {watermark:false}],
    ['bytedance/doubao-seedance-2.5',true,true,{}, {watermark:true}],
    ['minimax/minimax-h3-image',false,undefined,{aigc_watermark:true},{aigc_watermark:true}],
    ['minimax/minimax-h3-image',false,false,{aigc_watermark:true},{aigc_watermark:false}],
    ['openai/gpt-image-2',false,true,{watermark:true},{}],
    ['unknown/model',false,undefined,{},{}],
  ]) {
    const p={watermark:true,aigc_watermark:true}
    applyWatermark(p,model,video,explicit,extra)
    assert.deepEqual(p,expected)
  }
})

test('relation layout groups interleaved branches, handles merge, cycle and isolated nodes, is idempotent',async t=>{
  const root=await mkdtemp(join(tmpdir(),'lyr022-layout-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const store=new CanvasStore(root,'outputs')
  const ids=['A','B','A1','B1','A2','B2','A1v','A1frame','A1edit','merge','C1','C2','alone']
  for (const [index,id] of ids.entries()) await store.upsertNode({id,kind:id==='A1v'?'video':'image',status:'draft',prompt:id,model:'test',params:{},source:'canvas',position:{x:index*10,y:index*10},createdAt:index})
  for(const [source,target] of [['A','A1'],['A','A2'],['A1','A1v'],['A1v','A1frame'],['A1frame','A1edit'],['B','B1'],['B','B2'],['A1','merge'],['A2','merge'],['C1','C2'],['C2','C1']]) await store.connectEdge({source,target,role:'edit_source'})
  const one=await store.autoRelayout()
  const pos=Object.fromEntries(one.nodes.map(n=>[n.id,n.position]))
  assert.ok(Math.max(...['A','A1','A2','A1v','A1frame','A1edit','merge'].map(id=>pos[id].y))<Math.min(...['B','B1','B2'].map(id=>pos[id].y)))
  assert.ok(pos.merge.x>pos.A1.x&&pos.merge.x>pos.A2.x)
  assert.equal(pos.C1.x,pos.C2.x)
  assert.ok(pos.alone.y>pos.C1.y)
  assert.equal(new Set(one.nodes.map(n=>n.position.x+','+n.position.y)).size,ids.length)
  const two=await store.autoRelayout()
  assert.deepEqual(Object.fromEntries(two.nodes.map(n=>[n.id,n.position])),pos)
})

test('desktop entry registers shared main and right panels, respects old slots and cleans up', async()=>{
  const { runInNewContext } = await import('node:vm')
  const { createRequire } = await import('node:module')
  const { readFile } = await import('node:fs/promises')
  const require = createRequire(import.meta.url)
  const code = await readFile(new URL('../dist/client/dsh-entry.js',import.meta.url),'utf8')
  let plugin, mount, onMessage
  const messages=[]
  const frame={
    contentWindow:{postMessage(data){messages.push(data)}},
    closest(){return {dataset:{sidebarRightPanel:'normal'}}},
    offsetWidth:100,offsetHeight:100,getClientRects:()=>[{}],
    addEventListener(){},removeEventListener(){},
  }
  const react={
    createElement:(tag,props)=>typeof tag==='function'?tag(props):props,
    useRef:()=>({current:frame}),useEffect:fn=>{mount=fn},useLayoutEffect:fn=>fn(),
  }
  const window={
    location:new URL('https://host.test/'),
    addEventListener(k,fn){if(k==='message')onMessage=fn},
    removeEventListener(k){if(k==='message')onMessage=undefined},
    __ModuleLoader__:{load(def){plugin=def.factory(id=>id==='react'?react:require(id))}},
  }
  runInNewContext(code,{window,URL,requestAnimationFrame:fn=>fn(),IntersectionObserver:class {
    constructor(cb){this.cb=cb} observe(){this.cb([{isIntersecting:true}])} disconnect(){}
  }})
  for (const supportsMain of [true,false]) {
    const registered=[]
    const disposers=[]
    let opened, toggled, sessionId, selected, right, layout
    const defaultNavigation = supportsMain ? {openBundle:id=>{opened=id}} : undefined
    let navigation = defaultNavigation
    const ctx={
      get pluginNavigation(){throw new Error('cannot get property "pluginNavigation" without inject')},
      get sidebarRight(){throw new Error('cannot get property "sidebarRight" without inject')},
      get(name){
        if(name==='pluginNavigation')return navigation
        if(name==='uiSession')return {adapter:{current:{getSnapshot:()=>({key:sessionId})}}}
        if(name==='layout')return layout
        if(name==='sidebarRight' && right)return right
        assert.equal(name,'sidebarRight')
        return {focusedTarget:()=>frame,toggleFullscreen:target=>{toggled=target}}
      },
      effect(fn){disposers.push(fn())},
      slots:{
        inject(name,fn){return !supportsMain&&name==='main'?()=>{}:fn()},
        register(def,component){const value={def,component};registered.push(value);return()=>registered.splice(registered.indexOf(value),1)},
      },
      sidebarRightTabs:{register(def){const value={def};registered.push(value);return()=>registered.splice(registered.indexOf(value),1)}},
    }
    plugin.apply(ctx)
    const main=registered.find(item=>item.def.name==='main')
    const left=registered.find(item=>item.def.name==='sidebar.panellist')
    assert.equal(Boolean(main),supportsMain)
    assert.equal(Boolean(left),supportsMain)
    if (supportsMain) {
      assert.equal(left.def.order,20)
      assert.equal(left.def.label(),'LYRouter Studio')
      assert.equal(main.def.key,left.def.id)
    }
    assert.ok(registered.some(item=>item.def.name==='sidebar.right.pane.tab'))
    assert.ok(registered.some(item=>item.def.kind==='lyrouter-studio'&&item.def.title()==='LYRouter Studio'))
    for(const panel of registered.filter(x=>['main','sidebar.right.pane.tab'].includes(x.def.name))){
      messages.length=0
      const isMain=panel.def.name==='main'
      const props=panel.component()
      assert.ok(props.src.endsWith(isMain?'?mode=main':'?mode=right'))
      const unmount=mount()
      const send=data=>onMessage({origin:window.location.origin,source:frame.contentWindow,data})
      send({type:'lyrouter:query-fullscreen'})
      assert.equal(messages[0].canNavigate,supportsMain)
      assert.equal(messages.some(m=>m.type==='lyrouter:fullscreen-state'),!isMain)
      opened=undefined
      onMessage({origin:'https://other.test',source:frame.contentWindow,data:{type:'lyrouter:open-plugin'}})
      onMessage({origin:window.location.origin,source:{},data:{type:'lyrouter:open-plugin'}})
      assert.equal(opened,undefined)
      send({type:'lyrouter:open-plugin'})
      assert.equal(opened,supportsMain?'dsh-plugin-lyrouter-media':undefined)
      assert.equal(messages.some(m=>m.type==='lyrouter:plugin-navigation-failed'),!supportsMain)
      for(const openBundle of [undefined,()=>{throw Error('detail unavailable')}]) {
        opened=undefined
        navigation={openBundle,openList(){opened='installed'}}
        send({type:'lyrouter:query-fullscreen'})
        assert.equal(messages.filter(m=>m.type==='lyrouter:host-state').at(-1).canNavigate,true)
        send({type:'lyrouter:open-plugin'})
        assert.equal(opened,'installed')
      }
      navigation={}
      send({type:'lyrouter:query-fullscreen'})
      assert.equal(messages.filter(m=>m.type==='lyrouter:host-state').at(-1).canNavigate,false)
      navigation={openList(){throw Error('host unavailable')}}
      send({type:'lyrouter:open-plugin'})
      assert.equal(messages.at(-1).type,'lyrouter:plugin-navigation-failed')
      navigation=defaultNavigation
      toggled=undefined
      send({type:'lyrouter:set-fullscreen',fullscreen:true})
      assert.equal(toggled,isMain?undefined:frame)
      unmount()
      assert.equal(onMessage,undefined)
    }
    if (supportsMain) {
      const openedKinds=[]
      const tab=registered.find(item=>item.def.name==='sidebar.right.pane.tab')
      selected=main.def.key
      sessionId='chat-A'
      layout={panelInfo:{getSnapshot:()=>({activePanelId:selected})},selectPanel:id=>{selected=id}}
      right={mounted:{getSnapshot:()=>selected===null?sessionId:undefined},
        openTab:kind=>openedKinds.push(kind)}
      assert.equal(main.component(),null)
      assert.equal(selected,null)
      assert.deepEqual(openedKinds,['lyrouter-studio'])
      sessionId='chat-B'
      assert.ok(tab.component({sessionId:'chat-A'}).src.endsWith('?mode=right&sessionId=chat-A'))
      assert.ok(tab.component({}).src.endsWith('?mode=right&sessionId=chat-B'))
      selected=main.def.key
      right.openTab=()=>{throw new Error('unavailable')}
      main.component()
      assert.equal(selected,main.def.key)
      assert.ok(main.component().src.endsWith('?mode=main&sessionId=chat-B'))
    }
    for(const dispose of disposers.reverse())dispose()
    assert.equal(registered.length,0)
  }
})
