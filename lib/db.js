const { Pool } = require('pg');
let pool = null, ready = null;
const dbUrl = () => process.env.DATABASE_URL || process.env.POSTGRES_URL || process.env.POSTGRES_URL_NON_POOLING || '';
const SCHEMA = `
create table if not exists settings(key text primary key, value text);
create table if not exists students(id text primary key, phone text unique not null, name text not null, data jsonb not null);
create table if not exists banks(id serial primary key, name text not null, created_at timestamptz default now(), meta jsonb default '{}');
create table if not exists questions(id serial primary key, bank_id int not null references banks(id) on delete cascade, num int not null, kind text not null, marks int not null default 1,
  topic text default '', skill text default '', text text not null, options jsonb, answer text default '', answer_text text default '', images jsonb default '[]');
create index if not exists questions_bank on questions(bank_id, num);
create table if not exists tests(id serial primary key, title text not null, description text default '', bank_id int not null references banks(id), qids jsonb not null,
  start_at timestamptz not null, duration_min int not null, code text not null, created_at timestamptz default now());
create table if not exists attempts(id serial primary key, test_id int not null references tests(id) on delete cascade, student_id text not null, started_at timestamptz not null,
  submitted_at timestamptz, auto boolean default false, answers jsonb default '{}', mcq_score int, mcq_total int, written jsonb default '{}', unique(test_id, student_id));
alter table tests alter column start_at drop not null;
alter table tests alter column code drop not null;
delete from students where data ? 'total';
create table if not exists shares(code text primary key, data jsonb not null, created_at timestamptz default now());
alter table tests add column if not exists kind text not null default 'private';
alter table attempts add column if not exists ends_at timestamptz;
alter table attempts drop constraint if exists attempts_test_id_student_id_key;
create unique index if not exists attempts_private_uq on attempts(test_id, student_id) where ends_at is null;
alter table banks add column if not exists std text not null default '10';
alter table tests add column if not exists std text not null default '10';
alter table tests add column if not exists window_h int;
alter table tests add column if not exists stds text[];
update tests set stds=array[std] where stds is null;
create table if not exists owner_log(id serial primary key, at timestamptz not null default now(), action text not null, status int not null, note text);
`;
function noDb() { const e = new Error('The database is not connected yet. Add Neon under Vercel > Storage and redeploy.'); e.code = 'NO_DB'; e.status = 503; return e; }
function init() {
  if (!dbUrl()) throw noDb();
  if (!pool) {
    const u = dbUrl();
    pool = new Pool({ connectionString: u, ssl: /localhost|127\.0\.0\.1|\/var\/run|%2F/.test(u) ? false : { rejectUnauthorized: false }, max: 3 });
  }
  if (!ready) ready = pool.query(SCHEMA).catch(e => { ready = null; throw e; });
  return ready;
}
async function q(text, params) { await init(); return pool.query(text, params); }
async function tx(fn) {
  await init(); const c = await pool.connect();
  try { await c.query('begin'); const r = await fn(c); await c.query('commit'); return r; }
  catch (e) { try { await c.query('rollback'); } catch (_) {} throw e; }
  finally { c.release(); }
}
module.exports = { q, tx, dbUrl, init };
