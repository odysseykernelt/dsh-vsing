// dawbridge.mjs — OpenUtau DAW Integration API v1.2 的「假插件」。
// 不写 VST3、不开 DAW：自己监听 127.0.0.1 + 写发现文件，OpenUtau 连上来就会把
// 整份 USTX 和每个 part 渲染好的音频按 hash 交给我们。
//
// 用法：node dawbridge.mjs --out <dir> [--name workbench] [--discover <dir>]
// 启动后在 stdout 打一行 {"event":"ready","port":N,"discovery":"..."}。

import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const NAME = arg('name', 'DSH Workbench');
const OUT = path.resolve(arg('out', 'capture'));
const API = '1.2';

// 沙箱里 os.tmpdir() 可能被改到 dsh-xxxx 下，而真 OpenUtau 只认真正的 %TEMP%。
const realTemp =
  process.env.DSH_REAL_TEMP ||
  path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Local', 'Temp');
const discoverDir = arg('discover', path.join(realTemp, 'OpenUtau', 'PluginServers'));

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(discoverDir, { recursive: true });

const log = (...a) => process.stderr.write(`${new Date().toISOString().slice(11, 19)} ${a.join(' ')}\n`);

const manifest = {
  apiVersion: API,
  startedAt: new Date().toISOString(),
  connectedAt: null,
  project: null,
  projectInfo: null,
  tracks: [],
  parts: [],
};

let sock = null;
let buf = Buffer.alloc(0);
const wanted = new Map(); // hash -> { trackNo, startMs, endMs }
const got = new Set();
let hb = null;

const server = net.createServer((c) => {
  if (sock) {
    log('second connection, rejecting');
    c.destroy();
    return;
  }
  sock = c;
  log('client connected from', c.remoteAddress);
  c.on('data', onData);
  c.on('close', () => {
    log('client closed');
    sock = null;
    buf = Buffer.alloc(0);
    writeManifest();
  });
  c.on('error', (e) => log('socket error', e.message));
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  const file = path.join(discoverDir, `${NAME.replace(/[\\/:*?"<>|]/g, '_')} ${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, name: NAME, apiVersion: API }), { mode: 0o600 });
  log('listening', port, 'discovery:', file);
  process.stdout.write(JSON.stringify({ event: 'ready', port, discovery: file }) + '\n');

  const cleanup = () => {
    try { fs.unlinkSync(file); } catch {}
    writeManifest();
    process.exit(0);
  };
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
});

function send(line) {
  if (sock) sock.write(line + '\n');
}

function respond(uuid, data) {
  send(`response:${uuid} ` + JSON.stringify({ success: true, data: data ?? {}, error: null }));
}

function respondErr(uuid, msg) {
  send(`response:${uuid} ` + JSON.stringify({ success: false, data: null, error: msg }));
}

function notify(kind, payload) {
  send(`notification:${kind} ` + JSON.stringify(payload ?? {}));
}

function onData(chunk) {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const nl = buf.indexOf(0x0a);
    if (nl < 0) return;
    const line = buf.subarray(0, nl).toString('utf8');
    if (line.startsWith('audio ')) {
      const [, hash, lenStr] = line.split(' ');
      const len = Number(lenStr);
      if (!Number.isSafeInteger(len) || len < 0 || len > 268435456) {
        log('bad frame length', lenStr);
        sock.destroy();
        return;
      }
      if (buf.length < nl + 1 + len) return; // 等字节到齐
      const pcm = buf.subarray(nl + 1, nl + 1 + len);
      buf = buf.subarray(nl + 1 + len);
      onAudio(hash, pcm);
      continue;
    }
    buf = buf.subarray(nl + 1);
    if (!line.trim()) continue;
    try {
      onControl(line);
    } catch (e) {
      log('control error:', e.message);
    }
  }
}

function takeProject(ustx) {
  const yaml = String(ustx || '');
  manifest.project = { chars: yaml.length, savedAt: new Date().toISOString() };
  if (yaml) {
    try {
      fs.writeFileSync(path.join(OUT, 'project.ustx'), yaml, 'utf8');
    } catch (e) {
      log('write project.ustx failed', e.message);
    }
  }
  writeManifest();
}

function onControl(line) {
  const sp = line.indexOf(' ');
  const head = sp < 0 ? line : line.slice(0, sp);
  const rest = sp < 0 ? '' : line.slice(sp + 1);
  let msg = {};
  if (rest.trim()) {
    try {
      msg = JSON.parse(rest);
    } catch {
      log('bad json:', line.slice(0, 80));
      return;
    }
  }
  if (head === 'close') {
    log('client said close');
    return;
  }
  if (head.startsWith('response:')) return; // 音频走数据帧，这里没有正常回包
  if (head.startsWith('notification:')) {
    const kind = head.slice(13);
    if (kind === 'updateUstx') takeProject(msg.ustx);
    else if (kind === 'updateTracks') {
      manifest.tracks = msg.tracks || [];
      log('updateTracks', manifest.tracks.length);
      writeManifest();
    } else if (kind === 'updateProjectInfo') {
      manifest.projectInfo = msg;
      writeManifest();
    }
    return;
  }
  if (!head.startsWith('request:')) return;

  const [, uuid, kind] = head.split(':');
  if (kind === 'init') {
    takeProject(msg.ustx);
    manifest.connectedAt = new Date().toISOString();
    log('init ok, ustx', manifest.project?.chars ?? 0, 'chars');
    respond(uuid, { apiVersion: API });
    startHeartbeat();
    return;
  }
  if (kind === 'updatePartLayout') {
    for (const p of msg.parts || []) {
      if (!p.audioHash) continue;
      wanted.set(String(p.audioHash), { trackNo: p.trackNo, startMs: p.startMs, endMs: p.endMs });
    }
    const missing = [...wanted.keys()].filter((h) => !got.has(h));
    log('updatePartLayout', (msg.parts || []).length, 'parts, missing', missing.length);
    respond(uuid, { missingAudios: missing });
    void pull();
    return;
  }
  respondErr(uuid, 'unknown request kind: ' + kind);
}

let pulling = false;
async function pull() {
  if (pulling) return;
  pulling = true;
  try {
    for (const hash of wanted.keys()) {
      if (got.has(hash)) continue;
      const uuid = crypto.randomUUID();
      send(`request:${uuid}:getAudio ` + JSON.stringify({ hash }));
      const t0 = Date.now();
      while (!got.has(hash) && sock && Date.now() - t0 < 60000) {
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!got.has(hash)) log('timeout waiting audio', hash);
    }
  } finally {
    pulling = false;
  }
}

function onAudio(hash, pcm) {
  const meta = wanted.get(hash) || {};
  const file = path.join(OUT, `${hash}.f32`);
  try {
    fs.writeFileSync(file, pcm);
  } catch (e) {
    log('write audio failed', e.message);
  }
  got.add(hash);
  manifest.parts = manifest.parts.filter((p) => p.hash !== hash);
  manifest.parts.push({
    hash,
    trackNo: meta.trackNo,
    startMs: meta.startMs,
    endMs: meta.endMs,
    bytes: pcm.length,
    frames: pcm.length / 8, // float32 stereo
    file: path.basename(file),
  });
  log('audio', hash, (pcm.length / 1048576).toFixed(2), 'MiB', 'track', meta.trackNo);
  writeManifest();
}

function startHeartbeat() {
  if (hb) return;
  hb = setInterval(() => notify('ping', {}), 5000);
}

function writeManifest() {
  try {
    fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  } catch {}
}
