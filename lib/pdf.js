// Tiny dependency-free PDF writer: A4 pages of plain Helvetica text lines.
// lines: [{ t: 'text', size: 11, bold: false, gap: 0, rule: false }]
const W = 595, H = 842, MX = 48, TOP = 800, BOT = 56;
const clean = s => String(s == null ? '' : s)
  .replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...')
  .replace(/✓/g, 'Right').replace(/✗/g, 'Wrong').replace(/₹/g, 'Rs ')
  .replace(/[^\x20-\x7e\xa0-\xff]/g, '?').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
// rough Helvetica width so long lines can wrap
const wrap = (text, size, max) => {
  const per = Math.max(10, Math.floor(max / (size * 0.5)));
  const out = []; let cur = '';
  for (const w of String(text).split(/\s+/)) {
    if ((cur + ' ' + w).trim().length > per) { if (cur) out.push(cur); cur = w; while (cur.length > per) { out.push(cur.slice(0, per)); cur = cur.slice(per); } }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur || !out.length) out.push(cur);
  return out;
};
function makePdf(lines) {
  const pages = [[]]; let y = TOP;
  const fresh = () => { pages.push([]); y = TOP; };
  for (const L of lines) {
    const size = L.size || 11, lead = size * 1.45;
    if (L.gap) y -= L.gap;
    const parts = L.rule ? [''] : wrap(L.t, size, W - 2 * MX);
    for (const p of parts) {
      if (y - lead < BOT) fresh();
      y -= lead;
      const cur = pages[pages.length - 1];
      if (L.rule) cur.push(`0.6 w ${MX} ${(y + lead / 2).toFixed(1)} m ${W - MX} ${(y + lead / 2).toFixed(1)} l S`);
      else cur.push(`BT /${L.bold ? 'F2' : 'F1'} ${size} Tf ${MX + (L.x || 0)} ${y.toFixed(1)} Td (${clean(p)}) Tj ET`);
    }
  }
  const objs = []; // index = object number - 1
  const add = s => { objs.push(s); return objs.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // pages, filled below
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids = [];
  pages.forEach((ops, i) => {
    const body = ops.join('\n') + `\nBT /F1 8 Tf ${MX} 30 Td (Page ${i + 1} of ${pages.length}) Tj ET`;
    const c = add(`<< /Length ${Buffer.byteLength(body, 'latin1')} >>\nstream\n${body}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${c} 0 R >>`));
  });
  objs[1] = `<< /Type /Pages /Kids [${kids.map(k => k + ' 0 R').join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n'; const off = [];
  objs.forEach((o, i) => { off.push(Buffer.byteLength(out, 'latin1')); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + off.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
module.exports = { makePdf };
