# Jobrx

_Formerly Job Search Autopilot; live at https://jobrx.ai. The repo and package keep the old name._

Private, self-hosted job search pipeline: discover → score → prepare → approve → track.
Every application needs your approval in the admin UI, and every status change is logged.

Current milestone: **M4 — Matching** (Claude scores each saved job against your profile and criteria).

## Local setup

Requires Node 24+, pnpm 10, and Docker Desktop (for local Supabase).

```bash
pnpm install
pnpm db:start                 # local Supabase in Docker
pnpm setup:local              # creates a test owner, writes .env.local (keys + owner login)
pnpm dev                      # http://localhost:3000/app (sign in at /login)
```

The local owner's email and password are in `.env.local` (`LOCAL_OWNER_EMAIL`/`LOCAL_OWNER_PASSWORD`).
For a hosted project, create the owner in the dashboard, set `OWNER_USER_ID`, and run `pnpm owner:set`.

Public sign-ups are disabled; the owner account is created by an admin.

## Code layout

```
app/                     UI only: pages, server actions, route handlers (Next.js)
server/
  modules/<domain>/      one folder per business domain (companies, criteria, jobs, discovery, runs, …)
    *.service.ts         the module's public API: use cases and business rules
    *.repository.ts      the only code that queries Supabase, one per table
    *.ts                 pure domain rules (no I/O), unit-tested
  integrations/          clients for external APIs (Greenhouse/Lever/Ashby today)
  auth/                  owner checks and sessions
  db/                    Supabase clients and generated types (pnpm db:types)
  core/                  shared errors
components/ui/           shadcn/ui components (Base UI + Tailwind); add more with `pnpm dlx shadcn@latest add <name>`
shared/                  pure helpers with no I/O (text, format, env)
workers/                 deployable entry points, one per Railway service
```

Rules: pages and actions call `ownerContext()` and then services, never Supabase. A module uses another
module only through its `*.service.ts`. Services take the database client as a parameter, so the same code
runs as the signed-in owner (RLS) in the web app and as the service role in workers.

## Workers

```bash
pnpm worker:pipeline          # discover, then per user match → prepare → notify (reads .env.local)
pnpm worker:discover          # discovery only
pnpm worker:match             # matching only
pnpm worker:prepare           # prepare only [--limit N]
pnpm worker:notify            # notification email only
pnpm import:profile           # one-time: facts, master resume and criteria from data/old
pnpm apply:filters            # re-apply discovery filters to saved jobs
```

Each worker takes whatever is waiting in the database, for every user, so running one twice is
harmless. In production each worker is its own Railway cron service, all built from `Dockerfile.worker`
(schedule in UTC, restart policy Never); their settings live on Railway, not in a repo file:

| Service | Cron | Start command | Variables |
|---|---|---|---|
| `discover` | `0 */6 * * *` | `pnpm worker:discover` | Supabase |
| `match` | `*/15 * * * *` | `pnpm worker:match` | Supabase, `ANTHROPIC_API_KEY` |
| `prepare` | `5-59/15 * * * *` | `pnpm worker:prepare` | Supabase, `ANTHROPIC_API_KEY` |
| `notify` | `10-59/15 * * * *` | `pnpm worker:notify` | Supabase, `RESEND_API_KEY` |

The values are Railway shared variables; each service references the ones it needs (`${{shared.NAME}}`).
Supabase means `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`.

When changing the discover cron, also set `settings.discover_interval_minutes` (default 240) so Health knows what
"late" means: it flags a source after two missed runs plus 30 minutes. Both services need `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY`, plus `ANTHROPIC_API_KEY` for matching and prepare and `RESEND_API_KEY` for
notify (Railway blocks SMTP, so it sends through Resend; locally `JOB_INBOX_PASSWORD` over SMTP also works).
A stage whose variable is missing is skipped.
To start a worker off schedule, use **Run now** on `/admin/health`. It needs `RAILWAY_TOKEN` on Vercel: a project
token for the production environment (Railway > project Settings > Tokens). Without it the buttons stay disabled.
Railway logs are private; GitHub Actions only runs CI. Board failures are recorded per board and shown
on `/admin/health`; a board that fails twice in a row is retried at most every 2 hours.

**Alerts** (`server/modules/alerts`) email the owner through Resend when something breaks, and again when it clears:
a cron that failed or is late, approved applications waiting 30 minutes with every runner offline, repeated
Claude API errors (or 10+ jobs failing to score in a day), the database past 400 MB or worker egress on pace past
3.5 GB a month (Free plan: 500 MB, 5 GB), and statement timeouts at 3+ separate times in a day (a burst within a minute counts once). Each problem is emailed at most every
6 hours. The notify worker checks every 15 minutes and discover every 6 hours (each needs `RESEND_API_KEY`); a
daily Vercel cron (`/api/cron/watch`, signed with `CRON_SECRET`) sends a health digest with the numbers, so a
silent Railway is noticed too. Workers save what they download from Supabase per day (`ops_egress`) and queries
the statement timeout cancels (`ops_events`); the web app's and runners' egress isn't counted, hence the margin.

### Apply runner (your computer only)

**The desktop app** (`desktop/`) is the easy way: the runner in your menu bar (the tray on Windows), for Mac and
Windows, from [GitHub Releases](https://github.com/henrymalik19/jobrx/releases/latest). It has its own sign-in
window, opens at login, tells you when a form is ready to submit (click to bring its tab to the front), and has
Pause, LinkedIn on or off, the log, and Sign out in its menu. It finds the database through `/api/runner/config`,
so it needs no settings file. Its data (session, Chrome profile, run records) lives in the app's own folder:
`~/Library/Application Support/Jobrx/runner` on a Mac, `%APPDATA%\Jobrx\runner` on Windows.

- **Releasing:** tag it, and the Desktop app workflow builds both and publishes the release.
  Installed apps see it within 6 hours, or at once from Check for updates.
  ```bash
  git tag desktop-v0.1.1 && git push origin desktop-v0.1.1
  ```
- **Updating:** choose Install update in the menu. On Windows the installer replaces the app. On a Mac the disk
  image opens; drag Jobrx into Applications (Replace).
- **Not signed by Apple yet:** the first time on a Mac, open it, then allow it under System Settings > Privacy &
  Security > Open Anyway. Updates downloaded by the app open without that. Windows shows SmartScreen once
  (More info > Run anyway).
- **Trying it from the repo:** `cd desktop && npm install && npm start`. `JOBRX_USER_DATA=<folder>` keeps it apart
  from the installed app, and `JOBRX_APP_URL` points it at another web app.

**From the repo:**

```bash
pnpm worker:apply             # fills approved Greenhouse applications in Chrome; Ctrl+C to stop
```

It never runs on Railway: it uses your IP and a visible Chrome window, and stops for you at anything a
person should do (CAPTCHAs, unanswered questions). It needs Google Chrome installed and only
`SUPABASE_URL` and `SUPABASE_ANON_KEY` (public values). To apply for real, put the production ones in
`.env.apply` (it overrides `.env.local`); leave it out to work against local Supabase.

The first run asks for your app email and password and keeps only the refreshable session in
`data/apply-session.json` (delete it to sign out). Chrome uses its own profile in `data/apply-chrome`,
so sites you sign into there (Workday, say) stay signed in. On a supervised platform it fills the form,
saves a screenshot, and waits up to 30 minutes for you to click Submit (an hour when a step is yours, like
an assessment); Settings shows each platform's clean-submit streak and, once earned, lets it submit on its own.

Each attempt is recorded in `data/apply-debug` (step log, screenshots, the form's HTML) and uploaded when it
ends, so **Admin > Runs** shows it by person and job: a checklist of every field filled, couldn't fill or not on
the form, and the screenshots in fixed slots. Ctrl+C (or the terminal closing) moves the application it had
open to Runner stuck; restart it after pulling changes.

## Checks

```bash
pnpm typecheck && pnpm lint && pnpm test   # unit
pnpm test:db                                # RLS + transition tests against local Supabase
```

## How access works

- **RLS on every table.** Policies allow only the user whose id is in the `owner` table
  (`is_owner()`). Anonymous users have no table grants at all.
- **Workers** use the service role key server-side; it bypasses RLS and is never sent to the browser.
- **Admin pages** (Users, a user's applications, Runs) read every user's rows the same way, through
  `adminContext()` after the owner check, and only read. Every other page reads only your own rows.
- **Status changes** go only through `transition_application()` (wrapped by `lib/transition.ts`).
  Allowed moves live in the `status_transitions` table. A trigger rejects raw `UPDATE`s of
  `applications.status`, and each change writes an `events` row with its cause.
- **`public_status`** view exposes title, company, URL, status and dates only. It is not granted to
  `anon`/`authenticated`; each user's public page (`/u/<handle>`, handle picked in Settings) reads it server-side when their `public_page_enabled` is true; `/` is a plain home page.

## Deploying (when ready)

1. Create a Supabase project, then `pnpm exec supabase link --project-ref <ref>` and
   `pnpm exec supabase db push`. In the dashboard, turn off email sign-ups.
2. Create the owner user, set env vars in Vercel (see `.env.example`), run `pnpm owner:set`
   against the hosted project.
3. Import the repo in Vercel; add the same secrets to GitHub Actions.
