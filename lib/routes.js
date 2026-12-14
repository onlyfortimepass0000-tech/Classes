const { q, tx, dbUrl } = require('./db');
const { sign, verify } = require('./auth');

const OWNER_PIN = () => String(process.env.OWNER_PIN || '1234');
const GRACE_MS = 10000;                 // answers saved this long after the end time are still accepted (network lag)
const err = (status, message) => Object.assign(new Error(message), { status });
const digits = s => String(s || '').replace(/\D/g, '').slice(-10);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 6 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');

/* ---------- helpers ---------- */
function testView(r) {
  const start = r.start_at ? new Date(r.start_at).getTime() : null, end = start === null ? null : start + r.duration_min * 60000;
  return { id: r.id, title: r.title, description: r.description, bankId: r.bank_id, qids: r.qids, start, end, durationMin: r.duration_min, code: r.code };
}
const statusOf = (t, now) => (t.start === null ? 'draft' : now < t.start ? 'upcoming' : now < t.end ? 'live' : 'closed');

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
  let score = 0, total = 0;
  for (const id of qids) { const x = qmap[id]; if (x && x.kind === 'mcq') { total++; if (answers[id] && answers[id] === x.answer) score++; } }
  return { score, total };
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
  const written = test.qids.filter(id => qmap[id] && qmap[id].kind === 'written');
  const wm = att.written || {}, answers = att.answers || {};
  // an owner's own mark (if he ever adjusts one) wins; otherwise the answer is auto-marked
  const wScore = written.reduce((s, id) => s + (wm[id] !== undefined && wm[id] !== null ? Number(wm[id]) || 0 : autoMark(qmap[id].answer_text, answers[id], qmap[id].marks)), 0);
  const totalMarks = test.qids.reduce((s, id) => s + (qmap[id] ? qmap[id].marks : 0), 0);
  const mcqMarks = test.qids.reduce((s, id) => s + (qmap[id] && qmap[id].kind === 'mcq' ? qmap[id].marks : 0), 0);
  return { writtenCount: written.length, graded: true, writtenScore: wScore, totalMarks, mcqMarks, obtained: (att.mcq_score || 0) + wScore };
}
function questionForStudent(x, i) {
  return { id: x.id, no: i + 1, kind: x.kind, marks: x.marks, text: x.text, options: x.kind === 'mcq' ? x.options : null, images: x.images || [] };
}
async function examPayload(test, att, qmap) {
  const qs = test.qids.map((id, i) => qmap[id] && questionForStudent(qmap[id], i)).filter(Boolean);
  return { testId: test.id, title: test.title, description: test.description, endsAt: test.end, startedAt: new Date(att.started_at).getTime(), questions: qs, answers: att.answers || {}, now: Date.now() };
}
async function resultPayload(att, test, qmap) {
  const closed = Date.now() >= test.end, answers = att.answers || {}, wm = att.written || {};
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
async function getTest(id) {
  const r = await q('select * from tests where id=$1', [id]);
  if (!r.rows.length) throw err(404, 'Test not found');
  return testView(r.rows[0]);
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
  const id = 's' + ph;
  await q('insert into students(id,phone,name,data) values($1,$2,$3,$4) on conflict (phone) do update set name=excluded.name', [id, ph, name, '{}']);
  return { token: sign({ role: 'student', sid: id }, 12 * 3600e3), student: { id, name } };
});

on('GET', 'student/home', async ({ req }) => {
  const { sid } = auth(req, 'student');
  const st = await q('select id,name,data from students where id=$1', [sid]);
  if (!st.rows.length) throw err(401, 'Please log in again.');
  const tr = (await q('select * from tests where start_at is not null order by start_at desc limit 50')).rows.map(testView);
  const allIds = Array.from(new Set([].concat(...tr.map(t => t.qids))));
  const qmap = await loadQuestions(allIds);
  const atts = (await q('select * from attempts where student_id=$1', [sid])).rows;
  const now = Date.now(), out = [];
  for (const t of tr) {
    let a = atts.find(x => x.test_id === t.id);
    if (a && !a.submitted_at && now >= t.end) a = await finalize(a, t, qmap, { auto: true });
    const status = statusOf(t, now);
    const totalMarks = t.qids.reduce((s, id) => s + (qmap[id] ? qmap[id].marks : 0), 0);
    const item = { id: t.id, title: t.title, description: t.description, start: t.start, end: t.end, durationMin: t.durationMin, status, questionCount: t.qids.length, totalMarks, attempt: 'none' };
    if (a) {
      item.attempt = a.submitted_at ? 'submitted' : 'inprogress';
      if (a.submitted_at) { const s = marksSummary(a, t, qmap); Object.assign(item, { mcqScore: a.mcq_score, mcqTotal: a.mcq_total, obtained: s.obtained, graded: s.graded, writtenCount: s.writtenCount }); }
    }
    if (status === 'live' && item.attempt !== 'submitted') item.code = t.code; // the code appears on the dashboard when the exam opens
    out.push(item);
  }
  return { now, student: { id: st.rows[0].id, name: st.rows[0].name, std: st.rows[0].data.std }, tests: out };
});

on('POST', 'student/start', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId), now = Date.now();
  if (t.start === null || now < t.start) throw err(400, 'This exam has not started yet.');
  if (now >= t.end) throw err(400, 'This exam is over.');
  const ex = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, sid])).rows[0];
  if (ex && ex.submitted_at) throw err(400, 'You have already submitted this exam.');
  if (!ex && String(body.code || '').trim().toUpperCase() !== t.code) throw err(403, 'Wrong code. Check the code and try again.');
  const att = ex || (await q('insert into attempts(test_id,student_id,started_at) values($1,$2,now()) on conflict (test_id,student_id) do update set test_id=excluded.test_id returning *', [t.id, sid])).rows[0];
  return examPayload(t, att, await loadQuestions(t.qids));
});

on('GET', 'student/exam', async ({ req, query }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+query.testId);
  const att = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, sid])).rows[0];
  if (!att) throw err(404, 'You have not started this exam.');
  const qmap = await loadQuestions(t.qids);
  if (!att.submitted_at && Date.now() >= t.end) { const f = await finalize(att, t, qmap, { auto: true }); return resultPayload(f, t, qmap); }
  if (att.submitted_at) return resultPayload(att, t, qmap);
  return Object.assign({ state: 'inprogress' }, await examPayload(t, att, qmap));
});

on('POST', 'student/save', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId);
  if (Date.now() > t.end + GRACE_MS) return { saved: false, over: true };
  const att = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, sid])).rows[0];
  if (!att || att.submitted_at) return { saved: false, over: true };
  const qmap = await loadQuestions(t.qids);
  await q('update attempts set answers=$1 where id=$2 and submitted_at is null', [JSON.stringify(cleanAnswers(body.answers, qmap, t.qids)), att.id]);
  return { saved: true, now: Date.now() };
});

on('POST', 'student/submit', async ({ req, body }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+body.testId);
  const att = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, sid])).rows[0];
  if (!att) throw err(404, 'You have not started this exam.');
  const qmap = await loadQuestions(t.qids);
  if (att.submitted_at) return resultPayload(att, t, qmap);
  const inTime = Date.now() <= t.end + GRACE_MS;
  const fin = await finalize(att, t, qmap, { auto: !!body.auto, answers: inTime && body.answers ? cleanAnswers(body.answers, qmap, t.qids) : undefined });
  return resultPayload(fin, t, qmap);
});

on('GET', 'student/result', async ({ req, query }) => {
  const { sid } = auth(req, 'student');
  const t = await getTest(+query.testId);
  const att = (await q('select * from attempts where test_id=$1 and student_id=$2', [t.id, sid])).rows[0];
  if (!att) throw err(404, 'No result for this exam.');
  const qmap = await loadQuestions(t.qids);
  if (!att.submitted_at && Date.now() >= t.end) return resultPayload(await finalize(att, t, qmap, { auto: true }), t, qmap);
  if (!att.submitted_at) throw err(400, 'Exam still in progress.');
  return resultPayload(att, t, qmap);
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
on('GET', 'owner/banks', async ({ req }) => {
  auth(req, 'owner');
  const r = await q(`select b.id,b.name,b.created_at,b.meta,
    count(qq.id) filter (where qq.kind='mcq') mcq, count(qq.id) filter (where qq.kind='written') written,
    count(qq.id) filter (where jsonb_array_length(qq.images)>0) with_images,
    count(qq.id) filter (where (qq.kind='mcq' and qq.answer='') or (qq.kind='written' and qq.answer_text='')) no_answer,
    (select count(*) from tests t where t.bank_id=b.id) tests
    from banks b left join questions qq on qq.bank_id=b.id group by b.id order by b.id desc`);
  return { banks: r.rows.map(x => ({ id: x.id, name: x.name, createdAt: x.created_at, meta: x.meta, mcq: +x.mcq, written: +x.written, withImages: +x.with_images, noAnswer: +x.no_answer, tests: +x.tests })) };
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
    const b = await c.query('insert into banks(name,meta) values($1,$2) returning id', [name, JSON.stringify(body.report || {})]);
    for (const x of qs) await c.query('insert into questions(bank_id,num,kind,marks,topic,skill,text,options,answer,answer_text,images) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
      [b.rows[0].id, +x.num, x.kind === 'mcq' ? 'mcq' : 'written', Math.max(1, +x.marks || 1), x.topic || '', x.skill || '', String(x.text || ''), x.options ? JSON.stringify(x.options) : null, x.answer || '', x.answerText || '', JSON.stringify(Array.isArray(x.images) ? x.images : [])]);
    return b.rows[0].id;
  });
  return { id };
});
on('DELETE', 'owner/banks/:id', async ({ req, params }) => {
  auth(req, 'owner');
  const u = await q('select count(*) n from tests where bank_id=$1', [+params.id]);
  if (+u.rows[0].n) throw err(409, 'This book is used by ' + u.rows[0].n + ' test(s). Delete those tests first.');
  await q('delete from banks where id=$1', [+params.id]);
  return { ok: true };
});
on('PATCH', 'owner/questions/:id', async ({ req, params, body }) => {
  auth(req, 'owner');
  if (body.answer !== undefined) {
    if (!/^[a-d]$/.test(String(body.answer))) throw err(400, 'Answer must be a, b, c or d.');
    await q("update questions set answer=$1 where id=$2 and kind='mcq'", [body.answer, +params.id]);
  }
  if (body.answerText !== undefined) await q('update questions set answer_text=$1 where id=$2', [String(body.answerText).slice(0, 8000), +params.id]);
  return { ok: true };
});

/* tests */
on('GET', 'owner/tests', async ({ req }) => {
  auth(req, 'owner');
  const tr = (await q('select t.*, b.name bank_name from tests t join banks b on b.id=t.bank_id order by t.created_at desc')).rows;
  const total = +(await q('select count(*) n from students')).rows[0].n;
  const ac = (await q('select test_id, count(*) started, count(*) filter (where submitted_at is not null) submitted from attempts group by test_id')).rows;
  const now = Date.now();
  return { now, students: total, tests: tr.map(r => { const t = testView(r), a = ac.find(x => x.test_id === t.id) || {}; return { id: t.id, title: t.title, description: t.description, bank: r.bank_name, start: t.start, end: t.end, durationMin: t.durationMin, code: t.start === null ? null : t.code, questionCount: t.qids.length, status: statusOf(t, now), started: +(a.started || 0), submitted: +(a.submitted || 0) }; }) };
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
  const ins = await q('insert into tests(title,description,bank_id,qids,start_at,duration_min,code) values($1,$2,$3,$4,null,$5,null) returning id',
    [title, String(body.description || '').slice(0, 1000), +body.bankId, JSON.stringify(r.rows.map(x => x.id)), dur]);
  return { id: ins.rows[0].id };
});
// owner presses "Release code": a fresh code is made, the exam opens now and ends for everyone at the same moment
on('POST', 'owner/tests/:id/release', async ({ req, params }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  if (t.start !== null) throw err(400, 'This paper has already been released.');
  const r = await q('update tests set start_at=now(), code=$1 where id=$2 and start_at is null returning code', [newCode(), t.id]);
  if (!r.rows.length) throw err(400, 'This paper has already been released.');
  return { code: r.rows[0].code };
});
// owner can stop a live exam early (everyone is auto-submitted)
on('POST', 'owner/tests/:id/stop', async ({ req, params }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  if (t.start === null || Date.now() >= t.end) throw err(400, 'This exam is not running.');
  await q('update tests set start_at = now(), duration_min = 0 where id=$1', [t.id]);
  return { ok: true };
});
on('GET', 'owner/roster', async ({ req }) => {
  auth(req, 'owner');
  const st = (await q('select id,name,phone from students order by lower(name)')).rows;
  const tr = (await q('select * from tests where start_at is not null order by start_at desc')).rows.map(testView);
  const qmap = await loadQuestions(Array.from(new Set([].concat(...tr.map(t => t.qids)))));
  const atts = (await q('select * from attempts where submitted_at is not null')).rows;
  return { students: st.map(s => ({ id: s.id, name: s.name, phone: s.phone, results: atts.filter(a => a.student_id === s.id).map(a => {
    const t = tr.find(x => x.id === a.test_id); if (!t) return null; const m = marksSummary(a, t, qmap);
    return { testId: t.id, title: t.title, obtained: m.obtained, totalMarks: m.totalMarks, graded: m.graded };
  }).filter(Boolean) })) };
});
on('DELETE', 'owner/tests/:id', async ({ req, params }) => { auth(req, 'owner'); await q('delete from tests where id=$1', [+params.id]); return { ok: true }; });

on('GET', 'owner/tests/:id/results', async ({ req, params }) => {
  auth(req, 'owner');
  const t = await getTest(+params.id);
  await sweep(t);
  const qmap = await loadQuestions(t.qids);
  const students = (await q('select id,name,phone,data from students order by name')).rows;
  const atts = (await q('select * from attempts where test_id=$1', [t.id])).rows;
  const questions = t.qids.map((id, i) => qmap[id] && { id, no: i + 1, kind: qmap[id].kind, marks: qmap[id].marks, text: qmap[id].text, images: qmap[id].images || [], options: qmap[id].options, answer: qmap[id].answer, answerText: qmap[id].answer_text }).filter(Boolean);
  const rows = students.map(s => {
    const a = atts.find(x => x.student_id === s.id);
    const row = { studentId: s.id, name: s.name, phone: s.phone, std: s.data.std, state: !a ? 'not_started' : a.submitted_at ? 'submitted' : 'in_progress' };
    if (a) {
      Object.assign(row, { answers: a.answers || {}, written: a.written || {}, auto: a.auto, submittedAt: a.submitted_at ? new Date(a.submitted_at).getTime() : null, mcqScore: a.mcq_score, mcqTotal: a.mcq_total });
      if (a.submitted_at) Object.assign(row, marksSummary(a, t, qmap));
    }
    return row;
  });
  return { test: { id: t.id, title: t.title, description: t.description, start: t.start, end: t.end, durationMin: t.durationMin, code: t.code, status: statusOf(t, Date.now()) }, questions, rows, now: Date.now() };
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
async function handle(req, res) {
  const send = (status, obj) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(obj)); };
  try {
    const u = new URL(req.url, 'http://x');
    const path = u.pathname.replace(/^\/api\/?/, '').replace(/\/+$/, '');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re); if (!m) continue;
      const out = await r.handler({ req, body: await readBody(req), params: m.groups || {}, query: Object.fromEntries(u.searchParams) });
      return send(200, out);
    }
    send(404, { error: 'Not found' });
  } catch (e) {
    if (e.code === 'NO_DB') return send(503, { error: e.message, code: 'NO_DB' });
    if (e instanceof SyntaxError) return send(400, { error: 'Bad request' });
    if (e.status) return send(e.status, { error: e.message });
    console.error(e); send(500, { error: 'Something went wrong on the server.' });
  }
}
module.exports = { handle };
