# ClassDesk — tuition class manager (demo)

Student records & fees, instant student lookup, a paper maker, **and online MCQ exams**.

## What it does
**Owner (PIN)**
- **Student Lookup / Fees** – student entries, installments, payments (phone = student's login).
- **Paper Maker** – "20 marks easy maths paper for class 9" style requests.
- **Books** – upload a question book as PDF. ClassDesk reads every question, option, picture and the answer key and tells you straight away if anything could not be read.
- **Tests** – pick a book, type question numbers (`1-30`, `1-10, 15, 40-46`), add description, date & time, duration. An exam code is generated; it appears on every student's dashboard only while the exam is live.
- **Results** – live table of who started/submitted, scores, CSV download, and marking of written answers.

**Student (phone number only, Std 10)**
- Sees upcoming tests, and the code when a test is live. Must type the code to start.
- MCQs are auto-marked; written answers are marked later by the owner.
- Fixed end time: everyone is auto-submitted when the exam window ends. Result shown immediately.
- Correct answers are revealed once the exam window has closed.

## Setup
1. Vercel → project → **Storage → Neon (Postgres)** → connect. This adds `DATABASE_URL`. Redeploy.
2. Optional env vars: `OWNER_PIN` (default `1234`), `SESSION_SECRET`.
3. Tables are created automatically on first request.

## Local run
```
npm install
DATABASE_URL=postgres://user@localhost/classdesk node dev-server.js
```

## Layout
- `index.html` – the whole front end (vanilla JS)
- `js/bookparser.js` + `vendor/pdf*.js` – PDF → questions/answers (runs in the browser)
- `api/[...path].js` → `lib/routes.js` – API; `lib/db.js` – Postgres + schema; `lib/auth.js` – signed tokens
