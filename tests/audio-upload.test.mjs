import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { finished } from 'node:stream/promises'
import test from 'node:test'
import { MAX_AUDIO_BYTES } from '../dist/audio-inspection.js'
import { saveMediaStorageSettings } from '../dist/storage-config.js'
import { mp3Fixture, wavFixture } from './helpers/audio-fixtures.mjs'
import { makeMockStudio, png } from './helpers/polish-mock.mjs'

const wav = wavFixture()
const mp3 = mp3Fixture()
const digest = data => createHash('sha256').update(data).digest('hex')
async function setup(t) {
  const s = await makeMockStudio({ persistedBoard: {} })
  const output = join(s.root, 'custom')
  await saveMediaStorageSettings({ mode: 'custom', customDir: output, separateByType: true })
  t.after(async () => {
    s.close()
    await rm(s.root, { recursive: true, force: true })
    for (const key of ['blocked', 'videos', 'images', 'chats']) assert.equal(s.calls[key].length, 0)
  })
  async function send(path, chunks, headers) {
    const req = Object.assign(Readable.from(chunks ?? []), {
      url: '/api/lyrouter-media' + path, method: chunks ? 'POST' : 'GET', headers,
    })
    const data = []
    const res = new Writable({ write(chunk, _, callback) { data.push(chunk); callback() } })
    let status, received
    res.writeHead = (code, headers) => {
      status = code
      received = new Headers(headers)
    }
    const done = finished(res)
    await s.handler(req, res)
    await done
    const raw = Buffer.concat(data)
    return { status, headers: received, raw, json: () => JSON.parse(raw.toString('utf8')) }
  }
  const upload = (name, mime, data, headers) => send('/upload-binary?fileName=' + encodeURIComponent(name),
    Buffer.isBuffer(data) ? [data] : data, { 'content-type': mime, ...headers })
  const read = (path, range) => send('/files?path=' + encodeURIComponent(path), undefined, { range })
  const files = async () => (await readdir(output, { recursive: true, withFileTypes: true })).filter(item => item.isFile())
  return { ...s, send, output, upload, read, files }
}

test('AUD-09 导入 MP3、WAV，校验文件名、MIME、分类目录、哈希及毫秒时长', async t => {
  const s = await setup(t)
  for (const [name, mime, data, ext] of [
    ['音效.MP3', '', mp3, 'mp3'], ['声音.WAV', 'application/octet-stream', wav, 'wav'],
    ['voice.wav', 'audio/x-wav', wav, 'wav'], ['voice.mp3', 'audio/mpeg', mp3, 'mp3'],
  ]) {
    const result = await s.upload(name, mime, data)
    assert.equal(result.status, 200)
    const { node } = result.json()
    assert.equal(node.kind, 'audio')
    assert.equal(node.source, 'upload')
    assert.equal(node.status, 'completed')
    assert.equal(node.prompt, name)
    assert.equal(node.durationMs, 3000)
    assert.equal(node.sha256, digest(data))
    assert.equal(node.byteSize, data.length)
    const [path] = node.filePaths
    assert.equal(dirname(path), join(s.output, 'audio'))
    assert.ok(basename(path).endsWith('.' + ext))
    assert.equal(digest(await readFile(path)), node.sha256)
  }
  assert.equal(s.store.getSnapshot().nodes.length, 4)
  assert.equal((await s.files()).length, 4)
})

test('AUD-09 拒绝 M4A、伪装扩展名、坏帧、空文件与旧 JSON 音频入口，无卡片或残留文件', async t => {
  const s = await setup(t)
  for (const [name, mime, data] of [
    ['music.m4a', 'audio/mp4', Buffer.from('....ftypM4A ')],
    ['voice.mp3', 'audio/wav', wav], ['voice.png', 'audio/mpeg', mp3],
    ['bad.wav', '', png], ['bad.mp3', 'audio/mpeg', wav],
    ['short.mp3', 'audio/mpeg', mp3.subarray(0, -1)],
    ['short.wav', 'audio/wav', wav.subarray(0, -1)], ['empty.wav', 'audio/wav', Buffer.alloc(0)],
  ]) {
    const result = await s.upload(name, mime, data)
    assert.ok([400, 415, 422].includes(result.status), name + ' ' + result.status)
    if (name.endsWith('.m4a')) assert.match(result.json().error, /MP3.*WAV/i)
  }
  const legacy = JSON.stringify({ dataUri: 'data:audio/wav;base64,' + wav.toString('base64') })
  const result = await s.send('/upload', [Buffer.from(legacy)], { 'content-type': 'application/json' })
  assert.ok([400, 415].includes(result.status))
  assert.equal(s.store.getSnapshot().nodes.length, 0)
  assert.deepEqual(await s.files(), [])
})

test('AUD-09 恰好 15 MB 可用，声明或流式超限均拒绝，传输取消后不留半文件', async t => {
  const s = await setup(t)
  async function *interrupted() {
    yield wav.subarray(0, 64)
    throw new Error('client disconnected')
  }
  const aborted = await s.upload('cancel.wav', 'audio/wav', interrupted())
  assert.ok(aborted.status >= 400)
  const announced = await s.upload('large.wav', 'audio/wav', wav, { 'content-length': String(MAX_AUDIO_BYTES + 1) })
  assert.equal(announced.status, 413)
  const pad = Buffer.alloc(MAX_AUDIO_BYTES - wav.length)
  pad.write('JUNK')
  pad.writeUInt32LE(pad.length - 8, 4)
  const header = Buffer.from(wav.subarray(0, 36))
  header.writeUInt32LE(MAX_AUDIO_BYTES - 8, 4)
  const chunks = [header, pad, wav.subarray(36)]
  const streamed = await s.upload('long.wav', 'audio/wav', [...chunks, Buffer.alloc(1)])
  assert.equal(streamed.status, 413)
  assert.deepEqual(await s.files(), [])
  assert.equal(s.store.getSnapshot().nodes.length, 0)
  const exact = await s.upload('exact.wav', 'audio/wav', chunks)
  assert.equal(exact.status, 200)
  assert.equal(exact.json().node.byteSize, MAX_AUDIO_BYTES)
  assert.equal((await s.files()).length, 1)
})

test('AUD-11 MP3 与 WAV 试听按字节范围返回，受限目录仅允许读取登记过的文件', async t => {
  const s = await setup(t)
  for (const [name, mime, bytes] of [['a.mp3', 'audio/mpeg', mp3], ['b.wav', 'audio/wav', wav]]) {
    const imported = await s.upload(name, mime, bytes)
    const [path] = imported.json().node.filePaths
    const all = await s.read(path)
    assert.equal(all.status, 200)
    assert.equal(all.headers.get('content-type'), mime)
    assert.equal(all.headers.get('accept-ranges'), 'bytes')
    assert.equal(digest(all.raw), digest(bytes))
    for (const [range, start, end] of [
      ['bytes=7-29', 7, 29], ['bytes=-10', bytes.length - 10, bytes.length - 1],
      ['bytes=4000-', 4000, bytes.length - 1],
    ]) {
      const r = await s.read(path, range)
      assert.equal(r.status, 206)
      assert.equal(r.headers.get('content-type'), mime)
      assert.equal(r.headers.get('content-range'), 'bytes ' + start + '-' + end + '/' + bytes.length)
      assert.equal(r.headers.get('content-length'), String(end - start + 1))
      assert.ok(r.raw.equals(bytes.subarray(start, end + 1)))
    }
    const beyond = await s.read(path, 'bytes=' + bytes.length + '-')
    assert.equal(beyond.status, 416)
    assert.equal(beyond.headers.get('content-range'), 'bytes */' + bytes.length)
    await saveMediaStorageSettings({ mode: 'workspace' })
    assert.equal((await s.read(path)).status, 200)
    await saveMediaStorageSettings({ mode: 'custom', customDir: s.output })
  }
  const outside = join(s.root, 'other.wav')
  await writeFile(outside, wav)
  assert.equal((await s.read(outside)).status, 403)
  assert.equal((await s.read('../other.wav')).status, 403)
  assert.equal((await s.read('')).status, 400)
  assert.equal((await s.read('missing.wav')).status, 404)
})
