/**
 * Reading OpenUtau / UTAU projects back into our own note layer.
 *
 * Two formats, two very different shapes:
 *   - `.ustx` is YAML (OpenUtau). We parse a strict subset by hand: maps, lists,
 *     scalars, quoted strings. No anchors, no multi-doc, no flow collections
 *     beyond `[]` / `{}`. Unknown keys are kept so nothing is silently dropped,
 *     but only the fields we understand feed the model.
 *   - `.ust` is an INI-like Shift-JIS file (UTAU). Sections `[#0000]` are notes.
 *
 * The point is not to be a general parser; it is to read a real project without
 * lying about it. Whatever we cannot read raises an error with the line number.
 */

export const NATIVE_RESOLUTION = 480;

/* ------------------------------------------------------------------ decoding */

/**
 * Decode project bytes. UST is Shift-JIS in practice (Japanese voicebanks), but
 * people do hand us UTF-8 exports; BOM wins, strict UTF-8 next, Shift-JIS last.
 */
export function decodeProjectText(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    // Shift-JIS cannot be encoded by Node, only decoded — which is all we need.
    return new TextDecoder('shift_jis').decode(buf);
  }
}

/* --------------------------------------------------------------- YAML subset */

const BOOL_TRUE = new Set(['true', 'True', 'TRUE', 'yes', 'on']);
const BOOL_FALSE = new Set(['false', 'False', 'FALSE', 'no', 'off']);

function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) {
      return text.slice(0, i).replace(/\s+$/, '');
    }
  }
  return text;
}

/** Index of the `:` that separates key from value, or -1. Ignores quoted colons. */
function findColon(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ':') {
      const after = text[i + 1];
      if (after === undefined || after === ' ' || after === '\t') return i;
    }
  }
  return -1;
}

function unquote(text) {
  const value = text.trim();
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1).replaceAll("''", "'");
  }
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replaceAll('\\"', '"')
      .replaceAll('\\\\', '\\')
      .replaceAll('\\n', '\n')
      .replaceAll('\\t', '\t');
  }
  return value;
}

function scalar(text, lineNo) {
  const raw = text.trim();
  if (raw === '') return null;
  if (raw === '[]') return [];
  if (raw === '{}') return {};
  if (raw.startsWith("'") || raw.startsWith('"')) {
    if (raw.length < 2 || !raw.endsWith(raw[0])) {
      throw new Error(`YAML 第 ${lineNo} 行的引号没有闭合：${raw}`);
    }
    return unquote(raw);
  }
  if (BOOL_TRUE.has(raw)) return true;
  if (BOOL_FALSE.has(raw)) return false;
  if (raw === 'null' || raw === '~') return null;
  if (/^-?\d+$/.test(raw)) return Number.parseInt(raw, 10);
  if (/^-?\d*\.\d+$/.test(raw)) return Number.parseFloat(raw);
  return raw;
}

function prepareLines(text) {
  const out = [];
  const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const raw = cleaned.split(/\r?\n/);
  for (let i = 0; i < raw.length; i += 1) {
    const line = raw[i];
    if (line.trim() === '---') continue;
    const trimmedRight = line.replace(/\s+$/, '');
    const body = stripComment(trimmedRight);
    if (body.trim() === '') continue;
    if (/^\t/.test(body)) throw new Error(`YAML 第 ${i + 1} 行用了 Tab 缩进，必须用空格`);
    const indent = body.length - body.trimStart().length;
    out.push({ no: i + 1, indent, text: body.trim() });
  }
  return out;
}

function parseMap(lines, start, indent, target) {
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new Error(`YAML 第 ${line.no} 行缩进比同级多出 ${line.indent - indent} 个空格`);
    }
    if (line.text.startsWith('-')) break;
    const colon = findColon(line.text);
    if (colon === -1) throw new Error(`YAML 第 ${line.no} 行不是 key: value 形式：${line.text}`);
    const key = unquote(line.text.slice(0, colon));
    const rest = line.text.slice(colon + 1).trim();
    if (rest !== '' && (rest === '>' || rest === '|' || rest === '>-' || rest === '|-' || rest === '>+' || rest === '|+')) {
      // Block scalar: every following deeper line is content, not structure.
      const folded = rest.startsWith('>');
      const chunks = [];
      let j = i + 1;
      while (j < lines.length && lines[j].indent > indent) {
        chunks.push(lines[j].text);
        j += 1;
      }
      target[key] = folded ? chunks.join(' ') : chunks.join('\n');
      i = j;
      continue;
    }
    if (rest !== '') {
      target[key] = scalar(rest, line.no);
      i += 1;
      continue;
    }
    const next = lines[i + 1];
    if (!next) {
      target[key] = null;
      i += 1;
      continue;
    }
    // YAML allows a sequence at the same indent as its key ("indentless"):
    //   options:
    //   - ""
    if (next.indent === indent && next.text.startsWith('-')) {
      const [list, after] = parseList(lines, i + 1, indent);
      target[key] = list;
      i = after;
      continue;
    }
    if (next.indent <= indent) {
      target[key] = null;
      i += 1;
      continue;
    }
    if (next.text.startsWith('-')) {
      const [list, after] = parseList(lines, i + 1, next.indent);
      target[key] = list;
      i = after;
    } else {
      const child = {};
      i = parseMap(lines, i + 1, next.indent, child);
      target[key] = child;
    }
  }
  return i;
}

function parseList(lines, start, indent) {
  const list = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new Error(`YAML 第 ${line.no} 行缩进比同级多出 ${line.indent - indent} 个空格`);
    }
    if (!line.text.startsWith('-')) break;
    const rest = line.text.slice(1).trim();
    if (rest === '') {
      const next = lines[i + 1];
      if (!next || next.indent <= indent) {
        list.push(null);
        i += 1;
        continue;
      }
      if (next.text.startsWith('-')) {
        const [nested, after] = parseList(lines, i + 1, next.indent);
        list.push(nested);
        i = after;
      } else {
        const item = {};
        i = parseMap(lines, i + 1, next.indent, item);
        list.push(item);
      }
      continue;
    }
    const colon = findColon(rest);
    if (colon === -1) {
      list.push(scalar(rest, line.no));
      i += 1;
      continue;
    }
    const item = {};
    const key = unquote(rest.slice(0, colon));
    const value = rest.slice(colon + 1).trim();
    i += 1;
    if (value === '') {
      // The item's value may be a nested block: a map, or an indentless list
      // such as `- xs:` followed by `  - 1330`.
      const next = lines[i];
      if (next && next.indent > indent) {
        if (next.text.startsWith('-')) {
          const [nested, after] = parseList(lines, i, next.indent);
          item[key] = nested;
          i = after;
        } else {
          const child = {};
          i = parseMap(lines, i, next.indent, child);
          item[key] = child;
        }
      } else {
        item[key] = null;
      }
    } else {
      item[key] = scalar(value, line.no);
    }
    // Whatever follows deeper belongs to this item: either more keys
    // (`ys:` after a nested `- xs:` block) or their own indentless lists.
    const trailing = lines[i];
    if (trailing && trailing.indent > indent) {
      i = parseMap(lines, i, trailing.indent, item);
    }
    list.push(item);
  }
  return [list, i];
}

/** Parse the YAML subset OpenUtau writes into `.ustx`. */
export function parseYamlLite(text) {
  const lines = prepareLines(text);
  if (!lines.length) throw new Error('文件是空的');
  const base = lines[0].indent;
  if (lines[0].text.startsWith('-')) {
    const [list] = parseList(lines, 0, base);
    return list;
  }
  const root = {};
  parseMap(lines, 0, base, root);
  return root;
}

/* ---------------------------------------------------------------------- USTX */

const EMPTY_TRACK = { name: 'vocal', singer: '', renderer: '', mute: false };

function readTrack(raw) {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_TRACK };
  return {
    name: String(raw.track_name ?? 'vocal'),
    singer: String(raw.singer ?? ''),
    renderer: String(raw.renderer ?? ''),
    mute: Boolean(raw.mute),
  };
}

function readNote(raw, lineHint) {
  if (!raw || typeof raw !== 'object') throw new Error(`USTX ${lineHint} 处的音符不是对象`);
  const position = Number(raw.position);
  const duration = Number(raw.duration);
  const tone = Number(raw.tone);
  if (!Number.isFinite(position)) throw new Error(`USTX ${lineHint} 处音符缺 position`);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(`USTX ${lineHint} 处音符 duration 非法`);
  if (!Number.isFinite(tone)) throw new Error(`USTX ${lineHint} 处音符缺 tone`);
  return {
    position,
    duration,
    tone,
    lyric: String(raw.lyric ?? ''),
    pitch: null,
  };
}

/** Parse `.ustx` text into a format-neutral import result. */
export function parseUstx(text) {
  const doc = parseYamlLite(text);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('USTX 顶层不是映射');
  const resolution = Number(doc.resolution) || NATIVE_RESOLUTION;
  const bpm = Number(doc.bpm) || 120;
  const timeSignature = [
    Number(doc.time_signature?.beat_per_bar) || 4,
    Number(doc.time_signature?.beat_unit) || 4,
  ];
  const tracks = Array.isArray(doc.tracks) ? doc.tracks.map(readTrack) : [];

  const parts = Array.isArray(doc.voice_parts) ? doc.voice_parts : [];
  const notes = [];
  for (const [index, part] of parts.entries()) {
    if (!part || typeof part !== 'object') continue;
    const partPosition = Number(part.position) || 0;
    const partTrack = Number(part.track_no) || 0;
    if (tracks[partTrack]?.mute) continue;
    const rawNotes = Array.isArray(part.notes) ? part.notes : [];
    for (const rawNote of rawNotes) {
      const note = readNote(rawNote, `voice_parts[${index}]`);
      notes.push({ ...note, position: partPosition + note.position, part: index, track: partTrack });
    }
  }
  notes.sort((a, b) => a.position - b.position);

  const firstTrack = tracks[0] ?? { ...EMPTY_TRACK };
  return {
    format: 'ustx',
    version: String(doc.ustxVersion ?? ''),
    title: String(doc.name ?? ''),
    bpm,
    timeSignature,
    resolution,
    notes,
    track: firstTrack,
  };
}

/* ----------------------------------------------------------------------- UST */

function parseUstSections(text) {
  const sections = [];
  let current = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      current = { name: line.slice(1, -1), values: {}, line: i + 1 };
      sections.push(current);
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (current) current.values[key] = value;
  }
  return sections;
}

/** Parse `.ust` text (already decoded) into the same import shape. */
export function parseUst(text) {
  const sections = parseUstSections(text);
  const settings = sections.find((section) => section.name === '#SETTING')?.values ?? {};
  const bpm = Number.parseFloat(settings.Tempo ?? '') || 120;
  const notes = [];
  for (const section of sections) {
    if (!/^#\d+$/.test(section.name)) continue;
    const length = Number.parseFloat(section.values.Length ?? '');
    const num = Number.parseFloat(section.values.NoteNum ?? '');
    if (!Number.isFinite(length) || length <= 0) continue;
    if (!Number.isFinite(num)) continue;
    const lyric = section.values.Lyric ?? '';
    // UTAU rests are notes too; keep their duration in the timeline, drop the
    // note itself so the imported layer only carries things that are sung.
    if (lyric === 'R' || lyric === 'r' || lyric === '') {
      notes.push({ rest: true, duration: Math.round(length) });
      continue;
    }
    notes.push({
      position: null, // filled below, UST stores notes end to end
      duration: Math.round(length),
      tone: Math.round(num) + 12, // UTAU note 60 = C4 → MIDI 72
      lyric,
      pitch: null,
    });
  }
  let cursor = 0;
  const sung = [];
  for (const note of notes) {
    if (note.rest) {
      cursor += note.duration;
      continue;
    }
    note.position = cursor;
    cursor += note.duration;
    sung.push(note);
  }
  return {
    format: 'ust',
    version: String(sections.find((section) => section.name === '#VERSION')?.values['UST Version'] ?? ''),
    title: String(settings.ProjectName ?? ''),
    bpm,
    timeSignature: [4, 4],
    resolution: NATIVE_RESOLUTION,
    notes: sung,
    track: {
      name: String(settings.ProjectName ?? 'vocal') || 'vocal',
      singer: String(settings.VoiceDir ?? ''),
      renderer: '',
      mute: false,
    },
  };
}

/* -------------------------------------------------------------------- import */

function scaleTicks(value, fromResolution) {
  if (fromResolution === NATIVE_RESOLUTION) return value;
  return Math.round((value * NATIVE_RESOLUTION) / fromResolution);
}

function ticksToMs(ticks, bpm) {
  return (ticks / NATIVE_RESOLUTION) * (60000 / bpm);
}

/** Group imported notes into lyric lines: a gap of a beat or more starts a line. */
export function notesToLyrics(notes, bpm) {
  const beatMs = 60000 / bpm;
  const lines = [];
  let current = null;
  for (const note of notes) {
    if (!note.lyric) continue;
    const startMs = ticksToMs(note.position, bpm);
    const durMs = ticksToMs(note.duration, bpm);
    if (!current || startMs - current.endMs >= beatMs) {
      current = { text: '', startMs, endMs: startMs, chars: [] };
      lines.push(current);
    }
    current.chars.push({
      ch: note.lyric,
      startMs: Math.round(startMs),
      durMs: Math.round(durMs),
      confidence: null,
      estimated: false,
    });
    current.text += note.lyric;
    current.endMs = startMs + durMs;
  }
  return lines.map((line) => ({
    ...line,
    startMs: Math.round(line.startMs),
    endMs: Math.round(line.endMs),
  }));
}

/**
 * Apply a parsed import to a project, in place. Imported timing is measured
 * (it came from a file), so provenance entries here are `estimated: false`.
 */
export function applyImport(project, imported) {
  const bpm = Number(imported.bpm) > 0 ? Number(imported.bpm) : Number(project.meta.bpm) || 120;
  project.meta.bpm = bpm;
  if (Array.isArray(imported.timeSignature) && imported.timeSignature.length === 2) {
    project.meta.timeSignature = [Number(imported.timeSignature[0]) || 4, Number(imported.timeSignature[1]) || 4];
  }
  if (imported.title && (!project.meta.title || project.meta.title === '未命名工程')) {
    project.meta.title = imported.title;
  }

  const notes = imported.notes.map((note) => ({
    position: scaleTicks(note.position, imported.resolution ?? NATIVE_RESOLUTION),
    duration: Math.max(1, scaleTicks(note.duration, imported.resolution ?? NATIVE_RESOLUTION)),
    tone: note.tone,
    lyric: note.lyric,
    pitch: null,
  }));

  project.notes = {
    format: 'ufdata',
    tracks: [{ notes, pitch: { ticks: [], values: [], isAbsolute: false } }],
  };
  project.lyrics.lines = notesToLyrics(notes, bpm);
  project.lyrics.source = { kind: imported.format, path: imported.path ?? '', hash: imported.hash ?? '' };

  const existing = project.tracks.find((track) => track.id === 'v1');
  const track = {
    id: 'v1',
    type: 'vocal',
    voicebank: imported.track?.singer ?? '',
    ufdataTrack: 0,
    partStartMs: 0,
    partEndMs: Math.round(ticksToMs(Math.max(0, ...notes.map((n) => n.position + n.duration)), bpm)),
  };
  if (existing) Object.assign(existing, track);
  else project.tracks.unshift(track);

  project.provenance.push({
    step: 'project_import',
    tool: 'dsh-vsing',
    version: '0.1.0',
    at: new Date().toISOString(),
    params: {
      format: imported.format,
      path: imported.path ?? '',
      notes: notes.length,
      resolution: imported.resolution ?? NATIVE_RESOLUTION,
      bpm,
    },
    estimated: false,
  });
  return project;
}

/** Detect the format from a filename; callers can override. */
export function detectFormat(filename) {
  const lower = String(filename ?? '').toLowerCase();
  if (lower.endsWith('.ustx')) return 'ustx';
  if (lower.endsWith('.ust')) return 'ust';
  if (lower.endsWith('.ufdata')) return 'ufdata';
  return '';
}

/** Parse text by format, raising a clear error for unknown formats. */
export function parseProject(format, text) {
  if (format === 'ustx') return parseUstx(text);
  if (format === 'ust') return parseUst(text);
  throw new Error(`还不支持这种格式：${format || '(未知)'}；目前能读 .ustx 和 .ust`);
}
