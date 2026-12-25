/** Per-file model input limit. The asset host allows larger uploads. */
export const MAX_AUDIO_BYTES = 15_000_000

type AudioMime = 'audio/wav' | 'audio/mpeg'

export function normalizeAudioMime(mime: string): AudioMime | undefined {
  switch (mime.split(';', 1)[0].trim().toLowerCase()) {
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
    case 'audio/vnd.wave':
      return 'audio/wav'
    case 'audio/mpeg':
    case 'audio/mp3':
    case 'audio/x-mp3':
      return 'audio/mpeg'
  }
}

function invalid(): never {
  throw new Error('参考音频内容损坏或格式不支持，请重新选择 MP3 或 WAV 文件。')
}

function wavDuration(buf: Buffer): number {
  if (buf.length < 12 || buf.toString('latin1', 8, 12) !== 'WAVE' || buf.readUInt32LE(4) + 8 !== buf.length) invalid()
  let byteRate = 0
  let blockAlign = 0
  let dataSize = 0
  // Skip bext, JUNK, LIST and other metadata. RIFF pads odd chunks to an
  // even offset, but the padding byte does not belong to the audio samples.
  for (let pos = 12; pos < buf.length;) {
    if (pos + 8 > buf.length) invalid()
    const id = buf.toString('latin1', pos, pos + 4)
    const size = buf.readUInt32LE(pos + 4)
    const start = pos + 8
    const end = start + size
    if (end > buf.length) invalid()
    if (id === 'fmt ') {
      if (byteRate || size < 16) invalid()
      let format = buf.readUInt16LE(start)
      const channels = buf.readUInt16LE(start + 2)
      const sampleRate = buf.readUInt32LE(start + 4)
      byteRate = buf.readUInt32LE(start + 8)
      blockAlign = buf.readUInt16LE(start + 12)
      const bits = buf.readUInt16LE(start + 14)
      if (format === 0xfffe) {
        // WAVE_FORMAT_EXTENSIBLE uses a GUID for its underlying audio format.
        if (size < 40 || buf.readUInt16LE(start + 16) < 22 ||
            buf.toString('hex', start + 28, start + 40) !== '00001000800000aa00389b71') invalid()
        format = buf.readUInt32LE(start + 24)
      }
      const pcm = format === 1 && [8, 16, 24, 32].includes(bits)
      const float = format === 3 && (bits === 32 || bits === 64)
      const companded = (format === 6 || format === 7) && bits === 8
      if (!pcm && !float && !companded) invalid()
      if (!channels || !sampleRate || blockAlign !== channels * bits / 8 ||
          byteRate !== sampleRate * blockAlign) invalid()
    } else if (id === 'data') {
      if (!blockAlign || dataSize || !size || size % blockAlign) invalid()
      dataSize = size
    }
    pos = end + (size & 1)
  }
  if (!dataSize) invalid()
  return Math.round(dataSize * 1000 / byteRate)
}

/** Read only the ten-byte ID3v2 header. Large APIC covers may contain sync-like bytes. */
export function mp3FrameStart(buf: Buffer): number {
  if (buf.toString('latin1', 0, 3) !== 'ID3') return 0
  if (buf.length < 10 || buf[3] < 2 || buf[3] > 4 || buf[4] === 0xff) return -1
  let size = 0
  for (let i = 6; i < 10; i++) {
    if (buf[i] & 0x80) return -1
    size = size * 128 + buf[i]
  }
  const footer = buf[3] === 4 && (buf[5] & 0x10) ? 10 : 0
  return 10 + size + footer
}

const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
const RATES = [44100, 48000, 32000]

function frameHeader(buf: Buffer, pos: number) {
  if (pos < 0 || pos + 4 > buf.length || buf[pos] !== 0xff || (buf[pos + 1] & 0xe6) !== 0xe2) return
  const version = (buf[pos + 1] >> 3) & 3
  const index = buf[pos + 2] >> 4
  const rateIndex = (buf[pos + 2] >> 2) & 3
  if (version === 1 || index === 0 || index === 15 || rateIndex === 3 || (buf[pos + 3] & 3) === 2) return
  const rate = RATES[rateIndex] / (version === 3 ? 1 : version === 2 ? 2 : 4)
  const kbps = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[index]
  const padding = (buf[pos + 2] >> 1) & 1
  const samples = version === 3 ? 1152 : 576
  const size = Math.floor(samples * 125 * kbps / rate) + padding
  if (pos + size > buf.length) return
  return { rate, samples, size }
}

/** Validate both headers at the exact frame boundary, never by searching for 0xff. */
export function hasMp3Frames(buf: Buffer): boolean {
  const pos = mp3FrameStart(buf)
  const first = frameHeader(buf, pos)
  return !!first && frameHeader(buf, pos + first.size)?.rate === first.rate
}

// Some encoders prepend an otherwise silent Xing/Info frame and store the
// exact encoder delay + final padding in its LAME-compatible extension.
function mp3Trim(buf: Buffer, start: number, frame: NonNullable<ReturnType<typeof frameHeader>>): number {
  const mono = (buf[start + 3] >> 6) === 3
  const side = frame.samples === 1152 ? (mono ? 17 : 32) : (mono ? 9 : 17)
  const xing = start + 4 + side + (buf[start + 1] & 1 ? 0 : 2)
  const end = start + frame.size
  if (xing + 8 > end || !['Xing', 'Info'].includes(buf.toString('latin1', xing, xing + 4))) return 0
  const flags = buf.readUInt32BE(xing + 4)
  const tag = xing + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0) +
    (flags & 4 ? 100 : 0) + (flags & 8 ? 4 : 0)
  if (tag + 24 > end || !/^(LAME|Lavc|Lavf)/.test(buf.toString('latin1', tag, tag + 4))) return frame.samples
  const trim = buf.readUIntBE(tag + 21, 3)
  return frame.samples + (trim >> 12) + (trim & 0xfff)
}

function mp3Duration(buf: Buffer): number {
  const start = mp3FrameStart(buf)
  const first = frameHeader(buf, start)
  if (!first) invalid()
  let end = buf.length
  if (end >= 128 && buf.toString('latin1', end - 128, end - 125) === 'TAG') end -= 128
  // Count decoded samples frame by frame, including VBRI and untagged VBR.
  // The first bitrate and even the declared frame count can be misleading.
  let count = 0
  for (let pos = start; pos < end;) {
    const frame = frameHeader(buf, pos)
    if (!frame || frame.rate !== first.rate || pos + frame.size > end) invalid()
    count++
    pos += frame.size
  }
  const samples = count * first.samples - mp3Trim(buf, start, first)
  if (count < 2 || samples <= 0) invalid()
  return Math.round(samples * 1000 / first.rate)
}

export function inspectAudioBuffer(buf: Buffer, declaredMime?: string): { mime: AudioMime; durationMs: number } {
  if (!buf.length) invalid()
  if (buf.length > MAX_AUDIO_BYTES) throw new Error('参考音频单个文件不能超过 15 MB。')
  const mime = buf.toString('latin1', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg'
  const durationMs = mime === 'audio/wav' ? wavDuration(buf) : mp3Duration(buf)
  const declared = declaredMime?.split(';', 1)[0].trim().toLowerCase()
  if (declared && declared !== 'application/octet-stream' && normalizeAudioMime(declared) !== mime) {
    throw new Error('参考音频内容与声明的文件格式不一致，请检查文件。')
  }
  return { mime, durationMs }
}
