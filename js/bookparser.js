/* BookParser – turns the text of a question-book PDF into questions + answer key.
   Works in the browser (window.BookParser) and in Node (module.exports) so it can be tested.
   Input: pages = [{num,width,height,items:[{str,x,y,w}],images:[{x,y,w,h}]}]  (PDF coordinates, y grows upward) */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.BookParser = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const SKILLS = 'Understanding|Analysis|Analyzing|Analysing|Application|Applying|Recall|Evaluation|Evaluating|Creativity|Creating|Remembering|Knowledge|Comprehension';
  const TAG_RE = new RegExp('\\s*\\[\\s*(?:(?:' + SKILLS + ')(?:\\s*(?:&|,|and)\\s*)?)+\\]\\s*$', 'i');

  /* ---------- 1. items -> visual lines ---------- */
  function buildLines(items, pageNum) {
    const its = items.filter(i => i.str && i.str.length).map(i => ({ str: i.str, x: i.x, y: i.y, w: i.w || 0 }));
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
      let text = '', prev = null;
      for (const it of row.items) {
        if (prev) {
          const gap = it.x - (prev.x + prev.w);
          if (gap > 1.2 && !/\s$/.test(text) && !/^\s/.test(it.str)) text += gap > 30 ? '   ' : ' ';
        }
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
      lines.push({ page: pageNum, y: row.y, x: row.items[0].x, endX, text, tag });
    }
    return lines.filter(l => l.text.trim() || l.tag);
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
        if (/^answer\s*keys?$/i.test(t) && mode === 'q') { mode = 'key'; keyPageStart = pp.p.num; cur = null; continue; }
        if (mode === 'key') {
          if (/^(s\.?\s*no\.?)?\s*expected\s*answers?$/i.test(t) || /^s\.?\s*no\.?$/i.test(t)) continue;
          const km = t.match(/^(\d{1,3})\s*[.)]\s+(.*)$/) || t.match(/^(\d{1,3})\s*[.)]$/);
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
      const stemLines = [];
      let lastOpt = null;
      const isMcqSection = b.section.kind === 'mcq' || b.section.kind === null;
      for (const l of b.lines) {
        const om = isMcqSection ? l.text.trim().match(/^\(\s*([a-dA-D])\s*\)\s*(.*)$/) : null;
        if (om && (order.length === 0 ? om[1].toLowerCase() === 'a' : true)) {
          lastOpt = om[1].toLowerCase(); if (!opts[lastOpt]) order.push(lastOpt);
          opts[lastOpt] = [Object.assign({}, l, { text: om[2] })];
        } else if (lastOpt) opts[lastOpt].push(l);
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

    /* ---- report ---- */
    const mcq = questions.filter(q => q.kind === 'mcq'), wr = questions.filter(q => q.kind === 'written');
    const issues = keyNotes.slice();
    questions.forEach(q => {
      if (!q.text) issues.push('Q' + q.num + ': question text is empty.');
      if (q.kind === 'mcq') {
        const n = Object.keys(q.options).length;
        if (n < 4) issues.push('Q' + q.num + ': only ' + n + ' options found.');
        if (!q.answer) issues.push('Q' + q.num + ': no answer found in the key.');
        else if (!q.options[q.answer]) issues.push('Q' + q.num + ': answer (' + q.answer + ') is not one of the options.');
      } else if (!q.answerText) issues.push('Q' + q.num + ': no model answer found in the key.');
    });
    const nums = questions.map(q => q.num), mx = nums.length ? Math.max.apply(null, nums) : 0, missing = [];
    for (let i = 1; i <= mx; i++) if (!nums.includes(i)) missing.push(i);
    if (missing.length) issues.push('Question numbers not found: ' + missing.join(', ') + '.');
    const dup = nums.filter((n, i) => nums.indexOf(n) !== i); if (dup.length) issues.push('Repeated question numbers: ' + dup.join(', ') + '.');
    if (imagesInKey) issues.push(imagesInKey + ' picture(s) inside the answer-key pages were not captured.');
    Object.assign(report, {
      total: questions.length, mcq: mcq.length, written: wr.length,
      mcqWithAnswer: mcq.filter(q => q.answer && q.options[q.answer]).length,
      writtenWithAnswer: wr.filter(q => q.answerText).length,
      withImages: questions.filter(q => q.images.length).length, imagesTotal, imagesInKey,
      missing, issues, warnings: Array.from(new Set(warnings)), keyFound: keyPageStart !== null
    });
    report.ok = !report.scanned && questions.length > 0 && !issues.length && report.keyFound;
    questions.forEach(q => delete q._b);
    return { questions, report };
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
  const mul = (m, n) => [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3], m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  async function extractPages(pdfjs, doc, progress) {
    const O = pdfjs.OPS, pages = [];
    const imgOps = [O.paintImageXObject, O.paintInlineImageXObject, O.paintImageMaskXObject, O.paintJpegXObject].filter(x => x !== undefined);
    for (let i = 1; i <= doc.numPages; i++) {
      if (progress) progress(i, doc.numPages);
      const page = await doc.getPage(i), vp = page.getViewport({ scale: 1 });
      const tc = await page.getTextContent();
      const items = tc.items.filter(it => it.str !== undefined).map(it => ({ str: it.str, x: it.transform[4], y: it.transform[5], w: it.width }));
      const ops = await page.getOperatorList();
      const images = []; let ctm = [1, 0, 0, 1, 0, 0]; const stack = [];
      for (let k = 0; k < ops.fnArray.length; k++) {
        const fn = ops.fnArray[k], a = ops.argsArray[k];
        if (fn === O.save) stack.push(ctm.slice());
        else if (fn === O.restore) { if (stack.length) ctm = stack.pop(); }
        else if (fn === O.transform) ctm = mul(a, ctm);
        else if (fn === O.paintFormXObjectBegin) { stack.push(ctm.slice()); if (a && a[0]) ctm = mul(a[0], ctm); }
        else if (fn === O.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop(); }
        else if (imgOps.includes(fn)) {
          const xs = [], ys = [];
          [[0, 0], [1, 0], [0, 1], [1, 1]].forEach(([u, v]) => { xs.push(ctm[0] * u + ctm[2] * v + ctm[4]); ys.push(ctm[1] * u + ctm[3] * v + ctm[5]); });
          images.push({ x: Math.min.apply(null, xs), y: Math.min.apply(null, ys), w: Math.max.apply(null, xs) - Math.min.apply(null, xs), h: Math.max.apply(null, ys) - Math.min.apply(null, ys) });
        }
      }
      pages.push({ num: i, width: vp.width, height: vp.height, items, images });
    }
    return pages;
  }
  return { parse, buildLines, parseRange, extractPages, TAG_RE };
});
