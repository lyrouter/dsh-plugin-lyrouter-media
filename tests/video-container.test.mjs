import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { inferExtensionFromMime, streamBodyToValidatedVideoFile } from '../dist/storage.js'

function box(type, payload) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + payload.length)
  header.write(type, 4)
  return Buffer.concat([header, payload])
}

const movie = brand => Buffer.concat([
  box('ftyp', Buffer.concat([Buffer.from(brand), Buffer.alloc(4), Buffer.from('qt  ')])),
  box('mdat', Buffer.alloc(64)),
  box('moov', Buffer.alloc(16)),
])
const webm = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('webm'), Buffer.from('18538067', 'hex'), Buffer.alloc(64)])

test('video downloads use the actual container when the MIME type is wrong', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyrouter-video-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  assert.equal(inferExtensionFromMime('Video/QuickTime; codecs=hvc1'), 'mov')
  for (const [data, mime, ext] of [
    [movie('qt  '), 'video/mp4', 'mov'],
    [movie('isom'), 'video/quicktime', 'mp4'],
    [webm, 'video/quicktime', 'webm'],
  ]) {
    const saved = await streamBodyToValidatedVideoFile({
      finalPath: join(dir, `clip-${ext}.${inferExtensionFromMime(mime)}`),
      contentType: mime,
      body: new Response(data).body,
    })
    assert.equal(saved.ext, ext)
    assert.equal(saved.filePath, join(dir, `clip-${ext}.${ext}`))
    assert.deepEqual(await readFile(saved.filePath), data)
  }
})

test('truncated QuickTime downloads fail validation and leave no files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyrouter-mov-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await assert.rejects(streamBodyToValidatedVideoFile({
    finalPath: join(dir, 'cut.mov'),
    contentType: 'video/quicktime',
    body: new Response(movie('qt  ').subarray(0, -1)).body,
  }), /moov/)
  assert.deepEqual(await readdir(dir), [])
})
