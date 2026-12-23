/* BookParser – turns the text of a question-book PDF into questions + answer key.
   Works in the browser (window.BookParser) and in Node (module.exports) so it can be tested.
   Input: pages = [{num,width,height,items:[{str,x,y,w}],images:[{x,y,w,h}]}]  (PDF coordinates, y grows upward) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BookParser = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const SKILLS = 'Understanding|Analysis|Analyzing|Analysing|Application|Applying|Recall|Evaluation|Evaluating|Creativity|Creating|Remembering|Knowledge|Comprehension';
  const TICK_RE = /\s*[\u2713\u2714\u2705\u2611]\s*/;
  const TAG_RE = new RegExp('\\s*\\[\\s*(?:(?:' + SKILLS + ')(?:\\s*(?:&|,|and)\\s*)?)+\\]\\s*$', 'i');

  /* ---------- 1. items -> visual lines ---------- */
  function buildLines(items, pageNum) {
    const its = items.filter(i => i.str && i.str.length).map(i => ({ str: i.str, x: i.x, y: i.y, w: i.w || 0, h: i.h || 0 }));
    its.sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const it of its) {
      let row = null;
      for (let k = rows.length - 1; k >= 0 && k >= rows.length - 3; k--) if (Math.abs(rows[k].y - it.y) <= 3) { row = rows[k]; break; }
      if (!row) { row = { y: it.y, items: [] }; rows.push(row); }
      row.items.push(it);
    }
    const lines = [];
    for (const row of rows) {
      row.items.sort((a, b) => a.x - b.x);
      let text = '', prev = null; const cx0 = [], cx1 = [];
      for (const it of row.items) {
        if (prev) {
          const gap = it.x - (prev.x + prev.w);
          if (gap > 1.2 && !/\s$/.test(text) && !/^\s/.test(it.str)) { const sp = gap > 30 ? '   ' : ' '; text += sp; for (let q = 0; q < sp.length; q++) { cx0.push(prev.x + prev.w); cx1.push(prev.x + prev.w); } }
        }
        const n = it.str.length; for (let q = 0; q < n; q++) { cx0.push(it.x + (q / n) * it.w); cx1.push(it.x + ((q + 1) / n) * it.w); }
        text += it.str; prev = it;
      }
      text = text.replace(/[ \t]+$/, '');
      if (!text.trim()) continue;
      // detect right-aligned skill tag, and compute where the real text ends
      let tag = null, endX = prev.x + prev.w;
      const m = text.match(TAG_RE);
      if (m) {
        tag = m[0].replace(/[\[\]]/g, '').trim();
        let acc = '', k = row.items.length - 1;
        const want = m[0].replace(/\s/g, '');
        while (k >= 0 && acc.replace(/\s/g, '').length < want.length) { acc = row.items[k].str + acc; k--; }
        endX = k >= 0 ? row.items[k].x + row.items[k].w : row.items[0].x;
        text = text.slice(0, text.length - m[0].length).replace(/[ \t]+$/, '');
      }
      lines.push({ page: pageNum, y: row.y, x: row.items[0].x, endX, text, tag, cx0, cx1, h: row.items.reduce((m, it) => Math.max(m, it.h || 0), 0) });
    }
    return lines.filter(l => l.text.trim() || l.tag);
  }

  /* "a. POP     b. OOP     c. POP & OOP     d. None" printed on ONE line -> one pseudo-line per option */
  function splitInline(l) {
    if (!l.cx0 || !l.text) return [l];
    const re = /(?:^|\s)([a-dA-D])[.)]\s*(?=\S)/g, hits = []; let m;
    while ((m = re.exec(l.text))) hits.push({ k: m[1].toLowerCase(), at: m.index + (m[0].length - m[0].trimStart().length), tight: !/\s$/.test(m[0]) });
    // keep a run of consecutive labels (a, b, c, d); a label glued to its text ("B./**x") only counts right after its previous label
    const run = []; hits.forEach(h => { const last = run[run.length - 1]; if (!last) { if (!h.tight) run.push(h); } else if (h.k.charCodeAt(0) === last.k.charCodeAt(0) + 1) run.push(h); });
    if (run.length < 2) return [l];
    return run.map((h, i) => {
      const from = h.at, to = i + 1 < run.length ? run[i + 1].at : l.text.length;
      let txt = l.text.slice(from, to).replace(/\s+$/, '');
      const e = from + txt.length - 1;
      return Object.assign({}, l, { text: txt, x: l.cx0[from], endX: l.cx1[Math.max(from, Math.min(e, l.cx1.length - 1))], cx0: null, cx1: null, inline: true });
    });
  }

  /* ---------- helpers ---------- */
  function fixCode(s) {
    // "System. out. println(" -> "System.out.println("  (the PDF text layer has stray spaces)
    let prev;
    do {
      prev = s;
      s = s.replace(/\b([A-Za-z_]\w*)\.\s+([A-Za-z_]\w*)(?=\s*[.(])/g, '$1.$2');
      s = s.replace(/\b(System|Math|Double|Integer|Character|String|Boolean|Long)\.\s+(in|out|err|PI|E)\b/g, '$1.$2');
    } while (s !== prev);
    return s;
  }
  function joinLines(lines, maxEnd) {
    // lines wrapped by the PDF (reach the right margin) are joined with a space, others keep a newline
    let out = '';
    lines.forEach((l, i) => {
      if (i === 0) { out = l.text; return; }
      const p = lines[i - 1];
      const wrapped = p.endX >= maxEnd - 28 && !/[;{}]$/.test(p.text.trim()) && !/^[\(\[{}]|^\/\//.test(l.text.trim());
      out += (wrapped ? ' ' : '\n') + l.text;
    });
    return out.replace(/[ \t]+\n/g, '\n').trim();
  }
  const clean = s => fixCode(s.replace(/ /g, ' ').replace(/[ \t]{2,}/g, ' ').trim());

  /* ---------- 2. whole-book parse ---------- */
  function parse(pages) {
    const warnings = [], report = { pages: pages.length, textChars: 0 };
    // lines per page
    const perPage = pages.map(p => ({ p, lines: buildLines(p.items, p.num) }));
    perPage.forEach(pp => pp.lines.forEach(l => (report.textChars += l.text.length)));
    report.scanned = perPage.filter(pp => pp.lines.reduce((a, l) => a + l.text.length, 0) > 80).length < Math.max(1, pages.length * 0.3); // hardly any readable text
    // drop repeating headers / footers (only in the top / bottom strip of the page)
    const seen = {};
    perPage.forEach(pp => {
      const H = pp.p.height, keys = new Set();
      pp.lines.forEach(l => { if (l.y > H * 0.92 || l.y < H * 0.08) keys.add(l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim()); });
      keys.forEach(k => (seen[k] = (seen[k] || 0) + 1));
    });
    const need = Math.max(3, Math.round(pages.length * 0.4));
    const gseen = {};
    perPage.forEach(pp => { const ks = new Set(pp.lines.map(l => l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim())); ks.forEach(k => (gseen[k] = (gseen[k] || 0) + 1)); });
    perPage.forEach(pp => {
      const H = pp.p.height;
      pp.lines = pp.lines.filter(l => {
        if (pages.length < 5) return true;
        const k = l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
        if ((l.y > H * 0.92 || l.y < H * 0.08) && seen[k] >= need) return false;       // running header / footer
        if (k && k.length < 60 && !/^[\(\[{]/.test(k) && gseen[k] >= need) return false; // repeated table header such as "S.No Questions"
        return true;
      });
    });
    // right margin of the text = where wrapped lines end
    const ends = []; perPage.forEach(pp => pp.lines.forEach(l => { if (l.text.length > 25) ends.push(l.endX); }));
    ends.sort((a, b) => a - b); const rightEdge = ends.length ? ends[Math.floor(ends.length * 0.97)] : 0;

    const blocks = [], keyEntries = [];
    let mode = 'q', section = { kind: null, marks: null, title: '' }, cur = null, lastN = 0;
    const segs = {}; // page -> [{y, block}]
    const addSeg = (page, y, block) => (segs[page] = segs[page] || []).push({ y, block });
    let keyPageStart = null;

    for (const pp of perPage) {
      const H = pp.p.height;
      if (cur && mode === 'q') addSeg(pp.p.num, H + 5, cur); // continuation from previous page
      for (const l of pp.lines) {
        const t = l.text.trim();
        if (/^answer\s*keys?\W*$/i.test(t) && mode === 'q') { mode = 'key'; keyPageStart = pp.p.num; cur = null; continue; }
        if (mode === 'key') {
          if (/^(s\.?\s*no\.?)?\s*expected\s*answers?$/i.test(t) || /^s\.?\s*no\.?$/i.test(t)) continue;
          // compact key lines such as "1. B   2. (a)   3-C   4) D" — several answers on one line
          if (/^(\s*\d{1,3}\s*[.):\-\u2013\u2014]*\s*\(?[a-dA-D]\)?\s*[,;|]?)+$/.test(t) && (t.match(/\d{1,3}\s*[.):\-\u2013\u2014]*\s*\(?[a-dA-D]\)?/g) || []).length >= 2) {
            const re = /(\d{1,3})\s*[.):\-\u2013\u2014]*\s*\(?([a-dA-D])\)?/g; let mm;
            while ((mm = re.exec(t))) keyEntries.push({ n: +mm[1], lines: [Object.assign({}, l, { text: mm[2] })], tag: null });
            continue;
          }
          const km = t.match(/^(\d{1,3})\s*[.)]\s+(.*)$/) || t.match(/^(\d{1,3})\s*[.)]$/) || t.match(/^(\d{1,3})\s+(\(?[a-dA-D]\)(?:\s.*)?)$/);
          if (km && +km[1] > (keyEntries.length ? keyEntries[keyEntries.length - 1].n : 0) && +km[1] <= lastN) {
            const e = { n: +km[1], lines: [], tag: null };
            if (km[2]) e.lines.push(Object.assign({}, l, { text: km[2] }));
            keyEntries.push(e);
          } else if (keyEntries.length) keyEntries[keyEntries.length - 1].lines.push(l);
          continue;
        }
        // headings
        if (t.length < 90 && /(multiple[\s-]*choice|very\s*short\s*answer|short\s*answer|long\s*answer|objective|true\s*or\s*false|fill\s*in)/i.test(t) && !/^\d/.test(t)) {
          const mm = t.match(/\(\s*(\d+)\s*marks?\s*\)/i);
          section = {
            kind: /multiple[\s-]*choice|objective/i.test(t) ? 'mcq' : 'written',
            marks: mm ? +mm[1] : (/very\s*short/i.test(t) ? 2 : /long/i.test(t) ? 5 : /multiple|objective/i.test(t) ? 1 : 3),
            title: t.replace(/\(.*?\)/g, '').replace(/^[IVX]+\s*[:.]\s*/i, '').trim()
          };
          cur = null; addSeg(pp.p.num, l.y + 12, null);
          continue;
        }
        // new question?
        let sm = t.match(/^(\d{1,3})\s*\.?\s+(\[[^\]]+\])\s*(.*)$/) ;
        let start = sm ? { n: +sm[1], topic: sm[2].slice(1, -1).trim(), rest: sm[3] } : null;
        if (!start) {
          const m2 = t.match(/^(\d{1,3})\s*[.)]\s+(\S.*)$/);
          if (m2 && +m2[1] === lastN + 1) start = { n: +m2[1], topic: '', rest: m2[2] };
        }
        if (start && start.n >= 1 && start.n <= lastN + 6 && start.n > lastN - 0) {
          cur = { n: start.n, topic: start.topic, section: Object.assign({}, section), lines: [], tag: l.tag || null, pages: new Set([pp.p.num]) };
          if (start.rest) cur.lines.push(Object.assign({}, l, { text: start.rest }));
          if (start.n !== lastN + 1) warnings.push('Question numbering jumps from ' + lastN + ' to ' + start.n + '.');
          lastN = start.n; blocks.push(cur); addSeg(pp.p.num, l.y + 12, cur);
          continue;
        }
        if (cur) { cur.lines.push(l); if (l.tag) cur.tag = l.tag; cur.pages.add(pp.p.num); }
      }
    }
    report.maxEnd = 0;

    /* ---- build question objects ---- */
    const questions = [];
    for (const b of blocks) {
      const maxEnd = rightEdge;
      const opts = {}, order = [];
      let glyph = null;
      const stemLines = [];
      let lastOpt = null;
      const isMcqSection = b.section.kind === 'mcq' || b.section.kind === null;
      const expanded = [];
      for (const l of b.lines) { if (isMcqSection) splitInline(l).forEach(x => expanded.push(x)); else expanded.push(l); }
      for (const l of expanded) {
        const om = isMcqSection ? l.text.trim().match(/^(?:[^\w\(\[\{]{0,3}|[vVxX]\s)\s*[\(\[\{]\s*([a-dA-D])\s*[\)\]\}]\s*(.*)$/) || l.text.trim().match(l.inline ? /^([a-dA-D])\s*[\)\].:]\s*(.*)$/ : /^([a-dA-D])\s*[\)\].:]\s+(.*)$/) : null;
        if (om && (order.length === 0 ? om[1].toLowerCase() === 'a' : true)) {
          lastOpt = om[1].toLowerCase(); if (!opts[lastOpt]) order.push(lastOpt);
          let ot = om[2];
          if (TICK_RE.test(ot)) { (glyph = glyph || {})[lastOpt] = true; ot = ot.replace(TICK_RE, '').trim(); }
          opts[lastOpt] = [Object.assign({}, l, { text: ot })];
        } else if (lastOpt && (() => { const pv = opts[lastOpt][opts[lastOpt].length - 1]; return pv.page === l.page && (pv.y - l.y > 2.6 * Math.max(pv.h || 0, 9) || /^\s*(chapter|unit|section|topic|part)\b/i.test(l.text) || l.x > pv.x + 60); })()) {
          // far below the last option: a heading or note, not part of the option
        } else if (lastOpt) { if (TICK_RE.test(l.text)) { (glyph = glyph || {})[lastOpt] = true; opts[lastOpt].push(Object.assign({}, l, { text: l.text.replace(TICK_RE, '').trim() })); } else opts[lastOpt].push(l); }
        else stemLines.push(l);
      }
      const isMcq = Object.keys(opts).length >= 2 && isMcqSection;
      const q = {
        num: b.n, kind: isMcq ? 'mcq' : 'written', marks: b.section.marks || (isMcq ? 1 : 2), topic: b.topic,
        skill: b.tag || '', section: b.section.title || '',
        text: clean(joinLines(isMcq ? stemLines : b.lines, maxEnd)),
        options: null, answer: '', answerText: '', images: []
      };
      if (isMcq) {
        q.options = {}; ['a', 'b', 'c', 'd'].forEach(k => { if (opts[k]) q.options[k] = clean(joinLines(opts[k], maxEnd)); });
      }
      if (isMcq) { q._geo = {}; order.forEach(k => { q._geo[k] = opts[k].map(l => ({ page: l.page, x: l.x, endX: l.endX, y: l.y, h: l.h })); }); q._glyph = glyph || {}; }
      q._b = b;
      questions.push(q);
    }

    /* ---- answer key ---- */
    const byN = {}; questions.forEach(q => (byN[q.num] = q)); const keyNotes = [];
    for (const e of keyEntries) {
      const q = byN[e.n]; if (!q) continue;
      const maxEnd = rightEdge;
      const txt = clean(joinLines(e.lines, maxEnd));
      if (q.kind === 'mcq') {
        const m = txt.match(/^\(?\s*([a-dA-D])\s*\)?(?:[\s.:]+(.*))?$/s);
        if (m) { q.answer = m[1].toLowerCase(); q.answerText = (m[2] || '').trim().replace(/^[-\u2013\u2014]\s+/, ''); }
        else q.answerText = txt;
        // cross-check: the key prints the answer's wording next to its letter — they must agree
        if (q.answer && q.answerText && q.options) {
          const nm = x => String(x || '').toLowerCase().replace(/[^a-z0-9.\-]/g, '');
          const sim = (a, b) => { a = nm(a); b = nm(b); if (!a || !b) return 0; if (a === b) return 1; const A = new Set(a.match(/.{1,2}/g)), B = new Set(b.match(/.{1,2}/g)); let h = 0; A.forEach(t => { if (B.has(t)) h++; }); return h / Math.max(A.size, B.size); };
          let best = '', bs = 0; Object.keys(q.options).forEach(k => { const v = sim(q.answerText, q.options[k]); if (v > bs) { bs = v; best = k; } });
          const mine = q.options[q.answer] ? sim(q.answerText, q.options[q.answer]) : 0;
          if (best && best !== q.answer && bs >= 0.85 && mine < 0.6) { keyNotes.push('Q' + q.num + ': the key says (' + q.answer + ') but its own wording "' + q.answerText.slice(0, 40) + '" is option (' + best + ') — I used (' + best + ').'); q.answer = best; }
          else if (mine < 0.45 && bs < 0.85) keyNotes.push('Q' + q.num + ': the key says (' + q.answer + ') but its wording does not match that option — please confirm the right answer.');
        }
      } else q.answerText = txt;
    }
    questions.forEach(q => { if (q.kind === 'mcq') q.keyAnswer = q.answer || ''; });

    /* ---- images -> questions ---- */
    let imagesInKey = 0, imagesTotal = 0;
    const isz = {};
    pages.forEach(p => { const ks = new Set((p.images || []).map(im => Math.round(im.w / 4) + 'x' + Math.round(im.h / 4))); ks.forEach(k => (isz[k] = (isz[k] || 0) + 1)); });
    pages.forEach(p => {
      const pageArea = p.width * p.height;
      (p.images || []).forEach(im => {
        if (im.w * im.h > pageArea * 0.35) return; // full-page watermark / background
        if (im.w < 20 || im.h < 20) return;
        if (pages.length >= 5 && isz[Math.round(im.w / 4) + 'x' + Math.round(im.h / 4)] >= Math.max(3, pages.length * 0.3)) return; // same picture on many pages = watermark / logo
        imagesTotal++;
        if (keyPageStart !== null && p.num >= keyPageStart) { imagesInKey++; return; }
        const s = (segs[p.num] || []).slice().sort((a, b) => b.y - a.y);
        const cy = im.y + im.h / 2;
        let owner = null;
        for (let k = 0; k < s.length; k++) { const bottom = k + 1 < s.length ? s[k + 1].y : -1; if (cy <= s[k].y && cy > bottom) { owner = s[k].block; break; } }
        if (owner) { const q = byN[owner.n]; if (q) q.images.push({ page: p.num, x: im.x, y: im.y, w: im.w, h: im.h }); }
      });
    });

    const ctx = { keyFound: keyPageStart !== null, imagesInKey, imagesTotal, warnings: Array.from(new Set(warnings)), keyNotes };
    questions.forEach(q => delete q._b);
    const res = { questions, report, _ctx: ctx };
    digitalMarks(res, pages);
    finalize(res);
    return res;
  }

  /* ---------- marked options (highlight / underline / tick / circle) ---------- */
  function digitalMarks(res, pages) {
    const byNum = {}; pages.forEach(p => (byNum[p.num] = p));
    res.questions.forEach(q => {
      if (!q._geo) return;
      const hits = {}, add = (k, t) => ((hits[k] = hits[k] || new Set()).add(t));
      const keys = Object.keys(q._geo);
      keys.forEach(k => {
        if (q._glyph && q._glyph[k]) add(k, 'tick');
        q._geo[k].forEach(L => {
          const p = byNum[L.page]; if (!p || !p.marks) return;
          const h = L.h || 10, top = L.y + 0.85 * h, bot = L.y - 0.25 * h, x0 = L.x, x1 = Math.max(L.endX, L.x + 5);
          p.marks.forEach(m => {
            if (m.t === 'hl') {
              const ix = Math.min(x1, m.x1) - Math.max(x0, m.x0), iy = Math.min(top, m.y1) - Math.max(bot, m.y0);
              if (ix > 0 && iy > 0 && ix / (x1 - x0) >= 0.5 && iy / (top - bot) >= 0.5) add(k, 'highlight');
            } else if (m.t === 'ul') {
              const cy = (m.y0 + m.y1) / 2;
              if (cy <= L.y + 0.2 * h && cy >= L.y - 0.6 * h) { const ix = Math.min(x1, m.x1) - Math.max(x0, m.x0); if (ix >= 0.5 * (x1 - x0)) add(k, 'underline'); }
            } else if (m.t === 'ink') {
              const cy = (m.y0 + m.y1) / 2, mine = Math.abs(cy - (L.y + 0.3 * h));
              if (m.x1 < x0 - 45 || m.x0 > x1 + 120 || mine > 0.9 * h) return;
              // belongs to the option whose line is closest
              let best = null, bd = 1e9;
              keys.forEach(k2 => q._geo[k2].forEach(L2 => { if (L2.page !== L.page) return; const d = Math.abs(cy - (L2.y + 0.3 * (L2.h || 10))); if (d < bd) { bd = d; best = k2; } }));
              if (best === k) add(k, 'tick');
            }
          });
        });
      });
      ['highlight', 'underline'].forEach(t => { if (keys.length > 1 && keys.every(k => hits[k] && hits[k].has(t))) keys.forEach(k => hits[k].delete(t)); }); // same on every option = background, not a mark
      const cands = keys.filter(k => hits[k] && hits[k].size);
      if (cands.length) { q.markCandidates = cands; q.markVia = cands.map(k => Array.from(hits[k]).join('+')).join(','); if (cands.length === 1) q.markAnswer = cands[0]; }
    });
  }
  // pixel evidence from a scanned page -> which option is marked
  function decidePixel(pix) {
    const ks = Object.keys(pix); if (ks.length < 2) return { answer: '', cands: [] };
    const med = a => { const v = a.slice().sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : 0; };
    const coloured = ks.filter(k => pix[k].col >= 0.5 && ks.every(x => x === k || (pix[x].col || 0) < 0.25));
    if (coloured.length === 1) return { answer: coloured[0], cands: [coloured[0]], via: 'colour' };   // the right answer printed in a different colour
    const sc = {}, via = {};
    ks.forEach(k => {
      const o = pix[k], oth = ks.filter(x => x !== k), mx = f => Math.max.apply(null, oth.map(x => pix[x][f]).concat([0]));
      const c = [
        ['colour', o.col >= 0.5 && mx('col') < 0.25 ? 3 + o.col : 0],
        ['highlight', o.hl >= 0.22 && o.hl >= mx('hl') + 0.15 ? o.hl / 0.22 : 0],
        ['underline', o.ul >= 0.4 && o.ul >= mx('ul') + 0.25 ? 1 + (o.ul - 0.4) : 0],
        ['tick', o.ink >= 0.12 && o.ink >= 2 * mx('ink') + 0.04 ? o.ink / 0.12 : 0],
        ['circle', o.lab - med(oth.map(x => pix[x].lab)) >= 0.03 ? (o.lab - med(oth.map(x => pix[x].lab))) / 0.03 : 0]
      ].sort((a, b) => b[1] - a[1]);
      sc[k] = c[0][1]; via[k] = c[0][0];
    });
    const order = ks.filter(k => sc[k] > 0).sort((a, b) => sc[b] - sc[a]);
    if (!order.length) return { answer: '', cands: [] };
    if (order.length === 1 || sc[order[0]] >= 1.6 * sc[order[1]]) return { answer: order[0], cands: [order[0]], via: via[order[0]] };
    return { answer: '', cands: order.slice(0, 3), via: '' };
  }
  function applyPixel(res) {
    res.questions.forEach(q => {
      if (!q._pix) return;
      const d = decidePixel(q._pix);
      if (d.cands.length) { q.markCandidates = d.cands; q.markVia = d.via || ''; q.markAnswer = d.answer || ''; } else { q.markCandidates = []; q.markAnswer = ''; }
    });
  }

  /* ---------- decide each answer (key and/or marked option) and build the report ---------- */
  function finalize(res) {
    const questions = res.questions, report = res.report, ctx = res._ctx;
    const issues = ctx.keyNotes.slice();
    let fromKey = 0, fromMark = 0;
    questions.forEach(q => {
      if (!q.text) issues.push('Q' + q.num + ': question text is empty.');
      if (q.kind === 'mcq') {
        const n = Object.keys(q.options).length, key = q.keyAnswer || '', mk = q.markAnswer || '';
        if (n === 3 || n < 2) issues.push('Q' + q.num + ': only ' + n + ' options found (' + Object.keys(q.options).join(', ') + ') — an option is probably missing or joined to another. Please check.');
        else { const ks = Object.keys(q.options).sort().join(''); if (ks !== 'abcd'.slice(0, n)) issues.push('Q' + q.num + ': the options found are ' + ks.split('').join(', ') + ' — please check them.'); }
        Object.keys(q.options).forEach(k => { if (/(^|\s)[a-dA-D][.)]\s*\S/.test(q.options[k]) && Object.keys(q.options).some(o => o !== k && o > k && new RegExp('(^|\\s)' + o + '[.)]', 'i').test(q.options[k]))) issues.push('Q' + q.num + ': option ' + k.toUpperCase() + ' seems to contain the next option as well — please check.'); });
        let ans = '', src = '';
        if (mk && key) {
          ans = mk; src = 'mark';
          if (mk !== key) issues.push('Q' + q.num + ': the answer key says (' + key + ') but the marked option is (' + mk + ') — please confirm the right answer.');
        } else if (mk) { ans = mk; src = 'mark'; }
        else if (key) { ans = key; src = 'key'; }
        else if (q.markCandidates && q.markCandidates.length > 1) issues.push('Q' + q.num + ': I could not tell which option is marked (' + q.markCandidates.join(' or ') + ') — please confirm the right answer.');
        else issues.push('Q' + q.num + ': no answer found (no key entry and no marked option) — please confirm the right answer.');
        q.answer = ans; q.answerSrc = src;
        if (src === 'key') fromKey++; else if (src === 'mark') fromMark++;
        if (ans && !q.options[ans]) issues.push('Q' + q.num + ': answer (' + ans + ') is not one of the options — please confirm the right answer.');
      } else if (!q.answerText) issues.push('Q' + q.num + ': no model answer found in the key.');
    });
    const nums = questions.map(q => q.num), mx = nums.length ? Math.max.apply(null, nums) : 0, missing = [];
    for (let i = 1; i <= mx; i++) if (!nums.includes(i)) missing.push(i);
    if (missing.length) issues.push('Question numbers not found: ' + missing.join(', ') + '.');
    const dup = nums.filter((n, i) => nums.indexOf(n) !== i); if (dup.length) issues.push('Repeated question numbers: ' + dup.join(', ') + '.');
    if (ctx.imagesInKey) issues.push(ctx.imagesInKey + ' picture(s) inside the answer-key pages were not captured.');
    const mcq = questions.filter(q => q.kind === 'mcq'), wr = questions.filter(q => q.kind === 'written');
    Object.assign(report, {
      total: questions.length, mcq: mcq.length, written: wr.length,
      mcqWithAnswer: mcq.filter(q => q.answer && q.options[q.answer]).length,
      writtenWithAnswer: wr.filter(q => q.answerText).length,
      fromKey, fromMark,
      withImages: questions.filter(q => q.images.length).length, imagesTotal: ctx.imagesTotal, imagesInKey: ctx.imagesInKey,
      missing, issues, warnings: ctx.warnings, keyFound: ctx.keyFound
    });
    report.ok = !report.scanned && questions.length > 0 && !issues.length && (report.keyFound || (mcq.length > 0 && report.mcqWithAnswer === mcq.length));
    return res;
  }

  /* "1-30, 45, 47-50" -> [1..30,45,47..50]; returns {nums, bad} */
  function parseRange(str) {
    const nums = [], bad = [];
    String(str || '').split(/[,;\s]+/).filter(Boolean).forEach(tok => {
      const m = tok.match(/^(\d+)\s*[-–to]+\s*(\d+)$/i);
      if (m) { let a = +m[1], b = +m[2]; if (a > b) [a, b] = [b, a]; for (let i = a; i <= b; i++) nums.push(i); }
      else if (/^\d+$/.test(tok)) nums.push(+tok); else bad.push(tok);
    });
    return { nums: Array.from(new Set(nums)).sort((a, b) => a - b), bad };
  }
  /* read a pdf.js document into the page structure that parse() needs */
  const bbox = ps => ({ x0: Math.min.apply(null, ps.map(p => p[0])), x1: Math.max.apply(null, ps.map(p => p[0])), y0: Math.min.apply(null, ps.map(p => p[1])), y1: Math.max.apply(null, ps.map(p => p[1])) });
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  async function extractPages(pdfjs, doc, progress) {
    const O = pdfjs.OPS, pages = [];
    const imgOps = [O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintJpegXObject].filter(x => x !== undefined);
    for (let i = 1; i <= doc.numPages; i++) {
      if (progress) progress(i, doc.numPages);
      const page = await doc.getPage(i), vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items = tc.items.filter(it => it.str !== undefined).map(it => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width, h: it.height || Math.abs(it.transform[3]) || 0 }));
      const ops = await page.getOperatorList();
      const images = [], marks = []; let ctm = [1, 0, 0, 1, 0, 0]; const stack = [];
      let fillRGB = [0, 0, 0], path = { rects: [], subs: [] };
      const pt = (x, y) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]];
      const toRGB = (a, n) => { if (n === 1) return [a[0], a[0], a[0]]; if (n === 4) { const m = Math.max(a[0], a[1], a[2], a[3]) > 1 ? 255 : 1, c = a[0] / m, mg = a[1] / m, y = a[2] / m, k = a[3] / m; return [255 * (1 - c) * (1 - k), 255 * (1 - mg) * (1 - k), 255 * (1 - y) * (1 - k)]; } return [a[0], a[1], a[2]]; };
      const pageArea = vp.width * vp.height;
      const addPath = (o, coords) => {
        let ci = 0, cur = null;
        o.forEach(op => {
          if (op === 19) { const x = coords[ci], y = coords[ci + 1], w = coords[ci + 2], h = coords[ci + 3]; ci += 4; const ps = [pt(x, y), pt(x + w, y), pt(x, y + h), pt(x + w, y + h)]; path.rects.push(bbox(ps)); }
          else if (op === 13) { cur = [pt(coords[ci], coords[ci + 1])]; path.subs.push(cur); ci += 2; }
          else if (op === 14) { if (!cur) { cur = []; path.subs.push(cur); } cur.push(pt(coords[ci], coords[ci + 1])); ci += 2; }
          else if (op === 15) { if (cur) { cur.push(pt(coords[ci], coords[ci + 1]), pt(coords[ci + 2], coords[ci + 3]), pt(coords[ci + 4], coords[ci + 5])); } ci += 6; }
          else if (op === 16 || op === 17) { if (cur) cur.push(pt(coords[ci], coords[ci + 1]), pt(coords[ci + 2], coords[ci + 3])); ci += 4; }
        });
      };
      const paintFill = () => {
        const c = fillRGB, white = Math.min(c[0], c[1], c[2]) >= 240, dark = (c[0] + c[1] + c[2]) / 3 < 70;
        path.rects.forEach(r => {
          const w = r.x1 - r.x0, h = r.y1 - r.y0; if (w < 3 || h <= 0) return;
          if (h <= 2.6) { if (!white) marks.push({ t: 'ul', x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 }); }
          else if (!white && !dark && w * h < pageArea * 0.4 && h < 70) marks.push({ t: 'hl', x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
        });
      };
      const paintStroke = () => {
        path.subs.forEach(sub => {
          if (sub.length < 2) return; const r = bbox(sub), w = r.x1 - r.x0, h = r.y1 - r.y0;
          if (w > 200 || h > 200) return;
          if (h <= 2.6 && w >= 8) marks.push({ t: 'ul', x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
          else if (Math.max(w, h) >= 4 && Math.max(w, h) <= 90 && Math.min(w, h) > 0.8) marks.push({ t: 'ink', x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 });
        });
      };
      for (let k = 0; k < ops.fnArray.length; k++) {
        const fn = ops.fnArray[k], a = ops.argsArray[k];
        if (fn === O.save) stack.push(ctm.slice());
        else if (fn === O.restore) { if (stack.length) ctm = stack.pop(); }
        else if (fn === O.transform) ctm = mul(a, ctm);
        else if (fn === O.paintFormXObjectBegin) { stack.push(ctm.slice()); if (a && a[0]) ctm = mul(a[0], ctm); }
        else if (fn === O.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop(); }
        else if (fn === O.setFillRGBColor) fillRGB = toRGB(a, 3);
        else if (fn === O.setFillGray) fillRGB = toRGB(a, 1);
        else if (fn === O.setFillCMYKColor) fillRGB = toRGB(a, 4);
        else if (fn === O.constructPath) addPath(a[0], a[1]);
        else if (fn === O.fill || fn === O.eoFill) { paintFill(); path = { rects: [], subs: [] }; }
        else if (fn === O.stroke || fn === O.closeStroke) { paintStroke(); path = { rects: [], subs: [] }; }
        else if (fn === O.fillStroke || fn === O.eoFillStroke || fn === O.closeFillStroke || fn === O.closeEOFillStroke) { paintFill(); paintStroke(); path = { rects: [], subs: [] }; }
        else if (fn === O.endPath) path = { rects: [], subs: [] };
        else if (imgOps.includes(fn)) {
          const xs = [], ys = [];
          [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([u, v]) => { xs.push(ctm[0] * u + ctm[2] * v + ctm[4]); ys.push(ctm[1] * u + ctm[3] * v + ctm[5]); });
          images.push({ x: Math.min.apply(null, xs), y: Math.min.apply(null, ys), w: Math.max.apply(null, xs) - Math.min.apply(null, xs), h: Math.max.apply(null, ys) - Math.min.apply(null, ys) });
        }
      }
      try {
        const an = await page.getAnnotations();
        an.forEach(a => {
          if (!a.rect) return; const r = { x0: Math.min(a.rect[0], a.rect[2]), y0: Math.min(a.rect[1], a.rect[3]), x1: Math.max(a.rect[0], a.rect[2]), y1: Math.max(a.rect[1], a.rect[3]) };
          const st = a.subtype;
          if (st === 'Highlight') marks.push(Object.assign({ t: 'hl' }, r));
          else if (st === 'Underline' || st === 'Squiggly') marks.push({ t: 'ul', x0: r.x0, x1: r.x1, y0: r.y0, y1: r.y0 + 1.5 });
          else if (['Ink', 'Square', 'Circle', 'Line', 'Polygon', 'PolyLine', 'Stamp', 'FreeText', 'Caret'].includes(st)) marks.push(Object.assign({ t: 'ink' }, r));
        });
      } catch (e) { /* annotations are optional */ }
      pages.push({ num: i, width: vp.width, height: vp.height, items, images, marks, scanImg: images.some(im => im.w * im.h >= 0.4 * vp.width * vp.height) });
    }
    return pages;
  }
  return { parse, finalize, applyPixel, decidePixel, buildLines, parseRange, extractPages, TAG_RE };
});
