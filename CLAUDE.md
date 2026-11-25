# EvesLedger (EL)

Contributions and loans system for Nigerian cooperatives. First customer: NAMA Staff Cooperative (free 3-month pilot, ~400 members). Solo developer, ~₦1m budget, so prefer simple, cheap, boring tech.

## The one rule

**EL records money; it never holds it.** Members pay into their own gateway account number (Paystack dedicated virtual account or Monnify reserved account). The gateway settles 100% into the cooperative's own bank account via split/sub-account. EL only receives the webhook and posts it to the ledger. Never write code that moves money into or out of an EL-owned account, pays out, or earns interest. Loan payouts are made by the cooperative's signatories outside EL and only *recorded* in EL.

## Stack (default; change here if decided otherwise)

- Backend: Node.js + TypeScript (Fastify or NestJS), one codebase serving the API, exco dashboard and member web app (PWA, mobile-first)
- Database: PostgreSQL, migrations in the repo
- SMS: a Nigerian SMS provider (e.g. Termii) behind one interface; WhatsApp later
- Payments: Paystack first, Monnify second, both behind one `PaymentGateway` interface so either can be swapped
- Tests: unit + integration against the gateway sandbox; money tests must pass before any merge
- Environments: dev (local) → staging (gateway test mode) → production (live keys). Secrets only in env vars, never committed

## Money-safety rules (non-negotiable)

1. Amounts are `NUMERIC(19,4)` in the DB and a decimal type in code. Never floats.
2. Every posting (payment, repayment split, charge, correction) runs in one DB transaction: all or nothing.
3. Exactly once: `payment_events.gateway_reference` is UNIQUE; a duplicate webhook is rejected, not credited twice.
4. Verify the gateway's webhook signature before doing anything; reject and log invalid ones.
5. Ledger entries are never updated or deleted, only reversed with a new entry.
6. A member's balance = sum of their ledger entries. Any cached balance is reconciled daily.
7. Concurrent postings for one member: lock the member row first (`SELECT … FOR UPDATE`), always in a consistent order.
8. Daily reconciliation job: EL totals vs gateway settlement report vs bank statement; any difference raises an alert.
9. Every user action writes to `audit_log` (actor, action, item, time). Nobody can delete audit rows.
10. Parameterised queries only. Output encoding + CSP on all pages.

## Data model (v1)

| Table | Key rules |
|---|---|
| cooperatives | bank account details, billing option (A coop pays / B members pay / C split + ratio), `cvn` (nullable, national registry number) |
| members | unique phone and staff number per cooperative, status, `coop_id` (nullable, national CoopID), email (nullable) |
| virtual_accounts | unique account number; one active per member; gateway name |
| ledger_entries | amount > 0, type from fixed enum (contribution, deduction, loan_repayment, service_charge, reversal…), unique reference, member, date |
| payment_events | raw webhook payload, unique gateway reference, processed flag |
| deduction_uploads / deduction_lines | monthly salary-deduction schedule; unknown staff numbers flagged, never posted |
| loans | amount, rate, schedule, status enum; guarantors; linked approvals |
| approvals | one row per approver per item (loans, billing changes) |
| invoices | monthly EL bill: active members × rate, billing option, paid status |
| audit_log | append-only |

Index ledger_entries on (member_id, entry_date).

## Users and auth

Roles: member, treasurer, secretary, president, loan_committee, el_support. Members see only their own records; excos see only what their role needs.
- Sign-up: email confirmed with a 6-digit code (members without email: SMS code, add email later).
- Excos: password + email code on every login.
- Members: phone + one-time code; email code on a new device, plus an alert email.
- Codes expire in 10 min, 5 tries, stored hashed; 6 wrong codes → 15-min lock + exco alert.

## Billing

One monthly invoice to the cooperative: active members × rate (default ₦150). Option B/C adds one "Service charge" ledger line per member per month. ₦0 per transfer, ever. Changing the option needs exco approval, starts next month and notifies members.

## Build order (2-week sprints)

1. Foundations: auth with email verification, roles, cooperative setup, member import from Excel
2. Money in: virtual accounts, webhook receiver with signature check, exactly-once ledger posting (demo: ₦100 test transfer lands on the right member)
3. Salary-deduction upload + matching, SMS receipts, member balance page
4. Exco dashboard (paid / owing / arrears), reminders, audit log view
5. Loans: apply, by-law checks, guarantors, 2–3 approvals, schedule, repayment split (overdue instalment first, rest to savings)
6. Billing options + invoices, statements, AGM reports, daily reconciliation, registry-ready member export (CVN/CoopID)
Then hardening: full tests, security fixes, backups (RPO 5 min, RTO 1 h), NAMA user acceptance testing.

Out of scope for v1: private vaults, group pots, ajo for non-cooperatives, payouts through the app, investments, random-winner contests.

## Money test cases that must always pass

- Member pays ₦10,000 → one ledger entry, balance +₦10,000, receipt sent, audit row
- Same webhook twice → second rejected, balance changes once
- Failure halfway through a repayment split → full rollback, balance unchanged, error logged
- Two payments for one member at the same moment → both recorded, balance correct
- Webhook with bad signature → rejected and logged, nothing recorded
- Deduction schedule with unknown staff number → flagged, nothing posted
- Month-end → EL total = gateway settlement + deductions, to the kobo

## Definition of Done

Code in Git and reviewed (money/security code by a human reviewer); unit + integration tests pass including the money cases it touches; works on staging in gateway test mode; actions written to audit log; help text updated.

## Working style

Small PRs, one feature each. Write the tests with the feature. Ask before adding a new dependency or service that costs money. Look: deep purple with gold highlights, big clear numbers, the one action each user needs most on top; must work on cheap Android phones on slow data.
