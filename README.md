# CareCircle AI

A web app for families who share someone's care. It turns a medical PDF into a summary, tasks and dates, and shows each person only what their role allows.

**[Open the live demo](https://carecircle-ai.netlify.app/)** and sign in with `demo@carecircle.ai` and `Demo1234!`. The free server sleeps when nobody uses it, so the first page can take about a minute.

**Student project with made-up patients. It is not ready for real medical data:** sign-up does not yet check that a person owns their email address. Emergency links do not end by themselves, because the card is meant to stay on a fridge, but the caregiver can cancel them at any time.

The project is set up as a TypeScript monorepo with:

- `apps/web`: React + Vite frontend
- `apps/api`: Express API
- `packages/shared`: shared types, permissions, and demo data
- `supabase/`: database migrations, seed data, and storage setup

## Live deployment

- Frontend: [https://carecircle-ai.netlify.app/](https://carecircle-ai.netlify.app/)
- Backend: deployed separately on Render
- Auth, database, and storage: Supabase

## Highlights

- Daily caregiver dashboard with AI briefing and quick actions
- Medication schedule, adherence logging, refill tracking, and interaction checks
- Care journal with AI-assisted analysis
- Document upload with OCR, summaries, and follow-up actions
- Appointments, vitals, family coordination, tasks, and emergency workflows
- Several patients per person, with a separate role for each patient: primary caregiver, co-caregiver, family member, nurse or doctor

## Tech stack

- Frontend: React 18, Vite, Tailwind CSS, Framer Motion, React Router, Chart.js
- Backend: Node.js, Express, TypeScript, Supabase integrations, OpenAI-ready service layer
- Tooling: npm workspaces, Vitest, Playwright, tsup
- Data: Supabase PostgreSQL, storage, and auth

## Quick start

1. Install dependencies:

```bash
npm install
```

2. Copy `.env.example` to `.env`, and `apps/web/.env.example` to `apps/web/.env.local`.
3. Set a real `JWT_SECRET` before starting the API.
4. Add the Supabase and frontend/backend environment variables you have available.
5. Start the app:

```bash
npm run dev
```

6. Open `http://localhost:5173/login`

Demo login:

Every demo account uses the password `Demo1234!`.

| Account | Who |
|---|---|
| `demo@carecircle.ai` | Sarah, primary caregiver |
| `james@carecircle.ai` | James, co-caregiver |
| `maria@carecircle.ai` | Maria, family member |
| `doctor@carecircle.ai` | Dr. Chen |
| `nurse@carecircle.ai` | Nina, paid nurse (demo mode only) |
| `linda@carecircle.ai` | Linda, a second family (demo mode only) |

Without a Supabase project the app runs in demo mode with three made-up patients. Sign in as the doctor to
switch between them. Demo data is kept in memory and is never saved to a real database.

If OpenAI, SMTP, or Supabase credentials are missing, the app can still run in demo-safe fallback mode.

## Scripts

At the repo root:

- `npm run dev`: start web and API together
- `npm run build`: build shared, API, and web
- `npm run test`: run API and web unit tests
- `npm run test:e2e`: run Playwright end-to-end checks
- `npm run stress --workspace @carecircle/api`: 50 people at once, heavy files and attacks, against a private copy of the server

## Environment variables

Frontend:

- `VITE_API_URL`
- `VITE_SUPABASE_URL`
- `VITE_SUPABASE_ANON_KEY`

Backend:

- `JWT_SECRET`
- `FRONTEND_URL`
- `BACKEND_URL`
- `PORT`
- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_KEY`
- `SUPABASE_STORAGE_BUCKET`
- `OPENAI_API_KEY`
- `OPENAI_MODEL`
- `SMTP_HOST`
- `SMTP_PORT`
- `SMTP_USER`
- `SMTP_PASS`
- `SMTP_FROM`

For the live frontend deployment, make sure backend `FRONTEND_URL` includes:

- `https://carecircle-ai.netlify.app`

## Project structure

```text
apps/
  api/          Express API, auth/session logic, exports, AI/document services
  web/          React app, routes, pages, shell, and tests
packages/
  shared/       Shared types, permissions, helpers, demo snapshot
scripts/        Repo helpers including the E2E runner
supabase/
  migrations/   Database schema
  seed.sql      Demo seed data
  storage.sql   Storage setup
docs/           Deployment, setup, and project notes
```

## Several patients, kept apart

One doctor, nurse or family can look after several patients. These rules keep the records apart:

1. **One record per request.** Each patient has a separate record. A request is given one record, and only after the access check. Code that runs later has no other patient's data to leak.
2. **A role per patient.** The same person can manage one patient's medicines and only follow along with another's.
3. **Refuse by default.** An unknown patient, a missing role or a cancelled invite is refused. The server never opens a different patient instead.
4. **Checked every time.** Access is looked up on each request, not stored in the sign-in token, so removing someone works at once.
5. **No guessing on changes.** If someone has several patients, a change must name the patient.
6. **A record of who tried.** Refused attempts are shown to that patient's primary caregiver.

`isolation.test.ts` reads the routes from `server.ts` and tries each private one as a person from another family, so a new route is covered as soon as it is added.

The database rules for this are in `supabase/migrations/0006_multi_patient_access.sql`. They were run on the live database on December 30, 2026.

## Testing

- Unit/integration: Vitest
- Browser checks: Playwright

The stress test found faults that the unit tests did not. One broken picture shut the whole server down, and one 28 KB PDF made everyone else wait 3 seconds. Both are fixed. With 50 people working at once on one laptop in demo mode, 0 of 4,000 replies held someone else's data. When the separation was broken on purpose, 485 of 1,000 did, so the test does notice a mistake.

Verified locally with:

- `npm run test`
- `npm run build`
- `npm run test:e2e`

## Safety and cost limits

- Health information goes to the AI only after the user agrees. They can turn this off in Settings.
- Messages that sound like an emergency or a crisis get a fixed reply with 911 or 988. The AI is not asked.
- That check follows the [warning signs listed by the US National Library of Medicine](https://medlineplus.gov/ency/article/001927.htm). On 58 made-up messages kept apart for scoring, it caught 32 of 33 emergencies (the first version caught 6) with 1 false alarm in 25 normal messages (before: 3). The same person wrote the messages and the rules, so real messages may score lower. See `apps/api/evals/emergency.json`.
- Names, contact details and ID numbers that the app recognises are removed before text is sent to the AI. This cannot catch everything.
- AI replies are checked for the expected shape. If a reply suggests changing a medicine, the app adds a note to ask the doctor or pharmacist first.
- AI calls stop at `AI_DAILY_CAP` a day in total and `AI_USER_HOURLY_CAP` an hour per user, and every call has input and output limits.
- If an AI call fails, the app says that nothing was checked. It never shows sample medical text as a real result. Sample text appears only in demo mode, when no API key is set.
- Sign-in attempts are limited to `AUTH_ATTEMPT_CAP` every 15 minutes per address.
- `access.test.ts` tries every private API route without a sign-in, and as each of 5 roles.
- Limits are kept in memory, so they reset when the server restarts. Also set a monthly spending limit with the AI provider.
- This is a student project with sample data. Do not enter real patient information.

## Deployment notes

- The frontend is intended for Netlify and uses [`netlify.toml`](./netlify.toml).
- The API is intended for Render as a separate service.
- Supabase is the source of truth for auth, storage, and database state.
- `JWT_SECRET` is required outside tests.

## Words used here

| Word | What it means |
| --- | --- |
| Access rules (row level security) | The database itself checks who may read each row, even if the app has a mistake |
| OCR | Reading the text inside a scanned page or a photo |
| Adherence | Whether medicines were taken as planned |
| Vitals | Body measurements, such as blood pressure and heart rate |
| Token (JWT) | A signed pass the server gives you when you sign in, so it knows who is asking |
| API | The part of the app on the server. The web page asks it for data |
| Migration | A file of database changes, run once and in order |
| Monorepo | Several parts of one project kept in one repository |
| Demo mode | The app running with made-up patients and no real accounts |
| Stress test | Many people using the app at the same moment, to see what breaks |

## Documentation

- [Product requirements](./docs/PRD.md)
- [Technical design, decisions and attacks tried](./docs/TRD.md)
- [Project documentation](./docs/PROJECT_DOCUMENTATION.md)
- [Deployment guide](./docs/DEPLOYMENT_GUIDE.md)
- [Supabase setup guide](./docs/SUPABASE_SETUP_GUIDE.md)
- [Secrets and GitHub setup](./docs/SECRETS_AND_GITHUB_SETUP.md)

## Security fixes made

- An early version accepted any sign-in token that was long enough. Now every token is checked.
- The server does not start without its secret signing key (`JWT_SECRET`), except in tests.
- The first data the app loads contains only what that person's role may see.
- Documents and journal notes follow the same access rules as everything else.

## Roadmap

- Further split large API route logic into smaller modules
- Add a more distinct secondary-caregiver dashboard experience
- Improve frontend code-splitting to reduce the main bundle size
- Expand Supabase-native invite, recovery, and realtime flows
