import assert from 'node:assert/strict';
import test from 'node:test';

import { float32ToWav, mixParts } from '../lib/wav.js';

const FRAME = 8; // float32 立体声

function pcmOf(samples) {
  const buf = Buffer.alloc(samples.length * FRAME);
  samples.forEach((v, i) => {
    buf.writeFloatLE(v, i * FRAME);
    buf.writeFloatLE(v, i * FRAME + 4);
  });
  return buf;
}

test('wav header describes float32 stereo 44.1k', () => {
  const pcm = pcmOf([0.1, -0.1, 0.2]);
  const wav = float32ToWav(pcm);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ');
  assert.equal(wav.readUInt16LE(20), 3); // IEEE float
  assert.equal(wav.readUInt16LE(22), 2); // 立体声
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt16LE(34), 32);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.equal(wav.length, 44 + pcm.length);
});

test('wav refuses a half frame', () => {
  assert.throws(() => float32ToWav(Buffer.alloc(FRAME - 1)), /不是整帧/);
});

test('mixParts puts each part at its start time', () => {
  const a = { startFrame: 0, frames: 2, samples: new Float32Array([1, 0, 1, 0]) };
  const b = { startFrame: 2, frames: 1, samples: new Float32Array([-1, 0]) };
  const mixed = mixParts([a, b]);
  assert.equal(mixed.frames, 3);
  const out = new Float32Array(mixed.pcm.buffer, mixed.pcm.byteOffset, 6);
  assert.deepEqual([...out], [1, 0, 1, 0, -1, 0]);
  assert.equal(mixed.peak, 1);
});

test('mixParts sums overlapping parts and reports the peak', () => {
  const a = { startFrame: 0, frames: 1, samples: new Float32Array([0.6, 0.6]) };
  const b = { startFrame: 0, frames: 1, samples: new Float32Array([0.3, -0.3]) };
  const mixed = mixParts([a, b]);
  const out = new Float32Array(mixed.pcm.buffer, mixed.pcm.byteOffset, 2);
  assert.deepEqual([...out].map((v) => Number(v.toFixed(2))), [0.9, 0.3]);
  assert.equal(Number(mixed.peak.toFixed(2)), 0.9);
});

test('mixParts with nothing in it returns an empty buffer', () => {
  const mixed = mixParts([]);
  assert.equal(mixed.frames, 0);
  assert.equal(mixed.pcm.length, 0);
  assert.equal(mixed.peak, 0);
});
