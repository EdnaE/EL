# EvesLedger (EL)

Contributions and loans ledger for Nigerian cooperatives. **EL records money; it never holds it.** See `CLAUDE.md` for the rules.

## Run it on your own computer

The code lives on GitHub. To run it you need a copy of that code in a folder on your own computer: the "project folder".

### 1. Install the tools (once)

- **Node.js 22 LTS**: https://nodejs.org
- **PostgreSQL 16**: https://www.postgresql.org/download/ (remember the password you give the `postgres` user)
- **Git**: https://git-scm.com/downloads

### 2. Get the code into a folder

Open a terminal (Windows: "Git Bash" or PowerShell; Mac: Terminal), go to where you keep projects, and run:

```bash
git clone -b claude/clever-pasteur-wt6c2p https://github.com/EdnaE/EL.git
cd EL
npm install
```

That `EL` folder is the project folder. Every command below is run from inside it.

### 3. Create the database (once)

Open **SQL Shell (psql)** (installed with PostgreSQL), sign in as `postgres`, and run:

```sql
CREATE ROLE el LOGIN PASSWORD 'el';
CREATE DATABASE el_dev OWNER el;
CREATE DATABASE el_test OWNER el;
```

### 4. Settings (once)

Copy `.env.example` to a new file called `.env` in the project folder, then change `CODE_PEPPER` to any long random text. `.env` is never committed.

### 5. Run it

```bash
npm run migrate                 # set up the tables
npm run seed:demo               # demo data: "NAMA Staff Cooperative (demo)"
npm run dev                     # start the server; leave this window open
```

Open http://localhost:3000/app/nama-demo in your browser and sign in with **0803 123 4567**. The 6-digit code is printed in the terminal window running `npm run dev` (look for `[sms] ... code is`). To see it as a phone would, press F12 in Chrome and click the phone icon.

To rebuild the clickable demo page (the real member app with a stand-in server and example data, no install needed to view it): `npm run build:demo -- demo.html`.

To run the tests: `npm test`. The test run drops and rebuilds the `el_test` database. It refuses to run against a database whose name doesn't contain "test".

## What's built

| Area | Where | Notes |
|---|---|---|
| Schema (whole v1 data model) | `migrations/001_init.sql` | NUMERIC(19,4); DB triggers block UPDATE/DELETE/TRUNCATE on `ledger_entries` and `audit_log` |
| Ledger | `src/ledger/` | balance = sum of entries; member rows locked `FOR UPDATE` in id order; mistakes fixed by a reversal entry |
| Webhooks | `src/payments/webhook.ts`, `POST /webhooks/:gateway` | signature checked on raw bytes first; `UNIQUE gateway_reference` gives exactly-once; posting, receipt and audit row run in one transaction |
| Gateways | `src/gateways/` | one `PaymentGateway` interface; Paystack DVA + Monnify reserved accounts; accounts are created with the coop's split code so 100% settles to the coop |
| Repayment split | `src/ledger/incoming.ts` | overdue instalments first (oldest first), the rest to savings; used for gateway payments, manual repayments and salary deductions |
| Salary deductions | `src/deductions/`, `POST /coops/:id/deductions`, `POST /deductions/:id/post` | .xlsx or CSV; unknown staff numbers, bad amounts and repeated lines are flagged and never posted; each deduction first pays loan instalments due by the end of that month |
| Loans | `src/loans/` | apply (flat interest rate entered on each application), guarantors, N distinct approvals (no self-approval), record a payout made outside EL, equal monthly instalments |
| Billing | `src/billing/` | monthly invoice; option B/C posts one service-charge line per active member; safe to re-run |
| Reconciliation | `src/reconcile/` | EL vs gateway gross vs bank credits, to the kobo; any difference raises an alert |
| Auth | `src/auth/`, `/auth/*` | excos: password + email code; members: phone + SMS code, plus an email code on a new device; codes hashed, 10-min expiry, 5 tries, 6 wrong → 15-min lock + exco alert |
| Member import | `src/members/import.ts`, `POST /coops/:id/members/import` | .xlsx (first sheet) or CSV; all or nothing, every bad row reported; phones Excel stored as numbers are fixed up |
| SMS / email | `src/notify/` | outbox table; sending happens after commit, so a provider outage never rolls back money; Termii adapter |
| Member app | `public/app/`, `src/http/member-app.ts`, `GET /app/:slug` | installable web app (PWA), no framework, ~23 KB; sign in with phone + SMS code (email code on a new device); savings, account number to pay into with copy button, loan balance and overdue payment, recent activity; works offline with the last saved figures |
| Security headers | `src/http/app.ts` | CSP, nosniff, no framing, HSTS, no-store |

All the money test cases in CLAUDE.md are in `test/money-cases.test.ts`. CI (`.github/workflows/ci.yml`) runs the typecheck and the full suite against Postgres on every push.

## Not built yet

- Exco dashboard (screens).
- Scheduled jobs: daily reconciliation (pulling gateway settlement reports), monthly billing, retrying failed notifications. The functions exist; a scheduler doesn't.
- By-law checks on loan applications (e.g. max loan = N × savings), loan routes over HTTP, billing-option change approvals.
- A real email provider (only a console mailer exists), rate limiting. Old `.xls` files are refused (save as `.xlsx`).
- Testing against the Paystack/Monnify sandboxes. Signature checks and payload parsing follow the gateways' documented formats but have only run against fixtures here.

## Decided

- Loan interest is a **flat percentage of the principal for the whole loan**, entered on each application (0–100%), charged up front and split evenly across instalments. Example: ₦60,000 at 5% over 6 months → ₦3,000 interest, 6 × ₦10,500.
- Salary deductions **pay loans first**: instalments due by the end of the deduction month, oldest first; the rest goes to savings.
- Spreadsheets are read with `exceljs` (MIT, free). Its old `uuid` dependency is pinned to a fixed version via `overrides` in `package.json`.

## Assumptions to confirm

- A member's savings can go negative after a service charge.
- Reconciliation expects gateway fees to be reported separately: bank credits = gateway gross − fees + deductions.
