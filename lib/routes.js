const { q, tx, dbUrl } = require('./db');
const { sign, verify, shortId } = require('./auth');
const { makePdf } = require('./pdf');

const OWNER_PIN = () => String(process.env.OWNER_PIN || '1234');
const GRACE_MS = 10000;                 // answers saved this long after the end time are still accepted (network lag)
const err = (status, message) => Object.assign(new Error(message), { status });
const digits = s => String(s || '').replace(/\D/g, '').slice(-10);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');

/* ---------- batches ---------- */
const BATCHES = {
  '10': [
    { id: '10-ca-tue', group: 'Computer Application', when: 'Tuesday 4:30 pm' }, { id: '10-ca-wed', group: 'Computer Application', when: 'Wednesday 4:30 pm' },
    { id: '10-ca-thu', group: 'Computer Application', when: 'Thursday 6:30 pm' }, { id: '10-ca-fri', group: 'Computer Application', when: 'Friday 6:30 pm' },
    { id: '10-ca-sun', group: 'Computer Application', when: 'Sunday 9:00 am' },
    { id: '10-ai-tue', group: 'AI and Robotics', when: 'Tuesday 6:30 pm' }, { id: '10-ai-sat', group: 'AI and Robotics', when: 'Saturday 1:00 pm' }],
  '9': [
    { id: '9-wed', group: 'Computer Application', when: 'Wednesday 6:30 pm' }, { id: '9-fri', group: 'Computer Application', when: 'Friday 4:30 pm' }, { id: '9-sat', group: 'Computer Application', when: 'Saturday 9:00 am' }],
};
BATCHES['8'] = [{ id: '8-online', group: 'Online', when: '' }];   // Std 8 is online only, no fixed timings
const STDS = ['8', '9', '10'];
const BATCH_BY_ID = {}; Object.keys(BATCHES).forEach(k => BATCHES[k].forEach(b => (BATCH_BY_ID[b.id] = Object.assign({ std: k }, b))));
const batchLabel = id => { const b = BATCH_BY_ID[id]; return b ? (b.when ? b.group + ' · ' + b.when : b.group + ' only') : id; };

/* ---------- helpers ---------- */
function testView(r) {
  const start = r.start_at ? new Date(r.start_at).getTime() : null, win = r.window_h ? +r.window_h : 0;
  const end = start === null ? null : r.duration_min === 0 ? start : start + (win ? win * 3600000 : r.duration_min * 60000);
  return { id: r.id, title: r.title, description: r.description, bankId: r.bank_id, qids: r.qids, start, end, durationMin: r.duration_min, code: r.code, kind: r.kind || 'private', std: r.std || '10', stds: (r.stds && r.stds.length ? r.stds : [r.std || '10']), window: win };
}
const statusOf = (t, now) => (t.kind === 'public' ? 'public' : t.start === null ? 'draft' : now < t.start ? 'upcoming' : now < t.end ? 'live' : 'closed');

// marks and answers only, for lists that are asked for often
async function loadLight(ids) {
  if (!ids.length) return {};
  const r = await q('select id,kind,marks,answer,answer_text from questions where id = any($1::int[])', [ids]);
  const m = {}; r.rows.forEach(x => (m[x.id] = x)); return m;
}
async function loadQuestions(ids) {
  if (!ids.length) return {};
  const r = await q('select * from questions where id = any($1::int[])', [ids]);
  const m = {}; r.rows.forEach(x => (m[x.id] = x)); return m;
}
function cleanAnswers(raw, qmap, qids) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const id of qids) {
    const v = raw[id]; const qq = qmap[id];
    if (!qq || v === undefined || v === null || v === '') continue;
    if (qq.kind === 'mcq') { const l = String(v).toLowerCase(); if (/^[a-d]$/.test(l)) out[id] = l; }
    else out[id] = String(v).slice(0, 6000);
  }
  return out;
}
function scoreMcq(answers, qmap, qids) {
  let score = 0, total = 0, earned = 0;
  for (const id of qids) { const x = qmap[id]; if (x && x.kind === 'mcq') { total++; if (answers[id] && answers[id] === x.answer) { score++; earned += x.marks; } } }
  return { score, total, earned };
}
// closes an attempt: computes the MCQ score and stamps the submit time
async function finalize(att, test, qmap, opts) {
  if (att.submitted_at) return att;
  const answers = opts && opts.answers ? opts.answers : att.answers || {};
  const sc = scoreMcq(answers, qmap, test.qids), now = Date.now();
  const when = new Date(Math.min(now, test.end));
  const auto = !!(opts && opts.auto) || now >= test.end;
  const r = await q('update attempts set answers=$1, submitted_at=$2, auto=$3, mcq_score=$4, mcq_total=$5 where id=$6 and submitted_at is null returning *',
    [JSON.stringify(answers), when, auto, sc.score, sc.total, att.id]);
  return r.rows[0] || (await q('select * from attempts where id=$1', [att.id])).rows[0];
}
// closes every attempt of a test whose time has run out
async function sweep(test) {
  if (test.kind === 'public' || test.window) {
    const r = await q('select * from attempts where test_id=$1 and submitted_at is null and (ends_at <= now() or $2)', [test.id, !!(test.window && test.end !== null && Date.now() >= test.end)]);
    if (!r.rows.length) return;
    const qm = await loadQuestions(test.qids);
    for (const a of r.rows) await finalize(a, viewFor(test, a), qm, { auto: true });
    return;
  }
  if (Date.now() < test.end) return;
  const r = await q('select * from attempts where test_id=$1 and submitted_at is null', [test.id]);
  if (!r.rows.length) return;
  const qmap = await loadQuestions(test.qids);
  for (const a of r.rows) await finalize(a, test, qmap, { auto: true });
}
// ---- automatic marking of written answers ----
// Compares the student's text with the model answer: the share of the model answer's
// key terms that the student also used decides the marks. No owner step needed.
const STOP = new Set('the and for are was were has have had that this with from not but you your can will its their they them then than which what when where who how into onto also any all one two out use used using only may must should would could been being each other such via per etc eg ie given write state define explain'.split(' '));
function stem(w) { return w.replace(/(ing|ed|es|s)$/, ''); }
function keyTerms(t) {
  const out = new Set();
  for (const w of String(t || '').toLowerCase().match(/[a-z0-9_]+/g) || []) {
    if (/^\d+$/.test(w)) { out.add(w); continue; }
    if (w.length < 3 || STOP.has(w)) continue;
    out.add(stem(w));
  }
  return out;
}
function autoMark(modelText, studentText, marks) {
  const model = keyTerms(modelText), mine = keyTerms(studentText);
  if (!model.size || !mine.size) return 0;
  let hit = 0; for (const t of model) if (mine.has(t)) hit++;
  const cov = hit / model.size, FULL = 0.7;
  const m = Math.min(1, cov / FULL) * marks;
  return Math.min(marks, Math.floor(m * 2 + 0.25) / 2);
}
function marksSummary(att, test, qmap) {
  // MCQ marks always come from the answer key as it is now, so a corrected answer corrects every result
  const sc = scoreMcq(att.answers || {}, qmap, test.qids); att.mcq_score = sc.score; att.mcq_total = sc.total;
  const written = test.qids.filter(id => qmap[id] && qmap[id].kind === 'written');
  const wm = att.written || {}, answers = att.answers || {};
  // an owner's own mark (if he ever adjusts one) wins; otherwise the answer is auto-marked
  const wScore = written.reduce((s, id) => s + (wm[id] !== undefined && wm[id] !== null ? Number(wm[id]) || 0 : autoMark(qmap[id].answer_text, answers[id], qmap[id].marks)), 0);
  const totalMarks = test.qids.reduce((s, id) => s + (qmap[id] ? qmap[id].marks : 0), 0);
  const mcqMarks = test.qids.reduce((s, id) => s + (qmap[id] && qmap[id].kind === 'mcq' ? qmap[id].marks : 0), 0);
  return { writtenCount: written.length, graded: true, writtenScore: wScore, totalMarks, mcqMarks, obtained: sc.earned + wScore };
}
function questionForStudent(x, i) {
  return { id: x.id, no: i + 1, kind: x.kind, marks: x.marks, text: x.text, options: x.kind === 'mcq' ? x.options : null, images: x.images || [] };
}
async function examPayload(test, att, qmap) {
  const qs = test.qids.map((id, i) => qmap[id] && questionForStudent(qmap[id], i)).filter(Boolean);
  return { testId: test.id, attemptId: att.id, kind: test.kind, title: test.title, description: test.description, endsAt: test.end, startedAt: new Date(att.started_at).getTime(), questions: qs, answers: att.answers || {}, now: Date.now() };
}
async function resultPayload(att, test, qmap) {
  const closed = Date.now() >= (test.winEnd || test.end), answers = att.answers || {}, wm = att.written || {};
  const sum = marksSummary(att, test, qmap);
  const review = test.qids.map((id, i) => {
    const x = qmap[id]; if (!x) return null;
    const mine = answers[id] || '';
    const r = { no: i + 1, kind: x.kind, marks: x.marks, text: x.text, options: x.options, images: x.images || [], yourAnswer: mine };
    if (x.kind === 'mcq') { r.isCorrect = !!mine && mine === x.answer; if (closed) r.correctAnswer = x.answer; }
    else { r.awarded = wm[id] !== undefined ? Number(wm[id]) : null; if (closed) r.modelAnswer = x.answer_text; }
    return r;
  }).filter(Boolean);
  return Object.assign({ state: 'submitted', testId: test.id, title: test.title, mcqScore: att.mcq_score, mcqTotal: att.mcq_total, auto: att.auto, submittedAt: new Date(att.submitted_at).getTime(), windowClosed: closed, windowEnds: test.end }, sum);
}
async function checkStd(sid, t) {
  const r = await q('select data from students where id=$1', [sid]);
  if (r.rows.length && !t.stds.includes((r.rows[0].data || {}).std || '10')) throw err(403, 'This paper is for Std ' + t.stds.join(' and ') + '.');
}
async function getTest(id) {
  const r = await q('select * from tests where id=$1', [id]);
  if (!r.rows.length) throw err(404, 'Test not found');
  return testView(r.rows[0]);
}

// a public paper has no common end time: each attempt ends at its own ends_at
function viewFor(t, a) {
  if (!a || !a.ends_at) return t;
  const e = Math.min(new Date(a.ends_at).getTime(), t.window && t.end ? t.end : Infinity);
  return Object.assign({}, t, { winEnd: t.window ? t.end : null, start: new Date(a.started_at).getTime(), end: a.submitted_at ? Math.min(e, new Date(a.submitted_at).getTime()) : e });
}
async function attCtx(sid, t, attemptId) {
  let a;
  if (attemptId) a = (await q('select * from attempts where id=$1 and student_id=$2 and test_id=$3', [+attemptId, sid, t.id])).rows[0];
  else if (t.kind === 'public') throw err(400, 'Open this paper from your Public papers tab.');
  else if (t.window) a = (await q('select * from attempts where test_id=$1 and student_id=$2 order by id desc limit 1', [t.id, sid])).rows[0];
  else a = (await q('select * from attempts where test_id=$1 and student_id=$2 and ends_at is null', [t.id, sid])).rows[0];
  return { att: a, tv: viewFor(t, a) };
}

/* ---------- auth ---------- */
function auth(req, role) {
  const h = req.headers['authorization'] || '';
  const p = verify(h.replace(/^Bearer\s+/i, ''));
  if (!p || p.role !== role) throw err(401, 'Please log in again.');
  return p;
}

/* ---------- route table ---------- */
const routes = [];
const on = (method, path, handler) => routes.push({ method, re: new RegExp('^' + path.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler });

on('GET', 'health', async () => ({ ok: true, db: !!dbUrl(), time: Date.now() }));

/* ----- student ----- */
on('POST', 'student/login', async ({ body }) => {
  const ph = digits(body.phone), name = String(body.name || '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (name.length < 2) throw err(400, 'Enter your name.');
  if (ph.length < 10) throw err(400, 'Enter your 10-digit phone number.');
  const std = String(body.std || '').trim();
  if (!STDS.includes(std)) throw err(400, 'Choose your Std (8, 9 or 10).');
  let batches = Array.from(new Set(Array.isArray(body.batches) ? body.batches.map(String) : [])).filter(b => BATCH_BY_ID[b] && BATCH_BY_ID[b].std === std);
  if (std === '8') batches.splice(0, batches.length, '8-online');   // Std 8 is online only
  if (!batches.length) throw err(400, 'Choose at least one batch.');
  const id = 's' + ph;
  await q("insert into students(id,phone,name,data) values($1,$2,$3,$4) on conflict (phone) do update set name=excluded.name, data = students.data || excluded.data", [id, ph, name, JSON.stringify({ std, batches })]);
  return { token: sign({ role: 'student', sid: id }, 12 * 3600e3), student: { id, name } };
});

on('GET', 'student/home', async ({ req }) => {
  const { sid } = auth(req, 'student');
  const st = await q('select id,name,data from students where id=$1', [sid]);
  if (!st.rows.length) throw err(401, 'Please log in again.');
  const sstd = (st.rows[0].data || {}).std || '10';
  const tr = (await q("select * from tests where start_at is not null and kind<>'public' and $1 = any(coalesce(stds,array[std])) order by start_at desc limit 50", [sstd])).rows.map(testView);
  const pubs = (await q("select * from tests where kind='public' and $1 = any(coalesce(stds,array[std])) order by created_at desc", [sstd])).rows.map(testView);
  const allIds = Array.from(new Set([].concat(...tr.map(t => t.qids), ...pubs.map(t => t.qids))));
  const qmap = await loadLight(allIds);
  const atts = (await q('select * from attempts where student_id=$1', [sid])).rows;
  const now = Date.now(), out = [];
  for (const t of tr) {
    let a = atts.find(x => x.test_id === t.id && (t.window || !x.ends_at));
    if (a && !a.submitted_at && now >= viewFor(t, a).end) a = await finalize(a, viewFor(t, a), qmap, { auto: true });
    const status = statusOf(t, now);
    const totalMarks = t.qids.reduce((s, id) => s + (qmap[id] ? qmap[id].marks : 0), 0);
    const item = { id: t.id, title: t.title, description: t.description, start: t.start, end: t.end, durationMin: t.durationMin, windowHours: t.window, status, questionCount: t.qids.length, totalMarks, attempt: 'none' };
    if (a) {
      item.attempt = a.submitted_at ? 'submitted' : 'inprogress';
      if (a.submitted_at) { const s = marksSummary(a, t, qmap); Object.assign(item, { mcqScore: a.mcq_score, mcqTotal: a.mcq_total, obtained: s.obtained, graded: s.graded, writtenCount: s.writtenCount }); }
    }
    if (status === 'live' && item.attempt !== 'submitted') item.code = t.code; // the code appears on the dashboard when the exam opens
    out.push(item);
  }
  const publicTests = [];
  for (const t of pubs) {
    const mine = atts.filter(x => x.test_id === t.id && x.ends_at).sort((x, y) => y.id - x.id);
    const totalMarks = t.qids.reduce((s, id) => s + (qmap[id] ? qmap[id].marks : 0), 0);
    const history = []; let open = null;
    for (let a of mine) {
      if (!a.submitted_at && now >= new Date(a.ends_at).getTime()) a = await finalize(a, viewFor(t, a), qmap, { auto: true });
      if (a.submitted_at) { const s = marksSummary(a, t, qmap); history.push({ attemptId: a.id, obtained: s.obtained, totalMarks: s.totalMarks, at: new Date(a.submitted_at).getTime() }); }
      else if (!open) open = { attemptId: a.id, endsAt: new Date(a.ends_at).getTime() };
    }
    publicTests.push({ id: t.id, title: t.title, description: t.description, durationMin: t.durationMin, questionCount: t.qids.length, totalMarks, open, history: history.slice(0, 8), best: history.length ? Math.max(...history.map(h => h.obtained)) : null });
  }
  return { now, student: { id: st.rows[0].id, name: st.rows[0].name, std: st.rows[0].data.std }, tests: out, publicTests };
});

on('POST', 'student/start', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId), now = Date.now();
  if (t.kind === 'public') throw err(400, 'Open this paper from your Public papers tab.');
  await checkStd(sid, t);
  if (t.start === null || now < t.start) throw err(400, 'This exam has not started yet.');
  if (now >= t.end) throw err(400, 'This exam is over.');
  const ex = (await q(t.window ? 'select * from attempts where test_id=$1 and student_id=$2 order by id desc limit 1' : 'select * from attempts where test_id=$1 and student_id=$2 and ends_at is null', [t.id, sid])).rows[0];
  if (ex && ex.submitted_at) throw err(400, 'You have already submitted this exam.');
  if (!ex && String(body.code || '').trim().toUpperCase() !== t.code) throw err(403, 'Wrong code. Check the code and try again.');
  const att = ex || (t.window
    ? (await q("insert into attempts(test_id,student_id,started_at,ends_at) values($1,$2,now(),least(now() + ($3 || ' minutes')::interval, to_timestamp($4::double precision / 1000))) returning *", [t.id, sid, String(t.durationMin), t.end])).rows[0]
    : (await q('insert into attempts(test_id,student_id,started_at) values($1,$2,now()) on conflict (test_id,student_id) where ends_at is null do update set test_id=excluded.test_id returning *', [t.id, sid])).rows[0]);
  return examPayload(viewFor(t, att), att, await loadQuestions(t.qids));
});

// starts (or resumes) an attempt at a public paper: open any time, own timer, as many tries as the student likes
on('POST', 'student/pub/start', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId);
  if (t.kind !== 'public') throw err(400, 'This is not a public paper.');
  await checkStd(sid, t);
  let att = (await q('select * from attempts where test_id=$1 and student_id=$2 and ends_at is not null and submitted_at is null and ends_at > now() order by id desc limit 1', [t.id, sid])).rows[0];
  if (!att) att = (await q("insert into attempts(test_id,student_id,started_at,ends_at) values($1,$2,now(),now() + ($3 || ' minutes')::interval) returning *", [t.id, sid, String(t.durationMin)])).rows[0];
  return examPayload(viewFor(t, att), att, await loadQuestions(t.qids));
});

on('GET', 'student/exam', async ({ req, query }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+query.testId);
  const { att, tv } = await attCtx(sid, t, query.attemptId);
  if (!att) throw err(404, 'You have not started this exam.');
  const qmap = await loadQuestions(t.qids);
  if (!att.submitted_at && Date.now() >= tv.end) { const f = await finalize(att, tv, qmap, { auto: true }); return resultPayload(f, viewFor(t, f), qmap); }
  if (att.submitted_at) return resultPayload(att, tv, qmap);
  return Object.assign({ state: 'inprogress' }, await examPayload(tv, att, qmap));
});

// lightweight check the exam page makes every few seconds: tells it if the owner stopped the exam
on('GET', 'student/ping', async ({ req, query }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+query.testId);
  const { att, tv } = await attCtx(sid, t, query.attemptId);
  if (!att) throw err(404, 'You have not started this exam.');
  return { now: Date.now(), endsAt: tv.end, submitted: !!att.submitted_at, stopped: t.kind !== 'public' && t.start !== null && t.durationMin === 0 };
});

on('POST', 'student/save', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId);
  const { att, tv } = await attCtx(sid, t, body.attemptId);
  if (!att || att.submitted_at || Date.now() > tv.end + GRACE_MS) return { saved: false, over: true };
  const qmap = await loadQuestions(t.qids);
  await q('update attempts set answers=$1 where id=$2 and submitted_at is null', [JSON.stringify(cleanAnswers(body.answers, qmap, t.qids)), att.id]);
  return { saved: true, now: Date.now() };
});

on('POST', 'student/submit', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId);
  const { att, tv } = await attCtx(sid, t, body.attemptId);
  if (!att) throw err(404, 'You have not started this exam.');
  const qmap = await loadQuestions(t.qids);
  if (att.submitted_at) return resultPayload(att, tv, qmap);
  const inTime = Date.now() <= tv.end + GRACE_MS;
  const fin = await finalize(att, tv, qmap, { auto: !!body.auto, answers: inTime && body.answers ? cleanAnswers(body.answers, qmap, t.qids) : undefined });
  return resultPayload(fin, viewFor(t, fin), qmap);
});

on('GET', 'student/result', async ({ req, query }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+query.testId);
  const { att, tv } = await attCtx(sid, t, query.attemptId);
  if (!att) throw err(404, 'No result for this exam.');
  const qmap = await loadQuestions(t.qids);
  if (!att.submitted_at && Date.now() >= tv.end) { const f = await finalize(att, tv, qmap, { auto: true }); return resultPayload(f, viewFor(t, f), qmap); }
  if (!att.submitted_at) throw err(400, 'Exam still in progress.');
  return resultPayload(att, tv, qmap);
});

/* ----- owner ----- */
on('POST', 'owner/login', async ({ body }) => {
  if (String(body.pin || '') !== OWNER_PIN()) throw err(401, 'Wrong PIN.');
  return { token: sign({ role: 'owner' }, 24 * 3600e3) };
});

on('GET', 'owner/bootstrap', async ({ req }) => {
  auth(req, 'owner');
  const s = await q('select data from students order by name');
  const st = await q('select key,value from settings');
  const settings = {}; st.rows.forEach(r => (settings[r.key] = r.value));
  return { students: s.rows.map(r => r.data), settings };
});

on('PUT', 'owner/students', async ({ req, body }) => {
  auth(req, 'owner');
  const list = Array.isArray(body.students) ? body.students : [];
  const seen = new Set();
  for (const s of list) {
    if (!s.id || !s.name) throw err(400, 'Every student needs a name.');
    const ph = digits(s.phone);
    if (ph.length < 10) throw err(400, 'Phone number for ' + s.name + ' must have 10 digits (students log in with it).');
    if (seen.has(ph)) throw err(409, 'Two students have the same phone number (' + ph + '). Each student needs a different number to log in.');
    seen.add(ph);
  }
  await tx(async c => {
    const ids = list.map(s => s.id);
    const gone = (await c.query('select id from students where not (id = any($1::text[]))', [ids])).rows.map(r => r.id);
    if (gone.length) { await c.query('delete from attempts where student_id = any($1::text[])', [gone]); await c.query('delete from students where id = any($1::text[])', [gone]); }
    for (const s of list) await c.query('insert into students(id,phone,name,data) values($1,$2,$3,$4) on conflict (id) do update set phone=excluded.phone,name=excluded.name,data=excluded.data', [s.id, digits(s.phone), s.name, JSON.stringify(s)]);
  });
  return { ok: true };
});

on('PUT', 'owner/settings', async ({ req, body }) => {
  auth(req, 'owner');
  for (const k of ['inst', 'seeded']) if (body[k] !== undefined) await q('insert into settings(key,value) values($1,$2) on conflict (key) do update set value=excluded.value', [k, String(body[k]).slice(0, 200)]);
  return { ok: true };
});

/* books (question banks) */
on('GET', 'owner/banks', async ({ req, query }) => {
  auth(req, 'owner');
  const sf = STDS.includes(String(query.std)) ? String(query.std) : null;
  const r = await q(`select b.id,b.name,b.created_at,b.meta,b.std,
    count(qq.id) filter (where qq.kind='mcq') mcq, count(qq.id) filter (where qq.kind='written') written,
    count(qq.id) filter (where jsonb_array_length(qq.images)>0) with_images,
    count(qq.id) filter (where (qq.kind='mcq' and qq.answer='') or (qq.kind='written' and qq.answer_text='')) no_answer,
    (select count(*) from tests t where t.bank_id=b.id) tests
    from banks b left join questions qq on qq.bank_id=b.id where ($1::text is null or b.std=$1) group by b.id order by b.id desc`, [sf]);
  return { banks: r.rows.map(x => ({ id: x.id, name: x.name, createdAt: x.created_at, meta: x.meta, std: x.std, mcq: +x.mcq, written: +x.written, withImages: +x.with_images, noAnswer: +x.no_answer, tests: +x.tests })) };
});
on('GET', 'owner/banks/:id', async ({ req, params }) => {
  auth(req, 'owner');
  const b = await q('select * from banks where id=$1', [+params.id]);
  if (!b.rows.length) throw err(404, 'Book not found');
  const r = await q('select * from questions where bank_id=$1 order by num', [+params.id]);
  return { bank: { id: b.rows[0].id, name: b.rows[0].name, meta: b.rows[0].meta }, questions: r.rows.map(x => ({ id: x.id, num: x.num, kind: x.kind, marks: x.marks, topic: x.topic, skill: x.skill, text: x.text, options: x.options, answer: x.answer, answerText: x.answer_text, images: x.images })) };
});
on('POST', 'owner/banks', async ({ req, body }) => {
  auth(req, 'owner');
  const name = String(body.name || '').trim().slice(0, 120), qs = Array.isArray(body.questions) ? body.questions : [];
  if (!name) throw err(400, 'Give the book a name.');
  if (!qs.length) throw err(400, 'No questions to save.');
  const id = await tx(async c => {
    const b = await c.query('insert into banks(name,meta,std) values($1,$2,$3) returning id', [name, JSON.stringify(body.report || {}), STDS.includes(String(body.std)) ? String(body.std) : '10']);
    for (const x of qs) await c.query('insert into questions(bank_id,num,kind,marks,topic,skill,text,options,answer,answer_text,images) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [b.rows[0].id, +x.num, x.kind === 'mcq' ? 'mcq' : 'written', Math.max(1, +x.marks || 1), x.topic || '', x.skill || '', String(x.text || ''), x.options ? JSON.stringify(x.options) : null, x.answer || '', x.answerText || '', JSON.stringify(Array.isArray(x.images) ? x.images : [])]);
    return b.rows[0].id;
  });
  return { id };
});
on('PATCH', 'owner/banks/:id', async ({ req, params, body }) => {
  auth(req, 'owner');
  if (body.std !== undefined) {
    if (!STDS.includes(String(body.std))) throw err(400, 'Std must be 8, 9 or 10.');
    // its papers move along, except copies that were given to another Std
    await q('update tests set std=$1, stds=(select array_agg(distinct x) from unnest(array_replace(coalesce(stds,array[std]),std,$1::text)) x) where bank_id=$2 and std=(select std from banks where id=$2)', [String(body.std), +params.id]);
    await q('update banks set std=$1 where id=$2', [String(body.std), +params.id]);
  }
  if (body.name !== undefined && String(body.name).trim()) await q('update banks set name=$1 where id=$2', [String(body.name).trim().slice(0, 120), +params.id]);
  return { ok: true };
});
// add one question by hand (MCQ or written) to a book
// deletes questions and closes the holes they leave: whatever came after moves up (papers keep their questions, they go by id)
function removeQuestions(ids) {
  return tx(async c => {
    const bs = (await c.query('select id from banks where id in (select bank_id from questions where id = any($1::int[])) order by id for update', [ids])).rows;
    const gone = (await c.query('delete from questions where id = any($1::int[]) returning bank_id,num', [ids])).rows;
    for (const b of bs) {
      const nums = Array.from(new Set(gone.filter(g => g.bank_id === b.id).map(g => g.num)));
      await c.query(`with h as (select n from unnest($2::int[]) n where not exists(select 1 from questions where bank_id=$1 and num=n))
        update questions x set num = x.num - (select count(*) from h where h.n < x.num)::int where bank_id=$1 and exists(select 1 from h where h.n < x.num)`, [b.id, nums]);
    }
    return gone.length;
  });
}
on('POST', 'owner/banks/:id/questions', async ({ req, params, body }) => {
  auth(req, 'owner');
  const b = await q('select id from banks where id=$1', [+params.id]);
  if (!b.rows.length) throw err(404, 'Book not found');
  const kind = body.kind === 'mcq' ? 'mcq' : 'written', text = String(body.text || '').trim().slice(0, 8000);
  if (!text) throw err(400, 'Type the question.');
  const o = {}; if (kind === 'mcq') { ['a', 'b', 'c', 'd'].forEach(k => { o[k] = String((body.options || {})[k] || '').slice(0, 1000); }); if (Object.values(o).filter(Boolean).length < 2) throw err(400, 'Give at least two options.'); }
  const ans = kind === 'mcq' && /^[a-d]$/.test(String(body.answer)) ? String(body.answer) : '';
  const r = await tx(async c => {
    await c.query('select id from banks where id=$1 for update', [+params.id]);
    const used = new Set((await c.query('select num from questions where bank_id=$1', [+params.id])).rows.map(x => x.num)), last = Math.max(0, ...used);
    let num = last + 1;
    if (body.num !== undefined && body.num !== '') {
      num = +body.num;
      if (!Number.isInteger(num) || num < 1 || num > last + 1) throw err(400, 'Question number must be from 1 to ' + (last + 1) + '.');
      // number taken: that question and the ones after it move down by one, up to the next free number
      if (used.has(num)) { let free = num; while (used.has(free)) free++; await c.query('update questions set num=num+1 where bank_id=$1 and num>=$2 and num<$3', [+params.id, num, free]); }
    }
    return c.query("insert into questions(bank_id,num,kind,marks,text,options,answer,answer_text,images) values($1,$2,$3,$4,$5,$6,$7,$8,'[]') returning id,num", [+params.id, num, kind, Math.min(100, Math.max(1, Math.round(+body.marks) || 1)), text, kind === 'mcq' ? JSON.stringify(o) : null, ans, String(body.answerText || '').slice(0, 8000)]);
  });
  return { id: r.rows[0].id, num: r.rows[0].num };
});
on('DELETE', 'owner/questions/:id', async ({ req, params }) => {
  auth(req, 'owner');
  const u = await q('select count(*) n from tests where qids @> to_jsonb($1::int)', [+params.id]);
  if (+u.rows[0].n) throw err(409, 'This question is used in ' + u.rows[0].n + ' paper(s). Delete those papers first.');
  await removeQuestions([+params.id]);
  return { ok: true };
});
// delete several questions of a book at once: all of them, or none if any is used in a paper
on('POST', 'owner/questions/delete', async ({ req, body }) => {
  auth(req, 'owner');
  const ids = Array.from(new Set((Array.isArray(body.ids) ? body.ids : []).map(Number).filter(n => Number.isInteger(n) && n > 0)));
  if (!ids.length) throw err(400, 'Tick at least one question.');
  const u = await q('select num from questions x where id = any($1::int[]) and exists(select 1 from tests where qids @> to_jsonb(x.id)) order by num', [ids]);
  if (u.rows.length) throw err(409, 'Nothing was deleted. Used in a paper: ' + u.rows.map(r => 'Q' + r.num).join(', ') + '. Untick these, or delete that paper first.');
  return { deleted: await removeQuestions(ids) };
});
on('DELETE', 'owner/banks/:id', async ({ req, params }) => {
  auth(req, 'owner');
  const u = await q('select count(*) n from tests where bank_id=$1', [+params.id]);
  if (+u.rows[0].n) throw err(409, 'This book is used by ' + u.rows[0].n + ' test(s). Delete those tests first.');
  await q('delete from banks where id=$1', [+params.id]);
  return { ok: true };
});
// every submitted result that has this question in it
async function resultsWith(qid) {
  const tests = (await q('select * from tests where qids @> to_jsonb($1::int)', [qid])).rows.map(testView); if (!tests.length) return [];
  const atts = (await q('select * from attempts where test_id = any($1::int[]) and submitted_at is not null', [tests.map(t => t.id)])).rows; if (!atts.length) return [];
  const qmap = await loadQuestions(Array.from(new Set([].concat(...tests.map(t => t.qids)))));
  return atts.map(a => { const t = tests.find(x => x.id === a.test_id); return { a, t, qmap, m: marksSummary(a, t, qmap) }; });
}
on('PATCH', 'owner/questions/:id', async ({ req, params, body }) => {
  auth(req, 'owner');
  const before = {}; (await resultsWith(+params.id)).forEach(r => (before[r.a.id] = r.m.obtained + '/' + r.m.totalMarks));
  if (body.answer !== undefined) {
    if (!/^[a-d]$/.test(String(body.answer))) throw err(400, 'Answer must be a, b, c or d.');
    await q("update questions set answer=$1 where id=$2 and kind='mcq'", [body.answer, +params.id]);
  }
  if (body.answerText !== undefined) await q('update questions set answer_text=$1 where id=$2', [String(body.answerText).slice(0, 8000), +params.id]);
  if (body.text !== undefined) await q('update questions set text=$1 where id=$2', [String(body.text).slice(0, 8000), +params.id]);
  if (body.marks !== undefined) await q('update questions set marks=$1 where id=$2', [Math.min(100, Math.max(1, Math.round(+body.marks) || 1)), +params.id]);
  if (body.options && typeof body.options === 'object') {
    const o = {}; ['a', 'b', 'c', 'd'].forEach(k => { o[k] = String(body.options[k] == null ? '' : body.options[k]).slice(0, 1000); });
    await q("update questions set options=$1 where id=$2 and kind='mcq'", [JSON.stringify(o), +params.id]);
  }
  // put the new marks in the saved results and in the result PDFs already sent on WhatsApp
  const now = await resultsWith(+params.id), changed = now.filter(r => before[r.a.id] !== undefined && before[r.a.id] !== r.m.obtained + '/' + r.m.totalMarks);
  if (now.length) {
    await q('update attempts a set mcq_score=x.s, mcq_total=x.t from unnest($1::int[],$2::int[],$3::int[]) as x(id,s,t) where a.id=x.id', [now.map(r => r.a.id), now.map(r => r.a.mcq_score), now.map(r => r.a.mcq_total)]);
    const st = (await q('select id,name,phone,data from students where id = any($1::text[])', [now.map(r => r.a.student_id)])).rows, shares = [];
    now.forEach(r => { const w = st.find(x => x.id === r.a.student_id); if (w) shareFor(shares, r.a, r.t, r.qmap, w); });
    await saveShares(shares);
  }
  return { ok: true, remarked: new Set(changed.map(r => r.a.student_id)).size };
});

/* tests */
on('GET', 'owner/log', async ({ req }) => { auth(req, 'owner'); return { log: (await q('select at,action,status,note from owner_log order by id desc limit 200')).rows }; });
on('GET', 'owner/tests', async ({ req, query }) => {
  auth(req, 'owner');
  const sf = STDS.includes(String(query.std)) ? String(query.std) : null;
  const tr = (await q('select t.*, b.name bank_name from tests t join banks b on b.id=t.bank_id where ($1::text is null or $1 = any(coalesce(t.stds,array[t.std]))) order by t.created_at desc', [sf])).rows;
  const total = +(await q('select count(*) n from students')).rows[0].n;
  const ac = (await q('select test_id, count(*) started, count(*) filter (where submitted_at is not null) submitted from attempts group by test_id')).rows;
  const now = Date.now();
  return { now, students: total, tests: tr.map(r => { const t = testView(r), a = ac.find(x => x.test_id === t.id) || {}; return { id: t.id, title: t.title, description: t.description, bank: r.bank_name, start: t.start, end: t.end, durationMin: t.durationMin, kind: t.kind, std: t.std, stds: t.stds, windowHours: t.window, code: t.start === null ? null : t.code, questionCount: t.qids.length, status: statusOf(t, now), started: +(a.started || 0), submitted: +(a.submitted || 0) }; }) };
});
on('POST', 'owner/tests', async ({ req, body }) => {
  auth(req, 'owner');
  const title = String(body.title || '').trim().slice(0, 150);
  const dur = Math.round(+body.durationMin);
  if (!title) throw err(400, 'Give the paper a title.');
  if (!(dur >= 1 && dur <= 300)) throw err(400, 'Duration must be between 1 and 300 minutes.');
  const nums = (Array.isArray(body.qnums) ? body.qnums : []).map(Number).filter(n => n > 0);
  if (!nums.length) throw err(400, 'Choose which questions to include, for example 1-30.');
  const r = await q('select id,num from questions where bank_id=$1 and num = any($2::int[]) order by num', [+body.bankId, nums]);
  const found = new Set(r.rows.map(x => x.num)), miss = nums.filter(n => !found.has(n));
  if (miss.length) throw err(400, 'These question numbers are not in the book: ' + miss.join(', '));
  const bk = await q('select std from banks where id=$1', [+body.bankId]);
  const stds = cleanStds(body.stds); if (body.stds && !stds.length) throw err(400, 'Tick at least one Std.');
  if (!stds.length) stds.push((bk.rows[0] && bk.rows[0].std) || '10');
  const kindT = body.kind === 'public' ? 'public' : 'private', win = kindT === 'private' && +body.windowHours === 24 ? 24 : null;
  const ins = await q('insert into tests(title,description,bank_id,qids,start_at,duration_min,code,kind,std,window_h,stds) values($1,$2,$3,$4,null,$5,null,$6,$7,$8,$9::text[]) returning id',
    [title, String(body.description || '').slice(0, 1000), +body.bankId, JSON.stringify(r.rows.map(x => x.id)), dur, kindT, stds[0], win, stds]);
  return { id: ins.rows[0].id };
});
// one paper for several Stds: the same questions and answers, ONE code. Releasing it from any Std releases it for all of them
const cleanStds = a => STDS.filter(x => (Array.isArray(a) ? a : []).map(String).includes(x));
// unused twins of this paper lying alone in one of these Stds become this paper
const absorb = (c, id, stds) => c.query("delete from tests x using tests t where t.id=$1 and x.id<>t.id and coalesce(x.stds,array[x.std]) <@ $2::text[] and x.title=t.title and x.qids=t.qids and x.kind=t.kind and x.start_at is null and not exists (select 1 from attempts a where a.test_id=x.id)", [id, stds]);
const share = async ({ req, params, body }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id), std = String(body.std || '');
  if (!STDS.includes(std)) throw err(400, 'Std must be 8, 9 or 10.');
  if (body.on === false) {
    if (t.stds.length < 2 || !t.stds.includes(std)) throw err(400, 'A paper needs at least one Std.');
    const a = await q("select 1 from attempts a join students s on s.id=a.student_id where a.test_id=$1 and coalesce(s.data->>'std','10')=$2 limit 1", [t.id, std]);
    if (a.rows.length) throw err(409, 'Std ' + std + ' students have already taken this paper, so it stays in Std ' + std + '.');
    const left = t.stds.filter(x => x !== std);
    await q('update tests set stds=$2, std=$3 where id=$1', [t.id, left, left.includes(t.std) ? t.std : left[0]]);
    return { id: t.id, stds: left };
  }
  if (t.stds.includes(std)) throw err(400, 'This paper is already in Std ' + std + '.');
  const st = statusOf(t, Date.now());
  if (st === 'closed') {
    // the exam is over for the first Std: its results stay as they are, the new Std gets the paper fresh
    const d = t.durationMin >= 1 ? t.durationMin : Math.round(+body.durationMin);
    if (!(d >= 1 && d <= 300)) throw Object.assign(err(400, 'How many minutes should the exam be? (1 to 300)'), { code: 'NEED_MIN' });
    const r = await q('insert into tests(title,description,bank_id,qids,start_at,duration_min,code,kind,std,window_h,stds) select title,description,bank_id,qids,null,$2,null,kind,$3,window_h,array[$3::text] from tests where id=$1 returning id', [t.id, d, std]);
    return { id: r.rows[0].id, fresh: true, stds: [std] };
  }
  await tx(async c => {
    await absorb(c, t.id, [std]);
    await c.query('update tests set stds=(select array_agg(distinct x order by x) from unnest(coalesce(stds,array[std]) || $2::text) x) where id=$1', [t.id, std]);
  });
  return { id: t.id, stds: (await getTest(t.id)).stds };
};
on('POST', 'owner/tests/:id/share', share);
on('POST', 'owner/tests/:id/copy', share); // pages opened before the update still use this name
// owner presses "Release code": a fresh code is made, the exam opens now and ends for everyone at the same moment
on('POST', 'owner/tests/:id/release', async ({ req, params, body }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  if (t.kind === 'public') throw err(400, 'A public paper is always open; it has no code.');
  if (body.stds && !cleanStds(body.stds).length) throw err(400, 'Tick at least one Std.');
  const want = body.stds ? cleanStds(body.stds) : t.stds, st = statusOf(t, Date.now());
  if (st === 'closed') {
    // over: the old results stay, and the ticked Stds get the same paper again with a new code, straight away
    if (!body.again) throw err(400, 'This exam is already over.');
    const d = Math.round(+body.durationMin) || t.durationMin;
    if (!(d >= 1 && d <= 300)) throw Object.assign(err(400, 'How many minutes should the exam be? (1 to 300)'), { code: 'NEED_MIN' });
    return await tx(async c => {
      await c.query('select id from tests where id=$1 for update', [t.id]);
      // asked twice (weak internet): give back the one just made
      const o = await c.query("select n.* from tests n join tests t on t.id=$1 where n.id<>t.id and n.title=t.title and n.qids=t.qids and n.kind='private' and n.stds=$2::text[] and n.duration_min=$3 and n.start_at > now() - interval '60 seconds' order by n.id desc limit 1", [t.id, want, d]);
      if (o.rows.length) { const n = testView(o.rows[0]); return { id: n.id, code: n.code, stds: n.stds, end: n.end }; }
      await absorb(c, t.id, want);
      const r = await c.query("insert into tests(title,description,bank_id,qids,start_at,duration_min,code,kind,std,window_h,stds) select title,description,bank_id,qids,now(),$2,$3,kind,$4,window_h,$5::text[] from tests where id=$1 returning *", [t.id, d, newCode(), want[0], want]);
      const n = testView(r.rows[0]); return { id: n.id, code: n.code, stds: n.stds, end: n.end };
    });
  }
  // pressing twice (slow internet, two phones) is safe: the first code stays and is shown again
  await tx(async c => {
    const cur = (await c.query('select * from tests where id=$1 for update', [t.id])).rows[0]; if (!cur) throw err(404, 'Paper not found.');
    // running already: Stds can be added, never taken away here
    const next = cur.start_at === null ? want : STDS.filter(x => want.includes(x) || testView(cur).stds.includes(x));
    await absorb(c, t.id, next);
    await c.query('update tests set stds=$2::text[], std=case when std = any($2::text[]) then std else $3 end, code=coalesce(code,$4), start_at=coalesce(start_at,now()) where id=$1', [t.id, next, next[0], newCode()]);
  });
  const n = await getTest(t.id);
  return { id: n.id, code: n.code, stds: n.stds, end: n.end };
});
// owner can stop a live exam early (everyone is auto-submitted)
on('POST', 'owner/tests/:id/stop', async ({ req, params }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  if (t.kind === 'public' || t.start === null || Date.now() >= t.end) throw err(400, 'This exam is not running.');
  await q('update tests set start_at = now(), duration_min = 0 where id=$1', [t.id]);
  return { ok: true };
});
// the result link carries a signed copy of the result, so it keeps working even if the owner later deletes the record
function snapData(a, t, qmap, st) {
  const tv = viewFor(t, a), m = marksSummary(a, tv, qmap), d = (st && st.data) || {};
  const qs = t.qids.map((id, i) => { const x = qmap[id]; if (!x || x.kind !== 'mcq') return null; const mine = (a.answers || {})[id] || '', o = x.options || {}, cut = (v, n) => String(v || '').replace(/\s+/g, ' ').slice(0, n);
    return [i + 1, mine, x.answer || '', cut(x.text, 160), cut(o[mine], 90), cut(o[x.answer], 90)]; }).filter(Boolean);
  return { n: st.name, ph: st.phone, sd: d.std || '', b: (d.batches || []).map(batchLabel), t: t.title, o: m.obtained, m: m.totalMarks, ms: a.mcq_score || 0, mt: a.mcq_total || 0, w: m.writtenCount, ws: m.writtenScore, at: new Date(a.submitted_at).getTime(), au: !!a.auto, pub: t.kind === 'public', e: tv.winEnd || tv.end || 0, q: qs };
}
// short link code for an attempt; the result copy is stored under it so the link keeps working after the record is deleted
function shareFor(items, a, t, qmap, st) {
  const code = shortId('a' + a.id); items.push({ code, data: snapData(a, t, qmap, st) }); return code;
}
async function saveShares(items) {
  if (!items.length) return;
  await q('insert into shares(code,data) select * from unnest($1::text[], $2::jsonb[]) on conflict (code) do update set data=excluded.data', [items.map(i => i.code), items.map(i => JSON.stringify(i.data))]);
}
on('GET', 'owner/roster', async ({ req, query }) => {
  auth(req, 'owner');
  const sf = STDS.includes(String(query.std)) ? String(query.std) : null;
  const st = (await q("select id,name,phone,data from students where ($1::text is null or coalesce(data->>'std','10')=$1) order by lower(name)", [sf])).rows;
  const tr = (await q("select * from tests where start_at is not null or kind='public' order by created_at desc")).rows.map(testView);
  const qmap = await loadQuestions(Array.from(new Set([].concat(...tr.map(t => t.qids)))));
  const atts = (await q('select * from attempts where submitted_at is not null order by id desc')).rows;
  const shares = [];
  const out = { batches: BATCHES, students: st.map(s => ({ id: s.id, name: s.name, phone: s.phone, std: (s.data || {}).std || '', batches: ((s.data || {}).batches || []).map(batchLabel), results: atts.filter(a => a.student_id === s.id).map(a => {
    const t = tr.find(x => x.id === a.test_id); if (!t) return null; const m = marksSummary(a, t, qmap);
    return { attemptId: a.id, testId: t.id, title: t.title, kind: t.kind, obtained: m.obtained, totalMarks: m.totalMarks, graded: m.graded, at: new Date(a.submitted_at).getTime(), pdf: shareFor(shares, a, t, qmap, s) };
  }).filter(Boolean) })) };
  await saveShares(shares);
  return out;
});
// delete one student with all of his attempts (he can log in again later and starts fresh)
on('DELETE', 'owner/students/:id', async ({ req, params }) => {
  auth(req, 'owner');
  await tx(async c => { await c.query('delete from attempts where student_id=$1', [params.id]); await c.query('delete from students where id=$1', [params.id]); });
  return { ok: true };
});
// delete several students at once: a list of ids, or every student of one Std
on('POST', 'owner/students/delete', async ({ req, body }) => {
  auth(req, 'owner');
  let ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
  if (body.std) {
    if (!STDS.includes(String(body.std))) throw err(400, 'Std must be 8, 9 or 10.');
    ids = (await q("select id from students where coalesce(data->>'std','10')=$1", [String(body.std)])).rows.map(r => r.id);
  }
  if (!ids.length) return { deleted: 0 };
  await tx(async c => { await c.query('delete from attempts where student_id = any($1::text[])', [ids]); await c.query('delete from students where id = any($1::text[])', [ids]); });
  return { deleted: ids.length };
});
// delete a single result (attempt)
on('DELETE', 'owner/attempts/:id', async ({ req, params }) => {
  auth(req, 'owner');
  await q('delete from attempts where id=$1', [+params.id]);
  return { ok: true };
});
on('DELETE', 'owner/tests/:id', async ({ req, params }) => { auth(req, 'owner'); await q('delete from tests where id=$1', [+params.id]); return { ok: true }; });

on('GET', 'owner/tests/:id/results', async ({ req, params }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  await sweep(t);
  const qmap = await loadQuestions(t.qids);
  const atts = (await q('select * from attempts where test_id=$1 order by id desc', [t.id])).rows;
  const students = (await q("select id,name,phone,data from students where coalesce(data->>'std','10') = any($1::text[]) or id = any($2::text[]) order by name", [t.stds, atts.map(a => a.student_id)])).rows;
  const questions = t.qids.map((id, i) => qmap[id] && { id, no: i + 1, kind: qmap[id].kind, marks: qmap[id].marks, text: qmap[id].text, images: qmap[id].images || [], options: qmap[id].options, answer: qmap[id].answer, answerText: qmap[id].answer_text }).filter(Boolean);
  const shares = [];
  const rows = students.map(s => {
    const mine = atts.filter(x => x.student_id === s.id);
    const a = mine.find(x => x.submitted_at) || mine[0];   // newest finished try (public papers can have many)
    const row = { studentId: s.id, name: s.name, phone: s.phone, std: s.data.std, tries: mine.length, attemptId: a ? a.id : null, pdf: a && a.submitted_at ? shareFor(shares, a, t, qmap, s) : null, state: !a ? 'not_started' : a.submitted_at ? 'submitted' : 'in_progress' };
    if (a) {
      Object.assign(row, { answers: a.answers || {}, written: a.written || {}, auto: a.auto, submittedAt: a.submitted_at ? new Date(a.submitted_at).getTime() : null, mcqScore: a.mcq_score, mcqTotal: a.mcq_total });
      if (a.submitted_at) Object.assign(row, marksSummary(a, t, qmap));
    }
    return row;
  });
  await saveShares(shares);
  return { test: { id: t.id, title: t.title, description: t.description, start: t.start, end: t.end, durationMin: t.durationMin, code: t.code, kind: t.kind, windowHours: t.window, std: t.std, stds: t.stds, status: statusOf(t, Date.now()) }, questions, rows, now: Date.now() };
});
on('POST', 'owner/tests/:id/grade', async ({ req, params, body }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id), qmap = await loadQuestions(t.qids);
  const marks = {};
  for (const [id, v] of Object.entries(body.marks || {})) {
    const x = qmap[+id]; if (!x || x.kind !== 'written' || !t.qids.includes(+id)) continue;
    const n = Number(v); if (isNaN(n) || n < 0 || n > x.marks) throw err(400, 'Marks for a question must be between 0 and ' + x.marks + '.');
    marks[id] = n;
  }
  const att = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, String(body.studentId)])).rows[0];
  if (!att) throw err(404, 'No attempt found.');
  await q('update attempts set written = coalesce(written, \'{}\'::jsonb) || $1::jsonb where id=$2', [JSON.stringify(marks), att.id]);
  return { ok: true };
});

/* ---------- dispatcher ---------- */
async function readBody(req) {
  if (req.body !== undefined && req.body !== null && req.body !== '') return typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
  if (req.method === 'GET' || req.method === 'DELETE') return {};
  const chunks = []; for await (const c of req) chunks.push(c);
  const s = Buffer.concat(chunks).toString(); return s ? JSON.parse(s) : {};
}
async function resultPdf(req, res, code) {
  const u = new URL(req.url, 'http://x');
  const fail = (c, m) => { res.statusCode = c; res.setHeader('Content-Type', 'text/plain'); res.end(m); };
  let x = null;
  if (code) { const r = await q('select data from shares where code=$1', [code]); x = r.rows[0] && r.rows[0].data; }
  else { const p = verify(u.searchParams.get('t') || ''); x = p && p.d; }   // older long links
  if (!x) return fail(404, 'This result link is not valid.');
  const pct = x.m ? Math.round(x.o / x.m * 100) : 0;
  const L = [{ t: 'I-Tech Educare', size: 22, bold: true }, { t: 'Pioneering in Excellence', size: 11 }, { t: 'Roopesh Saigaonkar   9920684403   |   Vani Saigaonkar   9833789116', size: 9 }, { rule: true, t: '' },
    { t: 'RESULT', size: 10, bold: true, gap: 6 }, { t: x.t, size: 16, bold: true },
    { t: 'Student: ' + x.n, size: 12, gap: 8 }, { t: 'Phone: ' + x.ph + (x.sd ? '     Std: ' + x.sd : ''), size: 11 }];
  if ((x.b || []).length) L.push({ t: 'Batch: ' + x.b.join('; '), size: 11 });
  L.push({ t: 'Submitted: ' + new Date(x.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) + (x.au ? ' (time up)' : ''), size: 11 });
  L.push({ rule: true, t: '' }, { t: 'TOTAL: ' + x.o + ' / ' + x.m + '   (' + pct + '%)', size: 18, bold: true, gap: 4 });
  L.push({ t: 'MCQ score: ' + x.ms + ' / ' + x.mt + (x.w ? '     Written (' + x.w + '): ' + x.ws + ' marks' : ''), size: 12 });
  const reveal = x.pub || Date.now() >= (x.e || 0);
  if ((x.q || []).length && !reveal) L.push({ rule: true, t: '' }, { t: 'Question-wise answers will appear in this same link after the exam ends at ' + new Date(x.e).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit' }) + '.', size: 11, bold: true });
  if ((x.q || []).length && reveal) {
    L.push({ rule: true, t: '' }, { t: 'MCQ answers', size: 11, bold: true, gap: 4 });
    const ok = x.q.filter(e => e[1] && e[1] === e[2]).length, blank = x.q.filter(e => !e[1]).length;
    L.push({ t: 'Correct: ' + ok + '     Wrong: ' + (x.q.length - ok - blank) + '     Not answered: ' + blank, size: 11, bold: true });
    x.q.forEach(([no, mine, right, qt, mt, rt]) => {
      const st = !mine ? 'NOT ANSWERED' : mine === right ? 'CORRECT' : 'WRONG';
      L.push({ t: 'Q' + no + '.  ' + (qt || ''), size: 10, bold: true, gap: 7 });
      L.push({ t: 'Your answer: ' + (mine ? mine.toUpperCase() + (mt ? ' - ' + mt : '') : 'not answered'), size: 10, x: 14 });
      if (mine !== right) L.push({ t: 'Correct answer: ' + String(right || '-').toUpperCase() + (rt ? ' - ' + rt : ''), size: 10, x: 14 });
      L.push({ t: 'Result: ' + st, size: 10, bold: true, x: 14 });
    });
  }
  const buf = makePdf(L);
  res.statusCode = 200; res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Disposition', 'inline; filename="' + (x.n + ' - ' + x.t).replace(/[^\w .-]+/g, '_').slice(0, 80) + '.pdf"');
  res.end(buf);
}
async function handle(req, res) {
  const send = (status, obj) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, 'http://x');
    const path = u.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
    const sm = u.pathname.match(/^\/r\/([\w-]+)\/?$/);
    if (req.method === 'GET' && sm) return await resultPdf(req, res, sm[1]);
    if (req.method === 'GET' && path === 'result-pdf') return await resultPdf(req, res);
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re); if (!m) continue;
      const body = await readBody(req), paper = req.method !== 'GET' && path.startsWith('owner/tests');
      const note = async (status, msg) => { if (paper) try { await q('insert into owner_log(action,status,note) values($1,$2,$3)', [req.method + ' ' + path, status, JSON.stringify({ std: body.std, stds: body.stds, on: body.on, again: body.again, kind: body.kind, msg })]); } catch (e) { /* never in the way */ } };
      let out; try { out = await r.handler({ req, body, params: m.groups || {}, query: Object.fromEntries(u.searchParams) }); } catch (e) { if (e.status !== 401) await note(e.status || 500, e.message); throw e; }
      await note(200, out && out.code);
      return send(200, out);
    }
    send(404, { error: 'Not found' });
  } catch (e) {
    if (e.code === 'NO_DB') return send(503, { error: e.message, code: 'NO_DB' });
    if (e instanceof SyntaxError) return send(400, { error: 'Bad request' });
    if (e.status) return send(e.status, { error: e.message, code: e.code });
    console.error(e); send(500, { error: 'Something went wrong on the server.' });
  }
}
module.exports = { handle };
