# EvesLedger (EL)

Contributions and loans ledger for Nigerian cooperatives. **EL records money; it never holds it.** See `CLAUDE.md` for the rules.

## Run it locally

Needs Node 20+ and PostgreSQL 16.

```bash
npm install
cp .env.example .env            # then fill in values
createdb el_dev && createdb el_test
npm run migrate                 # uses DATABASE_URL
npm run dev                     # http://localhost:3000/healthz
npm test                        # uses TEST_DATABASE_URL (default postgres://el:el@localhost:5432/el_test)
```

The test run drops and rebuilds the test database's schema. It refuses to run against a database whose name doesn't contain "test".

## What's built

| Area | Where | Notes |
|---|---|---|
| Schema (whole v1 data model) | `migrations/001_init.sql` | NUMERIC(19,4); DB triggers block UPDATE/DELETE/TRUNCATE on `ledger_entries` and `audit_log` |
| Ledger | `src/ledger/` | balance = sum of entries; member rows locked `FOR UPDATE` in id order; mistakes fixed by a reversal entry |
| Webhooks | `src/payments/webhook.ts`, `POST /webhooks/:gateway` | signature checked on raw bytes first; `UNIQUE gateway_reference` gives exactly-once; posting, receipt and audit row run in one transaction |
| Gateways | `src/gateways/` | one `PaymentGateway` interface; Paystack DVA + Monnify reserved accounts; accounts are created with the coop's split code so 100% settles to the coop |
| Repayment split | `src/ledger/incoming.ts` | overdue instalments first (oldest first), the rest to savings |
| Salary deductions | `src/deductions/`, `POST /coops/:id/deductions`, `POST /deductions/:id/post` | unknown staff numbers, bad amounts and repeated lines are flagged and never posted |
| Loans | `src/loans/` | apply, guarantors, N distinct approvals (no self-approval), record a payout made outside EL, flat-interest schedule |
| Billing | `src/billing/` | monthly invoice; option B/C posts one service-charge line per active member; safe to re-run |
| Reconciliation | `src/reconcile/` | EL vs gateway gross vs bank credits, to the kobo; any difference raises an alert |
| Auth | `src/auth/`, `/auth/*` | excos: password + email code; members: phone + SMS code, plus an email code on a new device; codes hashed, 10-min expiry, 5 tries, 6 wrong → 15-min lock + exco alert |
| Member import | `src/members/import.ts`, `POST /coops/:id/members/import` | CSV (save the Excel register as CSV); all or nothing, every bad row reported |
| SMS / email | `src/notify/` | outbox table; sending happens after commit, so a provider outage never rolls back money; Termii adapter |
| Security headers | `src/http/app.ts` | CSP, nosniff, no framing, HSTS, no-store |

All the money test cases in CLAUDE.md are in `test/money-cases.test.ts`. CI (`.github/workflows/ci.yml`) runs the typecheck and the full suite against Postgres on every push.

## Not built yet

- Member PWA and exco dashboard (screens). The API is ready for the balance page.
- Scheduled jobs: daily reconciliation (pulling gateway settlement reports), monthly billing, retrying failed notifications. The functions exist; a scheduler doesn't.
- By-law checks on loan applications (e.g. max loan = N × savings), loan routes over HTTP, billing-option change approvals.
- A real email provider (only a console mailer exists), rate limiting, reading `.xlsx` directly.
- Testing against the Paystack/Monnify sandboxes. Signature checks and payload parsing follow the gateways' documented formats but have only run against fixtures here.

## Assumptions to confirm

- Loan interest is **flat, per year, charged up front** (principal × rate × months/12), split evenly across instalments. Change `buildSchedule` if NAMA's by-laws say otherwise.
- Salary deductions go **to savings only**. Loan deductions are not split out yet.
- A member's savings can go negative after a service charge.
- Reconciliation expects gateway fees to be reported separately: bank credits = gateway gross − fees + deductions.
