'use strict';
const $ = id => document.getElementById(id);
const APP_VERSION = '1.0.0';
const DOC_TYPES = ['invoice', 'PAN card', 'Aadhaar card', 'bank cheque', 'GST certificate', 'bank statement', 'other'];
const DEFAULT_SCHEMA = { doc_type: { enum: DOC_TYPES }, has_signature: { enum: ['yes', 'no'] }, has_photo_of_person: { enum: ['yes', 'no'] }, total_amount: { type: 'string' } };
const COLORS = ['#3ddc97', '#5aa9ff', '#ff9f43', '#ff6b9a', '#c38bff', '#ffd166', '#4dd6e8', '#ff6b6b'];
const colorFor = id => COLORS[(Math.abs(id | 0)) % COLORS.length];
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let mode = 'scene', stream = null, live = false, lastRGB = null, lastResult = null, lastExport = null, ready = false, busy = false, provenance = null;

// ---------- worker ----------
const worker = new Worker('worker.js');
let seq = 0; const pending = new Map();
worker.onmessage = ({ data }) => {
  if (data.type === 'progress') {
    const pct = data.total ? Math.min(100, data.received / data.total * 100) : 0;
    $('loadBar').classList.remove('hidden'); $('loadFill').style.width = pct + '%';
    $('loadText').textContent = data.cached ? 'Model loaded from on-device cache' : `Downloading model ${(data.received / 1048576).toFixed(1)} / ${(data.total / 1048576).toFixed(1)} MB`;
    return;
  }
  if (data.type === 'status') { $('modelStatus').textContent = data.text; return; }
  if (data.type === 'ready') {
    ready = true; provenance = data.provenance;
    $('modelStatus').textContent = `Model ready on-device · loaded in ${(data.ms / 1000).toFixed(1)} s${data.cached ? ' (cached)' : ''}`;
    $('aboutProv').textContent = `${provenance.model} · ${provenance.engine}`;
    setTimeout(() => $('loadBar').classList.add('hidden'), 1200);
    return;
  }
  const p = pending.get(data.id); if (!p) return; pending.delete(data.id);
  data.type === 'error' ? p.reject(new Error(data.message)) : p.resolve(data);
};
worker.onerror = e => showError('Worker error: ' + (e.message || e));
function call(msg) { const id = ++seq; return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); worker.postMessage({ ...msg, id }); }); }
function loadModel() {
  $('modelStatus').textContent = 'Loading model…';
  call({ type: 'load' }).catch(e => { $('modelStatus').textContent = 'Model failed to load'; showError(e.message + ' — check your connection and reload.'); });
}

// ---------- image capture ----------
function toRGB(source, maxSide) {
  const w0 = source.videoWidth || source.naturalWidth, h0 = source.videoHeight || source.naturalHeight;
  if (!w0 || !h0) throw new Error('No image yet');
  const k = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
  const c = $('grab'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  const px = ctx.getImageData(0, 0, w, h).data, rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
  return { rgb, width: w, height: h };
}

let queued = null, runCount = 0;
async function analyse(source, opts = {}) {
  if (busy) { if (!opts.liveEl) queued = [source, opts]; return; } // keep only the newest still-image request
  busy = true; hideError();
  $('busy').classList.remove('hidden'); $('busyText').textContent = ready ? 'Analysing on-device…' : 'Waiting for model…';
  try {
    const img = toRGB(source, opts.maxSide || 1024);
    lastRGB = img;
    const lang = $('langSel').value || null;
    const jobs = mode === 'doc'
      ? [{ name: 'describe', options: { sections: ['scene', 'text'], fields: ['bbox', 'score'], max_text_lines: 200 } }, { name: 'form', options: { form: { doc_type: { enum: DOC_TYPES } } } }]
      : [{ name: 'describe', options: { sections: ['scene', 'objects', 'text', 'relations', 'reasoning'], fields: ['bbox', 'score', 'description'].concat($('masksChk').checked ? ['mask'] : []), mask_format: 'polygons' } }];
    const t0 = performance.now();
    const res = await call({ type: 'run', rgb: img.rgb, width: img.width, height: img.height, jobs, language: lang });
    const total = performance.now() - t0;
    const parts = Object.entries(res.runs).map(([k, v]) => `${k} ${Math.round(v.ms)} ms`).join(' · ');
    $('timing').textContent = `On-device inference: ${parts} · total ${Math.round(total)} ms · input ${img.width}×${img.height}`;
    lastResult = { runs: res.runs, img: { width: img.width, height: img.height } };
    if (mode === 'doc') renderDoc(res.runs); else renderScene(res.runs.describe.result);
    drawOverlay(opts.liveEl || currentMedia()); runCount++;
  } catch (e) { showError(e.message); }
  finally {
    busy = false; $('busy').classList.add('hidden');
    if (queued) { const [s, o] = queued; queued = null; analyse(s, o); }
  }
}

// ---------- overlay ----------
function currentMedia() { return !$('photo').classList.contains('hidden') ? $('photo') : $('video'); }
function contentRect(el) {
  const w0 = el.videoWidth || el.naturalWidth, h0 = el.videoHeight || el.naturalHeight, bw = el.clientWidth, bh = el.clientHeight;
  const k = Math.min(bw / w0, bh / h0), w = w0 * k, h = h0 * k;
  return { x: el.offsetLeft + (bw - w) / 2, y: el.offsetTop + (bh - h) / 2, w, h };
}
function drawOverlay(el) {
  const cv = $('overlay'), ctx = cv.getContext('2d');
  if (!lastResult || !el || el.classList.contains('hidden')) { cv.width = cv.height = 0; return; }
  const r = contentRect(el), dpr = window.devicePixelRatio || 1;
  Object.assign(cv.style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h + 'px' });
  cv.width = Math.round(r.w * dpr); cv.height = Math.round(r.h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, r.w, r.h);
  const sx = r.w / 1000, sy = r.h / 1000, res = lastResult.runs.describe.result;
  ctx.lineWidth = 2; ctx.font = '600 12px -apple-system,sans-serif';
  if (mode === 'scene') {
    (res.objects || []).forEach((o, i) => {
      const col = colorFor(o.id ?? i);
      if ($('masksChk').checked && Array.isArray(o.mask)) {
        ctx.fillStyle = col + '40'; ctx.strokeStyle = col;
        for (const poly of o.mask) { if (!Array.isArray(poly) || poly.length < 6) continue; ctx.beginPath(); ctx.moveTo(poly[0] * sx, poly[1] * sy); for (let k = 2; k < poly.length; k += 2) ctx.lineTo(poly[k] * sx, poly[k + 1] * sy); ctx.closePath(); ctx.fill(); }
      }
      if (o.bbox) { const [x0, y0, x1, y1] = o.bbox; ctx.strokeStyle = col; ctx.strokeRect(x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy); label(ctx, `${o.name} ${pct(o.score)}`, x0 * sx, y0 * sy, col); }
    });
  }
  if ($('textBoxChk').checked) {
    ctx.setLineDash([4, 3]);
    for (const t of res.text || []) { if (!t.bbox) continue; const [x0, y0, x1, y1] = t.bbox; ctx.strokeStyle = '#ffd166'; ctx.strokeRect(x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy); }
    ctx.setLineDash([]);
  }
}
function label(ctx, s, x, y, col) { const w = ctx.measureText(s).width + 8; const ty = y > 16 ? y - 16 : y; ctx.fillStyle = col; ctx.fillRect(x, ty, w, 16); ctx.fillStyle = '#04130c'; ctx.fillText(s, x + 4, ty + 12); }
const pct = v => v == null ? '' : Math.round(v * 100) + '%';
window.addEventListener('resize', () => drawOverlay(currentMedia()));

// ---------- scene rendering ----------
function captionFrom(res) {
  const parts = String(res.reasoning || '').split('|').map(s => s.trim()).filter(s => s && !/^lang:/i.test(s));
  if (parts[0]) return parts[0][0].toUpperCase() + parts[0].slice(1) + '.';
  const names = (res.objects || []).map(o => o.name); return names.length ? 'Shows ' + [...new Set(names)].join(', ') + '.' : 'No description returned.';
}
function renderScene(res) {
  $('sceneOut').classList.remove('hidden'); $('docOut').classList.add('hidden'); $('exportBar').classList.remove('hidden');
  $('caption').textContent = captionFrom(res);
  $('sceneChips').innerHTML = Object.entries(res.scene || {}).map(([k, v]) => `<span class="chip">${esc(k)}: ${esc(v)}</span>`).join('');
  const objs = res.objects || [];
  $('objCount').textContent = `(${objs.length})`;
  $('objList').innerHTML = objs.map((o, i) => `<li><span class="sw" style="background:${colorFor(o.id ?? i)}"></span><b>${esc(o.name)}</b> <span class="muted">${pct(o.score)}</span>${o.description ? ' · ' + Object.values(o.description).map(esc).join(' · ') : ''}</li>`).join('') || '<li class="muted">None found</li>';
  const text = res.text || [];
  $('textCard').classList.toggle('hidden', !text.length);
  $('textList').innerHTML = text.map(t => `<li>${esc(t.string)} <span class="muted">${pct(t.score)}</span></li>`).join('');
  const byId = {}; objs.forEach(o => { if (!(o.id in byId)) byId[o.id] = o.name; });
  const rels = res.relations || [];
  $('relCard').classList.toggle('hidden', !rels.length);
  $('relList').innerHTML = rels.map(r => `<li>${esc(byId[r.subject] ?? r.subject)} <b>${esc(String(r.predicate).replace(/_/g, ' '))}</b> ${esc(byId[r.object] ?? r.object ?? '')}</li>`).join('');
  $('reasonList').innerHTML = String(res.reasoning || '').split('|').map(s => s.trim()).filter(s => s && !/^lang:/i.test(s)).map(s => `<li>${esc(s)}</li>`).join('');
  lastExport = { app: 'Mirage Lens ' + APP_VERSION, mode: 'scene', created: new Date().toISOString(), provenance, image: lastResult.img, timing_ms: Math.round(lastResult.runs.describe.ms), result: res };
  $('rawJson').textContent = JSON.stringify(lastExport, null, 1);
}

// ---------- document rendering ----------
function fmtVal(v) {
  if (v == null || v === '') return '<span class="muted">not found</span>';
  if (typeof v === 'string') return esc(v);
  if (v.value && 'checksum_ok' in v) return `${esc(v.value)} ${v.checksum_ok ? '<span class="ok">✓ checksum valid</span>' : `<span class="bad">✗ checksum fails (expected …${esc(v.expected_check_char)})</span>`}${v.corrected ? ' <span class="hint">(OCR-corrected from ' + esc(v.read) + ')</span>' : ''}${v.state ? `<br><span class="muted">${esc(v.state)} · PAN ${esc(v.pan)}</span>` : ''}`;
  if (v.masked) return `${esc(v.masked)} ${v.checksum_ok ? '<span class="ok">✓ Verhoeff valid</span>' : '<span class="bad">✗ check digit fails</span>'}`;
  if (v.value) return `${esc(v.value)}${v.holder_type ? ` <span class="muted">(${esc(v.holder_type)})</span>` : ''}${v.bank_code ? ` <span class="muted">bank ${esc(v.bank_code)}</span>` : ''}${v.corrected ? ' <span class="hint">(OCR-corrected from ' + esc(v.read) + ')</span>' : ''}`;
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => `${esc(k)}: ${esc(x)}`).join('<br>');
  return esc(v);
}
function probBars(probs) {
  return Object.entries(probs || {}).sort((a, b) => b[1] - a[1]).map(([k, p]) => `<div class="muted">${k === '-' ? '(abstain)' : esc(k)} ${(p * 100).toFixed(1)}%</div><div class="bar"><i style="width:${(p * 100).toFixed(1)}%"></i></div>`).join('');
}
function renderDoc(runs) {
  $('docOut').classList.remove('hidden'); $('sceneOut').classList.add('hidden'); $('exportBar').classList.remove('hidden');
  const res = runs.describe.result, form = runs.form?.result?.form;
  const a = DocParse.analyse(res.text || [], form);
  const dt = a.doc_type;
  $('docType').innerHTML = `<div class="caption">${esc(dt.value)}</div><div class="muted">Based on: ${esc(dt.basis)}${Object.keys(dt.rules).length ? ' · keyword hits ' + esc(JSON.stringify(dt.rules)) : ''}</div>` +
    (dt.mirage ? `<details><summary class="muted">Mirage's own choice: ${esc(dt.mirage.value ?? 'abstained')} (top: ${esc(dt.mirage.top?.label)} ${pct(dt.mirage.top?.p)})</summary>${probBars(dt.mirage.probabilities)}</details>` : '');
  $('fieldTable').innerHTML = Object.entries(a.fields).map(([k, v]) => `<tr><td>${esc(k.replace(/_/g, ' '))}</td><td>${fmtVal(v)}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">No template for this type. See IDs and text lines below.</td></tr>';
  const e = a.entities, bits = [];
  if (e.gstin.length) bits.push('<b>GSTIN</b><br>' + e.gstin.map(fmtVal).join('<br>'));
  if (e.pan.length) bits.push('<b>PAN</b><br>' + e.pan.map(fmtVal).join('<br>'));
  if (e.ifsc.length) bits.push('<b>IFSC</b><br>' + e.ifsc.map(fmtVal).join('<br>'));
  if (e.aadhaar.length) bits.push('<b>Aadhaar (masked)</b><br>' + e.aadhaar.map(fmtVal).join('<br>'));
  if (e.dates.length) bits.push('<b>Dates</b><br>' + e.dates.map(esc).join(', '));
  if (e.amounts.length) bits.push('<b>Amounts</b><br>' + e.amounts.map(x => esc(x.text)).join(', '));
  if (e.emails.length) bits.push('<b>Email</b><br>' + e.emails.map(esc).join(', '));
  if (e.phones.length) bits.push('<b>Phone</b><br>' + e.phones.map(esc).join(', '));
  $('entities').innerHTML = bits.map(b => `<p>${b}</p>`).join('') || '<p class="muted">No Indian ID patterns or amounts found.</p>';
  $('lineList').innerHTML = a.lines.map(l => `<li>${esc(l.text)}${l.min_score < 0.5 ? ' <span class="hint">low confidence</span>' : ''}</li>`).join('') || '<li class="muted">No text found. Try closer, flatter, better lit.</li>';
  lastExport = { app: 'Mirage Lens ' + APP_VERSION, mode: 'document', created: new Date().toISOString(), provenance, image: lastResult.img,
    timing_ms: { describe: Math.round(runs.describe.ms), doc_type_form: Math.round(runs.form?.ms || 0) },
    note: 'OCR is Latin-script only. Fields come from Mirage OCR plus rule-based parsing; verify against the original. Aadhaar numbers are masked.',
    doc_type: dt, fields: a.fields, entities: a.entities, text_lines: a.lines,
    raw_ocr: (res.text || []).map(t => ({ string: t.string, bbox: t.bbox, score: t.score })), scene: res.scene };
  $('rawJson').textContent = JSON.stringify(lastExport, null, 1);
}

// ---------- forms (ask / custom extraction) ----------
async function runForm(form, outEl) {
  if (!lastRGB) { outEl.innerHTML = '<p class="muted">Analyse an image first.</p>'; return; }
  outEl.innerHTML = '<p class="muted">Running on-device…</p>';
  try {
    const res = await call({ type: 'run', rgb: lastRGB.rgb, width: lastRGB.width, height: lastRGB.height, jobs: [{ name: 'form', options: { form } }], language: null });
    const f = res.runs.form.result.form || {};
    outEl.innerHTML = `<p class="muted">${Math.round(res.runs.form.ms)} ms</p>` + Object.entries(f).map(([k, v]) => `<p><b>${esc(k)}</b>: ${esc(v.value ?? '(abstained)')}${v.probability != null ? ` <span class="muted">p=${v.probability.toFixed(2)}</span>` : ''}</p>${v.probabilities ? probBars(v.probabilities) : ''}`).join('');
    if (lastExport) { (lastExport.custom_forms ||= []).push({ form, result: f }); $('rawJson').textContent = JSON.stringify(lastExport, null, 1); }
  } catch (e) { outEl.innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
}
$('askBtn').onclick = () => {
  const name = ($('qName').value || 'answer').trim().replace(/\s+/g, '_');
  const choices = $('qChoices').value.split(',').map(s => s.trim()).filter(Boolean);
  if (choices.length < 2) { $('askOut').innerHTML = '<p class="bad">Give at least two choices.</p>'; return; }
  runForm({ [name]: { enum: choices } }, $('askOut'));
};
$('schemaIn').value = JSON.stringify(DEFAULT_SCHEMA, null, 1);
$('extractBtn').onclick = () => { let f; try { f = JSON.parse($('schemaIn').value); } catch (e) { $('extractOut').innerHTML = `<p class="bad">Invalid JSON: ${esc(e.message)}</p>`; return; } runForm(f, $('extractOut')); };

// ---------- camera / photo ----------
async function startCamera() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 960 } }, audio: false });
    const v = $('video'); v.srcObject = stream; await v.play();
    v.classList.remove('hidden'); $('photo').classList.add('hidden'); $('placeholder').classList.add('hidden');
    $('camBtn').textContent = 'Stop camera'; $('shotBtn').classList.remove('hidden');
    lastResult = null; drawOverlay(null);
    if ($('liveChk').checked) liveLoop();
  } catch (e) { showError('Camera unavailable: ' + e.message + '. Use "Take photo" instead.'); }
}
function stopCamera() { if (stream) stream.getTracks().forEach(t => t.stop()); stream = null; live = false; $('video').classList.add('hidden'); $('camBtn').textContent = 'Start camera'; $('shotBtn').classList.add('hidden'); if ($('photo').classList.contains('hidden')) $('placeholder').classList.remove('hidden'); }
async function liveLoop() {
  if (live) return; live = true;
  while (live && stream && $('liveChk').checked && mode === 'scene') {
    if (!ready) { await new Promise(r => setTimeout(r, 300)); continue; }
    await analyse($('video'), { maxSide: 640, liveEl: $('video') });
    await new Promise(r => setTimeout(r, 60));
  }
  live = false;
}
$('camBtn').onclick = () => stream ? stopCamera() : startCamera();
$('liveChk').onchange = () => { if ($('liveChk').checked && stream) liveLoop(); };
$('shotBtn').onclick = () => {
  const v = $('video'), c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
  showPhoto(c.toDataURL('image/jpeg', 0.92)); stopCamera();
};
function showPhoto(src) {
  const img = $('photo');
  img.onload = () => { img.classList.remove('hidden'); $('placeholder').classList.add('hidden'); lastResult = null; drawOverlay(null); analyse(img); };
  img.src = src;
}
function onFile(e) { const f = e.target.files && e.target.files[0]; if (!f) return; if (stream) stopCamera(); showPhoto(URL.createObjectURL(f)); e.target.value = ''; }
$('fileIn').onchange = onFile; $('snapIn').onchange = onFile;
['masksChk', 'textBoxChk'].forEach(id => $(id).onchange = () => drawOverlay(currentMedia()));

// ---------- mode tabs ----------
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === t));
  mode = t.dataset.mode;
  $('liveWrap').classList.toggle('hidden', mode === 'doc'); $('masksWrap').classList.toggle('hidden', mode === 'doc'); $('langWrap').classList.toggle('hidden', mode === 'doc');
  $('phText').textContent = mode === 'doc' ? 'Capture a document flat, well lit, filling the frame. Invoices, PAN, cheques, GST certificates and statements in English work best.' : 'Point the camera at something, or pick a photo.';
  $('sceneOut').classList.add('hidden'); $('docOut').classList.add('hidden'); $('exportBar').classList.add('hidden'); $('rawJson').classList.add('hidden');
  if (mode === 'doc') { $('liveChk').checked = false; live = false; }
  const m = currentMedia(); if (m && !m.classList.contains('hidden') && m === $('photo')) analyse(m); else { lastResult = null; drawOverlay(null); }
});

// ---------- export ----------
const exportText = () => JSON.stringify(lastExport, null, 2);
$('copyBtn').onclick = async () => { try { await navigator.clipboard.writeText(exportText()); flash($('copyBtn'), 'Copied'); } catch (e) { showError('Copy failed: ' + e.message); } };
$('dlBtn').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([exportText()], { type: 'application/json' })); a.download = `mirage-${lastExport.mode}-${Date.now()}.json`; a.click(); };
$('shareBtn').onclick = async () => {
  const file = new File([exportText()], `mirage-${lastExport.mode}.json`, { type: 'application/json' });
  try { if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: 'Mirage result' }); else if (navigator.share) await navigator.share({ title: 'Mirage result', text: exportText() }); else $('dlBtn').click(); } catch (_) { }
};
$('rawBtn').onclick = () => { $('rawJson').classList.toggle('hidden'); $('rawBtn').textContent = $('rawJson').classList.contains('hidden') ? 'Show raw JSON' : 'Hide raw JSON'; };
function flash(b, t) { const o = b.textContent; b.textContent = t; setTimeout(() => b.textContent = o, 1200); }
function showError(m) { $('error').textContent = m; $('error').classList.remove('hidden'); }
function hideError() { $('error').classList.add('hidden'); }

// ---------- about / cache ----------
$('infoBtn').onclick = () => $('about').showModal();
$('closeAbout').onclick = () => $('about').close();
$('clearCache').onclick = async () => { for (const k of await caches.keys()) if (k.startsWith('mirage-model')) await caches.delete(k); flash($('clearCache'), 'Deleted. Reload to re-download.'); };

// ---------- boot ----------
if (!window.isSecureContext) showError('This page must be opened over HTTPS for the camera and model cache to work.');
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
loadModel();
window.__mirage = { analyse, get lastExport() { return lastExport; }, get ready() { return ready; }, get idle() { return !busy && !queued; }, get runs() { return runCount; }, setMode: m => document.querySelector(`.tab[data-mode="${m}"]`).click() };
