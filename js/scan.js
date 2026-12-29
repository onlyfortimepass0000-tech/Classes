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
  function needsOCR(page) { return pageChars(page) < 40 && !!(page.scanImg || page.pic); }
  /* only treat the file as a scan when a real share of its pages are (one stray diagram page is not a scan) */
  function isScanned(pages) { var n = pages.filter(needsOCR).length; return n > 0 && n >= Math.max(1, 0.3 * pages.length); }

  function renderPage(doc, num, width, textless) {
    return doc.getPage(num).then(function (page) {
      var vp1 = page.getViewport({ scale: 1 }), scale = Math.max(0.25, Math.min(6, Math.min(width / vp1.width, 3600 / vp1.height)));
      var vp = page.getViewport({ scale: scale }), cv = document.createElement('canvas');
      cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      var ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      var proto = CanvasRenderingContext2D.prototype, ft = proto.fillText, st = proto.strokeText, back = function () { proto.fillText = ft; proto.strokeText = st; };
      if (textless) proto.fillText = proto.strokeText = function () {};
      return page.render({ canvasContext: ctx, viewport: vp }).promise.then(back, function (e) { back(); throw e; }).then(function () { return { cv: cv, ctx: ctx, scale: scale, W: vp1.width, H: vp1.height }; });
    });
  }

  /* ---------- page preparation ----------
     Evens out the paper (shadows, yellow paper), straightens a tilted page, then separates pen / pencil /
     highlighter from print. Gives a clean picture for OCR and the list of hand-made marks. */
  function skewOf(cv) {
    var w = 700, h = Math.round(cv.height * w / cv.width), c = document.createElement('canvas'); c.width = w; c.height = h;
    var x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(cv, 0, 0, w, h);
    var d = x.getImageData(0, 0, w, h).data, pts = [], hist = new Uint32Array(256), i, n = w * h;
    for (i = 0; i < n; i++) hist[(d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3 | 0]++;
    var acc = 0, med = 0; for (i = 0; i < 256; i++) { acc += hist[i]; if (acc > n / 2) { med = i; break; } }
    for (i = 0; i < n; i++) if ((d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3 < med * 0.62) pts.push(i % w, (i / w) | 0);
    if (pts.length < 800 || pts.length > n * 0.6) return 0;
    var step = Math.max(1, Math.floor(pts.length / 2 / 40000)) * 2;
    function score(a) {
      var t = Math.tan(a), b = new Float64Array(h + 200), k, y, sum = 0;
      for (k = 0; k < pts.length; k += step) { y = Math.round(pts[k + 1] - pts[k] * t + 60); if (y >= 0 && y < b.length) b[y]++; }
      for (k = 1; k < b.length; k++) sum += (b[k] - b[k - 1]) * (b[k] - b[k - 1]);
      return sum;
    }
    var best = 0, bs = score(0) * 1.03, a, v, D = Math.PI / 180;
    for (a = -4; a <= 4; a += 0.25) { v = score(a * D); if (v > bs) { bs = v; best = a; } }
    var c0 = best; for (a = c0 - 0.2; a <= c0 + 0.21; a += 0.05) { v = score(a * D); if (v > bs) { bs = v; best = a; } }
    return Math.abs(best) < 0.12 ? 0 : best * D;
  }
  function rotate(r, ang) {
    var c = document.createElement('canvas'), W = r.cv.width, H = r.cv.height; c.width = W; c.height = H;
    var x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
    x.imageSmoothingQuality = 'high'; x.translate(W / 2, H / 2); x.rotate(-ang); x.drawImage(r.cv, -W / 2, -H / 2);
    r.cv.width = r.cv.height = 0; r.cv = c; r.ctx = x;
  }
  // divides every pixel by the local paper colour
  function normalise(d, W, H) {
    var C = 8, cw = Math.ceil(W / C), ch = Math.ceil(H / C), cell = new Float32Array(cw * ch * 4), x, y, i, k;
    for (var cy = 0; cy < ch; cy++) for (var cx = 0; cx < cw; cx++) {
      var mx = 0, sr = 0, sg = 0, sb = 0, n = 0, y1 = Math.min(H, (cy + 1) * C), x1 = Math.min(W, (cx + 1) * C);
      for (y = cy * C; y < y1; y++) for (x = cx * C; x < x1; x++) { i = (y * W + x) * 4; k = d[i] + d[i + 1] + d[i + 2]; if (k > mx) mx = k; }
      for (y = cy * C; y < y1; y++) for (x = cx * C; x < x1; x++) { i = (y * W + x) * 4; if (d[i] + d[i + 1] + d[i + 2] >= mx - 90) { sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++; } }
      k = (cy * cw + cx) * 4; cell[k] = sr / n; cell[k + 1] = sg / n; cell[k + 2] = sb / n; cell[k + 3] = (sr + sg + sb) / n;
    }
    // the desk around a photographed sheet: walk in from every edge; where a clear jump to brighter paper comes soon, everything before it is desk
    var out = new Uint8Array(cw * ch), nOut = 0;
    function side(lines, len, at) {
      var max = Math.floor(len * 0.14), hit = 0, ends = [], n, t, u, L;
      for (n = 0; n < lines; n++) {
        L = function (t) { return cell[at(n, t) * 4 + 3]; }; var e = -1, t0 = 0;
        while (t0 < len * 0.05 && L(t0) > 247) t0++;                       // white corner left by straightening
        for (t = t0; t < max; t++) { var b = Math.min(L(t + 2), L(t + 3), L(t + 4)); if (b > 1.2 * L(t)) { for (u = t0; u <= t && L(u) < 0.87 * b; u++); if (u > t) e = t + 1; } }
        ends.push(e); if (e >= 0) hit++;
      }
      if (hit < 0.45 * lines) return;                                      // a desk runs along a whole side
      var ok = ends.filter(function (e) { return e >= 0; }).sort(function (a, b) { return a - b; }), mid = ok[ok.length >> 1];
      for (n = 0; n < lines; n++) { e = ends[n] >= 0 ? ends[n] : -1; if (e < 0) { var near = ends.slice(Math.max(0, n - 12), n + 13).filter(function (v) { return v >= 0; }); e = near.length ? Math.min.apply(null, near) : n < lines * 0.1 || n > lines * 0.9 ? Math.min(mid, 3) : -1; } for (t = 0; t <= e; t++) if (!out[at(n, t)]) { out[at(n, t)] = 1; nOut++; } }
    }
    side(ch, cw, function (n, t) { return n * cw + t; }); side(ch, cw, function (n, t) { return n * cw + cw - 1 - t; });
    side(cw, ch, function (n, t) { return t * cw + n; }); side(cw, ch, function (n, t) { return (ch - 1 - t) * cw + n; });
    if (nOut) for (k = 0; k < cw * ch; k++) if (out[k]) {
      cx = k % cw; cy = (k / cw) | 0;
      for (y = Math.max(0, (cy - 1) * C); y < Math.min(H, (cy + 2) * C); y++) for (x = Math.max(0, (cx - 1) * C); x < Math.min(W, (cx + 2) * C); x++) { i = (y * W + x) * 4; d[i] = d[i + 1] = d[i + 2] = 255; }
      cell[k * 4] = cell[k * 4 + 1] = cell[k * 4 + 2] = cell[k * 4 + 3] = 0;
    }
    var B = 14, bw = Math.max(1, Math.round(cw / B)), bh = Math.max(1, Math.round(ch / B)), g = new Float32Array(bw * bh * 3), all = [];
    for (var by = 0; by < bh; by++) for (var bx = 0; bx < bw; bx++) {
      var L = []; for (y = Math.floor(by * ch / bh); y < (by + 1) * ch / bh && y < ch; y++) for (x = Math.floor(bx * cw / bw); x < (bx + 1) * cw / bw && x < cw; x++) L.push((y * cw + x) * 4);
      L.sort(function (a, b) { return cell[b + 3] - cell[a + 3]; }); L = L.slice(Math.floor(L.length * 0.08), Math.max(1, Math.ceil(L.length * 0.38)));
      var o = (by * bw + bx) * 3; L.forEach(function (q) { g[o] += cell[q] / L.length; g[o + 1] += cell[q + 1] / L.length; g[o + 2] += cell[q + 2] / L.length; }); all.push(g[o] + g[o + 1] + g[o + 2]);
    }
    all.sort(function (a, b) { return a - b; }); var mid = all[all.length >> 1];
    var gm = [0, 0, 0], gn = 0; for (i = 0; i < bw * bh; i++) { k = g[i * 3] + g[i * 3 + 1] + g[i * 3 + 2]; if (k >= mid * 0.95) { gm[0] += g[i * 3]; gm[1] += g[i * 3 + 1]; gm[2] += g[i * 3 + 2]; gn++; } }
    for (i = 0; i < bw * bh; i++) { k = g[i * 3] + g[i * 3 + 1] + g[i * 3 + 2]; if (k < mid * 0.5) for (x = 0; x < 3; x++) g[i * 3 + x] = gm[x] / gn; }   // a picture, not paper
    for (y = 0; y < H; y++) {
      var fy = Math.max(0, Math.min(bh - 1, (y + 0.5) / H * bh - 0.5)), y0 = Math.floor(fy), yb = Math.min(bh - 1, y0 + 1), ty = fy - y0;
      for (x = 0; x < W; x++) {
        var fx = Math.max(0, Math.min(bw - 1, (x + 0.5) / W * bw - 0.5)), x0 = Math.floor(fx), xb = Math.min(bw - 1, x0 + 1), tx = fx - x0;
        i = (y * W + x) * 4;
        for (k = 0; k < 3; k++) {
          var v = (g[(y0 * bw + x0) * 3 + k] * (1 - tx) + g[(y0 * bw + xb) * 3 + k] * tx) * (1 - ty) + (g[(yb * bw + x0) * 3 + k] * (1 - tx) + g[(yb * bw + xb) * 3 + k] * tx) * ty;
          d[i + k] = Math.min(255, d[i + k] / v * 250);
        }
      }
    }
  }
  // connected components of map (values === 1); lab gets the component number
  function comps(map, W, H, gap) {
    var lab = new Int32Array(W * H), out = [null], st = new Int32Array(W * H), n = 0, r = gap || 1;
    for (var s = 0; s < map.length; s++) {
      if (!map[s] || lab[s]) continue;
      n++; var sp = 0, c = { id: n, x0: W, y0: H, x1: 0, y1: 0, n: 0 }; st[sp++] = s; lab[s] = n;
      while (sp) {
        var p = st[--sp], x = p % W, y = (p / W) | 0; c.n++;
        if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
        for (var yy = Math.max(0, y - r); yy <= y + r && yy < H; yy++) for (var xx = Math.max(0, x - r); xx <= x + r && xx < W; xx++) { var q = yy * W + xx; if (map[q] && !lab[q]) { lab[q] = n; st[sp++] = q; } }
      }
      c.w = c.x1 - c.x0 + 1; c.h = c.y1 - c.y0 + 1; out.push(c);
    }
    return { lab: lab, list: out };
  }
  // what does a stroke look like: ring / under / tick (anything else made by hand)
  function shapeOf(c, lab, W, em) {
    var cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2, rx = c.w / 2, ry = c.h / 2, sec = new Uint8Array(24), x, y, inside = 0, cols = 0, thick = 0;
    var ylow = new Int32Array(c.w).fill(-1);
    for (y = c.y0; y <= c.y1; y++) for (x = c.x0; x <= c.x1; x++) if (lab[y * W + x] === c.id) {
      var u = (x - cx) / rx, v = (y - cy) / ry, rho = Math.sqrt(u * u + v * v);
      if (rho > 0.72) sec[Math.min(23, Math.floor((Math.atan2(v, u) / Math.PI + 1) * 12))] = 1; else inside++;
      if (y > ylow[x - c.x0]) ylow[x - c.x0] = y;
    }
    var cov = 0; for (x = 0; x < 24; x++) cov += sec[x];
    c.cov = cov / 24;
    // underline: the lowest ink of nearly every column sits in one thin, almost straight band
    var ys = Array.from(ylow).filter(function (q) { return q >= 0; }).sort(function (a, b) { return a - b; }), m = ys[ys.length >> 1], good = 0;
    for (x = 0; x < c.w; x++) if (ylow[x] >= 0 && Math.abs(ylow[x] - m) <= Math.max(3, 0.16 * em, 0.02 * c.w)) good++;
    c.under = good / c.w; c.uy = m;
    if (c.w >= 0.55 * em && c.h <= Math.min(0.55, 0.2 + 0.35 * c.w / em) * em && c.w >= 2.2 * c.h && good / c.w >= 0.7) return 'under';
    if (c.w >= 1.3 * em && good / c.w >= 0.88 && m >= c.y1 - 0.4 * em && c.n / c.w >= 2 && c.h <= 1.5 * em && !(c.cov >= 0.95 && topBand(c, lab, W, em) >= 0.75)) return 'under';
    if (c.cov >= 0.79 && c.h >= 0.75 * em && c.w >= 0.75 * em && inside / c.n < 0.62) return 'ring';
    return 'tick';
  }
  function topBand(c, lab, W, em) {
    var g = 0; for (var x = c.x0; x <= c.x1; x++) for (var y = c.y0; y <= Math.min(c.y1, c.y0 + 0.4 * em); y++) if (lab[y * W + x] === c.id) { g++; break; }
    return g / c.w;
  }

  function prepare(r, opt) {
    opt = opt || {};
    if (!opt.textless) { var ang = skewOf(r.cv); if (ang) { rotate(r, ang); r.ang = ang; } }
    var W = r.cv.width, H = r.cv.height, id = r.ctx.getImageData(0, 0, W, H), d = id.data, N = W * H, i, p, x, y;
    if (!opt.textless) normalise(d, W, H);
    var lum = new Uint8Array(N), chr = new Uint8Array(N), nCol = 0;
    for (i = 0, p = 0; p < N; i += 4, p++) {
      var R = d[i], G = d[i + 1], B = d[i + 2]; lum[p] = 0.299 * R + 0.587 * G + 0.114 * B;
      var c = Math.max(R, G, B) - Math.min(R, G, B); chr[p] = c; if (c > 34) nCol++;
    }
    var gray = nCol < N * 0.0004, CT = 38;
    if (!opt.textless) { r.raw = document.createElement('canvas'); r.raw.width = W; r.raw.height = H; r.raw.getContext('2d', { willReadFrequently: true }).putImageData(id, 0, 0); }
    // typical letter height -> size of the print on this page
    var dark = new Uint8Array(N); for (p = 0; p < N; p++) dark[p] = lum[p] < 150 && (gray || chr[p] < CT) ? 1 : 0;
    var em = opt.em || 0, D0 = null;
    if (!em) {
      D0 = comps(dark, W, H); var hs = []; D0.list.forEach(function (k) { if (k && k.h >= 9 && k.h <= 90 && k.w <= 150 && k.n >= 20) hs.push(k.h); });
      hs.sort(function (a, b) { return a - b; }); var xh = hs.length ? hs[hs.length >> 1] : 20; em = Math.max(18, Math.min(110, xh * 1.95));
    }
    var marks = [], add = function (k, t, pen) { marks.push({ t: t, pen: pen, x0: k.x0, y0: k.y0, x1: k.x1 + 1, y1: k.y1 + 1, uy: k.uy, n: k.n }); };
    var okSize = function (k) { return Math.max(k.w, k.h) >= 0.33 * em && k.w <= 22 * em && k.h <= 4.5 * em; };
    var white = function (q) { d[q * 4] = d[q * 4 + 1] = d[q * 4 + 2] = 255; };

    // 0. highlighter: average tone of small cells, letters left out
    var C = 6, cw = Math.ceil(W / C), ch = Math.ceil(H / C), hlc = new Uint8Array(cw * ch);
    for (var cy2 = 0; cy2 < ch; cy2++) for (var cx2 = 0; cx2 < cw; cx2++) {
      var sr = 0, sg = 0, sb = 0, n2 = 0, top = 0, ye = Math.min(H, cy2 * C + C), xe = Math.min(W, cx2 * C + C);
      for (y = cy2 * C; y < ye; y++) for (x = cx2 * C; x < xe; x++) { q = y * W + x; if (lum[q] > top) top = lum[q]; }
      if (top >= 135) for (y = cy2 * C; y < ye; y++) for (x = cx2 * C; x < xe; x++) { q = y * W + x; if (lum[q] < top - 14) continue; sr += d[q * 4]; sg += d[q * 4 + 1]; sb += d[q * 4 + 2]; n2++; }
      if (!n2) { q = Math.min(H - 1, cy2 * C + 3) * W + Math.min(W - 1, cx2 * C + 3); hlc[cy2 * cw + cx2] = chr[q] >= 45 ? 0 : 2; continue; }
      sr /= n2; sg /= n2; sb /= n2; var l2 = 0.299 * sr + 0.587 * sg + 0.114 * sb, c2 = Math.max(sr, sg, sb) - Math.min(sr, sg, sb);
      hlc[cy2 * cw + cx2] = (c2 >= 20 && l2 > 120) || (l2 < 237 && l2 > 130) ? 1 : 0;
    }
    // a highlighter covers an area: single cells are only the soft edge of a pen stroke
    var hraw = hlc.slice(), inHl = new Uint8Array(cw * ch);
    for (cy2 = 0; cy2 < ch; cy2++) for (cx2 = 0; cx2 < cw; cx2++) {
      q = cy2 * cw + cx2; if (!hraw[q]) continue; var on = 0, tx1 = 0;
      for (var a4 = -1; a4 <= 1; a4++) for (var b4 = -1; b4 <= 1; b4++) { var v4 = cy2 + a4 < 0 || cy2 + a4 >= ch || cx2 + b4 < 0 || cx2 + b4 >= cw ? 0 : hraw[q + a4 * cw + b4]; if (v4 === 1) on++; else if (v4 === 2) tx1++; }
      if (on + tx1 >= 7 && on >= 3) { if (hraw[q] === 1) hlc[q] = 1; inHl[q] = 1; } else if (hraw[q] === 1) hlc[q] = 0;
    }
    // a watermark or a coloured drawing is tall and ragged, a highlighter stroke is a filled band
    var hm = new Uint8Array(cw * ch); for (q = 0; q < cw * ch; q++) hm[q] = inHl[q] ? 1 : 0;
    var HK = comps(hm, cw, ch), drop = {}; HK.list.forEach(function (k) { if (k && k.h * C > 1.9 * em && k.n / (k.w * k.h) < 0.72) drop[k.id] = 1; });
    for (q = 0; q < cw * ch; q++) if (hm[q] && drop[HK.lab[q]]) { if (hlc[q] === 1) hlc[q] = 0; inHl[q] = 2; }
    for (cy2 = 1; cy2 < ch - 1; cy2++) for (cx2 = 1; cx2 < cw - 1; cx2++) { q = cy2 * cw + cx2; if (hraw[q] && !inHl[q] && (inHl[q - 1] === 1 || inHl[q + 1] === 1 || inHl[q - cw] === 1 || inHl[q + cw] === 1)) inHl[q] = 2; }
    var hue = function (p) { return inHl[((p / W / C) | 0) * cw + (((p % W) / C) | 0)]; };

    // 1. coloured pen
    var col = new Uint8Array(N), colText = new Uint8Array(N);
    if (!gray && !opt.textless) for (p = 0; p < N; p++) if (chr[p] >= CT && lum[p] < 178 && !hue(p)) col[p] = 1;
    if (!gray && !opt.textless) {
      // print can be coloured too (navy text, a green answer): letters of one colour standing in a row are not a pen
      var any = new Uint8Array(N); for (p = 0; p < N; p++) any[p] = lum[p] < 165 && !hue(p) ? 1 : 0;
      var K = comps(any, W, H), txt = {};
      K.list.forEach(function (k) { if (k) k.r = k.g = k.b = k.c = k.cc = 0; });
      for (p = 0; p < N; p++) if (any[p]) { var kk = K.list[K.lab[p]]; kk.r += d[p * 4]; kk.g += d[p * 4 + 1]; kk.b += d[p * 4 + 2]; if (chr[p] >= 25) kk.c++; if (chr[p] >= CT) kk.cc++; }
      var gl = K.list.filter(function (k) { return k && k.h >= 0.25 * em && k.h <= 1.2 * em && k.w <= 1.7 * em && k.n >= 10 && k.c >= 0.6 * k.n; });
      var wide = K.list.filter(function (k) { return k && k.h >= 0.1 * em && k.h <= 1.35 * em && k.c >= 0.5 * k.n && gl.indexOf(k) < 0; });
      gl.forEach(function (k) { k.r /= k.n; k.g /= k.n; k.b /= k.n; }); gl.sort(function (a, b) { return a.x0 - b.x0; });
      gl.forEach(function (a, ia) {
        var n = 0, b, t; [-1, 1].forEach(function (st) { for (t = ia + st; t >= 0 && t < gl.length && Math.abs(gl[t].x0 - a.x0) < 2.6 * em; t += st) { b = gl[t]; if (Math.abs((a.y0 + a.y1) - (b.y0 + b.y1)) < 0.9 * em && Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) < 75) n++; } });
        if (n >= 2) { var blk = 0; K.list.forEach(function (b) { if (b && b.c < 0.6 * b.n && b.h >= 0.25 * em && b.h <= 1.2 * em && b.n >= 10 && Math.abs(b.x0 - a.x0) < 2.6 * em && Math.abs((a.y0 + a.y1) - (b.y0 + b.y1)) < 0.9 * em) blk++; }); if (n >= blk) txt[a.id] = 1; }
      });
      // the colours this page is printed in: letters joined to each other, dots and fragments follow
      var pal = []; gl.forEach(function (a) { if (!txt[a.id]) return; var c = pal.filter(function (q) { return Math.abs(q.r - a.r) + Math.abs(q.g - a.g) + Math.abs(q.b - a.b) < 55; })[0]; if (c) c.n++; else pal.push({ r: a.r, g: a.g, b: a.b, n: 1 }); });
      pal = pal.filter(function (c) { return c.n >= 12; });
      if (pal.length) gl.concat(wide).forEach(function (a) {
        if (txt[a.id]) return; if (gl.indexOf(a) < 0) { a.r /= a.n; a.g /= a.n; a.b /= a.n; }
        if (!pal.some(function (q) { return Math.abs(q.r - a.r) + Math.abs(q.g - a.g) + Math.abs(q.b - a.b) < 75; })) return;
        if (gl.some(function (b) { return txt[b.id] && b.x0 < a.x1 + 0.6 * em && b.x1 > a.x0 - 0.6 * em && b.y0 < a.y1 + 0.2 * em && b.y1 > a.y0 - 0.2 * em; })) a.f = 1;
      });
      gl.concat(wide).forEach(function (a) { if (a.f) txt[a.id] = 1; });
      K.list.forEach(function (a) { if (a && !txt[a.id] && a.cc && a.cc < 0.4 * a.n && a.h <= 1.1 * em) txt[a.id] = 2; });    // dark print with a tint from the camera or JPEG
      for (p = 0; p < N; p++) if (any[p] && txt[K.lab[p]]) { if (txt[K.lab[p]] === 1) colText[p] = 1; col[p] = 0; } else if (col[p] && !any[p]) { x = p % W; if ((p > 1 && txt[K.lab[p - 2]]) || (p < N - 2 && txt[K.lab[p + 2]]) || (p >= 2 * W && txt[K.lab[p - 2 * W]]) || (p < N - 2 * W && txt[K.lab[p + 2 * W]])) col[p] = 0; }
      var K2 = comps(col, W, H, 3);
      K2.list.forEach(function (k) { if (k && okSize(k) && k.n >= 0.02 * em * em) add(k, shapeOf(k, K2.lab, W, em), 'colour'); });
      for (p = 0; p < N; p++) if (col[p]) { x = p % W; y = (p / W) | 0; for (var yy = Math.max(0, y - 3); yy <= y + 3 && yy < H; yy++) for (var xx = Math.max(0, x - 3); xx <= x + 3 && xx < W; xx++) { var q = yy * W + xx; if (col[q] || (lum[q] > 95 && chr[q] >= 10)) white(q); } }
    }
    // 2. pencil: clearly lighter than print and not just the soft edge of a letter
    var seed = 0, isP = new Uint8Array(N), hist = new Uint32Array(256), tot = 0;
    if (!opt.textless) {
      for (p = 0; p < N; p++) if (dark[p] && !col[p]) { hist[lum[p]]++; tot++; }
      var acc = 0; for (i = 0; i < 256; i++) { acc += hist[i]; if (acc > tot * 0.22) { seed = i; break; } }
      seed = Math.min(100, seed + 42);
      var near = new Uint8Array(N), rad = Math.max(2, Math.round(em * 0.07));
      for (p = 0; p < N; p++) if (lum[p] <= seed && !col[p]) { x = p % W; y = (p / W) | 0; for (var y2 = Math.max(0, y - rad); y2 <= y + rad && y2 < H; y2++) { var o = y2 * W; for (var x2 = Math.max(0, x - rad); x2 <= x + rad && x2 < W; x2++) near[o + x2] = 1; } }
      for (p = 0; p < N; p++) if (!near[p] && lum[p] < 200 && !hue(p) && !col[p] && !colText[p] && (gray || chr[p] < CT)) isP[p] = 1;
      var P = comps(isP, W, H, 2), keep = {};
      P.list.forEach(function (k) {
        if (!k || Math.max(k.w, k.h) < 0.55 * em || !okSize(k) || k.n < 0.02 * em * em) return;
        if (k.n / (k.w * k.h) > 0.5 && k.h > 0.3 * em) return;
        if (Math.max(k.w, k.h) < 0.6 * em && k.h < 0.2 * em) return;       // "_" or a dash
        // a grey patch, not a line
        keep[k.id] = 1;
      });
      // pieces of one pencil line cut by print belong together
      var isP2 = new Uint8Array(N); for (p = 0; p < N; p++) if (isP[p] && keep[P.lab[p]]) isP2[p] = 1;
      var PP = comps(isP2, W, H, Math.max(4, Math.round(0.26 * em)));
      PP.list.forEach(function (k) { if (k && okSize(k)) { var dk = 0; for (var y3 = k.y0; y3 <= k.y1; y3++) for (var x3 = k.x0; x3 <= k.x1; x3++) { var q3 = y3 * W + x3; if (PP.lab[q3] === k.id && lum[q3] < 175) dk++; } if (dk >= 0.012 * em * em) add(k, shapeOf(k, PP.lab, W, em), 'pencil'); else k.skip = 1; } });
      for (p = 0; p < N; p++) if (isP2[p]) { x = p % W; y = (p / W) | 0; for (var y4 = Math.max(0, y - 2); y4 <= y + 2 && y4 < H; y4++) for (var x4 = Math.max(0, x - 2); x4 <= x + 2 && x4 < W; x4++) if (lum[y4 * W + x4] > seed + 10) white(y4 * W + x4); }
    }
    // 3. black pen: strokes that are too tall, too long or too round to be letters
    var ink = new Uint8Array(N);
    for (p = 0; p < N; p++) ink[p] = opt.textless ? (lum[p] < 205 && hue(p) !== 1 ? 1 : 0) : (lum[p] < 150 && !col[p] && !isP[p] && (gray || chr[p] < CT || colText[p] || hue(p)) ? 1 : 0);
    var K3 = comps(ink, W, H, opt.textless ? 2 : 1), small = [];
    K3.list.forEach(function (k) {
      if (!k || k.n < 0.012 * em * em) return;
      // the lines of a table: take them out, so the letters in the cells can be read
      if (!opt.textless && k.w > 5 * em && k.h > 1.3 * em && k.n / (k.w * k.h) < 0.3) {
        var full = 0, rn; for (y = k.y0; y <= k.y1; y++) { rn = 0; for (x = k.x0; x <= k.x1; x += 2) if (K3.lab[y * W + x] === k.id || (y > 0 && K3.lab[(y - 1) * W + x] === k.id) || (y > 1 && K3.lab[(y - 2) * W + x] === k.id)) rn++; if (rn >= 0.42 * k.w) full++; }
        var cx0 = 0, cols2 = 0; for (x = k.x0; x <= k.x1; x++) { rn = 0; for (y = k.y0; y <= k.y1; y += 2) if (K3.lab[y * W + x] === k.id) rn++; if (rn >= 0.42 * k.h) { if (x - cx0 > 0.4 * em) cols2++; cx0 = x; } }
        if (full >= 4 && cols2 >= 3) { for (y = k.y0; y <= k.y1; y++) for (x = k.x0; x <= k.x1; x++) { p = y * W + x; if (K3.lab[p] === k.id) for (var a9 = -2; a9 <= 2; a9++) for (var b9 = -2; b9 <= 2; b9++) { var q9 = p + a9 * W + b9; if (q9 >= 0 && q9 < N && (K3.lab[q9] === k.id || !ink[q9])) white(q9); } } return; }
      }
      if (k.w > 22 * em || k.h > 4.5 * em) return;                          // frames, tables, pictures
      if (opt.textless) {
        if (!okSize(k)) return;
        if (k.n / (k.w * k.h) > 0.6 && k.h > 0.3 * em && k.w > 0.8 * em) return;   // filled box: looked at as a highlight
        add(k, shapeOf(k, K3.lab, W, em), 'ink'); return;
      }
      var tall = k.h > 1.12 * em, line = (k.w > 1.5 * em && k.h < 0.5 * em && k.n / k.w < 0.22 * em) || (k.w > 0.58 * em && k.h < 0.26 * em && k.w >= 2.6 * k.h);
      if (tall || line || (k.w > 1.2 * em && k.h > 0.6 * em)) {
        var t = shapeOf(k, K3.lab, W, em), q1;
        if (!tall && !line && t !== 'under') { small.push(k); return; }
        add(k, t, 'black');
        if (t === 'ring') { var cx = (k.x0 + k.x1) / 2, cy = (k.y0 + k.y1) / 2; for (y = k.y0; y <= k.y1; y++) for (x = k.x0; x <= k.x1; x++) { q1 = y * W + x; if (K3.lab[q1] === k.id) { var u = (x - cx) / (k.w / 2), v = (y - cy) / (k.h / 2); if (u * u + v * v > 0.6) for (var a1 = -2; a1 <= 2; a1++) for (var b1 = -2; b1 <= 2; b1++) { var q2 = q1 + a1 * W + b1; if (q2 >= 0 && q2 < N && (K3.lab[q2] === k.id || lum[q2] > 110)) white(q2); } } } }
        else if (t === 'under') { for (x = k.x0; x <= k.x1; x++) { var y5 = k.y1; while (y5 >= k.y0 && K3.lab[y5 * W + x] !== k.id) y5--; if (Math.abs(y5 - k.uy) > 0.25 * em) continue; for (var c5 = 0; c5 < 0.2 * em && y5 >= k.y0 && K3.lab[y5 * W + x] === k.id; c5++, y5--) white(y5 * W + x); } }
        else if (k.n / (k.w * k.h) < 0.4 && k.w < 2.5 * em) k.free = 1;
      } else small.push(k);
    });
    if (!opt.textless) {
      // OCR picture: even grey, highlighter gone
      for (p = 0, i = 0; p < N; p++, i += 4) { var m = (d[i] === 255 && d[i + 1] === 255 && d[i + 2] === 255) ? 255 : lum[p]; if (chr[p] >= 25 && m > 130) m = 255; if (m > 205) m = 255; d[i] = d[i + 1] = d[i + 2] = m; }
      r.ctx.putImageData(id, 0, 0);
    }
    var W2 = Math.ceil(W / 2), map = new Uint8Array(W2 * Math.ceil(H / 2));
    for (p = 0; p < N; p++) { var fl = (ink[p] ? 1 : 0) | (col[p] ? 2 : 0) | (isP[p] ? 4 : 0) | (colText[p] ? 8 : 0); if (fl) map[((p / W) >> 1) * W2 + ((p % W) >> 1)] |= fl; }
    return { W: W, H: H, em: em, gray: gray, marks: marks, small: small.map(function (k) { return { x0: k.x0, y0: k.y0, x1: k.x1, y1: k.y1, w: k.w, h: k.h, n: k.n }; }), map: map, W2: W2, hlc: hlc, cw: cw, C: C, scale: r.scale, PH: r.H };
  }

  // keeps what the answer finder needs in little memory (bit maps are dropped with the page)
  function finish(A, boxes) {
    // black strokes that are not part of any line of text: ticks and crosses in the margin
    var em = A.em;
    A.small.forEach(function (k) {
      if (Math.max(k.w, k.h) < 0.42 * em || k.n < 0.025 * em * em || k.n / (k.w * k.h) > 0.62) return;
      var cx = (k.x0 + k.x1) / 2, cy = (k.y0 + k.y1) / 2;
      if (boxes.some(function (b) { return cx > b.x0 - 0.12 * em && cx < b.x1 + 0.12 * em && cy > b.y0 - 0.25 * em && cy < b.y1 + 0.25 * em; })) return;
      A.marks.push({ t: 'tick', pen: 'black', x0: k.x0, y0: k.y0, x1: k.x1 + 1, y1: k.y1 + 1, n: k.n });
    });
    var mx = 0.018 * A.W, my = 0.012 * A.H;
    A.marks = A.marks.filter(function (m) { return m.x0 > mx && m.x1 < A.W - mx && m.y0 > my && m.y1 < A.H - my; });
    A.fat = A.small.filter(function (k) { return k.w >= 0.72 * em && k.w <= 1.9 * em && k.h >= 0.86 * em; }).map(function (k) { return { x0: k.x0, x1: k.x1, y: (k.y0 + k.y1) / 2 }; });
    A.small = []; return A;
  }

  /* which option does each mark belong to? opts: [{q, k, segs:[{x0,x1,base,em}]}], others: boxes of all other text */
  function assign(A, opts, others) {
    var ev = {}, b0 = function (b) { return b.em; };
    A.marks.forEach(function (m) {
      var best = null, bc = 9, alt = null, ac = 9, cx = (m.x0 + m.x1) / 2, cy = (m.y0 + m.y1) / 2, mw = m.x1 - m.x0, mh = m.y1 - m.y0;
      function cost(b, em) {
        var yc = b.base - 0.3 * em, ov = Math.max(0, Math.min(m.x1, b.x1 + 0.2 * em) - Math.max(m.x0, b.x0 - 0.3 * em));
        if (m.t === 'ring') {
          var f = ov / Math.min(mw, b.x1 - b.x0 + 0.5 * em), dy = Math.abs(cy - yc) / em;
          return f < 0.35 || dy > 0.95 || mh > 3 * em ? 9 : dy + (1 - Math.min(1, f)) + (cx < b.x0 - 0.8 * em ? 0.6 : 0);
        }
        if (m.t === 'under') {
          var u = ((m.uy === undefined ? m.y1 : m.uy) - b.base) / em, g = ov / mw, g2 = ov / (b.x1 - b.x0);
          return u < -0.12 || u > 0.85 || g < 0.5 || g2 < 0.3 ? 9 : Math.abs(u - 0.25) + (1 - Math.min(1, g));
        }
        var yr = m.y0 + 0.6 * mh, d2 = Math.abs(yr - yc) / em, gap = Math.max(0, b.x0 - m.x1, m.x0 - b.x1) / em;
        if (d2 > 1.15 || gap > (m.x0 > b.x1 ? 9 : 4.5)) return 9;
        return 1.4 * d2 + 0.25 * gap;
      }
      opts.forEach(function (o) { var c = 9, bx = null; o.segs.forEach(function (b) { var v = cost(b, b.em); if (v < c) { c = v; bx = b; } }); if (c >= 9) return; var e = { o: o, c: c, side: bx.x0 >= m.x1 - 0.1 * b0(bx) ? 'L' : m.x0 >= bx.x1 - 0.1 * b0(bx) ? 'R' : '' }; if (c < bc) { ac = bc; alt = best; bc = c; best = e; } else if (c < ac) { ac = c; alt = e; } });
      if (!best && m.t === 'ring') { m.t = 'tick'; opts.forEach(function (o) { o.segs.forEach(function (b) { var v = cost(b, b.em); if (v < bc) { bc = v; best = { o: o, c: v, side: b.x0 >= m.x1 ? 'L' : m.x0 >= b.x1 ? 'R' : '' }; } }); }); }   // a small box or dot beside the option
      if (!best || bc >= 2.6) return;
      if (others.some(function (b) { return cost(b, b.em) < bc - 0.25; })) return;
      var put = function (e, x) { var key = e.o.q + '|' + e.o.k; (ev[key] = ev[key] || []).push({ t: m.t, pen: m.pen, s: Math.max(mw, mh) / e.o.segs[0].em, c: bc, side: e.side, x: x }); };
      var doubt = alt && m.t === 'tick' && ac < 2.6 && ac - bc < (best.side && alt.side && best.side !== alt.side ? 0.55 : 0.22);
      put(best, doubt ? 1 : 0); if (doubt) put(alt, 1);
    });
    return ev;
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
  var MODE = root._MODE || '3';
  var LABEL_ANY = /^[\(\[\{]?\s*[a-dA-D]\s*[\)\]\}.]/;
  var LABEL_OK = /^[\(\[\{]\s*[a-dA-D]\s*[\)\]\}]/, ROMAN = /^[\(\[]\s*(?:i{1,3}|iv|v)\s*[\)\]]/i, QSTART = /^\s*(?:Q\S{0,8}?\s*[.:]?\s*)?\d{1,3}\s?[.),:]\s/i;

  // options printed side by side come back as one line: cut it at the wide gaps
  function splitLine(ln, em) {
    var ws = (ln.words || []).filter(function (w) { return w.text && w.text.trim(); }).sort(function (a, b) { return a.bbox.x0 - b.bbox.x0; });
    if (ws.length < 2) return [ln];
    if (ws.length >= 4 && ws.filter(function (w) { return /^\W*(\d{1,3}|[a-dA-D])\W*$/.test(w.text); }).length >= 0.75 * ws.length) return [ln];   // a row of an answer-key table
    var parts = [[ws[0]]];
    for (var i = 1; i < ws.length; i++) {
      var gap = ws[i].bbox.x0 - ws[i - 1].bbox.x1;
      if (gap > 1.25 * em || (gap > 0.5 * em && LABEL_ANY.test(ws[i].text) && LABEL_ANY.test(parts[0][0].text))) parts.push([]);
      parts[parts.length - 1].push(ws[i]);
    }
    if (parts.length === 1) return [ln];
    return parts.map(function (p) {
      var b = { x0: 1e9, y0: 1e9, x1: 0, y1: 0 }, c = 0; p.forEach(function (w) { b.x0 = Math.min(b.x0, w.bbox.x0); b.y0 = Math.min(b.y0, w.bbox.y0); b.x1 = Math.max(b.x1, w.bbox.x1); b.y1 = Math.max(b.y1, w.bbox.y1); c += w.confidence; });
      return { text: p.map(function (w) { return w.text; }).join(' '), words: p, bbox: b, confidence: c / p.length, baseline: ln.baseline, part: true };
    });
  }
  function itemBoxes(items, s, H) { return items.map(function (it) { var b = (H - it.y) * s, h = it.h * s; return { x0: it.x * s, x1: (it.x + it.w) * s, y0: b - 0.95 * h, y1: b + 0.3 * h, base: b, em: h }; }); }

  /* OCR line -> pdf.js style item (pdf units, y up). A pen tick after the text is read as a stray
     low-confidence word: drop it from the text (the pixel pass still sees it). */
  function lineToItem(ln, scale, H, em) {
    var words = (ln.words || []).filter(function (w) { return w.text && w.text.trim(); });
    var hpx = ln.bbox.y1 - ln.bbox.y0;
    var strayWord = function (w, gap) { return w.text.length <= 3 && ((w.confidence < 40 && !/\d/.test(w.text)) || (/^[vVyYxXJLIl\/\\wW~]{1,2}$/.test(w.text) && gap >= 0.42 * em)); };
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
    t = fixLine(t).replace(/^(\d)\s?(\d?)\s?(\d?)\s?\.[\s.]*(?=[A-Z])/, '$1$2$3. '); if (!t) return null;
    if (ln.part && t.length <= 2 && !/^\d{1,2}$/.test(t) && !LABEL_ANY.test(t)) return null;   // a pen mark between two options
    if (!/[A-Za-z0-9]/.test(t) && t.length <= 3) return null;
    if (ln.confidence < 30 && !LABEL_ANY.test(t) && !QSTART.test(t)) return null;
    if (t.length <= 5 && t.replace(/[^A-Za-z0-9]/g, '').length <= 2 && !/\d/.test(t) && ln.confidence < 75 && !/^[\(\[]?[a-dA-D][\)\].]/.test(t)) return null;
    if (/^[vVyYxXJLl\/\\wW]{1,2}[.,']?$/.test(t)) return null;                       // a lone tick read as a letter
    var B = ln.baseline, base = b.y1 - 0.2 * hpx;
    if (B && B.x1 > B.x0) { var by = B.y0 + (B.y1 - B.y0) * ((b.x0 + b.x1) / 2 - B.x0) / (B.x1 - B.x0); if (by > b.y0 + 0.4 * hpx && by <= b.y1 + 0.1 * em) base = by; }
    var h = Math.max(0.8 * em, Math.min(1.6 * em, hpx)) ;
    return { str: t, x: b.x0 / scale, y: H - base / scale, w: (b.x1 - b.x0) / scale, h: h / scale, conf: ln.confidence };
  }

  /* four options stand under each question as a list, a 2 x 2 grid or one row. Where OCR garbled a label
     (very common with short answers or a pen mark on top), the position gives the letter. */
  function dedupe(items, em) {
    return items.filter(function (a) { return !items.some(function (b) {
      if (a === b || Math.abs(a.y - b.y) > 0.7 * em) return false;
      var ov = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x); if (ov < 0.5 * Math.min(a.w, b.w)) return false;
      return (b.conf || 0) > (a.conf || 0) || ((b.conf || 0) === (a.conf || 0) && items.indexOf(b) < items.indexOf(a));
    }); });
  }
  /* question numbers in order: a number OCR misread ("%." for "4.") or lost is worked out from its neighbours,
     because every block of options (a)-(d) must have its own question */
  function renumber(pages) {
    var st = [], inKey = false;
    pages.forEach(function (pg) {
      if (!pg.ocr) return; var em = pg.em;
      (BP.splitColumns(pg.items, pg.width) || [pg.items]).forEach(function (col) {
        var rows = []; col.slice().sort(function (a, b) { return b.y - a.y; }).forEach(function (it) { var r = rows[rows.length - 1]; if (r && Math.abs(r[0].y - it.y) < 0.55 * em) r.push(it); else rows.push([it]); });
        rows.forEach(function (r) { r.sort(function (a, b) { return a.x - b.x; }); });
        var isO = function (r) { return LABEL_ANY.test(r[0].str); }, isA = function (r) { return /^[\(\[]?\s*[aA]\s*[\)\]\}.]/.test(r[0].str); };
        var xs = rows.filter(function (r) { return QSTART.test(r[0].str); }).map(function (r) { return r[0].x; }).sort(function (a, b) { return a - b; });
        if (!xs.length) return; var qx = xs.length > 2 && xs[1] - xs[0] > em ? xs[1] : xs[Math.floor(xs.length / 4)], from = 0;
        var oxs = rows.filter(isO).map(function (r) { return r[0].x; }).sort(function (a, b) { return a - b; }), ox = oxs.length ? oxs[oxs.length >> 1] : qx + 9 * em;
        rows.forEach(function (r, i) {
          var whole = r.map(function (t) { return t.str; }).join(' ');
          if (BP.KEY_HEAD.test(whole) || (st.length > 2 && BP.PAIRS.test(whole) && (whole.match(/\d{1,3}\W{0,3}[a-dA-D]\b/g) || []).length >= 3)) inKey = true;     // the key has its own numbers
          if (inKey) return;
          if (QSTART.test(r[0].str) && Math.abs(r[0].x - qx) < em && !isO(r) && (ox - qx < 0.5 * em || Math.abs(r[0].x - qx) < Math.abs(r[0].x - ox))) { st.push({ it: r[0], n: +/\d+/.exec(r[0].str)[0], opt: false }); from = i + 1; r.q = st[st.length - 1]; return; }
          if (!isA(r)) return;
          var last = null, k; for (k = i - 1; k >= 0 && !isO(rows[k]); k--) if (rows[k].q) { last = rows[k].q; break; }
          if (last) { last.opt = true; return; }
          // no number above these options: the question starts at the top of the text block just above
          var top = -1; for (k = i - 1; k >= 0 && !isO(rows[k]); k--) { if (top >= 0 && rows[k][0].y - rows[top][0].y > 1.75 * em) break; if (Math.abs(rows[k][0].x - qx) < 1.2 * em || rows[k][0].x > qx) top = k; if (/^\S{1,4}\s?[.)]\s/.test(rows[k][0].str) && Math.abs(rows[k][0].x - qx) < em) break; }
          if (top >= 0) { var e = { it: rows[top][0], n: 0, opt: true }; rows[top].q = e; st.push(e); }
        });
      });
    });
    st = st.filter(function (e, i) { var pv = st[i - 1]; return e.opt || !pv || e.n === 0 || e.n > pv.n - 1 || !(st[i + 1] && e.n < pv.n && st[i + 1].n !== pv.n + 1 && e.n === 1); });
    st.forEach(function (e, i) {
      var votes = {}, best = null; for (var j = Math.max(0, i - 6); j <= Math.min(st.length - 1, i + 6); j++) if (st[j].n) { var o = st[j].n - j; votes[o] = (votes[o] || 0) + 1 / (1 + 0.1 * Math.abs(i - j)); }
      Object.keys(votes).forEach(function (o) { if (best === null || votes[o] > votes[best]) best = o; });
      e.to = best !== null && votes[best] >= 1.5 ? i + (+best) : e.n || (i ? (st[i - 1].to || 0) + 1 : 1);
      if (e.n && e.n !== e.to && votes[e.n - i] >= 1.5 && votes[e.n - i] >= 0.8 * votes[best]) e.to = e.n;
    });
    st.forEach(function (e) {
      if (e.to < 1 || (e.n === e.to && QSTART.test(e.it.str))) return;
      var t = e.it.str; t = e.n ? t.replace(QSTART, '') : t.replace(/^\S{1,4}\s?[.)]\s+/, '').replace(new RegExp('^' + e.to + '\\s+(?=[A-Z])'), '');
      e.it.str = e.to + '. ' + t.trim(); if (!e.n) e.it.conf = Math.min(e.it.conf || 100, 50);
    });
  }
  /* papers numbered (i) (ii) (iii) ..., (1) (2) ... or Question 1: OCR slips in such labels all the time, so they are
     turned into "1." "2." here and put in order like every other number */
  var ROMQ = /^[\(\[\{]?\s*([ivxlIVXL1|!]{1,7})\s*[\)\]\}.]\s*(?=\S)/, PARQ = /^[\(\[\{]\s*(\d{1,3})\s*[\)\]\}]\s*(?=\S)/, WORDQ = /^Q(?:uestion|ues?)?\s*[.:]?\s*(\d{1,3})\s*[.:)\-]?\s+(?=\S)/i;
  function romanVal(t) {
    t = t.replace(/[1|!lI]/g, 'i').toLowerCase(); var v = 0, m = { i: 1, v: 5, x: 10 }; for (var i = 0; i < t.length; i++) v += m[t[i]] < (m[t[i + 1]] || 0) ? -m[t[i]] : m[t[i]];
    var s = '', n = v; [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']].forEach(function (r) { while (n >= r[0]) { s += r[1]; n -= r[0]; } }); return s === t ? v : 0;
  }
  // the numbers of an answer key only go up. ns: as read (0 = unreadable). A number that breaks the order is dropped, a hole is
  // filled only when exactly the right count of lines stands in it; what stays doubtful is 0, so the owner is asked
  function keyOrder(ns, strict) {
    var n = ns.length, sc = [], pv = [], i, j, best = -1; if (!n) return [];
    for (i = 0; i < n; i++) { sc[i] = ns[i] ? 1 + (ns[i] === i + 1 ? 0.5 : 0) : -1e9; pv[i] = -1; if (!ns[i] || ns[i] < i + 1 - (i ? 0 : 1)) { if (!ns[i]) continue; } for (j = 0; j < i; j++) if (ns[j] && ns[i] - ns[j] >= i - j) { var v = sc[j] + 1 + (ns[i] - ns[j] === i - j ? 0.5 : 0); if (v > sc[i]) { sc[i] = v; pv[i] = j; } } if (best < 0 || sc[i] > sc[best]) best = i; }
    var out = ns.map(function () { return 0; }), ch = []; for (i = best; i >= 0; i = pv[i]) ch.unshift(i);
    ch.forEach(function (i, c) {
      var a = ch[c - 1], b = ch[c + 1], okA = a === undefined ? ns[i] === i + 1 || b !== undefined : ns[i] - ns[a] === i - a, okB = b === undefined || ns[b] - ns[i] === b - i;
      if (!strict || (okA && okB)) out[i] = ns[i];
      if (a === undefined ? ns[i] === i + 1 : ns[i] - ns[a] === i - a) for (var k = (a === undefined ? 0 : a + 1); k < i; k++) out[k] = ns[i] - (i - k);
    });
    return out;
  }
  function questionLabels(pages) {
    var q = [], k = [], inKey = false, abc = 0, dig = 0, hits = { rom: 0, par: 0, word: 0 };
    pages.forEach(function (p) { if (!p.ocr) return; (BP.splitColumns(p.items, p.width) || [p.items]).forEach(function (col) { col.slice().sort(function (a, b) { return b.y - a.y || a.x - b.x; }).forEach(function (t) { if (BP.KEY_HEAD.test(t.str)) { inKey = true; return; } (inKey ? k : q).push(t); }); }); });
    q.forEach(function (t) { if (LABEL_ANY.test(t.str)) abc++; else if (WORDQ.test(t.str)) hits.word++; else if (ROMQ.test(t.str) && !/^\s*\d/.test(t.str)) hits.rom++; else if (PARQ.test(t.str)) hits.par++; else if (QSTART.test(t.str)) dig++; });
    var st = Object.keys(hits).sort(function (a, b) { return hits[b] - hits[a]; })[0]; if (hits[st] < 3 || hits[st] <= 1.5 * dig || abc < hits[st]) return;
    var re = { rom: ROMQ, par: PARQ, word: WORDQ }[st], val = function (x) { return st === 'rom' ? romanVal(x) : +x; };
    q.forEach(function (t) { var m = re.exec(t.str); if (m && !LABEL_ANY.test(t.str)) t.str = val(m[1]) + '. ' + t.str.slice(m[0].length); });
    // the key: one list, or one per "Question 2" / "Section B"; several answers may stand on a line: "(i) b (ii) c (iii) a"
    var lab = { rom: '([ivxlIVXL1|!]{1,7})', par: '(\\d{1,3})', word: '(\\d{1,3})' }[st], many = new RegExp('[\\(\\[\\{]?\\s*' + lab + '\\s?[\\)\\]\\}.:\\-]+\\s*[\\(\\[]?([a-dA-D¢©])[\\)\\]]?(?=\\W|$)', 'g'), sets = [[]], last = 0;
    k.forEach(function (t) {
      if (/^\W*(?:question|section|part|group)\b.{0,12}$/i.test(t.str) && !(st === 'word' && WORDQ.test(t.str))) { sets.push([]); return; }
      var h = [], m; many.lastIndex = 0; while ((m = many.exec(t.str))) h.push({ t: t, n: val(m[1]), a: /[¢©]/.test(m[2]) ? 'c' : m[2].toLowerCase() }); var set = sets[sets.length - 1];
      if (h.length > 1) { t.many = []; h.forEach(function (x) { set.push(x); }); }
      else if ((m = re.exec(t.str))) set.push({ t: t, n: val(m[1]), rest: t.str.slice(m[0].length) });
      else if (t.str.length <= 8) set.push({ t: t, n: 0, rest: (/([a-dA-D])[\)\].]?$/.exec(t.str) || [])[1] || '' });
    });
    pages.forEach(function (p) { (p.keyItems || []).forEach(function (t) { var m = /^(\d{1,3})\. [a-d]$/.exec(t.str); if (m) last = +m[1]; }); });      // the list went on over the page
    sets.forEach(function (set) {
      var to = keyOrder(set.map(function (x) { return x.n; }), st === 'rom'); if (last && set.length && set[0].n === last + 1 && set.every(function (x, i) { return x.n === last + 1 + i; })) to = set.map(function (x) { return x.n; });
      set.forEach(function (x, i) { if (x.a) { if (to[i]) x.t.many.push(to[i] + '. ' + x.a); } else if (to[i] && x.rest) x.t.str = to[i] + '. ' + x.rest; else if (x.n) x.t.str = '?'; });
    });
    k.forEach(function (t) { if (t.many) t.str = t.many.join('   ') || '?'; });
  }
  /* a paper whose options are 1) 2) 3) 4) or (i) (ii) (iii) (iv): turn the labels into a-d first, so everything below works the same */
  function letterLabels(pages) {
    pages.forEach(function (p) { if (p.ocr) { p.keyItems = p.items.filter(function (t) { return t.key; }); p.items = p.items.filter(function (t) { return !t.key; }); } });
    var num = /^[\(\[]?\s*([1-4])\s*[\)\]]\s*(?=\S)/, rom = /^[\(\[]\s*([iIl1|!vV]{1,4}|[fn]i?|it|li)\s*[\)\]]\s*(?=\S)/, abc = /^[\(\[]?\s*[a-dA-D]\s*[\)\].]/, c = { num: 0, rom: 0, abc: 0 };
    // questions (1) (2) ... with options 1) 2) 3) 4), or the other way round: the bracket tells them apart
    var big = [0, 0], low = [0, 0]; pages.forEach(function (p) { if (p.ocr) p.items.forEach(function (t) { var m = /^([\(\[]?)\s*(\d{1,2})\s*[\)\]]\s*\S/.exec(t.str); if (m) (+m[2] > 4 ? big : low)[m[1] ? 1 : 0]++; }); });
    if (big[1] >= 2 && low[0] >= 4) num = /^([1-4])\s*[\)\]]\s*(?=\S)/; else if (big[0] >= 2 && low[1] >= 4) num = /^[\(\[]\s*([1-4])\s*[\)\]]\s*(?=\S)/;
    pages.forEach(function (p) { if (p.ocr) p.items.forEach(function (t) { if (abc.test(t.str)) c.abc++; if (num.test(t.str)) c.num++; if (/^[\(\[]\s*(i{1,3}|iv|l|ll|lll|lv|[1l]v)\s*[\)\]]/i.test(t.str)) c.rom++; }); });
    var st = c.rom >= 4 && c.rom > 1.5 * c.num && c.abc < 0.4 * c.rom ? 'rom' : c.num >= 4 && c.abc < 0.4 * c.num ? 'num' : ''; if (!st) return '';
    var past = false; pages.forEach(function (p) { if (p.ocr) p.items.slice().sort(function (a, b) { return b.y - a.y; }).forEach(function (t) { if (BP.KEY_HEAD.test(t.str)) past = true; t.inKey = past; }); });
    pages.forEach(function (p) {
      if (!p.ocr) return; var em = p.em, hit = function (t) { return (st === 'num' ? num : rom).exec(t.str); };
      var xs = p.items.filter(function (t) { return /^\s*(?:Q\S{0,8}?\s*)?\d{1,3}\s?\.\s/.test(t.str); }).map(function (t) { return t.x; });
      p.items.forEach(function (t) {
        var m = !t.inKey && hit(t); if (!m || (st === 'num' && xs.some(function (x) { return Math.abs(x - t.x) < 0.5 * em; }))) return;
        t.str = '(' + let4(m[1]) + ') ' + t.str.slice(m[0].length); t.opt = true;
      });
    });
    // the answers are written the same way: "Ans: (ii)", "5. (iii)", "7 - 2"
    function let4(x) { var v = st === 'num' ? +x : /v/i.test(x) ? 4 : /^it$|^li$|^n$/i.test(x) ? 2 : Math.min(3, x.length); return 'abcd'[v - 1]; }
    var T = st === 'num' ? '([1-4])' : '([iIl1|!]{1,3}|[iIl1|!][vV])', inKey = false, under = new RegExp('^(\\W*(?:correct\\s+)?ans\\w*\\s*[:.\\-\\u2013=]*\\s*)[\\(\\[]?' + T + '(?:\\s?[.)\\]]+|(?=\\s*$))', 'i'), pair = new RegExp('((?:^|\\s)(?:Q[a-z]{0,7}\\s*[.:]?\\s*)?[\\(\\[]?(?:\\d{1,3}|[ivxl]{1,7})\\s?[.)\\]:\\-\\u2013=]+\\s*(?:ans\\w*\\s*[:.\\-]*\\s*)?)' + (st === 'num' ? '[\\(\\[]?' : '[\\(\\[]') + T + '(?:\\s?[.)\\]]+|(?=\\s|$))', 'gi');
    pages.forEach(function (p) { if (p.ocr) p.items.slice().sort(function (a, b) { return b.y - a.y; }).forEach(function (t) {
      if (BP.KEY_HEAD.test(t.str)) { inKey = true; return; } if (t.opt) return; var was = t.str;
      t.str = t.str.replace(under, function (m, a, b) { return a + '(' + let4(b) + ')'; }); if (inKey) t.str = t.str.replace(pair, function (m, a, b) { return a + '(' + let4(b) + ')'; });
      if (st === 'rom' && t.str !== was) p.lookAlike = true;
    }); });
    if (st === 'rom') pages.forEach(function (p) { p.romOpt = p.ocr; });
    return st;
  }
  function repairLabels(page, em) {
    var cols = BP.splitColumns(page.items, page.width); if (!cols) return repairColumn(page, em);
    page.items = cols[0].concat(cols[1]).length ? [].concat.apply([], cols.map(function (c) { var g = { items: c }; repairColumn(g, em); return g.items; })) : page.items;
  }
  function repairColumn(page, em) {
    var its = page.items.slice().sort(function (a, b) { return b.y - a.y; }), rows = [];
    its = its.filter(function (t) { return t.str !== '?' || (its.some(function (l) { return LABEL_ANY.test(l.str) && Math.abs(l.x - t.x) < em && Math.abs(l.y - t.y) < 6 * em; }) && !its.some(function (l) { return l !== t && l.str !== '?' && Math.abs(l.y - t.y) < 0.55 * em && l.x < t.x + t.w + em && l.x + l.w > t.x - em; })); });
    its.forEach(function (it) { var r = rows[rows.length - 1]; if (r && Math.abs(r.y - it.y) < 0.55 * em) r.l.push(it); else rows.push({ y: it.y, l: [it] }); });
    rows.forEach(function (r) {
      r.l.sort(function (a, b) { return a.x - b.x; });
      for (var i = 1; i < r.l.length; i++) { var a = r.l[i - 1], b = r.l[i]; if (b.x - a.x - a.w < (a.str.length <= 4 && LABEL_ANY.test(a.str) ? 2.2 : 1.2) * em && !LABEL_ANY.test(b.str)) { a.str += ' ' + b.str; a.w = b.x + b.w - a.x; r.l.splice(i--, 1); } }
    });
    its = []; rows.forEach(function (r) { its = its.concat(r.l); });
    var qx = rows.filter(function (r) { return QSTART.test(r.l[0].str); }).map(function (r) { return r.l[0].x; }).sort(function (a, b) { return a - b; });
    qx = qx.length > 2 && qx[1] - qx[0] > em ? qx[1] : qx[0];
    var oxs = rows.filter(function (r) { return LABEL_ANY.test(r.l[0].str); }).map(function (r) { return r.l[0].x; }).sort(function (a, b) { return a - b; }), ox = oxs.length ? oxs[oxs.length >> 1] : qx + 9 * em;
    var isQ = function (r) { var d = Math.abs(r.l[0].x - qx); return QSTART.test(r.l[0].str) && d < 0.95 * em && (ox - qx < 0.5 * em || d < Math.abs(r.l[0].x - ox)); }, letter = function (l) { var m = /^[\(\[\{]?\s*([a-dA-D])\s*[\)\]\}.,]/.exec(l.str); return m ? m[1].toLowerCase() : ''; };
    var starts = []; rows.forEach(function (r, i) { if (isQ(r)) starts.push(i); });
    starts.forEach(function (si) { rows[si].l[0].str = rows[si].l[0].str.replace(/^\s*Q\S{0,8}?\s*(?=\d)/i, ''); });
    starts.forEach(function (si, k) {
      var blk = rows.slice(si + 1, k + 1 < starts.length ? starts[k + 1] : rows.length), best = null;
      if (blk.some(function (r) { return r.l.some(function (l) { return ROMAN.test(l.str) && !/^[\(\[]?[cd]/i.test(l.str); }); }) && blk.length > 6) return;
      var like = function (l) { return l.str === '?' || /^[\(\[\{@©®<.]\s*\S?\s*[\)\]\}]?/.test(l.str) || /^\S\s?[\)\]\}]/.test(l.str); };
      [1, 2, 4].forEach(function (n) {
        for (var a = 0; a + 4 / n <= blk.length; a++) {
          var win = blk.slice(a, a + 4 / n); if (win.some(function (r) { return r.l.length !== n; })) continue;
          var cells = []; win.forEach(function (r) { cells = cells.concat(r.l); });
          var off = 0, offAll = 0, span = function (a) { return a.length ? Math.max.apply(null, a) - Math.min.apply(null, a) : 0; };
          for (var c = 0; c < n; c++) { offAll = Math.max(offAll, span(win.map(function (r) { return r.l[c].x; }))); off = Math.max(off, span(win.filter(function (r) { return letter(r.l[c]); }).map(function (r) { return r.l[c].x; }))); }
          if (off > 2.4 * em || offAll > 4.8 * em) continue;     // a tick read as text can stick out to the left
          [['a', 'b', 'c', 'd'], n === 2 ? ['a', 'c', 'b', 'd'] : null].forEach(function (ord) {
            if (!ord) return; var ok = 0, bad = 0, near = 0; cells.forEach(function (l, j) { var L = letter(l); if (L === ord[j]) ok++; else if (L) bad++; else if (like(l)) near++; });
            var sc = ok + 0.5 * near - 0.4 * bad; if ((ok >= 2 || (ok === 1 && ok + near >= 3 && offAll < 1.2 * em)) && (!best || sc > best.sc)) best = { sc: sc, cells: cells, ord: ord, win: win, n: n };
          });
        }
      });
      if (!best) return;
      var lastRow = rows.indexOf(best.win[best.win.length - 1]), stop = k + 1 < starts.length ? starts[k + 1] : rows.length;
      for (var z = lastRow + 1; z < stop; z++) rows[z].l.forEach(function (l) { if ((l.conf || 0) < 62 && !QSTART.test(l.str) && !BP.PAIRS.test(l.str) && !/^\W*ans/i.test(l.str) && l.str !== '?') l.drop = true; });
      var paren = best.cells.some(function (l) { return /^[\(\[]/.test(l.str); });
      best.cells.forEach(function (l, j) {
        var t = l.str, rest = t, m = /^[\(\[\{@®©<|!.]?\s*[^\s\)\]\}.,]{0,2}\s*[\)\]\}.,:]\s*(?=\S|$)/.exec(t);
        if (LABEL_ANY.test(t)) rest = t.replace(LABEL_ANY, '').trim();
        else if (m && m[0].trim()) rest = t.slice(m[0].length).replace(/^[\)\]]\s*/, '');
        else if (/^[\(\[\{]\s*[@®©a-eoO0]\s*[\)\]\}]?/.test(t)) rest = t.replace(/^[\(\[\{]\s*[@®©a-eoO0]\s*[\)\]\}]?\s*/, '');
        else if (/^[@®©]\s*/.test(t)) rest = t.replace(/^[@®©]\s*/, '');
        else if (paren && /^[\(\[\{<]/.test(t)) rest = t.replace(/^[\(\[\{<]\s*\S{0,2}\s+/, '');
        else if (/^\S{1,3}\s+\S/.test(t) && !/^[A-Za-z]{2,3}\s/.test(t)) rest = t.replace(/^\S{1,3}\s+/, '');
        if (t === '?') rest = '';
        rest = rest.replace(/^[@®©|\\]\s*(?=\S)/, '').replace(/\s+[\\\/|,.'`~_\-]{1,3}$/, '').trim();
        var gx = best.win.filter(function (r) { return letter(r.l[j % best.n]) || r.l[j % best.n].done; }).map(function (r) { return r.l[j % best.n].x; }), col = gx.length ? Math.min.apply(null, gx) : l.x;    // a mark can hide the label: the box still starts at the column
        if (l.x > col || l.x < col - 0.8 * em) { l.w = Math.max(em, l.w + l.x - col); l.x = col; }
        l.done = true;
        if (!LABEL_ANY.test(t)) l.fixed = true;
        if (/^[\(\[][^\)\]]*$/.test(rest)) rest = rest.slice(1).trim();
        l.str = '(' + best.ord[j] + ') ' + (rest || '?');
      });
    });
    page.items = its.filter(function (l) { return !l.drop; });
  }

  /* second look at weak short lines: re-read just that strip as a single line */
  function refine(w, cv, lines, scale) {
    var weak = lines.filter(function (ln) {
      var t = (ln.text || '').trim(), wpx = ln.bbox.x1 - ln.bbox.x0;
      if (!t || QSTART.test(t) || wpx > cv.width * 0.6) return false;
      return ln.confidence < 85 || !LABEL_ANY.test(t);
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
    }).then(function () { return w.setParameters({ tessedit_pageseg_mode: MODE }); });
  }

  /* print that no line covers (short answers such as "(d) 2" are sometimes skipped): read those spots again */
  function recover(w, cv, A, pg, r) {
    var em = A.em, boxes = itemBoxes(pg.items, r.scale, r.H), left = A.small.filter(function (k) {
      if (k.h > 1.2 * em || k.h < 0.2 * em) return false; var cx = (k.x0 + k.x1) / 2, cy = (k.y0 + k.y1) / 2;
      return !boxes.some(function (b) { return cx > b.x0 - 0.15 * em && cx < b.x1 + 0.15 * em && cy > b.y0 - 0.3 * em && cy < b.y1 + 0.3 * em; });
    }).sort(function (a, b) { return a.x0 - b.x0; }), gs = [];
    left.forEach(function (k) { var g = gs.filter(function (g) { return k.x0 - g.x1 < 0.9 * em && Math.min(k.y1, g.y1) - Math.max(k.y0, g.y0) > -0.1 * em; })[0]; if (g) { g.x1 = Math.max(g.x1, k.x1); g.y0 = Math.min(g.y0, k.y0); g.y1 = Math.max(g.y1, k.y1); g.c++; } else gs.push({ x0: k.x0, x1: k.x1, y0: k.y0, y1: k.y1, c: 1 }); });
    gs = gs.filter(function (g) { return g.c >= 3 && g.y1 - g.y0 < 1.6 * em && g.x1 - g.x0 > 0.8 * em; }).slice(0, 60);
    if (!gs.length) return Promise.resolve();
    return w.setParameters({ tessedit_pageseg_mode: '7' }).then(function one() {
      var g = gs.shift(); if (!g) return;
      var P = Math.round(0.2 * em), M = Math.round(0.8 * em), x0 = Math.max(0, g.x0 - P), y0 = Math.max(0, g.y0 - P), W = Math.min(cv.width, g.x1 + P) - x0, H = Math.min(cv.height, g.y1 + P) - y0;
      function strip(k) { var c = document.createElement('canvas'); c.width = Math.round((W + 2 * M) * k); c.height = Math.round((H + 2 * M) * k); var x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.imageSmoothingQuality = 'high'; x.drawImage(cv, x0, y0, W, H, M * k, M * k, W * k, H * k); return w.recognize(c).then(function (q) { return { t: fixLine(q.data.text || ''), c: q.data.confidence }; }); }
      return strip(1).then(function (a) { return a.c >= 75 ? a : strip(0.6).then(function (b) { return b.c > a.c ? b : a; }); }).then(function (a) {
        if (a.c >= 20 && /[A-Za-z0-9]/.test(a.t) && a.t.length >= 2 && (a.c >= 50 || LABEL_ANY.test(a.t) || g.c >= 3)) pg.items.push({ str: a.t, x: g.x0 / r.scale, y: r.H - (g.y1 - 0.18 * em) / r.scale, w: (g.x1 - g.x0) / r.scale, h: em / r.scale, conf: a.c, rec: true });
        else pg.items.push({ str: '?', x: g.x0 / r.scale, y: r.H - (g.y1 - 0.18 * em) / r.scale, w: (g.x1 - g.x0) / r.scale, h: em / r.scale, conf: 5, rec: true });   // something is printed here but unreadable
      }).then(one);
    }).then(function () { return w.setParameters({ tessedit_pageseg_mode: MODE }); });
  }

  /* compares one printed character with the digits and the letters a-d in common typefaces */
  var SHAPES = null, SZ = 18;
  function shape(ctx, x0, y0, w, h) {
    var c = document.createElement('canvas'); c.width = c.height = SZ; var x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, SZ, SZ); x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
    x.drawImage(ctx.canvas, x0, y0, w, h, 1, 1, SZ - 2, SZ - 2);
    var d = x.getImageData(0, 0, SZ, SZ).data, v = new Float32Array(SZ * SZ), m = 0, i, e = 0; for (i = 0; i < v.length; i++) { v[i] = 255 - d[i * 4]; m += v[i]; } m /= v.length; for (i = 0; i < v.length; i++) { v[i] -= m; e += v[i] * v[i]; } e = Math.sqrt(e) || 1; for (i = 0; i < v.length; i++) v[i] /= e;
    return { v: v, r: Math.log(w / h) };
  }
  function looks(ctx, x0, y0, w, h) {
    if (!SHAPES) {
      SHAPES = []; var c = document.createElement('canvas'); c.width = c.height = 90; var x = c.getContext('2d', { willReadFrequently: true });
      ['Arial, sans-serif', '"Times New Roman", serif', 'Georgia, serif', 'Verdana, sans-serif', '"Courier New", monospace', 'Calibri, Carlito, sans-serif'].forEach(function (f) { ['', 'bold '].forEach(function (b) { '0123456789abcdABCD()[]'.split('').forEach(function (ch) {
        x.fillStyle = '#fff'; x.fillRect(0, 0, 90, 90); x.fillStyle = '#000'; x.font = b + '56px ' + f; x.fillText(ch, 20, 62);
        var d = x.getImageData(0, 0, 90, 90).data, a = 90, z = 0, t = 90, u = 0; for (var i = 0; i < 8100; i++) if (d[i * 4] < 140) { var X = i % 90, Y = (i / 90) | 0; a = Math.min(a, X); z = Math.max(z, X); t = Math.min(t, Y); u = Math.max(u, Y); }
        if (z > a) { var q = shape(x, a, t, z - a + 1, u - t + 1); q.ch = ch; SHAPES.push(q); }
      }); }); });
    }
    var q = shape(ctx, x0, y0, w, h), o = { d: new Array(10).fill(0), l: '', bl: 0, bd: 0, p: 0 }, by = {};
    SHAPES.forEach(function (t) { var s = 0; for (var i = 0; i < q.v.length; i++) s += q.v[i] * t.v[i]; s -= 0.25 * Math.abs(q.r - t.r); if (/\d/.test(t.ch)) { if (s > o.d[+t.ch]) o.d[+t.ch] = s; if (s > o.bd) o.bd = s; } else if (/[a-d]/i.test(t.ch)) { var lc = t.ch.toLowerCase(); by[lc] = Math.max(by[lc] || 0, s); if (s > o.bl) { o.bl = s; o.l = t.ch.toLowerCase(); } } else if (s > o.p) o.p = s; });
    o.sure = Object.keys(by).every(function (k) { return k === o.l || by[k] < o.bl - 0.05; });      // two letters look alike here: leave it to the owner
    return o;
  }

  /* a printed answer key ("1. b  2. c", a table ...) is only numbers and the letters a-d. Read that area once more
     with nothing else allowed, and put slips in the numbering right, since the numbers simply count up */
  function readKey(w, cv, A, pg, r) {
    var em = A.em, s = r.scale, loose = /(?:\b[\dlIOo]{1,3}\s*\W{0,3}\s*[\(\[]?[a-dA-D¢][\)\]]?(?=\W|\d|$)\W*){3}/;
    var its = pg.items.slice().sort(function (a, b) { return b.y - a.y; }), h = its.filter(function (t) { return BP.KEY_HEAD.test(t.str); }).pop(), first = h ? null : its.filter(function (t) { return /^\W*[\dlI]{1,3}\s*\W{0,2}\s*[a-dA-D¢]/.test(t.str) && !/[\(\s][aA]\s?[\)\]].*[\(\s][bB]\s?[\)\]]/.test(' ' + t.str) && loose.test(t.str) && t.str.replace(/[^A-Za-z]/g, '').length <= 0.75 * t.str.replace(/\s/g, '').length && !/[A-Za-z]{4}/.test(t.str); })[0];
    if (!h && !first) return Promise.resolve();
    var topY = h ? h.y - 0.35 * pg.em : first.y + 1.1 * pg.em, under = its.filter(function (t) { return t !== h && t.y < topY; });
    if (h && !under.length && !A.small.some(function (k) { return k.y0 > (r.H - topY) * s; })) return Promise.resolve();
    if (under.filter(function (t) { return /[A-Za-z]{4}/.test(t.str); }).length > 0.4 * under.length && under.length > 2) return Promise.resolve();    // answers written out in words
    var y0 = Math.max(0, Math.round((r.H - topY) * s) - Math.round(0.2 * em)), zh = r.raw.height - y0; if (zh < em) return Promise.resolve();
    // the original print, not the cleaned one: cleaning can thin out single letters
    var ctx = r.raw.getContext('2d', { willReadFrequently: true }), zd = ctx.getImageData(0, y0, r.raw.width, zh).data, zb = new Uint8Array(r.raw.width * zh); for (var zi = 0; zi < zb.length; zi++) zb[zi] = 0.299 * zd[zi * 4] + 0.587 * zd[zi * 4 + 1] + 0.114 * zd[zi * 4 + 2] < 150 ? 1 : 0;
    var inZone = comps(zb, r.raw.width, zh).list.filter(function (k) { if (!k || k.h <= 0.3 * em || k.h > 1.5 * em || k.w > 2.2 * em) return false; k.y0 += y0; k.y1 += y0; return true; }); if (inZone.length < 4) return Promise.resolve();
    // every character is one spot of ink: line them up in rows (following a slight tilt), then compare shapes
    inZone = inZone.filter(function (k) { return k.n / ((k.w || 1) * (k.h || 1)) < 0.82 && k.h < 1.5 * em && k.x0 > 0.02 * A.W && k.x1 < 0.98 * A.W; });
    var rows = []; inZone.sort(function (a, b) { return a.x0 - b.x0; }).forEach(function (k) {
      var c = (k.y0 + k.y1) / 2, best = null, bd = 0.42 * em; rows.forEach(function (q) { var d = Math.abs(q.c - c); if (d < bd) { bd = d; best = q; } });
      if (best) { best.c = 0.6 * best.c + 0.4 * c; best.l.push(k); } else rows.push({ c: c, y: c, l: [k] });
    });
    rows.sort(function (a, b) { return a.y - b.y; }); rows = rows.slice(0, 80);
    var out = [], n = 0, prev = null, seen = {};
    // "1. Ans: (ii)", or answers that are digits: not a list of letters, the words read from it are used
    if (under.filter(function (t) { return /^\W*(?:Q\S{0,8}\s*)?\d{1,3}\W*ans/i.test(t.str) || /[\(\[]\s*(?:i{2,3}|iv|vi{0,3}|ix|x[ivx]*)\s*[\)\]]\s*(?:\S\s*[\(\[]|$)/i.test(t.str) || /^\W*\d{1,3}\s?[.):\]\-]\s*[\(\[]?\s*(?:iv|i{1,3}|[1-4])\s*[\)\].]?$/i.test(t.str); }).length >= Math.max(1, 0.3 * under.length)) return Promise.resolve();
    // "(i) b   (ii) c": the numbers are roman. Each line is one answer: its place in the list gives the number, its last letter the answer
    var isRom = function (t) { return ROMQ.test(t.str) && !/^\W*\d/.test(t.str); }, rq = under.filter(isRom);
    if (rq.length >= 3 && rq.length >= 0.5 * under.length) {
      var gaps = rows.slice(1).map(function (q, i) { return q.y - rows[i].y; }).filter(function (d) { return d > 0.7 * em; }).sort(function (a, b) { return a - b; }), pitch = gaps[gaps.length >> 1] || 1, parts = [[]], heads = [];
      if (rq.some(function (t) { return t.str.length > 14 || under.some(function (u) { return u !== t && Math.abs(u.y - t.y) < 0.5 * pg.em && isRom(u); }); })) return Promise.resolve();      // several on a line, or answers in words: the text is used
      rows.forEach(function (q) {
        q.t = under.filter(function (t) { return Math.abs((r.H - t.y) * s - 0.3 * em - q.y) < 0.6 * em; })[0];
        if (q.t && /[A-Za-z]{4}/.test(q.t.str.replace(ROMQ, ''))) { if (heads.indexOf(q.t) < 0) heads.push(q.t); if (parts[parts.length - 1].length) parts.push([]); } else parts[parts.length - 1].push(q);       // "Question 2": a new list starts
      });
      parts.forEach(function (R) {
        var votes = {}, best0 = null, all = 0;
        R.forEach(function (q) { q.i = Math.round((q.y - R[0].y) / pitch); var m = q.t && isRom(q.t) && ROMQ.exec(q.t.str), v = m ? romanVal(m[1]) : 0; if (v) { votes[v - q.i] = (votes[v - q.i] || 0) + 1; all++; } });
        Object.keys(votes).forEach(function (o) { if (best0 === null || votes[o] > votes[best0]) best0 = o; });
        if (best0 === null || votes[best0] < 0.6 * all || (votes[best0] < 3 && R.length > 3)) { if (R.length) seen.miss = 1; return; }
        R.forEach(function (q) {
          var v = q.i + (+best0), k = q.l.slice().sort(function (a, b) { return a.x1 - b.x1; }), z = k[k.length - 1]; if (v < 1 || R.some(function (o) { return o !== q && o.i === q.i; })) return;
          if (k.length > 1 && z.w < 0.28 * em) z = k[k.length - 2];                 // a bracket or dot after the letter
          var f = looks(ctx, z.x0, z.y0, z.x1 - z.x0 + 1, z.h), sh = f.bl > (k.length > 1 ? 0.5 : 0.7) && f.bl > f.p && f.sure ? f.l : '', tx = q.t ? (/[\)\]\}.\s]\s*[\(\[]?([a-dA-D¢©])[\)\].]?\s*$/.exec(q.t.str) || [])[1] : ''; tx = /[¢©]/.test(tx || '') ? 'c' : (tx || '').toLowerCase();
          var L = sh && tx && sh !== tx ? '' : sh || tx; if (!L) { seen.miss = 1; return; }
          n++; out.push({ str: v + '. ' + L, x: z.x0 / s - 3 * pg.em, y: r.H - (z.y1 - 0.1 * em) / s, w: 3 * pg.em, h: pg.em, conf: 90, key: true });
        });
      });
      if (n >= 3) { heads.forEach(function (t) { t.key = true; }); pg.items = pg.items.filter(function (t) { return under.indexOf(t) < 0 || heads.indexOf(t) >= 0; }).concat(out); }
      return Promise.resolve();
    }
    rows.forEach(function (q) {
      var g = []; q.l.forEach(function (k) {
        // two digits that touch count as two
        var parts = k.w > 1.05 * k.h && k.w > 0.55 * em ? [[k.x0, Math.round((k.x0 + k.x1) / 2)], [Math.round((k.x0 + k.x1) / 2) + 1, k.x1]] : [[k.x0, k.x1]];
        parts.forEach(function (a) { var f = looks(ctx, a[0], k.y0, a[1] - a[0] + 1, k.h); if (f.p > Math.max(f.bd, f.bl) + 0.05) return; f.x0 = a[0]; f.x1 = a[1]; f.y1 = k.y1; g.push(f); });
      });
      if (!g.length) return;
      var put = function (P) { P = P.filter(function (e) { if (!e[1] || seen[e[0]]) { if (!e[1]) seen.miss = 1; return false; } return true; }); if (!P.length) return; P.forEach(function (e) { seen[e[0]] = 1; }); n += P.length; out.push({ str: P.map(function (e) { return e[0] + '. ' + e[1]; }).join('   '), x: g[0].x0 / s, y: r.H - (g[0].y1 - 0.1 * em) / s, w: (g[g.length - 1].x1 - g[0].x0) / s, h: pg.em, conf: 90, key: true }); };
      // letters standing under a row of numbers
      if (prev) {
        var cells = prev.map(function (c) { var b = null; g.forEach(function (f) { var d = Math.abs((f.x0 + f.x1) / 2 - c.x); if (d < 0.8 * em && (!b || d < b.d)) b = { d: d, f: f }; }); return [c.n, b && b.f.bl > 0.5 && b.f.sure ? b.f.l : '', b ? b.f.bl - b.f.bd : -1]; });
        if (cells.filter(function (c) { return c[1]; }).length >= 0.8 * cells.length) { put(cells.filter(function (c) { return c[1]; })); prev = null; return; }
        prev = null;
      }
      // the numbers go up in equal steps, so the whole row must fit one pattern: "1 b 2 c 3 a", "1 b 5 c 9 a" or "1 2 3 4"
      var best = null;
      [true, false].forEach(function (pair) {
        for (var skip = 0; skip <= (pair ? 2 : 10) && skip < g.length; skip++) for (var s0 = 1; s0 <= 150; s0++) {
          var f0 = String(s0), sc0 = 0; for (var z = 0; z < f0.length && skip + z < g.length; z++) sc0 += g[skip + z].d[+f0[z]]; if (sc0 / f0.length < 0.42) continue;
          for (var st = 1; st <= (pair ? 40 : 1); st++) {
            var at = skip, sum = 0, cnt = 0, P = [], v = s0;
            while (at < g.length && v < 400) {
              var str = String(v); if (at + str.length + (pair ? 1 : 0) > g.length) break;
              var x0q = g[at].x0; for (z = 0; z < str.length; z++, at++) { sum += g[at].d[+str[z]]; cnt++; }
              var cx = (x0q + g[at - 1].x1) / 2; if (pair) { sum += g[at].bl - Math.max(0, g[at].bd - g[at].bl); cnt++; P.push([v, g[at].sure ? g[at].l : '', g[at].x0]); at++; } else P.push({ n: v, x: cx });
              v += st; if (P.length === 1 && at >= g.length) break;
            }
            var lost = skip + g.length - at, need = pair ? 1 : 3; if (P.length < need || g.length - at > 2) continue;
            var sc = sum / cnt - 0.05 * lost - 0.001 * st - (pair && P.length < 2 ? 0.03 : 0); if (P.length < 2 && st > 1) break;
            if (!best || sc > best.sc) best = { sc: sc, P: P, pair: pair };
          }
        }
      });
      if (!best || best.sc < 0.5) return;
      if (best.pair && best.P.length === 1 && (best.sc < 0.62 || g.length > String(best.P[0][0]).length + 1)) return;
      if (best.pair) put(best.P); else prev = best.P;
    });
    return Promise.resolve().then(function () {
      var had = under.reduce(function (a, t) { return a + (BP.PAIRS.test(t.str) ? (t.str.match(/\d{1,3}\W{0,4}[a-dA-D]/g) || []).length : 0); }, 0);
      if (n >= 3 && n >= had) { pg.items = pg.items.filter(function (t) { return under.indexOf(t) < 0; }).concat(out); }
    });
  }

  /* a page photographed sideways: when almost nothing is readable, try the other three directions on a small copy */
  function upright(w, doc, pg) {
    return w.setParameters({ tessedit_pageseg_mode: '6' }).then(function () { return renderPage(doc, pg.num, 2100); }).then(function (r) {
      function turned(deg, k) {
        var c = document.createElement('canvas'), W = r.cv.width * k, H = r.cv.height * k, q = deg % 180 !== 0; c.width = Math.round(q ? H : W); c.height = Math.round(q ? W : H);
        var x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.translate(c.width / 2, c.height / 2); x.rotate(deg * Math.PI / 180); x.drawImage(r.cv, -W / 2, -H / 2, W, H); return c;
      }
      function good(deg) { return w.recognize(turned(deg, 0.5)).then(function (q) { var n = 0; (q.data.words || (q.data.text || '').split(/\s+/).map(function (t) { return { text: t, confidence: q.data.confidence }; })).forEach(function (v) { if (v.confidence > 70 && /^[A-Za-z]{3,}[.,?:]?$/.test(v.text)) n++; }); return n; }); }
      return good(0).then(function (n0) {
        if (n0 >= 12) return r;
        return good(90).then(function (a) { return good(270).then(function (b) { return good(180).then(function (c) {
          var m = Math.max(a, b, c); if (m < 8 || m < 2.5 * n0) return r;
          var deg = m === a ? 90 : m === b ? 270 : 180, cv = turned(deg, 1); r.cv = cv; r.ctx = cv.getContext('2d', { willReadFrequently: true });
          if (deg !== 180) { var t = r.W; r.W = r.H; r.H = t; } pg.width = r.W; pg.height = r.H; pg.turned = deg; pg.images = []; return r;
        }); }); });
      });
    });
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
        return upright(w, doc, pg).then(function (r) {
          var A = prepare(r);
          return w.setParameters({ tessedit_pageseg_mode: MODE }).then(function () { return w.recognize(r.cv, {}, { blocks: true }); }).then(function (res) {
            var lines = res.data.lines || [];
            if (!lines.length && res.data.blocks) res.data.blocks.forEach(function (b) { (b.paragraphs || []).forEach(function (p) { (p.lines || []).forEach(function (l) { lines.push(l); }); }); });
            return refine(w, r.cv, lines, r.scale).then(function () {
              pg.items = []; lines.forEach(function (l) { splitLine(l, A.em).forEach(function (part) { var it = lineToItem(part, r.scale, r.H, A.em); if (it) pg.items.push(it); }); });
              pg.ocr = true; pg.imgScale = r.scale;
              return recover(w, r.cv, A, pg, r);
            }).then(function () { pg.em = A.em / r.scale; return readKey(w, r.cv, A, pg, r); }).then(function () { r.raw.width = r.raw.height = 0; r.raw = null; }).then(function () {
              pg.em = A.em / r.scale;
              pg.items = dedupe(pg.items, pg.em).filter(function (t) { return !(t.w < 2.2 * pg.em && (t.x > 0.955 * r.W || t.x + t.w < 0.035 * r.W)); });   // the table or shadow beside the sheet
              pg.look = A;
              r.cv.width = r.cv.height = 0;
              done++; if (progress) progress('Reading scanned page ' + done + ' of ' + todo.length + '…', done, todo.length);
            });
          });
        }).then(function () { return run(w); });
      }
      return Promise.all(ws.map(run));
    }).then(function () { letterLabels(todo); questionLabels(todo); todo.forEach(function (p) { if (p.ocr) repairLabels(p, p.em); }); renumber(todo); todo.forEach(function (p) { if (p.ocr) repairLabels(p, p.em); }); renumber(todo);
      todo.forEach(function (p) { if (p.romOpt) p.items.forEach(function (t) { t.str = t.str.replace(/^(\([a-d]\)\s*)[\(\[][iIl1|!vVfy]{1,4}(?:[\)\]]|\s)\s*(?=\S)/, '$1'); }); });
      todo.forEach(function (p) { if (!p.look) return; p.items = p.items.filter(function (t) { return t.str !== '?'; }).concat(p.keyItems || []); finish(p.look, itemBoxes(p.items, p.look.scale, p.look.PH)); }); return todo.map(function (p) { return p.num; }); });
  }

  /* ---------- pixel pass: what is around every option ---------- */
  function maskFeatures(A, segs, em) {
    var W = A.W2, H = Math.floor(A.map.length / W);
    function cnt(bits, x0, y0, x1, y1) { x0 = Math.max(0, Math.round(x0 / 2)); y0 = Math.max(0, Math.round(y0 / 2)); x1 = Math.min(W, Math.round(x1 / 2)); y1 = Math.min(H, Math.round(y1 / 2)); var c = 0; for (var y = y0; y < y1; y++) for (var x = x0; x < x1; x++) if (A.map[y * W + x] & bits) c++; return c; }
    var hl = 0, hn = 0, ci = 0, cc = 0, ul = 0;
    segs.forEach(function (b) {
      for (var y = Math.floor((b.base - 0.7 * em) / A.C); y <= (b.base + 0.15 * em) / A.C; y++) for (var x = Math.ceil(b.x0 / A.C); x <= b.x1 / A.C; x++) { var v = A.hlc[y * A.cw + x]; if (v === 2 || v === undefined) continue; hn++; hl += v; }
      ci += cnt(1, b.x0, b.base - 0.85 * em, b.x1, b.base + 0.25 * em); cc += cnt(8, b.x0, b.base - 0.85 * em, b.x1, b.base + 0.25 * em);
      var c = 0, a = Math.max(0, Math.round(b.x0 / 2)), z = Math.min(W, Math.round(b.x1 / 2)), lo = Math.round((b.base + 0.1 * em) / 2), hi = Math.min(H, Math.round((b.base + 0.5 * em) / 2)); for (var u = a; u < z; u++) for (var w = lo; w < hi; w++) if (A.map[w * W + u] & 1) { c++; break; } ul = Math.max(ul, c / Math.max(1, z - a));
    });
    var f = segs[0], all = 4 * cnt(7, f.x0 - 0.7 * em, f.base - 1.15 * em, f.x0 + 1.35 * em, f.base + 0.5 * em);
    return { hl: hn ? hl / hn : 0, col: ci >= 8 ? cc / ci : 0, ul: ul, lab: all / (em * em) };
  }

  /* looks at the pictures around every option of every MCQ and records what it sees.
     textless: for a normal PDF the page is drawn without its text, so only what was added by hand is left */
  function pixelPass(doc, res, nums0, progress, pages, only, textless) {
    var set = {}; nums0.forEach(function (n) { set[n] = 1; });
    var byPage = {};
    res.questions.forEach(function (q) {
      if (q.kind !== 'mcq' || !q._geo || (only && !only(q))) return;
      Object.keys(q._geo).forEach(function (k) { q._geo[k].forEach(function (g) { if (set[g.page]) { var L = byPage[g.page] = byPage[g.page] || []; if (L.indexOf(q) < 0) L.push(q); } }); });
    });
    var nums = Object.keys(byPage).map(Number).sort(function (a, b) { return a - b; }), i = 0;
    function step() {
      if (i >= nums.length) return Promise.resolve();
      var pn = nums[i++], pg = (pages || []).filter(function (x) { return x.num === pn; })[0] || { items: [] };
      if (progress) progress('Looking for marked answers, page ' + i + ' of ' + nums.length + '…', i, nums.length);
      return (pg.look && !textless ? Promise.resolve(null) : renderPage(doc, pn, pg.scanImg ? 2100 : 1500, textless)).then(function (r) {
        var hs = pg.items.filter(function (t) { return t.h > 0 && (t.str || '').trim().length > 2; }).map(function (t) { return t.h; }).sort(function (a, b) { return a - b; }), h = hs.length ? hs[hs.length >> 1] : 11;
        var A = pg.look && !textless ? pg.look : prepare(r, { textless: textless, em: textless || !pg.ocr ? h * r.scale : 0 });
        var s = A.scale, H = A.PH, mine = {}, opts = [];
        if (r && !textless) finish(A, itemBoxes(pg.items, s, H));
        // every MCQ on the page takes part, so a mark goes to the question it really belongs to
        res.questions.forEach(function (q) {
          if (q.kind !== 'mcq' || !q._geo) return;
          Object.keys(q._geo).forEach(function (k) {
            var segs = q._geo[k].filter(function (g) { return g.page === pn; }).map(function (g) { return { x0: g.x * s, x1: Math.max(g.endX * s, g.x * s + 5), base: (H - g.y) * s, em: Math.max(A.em * 0.75, Math.min(A.em * 1.5, (g.h || h) * s)) }; });
            if (segs.length) { opts.push({ q: q.num, k: k, segs: segs, ref: q }); segs.forEach(function (b) { mine[Math.round(b.base) + ''] = 1; }); }
          });
        });
        var others = itemBoxes(pg.items, s, H).filter(function (b) { return !opts.some(function (o) { return o.segs.some(function (g) { return Math.abs(g.base - b.base) < 0.35 * g.em && b.x0 < g.x1 && b.x1 > g.x0; }); }); });
        others.forEach(function (b) { b.em = Math.max(A.em * 0.75, b.em || A.em); });
        var ev = assign(A, opts, others);
        opts.forEach(function (o) {
          if (byPage[pn].indexOf(o.ref) < 0) return;
          var P = o.ref._pix = o.ref._pix || {}, f = maskFeatures(A, o.segs, o.segs[0].em); f.ev = ev[o.q + '|' + o.k] || []; var g0 = o.segs[0]; if (pg.ocr) f.ocr = 1; f.fat = (A.fat || []).some(function (k) { return Math.abs(k.x0 - g0.x0) < 0.45 * g0.em && Math.abs(k.y - (g0.base - 0.3 * g0.em)) < 0.5 * g0.em; }) ? 1 : 0; if (textless) f.dig = 1;
          var old = P[o.k]; if (old) { f.hl = Math.max(f.hl, old.hl); f.col = Math.max(f.col, old.col); f.ul = Math.max(f.ul, old.ul); f.ev = f.ev.concat(old.ev || []); }
          P[o.k] = f;
        });
        if (r) { r.cv.width = r.cv.height = 0; if (r.raw) r.raw.width = r.raw.height = 0; } pg.seen = A.marks; pg.look = null;
      }).then(step);
    }
    return step();
  }

  root.BookScan = { needsOCR: needsOCR, isScanned: isScanned, ocrPages: ocrPages, pixelPass: pixelPass };
})(window);
