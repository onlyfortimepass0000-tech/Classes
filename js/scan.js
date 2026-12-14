/* Scanned-PDF support for the owner's uploader (runs in the browser).
   1) OCR: pages that carry no real text are rendered and read with Tesseract, then turned into
      the same "items" the normal PDF reader produces, so the book parser works unchanged.
   2) Pixel pass: for scanned pages, look at the picture around every option and decide which one
      is highlighted / underlined / ticked / circled. */
(function (root) {
  'use strict';
  var BP = root.BookParser;
  var BASE = new URL('vendor/tess/', document.baseURI).href;

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script'); s.src = src; s.onload = res; s.onerror = function () { rej(new Error('Could not load ' + src)); };
      document.head.appendChild(s);
    });
  }

  /* a page is a scan when it has (almost) no text of its own but is covered by a picture */
  function pageChars(page) { var n = 0; page.items.forEach(function (i) { n += (i.str || '').trim().length; }); return n; }
  function needsOCR(page) { return pageChars(page) < 40 && !!page.scanImg; }
  /* only treat the file as a scan when a real share of its pages are (one stray diagram page is not a scan) */
  function isScanned(pages) { var n = pages.filter(needsOCR).length; return n > 0 && n >= Math.max(1, 0.3 * pages.length); }

  function renderPage(doc, num, width) {
    return doc.getPage(num).then(function (page) {
      var vp1 = page.getViewport({ scale: 1 }), scale = Math.max(1.5, Math.min(4, width / vp1.width));
      var vp = page.getViewport({ scale: scale }), cv = document.createElement('canvas');
      cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      var ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      return page.render({ canvasContext: ctx, viewport: vp }).promise.then(function () { return { cv: cv, ctx: ctx, scale: scale, W: vp1.width, H: vp1.height }; });
    });
  }

  /* OCR sees the brightest colour channel only: highlighter turns white and coloured pen turns pale,
     while black print stays black, so the marked option is read as cleanly as the others */
  function flatten(cv) {
    var ctx = cv.getContext('2d', { willReadFrequently: true }), id = ctx.getImageData(0, 0, cv.width, cv.height), d = id.data;
    for (var i = 0; i < d.length; i += 4) {
      var r = d[i], g = d[i + 1], b = d[i + 2], mx = r > g ? r : g, mn = r < g ? r : g;
      if (b > mx) mx = b; if (b < mn) mn = b;
      var v = (mx - mn >= 50) ? 255 : (r + g + b) / 3;   // coloured ink / highlighter -> paper white
      d[i] = d[i + 1] = d[i + 2] = v;
    }
    ctx.putImageData(id, 0, 0); return cv;
  }

  /* ---------- OCR ---------- */
  var workers = null;
  function getWorkers(n, onStatus) {
    if (workers) return Promise.resolve(workers);
    return loadScript(BASE + 'tesseract.min.js').then(function () {
      var list = [];
      for (var i = 0; i < n; i++) list.push(root.Tesseract.createWorker('eng', 1, {
        workerPath: BASE + 'worker.min.js', corePath: BASE, langPath: BASE, gzip: true,
        logger: function (m) { if (onStatus && m.status === 'loading language traineddata') onStatus('Loading the reader (first time only)…'); }
      }));
      return Promise.all(list);
    }).then(function (ws) { workers = ws; return ws; });
  }

  function fixLine(t) { return t.replace(/[|]/g, 'l').replace(/\s+/g, ' ').trim(); }
  var LABEL_OK = /^[\(\[\{]\s*[a-dA-D]\s*[\)\]\}]/, ROMAN = /^[\(\[]\s*(?:i{1,3}|iv|v)\s*[\)\]]/i, QSTART = /^\s*\d{1,3}\s*[.)]\s/;

  /* OCR line -> pdf.js style item (pdf units, y up). A pen tick after the text is read as a stray
     low-confidence word: drop it from the text (the pixel pass still sees it). */
  function lineToItem(ln, scale, H) {
    var words = (ln.words || []).filter(function (w) { return w.text && w.text.trim(); });
    var hpx = ln.bbox.y1 - ln.bbox.y0;
    var strayWord = function (w, gap) { return w.text.length <= 3 && (w.confidence < 50 || (w.confidence < 80 && !/\d/.test(w.text)) || (w.confidence < 90 && gap >= 0.75 * hpx)); };
    while (words.length >= 3) {                       // pen tick after the text
      var w = words[words.length - 1], gap = w.bbox.x0 - words[words.length - 2].bbox.x1;
      if (strayWord(w, gap) || (!/[A-Za-z0-9]/.test(w.text) && w.text.length <= 4 && gap >= 0.5 * hpx)) words.pop(); else break;
    }
    while (words.length >= 2) {                       // pen tick before the label
      var f = words[0], nx = words[1];
      if (!LABEL_OK.test(f.text) && f.text.length <= 3 && f.confidence < 80 && (LABEL_OK.test(nx.text) || /^[\(\[\{@®©<]/.test(nx.text))) words.shift(); else break;
    }
    var t, b = ln.bbox;
    if (words.length) { t = words.map(function (w) { return w.text; }).join(' '); b = { x0: words[0].bbox.x0, x1: words[words.length - 1].bbox.x1, y0: ln.bbox.y0, y1: ln.bbox.y1 }; }
    else t = ln.text || '';
    t = fixLine(t); if (!t) return null;
    return { str: t, x: b.x0 / scale, y: H - (b.y1 - 0.2 * hpx) / scale, w: (b.x1 - b.x0) / scale, h: hpx * 0.8 / scale, conf: ln.confidence };
  }

  /* options are printed as 4 lines under the question, one under the other. Where OCR garbled a label
     (very common with short answers like "(a) 3"), give the lines their letters from their position. */
  function repairLabels(page) {
    var its = page.items.slice().sort(function (a, b) { return b.y - a.y; });
    var starts = []; its.forEach(function (it, i) { if (QSTART.test(it.str)) starts.push(i); });
    starts.forEach(function (si, k) {
      var q = its[si], end = k + 1 < starts.length ? starts[k + 1] : its.length, blk = its.slice(si + 1, end);
      var ind = blk.filter(function (l) { return l.x >= q.x + 8; });
      if (ind.length !== 4) return;
      if (ind.some(function (l) { return ROMAN.test(l.str); })) return;
      var good = ind.filter(function (l) { return LABEL_OK.test(l.str); }), plausible = ind.filter(function (l) { return LABEL_OK.test(l.str) || /^[\(\[\{@©®<]/.test(l.str); }).length;
      // lines whose label was swallowed by a pen circle start further right, so allow for that
      var ref = (good.length ? good : ind).map(function (l) { return l.x; }).sort(function (a, b) { return a - b; });
      var base = ref[Math.floor(ref.length / 2)];
      if (ind.some(function (l) { return l.x < base - 14 || l.x > base + 30; })) return;
      if (plausible < 2) return;
      ind.forEach(function (l, j) {
        var L = 'abcd'[j], m = /^[\(\[\{]\s*([a-dA-D])\s*[\)\]\}]/.exec(l.str);
        if (m && m[1].toLowerCase() === L) return;
        var rest;
        if (/^[\(\[\{@©®<|!]/.test(l.str)) rest = l.str.replace(/^[\(\[\{@©®<|!]\s*[^\s]?\s*[\)\]\}]?\s*/, '');
        else if (/^[a-dA-D@©®]{1,2}\s*[\)\]\}]/.test(l.str)) rest = l.str.replace(/^[a-dA-D@©®]{1,2}\s*[\)\]\}]\s*/, '');
        else rest = l.str;
        l.str = '(' + L + ') ' + (rest || '?'); l.fixed = true;
      });
    });
    page.items = its;
  }

  /* second look at weak short lines: re-read just that strip as a single line */
  function refine(w, cv, lines, scale) {
    var weak = lines.filter(function (ln) {
      var t = (ln.text || '').trim(), wpx = ln.bbox.x1 - ln.bbox.x0;
      if (!t || QSTART.test(t) || wpx > cv.width * 0.6) return false;
      return ln.confidence < 85 || !LABEL_OK.test(t);
    });
    if (!weak.length) return Promise.resolve();
    return w.setParameters({ tessedit_pageseg_mode: '7' }).then(function () {
      var i = 0;
      function one() {
        if (i >= weak.length) return Promise.resolve();
        var ln = weak[i++], pad = 8, b = ln.bbox, x0 = Math.max(0, b.x0 - pad), y0 = Math.max(0, b.y0 - pad), x1 = Math.min(cv.width, b.x1 + pad), y1 = Math.min(cv.height, b.y1 + pad);
        var c = document.createElement('canvas'); c.width = x1 - x0; c.height = y1 - y0; c.getContext('2d').drawImage(cv, x0, y0, c.width, c.height, 0, 0, c.width, c.height);
        return w.recognize(c, {}, { blocks: true }).then(function (r) {
          var d = r.data, t = (d.text || '').trim();
          if (t && d.confidence > ln.confidence) {
            var L0 = d.lines && d.lines[0], ws = L0 && L0.words;
            ln.text = t; ln.confidence = d.confidence;
            ln.words = ws ? ws.map(function (w) { return { text: w.text, confidence: w.confidence, bbox: { x0: w.bbox.x0 + x0, x1: w.bbox.x1 + x0, y0: w.bbox.y0 + y0, y1: w.bbox.y1 + y0 } }; }) : null;
          }
        }).then(one);
      }
      return one();
    }).then(function () { return w.setParameters({ tessedit_pageseg_mode: '3' }); });
  }

  /* reads every page that has no text; returns the numbers of the pages it read */
  function ocrPages(doc, pages, progress) {
    var todo = isScanned(pages) ? pages.filter(needsOCR) : [];
    if (!todo.length) return Promise.resolve([]);
    var nW = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1, todo.length));
    var done = 0, next = 0;
    if (progress) progress('Starting the reader…', 0, todo.length);
    return getWorkers(nW, function (m) { if (progress) progress(m, done, todo.length); }).then(function (ws) {
      function run(w) {
        if (next >= todo.length) return Promise.resolve();
        var pg = todo[next++];
        return renderPage(doc, pg.num, 2100).then(function (r) {
          return w.recognize(flatten(r.cv), {}, { blocks: true }).then(function (res) {
            var lines = res.data.lines || [];
            if (!lines.length && res.data.blocks) res.data.blocks.forEach(function (b) { (b.paragraphs || []).forEach(function (p) { (p.lines || []).forEach(function (l) { lines.push(l); }); }); });
            return refine(w, r.cv, lines, r.scale).then(function () {
              pg.items = lines.map(function (l) { return lineToItem(l, r.scale, r.H); }).filter(Boolean);
              pg.ocr = true; pg.imgScale = r.scale; repairLabels(pg);
              r.cv.width = r.cv.height = 0;
              done++; if (progress) progress('Reading scanned page ' + done + ' of ' + todo.length + '…', done, todo.length);
            });
          });
        }).then(function () { return run(w); });
      }
      return Promise.all(ws.map(run));
    }).then(function () { return todo.map(function (p) { return p.num; }); });
  }

  /* ---------- pixel pass ---------- */
  function bgOf(d) {
    // median colour of a sample of pixels = paper colour
    var r = [], g = [], b = [], n = d.length / 4, step = Math.max(1, Math.floor(n / 4000));
    for (var i = 0; i < n; i += step) { r.push(d[i * 4]); g.push(d[i * 4 + 1]); b.push(d[i * 4 + 2]); }
    var med = function (a) { a.sort(function (x, y) { return x - y; }); return a[Math.floor(a.length / 2)]; };
    return [med(r), med(g), med(b)];
  }

  function analysePage(r, items) {
    var W = r.cv.width, Hh = r.cv.height, id = r.ctx.getImageData(0, 0, W, Hh), d = id.data, bg = bgOf(d), s = r.scale, PH = r.H;
    var inkMap = new Uint8Array(W * Hh), colMap = new Uint8Array(W * Hh), chrMap = new Uint8Array(W * Hh), nChroma = 0, bgL = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
    for (var i = 0; i < d.length; i += 4 * 7) { var rg = Math.abs(d[i] - d[i + 1]), gb = Math.abs(d[i + 1] - d[i + 2]); if (rg > 8 || gb > 8) nChroma++; }
    var grayPage = nChroma / (W * Hh / 7) < 0.003;   // a true black-and-white scan: a highlighter shows up as a light grey tone
    for (var i = 0, p = 0; i < d.length; i += 4, p++) {
      var R = d[i], G = d[i + 1], B = d[i + 2], lum = 0.299 * R + 0.587 * G + 0.114 * B;
      var dr = R - bg[0], dg = G - bg[1], db = B - bg[2], range = Math.max(dr, dg, db) - Math.min(dr, dg, db);
      var coloured = range >= 45;
      colMap[p] = grayPage ? ((lum >= 125 && lum <= bgL * 0.93 && lum >= bgL * 0.55) ? 1 : 0) : (coloured && lum >= 140 ? 1 : 0);   // highlighter
      inkMap[p] = (lum < 125 || (coloured && lum < 190)) ? 1 : 0; // dark or pen-coloured
      chrMap[p] = (coloured && lum < 190) ? 1 : 0;
    }
    function cnt(map, x0, y0, x1, y1) {
      x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0)); x1 = Math.min(W, Math.round(x1)); y1 = Math.min(Hh, Math.round(y1));
      if (x1 <= x0 || y1 <= y0) return 0;
      var c = 0; for (var y = y0; y < y1; y++) { var o = y * W; for (var x = x0; x < x1; x++) c += map[o + x]; }
      return c;
    }
    function frac(map, x0, y0, x1, y1) {
      x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0)); x1 = Math.min(W, Math.round(x1)); y1 = Math.min(Hh, Math.round(y1));
      if (x1 <= x0 || y1 <= y0) return 0;
      var c = 0; for (var y = y0; y < y1; y++) { var o = y * W; for (var x = x0; x < x1; x++) c += map[o + x]; }
      return c / ((x1 - x0) * (y1 - y0));
    }
    function colCover(map, x0, y0, x1, y1) {
      x0 = Math.max(0, Math.round(x0)); y0 = Math.max(0, Math.round(y0)); x1 = Math.min(W, Math.round(x1)); y1 = Math.min(Hh, Math.round(y1));
      if (x1 <= x0 || y1 <= y0) return 0;
      var c = 0; for (var x = x0; x < x1; x++) { for (var y = y0; y < y1; y++) if (map[y * W + x]) { c++; break; } }
      return c / (x1 - x0);
    }
    return {
      options: function (segs, nextTop) {
        // segs: [{x, endX, y, h}] in pdf units for one option (one per text line)
        var hl = 0, hlN = 0, ul = 0, ink = 0, lab = 0, first = segs[0];
        segs.forEach(function (g) {
          var h = Math.max(g.h, 5), base = (PH - g.y) * s, hp = h * s, x0 = g.x * s, x1 = g.endX * s;
          var bx0 = x0 - 0.2 * hp, bx1 = x1 + 0.2 * hp, top = base - 0.95 * hp, bot = base + 0.3 * hp, area = (bx1 - bx0) * (bot - top);
          hl += frac(colMap, bx0, top, bx1, bot) * area; hlN += area;
          var nt = nextTop ? nextTop(g) : null, lo = base + 0.1 * hp, hi = base + 1.2 * hp;
          if (nt !== null && nt - 2 < hi) hi = Math.max(lo + 0.35 * hp, nt - 2);
          ul = Math.max(ul, colCover(inkMap, x0, lo, x1, hi));
        });
        var h0 = Math.max(first.h, 5), b0 = (PH - first.y) * s, hp0 = h0 * s, xl = first.x * s, xr = Math.max.apply(null, segs.map(function (g) { return g.endX; })) * s;
        // margin marks: left of the label and right of the text, a little taller than the line
        var L = cnt(inkMap, xl - 4.5 * hp0, b0 - 1.2 * hp0, xl - 0.3 * hp0, b0 + 0.5 * hp0) / (hp0 * hp0);
        var Rr = cnt(inkMap, xr + 0.6 * hp0, b0 - 1.2 * hp0, xr + 8 * hp0, b0 + 0.5 * hp0) / (hp0 * hp0);
        ink = Math.max(L, Rr);
        // ring around the label "(b)" : strips above, below and to its left (the text itself starts to its right)
        var lx0 = xl - 0.3 * hp0, lx1 = xl + 2.2 * hp0;
        var top1 = frac(inkMap, lx0, b0 - 1.6 * hp0, lx1, b0 - 0.95 * hp0), bot1 = frac(inkMap, lx0, b0 + 0.25 * hp0, lx1, b0 + 0.8 * hp0), lf = frac(inkMap, xl - 1.2 * hp0, b0 - 1.0 * hp0, xl - 0.1 * hp0, b0 + 0.3 * hp0);
        lab = (top1 + bot1 + lf) / 3;
        // coloured TEXT (e.g. the right answer printed in red): share of the ink inside the option's text that is coloured
        var ci = 0, cc = 0;
        segs.forEach(function (g) {
          var hp = Math.max(g.h, 5) * s, base = (PH - g.y) * s, a = g.x * s, z = g.endX * s;
          ci += cnt(inkMap, a, base - 0.85 * hp, z, base + 0.25 * hp); cc += cnt(chrMap, a, base - 0.85 * hp, z, base + 0.25 * hp);
        });
        return { hl: hlN ? hl / hlN : 0, ul: ul, ink: ink, lab: lab, col: ci >= 25 ? cc / ci : 0 };
      }
    };
  }

  /* looks at the scanned pictures around every option of every MCQ and records what it sees */
  function pixelPass(doc, res, scanNums, progress, pages, only) {
    var set = {}; scanNums.forEach(function (n) { set[n] = 1; });
    var byPage = {};
    res.questions.forEach(function (q) {
      if (q.kind !== 'mcq' || !q._geo || (only && !only(q))) return;
      Object.keys(q._geo).forEach(function (k) { q._geo[k].forEach(function (g) { if (set[g.page]) (byPage[g.page] = byPage[g.page] || []).push(q); }); });
    });
    var nums = Object.keys(byPage).map(Number).sort(function (a, b) { return a - b; }), i = 0;
    function step() {
      if (i >= nums.length) return Promise.resolve();
      var pn = nums[i++];
      if (progress) progress('Looking for marked answers, page ' + i + ' of ' + nums.length + '…', i, nums.length);
      return renderPage(doc, pn, 2100).then(function (r) {
        var A = analysePage(r, null), seen = {}, pg = (pages || []).filter(function (x) { return x.num === pn; })[0];
        var nextTop = function (g) {
          if (!pg) return null; var best = null;
          pg.items.forEach(function (it) { if (it.y < g.y - 2 && (!best || it.y > best.y)) best = it; });
          return best ? (r.H - (best.y + 0.9 * best.h)) * r.scale : null;
        };
        byPage[pn].forEach(function (q) {
          if (seen[q.num + ':' + q.kind]) return; seen[q.num + ':' + q.kind] = 1;
          q._pix = q._pix || {};
          Object.keys(q._geo).forEach(function (k) {
            var segs = q._geo[k].filter(function (g) { return g.page === pn; });
            if (segs.length) q._pix[k] = A.options(segs, nextTop);
          });
        });
        r.cv.width = r.cv.height = 0;
      }).then(step);
    }
    return step();
  }

  root.BookScan = { needsOCR: needsOCR, isScanned: isScanned, ocrPages: ocrPages, pixelPass: pixelPass };
})(window);
