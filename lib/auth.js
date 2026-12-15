const crypto = require('crypto');
const secret = () => process.env.SESSION_SECRET || crypto.createHash('sha256').update('classdesk|' + (process.env.DATABASE_URL || process.env.POSTGRES_URL || 'dev')).digest('hex');
const b64 = b => Buffer.from(b).toString('base64url');
function sign(payload, ttlMs) {
  const body = b64(JSON.stringify(Object.assign({}, payload, { exp: Date.now() + ttlMs })));
  return body + '.' + crypto.createHmac('sha256', secret()).update(body).digest('base64url');
}
function verify(token) {
  if (!token || token.indexOf('.') < 0) return null;
  const [body, sig] = token.split('.');
  const good = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const a = Buffer.from(sig || ''), b = Buffer.from(good);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
// short, stable, unguessable id for a value (used for result links)
const shortId = v => crypto.createHmac('sha256', secret()).update('share|' + v).digest('base64url').slice(0, 10);
module.exports = { sign, verify, shortId };
