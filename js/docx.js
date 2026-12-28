/* BookDocx – reads a Word file (.docx) in the browser and hands BookParser the same kind of pages a PDF gives.
   One paragraph (or table row) = one line. List numbers that Word adds by itself (1. 2. / a. b.) are written out. */
(function (root) {
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  async function unzip(buf) {
    const dv = new DataView(buf), u8 = new Uint8Array(buf); let e = buf.byteLength - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('This is not a readable Word file (.docx). If it has a password, please remove it and upload again.');
    const n = dv.getUint16(e + 10, true), files = {}; let p = dv.getUint32(e + 16, true);
    for (let i = 0; i < n && dv.getUint32(p, true) === 0x02014b50; i++) {
      const nl = dv.getUint16(p + 28, true), name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nl));
      files[name] = { method: dv.getUint16(p + 10, true), size: dv.getUint32(p + 20, true), at: dv.getUint32(p + 42, true) };
      p += 46 + nl + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    }
    return { has: x => !!files[x], bytes: async x => {
      const f = files[x]; if (!f) return null;
      const s = f.at + 30 + dv.getUint16(f.at + 26, true) + dv.getUint16(f.at + 28, true), raw = u8.subarray(s, s + f.size);
      if (!f.method) return raw;
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser is too old to open Word files. Please update it, or save the file as PDF and upload that.');
      return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    } };
  }
  const kids = (n, name) => n ? Array.from(n.childNodes).filter(c => c.localName === name) : [], kid = (n, name) => kids(n, name)[0] || null;
  const val = (n, a) => n ? (n.getAttributeNS(W, a || 'val') || n.getAttribute('w:' + (a || 'val')) || '') : '';
  const on = n => !!n && !/^(0|false|none|off)$/i.test(val(n));
  const roman = n => { let s = ''; [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']].forEach(r => { while (n >= r[0]) { s += r[1]; n -= r[0]; } }); return s; };
  const fmt = (n, f) => /lowerLetter/.test(f) ? String.fromCharCode(96 + ((n - 1) % 26) + 1) : /upperLetter/.test(f) ? String.fromCharCode(64 + ((n - 1) % 26) + 1) : /lowerRoman/.test(f) ? roman(n) : /upperRoman/.test(f) ? roman(n).toUpperCase() : String(n);

  async function read(buf) {
    const z = await unzip(buf); if (!z.has('word/document.xml')) throw new Error('This is not a Word document (.docx).');
    const xml = async f => { const b = await z.bytes(f); return b ? new DOMParser().parseFromString(new TextDecoder().decode(b), 'text/xml') : null; };
    const [doc, num, sty, rel] = await Promise.all(['word/document.xml', 'word/numbering.xml', 'word/styles.xml', 'word/_rels/document.xml.rels'].map(xml));
    const rels = {}; if (rel) Array.from(rel.getElementsByTagName('*')).forEach(r => { if (r.getAttribute('Id')) rels[r.getAttribute('Id')] = r.getAttribute('Target'); });
    // styles: list number and bold / colour that come from the paragraph style
    const styles = {}; if (sty) kids(sty.documentElement, 'style').forEach(s => (styles[val(s, 'styleId')] = s));
    const fromStyle = (id, f, d) => { const s = styles[id]; if (!s || d > 8) return null; return f(s) || fromStyle(val(kid(s, 'basedOn')), f, (d || 0) + 1); };
    const abs = {}, nums = {}, count = {}, used = {};
    if (num) {
      kids(num.documentElement, 'abstractNum').forEach(a => { const L = abs[val(a, 'abstractNumId')] = {}; kids(a, 'lvl').forEach(l => (L[+val(l, 'ilvl')] = { f: val(kid(l, 'numFmt')) || 'decimal', t: val(kid(l, 'lvlText')), s: kid(l, 'start') ? +val(kid(l, 'start')) : 1 })); });
      kids(num.documentElement, 'num').forEach(n => { const o = {}; kids(n, 'lvlOverride').forEach(v => { const st = kid(v, 'startOverride'); if (st) o[+val(v, 'ilvl')] = +val(st); }); nums[val(n, 'numId')] = { a: val(kid(n, 'abstractNumId')), o }; });
    }
    const label = pPr => {
      const get = x => { const p = kid(x, 'numPr') || kid(kid(x, 'pPr'), 'numPr'); return p && kid(p, 'numId') ? p : null; };
      const np = get(pPr) || fromStyle(val(kid(pPr, 'pStyle')), get); if (!np) return '';
      const id = val(kid(np, 'numId')), lv = +(val(kid(pPr && kid(pPr, 'numPr'), 'ilvl')) || val(kid(np, 'ilvl')) || 0), N = nums[id], A = N && abs[N.a]; if (!A || !A[lv]) return '';
      const c = count[N.a] = count[N.a] || {};
      if (!used[id]) { used[id] = true; Object.keys(N.o).forEach(k => delete c[k]); }
      c[lv] = c[lv] === undefined ? (N.o[lv] !== undefined ? N.o[lv] : A[lv].s) : c[lv] + 1;
      Object.keys(c).forEach(k => { if (+k > lv) delete c[k]; });
      if (/bullet|none/.test(A[lv].f)) return '';
      return A[lv].t.replace(/%(\d)/g, (m, d) => { const k = d - 1; return A[k] ? fmt(c[k] === undefined ? A[k].s : c[k], A[k].f) : ''; }) + ' ';
    };

    const lines = [], pics = [];       // line: {t, m:[{k,from,to}]}  picture: {line, id, w, h}
    function paragraph(p, out) {
      const pPr = kid(p, 'pPr'), st = val(kid(pPr, 'pStyle')); let L = { t: label(pPr), m: [] };
      const pShade = (() => { const f = val(kid(pPr, 'shd'), 'fill'); return f && !/^(auto|ffffff)$/i.test(f); })();
      const push = () => { if (L.t.trim()) { if (pShade) L.m.push({ k: 'hl', from: 0, to: L.t.length }); out.push(L); } L = { t: '', m: [] }; };
      const add = (s, rPr) => {
        const from = L.t.length; L.t += s; if (!s.trim()) return; const mark = k => L.m.push({ k, from, to: L.t.length });
        const g = n => kid(rPr, n), fill = val(g('shd'), 'fill'), col = val(g('color')) || '';
        if (on(g('highlight')) && !/^white$/i.test(val(g('highlight'))) || (fill && !/^(auto|ffffff)$/i.test(fill))) mark('hl');
        if (g('u') && on(g('u'))) mark('ul');
        const rgb = /^[0-9a-f]{6}$/i.test(col) ? [0, 2, 4].map(i => parseInt(col.substr(i, 2), 16)) : null;
        if (rgb && Math.max.apply(null, rgb) - Math.min.apply(null, rgb) > 70) mark('col');
        if (g('b') ? on(g('b')) : !!fromStyle(st, s => { const r = kid(s, 'rPr'); return r && kid(r, 'b') && on(kid(r, 'b')) ? 1 : null; })) mark('bold');
      };
      const walk = (n, rPr) => Array.from(n.childNodes).forEach(c => {
        const k = c.localName; if (!k || /^(pPr|rPr|del|moveFrom|instrText|Fallback|delText)$/.test(k)) return;
        if (k === 'r') { const rp = kid(c, 'rPr'); if (rp && kid(rp, 'vanish') && on(kid(rp, 'vanish'))) return; const sup = rp && val(kid(rp, 'vertAlign')) === 'superscript'; if (sup && /^\d+$/.test(c.textContent.trim())) add('^', rp); return walk(c, rp); }
        if (k === 't') add(c.textContent, rPr);
        else if (k === 'tab') add('   ', rPr);
        else if (k === 'br' || k === 'cr') push();
        else if (k === 'noBreakHyphen') add('-', rPr);
        else if (k === 'sym') { const v = (val(c, 'char') || '').toLowerCase(); add(/^f?0?(fc|fe|52|50)$/.test(v.replace(/^f0/, '')) ? ' \u2713 ' : ' ', rPr); }
        else if (k === 'txbxContent') { const keep = L; L = { t: '', m: [] }; body(c, out); L = keep; }
        else if (k === 'blip' || k === 'imagedata') { const id = c.getAttributeNS(R, 'embed') || c.getAttributeNS(R, 'id'); if (id) { let e = c; while (e && !/^(inline|anchor|shape)$/.test(e.localName)) e = e.parentNode; const x = kid(e, 'extent'); pics.push({ out, line: () => 0, at: out.length + (L.t.trim() ? 1 : 0), id, w: x ? +x.getAttribute('cx') / 12700 : 200, h: x ? +x.getAttribute('cy') / 12700 : 120 }); } }
        else walk(c, rPr);
      });
      walk(p, null); push();
    }
    function body(n, out) {
      Array.from(n.childNodes).forEach(c => {
        if (c.localName === 'p') paragraph(c, out);
        else if (c.localName === 'tbl') kids(c, 'tr').forEach(tr => {
          const cells = kids(tr, 'tc').map(tc => { const o = [], b = pics.length; body(tc, o); return { o, pics: pics.slice(b) }; });
          const base = out.length;
          if (cells.every(x => x.o.length <= 1)) {          // a plain row
            const L = { t: '', m: [] }; cells.forEach(x => { if (!x.o[0]) return; if (L.t) L.t += '   '; const at = L.t.length; L.t += x.o[0].t; x.o[0].m.forEach(m => L.m.push({ k: m.k, from: m.from + at, to: m.to + at })); });
            if (L.t.trim()) out.push(L); cells.forEach(x => x.pics.forEach(p => { p.out = out; p.at = out.length; }));
          } else { let b = base; cells.forEach(x => { x.pics.forEach(p => { p.out = out; p.at += b; }); out.push(...x.o); b = out.length; }); }
        });
        else if (/^(sdt|sdtContent|customXml|ins|smartTag)$/.test(c.localName || '')) body(c, out);
      });
    }
    body(kid(doc.documentElement, 'body'), lines);

    // pictures -> data URLs the page can show
    let lost = 0;
    for (const p of pics) {
      try {
        const f = 'word/' + String(rels[p.id] || '').replace(/^\/?word\//, '').replace(/^\.\//, ''), b = await z.bytes(f); if (!b) throw 0;
        const ext = f.split('.').pop().toLowerCase(), blob = new Blob([b], { type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext) }); p.blob = blob;
        const im = await createImageBitmap(blob), k = Math.min(1, 1000 / im.width), c = document.createElement('canvas'); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k);
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height); p.data = c.toDataURL('image/jpeg', 0.88);
      } catch (e) { p.blob = null; lost++; }
    }
    // lay it out as one long page
    const CW = 6, X = 50, H = 11, by = {}; pics.forEach(p => { if (p.data) (by[p.at] = by[p.at] || []).push(p); });
    let y = 100; const place = [], boxes = []; const img = i => (by[i] || []).forEach(p => { boxes.push({ x: X, top: y, w: Math.max(21, p.w), h: Math.max(21, p.h), data: p.data }); y += Math.max(21, p.h) + 6; });
    lines.forEach((l, i) => { img(i); place.push(y); y += 15; }); img(lines.length);
    const T = y + 100, page = { num: 1, width: 1e5, height: T, items: [], images: boxes.map(b => ({ x: b.x, y: T - b.top - b.h, w: b.w, h: b.h, data: b.data })), marks: [], weak: [] };
    lines.forEach((l, i) => {
      const yy = T - place[i] - H; page.items.push({ str: l.t, x: X, y: yy, w: l.t.length * CW, h: H, hard: true });
      l.m.forEach(m => { const x0 = X + m.from * CW, x1 = X + m.to * CW, hl = { t: 'hl', x0, x1, y0: yy - 0.25 * H, y1: yy + 0.85 * H }; if (m.k === 'hl') page.marks.push(hl); else if (m.k === 'ul') page.marks.push({ t: 'ul', x0, x1, y0: yy - 1, y1: yy - 1 }); else page.weak.push(hl); });
    });
    return { pages: [page], photos: pics.filter(p => p.blob).map(p => p.blob), chars: lines.reduce((a, l) => a + l.t.trim().length, 0), lost };
  }
  root.BookDocx = { read };
})(typeof self !== 'undefined' ? self : this);
