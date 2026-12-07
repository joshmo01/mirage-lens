/* Mirage on-device worker: official Cactus WASM engine (Apache-2.0) + mirage.cact from Hugging Face.
   Nothing leaves the device except the one-time model download. */
'use strict';
const ENGINE_VERSION = '4.2.2';
const MODEL_REV = '76c1e9e53381aca8fc3843c636216c96ff220122';
const MODEL_URL = `https://huggingface.co/Cactus-Compute/mirage/resolve/${MODEL_REV}/mirage.cact`;
const MODEL_SHA256 = '4249a0f7515272ff76b9414bec17d7e7daf84b15b66c7fb4f17fce1e66f9f237';
const MODEL_CACHE = 'mirage-model-' + MODEL_REV.slice(0, 8);
const OUT_CAP = 16 * 1024 * 1024;
const PROVENANCE = { model: `Cactus-Compute/mirage@${MODEL_REV.slice(0, 8)} (mirage.cact, 2-bit)`, engine: `cactus wasm ${ENGINE_VERSION}`, runs: 'on-device (WebAssembly)' };

async function sha256hex(bytes) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}

async function getModel(progress) {
  let cache = null;
  try { cache = await caches.open(MODEL_CACHE); } catch (_) { /* Cache API unavailable */ }
  if (cache) {
    const hit = await cache.match(MODEL_URL);
    if (hit) { const b = new Uint8Array(await hit.arrayBuffer()); progress(b.length, b.length, true); return { bytes: b, cached: true }; }
  }
  // Primary: pinned Hugging Face revision. Fallback: same-origin mirror of the identical file (checksum-verified either way).
  let res = null, lastErr = null;
  for (const src of [MODEL_URL, 'models/mirage.cact']) {
    try { res = await fetch(src, src === MODEL_URL ? { mode: 'cors' } : {}); if (res.ok) break; lastErr = new Error(`HTTP ${res.status}`); res = null; }
    catch (e) { lastErr = e; res = null; console.warn('model source failed', src, e && e.message); }
  }
  if (!res) throw new Error('Model download failed (' + (lastErr && lastErr.message) + ')');
  const total = Number(res.headers.get('Content-Length')) || 21611043;
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; chunks.push(value); got += value.length; progress(got, total, false); }
  const bytes = new Uint8Array(got); let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
  const sum = await sha256hex(bytes);
  if (sum !== MODEL_SHA256) throw new Error('Model checksum mismatch, download corrupted. Try again.');
  if (cache) { try { await cache.put(MODEL_URL, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (_) { /* quota */ } }
  return { bytes, cached: false };
}

let state = null, loading = null;
async function load() {
  const t0 = performance.now();
  self.postMessage({ type: 'status', text: 'Starting engine…' });
  importScripts('engine/cactus.js');
  const wasm = await (await fetch('engine/cactus.wasm')).arrayBuffer();
  const engine = await self.createCactus({ wasmBinary: new Uint8Array(wasm) });
  const { bytes, cached } = await getModel((r, t, c) => self.postMessage({ type: 'progress', received: r, total: t, cached: c }));
  self.postMessage({ type: 'status', text: 'Loading model into memory…' });
  const p = engine._malloc(bytes.length);
  if (!p) throw new Error('Not enough memory for the model');
  engine.HEAPU8.set(bytes, p);
  if (engine._cactus_load(p, BigInt(bytes.length)) < 0) throw new Error('Model failed to load: ' + lastError(engine));
  if (!(engine._cactus_models() & 4)) throw new Error('Archive is not a Mirage vision model');
  const out = engine._malloc(OUT_CAP);
  state = { engine, out };
  self.postMessage({ type: 'ready', ms: performance.now() - t0, cached, provenance: PROVENANCE });
  return state;
}
function lastError(e) { try { return e.UTF8ToString(e.ccall('cactus_last_error', 'number', [], [])); } catch (_) { return 'unknown error'; } }

function describe({ engine, out }, rgb, width, height, options, language) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 1024 || height > 1024 || rgb.length !== width * height * 3) throw new Error('Invalid image dimensions');
  const ip = engine._malloc(rgb.byteLength);
  if (!ip) throw new Error('Image too large for memory');
  try {
    engine.HEAPU8.set(rgb, ip);
    const t = performance.now();
    const code = engine.ccall('cactus_describe', 'number',
      ['number', 'number', 'number', 'string', 'string', 'string', 'number', 'number'],
      [ip, width, height, JSON.stringify(options || {}), language || null, null, out, OUT_CAP]);
    const ms = performance.now() - t;
    if (code < 0) throw new Error(lastError(engine) || 'Analysis failed');
    return { result: JSON.parse(engine.UTF8ToString(out)), ms };
  } finally { engine._free(ip); }
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(async () => {
    const { id, type } = data;
    try {
      const s = state || await (loading ??= load().catch(e => { loading = null; throw e; }));
      if (type === 'load') return;
      if (type === 'run') {
        const runs = {};
        for (const job of data.jobs) runs[job.name] = describe(s, data.rgb, data.width, data.height, job.options, data.language);
        self.postMessage({ id, type: 'result', runs, provenance: PROVENANCE });
      }
    } catch (e) {
      self.postMessage({ id, type: 'error', message: e && e.message ? e.message : String(e) });
    }
  });
};
