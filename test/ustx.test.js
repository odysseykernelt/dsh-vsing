/**
 * Tests for the USTX / UST readers. No test runner: `node test/ustx.test.js`,
 * because the sandbox refuses to spawn child processes (node --test fails EPERM).
 */

import assert from 'node:assert/strict';

import { newProject, toUstx } from '../lib/project.js';
import {
  NATIVE_RESOLUTION,
  applyImport,
  decodeProjectText,
  detectFormat,
  notesToLyrics,
  parseProject,
  parseUst,
  parseUstx,
  parseYamlLite,
} from '../lib/ustx.js';

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const SAMPLE_USTX = `ustxVersion: 0.10
name: '测试工程'
comment: ''
output_dir: 'out'
cache_dir: 'cache'
resolution: 480
time_signature:
  beat_per_bar: 3
  beat_unit: 4
bpm: 96
tracks:
  - track_name: vocal
    singer: 'CVVC/湛'
    phonemizer: 'OpenUtau.Core.DefaultPhonemizer'
    renderer: 'worldline'
    mute: false
    solo: false
    volume: 0
    pan: 0
  - track_name: muted
    mute: true
voice_parts:
  - name: vocal
    track_no: 0
    position: 480
    duration: 960
    notes:
      - position: 0
        duration: 240
        tone: 60
        lyric: a
      - position: 240
        duration: 240
        tone: 62
        lyric: 'ho'
expressions:
  - name: dyn
    abbr: dyn
`;

const SAMPLE_UST = `[#VERSION]
UST Version=2.0
[#SETTING]
Tempo=116.00
ProjectName=ust-test
VoiceDir=C:\\voice\\test
[#0000]
Length=480
Lyric=a
NoteNum=60
[#0001]
Length=240
Lyric=ka
NoteNum=64
`;

ok('parses a real-shaped .ustx', () => {
  const doc = parseUstx(SAMPLE_USTX);
  assert.equal(doc.bpm, 96);
  assert.deepEqual(doc.timeSignature, [3, 4]);
  assert.equal(doc.resolution, 480);
  assert.equal(doc.track.singer, 'CVVC/湛');
  assert.equal(doc.track.renderer, 'worldline');
  assert.equal(doc.notes.length, 2, 'muted tracks must be skipped');
  assert.equal(doc.notes[0].position, 480, 'part position must be added');
  assert.equal(doc.notes[1].lyric, 'ho');
  assert.equal(doc.notes[1].tone, 62);
});

ok('imports .ustx into a project, keeping measured flag', () => {
  const project = newProject({ bpm: 120 });
  const imported = parseUstx(SAMPLE_USTX);
  applyImport(project, imported);
  assert.equal(project.meta.bpm, 96);
  assert.deepEqual(project.meta.timeSignature, [3, 4]);
  assert.equal(project.notes.tracks[0].notes.length, 2);
  assert.equal(project.notes.tracks[0].notes[0].position, 480);
  assert.equal(project.meta.title, '测试工程', 'placeholder title gets replaced');
  const last = project.provenance.at(-1);
  assert.equal(last.step, 'project_import');
  assert.equal(last.estimated, false, 'imported timing is measured, not estimated');
});

ok('round-trips our own writer', () => {
  const project = newProject({ title: 'round', bpm: 128 });
  project.notes.tracks[0].notes = [
    { position: 0, duration: 240, tone: 60, lyric: 'a', pitch: null },
    { position: 240, duration: 480, tone: 64, lyric: 'ka', pitch: null },
  ];
  const doc = parseUstx(toUstx(project));
  assert.equal(doc.bpm, 128);
  assert.equal(doc.notes.length, 2);
  assert.deepEqual(
    doc.notes.map((n) => [n.position, n.duration, n.tone, n.lyric]),
    [
      [0, 240, 60, 'a'],
      [240, 480, 64, 'ka'],
    ],
  );
});

ok('parses .ust and shifts tone to MIDI', () => {
  const doc = parseUst(SAMPLE_UST);
  assert.equal(doc.bpm, 116);
  assert.equal(doc.title, 'ust-test');
  assert.equal(doc.track.singer, 'C:\\voice\\test');
  assert.equal(doc.notes.length, 2);
  assert.equal(doc.notes[0].tone, 72, 'UTAU NoteNum 60 is C4 = MIDI 72');
  assert.equal(doc.notes[1].position, 480, 'UST notes are laid end to end');
  assert.equal(doc.notes[1].tone, 76);
});

ok('scales non-480 resolutions when importing', () => {
  const text = SAMPLE_USTX.replace('resolution: 480', 'resolution: 960');
  const doc = parseUstx(text);
  const project = newProject();
  applyImport(project, doc);
  assert.equal(project.notes.tracks[0].notes[0].position, 240, '960 res halves to 480');
});

ok('decodes Shift-JIS when the bytes are not UTF-8', () => {
  // 0x82 0xA0 is 'あ' in Shift-JIS and invalid as UTF-8.
  const text = decodeProjectText(Buffer.from([0x82, 0xa0]));
  assert.equal(text, 'あ');
  const utf8 = decodeProjectText(Buffer.from('中文', 'utf8'));
  assert.equal(utf8, '中文');
});

ok('groups notes into lyric lines on a beat-sized gap', () => {
  const lines = notesToLyrics(
    [
      { position: 0, duration: 240, tone: 60, lyric: 'a' },
      { position: 240, duration: 240, tone: 60, lyric: 'i' },
      { position: 960, duration: 240, tone: 60, lyric: 'u' },
    ],
    120,
  );
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'ai');
  assert.equal(lines[1].text, 'u');
  assert.equal(lines[0].chars.length, 2);
  assert.equal(lines[0].chars[0].estimated, false);
});

ok('reports a clear error instead of guessing a bad indent', () => {
  assert.throws(() => parseYamlLite('a:\n  b: 1\n   c: 2\n'), /缩进/);
  assert.throws(() => parseProject('midi', ''), /还不支持/);
  assert.throws(() => parseProject('', ''), /还不支持/);
});

ok('detects format from filenames', () => {
  assert.equal(detectFormat('D:\\x\\song.uStX'), 'ustx');
  assert.equal(detectFormat('song.ust'), 'ust');
  assert.equal(detectFormat('song.mid'), '');
});

ok('keeps unknown keys instead of dropping them silently', () => {
  const doc = parseYamlLite(SAMPLE_USTX);
  assert.equal(doc.expressions.length, 1);
  assert.equal(doc.expressions[0].abbr, 'dyn');
});

ok('reads keys with quoted colons and hashes', () => {
  const doc = parseYamlLite("name: 'a: b # c'\ntempo: 120\n# whole line comment\n");
  assert.equal(doc.name, 'a: b # c');
  assert.equal(doc.tempo, 120);
});

console.log(`\n${passed} passed`);
