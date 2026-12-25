// Real PCM samples, with distinct tones for same-name / different-workspace tests.
export function wavFixture(durationMs = 3000, frequency = 440) {
  const rate = 16000
  const count = Math.round(durationMs * rate / 1000)
  const buf = Buffer.alloc(44 + count * 2)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(buf.length - 8, 4)
  buf.write('WAVEfmt ', 8)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(count * 2, 40)
  for (let i = 0; i < count; i++) {
    buf.writeInt16LE(Math.round(3000 * Math.sin(i * frequency * Math.PI * 2 / rate)), 44 + 2 * i)
  }
  return buf
}

// MPEG-1 Layer III, 48 kHz, stereo. Zeroed side information and main data
// decode to silence. Alternating 128/96 kbps, 125 frames × 1152 samples = 3 s.
export function mp3Fixture() {
  return Buffer.concat(Array.from({ length: 125 }, (_, i) => {
    const frame = Buffer.alloc(i % 2 ? 288 : 384)
    frame.set([0xff, 0xfb, i % 2 ? 0x74 : 0x94, 0])
    return frame
  }))
}
