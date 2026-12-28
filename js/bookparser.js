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
    const its = items.filter(i => i.str && i.str.length).map(i => ({ str: i.str, x: i.x, y: i.y, w: i.w || 0, h: i.h || 0, conf: i.conf, hard: i.hard }));
    its.sort((a, b) => b.y - a.y || a.x - b.x);
    const rows = [];
    for (const it of its) {
      let row = null;
      for (let k = rows.length - 1; k >= 0 && k >= rows.length - 3; k--) if (Math.abs(rows[k].y - it.y) <= Math.max(3, 0.28 * (it.h || 0))) { row = rows[k]; break; }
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
      lines.push({ hard: row.items[0].hard, page: pageNum, y: row.y, x: row.items[0].x, endX, text, tag, cx0, cx1, conf: row.items.reduce((m, it) => Math.min(m, it.conf === undefined || !/[A-Za-z0-9]/.test(it.str) ? 100 : it.conf), 100), h: row.items.reduce((m, it) => Math.max(m, it.h || 0), 0) });
    }
    return lines.filter(l => l.text.trim() || l.tag);
  }

  /* "a. POP     b. OOP     c. POP & OOP     d. None" printed on ONE line -> one pseudo-line per option */
  // a page printed in two columns: returns [left items, right items] (null for an ordinary page)
  function splitColumns(items, width) {
    const its = items.filter(i => i.str && i.str.trim()); if (its.length < 6) return null;
    const starts = its.filter(i => /^\s*(?:Q\S{0,8}\s*)?\d{1,3}\s?[.)]/.test(i.str)).map(i => ({ x: i.x, n: +/\d+/.exec(i.str)[0] }));
    const R = starts.filter(s => s.x > width * 0.42 && s.x < width * 0.72); if (!R.length) return null;
    const rx = R.map(s => s.x).sort((a, b) => a - b)[Math.floor(R.length / 2)], cut = Math.min.apply(null, R.filter(s => Math.abs(s.x - rx) < width * 0.04).map(s => s.x)) - width * 0.012;
    const right = R.filter(s => Math.abs(s.x - rx) < width * 0.04), left = starts.filter(s => s.x < width * 0.35);
    if (!left.length || !right.some(r => left.some(l => r.n > l.n))) return null;
    // options printed in a grid also stand on the right, but a real column of questions has its own (a) for every (b)
    const lab = k => its.filter(i => i.x >= cut && new RegExp('^\\s*[\\(\\[]?\\s*' + k + '\\s?[.)\\]]', 'i').test(i.str)).length;
    if (lab('b') + lab('d') > 0 && lab('a') < 0.5 * Math.max(lab('b'), lab('d'))) return null;
    const cross = its.filter(i => i.x < cut - 2 && i.x + i.w > cut + 6), top = Math.max.apply(null, its.filter(i => Math.abs(i.x - rx) < width * 0.04 && /^\s*(?:Q\S{0,8}\s*)?\d/.test(i.str)).map(i => i.y));
    if (cross.filter(i => i.y <= top + 3).length > Math.max(1, its.length * 0.04)) return null;
    return [items.filter(i => i.x < cut || cross.includes(i)), items.filter(i => i.x >= cut)].map((g, k) => Object.assign(g, { x0: k ? cut : -1e9, x1: k ? 1e9 : cut }));
  }
  function splitInline(l) {
    if (!l.cx0 || !l.text) return [l];
    const re = /(?:^|\s)(?:[\(\[\{]\s*)?([a-dA-D])\s?[.)\]}]\s*(?=\S)/g, hits = []; let m;
    while ((m = re.exec(l.text))) hits.push({ k: m[1].toLowerCase(), at: m.index + (m[0].length - m[0].trimStart().length), tight: !/\s$/.test(m[0]) && !/[\(\[\{]/.test(m[0]) });
    // keep a run of consecutive labels (a, b, c, d); a label glued to its text ("B./**x") only counts right after its previous label
    const run = []; hits.forEach(h => { const last = run[run.length - 1]; if (!last) { if (!h.tight) run.push(h); } else if (h.k.charCodeAt(0) === last.k.charCodeAt(0) + 1 || (hits.length === 2 && !h.tight && /ac|bd/.test(last.k + h.k))) run.push(h); });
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
      const wrapped = !p.hard && p.endX >= maxEnd - 28 && !/[;{}]$/.test(p.text.trim()) && !/^[\(\[{}]|^\/\//.test(l.text.trim());
      out += (wrapped ? ' ' : '\n') + l.text;
    });
    return out.replace(/[ \t]+\n/g, '\n').trim();
  }
  const clean = s => fixCode(s.replace(/ /g, ' ').replace(/[ \t]{2,}/g, ' ').trim());

  /* ---------- 2. whole-book parse ---------- */
  const Q_AT = /^\s*(?:Q\S{0,8}?\s*[.:\-]?\s*)?\d{1,3}\s?[.):]\s*\S/i, AD_AT = /(?:^|\s)[\(\[]?[a-dA-D]\s?[\)\].]\s*\S/;
  /* options written 1) 2) 3) 4) or (i) (ii) (iii) (iv) become a b c d (same length, so positions stay right) */
  function relabel(lines) {
    const styles = [
      { re: /(^|\s)(\()?([1-4])\)(?=\s*\S)/g, val: x => +x, num: true },
      { re: /(^|\s)(\()?(iv|i{1,3}|IV|I{1,3})[).](?=\s*\S)/g, val: x => ['i', 'ii', 'iii', 'iv'].indexOf(x.toLowerCase()) + 1 }];
    let n = 0;
    for (const st of styles) for (let i = 0; i < lines.length; i++) {
      const q = lines[i].text.trim(); if (!/^(?:Q\S{0,8}?\s*[.:\-]?\s*)?\d{1,3}\s?[.):]?\s+\S/i.test(q)) continue;
      if (st.num && /^\d{1,3}\)/.test(q)) continue;                      // here "1)" is the question number itself
      const hits = []; let j = i + 1, stop = lines.length, ad = false;
      for (; j < lines.length && j < i + 16; j++) {
        const t = lines[j].text;
        if (/^\s*(?:Q\S{0,8}?\s*[.:\-]?\s*)\d{1,3}\b/i.test(t) || /^\s*\d{1,3}\.\s+\S/.test(t)) { stop = j; break; }
        if (AD_AT.test(t) && /^\s*[\(\[]?[aA]\s?[\)\].]/.test(t)) ad = true;
        st.re.lastIndex = 0; let m; const at = []; while ((m = st.re.exec(t))) at.push({ l: lines[j], i: m.index + m[1].length, len: m[0].length - m[1].length, v: st.val(m[3]), par: !!m[2] });
        if (at.length && /^\s*$/.test(t.slice(0, at[0].i))) hits.push(...at);
      }
      if (ad || hits.length !== 4 || hits.some((h, k) => h.v !== k + 1)) continue;
      hits.reverse().forEach(h => { const L = 'abcd'[h.v - 1], tag = h.par ? '(' + L + ')' : L + ')'; h.l.text = h.l.text.slice(0, h.i) + tag.padEnd(h.len) + h.l.text.slice(h.i + h.len); });
      lines[i].conv = true; n++;
    }
    return n;
  }
  /* no question numbers at all: every block of options gets one */
  function addNumbers(lines) {
    const isO = l => /^\s*[\(\[]?[a-dA-D]\s?[\)\].]\s*\S/.test(l.text), isA = l => /^\s*[\(\[]?[aA]\s?[\)\].]\s*\S/.test(l.text);
    if (lines.some(l => Q_AT.test(l.text)) || lines.filter(isA).length < 2) return 0;
    let n = 0;
    lines.forEach((l, i) => {
      if (!isA(l) || !i) return; let k = i - 1; if (isO(lines[k])) return;
      while (k > 0 && !isO(lines[k - 1]) && !/^\W*ans/i.test(lines[k - 1].text) && !/(multiple[\s-]*choice|questions?\s*$|section|marks)/i.test(lines[k - 1].text) && i - k < 8) k--;
      lines[k].text = (++n) + '. ' + lines[k].text.trim(); lines[k].cx0 = lines[k].cx1 = null;
    });
    return n;
  }
  // the words above an answer key, and lines such as "1. b  2. (c)  3-A"
  const KEY_HEAD = /^\W*(?:(?:section|part|unit|chapter|set|paper)\s*[-:.\u2013]?\s*(?:[A-Z]|[IVX]{1,4}|\d{1,2})\s*[-\u2013\u2014:.)|]*\s*)?(?:(?:the\s+)?(?:correct\s+)?ans(?:wer)?s?\s*\.?\s*keys?|(?:correct\s+)?answers|solutions|key|key\s+to\s.{0,40}|answers?\s*[&and]*\s*(?:key|explanations?))\b\W*(?:\(.{0,40}\)|(?:for|to|of)\s.{0,40}|section\s+\w+)?\W*$/i;
  const PAIR = '\\d{1,3}\\s*[.):=\\-\\u2013\\u2014]*\\s*[\\(\\[]?[a-dA-D][\\)\\]]?(?![A-Za-z0-9])', PAIRS = new RegExp('^\\W*(?:' + PAIR + '\\s*[.,;|/]?\\s*)+$');
  // "Java Dictionary - Answer Key", "Answer key for Section A (all questions)": a short title that names the key
  const keyTitle = t => KEY_HEAD.test(t) || (t.length <= 70 && /\bans(?:wer)?s?\s*[-.]?\s*keys?\b/i.test(t) && !/[?]\s*$/.test(t) && !/^\W*(?:\d|[a-d]\s*[.)])/i.test(t) && !/\b(?:with|see|refer|check|use|given|without|includes?|including|attached|not|is|are|at)\b/i.test(t));
  const LETTERED = /^[\(\[]?\s*(?:(?:correct\s+)?(?:ans(?:wer)?|option)\s*(?:is)?\s*[.:\-\u2013=]*\s*)?[\(\[]?\s*[a-dA-D]\s*(?:[.)\]:\-\u2013\u2014=]|$)/i;
  const NUMBERED = /^\W*(?:(?:Q(?:uestion|ues?|n)?|ans(?:wer)?)\s*[.:\-]?\s*(?:no\s*\.?\s*)?)?(\d{1,3})\s*[.):=\-\u2013\u2014\u2192>]*\s+(\S.*)$/i;
  const plain = x => String(x || '').toLowerCase().replace(/\s+/g, '').replace(/^[(\[]?[a-d][.)\]]/, '').replace(/[.;,]+$/, '');
  // which option does a line of the key mean? "C. Derived class", "Derived Class - C. Derived class", "Derived class", "Derived class - C"
  const loose = x => String(x || '').toLowerCase().replace(/\s+/g, '').replace(/[.;,]+$/, '');
  function optionOf(txt, options) {
    const ks = Object.keys(options || {}).filter(k => loose(options[k])), full = loose(txt); if (!full || !ks.length) return '';
    const same = ks.filter(k => loose(options[k]) === full); if (same.length === 1) return same[0];
    const re = /(?:^|[\s\-\u2013\u2014:=(\[])([a-dA-D])\s*[.):\]]+\s*/g; let m;
    while ((m = re.exec(txt))) { const k = m[1].toLowerCase(), o = loose(options[k]), r = loose(txt.slice(m.index + m[0].length)); if (o && r && (r === o || r.startsWith(o) || (r.length > 12 && o.startsWith(r)))) return k; re.lastIndex = m.index + Math.max(1, m[0].length - 1); }
    const g = /^([a-dA-D])\s+(.*)$/.exec(txt); if (g && loose(options[g[1].toLowerCase()]) && loose(g[2]).startsWith(loose(options[g[1].toLowerCase()]))) return g[1].toLowerCase();
    const e = /\S\s*[-\u2013\u2014:=]\s*[\(\[]?([a-dA-D])[\)\]]?\W*$/.exec(txt); return e && options[e[1].toLowerCase()] ? e[1].toLowerCase() : '';
  }
  function pairsOf(t) { if (!PAIRS.test(t)) return []; const re = /(\d{1,3})\s*[.):=\-\u2013\u2014]*\s*[\(\[]?([a-dA-D])[\)\]]?(?![A-Za-z0-9])/g, o = []; let m; while ((m = re.exec(t))) o.push([+m[1], m[2].toLowerCase()]); return o; }
  function parse(pages) {
    const warnings = [], report = { pages: pages.length, textChars: 0 };
    // lines per page
    const perPage = []; pages.forEach(p => { const c = splitColumns(p.items, p.width); (c || [Object.assign(p.items, { x0: -1e9, x1: 1e9 })]).forEach(g => perPage.push({ p, x0: g.x0, x1: g.x1, lines: buildLines(g, p.num) })); });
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
      const last = pp.lines.length - 1;
      pp.lines = pp.lines.filter((l, li) => {
        if (pages.length < 5) return true;
        const k = l.text.replace(/\d+/g, '#').replace(/\s+/g, ' ').trim();
        if ((l.y > H * 0.92 || l.y < H * 0.08) && seen[k] >= need) return false;       // running header / footer
        if (li > 3 && li < last - 1 && !/\b(?:s\.?\s*no|q\.?\s*no|questions?|page)\b/i.test(k)) return true;   // the end of a wrapped sentence, not a header
        if (k && k.length < 60 && !/^\W*(?:the\s+)?(?:correct\s+)?(?:ans|key\b|correct|solution|option)/i.test(k) && !/^(?:[\(\[{]|[a-dA-D]\s*[.)\]])/.test(k) && !/^(?:Q\D{0,8})?#\s*[.)]/i.test(k) && gseen[k] >= need) return false; // repeated table header such as "S.No Questions"
        return true;
      });
    });
    const every = [].concat(...perPage.map(pp => pp.lines));
    if (addNumbers(every)) warnings.push('This paper has no question numbers, so I numbered the questions in order.');
    relabel(every);
    // right margin of the text = where wrapped lines end
    const ends = []; perPage.forEach(pp => pp.lines.forEach(l => { if (l.text.length > 25) ends.push(l.endX); }));
    ends.sort((a, b) => a - b); const rightEdge = ends.length ? ends[Math.floor(ends.length * 0.97)] : 0;

    const keyNotes0 = [], blocks = [], keyEntries = [], keyPlain = [];
    let mode = 'q', section = { kind: null, marks: null, title: '' }, cur = null, lastN = 0;
    const segs = {}; // page -> [{y, block}]
    let colNow = null; const addSeg = (page, y, block) => (segs[page] = segs[page] || []).push({ y, block, x0: colNow.x0, x1: colNow.x1 });
    let keyTop = false, keyRow = null; const keyLast = () => (lastN || Infinity);
    let keyPageStart = null, restart = false, off = 0, keySec = 0, keyRaw = 0; const offs = [0]; let matchSkip = false, matched = 0;

    /* An answer key is known by what stands in it, whatever its heading says: from this line on the numbers of
       questions already read come again, each followed by an option letter or by the wording of one of its options. */
    const optsOf = n => { const all = []; blocks.forEach(b => { if (!offs.some(f => b.n - f === n)) return; const o = {}; b.lines.forEach(x => splitInline(x).forEach(y => { const m = y.text.trim().match(/^\W{0,3}([a-dA-D])\s?[.)\]]\s*(.*)$/); if (m && !o[m[1].toLowerCase()]) o[m[1].toLowerCase()] = m[2]; })); all.push(o); }); return all; };
    const isKeyAt = i => {
      const m0 = every[i].text.trim().match(NUMBERED); if (!m0 || +m0[1] > lastN) return false;
      const got = []; let first = +m0[1];
      for (let j = i; j < every.length && j < i + 40 && got.length < 8; j++) {
        const t = every[j].text.trim(), m = t.match(NUMBERED);
        if (m && +m[1] === first + got.length) got.push(m[2]);
        else if (/^[\(\[]?\s*[aA]\s*[.)\]]\s*\S/.test(t)) return false;            // options below it: a real question
        else if (keyTitle(t) && got.length < 3) return false;
      }
      if (got.length < 3) return false;
      const hit = got.filter((x, k) => (LETTERED.test(x) && !/\s[\(\[]?[bB]\s*[.)\]]\s*\S.*\s[\(\[]?[cC]\s*[.)\]]/.test(x)) || optsOf(first + k).some(o => optionOf(x, o))).length;
      return hit >= 3 && hit >= 0.75 * got.length;
    };
    // inside a key: "12. What is ...?" with its options below is the next set of questions, not an answer
    const isQuestionAt = i => {
      const m = every[i].text.trim().match(/^(\d{1,3})\s*[.)]\s+(\S.*)$/); if (!m || LETTERED.test(m[2]) || (+m[1] !== 1 && +m[1] !== lastN + 1)) return false;
      let a = false;
      for (let j = i; j < every.length && j < i + 9; j++) {
        const t = every[j].text.trim(); if (j > i && /^\d{1,3}\s*[.)]\s+\S/.test(t)) return false;
        if (j > i && /^[\(\[]?\s*[aA]\s*[.)\]]\s*\S/.test(t)) a = true;
        if (a && (/^[\(\[]?\s*[bB]\s*[.)\]]\s*\S/.test(t) || /\s[\(\[]?[bB]\s*[.)\]]\s*\S/.test(t))) return true;
      }
      return false;
    };
    const isTermKey = i => /[-\u2013\u2014:]\s*[\(\[]?[a-dA-D]\s*[.)\]]\s*\S/.test(every[i].text) || (/^\D/.test(every[i].text.trim()) && !/(multiple[\s-]*choice|^\s*section\b)/i.test(every[i].text));
    let gi = -1;
    for (const pp of perPage) {
      const H = pp.p.height; colNow = pp;
      if (cur && mode === 'q') addSeg(pp.p.num, H + 5, cur); // continuation from previous page
      for (const l of pp.lines) {
        gi++;
        // "Q1." / "Question 1:" / "1," (scan slip) are all read as "1."
        if (mode === 'q') l.text = l.text.replace(/^\s*Q(?:uestion|ues?|n)?\s*[.:\-]?\s*(?:no\s*\.?\s*)?(\d{1,3})\s*[.):,\-]?\s+(?=\S)/i, '$1. ').replace(/^\s*(\d{1,3})\s?[,:;]\s+(?=\S)/, '$1. ');
        let t = l.text.trim();
        if (keyTitle(t) && mode === 'q') { mode = 'key'; addSeg(pp.p.num, l.y + 12, null); keyTop = !lastN; if (!keyTop) keyPageStart = pp.p.num; cur = null; keyRow = null; continue; }
        if (mode === 'q' && lastN >= 3 && isKeyAt(gi)) {
          if (cur && cur.lines.length > 1) { const z = cur.lines[cur.lines.length - 1]; if (z === every[gi - 1] && z.text.length < 80 && /\b(?:answers?|solutions?|keys?|correct)\b/i.test(z.text) && !/^\W*[a-d]\s*[.)\]]/i.test(z.text)) cur.lines.pop(); }
          mode = 'key'; addSeg(pp.p.num, l.y + 12, null); keyPageStart = pp.p.num; cur = null; keyRow = null;
        }
        if (mode === 'key' && !keyTop && lastN && isQuestionAt(gi)) { mode = 'q'; section = { kind: null, marks: null, title: '' }; cur = null; restart = /^1\s*[.)]/.test(t); matchSkip = false; }
        // a key without a heading: a line of nothing but "1. B  2. C ..." for questions already read
        if (mode === 'q' && lastN >= 2) { const pr = pairsOf(t); if (pr.length >= 3 && pr.every(x => x[0] <= lastN) && pr[1][0] !== pr[0][0]) { mode = 'key'; addSeg(pp.p.num, l.y + 12, null); keyPageStart = pp.p.num; cur = null; keyRow = null; } }
        if (mode === 'key' && keyTop && !PAIRS.test(t) && !LETTERED.test((t.match(NUMBERED) || [])[2] || '') && !(keyEntries.length && isTermKey(gi)) && (/^(?:Q\S{0,8}?\s*[.:\-]?\s*)?1\s*[.):]\s+\S.{8,}/i.test(t) || /(multiple[\s-]*choice|^section\b)/i.test(t))) { mode = 'q'; keyTop = false; keyRaw = 0; }
        if (mode === 'key') {
          t = t.replace(/^\W*(?:Q(?:uestion|ues?|n)?|ans(?:wer)?)\s*[.:\-]?\s*(?:no\s*\.?\s*)?(?=\d{1,3}\s*(?:[.):=\-\u2013\u2014\u2192]|\s))/i, '');
          { const z = t.match(/^(\d{1,3})\s*[:=\-\u2013\u2014\u2192>]+\s*(\S.*)$/) || t.match(/^(\d{1,3})\s{2,}(\S.*)$/) || t.match(/^(\d{1,3})\s+([A-D]\s.*)$/); if (z && LETTERED.test(z[2].replace(/^([a-dA-D])\s+/, '$1. '))) t = z[1] + '. ' + z[2].replace(/^([a-dA-D])\s+/, '$1. '); }
          { const w = t.match(/^(\d{1,3})(\s*[.,):;]*\s*)(?=[\(\[]?(?:[A-D](?:[\s.,:)\]=]|$)|[a-d]\s*[.)\]]))/), le = keyEntries[keyEntries.length - 1]; if (w && (/[.):]\s*$/.test(w[2]) || !le || +w[1] === (keyRaw || 0) + 1)) t = w[1] + '. ' + t.slice(w[0].length).replace(/^([A-Da-d]),\s/, '$1. '); }
          if (/^(s\.?\s*no\.?)?\s*expected\s*answers?$/i.test(t) || /^s\.?\s*no\.?$/i.test(t)) continue;
          const keyN = raw => { if (raw <= keyRaw && raw === 1 && keySec + 1 < offs.length) keySec++; keyRaw = raw; return raw + offs[keySec]; };
          // compact key lines such as "1. B   2. (a)   3-C   4) D" — one or several answers on a line, in any order
          const prs = pairsOf(t);
          if (prs.length) { prs.forEach(x => { const n = keyN(x[0]); if (n <= keyLast()) keyEntries.push({ n, lines: [Object.assign({}, l, { text: prs.length === 1 ? t.replace(/^\W*\d{1,3}\s*[.):=\-\u2013\u2014]*\s*/, '') : x[1] })], tag: null }); }); keyRow = null; continue; }
          // a table: one row of question numbers, the answers in the row below
          const nums = t.replace(/^\W*(?:q(?:uestions?|ues|s)?\s*\.?\s*(?:nos?\.?|numbers?)?|s\.?\s*nos?\.?|nos?\.?)\W*/i, '').split(/[\s|,\[\]]+/).filter(Boolean);
          if (nums.length >= 3 && nums.every(x => /^\d{1,3}[.)]?$/.test(x)) && nums.every((x, k) => !k || parseInt(x, 10) === parseInt(nums[k - 1], 10) + 1)) { keyRow = nums.map(x => parseInt(x, 10)); continue; }
          if (keyRow) {
            const as = t.replace(/^\W*(?:correct\s+)?(?:ans(?:wers?)?|options?|key)\b\W*/i, '').split(/[\s|,\[\]()]+/).filter(Boolean);
            if (as.length === keyRow.length && as.every(x => /^[a-dA-D][.)]?$/.test(x))) { keyRow.forEach((r, k) => { const n = keyN(r); if (n <= keyLast()) keyEntries.push({ n, lines: [Object.assign({}, l, { text: as[k][0].toLowerCase() })], tag: null }); }); keyRow = null; continue; }
            if (as.length >= 3 && as.filter(x => /^[a-dA-D8@6][.)]?$/.test(x)).length >= 0.7 * as.length) { keyNotes0.push('Some answers in the answer-key table could not be read. Please fill in the blank ones.'); keyRow = null; continue; }
          }
          const km = t.match(/^(\d{1,3})\s*[.)]\s*(\([a-dA-D]\).*)$/) || t.match(/^(\d{1,3})\s*[.)]\s+(.*)$/) || t.match(/^(\d{1,3})\s*[.)]$/) || t.match(/^(\d{1,3})\s+(\(?[a-dA-D]\)(?:\s.*)?)$/);
          { const kp = t.match(/^[\(\[]\s*([a-dA-D])\s*[\)\]]/); if (kp) keyPlain.push(l); }
          const kn = km ? (+km[1] === 1 && keyRaw > 1 && keySec + 1 < offs.length ? 1 + offs[keySec + 1] : +km[1] + offs[keySec]) : 0;
          const lastE = keyEntries[keyEntries.length - 1];
          if (lastE && lastE.prov && km && kn <= lastE.n) { const x = keyEntries.pop(); keyEntries[keyEntries.length - 1].lines.push(...x.lines); }
          if (km && kn > (keyEntries.length ? keyEntries[keyEntries.length - 1].n : 0) && kn <= keyLast()) {
            const e = { n: keyN(+km[1]), lines: [], tag: null };
            if (km[2]) e.lines.push(Object.assign({}, l, { text: km[2] }));
            keyEntries.push(e);
          } else if (lastE && /^[\(\[]\s*[a-dA-D]\s*[\)\]]\s*\S/.test(t) && lastE.lines.length && lastE.n < keyLast()) keyEntries.push({ n: lastE.n + 1, lines: [l], tag: null, prov: true });   // its number was not readable
          else if (keyEntries.length) keyEntries[keyEntries.length - 1].lines.push(l);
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
          cur = null; restart = true; matchSkip = false; addSeg(pp.p.num, l.y + 12, null);
          continue;
        }
        if (t.length < 70 && /^(?:section|part|group)\s*[-:\u2013]?\s*(?:[A-H]|[IVX]{1,4}|\d)\b(?!\s+(?:of|is|was)\b)/i.test(t)) { section = { kind: null, marks: null, title: '' }; cur = null; restart = true; matchSkip = false; addSeg(pp.p.num, l.y + 12, null); continue; }
        if (/^\W*(?:Q?\d{0,3}\W*)?match\s+(?:the\s+)?(?:following|columns?)/i.test(t)) { matchSkip = true; matched++; cur = null; restart = true; const mn = /^\W*Q?\.?\s*(\d{1,3})/i.exec(t); if (mn && +mn[1] + off === lastN + 1) lastN++; addSeg(pp.p.num, l.y + 12, null); continue; }
        // new question?
        if (restart && offs.length && lastN) { const r1 = t.match(/^1\s*[.)]\s+\S/); if (r1) { off = lastN; offs.push(off); restart = false; } else if (/^\d{1,3}\s*[.)]\s+\S/.test(t)) restart = false; }
        if (matchSkip) { const nx = t.match(/^(\d{1,3})\s*[.)]\s+\S/); if (!(nx && +nx[1] + off === lastN + 1 && +nx[1] > 1)) continue; matchSkip = false; }
        let sm = t.match(/^(\d{1,3})\s*\.?\s+(\[[^\]]+\])\s*(.*)$/) ;
        let start = sm ? { n: +sm[1] + off, topic: sm[2].slice(1, -1).trim(), rest: sm[3] } : null;
        if (!start) {
          const m2 = t.match(/^(\d{1,3})\s*[.)]\s+(\S.*)$/);
          const optsSeen = cur ? cur.lines.filter(x => /(?:^|\s)[\(\[]?[a-dA-D]\s?[.)\]]/.test(x.text)).length : 0;
          if (m2) m2[1] = +m2[1] + off;
          if (m2 && +m2[1] === lastN + 1) start = { n: +m2[1], topic: '', rest: m2[2] };
          // one unreadable number must not swallow all the questions after it
          else if (m2 && cur && +m2[1] > lastN && +m2[1] <= lastN + 4 && optsSeen && Math.abs(l.x - cur.x0) < Math.max(14, 1.2 * (l.h || 0))) start = { n: +m2[1], topic: '', rest: m2[2] };
        }
        if (start && start.n >= 1 && start.n <= lastN + 6 && start.n > lastN - 0) {
          restart = false; cur = { n: start.n, conv: !!l.conv, x0: l.x, topic: start.topic, section: Object.assign({}, section), lines: [], tag: l.tag || null, pages: new Set([pp.p.num]) };
          if (start.rest) cur.lines.push(Object.assign({}, l, { text: start.rest }));
          if (start.n !== lastN + 1) warnings.push('Question numbering jumps from ' + lastN + ' to ' + start.n + '.');
          lastN = start.n; blocks.push(cur); addSeg(pp.p.num, l.y + 12, cur);
          continue;
        }
        const am = cur && t.match(/^[\(\[]?\s*(?:correct\s+)?(?:ans(?:wer)?|key|correct\s+option)\s*(?:is|key)?\s*[.:\-\u2013=\s\)\]]*\s*(?:option\s*)?[\(\[\{]?\s*([a-dA-D])(?:\s*[\)\]\}.]|\s*$|\s+[-\u2013=])/i);
        if (am && cur.section.kind !== 'written') { cur.inlineKey = am[1].toLowerCase(); continue; }
        const at = cur && t.match(/^(?:ans(?:wer)?|solution|sol)\s*(?:is\s*)?[.:\-\u2013=]+\s*(.*)$/i);
        if (at) { cur.ans = [Object.assign({}, l, { text: at[1] })]; continue; }
        if (cur && cur.ans) { cur.ans.push(l); continue; }
        if (cur && cur.section.kind !== 'written') { const te = l.text.match(/\s+[\(\[]?\s*(?:correct\s+)?ans(?:wer)?\s*[.:\-\u2013=]+\s*[\(\[]?([a-dA-D])[\)\]]?\W*$/i); if (te) { cur.inlineKey = te[1].toLowerCase(); l.text = l.text.slice(0, te.index); } }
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
        const om = isMcqSection ? l.text.trim().match(/^(?:[^\w\(\[\{]{0,3}|[vVxX]\s)\s*[\(\[\{]\s*([a-dA-D])\s*[\)\]\}]\s*(.*)$/) || l.text.trim().match(l.inline ? /^([a-dA-D])\s*[\)\].:]\s*(.*)$/ : /^([a-dA-D])(?:\s*[\)\].:]\s+|\s?\)\s*|\.(?=\d))(.*)$/) : null;
        if (om && (order.length === 0 ? om[1].toLowerCase() === 'a' : true)) {
          lastOpt = om[1].toLowerCase(); if (!opts[lastOpt]) order.push(lastOpt);
          let ot = om[2];
          if (TICK_RE.test(ot)) { (glyph = glyph || {})[lastOpt] = true; ot = ot.replace(TICK_RE, '').trim(); }
          opts[lastOpt] = [Object.assign({}, l, { text: ot })];
        } else if (lastOpt && (() => { const pv = opts[lastOpt][opts[lastOpt].length - 1]; return pv.page === l.page && (pv.y - l.y > 2.6 * Math.max(pv.h || 0, 9) || /^\s*(chapter|unit|section|topic|part)\b/i.test(l.text) || l.x > pv.x + Math.max(60, 5 * (pv.h || 0))); })()) {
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
      if (isMcq && b.inlineKey && opts[b.inlineKey]) q.answer = b.inlineKey;
      if (b.ans) {
        const at = clean(joinLines(b.ans, maxEnd)), nm = x => String(x || '').toLowerCase().replace(/[^a-z0-9.+\-*/%<>=]/g, '');
        if (!isMcq) q.answerText = at; else { const k = Object.keys(q.options).filter(o => nm(q.options[o]) && nm(q.options[o]) === nm(at)); if (k.length === 1) q.answer = k[0]; else q.answerText = at; }
      }
      if (isMcq && /(?:^|\s)[\(\[]?[eE][\)\].]\s*\S/.test(q.options.d || '')) q.five = true;
      if (b.conv) q.conv = true;
      if (b.lines.some(l => l.conf < 58)) q.unclear = true;
      q._b = b;
      questions.push(q);
    }

    /* ---- the same questions printed twice (paper first, then a solved copy) ---- */
    for (let s = offs.length - 1; s > 0; s--) {
      const end = offs[s + 1] || Infinity, grp = questions.filter(q => q.num > offs[s] && q.num <= end), same = [];
      grp.forEach(q => { const o = questions.find(x => x.num <= offs[s] && plain(x.text) && plain(x.text) === plain(q.text) && plain(JSON.stringify(x.options)) === plain(JSON.stringify(q.options))); if (o) same.push([o, q]); });
      if (same.length < 3 || same.length < 0.8 * grp.length || new Set(same.map(x => x[0])).size !== same.length) continue;
      same.forEach(x => { const o = x[0], q = x[1], was = q.num; questions.splice(questions.indexOf(q), 1); q.num = o.num; if (!q.answer) q.answer = o.answer; if (!q.answerText) q.answerText = o.answerText; questions[questions.indexOf(o)] = q; keyEntries.forEach(e => { if (e.n === was) e.n = o.num; }); });
      if (same.length === grp.length) { offs.splice(s, 1); lastN = Math.max.apply(null, questions.map(q => q.num)); }
      keyNotes0.push('The questions are printed twice in this file (once with the answers), so I kept each one only once.');
    }

    /* ---- answer key ---- */
    const byN = {}; questions.forEach(q => (byN[q.num] = q)); const keyNotes = keyNotes0;
    // the key's number column was unreadable (scan): the answers still stand in order, one per MCQ
    if (keyPlain.length > 2 && keyEntries.length < 0.5 * keyPlain.length) { const mq = questions.filter(q => q.kind === 'mcq'); if (mq.length === keyPlain.length) { keyEntries.length = 0; mq.forEach((q, i) => keyEntries.push({ n: q.num, lines: [keyPlain[i]], tag: null })); keyNotes.push('The question numbers in the answer key were hard to read, so I matched the answers in order. Please check a few.'); } }
    for (const e of keyEntries) {
      const q = byN[e.n]; if (!q) continue;
      const maxEnd = rightEdge;
      const txt = clean(joinLines(e.lines, maxEnd));
      if (q.kind === 'mcq') {
        const m = (txt.match(/^\(\s*([a-dA-D])\s*\)\s*(.*)$/s) || txt.match(/^\(?\s*([a-dA-D])\s*\)?(?:[\s.:]+(.*))?$/s));
        const byWord = optionOf(txt, q.options) || (e.lines.length > 1 ? optionOf(clean(e.lines[0].text), q.options) || optionOf(clean(e.lines[0].text + ' ' + e.lines[1].text), q.options) : '');
        const cv = q.conv && !byWord && txt.match(/^\(?\s*([1-4]|iv|i{1,3})\s*[).]?(?:\s|$)/i);
        if (cv) q.answer = /\d/.test(cv[1]) ? 'abcd'[cv[1] - 1] : 'abcd'[['i', 'ii', 'iii', 'iv'].indexOf(cv[1].toLowerCase())];
        else if (byWord) { q.answer = byWord; q.answerText = m && m[1].toLowerCase() === byWord ? (m[2] || '').trim().replace(/^[-\u2013\u2014]\s+/, '') : ''; }
        else if (m && !(/^[aA]\s+[^\s.):\-\u2013]/.test(txt))) { q.answer = m[1].toLowerCase(); q.answerText = (m[2] || '').trim().replace(/^[-\u2013\u2014]\s+/, ''); }
        else q.answerText = txt;
        // cross-check: the key prints the answer's wording next to its letter — they must agree
        if (q.answer && q.answerText && q.options && !byWord) {
          const nm = x => String(x || '').toLowerCase().replace(/[^a-z0-9.\-]/g, '');
          const sim = (a, b) => { a = nm(a); b = nm(b); if (!a || !b) return 0; if (a === b) return 1; const A = new Set(a.match(/.{1,2}/g)), B = new Set(b.match(/.{1,2}/g)); let h = 0; A.forEach(t => { if (B.has(t)) h++; }); return h / Math.max(A.size, B.size); };
          let best = '', bs = 0; Object.keys(q.options).forEach(k => { const v = sim(q.answerText, q.options[k]); if (v > bs) { bs = v; best = k; } });
          const mine = q.options[q.answer] ? sim(q.answerText, q.options[q.answer]) : 0;
          if (best && best !== q.answer && bs >= 0.85 && mine < 0.6) { keyNotes.push('Q' + q.num + ': the key says (' + q.answer + ') but its own wording "' + q.answerText.slice(0, 40) + '" is option (' + best + ') — I used (' + best + ').'); q.answer = best; }
          else if (mine < 0.45 && bs < 0.85) keyNotes.push('Q' + q.num + ': the key says (' + q.answer + ') but its wording does not match that option — please confirm the right answer.');
        }
      } else q.answerText = txt;
    }
    // True / False questions become two-option MCQs, so they are marked exactly
    questions.forEach(q => { const tf = /^\W*(true|false|t|f)\b\W*$/i.exec(q.answerText || ''); if (q.kind === 'written' && (/true\s*(?:\/|or|and)\s*false/i.test(q.section + ' ' + q.text) || /\(\s*t\s*\/\s*f\s*\)/i.test(q.text))) { q.kind = 'mcq'; q.marks = 1; q.options = { a: 'True', b: 'False' }; q.answer = tf ? (/^t/i.test(tf[1]) ? 'a' : 'b') : ''; if (tf) q.answerText = ''; q.text = q.text.replace(/\s*[\(\[]\s*(?:true\s*(?:\/|or)\s*false|t\s*\/\s*f)\s*[\)\]]\s*$/i, ''); } });
    if (offs.length > 1) keyNotes.push('The numbering starts again in each section, so I numbered the questions straight through (1 to ' + lastN + ').');
    if (matched) keyNotes.push('"Match the following" can\'t be read as a question. Please add it by hand with Edit questions.');
    questions.forEach(q => { if (q.five) keyNotes.push('Q' + q.num + ': has a fifth option (e). Only A to D are supported, please check it.'); delete q.five; delete q.conv; });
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
        const s = (segs[p.num] || []).filter(g => im.x + im.w / 2 >= g.x0 && im.x + im.w / 2 < g.x1).sort((a, b) => b.y - a.y);
        const cy = im.y + im.h / 2;
        let owner = null;
        for (let k = 0; k < s.length; k++) { const bottom = k + 1 < s.length ? s[k + 1].y : -1; if (cy <= s[k].y && cy > bottom) { owner = s[k].block; break; } }
        if (owner) { const q = byN[owner.n]; if (q) q.images.push({ page: p.num, x: im.x, y: im.y, w: im.w, h: im.h, data: im.data }); }
        else if (keyPageStart !== null && p.num >= keyPageStart) imagesInKey++;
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
  function weakMarks(res, pages) { const qs = res.questions.filter(q => q.kind === 'mcq' && !q.answer && !(q.markCandidates || []).length); digitalMarks({ questions: qs }, pages.map(p => Object.assign({}, p, { marks: p.weak || [] }))); return finalize(res); }
  // pixel evidence from a scanned page -> which option is marked
  function decidePixel(pix) {
    const ks = Object.keys(pix); if (ks.length < 2) return { answer: '', cands: [] };
    const none = { answer: '', cands: [] }, others = (k, f) => ks.filter(x => x !== k).map(x => pix[x][f] || 0), top = (k, f) => Math.max.apply(null, others(k, f));
    const med = a => { const v = a.slice().sort((x, y) => x - y); return v.length ? v[Math.floor(v.length / 2)] : 0; };
    const coloured = ks.filter(k => pix[k].col >= 0.5 && top(k, 'col') < 0.25);
    if (coloured.length === 1) return { answer: coloured[0], cands: [coloured[0]], via: 'colour' };   // the right answer printed in a different colour
    // hand-made strokes. The same shape on (nearly) every option is a printed bullet, box or circle
    const ev = {}; ks.forEach(k => (ev[k] = (pix[k].ev || []).slice()));
    ['tick', 'ring', 'under'].forEach(t => {
      const have = ks.filter(k => ev[k].some(e => e.t === t)); if (have.length < Math.max(3, ks.length - 1)) return;
      const m = med(have.map(k => Math.min.apply(null, ev[k].filter(e => e.t === t).map(e => e.s))));
      have.forEach(k => { const j = ev[k].findIndex(e => e.t === t && e.s < m * 1.3); if (j >= 0) ev[k].splice(j, 1); });
    });
    const sc = {}, via = {}, name = { ring: 'circle', under: 'underline', tick: 'tick' };
    ks.forEach(k => {
      let best = 0, v = '';
      ev[k].forEach(e => { const w = Math.min(1.6, 0.6 + e.s / 2) * (1.25 - 0.3 * Math.min(2.6, e.c)); if (w > best) { best = w; v = name[e.t]; } });
      const o = pix[k];
      if (o.hl >= 0.2 && o.hl >= 2.5 * top(k, 'hl') + 0.15) { const w = 0.6 + o.hl; if (w > best) { best = w; v = 'highlight'; } }
      sc[k] = Math.max(0, best); via[k] = v;
    });
    const order = ks.filter(k => sc[k] > 0.15).sort((a, b) => sc[b] - sc[a]);
    if (order.length) {
      if (order.length === 1 || sc[order[0]] >= 1.7 * sc[order[1]]) return { answer: order[0], cands: [order[0]], via: via[order[0]] };
      return { answer: '', cands: order.slice(0, 3), via: '' };
    }
    if (pix[ks[0]].dig) return none;
    const F = ks.filter(k => pix[k].fat); if (F.length === 1 && ks.length >= 3) return { answer: F[0], cands: F, via: 'tick' };
    // a stroke melted into the print: compare the four options with each other
    const u = ks.filter(k => pix[k].ul >= 0.34 && pix[k].ul >= 2.2 * top(k, 'ul') && pix[k].ul >= top(k, 'ul') + 0.2); if (u.length === 1) return { answer: u[0], cands: u, via: 'underline' };
    const L = ks.filter(k => pix[k].lab >= 1.42 * med(others(k, 'lab')) && pix[k].lab >= 1.22 * top(k, 'lab')); if (L.length === 1 && ks.length >= 3) return { answer: L[0], cands: L, via: 'tick' };
    return none;
  }
  function applyPixel(res) {
    const cnt = {}; res.questions.forEach(q => { if (q.options) { const n = Object.keys(q.options).length; cnt[n] = (cnt[n] || 0) + 1; } });
    const usual = +Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || 0;
    const side = { L: 0, R: 0 }, all = f => res.questions.forEach(q => q._pix && Object.keys(q._pix).forEach(k => (q._pix[k].ev || []).forEach(f)));
    all(e => { if (!e.x && e.side) side[e.side]++; });
    const n = side.L + side.R, habit = n >= 4 && side.L >= 0.8 * n ? 'L' : n >= 4 && side.R >= 0.8 * n ? 'R' : '';
    if (habit) res.questions.forEach(q => q._pix && Object.keys(q._pix).forEach(k => { q._pix[k].ev = (q._pix[k].ev || []).filter(e => !e.x || !e.side || e.side === habit); }));
    res.questions.forEach(q => {
      if (!q._pix) return;
      const d = decidePixel(q._pix), nOpt = Object.keys(q.options || {});
      if (d.answer && Object.keys(q._pix).some(k => q._pix[k].ocr) && (nOpt.length < usual || nOpt.sort().join('') !== 'abcd'.slice(0, nOpt.length))) { d.cands = [d.answer]; d.answer = ''; }   // an option is missing: the owner decides
      if (d.cands.length) { q.markCandidates = d.cands; q.markVia = d.via || ''; q.markAnswer = d.answer || ''; } else if (!Object.keys(q._pix).some(k => q._pix[k].dig)) { q.markCandidates = []; q.markAnswer = ''; }
    });
  }

  /* ---------- decide each answer (key and/or marked option) and build the report ---------- */
  function finalize(res) {
    const questions = res.questions, report = res.report, ctx = res._ctx;
    const issues = ctx.keyNotes.slice();
    let fromKey = 0, fromMark = 0;
    // a printed key, and "marks" that keep disagreeing with it: those are smudges or a student's ticks, not the answers
    { const m = questions.filter(q => q.kind === 'mcq'), k = m.filter(q => q.keyAnswer), both = k.filter(q => q.markAnswer), ag = both.filter(q => q.markAnswer === q.keyAnswer).length;
      if (k.length >= 5 && k.length >= 0.6 * m.length && both.length >= 2 && ag < 0.7 * both.length) m.forEach(q => { q.markAnswer = ''; q.markCandidates = []; }); }
    questions.forEach(q => {
      if (q.unclear) issues.push('Q' + q.num + ': some words were hard to read in the scan. Please compare with the paper.');
      if (!q.text) issues.push('Q' + q.num + ': question text is empty.');
      if (q.kind === 'mcq') {
        const n = Object.keys(q.options).length, key = q.keyAnswer || '', mk = q.markAnswer || '';
        if (n === 3 || n < 2) issues.push('Q' + q.num + ': only ' + n + ' options found (' + Object.keys(q.options).join(', ') + ') — an option is probably missing or joined to another. Please check.');
        else { const ks = Object.keys(q.options).sort().join(''); if (ks !== 'abcd'.slice(0, n)) issues.push('Q' + q.num + ': the options found are ' + ks.split('').join(', ') + ' — please check them.'); }
        Object.keys(q.options).forEach(k => { if (/(^|\s)[a-dA-D][.)]\s*\S/.test(q.options[k]) && Object.keys(q.options).some(o => o !== k && o > k && new RegExp('(^|\\s)' + o + '[.)]', 'i').test(q.options[k]))) issues.push('Q' + q.num + ': option ' + k.toUpperCase() + ' seems to contain the next option as well — please check.'); });
        let ans = '', src = '';
        if (mk && key) {
          ans = key; src = 'key';                                     // a printed key is the authority, a tick may be a student's
          if (mk !== key) issues.push('Q' + q.num + ': the answer key says (' + key + ') but (' + mk + ') is marked on the paper. I used the answer key, please confirm.');
        } else if (mk) { ans = mk; src = 'mark'; }
        else if (key) { ans = key; src = 'key'; }
        else if (q.markCandidates && q.markCandidates.length === 1 && !mk) issues.push('Q' + q.num + ': (' + q.markCandidates[0] + ') looks marked, but not all options could be read. Please confirm.');
        else if (q.markCandidates && q.markCandidates.length > 1) issues.push('Q' + q.num + ': I could not tell which option is marked (' + q.markCandidates.join(' or ') + ') — please confirm the right answer.');
        else issues.push('Q' + q.num + ': no answer found (no key entry and no marked option) — please confirm the right answer.');
        q.answer = ans; q.answerSrc = src;
        if (src === 'key') fromKey++; else if (src === 'mark') fromMark++;
        if (ans && !q.options[ans]) issues.push('Q' + q.num + ': answer (' + ans + ') is not one of the options — please confirm the right answer.');
      } else if (!q.answerText) issues.push('Q' + q.num + ': no model answer found in the key.');
    });
    { const m = questions.filter(q => q.kind === 'mcq'), w = questions.length - m.length; if (m.length >= 5 && w >= 0.6 * m.length && m.filter(q => !q.answer).length >= 0.6 * m.length) issues.unshift('Please don\'t save this yet: it looks like the answer list was read as extra questions. Send this file to Aryan so the reader can learn it.'); }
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
      pages.push({ num: i, width: vp.width, height: vp.height, items, images, marks, scanImg: images.some(im => im.w * im.h >= 0.4 * vp.width * vp.height), pic: images.reduce((a, im) => a + im.w * im.h, 0) >= 0.1 * vp.width * vp.height });
    }
    return pages;
  }
  return { weakMarks, splitColumns, KEY_HEAD, PAIRS, parse, finalize, applyPixel, decidePixel, buildLines, parseRange, extractPages, TAG_RE };
});
