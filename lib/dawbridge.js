// lib/dawbridge.js — 管住「假插件」桥进程，并把 OpenUtau 交来的 part 音频拼成一条人声。
//
// 桥本身是 engine/dawbridge.mjs：它在 127.0.0.1 上监听、往 %TEMP%\OpenUtau\PluginServers
// 写发现文件，OpenUtau 打开「工具 → DAW 集成」选中它之后就会把 USTX 和分 part 音频推过来。

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { float32ToWav, mixParts } from './wav.js';

const SAMPLE_RATE = 44100;
const CHANNELS = 2;
const FRAME_BYTES = 4 * CHANNELS;

export function createDawBridge({ scriptPath, cwd, outDir }) {
  let child = null;
  let ready = null; // { port, discovery }
  let starting = null;
  let lines = [];
  const logs = [];
  let dead = false;

  function record(line) {
    logs.push(line);
    if (logs.length > 200) logs.shift();
  }

  function spawnChild() {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    delete env.NODE_OPTIONS;
    const args = [scriptPath, '--name', 'DSH Workbench', '--out', outDir];
    child = spawn(process.execPath, args, {
      cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    dead = false;
    let buffer = '';
    const onChunk = (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        record(line);
        if (line.startsWith('{')) {
          try {
            const msg = JSON.parse(line);
            if (msg.event === 'ready' && Number(msg.port) > 0) ready = { port: Number(msg.port), discovery: String(msg.discovery || '') };
          } catch {}
        }
      }
    };
    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', (c) => {
      for (const line of c.toString('utf8').split('\n')) {
        const t = line.trim();
        if (t) record(t);
      }
    });
    child.on('exit', () => {
      dead = true;
      child = null;
      ready = null;
    });
    child.on('error', (e) => {
      record('spawn error: ' + e.message);
      dead = true;
      child = null;
    });
  }

  async function start({ timeoutMs = 8000 } = {}) {
    if (child && !dead) return { ok: true, ...status() };
    if (starting) return starting;
    starting = (async () => {
      ready = null;
      spawnChild();
      const t0 = Date.now();
      while (!ready && !dead && Date.now() - t0 < timeoutMs) {
        await new Promise((r) => setTimeout(r, 80));
      }
      if (!ready) return { ok: false, error: 'bridge_not_ready', detail: logs.slice(-3).join(' | ') };
      return { ok: true, ...status() };
    })();
    try {
      return await starting;
    } finally {
      starting = null;
    }
  }

  function stop() {
    if (!child) return { ok: true, stopped: false };
    try {
      child.kill();
    } catch {}
    child = null;
    ready = null;
    dead = true;
    return { ok: true, stopped: true };
  }

  function status() {
    return {
      running: Boolean(child && !dead),
      port: ready?.port ?? null,
      discovery: ready?.discovery ?? null,
      log: logs.slice(-12),
    };
  }

  function dispose() {
    stop();
  }

  return { start, stop, status, dispose, logs: () => logs.slice(-50) };
}

/* ------------------------------ 结果侧 ------------------------------ */

// 读出桥落盘的 manifest（OpenUtau 推过来的 part 清单）。
export async function readCapture(outDir) {
  const manifestPath = join(outDir, 'manifest.json');
  const projectPath = join(outDir, 'project.ustx');
  const manifest = existsSync(manifestPath)
    ? JSON.parse(await readFile(manifestPath, 'utf8'))
    : { apiVersion: null, connectedAt: null, parts: [], tracks: [] };
  return {
    connected: Boolean(manifest.connectedAt),
    connectedAt: manifest.connectedAt ?? null,
    project: manifest.project ?? null,
    hasProjectFile: existsSync(projectPath),
    tracks: manifest.tracks ?? [],
    parts: manifest.parts ?? [],
  };
}

// 把每个 part 转成 wav，并把它们按 startMs 叠成一条 vocal.wav。
export async function collectCapture(outDir, capture) {
  await mkdir(outDir, { recursive: true });
  const parts = [];
  const missing = [];
  for (const part of capture.parts) {
    const file = join(outDir, String(part.file));
    if (!existsSync(file)) {
      missing.push(part.file);
      continue;
    }
    const pcm = await readFile(file);
    const frames = Math.floor(pcm.length / FRAME_BYTES);
    const startMs = Number(part.startMs) || 0;
    parts.push({
      hash: String(part.hash),
      trackNo: part.trackNo,
      startMs,
      startFrame: Math.round((startMs / 1000) * SAMPLE_RATE),
      frames,
      samples: new Float32Array(pcm.buffer, pcm.byteOffset, frames * CHANNELS),
    });
    const wavName = `part-${part.trackNo ?? 0}-${startMs}ms.wav`;
    await writeFile(join(outDir, wavName), float32ToWav(pcm.subarray(0, frames * FRAME_BYTES)));
  }

  if (parts.length === 0) {
    return { ok: false, error: 'no_audio', detail: '桥还没收到音频：OpenUtau 得先渲染过这些 part。', missing };
  }

  const mixed = mixParts(parts);
  const vocalPath = join(outDir, 'vocal.wav');
  await writeFile(vocalPath, float32ToWav(mixed.pcm));

  return {
    ok: true,
    vocal: vocalPath,
    parts: parts.map((p) => ({ hash: p.hash, trackNo: p.trackNo, startMs: p.startMs, frames: p.frames })),
    durationMs: Math.round((mixed.frames / SAMPLE_RATE) * 1000),
    peak: Number(mixed.peak.toFixed(4)),
    missing,
  };
}

export async function listCaptureFiles(outDir) {
  if (!existsSync(outDir)) return [];
  const names = await readdir(outDir);
  const rows = [];
  for (const name of names) {
    const info = await stat(join(outDir, name));
    rows.push({ name, bytes: info.size });
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name));
}
