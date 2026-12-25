import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeStudioError as explain } from '../dist/studio-error.js'
import { DEFAULT_CONFIG } from '../dist/config.js'
import { LyRouterClient } from '../dist/client.js'
import { videoTerminalFailure, videoFailurePatch } from '../dist/video-recovery.js'
import { testImageHostConnectivity } from '../dist/image-host.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('未配置密钥时引导点击顶部钥匙图标，区别于已配置但无效的密钥', () => {
  const error = '未找到绑定到 api.lyrouter.com 的 LYRouter API Key（https://api.lyrouter.com）。'
  assert.deepEqual(explain({ error }, { status:500 }), {
    message:'请点击画布顶部的钥匙图标，配置 LYRouter API Key。',
  })
  assert.match(explain({ error:'invalid_api_key' }, { status:401 }).message, /身份验证失败/)
})

test('素材测试仅跳过未执行步骤，读取中断和内容超限分别归入实际失败步骤', async t => {
  const previous = process.env.DSH_HOME
  const home = await mkdtemp(join(tmpdir(), 'lyrouter-probe-'))
  process.env.DSH_HOME = home
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    await rm(home, { recursive:true, force:true })
  })
  const probe = () => testImageHostConnectivity({
    ctx:{}, baseConfig:DEFAULT_CONFIG.imageHost,
    draftPatch:{ provider:'webhook', endpoint:'https://example.invalid/upload' },
  })
  let mode = 'upload'
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    if (mode === 'upload') return new Response('', { status:403 })
    if (init.method === 'POST') return Response.json({ url:'https://example.invalid/image' })
    if (mode === 'read') throw new TypeError('fetch failed')
    if (mode === 'partial') return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('terminated')) },
    }))
    return new Response(new Uint8Array(1024 * 1024 + 1))
  })
  const stages = result => ['upload','read','verify','cleanup'].map(key => {
    const stage = result[key]
    return stage.skipped ? 'skipped' : stage.ok ? 'success' : 'error'
  })
  assert.deepEqual(stages(await probe()), ['error', 'skipped', 'skipped', 'skipped'])
  mode = 'read'
  const read = await probe()
  assert.deepEqual(stages(read), ['success', 'error', 'skipped', 'skipped'])
  assert.match(explain(read.read, { host:true }).message, /网络连接中断/)
  mode = 'partial'
  const partial = await probe()
  assert.deepEqual(stages(partial), ['success', 'error', 'skipped', 'skipped'])
  assert.equal(partial.read.errorCode, 'READ_INCOMPLETE')
  assert.match(explain(partial.read, { host:true }).message, /未能完整读取测试图片/)
  mode = 'verify'
  const verify = await probe()
  assert.deepEqual(stages(verify), ['success', 'success', 'error', 'skipped'])
  assert.equal(verify.verify.errorCode, 'READ_TOO_LARGE')
})

test('外层 500 不掩盖上游状态，额度不足与请求过频分别提示', () => {
  const error = 'LYRouter POST /images/generations (model=test) 请求失败 (HTTP 429): [insufficient_quota] Quota exceeded'
  const result = explain({ error, code:'INTERNAL_ERROR' }, { status:500 })
  assert.match(result.message, /额度不足/)
  assert.equal(result.details, 'HTTP 429 · insufficient_quota')
  for (const input of [429, { error:{ code:'rate_limit_exceeded' } }, 'TooManyRequests', 'HTTP 429']) {
    assert.match(explain(input).message, /请求过于频繁/)
  }
  assert.match(explain({ error:'insufficient_balance' }, { status:403 }).message, /余额不足/)
  assert.match(explain({ error:{ code:401 } }).message, /身份验证/)
})

test('折叠信息只列出状态码、业务码和已知字段，不输出原始内容', () => {
  const privateBody = '未能读取 /Users/test/private.png Bearer sk-test-private https://example.invalid/a?sig=secret'
  const result = explain({ error:{ code:'invalid_parameter', message:privateBody, param:'first_frame' } }, { status:400 })
  assert.match(result.message, /首帧/)
  assert.equal(result.details, 'HTTP 400 · invalid_parameter · first_frame')
  const unknown = explain('LYRouter POST /videos 请求失败 (HTTP 503): [NEW_BACKEND_CODE] ' + privateBody)
  assert.equal(unknown.details, 'HTTP 503 · NEW_BACKEND_CODE')
  for (const sample of [result, unknown, explain(privateBody), explain('sk-test-private'),
    explain('请求失败 data:image/png;base64,private'), explain({ error:{ code:'sk-test-private', param:'private' } })]) {
    assert.doesNotMatch(JSON.stringify(sample), /private|secret|Bearer|example\.invalid|base64|\/Users\//)
  }
  assert.match(explain('HTTP 400: [unknown_parameter] Invalid (field: images[0].mime_type)').message, /参考图/)
  assert.ok(!explain('HTTP 400: [unknown_parameter] Invalid (field: __proto__)').details.includes('__proto__'))
})

test('本地参数提示、润色原稿和超分指引不被通用状态码覆盖', () => {
  for (const message of [
    '参考素材缺失，请检查连线。', '本地导入单文件上限为 512 MiB。',
    '该视频已有云端任务。请沿用原任务继续查询或下载，避免重复计费。',
  ]) {
    assert.deepEqual(explain({ error:message, code:'REFERENCE_CONTRACT_ERROR' }, { status:400 }), { message })
  }
  const message = '模型输出达到长度上限，已保留原文。请精简提示词或切换润色模型后重试。'
  assert.deepEqual(explain({ error:message, code:'INCOMPLETE_ENHANCEMENT' }, { status:502 }), { message })
  assert.match(explain('HTTP 400: Bad Request\n💡 官方 8K 提示：请先选 2K 超分').message, /先.*2K.*8K/)
})

test('查询、下载及素材托管各自保留恢复语义，403 不一律归因于密钥', () => {
  const raw = 'LYRouter GET /videos/job 请求失败 (HTTP 403): [Forbidden] Denied'
  assert.match(explain(raw, { errorCode:'VIDEO_POLL_FAILED' }).message, /继续查询原任务/)
  assert.match(explain(raw, { errorCode:'VIDEO_DOWNLOAD_FAILED' }).message, /重新下载原视频/)
  assert.match(explain(raw, { errorCode:'IMAGE_HOST_REQUIRED' }).message, /官方素材库/)
  assert.match(explain(raw, { host:true }).message, /托管凭证/)
  assert.match(explain('官方素材库请求失败（HTTP 429，quota_exceeded）。').message, /素材托管额度/)
  const dl = explain('LYRouter 下载第 1 张生成图片 请求失败 (HTTP 403): Forbidden')
  assert.match(dl.message, /保存.*计费/)
  assert.doesNotMatch(dl.message, /API Key/)
})

test('视频终态保留比通用英语消息更具体的业务码', async t => {
  const client = new LyRouterClient({ baseUrl:'https://api.lyrouter.com/v1', apiKey:'sk-test-offline-only' }, DEFAULT_CONFIG)
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    id:'job', status:'failed', error:{ code:'InputImageSensitiveContentDetected', message:'Request rejected' },
  }))
  const state = await client.getVideoTask('job')
  assert.equal(state.errorMessage, 'Request rejected')
  const failure = videoTerminalFailure(state)
  const card = videoFailurePatch('job', failure)
  assert.equal(card.errorCode, 'GENERIC')
  const result = explain(card.error, { errorCode:card.errorCode, generation:true })
  assert.equal(explain(card.error, card).details, result.details)
  assert.match(result.message, /参考图未通过审核/)
  assert.equal(result.details, 'InputImageSensitiveContentDetected')
  assert.match(explain('LYRouter 视频生成任务 old 失败 (status=failed): DataInspectionFailed').message, /审核/)
})

test('常见状态和未知异常均显示可操作中文，提交超时不直接提示再次生成', () => {
  for (const [input, hint] of [
    ['HTTP 413', /压缩/], ['HTTP 415', /格式/], ['HTTP 503', /暂时不可用/],
    ['model_not_found', /换一个模型/], ['content_policy_violation', /内容未通过审核/],
    ['image_url_unsupported', /直传/], ['ENOSPC', /磁盘/], ['Node not found', /刷新画布/],
    [null, /操作未完成/], ['NEW_PROVIDER_ERROR', /操作未完成/],
  ]) assert.match(explain(input).message, hint)
  for (const input of ['HTTP 504', new TypeError('Failed to fetch'), 'fetch failed', 'ETIMEDOUT']) {
    assert.match(explain(input, { generation:true }).message, /确认任务状态.*避免重复计费/)
  }
})
