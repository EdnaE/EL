-- EvesLedger v1 schema.
-- Money is NUMERIC(19,4) in naira. Ledger and audit tables are append-only (enforced by triggers below).

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------- append-only guard
CREATE FUNCTION forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END $$;

-- ---------------------------------------------------------------- cooperatives
CREATE TABLE cooperatives (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                  text NOT NULL,
  bank_name             text,
  bank_account_number   text,
  bank_account_name     text,
  -- gateway sub-account / split codes so the gateway settles 100% to the coop's own bank account
  paystack_split_code   text,
  monnify_subaccount_code text,
  billing_option        char(1) NOT NULL DEFAULT 'A' CHECK (billing_option IN ('A','B','C')),
  -- option C: share of the per-member rate charged to members (0..1); the coop pays the rest
  billing_member_ratio  NUMERIC(5,4) CHECK (billing_member_ratio IS NULL OR (billing_member_ratio >= 0 AND billing_member_ratio <= 1)),
  billing_rate          NUMERIC(19,4) NOT NULL DEFAULT 150 CHECK (billing_rate >= 0),
  loan_approvals_required int NOT NULL DEFAULT 2 CHECK (loan_approvals_required BETWEEN 1 AND 5),
  cvn                   text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  CHECK (billing_option <> 'C' OR billing_member_ratio IS NOT NULL)
);

-- ---------------------------------------------------------------- members
CREATE TYPE member_status AS ENUM ('active', 'suspended', 'exited');

CREATE TABLE members (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id  uuid NOT NULL REFERENCES cooperatives(id),
  staff_number    text NOT NULL,
  full_name       text NOT NULL,
  phone           text NOT NULL,          -- E.164, e.g. +2348031234567
  email           text,
  coop_id         text,                   -- national CoopID (nullable)
  status          member_status NOT NULL DEFAULT 'active',
  joined_on       date NOT NULL DEFAULT current_date,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cooperative_id, phone),
  UNIQUE (cooperative_id, staff_number)
);

-- ---------------------------------------------------------------- users & auth
CREATE TYPE user_role AS ENUM ('member', 'treasurer', 'secretary', 'president', 'loan_committee', 'el_support');

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id     uuid REFERENCES cooperatives(id),   -- NULL only for el_support
  member_id          uuid UNIQUE REFERENCES members(id),
  full_name          text NOT NULL,
  email              text,
  phone              text,
  password_hash      text,
  email_verified_at  timestamptz,
  failed_code_count  int NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_coop_phone_uq ON users (cooperative_id, phone) WHERE phone IS NOT NULL;

CREATE TABLE user_roles (
  user_id  uuid NOT NULL REFERENCES users(id),
  role     user_role NOT NULL,
  PRIMARY KEY (user_id, role)
);

CREATE TYPE code_purpose AS ENUM ('email_verify', 'sms_verify', 'login', 'new_device');

CREATE TABLE verification_codes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id),
  purpose      code_purpose NOT NULL,
  code_hash    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  attempts     int NOT NULL DEFAULT 0,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX verification_codes_user_idx ON verification_codes (user_id, purpose, created_at DESC);

CREATE TABLE user_devices (
  user_id      uuid NOT NULL REFERENCES users(id),
  device_hash  text NOT NULL,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_hash)
);

CREATE TABLE sessions (
  token_hash   text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES users(id),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- virtual accounts
CREATE TYPE gateway_name AS ENUM ('paystack', 'monnify');

CREATE TABLE virtual_accounts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id       uuid NOT NULL REFERENCES members(id),
  gateway         gateway_name NOT NULL,
  account_number  text NOT NULL UNIQUE,
  bank_name       text,
  account_name    text,
  gateway_customer_ref text,
  active          boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX virtual_accounts_one_active ON virtual_accounts (member_id) WHERE active;

-- ---------------------------------------------------------------- payment events (webhooks)
CREATE TABLE payment_events (
  id                 bigserial PRIMARY KEY,
  gateway            gateway_name NOT NULL,
  gateway_reference  text NOT NULL UNIQUE,     -- exactly-once guard
  event_type         text NOT NULL,
  account_number     text,
  amount             NUMERIC(19,4),
  paid_at            timestamptz,
  payload            jsonb NOT NULL,
  member_id          uuid REFERENCES members(id),
  processed          boolean NOT NULL DEFAULT false,
  processed_at       timestamptz,
  error              text,
  received_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE webhook_rejections (
  id           bigserial PRIMARY KEY,
  gateway      text NOT NULL,
  reason       text NOT NULL,
  remote_ip    text,
  body_sha256  text NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- deductions
CREATE TABLE deduction_uploads (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id  uuid NOT NULL REFERENCES cooperatives(id),
  period          date NOT NULL CHECK (extract(day FROM period) = 1),
  file_name       text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'posted', 'cancelled')),
  uploaded_by     uuid REFERENCES users(id),
  posted_by       uuid REFERENCES users(id),
  posted_at       timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
-- only one live schedule per coop per month
CREATE UNIQUE INDEX deduction_uploads_one_per_period ON deduction_uploads (cooperative_id, period) WHERE status <> 'cancelled';

CREATE TABLE deduction_lines (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  upload_id     uuid NOT NULL REFERENCES deduction_uploads(id),
  line_no       int NOT NULL,
  staff_number  text NOT NULL,
  amount_text   text NOT NULL,
  amount        NUMERIC(19,4),
  member_id     uuid REFERENCES members(id),
  status        text NOT NULL CHECK (status IN ('matched', 'unknown_staff', 'invalid_amount', 'duplicate', 'posted')),
  UNIQUE (upload_id, line_no)
);

-- ---------------------------------------------------------------- loans
CREATE TYPE loan_status AS ENUM ('applied', 'approved', 'rejected', 'disbursed', 'closed', 'defaulted');

CREATE TABLE loans (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id   uuid NOT NULL REFERENCES cooperatives(id),
  member_id        uuid NOT NULL REFERENCES members(id),
  principal        NUMERIC(19,4) NOT NULL CHECK (principal > 0),
  interest_rate    NUMERIC(9,4)  NOT NULL CHECK (interest_rate >= 0),   -- % per annum, flat
  tenor_months     int NOT NULL CHECK (tenor_months BETWEEN 1 AND 120),
  status           loan_status NOT NULL DEFAULT 'applied',
  purpose          text,
  applied_at       timestamptz NOT NULL DEFAULT now(),
  disbursed_on     date,
  disbursement_ref text,
  closed_at        timestamptz
);

CREATE TABLE loan_guarantors (
  loan_id    uuid NOT NULL REFERENCES loans(id),
  member_id  uuid NOT NULL REFERENCES members(id),
  status     text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
  PRIMARY KEY (loan_id, member_id)
);

CREATE TABLE loan_instalments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id     uuid NOT NULL REFERENCES loans(id),
  seq         int NOT NULL,
  due_date    date NOT NULL,
  amount_due  NUMERIC(19,4) NOT NULL CHECK (amount_due > 0),
  amount_paid NUMERIC(19,4) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0 AND amount_paid <= amount_due),
  UNIQUE (loan_id, seq)
);

CREATE TABLE approvals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_type     text NOT NULL CHECK (item_type IN ('loan', 'billing_change')),
  item_id       uuid NOT NULL,
  approver_id   uuid NOT NULL REFERENCES users(id),
  decision      text NOT NULL CHECK (decision IN ('approve', 'reject')),
  note          text,
  decided_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (item_type, item_id, approver_id)
);

-- ---------------------------------------------------------------- ledger
CREATE TYPE ledger_account AS ENUM ('savings', 'loan');
CREATE TYPE ledger_direction AS ENUM ('credit', 'debit');
CREATE TYPE ledger_entry_type AS ENUM (
  'contribution', 'deduction', 'loan_repayment', 'loan_disbursement', 'loan_interest',
  'service_charge', 'reversal', 'correction'
);

CREATE TABLE ledger_entries (
  id                 bigserial PRIMARY KEY,
  cooperative_id     uuid NOT NULL REFERENCES cooperatives(id),
  member_id          uuid NOT NULL REFERENCES members(id),
  account            ledger_account NOT NULL,
  direction          ledger_direction NOT NULL,
  type               ledger_entry_type NOT NULL,
  amount             NUMERIC(19,4) NOT NULL CHECK (amount > 0),
  reference          text NOT NULL UNIQUE,
  entry_date         date NOT NULL,
  narration          text,
  payment_event_id   bigint REFERENCES payment_events(id),
  deduction_line_id  uuid REFERENCES deduction_lines(id),
  loan_id            uuid REFERENCES loans(id),
  reverses_entry_id  bigint UNIQUE REFERENCES ledger_entries(id),
  created_by         uuid REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((type = 'reversal') = (reverses_entry_id IS NOT NULL))
);
CREATE INDEX ledger_entries_member_date ON ledger_entries (member_id, entry_date);
CREATE INDEX ledger_entries_coop_date ON ledger_entries (cooperative_id, entry_date);

CREATE TRIGGER ledger_entries_no_update BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER ledger_entries_no_truncate BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();

-- ---------------------------------------------------------------- billing
CREATE TABLE invoices (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cooperative_id   uuid NOT NULL REFERENCES cooperatives(id),
  period           date NOT NULL CHECK (extract(day FROM period) = 1),
  active_members   int NOT NULL,
  rate             NUMERIC(19,4) NOT NULL,
  billing_option   char(1) NOT NULL,
  total            NUMERIC(19,4) NOT NULL,
  coop_amount      NUMERIC(19,4) NOT NULL,
  members_amount   NUMERIC(19,4) NOT NULL,
  paid             boolean NOT NULL DEFAULT false,
  paid_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cooperative_id, period)
);

-- ---------------------------------------------------------------- notifications (outbox)
CREATE TABLE notifications (
  id              bigserial PRIMARY KEY,
  cooperative_id  uuid REFERENCES cooperatives(id),
  channel         text NOT NULL CHECK (channel IN ('sms', 'email')),
  recipient       text NOT NULL,
  subject         text,
  body            text NOT NULL,
  kind            text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
  attempts        int NOT NULL DEFAULT 0,
  provider_ref    text,
  error           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  sent_at         timestamptz
);
CREATE INDEX notifications_pending ON notifications (created_at) WHERE status = 'pending';

-- ---------------------------------------------------------------- reconciliation, alerts, errors
CREATE TABLE reconciliation_runs (
  id                  bigserial PRIMARY KEY,
  cooperative_id      uuid NOT NULL REFERENCES cooperatives(id),
  period_start        date NOT NULL,
  period_end          date NOT NULL,
  el_gateway_total    NUMERIC(19,4) NOT NULL,
  el_deduction_total  NUMERIC(19,4) NOT NULL,
  gateway_gross       NUMERIC(19,4) NOT NULL,
  gateway_fees        NUMERIC(19,4) NOT NULL,
  bank_credits        NUMERIC(19,4) NOT NULL,
  ok                  boolean NOT NULL,
  differences         jsonb NOT NULL,
  ran_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alerts (
  id              bigserial PRIMARY KEY,
  cooperative_id  uuid REFERENCES cooperatives(id),
  kind            text NOT NULL,
  message         text NOT NULL,
  details         jsonb,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE error_log (
  id          bigserial PRIMARY KEY,
  operation   text NOT NULL,
  message     text NOT NULL,
  details     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- audit log
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  actor_type   text NOT NULL CHECK (actor_type IN ('user', 'system', 'gateway')),
  actor_id     text,
  action       text NOT NULL,
  item_type    text,
  item_id      text,
  cooperative_id uuid,
  details      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_coop_time ON audit_log (cooperative_id, created_at);

CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_change();
