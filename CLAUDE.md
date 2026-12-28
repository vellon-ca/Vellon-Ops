# CLAUDE.md — vellon-ops

This is Vellon's own internal back-office console — used by Victor (the vendor), not by taxi-company dispatchers or drivers. Gated to a `platform_owners` allowlist (`lib/auth/guard.ts::requirePlatformOwner()`, checked with the service role so RLS never needs to expose that table to the browser).

**For shared project context** (architecture principles, revenue model, cross-repo technical learnings), see the root-level `CLAUDE.md` at `/home/victor/Documents/projects/CLAUDE.md`. This file only covers what's specific to this repo.

---

## Repo-Specific Stack Details

- Next.js 15 (App Router) + React 19 + TypeScript, Tailwind for styling.
- Server Actions (`"use server"` files named `actions.ts` per route segment) rather than API routes — every module's page is a client shell calling into its sibling `actions.ts`.
- **Its own Supabase project** — separate from the shared mgcj-app/mgcj-dashboard backend (project ref `hhsqwmftrrmtodvvuyxq`). This project owns `platform_owners`, `audit_log`, `projects`, `metric_snapshots`, `invoices`, `platform_settings`, and a private `invoices` Storage bucket for generated PDFs.
- Env vars (`.env.local`, gitignored): `NEXT_PUBLIC_SUPABASE_URL`/`NEXT_PUBLIC_SUPABASE_ANON_KEY`/`SUPABASE_SERVICE_ROLE_KEY` for vellon-ops's own project, plus `MGCJ_SUPABASE_URL`/`MGCJ_SUPABASE_SERVICE_ROLE` (and `MGCJ_STRIPE_SECRET`) for the mgcj connector.
- Migrations live in `supabase/migrations/` (numbered `000N_*.sql`, not dated like mgcj-app's). Historically applied by hand via **this project's own** Supabase SQL editor — do not confuse it with the mgcj SQL editor. **As of 2026-10-01 `supabase db push --project-ref <hub ref>` is the lane**: 0001-0008 were each verified live and then stamped with `migration repair --status applied`, so the ledger finally agrees with the repo and a push applies only genuinely new files. Before that, the ledger was **empty** — every migration had been hand-applied and none stamped, so a push would have replayed all eight against live hub data, which holds the invoicing records. Two rules follow. **Never stamp a migration you have not verified live** (a lying gate is worse than the drift it hides). And **verify with a known-bad control column**: `platform_owners.id` answered 42703 during that pass because the PK is `user_id` — the probe was wrong, not the schema, and without a control that reads as a missing table. PostgREST cannot see RLS policies, grants or comments, so those remain unverified by construction. `npm run check:migrations` (`scripts/check-migrations.mjs`, `.github/workflows/migration-drift.yml`) now gates drift in both directions against the hub, on `main` + a daily cron + manual — not on every push, because a branch is allowed to carry an unapplied migration. It needs the `SUPABASE_ACCESS_TOKEN` repository secret and no DB password; it applies no DDL. **It could not have existed before the stamping pass** — with an empty ledger it would have reported all eight files as unapplied. Proved it can go red as well as green: pointed at a different project it reports drift in both directions and exits 1. One project on purpose — the two mgcj spokes are covered by mgcj-app's own copy against its own migrations, and pointing this at a spoke would compare the wrong file list. Some features (e.g. Revenue) need migrations applied in both projects; `revenue/actions.ts`'s `missingMigrationMsg()` lists the exact files/order when a migration is missing.

---

## Architecture: hub-and-spoke

vellon-ops is built as a **hub**, with mgcj as its first **spoke** — deliberately, since the roadmap is more than one customer project eventually plugging in the same way. `lib/connectors/mgcj.ts` is a plain factory (not a shared singleton) so the pattern generalizes: each spoke gets privileged service-role access via its own connector, called from server actions only (`import "server-only"` at the top of every connector/guard file). The `projects` table (see `app/projects/`) is the hub's registry of connected spokes — currently just the one `mgcj` row.

Don't assume future spokes share mgcj's schema — the connector pattern exists precisely because they won't.

---

## Modules (`app/(app)/`)

- **`overview/`** — landing dashboard after login: revenue-at-a-glance, per-company cards, sparkline. Pulls from `revenue/actions.ts`'s functions rather than duplicating queries.
- **`revenue/`** — the Revenue module (analytics) and the cash-invoice generator/sender, both in one `actions.ts`. See "Revenue & Invoicing" below — this is the module most tied to mgcj's `rides`/`companies` schema and the most likely to break silently if that schema shifts.
- **`onboarding/`** — the only path for adding a new company today (`createCompany`/`createDispatcher`/company-settings edit). Fully manual, Victor-in-the-loop — no self-serve signup. Every mutating action here writes to `audit_log` via `lib/audit.ts::writeAudit()` with a `before`/`after` snapshot, which is genuinely useful later (see the fee-rate-history callout below) — don't skip `writeAudit` calls when adding new mutations here.

  **Staff seats are provisioned by EMAIL, not phone, since 2026-09-28.** `createAdmin` and
  `createDispatchers` both call `admin.createUser({ email, email_confirm: true })`, and
  `email_confirm` is what makes the seat usable on day one — an unconfirmed address cannot
  receive a sign-in code. Each announces the address to the mgcj signup gate via
  `rpc("allow_staff_email")` **before** calling `createUser`; that gate rejects any email
  account creation with no unexpired slip.

  Measured 2026-09-28: the hook does **not** currently fire for the Admin API, so the slip is
  insurance against undocumented behaviour changing rather than something load-bearing today.
  Keep it, and keep it **first** — after `createUser` it would be too late, and the failure
  would surface as GoTrue rejecting the address rather than as a missing slip.

  These are two of the **four** credential-write sites that move together; the other two are
  mgcj-app's `create-staff-account` and `update-staff-account`. See that repo's CLAUDE.md —
  missing `create-staff-account` lets an admin mint a dispatcher who then cannot sign in at
  all.
- **`companies/`** — read-only roster view of onboarded companies (`components/companies/CompaniesDashboard.tsx`).
- **`tab/`** — the tab: what each company owes on cash and business-account rides. Lines live on the spoke
  (mgcj `company_fee_ledger`, `20261226010000` + `20261226020000`); every amount is worked out in the database,
  never here. Design: `mgcj-app/.claude/notes/company-fee-collection-design.md` §8.
  - From the tab's first month, `computeInvoiceRows()` reads everything payable from it and refuses if the total
    differs by a cent. Sending an invoice (or marking it sent/paid) closes the month, and is refused while the
    company's tab does not match its rides.
  - `app/api/cron/tab-alert` (Vercel Schedules in `vercel.json`, daily; Cron Jobs is deprecated) emails the platform owners while a problem is open or the
    nightly check is late. Needs `CRON_SECRET` in Vercel; without it no alert goes out.
  - `lib/feePaymentCheck.ts` compares Vellon's own Stripe account with the tab, every morning in `tab-alert` and on "Run the checks now".
    It has no imports so mgcj-app's `company-fee-payment-check-test.cjs` can run it. It records only a payment the tab missed.
  - From the tab's first month nobody marks an invoice paid: payments are recorded on the tab, and `settleInvoices()` marks a sent
    invoice paid once they cover its month.
  - `lib/invoices.ts` makes and sends invoices, by hand and by itself (`runDueInvoices()`: `api/cron/fee-invoices`, called by mgcj's hourly
    charge job, and `tab-alert`). **It does not check who is asking: never export it from a "use server" file.** Tested by mgcj-app's
    `ops-invoice-auto-test.cjs`, with the hub in memory.
  - Never raise SQLSTATE `40001` from a function called through PostgREST: it retries until it times out.
- **`health/`** — system health checks against the mgcj project: pg_cron job status/failures, table bloat (`cron.job_run_details`/`net._http_response` — see the root CLAUDE.md's "Supabase DB size" note), and a set of ad hoc "detector" queries (`Detector` type) for data-consistency issues.
- **`configuration/`** — a list of settings, each its own sub-page (a new one = a row in `page.tsx` + a folder). `invoice-details/`, `fee-tax/`, `countries/`. Invoice details: `platform_settings` (legal name, business number, HST number, mailing address, payment instructions) — feeds directly into invoice PDFs, see below.

---

## Revenue & Invoicing (`revenue/actions.ts`)

- All numbers are derived from mgcj's `rides`/`companies` tables via the `ops_revenue` Postgres RPC (defined in the **mgcj** project, `mgcj-app/supabase/migrations/20260714_ops_revenue.sql`, most recently updated by `20260719_ride_fee_percent_snapshot.sql`) — there is no revenue ledger of its own here. `fetchRevRows()` is the one call site; everything else (Overview cards, byCompany/byMonth breakdowns, invoice generation) reduces over its rows.
- **Never add amounts across currencies.** Every report row and invoice carries `currency` (mgcj `20261224010000`, hub `0015`); a missing one is refused, never read as CAD. Format with `lib/money.ts` (currency is required). The only conversion is the Revenue/Overview combined total, at Bank of Canada rates (`lib/fx.ts`), display only.
- **Countries**: details in `lib/countries.ts`, which must match mgcj's `countries` / `country_time_zones`; open or closed is `countries.is_open`, per project, switched in Configuration > Countries. Its checklist is a guide and never blocks. Sending a non-CAD invoice is blocked until there is a way to collect it.
- **Time axis**: `rides.completed_at`, frozen once on the transition into `'completed'` — never `updated_at` (see root CLAUDE.md's "Never bucket revenue/invoicing off `updated_at`" learning; this was a real production bug, not a hypothetical).
- **Fee rate**: as of 2026-07-19, `ops_revenue` sums each ride's own frozen `platform_fee_percent_at_completion`, not the company's live `platform_fee_percent` — a company's rate change now only affects rides completed after the change (see root CLAUDE.md's matching learning). `fee_percent` returned by the RPC is a **blended, display-only** value (`fee_total / fares_total`); never re-derive a dollar amount from `fares_total * fee_percent` — always use the RPC's own `fee_total`/`amount_due` accumulation, since a mid-period rate change makes `fee_percent` a blend that can't reconstruct the true per-ride total.
- **Invoices** (`invoices` table, this project's own DB): one row per company × month, generated as `draft` from live mgcj data by `generateInvoices()`. `draft` invoices are freely regenerable; `sent`/`paid` invoices are locked (excluded from regeneration) and keep whatever `fee_percent`/`amount_due` they were snapshotted with at generation time — this is what makes them a stable historical record even if mgcj's live data or fee rates change later.
- **PDF generation** (`lib/pdf/invoice.ts`, via `pdf-lib`) and **email delivery** (`lib/email/invoiceEmail.ts`, via Resend, sent as `Vellon <billing@vellon.ca>`) both read from the already-snapshotted `invoices` row, company billing info (from mgcj), and `platform_settings` (this project) — never recompute fare/fee numbers at send time.
- **Reconstructing historical fee-rate changes**: if a company's `platform_fee_percent` is ever edited, `onboarding/actions.ts`'s `updateCompanySettings()` writes a `company.update` `audit_log` entry with both `before` and `after` values and a timestamp — this is the *only* record of "what was the rate on date X" outside of whatever gets frozen onto rides going forward. Useful precedent if a future backfill/reconciliation ever needs to reconstruct a rate-change history.

---

## Known Local Issues / WIP

- No automated tests (no test runner configured).
- No CLAUDE.md existed for this repo before 2026-07-19 — if you find stale detail here, it likely just hasn't been updated yet rather than being deliberately wrong; fix it when you notice it drifting from the code.

---

## CI (`.github/workflows/`)

- **`secret-scan.yml`** — gitleaks over full history.
- **`build.yml`** — `npm ci` + `npm run build` + `npm run typecheck`. Runs with **dummy**
  env and needs no secrets: every route is dynamic (server-rendered on demand), so nothing
  queries Supabase or Stripe while compiling. The dummy `MGCJ_STRIPE_SECRET` still starts
  with `sk_` because `lib/connectors/mgcj.ts` throws otherwise, by design.

No `--no-lint` flag: ESLint is not a dependency and there is no config, so `next build` runs
no linting and the CI command stays byte-identical to what Vercel runs. (Note `next lint`
drops into an interactive setup prompt, which would hang a runner — don't add it casually.)

Typecheck is a separate step from the build so a type error reports as a type error.

---

## Deployment

Vercel project `vellon-ops`, scope `victor-onyebuchi-s-projects` (a **personal** Vercel
account hosting an org repo — works, but it is the same identity split that GitHub just
closed, and it is on the consolidation list). Production branch `main`; every branch push
also builds a Preview.

**Node is pinned by `engines.node` in `package.json`, not by the Vercel project setting.**
Vercel reads `engines`, and so does CI via `node-version-file`. Don't add a `.nvmrc` —
Vercel does not read one, so it would be a second copy free to drift from the value
actually used.

**Moving the repo to a GitHub org silently breaks deployment** (hit 2026-09-21, on the
move to `vellon-ca`). The Vercel GitHub App is installed per account/org and does **not**
follow a transferred repo, so the project keeps showing the old path, keeps reporting as
connected, and simply receives no events. There is no error anywhere — pushes just stop
producing deployments, while GitHub Actions checks stay green because they moved correctly.

Diagnosing it: compare the newest deployment's age against the last push
(`npx vercel ls`). A gap is the whole signal. `npx vercel git connect` fails with
"Make sure there aren't any typos and that you have access to the repository if it's
private" — which is what a missing org-level app installation looks like, not a typo.

Fixing it: install/configure the Vercel GitHub App on the org
(`github.com/apps/vercel` → Configure → the org → grant repository access), then reconnect
the project's Git repository. **Reconnecting loses nothing** — environment variables,
domains and deployment history live on the project, including the sensitive
`MGCJ_STRIPE_SECRET` records that cannot be read back. Re-check the production branch
afterwards.
