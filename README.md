# I-Tech Educare — *Pioneering in Excellence*

Online tests for tuition classes.

**Students:** enter name + phone → wait on the page → when the owner releases the code it appears → type it → exam starts (MCQ + written). Everyone is auto-submitted at the same moment when time ends. MCQ result shown immediately.

**Owner (PIN):**
- **Books** – upload a question book PDF (questions, pictures and answer key are read automatically, with a check report).
- **Papers** – pick question numbers (e.g. `1-30`) → paper + answer key (printable). **Release code** makes a fresh code and opens the exam; **Stop** ends it early. Results, marking of written answers.
- **Students** – everyone who logged in, with their marks.

## Setup
Vercel → Storage → Neon (gives `DATABASE_URL`). Optional env: `OWNER_PIN` (default `1234`), `SESSION_SECRET`.

## Local
`DATABASE_URL=postgres://… node dev-server.js`

## Pages
- Students: `/`  (name + phone)
- Owner: `/#/owner`  (PIN) — not linked from the student page
