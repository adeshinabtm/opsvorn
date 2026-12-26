// @ts-check
'use strict';

// Worker thread started by debugger.js. Its inspector session, connected to the main thread, sets a
// conditional breakpoint for every probe. The condition calls debugger.js on the main thread, which
// reads the variables it needs and lets the application go on. The main thread only pauses when a probe
// is due to record all variables: then their scopes are passed to debugger.js as well. Nothing but that
// may happen between pause and resume, and an error there must not keep the application paused.

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { parentPort, workerData } = require('worker_threads');

/** @type {{ root: string, sync: Int32Array }} */
const { root, sync } = workerData;
const port = /** @type {import('worker_threads').MessagePort} */ (parentPort);
// Shared with debugger.js: [0] is 1 while the session is connected, [1] becomes 1 once 'detach' is done.
const CONNECTED = 0;
const DETACHED = 1;
const CONTEXT_LINES = 5;
const MAX_FRAMES = 30;
const MAX_CLOSURES = 3;
// Applications load hundreds of files at once.
const SCRIPTS_SETTLE_MS = 50;

/**
 * @typedef {{ key: string, file: string, line: number, condition: string }} Wanted
 * @typedef {{ id: string, url: string, file: string, mapUrl: string, map?: SourceMap | null }} Script
 * @typedef {{ name: string, script: Script, line: number, column: number, id: string, keys: Set<string>, at: { file: string, line: number, source: number } }} Spot
 *   a breakpoint and the probes it serves, as V8 takes only one per place
 * @typedef {{ sources: Array<{ name: string, file: string }>, contents: Array<string | null>, segments: Array<[number, number, number, number]> }} SourceMap
 *   segments: [generated line, generated column, source, original line], by generated position
 */

/** @type {import('inspector').Session | undefined} */
let session;
/** @type {Map<string, Script>} */
const scripts = new Map();
/** @type {Map<string, Wanted & { spots: Map<string, Spot>, resting: boolean, told: string }>} by key; spots by script */
const probes = new Map();
/** @type {Map<string, Spot>} by script, line and column */
const spots = new Map();
let enabled = false;

/** @param {unknown} err */
const message = (err) => (err instanceof Error ? err.message : String(/** @type {any} */ (err)?.message ?? err));

/** @param {string} method @param {object} [params] @returns {Promise<any>} */
function post(method, params) {
  return new Promise((resolve, reject) => {
    if (!session) return reject(new Error('the inspector session is closed'));
    session.post(method, params, (err, result) => (err ? reject(err) : resolve(result)));
  });
}

/** Path segments of a file name as people write it: `src/orders.ts`, `./src\\orders.ts`. @param {string} file */
function segments(file) {
  return file.split(/[\\/]+/).filter((s) => s && s !== '.');
}

/** How well a loaded file matches what was asked for: 2 the whole path, 1 its end, 0 not at all. @param {string} file @param {string[]} want */
function matches(file, want) {
  const have = segments(file);
  if (want.length > have.length) return 0;
  for (let i = 1; i <= want.length; i++) if (have[have.length - i] !== want[want.length - i]) return 0;
  return have.length === want.length || segments(relative(file)).length === want.length ? 2 : 1;
}

/** @param {string} file */
function relative(file) {
  if (!path.isAbsolute(file)) return file;
  const rel = path.relative(root, file);
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

/** @param {string} url */
function toFile(url) {
  if (!url.startsWith('file://')) return url;
  try {
    return fileURLToPath(url);
  } catch {
    return url;
  }
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** @type {Int8Array} */
const DIGITS = new Int8Array(128).fill(-1);
for (let i = 0; i < 64; i++) DIGITS[BASE64.charCodeAt(i)] = i;

/** @param {string} mappings @returns {Array<[number, number, number, number]>} */
function decode(mappings) {
  /** @type {Array<[number, number, number, number]>} */
  const out = [];
  const state = [0, 0, 0, 0]; // generated column, source, original line, original column
  let line = 0;
  let n = 0;
  let shift = 0;
  let at = 0;
  const end = () => {
    if (at >= 4) out.push([line, state[0], state[1], state[2]]);
    at = 0;
  };
  for (let i = 0; i < mappings.length; i++) {
    const c = mappings.charCodeAt(i);
    if (c === 44 || c === 59) {
      end();
      if (c === 59) {
        line++;
        state[0] = 0;
      }
      continue;
    }
    const d = DIGITS[c] ?? -1;
    if (d < 0) throw new Error('unreadable source map');
    n += (d & 31) << shift;
    if (d & 32) shift += 5;
    else {
      if (at < 4) state[at] += n & 1 ? -(n >> 1) : n >> 1;
      at++;
      n = shift = 0;
    }
  }
  end();
  return out;
}

/** The source map of a script, or null. @param {Script} script @returns {SourceMap | null} */
function sourceMap(script) {
  if (script.map !== undefined) return script.map;
  script.map = null;
  if (!script.mapUrl) return null;
  try {
    let text;
    let base = path.dirname(script.file);
    const data = /^data:[^,]*?(;base64)?,/.exec(script.mapUrl);
    if (data) {
      const body = script.mapUrl.slice(data[0].length);
      text = data[1] ? Buffer.from(body, 'base64').toString() : decodeURIComponent(body);
    } else {
      const file = script.mapUrl.startsWith('file://') ? toFile(script.mapUrl) : path.resolve(base, decodeURIComponent(script.mapUrl));
      base = path.dirname(file);
      text = fs.readFileSync(file, 'utf8');
    }
    const json = JSON.parse(text.replace(/^\)\]\}'[^\n]*\n/, ''));
    if (typeof json.mappings !== 'string' || !Array.isArray(json.sources)) return null;
    const prefix = typeof json.sourceRoot === 'string' ? json.sourceRoot : '';
    script.map = {
      sources: json.sources.map((/** @type {unknown} */ s) => {
        const name = `${prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix}${String(s ?? '')}`;
        const url = /^[a-z][a-z0-9+.-]+:\/\//i.exec(name);
        // webpack://app/./src/orders.ts: only the path means something.
        const file = !url ? path.resolve(base, name) : name.startsWith('file://') ? toFile(name) : name.slice(url[0].length).replace(/^[^/]*\//, '');
        return { name, file };
      }),
      contents: Array.isArray(json.sourcesContent) ? json.sourcesContent : [],
      segments: decode(json.mappings),
    };
  } catch (err) {
    port.postMessage({ type: 'debug', message: `source map of ${script.file}: ${message(err)}` });
  }
  return script.map;
}

/** The original place of a generated one. @param {Script} script @param {number} line 0-based @param {number} column */
function original(script, line, column) {
  const map = sourceMap(script);
  if (!map) return { file: script.file, line: line + 1, source: -1 };
  let lo = 0;
  let hi = map.segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const s = map.segments[mid];
    if (s[0] < line || (s[0] === line && s[1] <= column)) lo = mid + 1;
    else hi = mid;
  }
  const s = map.segments[lo - 1];
  if (!s || s[0] !== line || !map.sources[s[2]]) return { file: script.file, line: line + 1, source: -1 };
  return { file: map.sources[s[2]].file, line: s[3] + 1, source: s[2] };
}

/** @param {string} file */
const isLibrary = (file) => /(^|[\\/])node_modules[\\/]/.test(file) || file.startsWith('node:');

/** The places in loaded scripts that the file and line of a probe stand for. @param {Wanted} probe */
function find(probe) {
  const want = segments(probe.file);
  /** @type {Array<{ rank: number, file: string, script: Script, source: number }>} */
  const found = [];
  for (const script of scripts.values()) {
    const map = isLibrary(script.file) ? null : sourceMap(script);
    if (map) {
      map.sources.forEach((s, i) => {
        const rank = matches(s.file, want);
        if (rank) found.push({ rank: rank + 2, file: s.file, script, source: i });
      });
    }
    const rank = matches(script.file, want);
    if (rank) found.push({ rank: isLibrary(script.file) ? rank - 2 : rank, file: script.file, script, source: -1 });
  }
  const best = Math.max(...found.map((f) => f.rank));
  const places = found.filter((f) => f.rank === best);
  const files = [...new Set(places.map((p) => p.file))];
  if (files.length > 1) {
    const list = files.slice(0, 3).map(relative).join(', ');
    throw new Error(`${files.length} files are called ${probe.file}: ${list}${files.length > 3 ? ', …' : ''}. Give more of the path`);
  }
  return places;
}

/** (Re)places the breakpoint of a spot for the probes it serves now. @param {Spot} spot */
async function arm(spot) {
  const { id } = spot;
  spot.id = '';
  if (id) await post('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => {});
  const conditions = [...spot.keys].map((key) => probes.get(key)?.condition).filter(Boolean);
  if (!conditions.length) return void spots.delete(spot.name);
  const location = { scriptId: spot.script.id, lineNumber: spot.line, columnNumber: spot.column };
  // Every probe has to be asked, so no short-circuit operators.
  const res = await post('Debugger.setBreakpoint', { location, condition: conditions.map((c) => `(${c})`).join('|') });
  spot.id = res.breakpointId;
  spot.at = original(spot.script, res.actualLocation.lineNumber, res.actualLocation.columnNumber ?? 0);
}

/** Sets the breakpoint of a probe in one script. @param {Wanted} probe @param {{ file: string, script: Script, source: number }} place */
async function place(probe, { script, source, file }) {
  const none = `${relative(file)} has no code in line ${probe.line} or below`;
  let line = probe.line - 1;
  let column = 0;
  const map = source < 0 ? null : sourceMap(script);
  if (map) {
    // The first generated code of the line, or of the next one that has code.
    let best;
    for (const s of map.segments) if (s[2] === source && s[3] >= probe.line - 1 && (!best || s[3] < best[3])) best = s;
    if (!best) throw new Error(none);
    line = best[0];
    column = best[1];
  }
  const name = `${script.id}:${line}:${column}`;
  const spot = spots.get(name) ?? { name, script, line, column, id: '', keys: new Set(), at: { file, line: probe.line, source } };
  spot.keys.add(probe.key);
  spots.set(name, spot);
  try {
    await arm(spot);
  } catch {
    spots.delete(name);
    throw new Error(none);
  }
  return spot;
}

/** The lines around a place, as the process runs them. @param {Script} script @param {{ file: string, line: number, source: number }} at */
async function around(script, at) {
  let text = at.source >= 0 ? sourceMap(script)?.contents[at.source] : undefined;
  if (typeof text !== 'string') {
    text = at.source >= 0 ? fs.readFileSync(at.file, 'utf8') : (await post('Debugger.getScriptSource', { scriptId: script.id })).scriptSource;
  }
  const lines = /** @type {string} */ (text).split(/\r?\n/);
  const from = Math.max(1, at.line - CONTEXT_LINES);
  return lines.slice(from - 1, at.line + CONTEXT_LINES).map((t, i) => ({ line: from + i, text: t.slice(0, 200) }));
}

/** Tells debugger.js how a probe does, once per change. @param {string} key @param {any} state */
function tell(key, state) {
  const p = probes.get(key);
  const told = JSON.stringify(state);
  if (!p || p.told === told) return;
  p.told = told;
  port.postMessage({ type: 'state', key, ...state });
}

/** Places a probe in every script it belongs to and doesn't have a breakpoint in yet. @param {string} key */
async function install(key) {
  const p = probes.get(key);
  if (!p || p.resting) return;
  try {
    const places = find(p).filter((x) => !p.spots.has(x.script.id));
    if (!places.length && !p.spots.size) return tell(key, { state: 'waiting' });
    for (const x of places) {
      const spot = await place(p, x);
      p.spots.set(x.script.id, spot);
      const source = await around(x.script, spot.at).catch(() => undefined);
      tell(key, { state: 'installed', file: relative(spot.at.file), line: spot.at.line, source });
    }
  } catch (err) {
    if (!p.spots.size) tell(key, { state: 'error', message: message(err) });
  }
}

/** @param {string} key */
async function uninstall(key) {
  const p = probes.get(key);
  if (!p) return;
  const left = [...p.spots.values()];
  p.spots.clear();
  for (const spot of left) {
    spot.keys.delete(key);
    await arm(spot).catch(() => {});
  }
}

/** @param {any[]} callFrames */
function stack(callFrames) {
  return callFrames.slice(0, MAX_FRAMES).map((f) => {
    const script = scripts.get(f.location.scriptId);
    const file = script?.file ?? toFile(f.url);
    const library = isLibrary(file);
    const at = script && !library ? original(script, f.location.lineNumber, f.location.columnNumber ?? 0) : { file, line: f.location.lineNumber + 1 };
    return { function: f.functionName || '<anonymous>', file: relative(at.file) || null, line: at.line, ...(library ? { library } : {}) };
  });
}

/** @param {any} params */
function onPaused(params) {
  // None for a `debugger` statement of the application or a breakpoint that was just removed.
  const hit = new Set(params.hitBreakpoints ?? []);
  const keys = [...spots.values()].filter((s) => hit.has(s.id)).flatMap((s) => [...s.keys]);
  const frame = params.callFrames?.[0];
  let closures = 0;
  const scopes = (frame?.scopeChain ?? []).filter((/** @type {any} */ s) => {
    if (s.type === 'closure') return ++closures <= MAX_CLOSURES;
    return s.type === 'local' || s.type === 'block' || s.type === 'catch';
  });
  if (!keys.length || !scopes.length) return void resume();
  const self = frame.this;
  const useful = self?.type === 'object' && self.objectId && !/^(global|Object \[global\])$/.test(self.className ?? '');
  post('Runtime.callFunctionOn', {
    functionDeclaration: 'function(keys, self, ...scopes) { globalThis[Symbol.for("opsvorn.debugger")]?.capture(JSON.parse(keys), self, [this, ...scopes]); }',
    objectId: scopes[0].object.objectId,
    arguments: [{ value: JSON.stringify(keys) }, useful ? { objectId: self.objectId } : { value: null }, ...scopes.slice(1).map((/** @type {any} */ s) => ({ objectId: s.object.objectId }))],
    silent: true,
    returnByValue: true,
  })
    .catch((err) => debug('recording variables', err))
    .then(resume)
    .then(() => port.postMessage({ type: 'stack', keys, frames: stack(params.callFrames) }))
    .catch((err) => debug('reading the stack', err));
}

const resume = () => post('Debugger.resume').catch(() => {});

/** @param {string} what @param {unknown} err */
const debug = (what, err) => port.postMessage({ type: 'debug', message: `live debugger: ${what} failed: ${message(err)}` });

/** @type {NodeJS.Timeout | undefined} */
let settling;

/** @param {{ params: any }} event */
function onScript({ params }) {
  const url = /** @type {string} */ (params.url);
  if (!url || params.executionContextAuxData?.type === 'page' || /^(node:|evalmachine|internal\/)/.test(url)) return;
  scripts.set(params.scriptId, { id: params.scriptId, url, file: toFile(url), mapUrl: params.sourceMapURL ?? '' });
  if (!enabled || settling || isLibrary(url)) return;
  settling = setTimeout(() => {
    settling = undefined;
    for (const key of probes.keys()) later(() => install(key));
  }, SCRIPTS_SETTLE_MS);
}

/** @param {Wanted[]} wanted */
async function set(wanted) {
  const keys = new Set(wanted.map((w) => w.key));
  for (const key of [...probes.keys()]) {
    if (keys.has(key)) continue;
    await uninstall(key);
    probes.delete(key);
  }
  const added = wanted.filter((w) => !probes.has(w.key));
  for (const w of added) probes.set(w.key, { ...w, spots: new Map(), resting: false, told: '' });
  if (!probes.size) {
    // Without the domain the application runs exactly as if there were no debugger.
    if (enabled) await post('Debugger.disable');
    enabled = false;
    scripts.clear();
    spots.clear();
    return;
  }
  if (!enabled) {
    await post('Debugger.enable', { maxScriptsCacheSize: 0 });
    enabled = true;
  }
  for (const w of added) await install(w.key);
}

function disconnect() {
  try {
    session?.disconnect();
  } catch {
    // already disconnected
  }
  session = undefined;
  Atomics.store(sync, CONNECTED, 0);
}

let work = Promise.resolve();
/** Runs one change after the other. @param {() => Promise<void>} change */
function later(change) {
  work = work.then(change).catch((err) => port.postMessage({ type: 'error', message: message(err) }));
}

port.on('message', (/** @type {any} */ m) => {
  if (m?.type === 'set') later(() => set(m.probes));
  else if (m?.type === 'rest') {
    const p = probes.get(m.key);
    if (!p) return;
    p.resting = true;
    later(() => uninstall(m.key));
  } else if (m?.type === 'wake') {
    const p = probes.get(m.key);
    if (!p) return;
    p.resting = false;
    p.told = '';
    later(() => install(m.key));
  } else if (m?.type === 'detach') {
    // The main thread is exiting and blocks in Atomics.wait() until this is done.
    disconnect();
    Atomics.store(sync, DETACHED, 1);
    Atomics.notify(sync, DETACHED);
  }
});

try {
  const inspector = require('inspector');
  session = new inspector.Session();
  session.connectToMainThread();
  Atomics.store(sync, CONNECTED, 1);
  // Node swallows errors of these handlers.
  session.on('Debugger.scriptParsed', (event) => {
    try {
      onScript(event);
    } catch (err) {
      debug('noting a script', err);
    }
  });
  session.on('Debugger.paused', ({ params }) => {
    try {
      onPaused(params);
    } catch (err) {
      void resume();
      debug('recording variables', err);
    }
  });
  port.postMessage({ type: 'ready' });
} catch (err) {
  port.postMessage({ type: 'error', message: message(err) });
}

