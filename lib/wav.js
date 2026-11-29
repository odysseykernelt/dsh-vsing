// lib/wav.js — 把 OpenUtau 交来的 float32 interleaved 立体声 PCM 写成 WAV。
// 不依赖 ffmpeg：44 字节头 + IEEE float（format 3）数据，任何 DAW/播放器都认。

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 4;

export function float32ToWav(pcm, { sampleRate = SAMPLE_RATE, channels = CHANNELS } = {}) {
  if (pcm.length % (BYTES_PER_SAMPLE * channels) !== 0) {
    throw new Error('PCM 长度不是整帧：' + pcm.length + ' 字节');
  }
  const header = Buffer.alloc(44);
  const dataBytes = pcm.length;
  const byteRate = sampleRate * channels * BYTES_PER_SAMPLE;
  const blockAlign = channels * BYTES_PER_SAMPLE;

  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk 长度
  header.writeUInt16LE(3, 20); // 3 = IEEE float
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);

  return Buffer.concat([header, pcm]);
}

// 按 startMs 把多个 part 叠到同一条时间轴上（OpenUtau 给的是分 part 的音频）。
export function mixParts(parts, { sampleRate = SAMPLE_RATE, channels = CHANNELS } = {}) {
  const frames = parts.reduce((acc, p) => Math.max(acc, p.startFrame + p.frames), 0);
  if (frames <= 0) {
    return { pcm: Buffer.alloc(0), frames: 0, sampleRate, channels, peak: 0 };
  }
  const acc = new Float32Array(frames * channels);
  for (const p of parts) {
    const offset = p.startFrame * channels;
    const limit = Math.min(p.samples.length, acc.length - offset);
    for (let i = 0; i < limit; i += 1) acc[offset + i] += p.samples[i];
  }
  let peak = 0;
  for (let i = 0; i < acc.length; i += 1) {
    const v = Math.abs(acc[i]);
    if (v > peak) peak = v;
  }
  return { pcm: Buffer.from(acc.buffer, acc.byteOffset, acc.byteLength), frames, sampleRate, channels, peak };
}
