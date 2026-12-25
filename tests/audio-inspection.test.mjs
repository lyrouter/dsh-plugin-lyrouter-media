import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { inspectAudioBuffer, MAX_AUDIO_BYTES, normalizeAudioMime } from '../dist/audio-inspection.js'
import { inspectMediaFile, sniffMediaMime } from '../dist/media-inspection.js'
import { inferExtensionFromMime } from '../dist/storage.js'
import { resolveEffectiveMediaSaveTarget, saveMediaStorageSettings } from '../dist/storage-config.js'
import { mp3Fixture, wavFixture } from './helpers/audio-fixtures.mjs'

function chunk(name, data) {
  const header = Buffer.alloc(8)
  header.write(name)
  header.writeUInt32LE(data.length, 4)
  return Buffer.concat([header, data, Buffer.alloc(data.length & 1)])
}

function riff(...chunks) {
  const result = Buffer.concat([Buffer.from('RIFF....WAVE'), ...chunks])
  result.writeUInt32LE(result.length - 8, 4)
  return result
}

test('AUD-09 WAV scans padded chunks, accepts PCM and rejects corrupt or unsupported format data', () => {
  const source = wavFixture(2345)
  const fmt = source.subarray(12, 36)
  const data = source.subarray(36)
  const wav = riff(chunk('bext', Buffer.alloc(603)), fmt, chunk('JUNK', Buffer.alloc(11)),
    chunk('LIST', Buffer.alloc(84)), data, chunk('LIST', Buffer.alloc(3)))
  for (const mime of ['', undefined, 'application/octet-stream', 'audio/x-wav', 'audio/wave', 'audio/wav']) {
    assert.deepEqual(inspectAudioBuffer(wav, mime), { mime: 'audio/wav', durationMs: 2345 })
  }
  const extensible = Buffer.concat([fmt.subarray(8), Buffer.from('16001000000000000100000000001000800000aa00389b71', 'hex')])
  extensible.writeUInt16LE(0xfffe)
  assert.equal(inspectAudioBuffer(riff(chunk('fmt ', extensible), data)).durationMs, 2345)
  assert.throws(() => inspectAudioBuffer(wav, 'audio/mpeg'), /格式不一致/)
  for (const bad of [Buffer.alloc(0), source.subarray(0, -1), riff(fmt), riff(data),
    riff(fmt, chunk('data', Buffer.alloc(3))), riff(fmt, data.subarray(0, -2))]) {
    assert.throws(() => inspectAudioBuffer(bad), /音频/)
  }
  for (const offset of [20, 22, 24, 28, 32, 34]) {
    const bad = Buffer.from(source)
    bad.writeUInt16LE(0, offset)
    assert.throws(() => inspectAudioBuffer(bad), /音频/)
  }
})

function id3(size) {
  const header = Buffer.alloc(10 + size)
  header.write('ID3')
  header[3] = 3
  for (let i = 9; i >= 6; i--, size >>= 7) header[i] = size & 127
  header.write('APIC', 10)
  header.writeUInt32BE(header.length - 20, 14)
  header.write('image/jpeg', 21)
  header.set([0xff, 0xd8, 0xff, 0xfb, 0x94, 0], 34)
  return header
}

test('AUD-09 MP3 uses consecutive Layer III frames and skips large ID3v2 covers across stream chunks', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyrouter-mp3-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mp3 = mp3Fixture()
  const trailingTag = Buffer.alloc(128)
  trailingTag.write('TAG')
  for (const size of [0, 128, 65525, 65526, 65527, 800_000]) {
    const content = Buffer.concat([size ? id3(size) : Buffer.alloc(0), mp3, trailingTag])
    assert.equal(sniffMediaMime(content), 'audio/mpeg')
    assert.deepEqual(inspectAudioBuffer(content, 'audio/mp3'), { mime: 'audio/mpeg', durationMs: 3000 })
    const path = join(dir, 'test.mp3')
    await writeFile(path, content)
    assert.deepEqual(await inspectMediaFile(path), {
      mime: 'audio/mpeg', size: content.length, sha256: createHash('sha256').update(content).digest('hex'),
    })
  }
  for (const bad of [id3(300), Buffer.from('ID3'), mp3.subarray(0, 384), Buffer.alloc(1024, 255)]) {
    assert.equal(sniffMediaMime(bad), undefined)
    assert.throws(() => inspectAudioBuffer(bad), /音频/)
  }
  // Invalid layer, version, bitrate, sampling rate and second frame respectively.
  for (const [pos, value] of [[1, 0xf9], [1, 0xeb], [2, 0xf4], [2, 0x9c], [384, 0]]) {
    const bad = Buffer.from(mp3)
    bad[pos] = value
    assert.equal(sniffMediaMime(bad), undefined)
    assert.throws(() => inspectAudioBuffer(bad), /音频/)
  }
  assert.throws(() => inspectAudioBuffer(mp3.subarray(0, -1)), /音频/)
})

test('AUD-10 MP3 accounts for VBR, metadata frames and gapless encoder delay', () => {
  const vbri = mp3Fixture()
  vbri.write('VBRI', 36)
  assert.equal(inspectAudioBuffer(vbri).durationMs, 3000)
  for (const magic of ['Xing', 'Info']) {
    const silent = mp3Fixture()
    const frame = Buffer.from(silent.subarray(0, 384))
    frame.write(magic, 36)
    frame.writeUInt32BE(1, 40)
    frame.writeUInt32BE(125, 44)
    frame.write('LAME3.100', 48)
    frame.writeUIntBE((576 << 12) + 384, 69, 3)
    assert.equal(inspectAudioBuffer(Buffer.concat([frame, silent])).durationMs, 2980)
  }
  // MPEG-2 Layer III at 24 kHz, 48 kbps: 576 samples in each 144-byte frame.
  const frame = Buffer.alloc(144)
  frame.set([0xff, 0xf3, 0x64, 0xc0])
  assert.equal(inspectAudioBuffer(Buffer.concat(Array(125).fill(frame))).durationMs, 3000)
})

test('AUD-09 audio limits use decimal bytes and MIME aliases resolve consistently', () => {
  for (const [mime, expected, ext] of [
    ['Audio/MPEG; codecs=mp3', 'audio/mpeg', 'mp3'], ['audio/mp3', 'audio/mpeg', 'mp3'],
    ['audio/x-wav', 'audio/wav', 'wav'], ['audio/wave', 'audio/wav', 'wav'], ['audio/wav', 'audio/wav', 'wav'],
  ]) {
    assert.equal(normalizeAudioMime(mime), expected)
    assert.equal(inferExtensionFromMime(mime), ext)
  }
  assert.equal(normalizeAudioMime('audio/mp4'), undefined)
  assert.equal(MAX_AUDIO_BYTES, 15_000_000)
  const wav = wavFixture()
  const exact = riff(wav.subarray(12, 36), chunk('JUNK', Buffer.alloc(MAX_AUDIO_BYTES - wav.length - 8)), wav.subarray(36))
  assert.equal(exact.length, MAX_AUDIO_BYTES)
  assert.equal(inspectAudioBuffer(exact).durationMs, 3000)
  assert.throws(() => inspectAudioBuffer(Buffer.alloc(MAX_AUDIO_BYTES + 1)), /15 MB/)
})

test('AUD-09 separated audio folders respect workspace and custom storage', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lyrouter-audio-store-'))
  const prior = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  t.after(async () => {
    if (prior === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prior
    await rm(dir, { recursive: true, force: true })
  })
  const target = async mediaKind => (await resolveEffectiveMediaSaveTarget({
    sessionWorkspaceDir: dir, defaultOutputDir: 'outputs', mediaKind,
  })).effectiveDir
  assert.equal(await target('audio'), join(dir, 'outputs'))
  await saveMediaStorageSettings({ separateByType: true, workspaceSubDir: 'media' })
  for (const [kind, folder] of [['audio', 'audio'], ['video', 'videos'], ['image', 'images']]) {
    assert.equal(await target(kind), join(dir, 'media', folder))
  }
  await saveMediaStorageSettings({ mode: 'custom', customDir: dir })
  assert.equal(await target('audio'), join(dir, 'audio'))
  await saveMediaStorageSettings({ separateByType: false })
  assert.equal(await target('audio'), dir)
})
