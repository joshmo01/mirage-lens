/* Rule-based helpers that turn Mirage's OCR lines into Indian KYC / invoice fields.
   These are deterministic regex + checksum rules running on the model's OCR text, not model output. */
(function (root) {
  'use strict';
  const B36 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const TO_DIGIT = { O: '0', D: '0', Q: '0', U: '0', I: '1', L: '1', J: '1', T: '7', Z: '2', S: '5', B: '8', G: '6', C: '0' };
  const TO_ALPHA = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '6': 'G', '8': 'B', '4': 'A', '7': 'T' };

  // Fix OCR confusions by position: pattern chars 'A' (letter), '9' (digit), '*' (either)
  function fixByPattern(s, pattern) {
    if (s.length !== pattern.length) return null;
    let out = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i], p = pattern[i];
      if (p === '9') { if (/\d/.test(c)) out += c; else if (TO_DIGIT[c]) out += TO_DIGIT[c]; else return null; }
      else if (p === 'A') { if (/[A-Z]/.test(c)) out += c; else if (TO_ALPHA[c]) out += TO_ALPHA[c]; else return null; }
      else if (p === 'Z') { out += (c === '2' ? 'Z' : c); }
      else out += c;
    }
    return out;
  }
  function gstinCheck(g) {
    let t = 0;
    for (let i = 0; i < 14; i++) { const v = B36.indexOf(g[i]); if (v < 0) return null; const p = v * (i % 2 ? 2 : 1); t += Math.floor(p / 36) + (p % 36); }
    return B36[(36 - (t % 36)) % 36];
  }
  const STATE_CODES = { '01': 'Jammu & Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra & Nagar Haveli and Daman & Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman & Nicobar', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory' };
  const PAN_HOLDER = { P: 'Individual', C: 'Company', H: 'HUF', F: 'Firm / LLP', A: 'AOP', T: 'Trust', B: 'BOI', L: 'Local authority', J: 'Artificial juridical person', G: 'Government' };

  // Verhoeff (Aadhaar check digit)
  const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
  const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
  function verhoeffOk(num) { let c = 0; const d = num.split('').reverse().map(Number); for (let i = 0; i < d.length; i++) c = VD[c][VP[i % 8][d[i]]]; return c === 0; }

  // Group OCR boxes into reading-order rows
  function toRows(text) {
    const items = (text || []).filter(t => t && t.string && t.bbox).map(t => ({ s: t.string.trim(), x: t.bbox[0], y: (t.bbox[1] + t.bbox[3]) / 2, h: Math.max(1, t.bbox[3] - t.bbox[1]), score: t.score, bbox: t.bbox }))
      .sort((a, b) => a.y - b.y);
    const rows = [];
    for (const it of items) {
      const r = rows.find(r => Math.abs(r.y - it.y) < Math.min(r.h, it.h) * 0.55);
      if (r) { r.items.push(it); r.y = (r.y * (r.items.length - 1) + it.y) / r.items.length; r.h = Math.max(r.h, it.h); }
      else rows.push({ y: it.y, h: it.h, items: [it] });
    }
    rows.sort((a, b) => a.y - b.y);
    return rows.map(r => { r.items.sort((a, b) => a.x - b.x); return { text: r.items.map(i => i.s).join('   '), y: r.y, h: r.h, minScore: Math.min(...r.items.map(i => i.score ?? 1)), items: r.items }; });
  }

  const AMT = /(?<![\w\-\/.])((?:₹|rs\.?|inr)\s*)?([0-9][0-9OoIlc]{0,2}(?:,[0-9OoIlc]{2,3})+(?:\.[0-9Oo]{2})?|[0-9]+\.[0-9]{1,2}|[0-9]{2,})(?![\w\-\/])/gi;
  function cleanAmount(s) { const t = s.replace(/[Oo]/g, '0').replace(/[Il]/g, '1').replace(/c/g, '0').replace(/,/g, ''); const v = parseFloat(t); return isFinite(v) ? v : null; }
  function fmtINR(v) { return v == null ? null : '₹' + v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec';
  const DATE_RE = new RegExp(`\\b(\\d{1,2}[\\/\\-.]\\d{1,2}[\\/\\-.](?:\\d{4}|\\d{2})|\\d{1,2}[ \\-](?:${MONTHS})[a-z]*[ \\-,]*\\d{4}|\\d{4}-\\d{2}-\\d{2})\\b`, 'gi');

  function findAll(lines) {
    const all = lines.map(l => l.text).join('\n');
    const upper = all.toUpperCase();
    const compact = lines.map(l => l.text.toUpperCase().replace(/[^A-Z0-9]/g, ' '));
    const out = { gstin: [], pan: [], ifsc: [], aadhaar: [], dates: [], amounts: [], emails: [], phones: [] };
    const seen = new Set();
    // Tokens of 10/11/15 chars (allow inner spaces removed per line chunk)
    for (const line of compact) {
      const tokens = line.split(/\s+/).filter(Boolean);
      const cands = new Set(tokens);
      for (let i = 0; i < tokens.length - 1; i++) cands.add(tokens[i] + tokens[i + 1]);
      for (const raw of cands) {
        if (raw.length === 15) {
          let g = fixByPattern(raw, '99AAAAA9999A*Z*');
          if (g) { // check character may be letter or digit: resolve OCR look-alikes using the checksum
            const want = gstinCheck(g), SWAP = { O: '0', '0': 'O', I: '1', '1': 'I', S: '5', '5': 'S', B: '8', '8': 'B', Z: '2', '2': 'Z', G: '6', '6': 'G' };
            if (want && want !== g[14] && SWAP[g[14]] === want) g = g.slice(0, 14) + want;
          }
          if (g && !seen.has('g' + g)) { seen.add('g' + g); const chk = gstinCheck(g); out.gstin.push({ value: g, read: raw, corrected: g !== raw, checksum_ok: chk === g[14], expected_check_char: chk, state: STATE_CODES[g.slice(0, 2)] || 'unknown state code', pan: g.slice(2, 12) }); }
        }
        if (raw.length === 10) {
          const p = fixByPattern(raw, 'AAAAA9999A');
          if (p && /[PCHFATBLJG]/.test(p[3]) && !seen.has('p' + p)) { seen.add('p' + p); out.pan.push({ value: p, read: raw, corrected: p !== raw, holder_type: PAN_HOLDER[p[3]] }); }
        }
        if (raw.length === 11) {
          let f = fixByPattern(raw, 'AAAA*******');
          if (f) { const mid = f[4] === 'O' ? '0' : f[4]; let tail = f.slice(5); if (/^[0-9O]+$/.test(tail)) tail = tail.replace(/O/g, '0'); f = f.slice(0, 4) + mid + tail; }
          if (f && f[4] === '0' && !seen.has('i' + f)) { seen.add('i' + f); out.ifsc.push({ value: f, read: raw, corrected: f !== raw, bank_code: f.slice(0, 4) }); }
        }
      }
    }
    // Aadhaar-like 12 digits (masked)
    for (const m of all.matchAll(/\b([2-9]\d{3})\s?(\d{4})\s?(\d{4})\b/g)) {
      const n = m[1] + m[2] + m[3];
      if (!seen.has('a' + n)) { seen.add('a' + n); out.aadhaar.push({ masked: 'XXXX XXXX ' + m[3], checksum_ok: verhoeffOk(n) }); }
    }
    for (const m of all.matchAll(DATE_RE)) if (!out.dates.includes(m[1])) out.dates.push(m[1]);
    for (const l of lines) for (const m of l.text.matchAll(AMT)) {
      const v = cleanAmount(m[2]); if (v == null) continue;
      if (!m[1] && /^\d+$/.test(m[2])) continue; // bare integers (qty, PIN codes, years) only count with a ₹/Rs prefix
      out.amounts.push({ value: v, text: m[0].trim(), line: l.text });
    }
    for (const m of all.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)) out.emails.push(m[0]);
    for (const m of all.matchAll(/(?:\+91[\s-]?)?\b[6-9]\d{4}\s?\d{5}\b/g)) out.phones.push(m[0]);
    out._upper = upper;
    return out;
  }

  const TYPE_RULES = [
    ['invoice', [/TAX\s*INVOICE/, /\bINVOICE\b/, /\bBILL\s*(NO|TO)\b/, /CGST|SGST|IGST/, /\bHSN\b/]],
    ['PAN card', [/INCOME\s*TAX\s*DEPARTMENT/, /PERMANENT\s*ACCOUNT\s*NUMBER/, /GOVT\.?\s*OF\s*INDIA/]],
    ['Aadhaar card', [/AADHAAR/, /UNIQUE\s*IDENTIFICATION/, /\bVID\b/, /MERA\s*AADHAAR/]],
    ['bank cheque', [/\bPAY\b/, /\bRUPEES\b/, /OR\s*BEARER/, /\bA\/?C\s*PAYEE\b/, /PLEASE\s*SIGN/, /\bIFSC\b/]],
    ['GST certificate', [/REG-?06/, /REGISTRATION\s*CERTIFICATE/, /GOODS\s*AND\s*SERVICES\s*TAX/, /TRADE\s*NAME/, /DATE\s*OF\s*LIABILITY/]],
    ['bank statement', [/STATEMENT\s*OF\s*ACCOUNT/, /OPENING\s*BALANCE/, /CLOSING\s*BALANCE/, /\bWITHDRAWAL/, /\bDEPOSIT/, /\bNARRATION\b/]],
  ];
  function ruleType(upper) {
    const scores = TYPE_RULES.map(([t, res]) => [t, res.filter(r => r.test(upper)).length]).sort((a, b) => b[1] - a[1]);
    return { type: scores[0][1] ? scores[0][0] : null, hits: Object.fromEntries(scores.filter(s => s[1]).map(s => [s[0], s[1]])) };
  }

  // Value for a printed label: text after the label in the same OCR box, else the next box on the same row
  // if it sits close by, else the line below.
  function labelled(lines, labelRe) {
    for (let i = 0; i < lines.length; i++) {
      const items = lines[i].items;
      for (let j = 0; j < items.length; j++) {
        const m = items[j].s.match(labelRe);
        if (!m) continue;
        const rest = items[j].s.slice(m.index + m[0].length).replace(/^[\s:.\-#]+/, '').trim();
        if (rest) return clean(rest);
        const nxt = items[j + 1];
        if (nxt && nxt.bbox[0] - items[j].bbox[2] < 120) return clean(nxt.s);
        if (lines[i + 1]) { const below = lines[i + 1].items.filter(it => it.bbox[0] < items[j].bbox[2] + 150); if (below.length) return clean(below.map(b => b.s).join(' ')); }
      }
    }
    return null;
  }
  const clean = v => v.replace(/\s+or\s+bearer\b.*$/i, '').replace(/\s{2,}/g, ' ').trim();

  function keyFields(type, lines, ents) {
    const f = {};
    const total = (() => {
      const pri = [/GRAND\s*TOTAL/i, /\bTOTAL\b(?!\s*QTY)/i, /AMOUNT\s*PAYABLE|NET\s*PAYABLE|BALANCE\s*DUE/i];
      for (const re of pri) { const hits = ents.amounts.filter(a => re.test(a.line) && !/SUB\s*TOTAL/i.test(a.line)); if (hits.length) return hits[hits.length - 1]; }
      return ents.amounts.slice().sort((a, b) => b.value - a.value)[0];
    })();
    if (type === 'invoice') {
      const titleRe = /TAX\s*INVOICE|^INVOICE$|BILL\s*OF\s*SUPPLY|ESTIMATE|QUOTATION/i;
      const top = lines.filter(l => l.y < 300).flatMap(l => l.items).filter(i => !titleRe.test(i.s) && /[A-Za-z]{3}/.test(i.s) && !/:|GSTIN|DATE|INVOICE|\d{6}/i.test(i.s));
      f.seller_name = top.length ? top.slice().sort((a, b) => b.h - a.h)[0].s : null;
      f.seller_gstin = ents.gstin[0] || null;
      f.buyer = labelled(lines, /\b(BILL(ED)?\s*TO|BUYER|CONSIGNEE|SHIP\s*TO)\b/i);
      f.invoice_number = (lines.map(l => l.text.match(/\b(?:INVOICE|INV|BILL)\s*(?:NO|NUMBER|#)\.?\s*[:\-]?\s*([A-Z0-9][A-Z0-9\-\/ ]{2,})/i)).find(Boolean) || [])[1]?.trim().split(/\s{2,}/)[0] || null;
      f.invoice_date = labelled(lines, /\b(INVOICE\s*)?DATE(D)?\b/i)?.match(DATE_RE)?.[0] || ents.dates[0] || null;
      const tax = {}; for (const t of ['CGST', 'SGST', 'IGST', 'UTGST']) { const a = ents.amounts.find(a => new RegExp(t, 'i').test(a.line) && a.line.toUpperCase().indexOf(t) < a.line.indexOf(a.text)); if (a) tax[t] = fmtINR(a.value); }
      // per-tax: take amount right after the label on that line
      for (const l of lines) for (const t of ['CGST', 'SGST', 'IGST']) { const m = l.text.match(new RegExp(t + '[^:]*:\\s*(?:₹|RS\\.?)?\\s*([0-9OoIlc,]+(?:\\.\\d{1,2})?)', 'i')); if (m) tax[t] = fmtINR(cleanAmount(m[1])); }
      f.taxes = Object.keys(tax).length ? tax : null;
      f.total_amount = total ? fmtINR(total.value) : null;
    } else if (type === 'PAN card') {
      f.pan = ents.pan[0] || null;
      f.name = labelled(lines, /^\s*NAME\b/i);
      f.fathers_name = labelled(lines, /FATHER'?S?\s*NAME/i);
      f.date_of_birth = ents.dates[0] || null;
    } else if (type === 'Aadhaar card') {
      f.aadhaar = ents.aadhaar[0] || null;
      f.date_of_birth = labelled(lines, /\b(DOB|DATE\s*OF\s*BIRTH|YEAR\s*OF\s*BIRTH)\b/i) || ents.dates[0] || null;
      f.gender = (ents._upper.match(/\b(MALE|FEMALE|TRANSGENDER)\b/) || [])[1] || null;
    } else if (type === 'bank cheque') {
      f.ifsc = ents.ifsc[0] || null;
      f.account_number = (ents._upper.match(/(?:A\/?C|ACCOUNT)\s*(?:NO|NUMBER)?\.?\s*[:\-]?\s*(\d[\d ]{8,20}\d)/) || [])[1]?.replace(/\s/g, '') || null;
      f.payee = labelled(lines, /\bPAY\b/i);
      f.amount_figures = total ? fmtINR(total.value) : null;
      f.date = ents.dates[0] || null;
    } else if (type === 'GST certificate') {
      f.gstin = ents.gstin[0] || null;
      f.legal_name = labelled(lines, /LEGAL\s*NAME/i);
      f.trade_name = labelled(lines, /TRADE\s*NAME/i);
      f.constitution = labelled(lines, /CONSTITUTION\s*OF\s*BUSINESS/i);
      f.date_of_liability = labelled(lines, /DATE\s*OF\s*LIABILITY/i);
    } else if (type === 'bank statement') {
      f.account_number = (ents._upper.match(/(?:A\/?C|ACCOUNT)\s*(?:NO|NUMBER)?\.?\s*[:\-]?\s*(\d[\d ]{8,20}\d)/) || [])[1]?.replace(/\s/g, '') || null;
      f.ifsc = ents.ifsc[0] || null;
      f.period = labelled(lines, /\b(PERIOD|STATEMENT\s*FROM)\b/i);
      f.opening_balance = labelled(lines, /OPENING\s*BALANCE/i);
      f.closing_balance = labelled(lines, /CLOSING\s*BALANCE/i);
    }
    return f;
  }

  function analyse(text, mirageForm) {
    const lines = toRows(text);
    const ents = findAll(lines);
    const rules = ruleType(ents._upper);
    let mirage = null;
    if (mirageForm && mirageForm.doc_type) {
      const pr = Object.entries(mirageForm.doc_type.probabilities || {}).filter(([k]) => k !== '-').sort((a, b) => b[1] - a[1]);
      mirage = { value: mirageForm.doc_type.value, top: pr[0] ? { label: pr[0][0], p: pr[0][1] } : null, abstain_p: (mirageForm.doc_type.probabilities || {})['-'] ?? null, probabilities: mirageForm.doc_type.probabilities };
    }
    let finalType = rules.type || mirage?.value || mirage?.top?.label || 'other', basis;
    if (rules.type && mirage?.value && rules.type !== mirage.value) basis = 'text rules (Mirage disagreed)';
    else if (rules.type) basis = mirage?.value === rules.type ? 'text rules + Mirage agree' : 'text rules';
    else if (mirage?.value) basis = 'Mirage';
    else basis = mirage?.top ? 'Mirage best guess (low confidence)' : 'none';
    const fields = keyFields(finalType, lines, ents);
    delete ents._upper;
    return { doc_type: { value: finalType, basis, rules: rules.hits, mirage }, fields, entities: ents, lines: lines.map(l => ({ text: l.text, min_score: +l.minScore.toFixed(3) })) };
  }

  const api = { analyse, toRows, findAll, gstinCheck, verhoeffOk, fixByPattern };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.DocParse = api;
})(typeof self !== 'undefined' ? self : this);
