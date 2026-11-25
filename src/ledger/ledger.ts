import type { Client, Queryable } from '../db/pool.js';
import { D, type Money, ZERO, toDb } from '../lib/money.js';
import { audit, actorUserId, type Actor } from '../audit.js';

export type LedgerAccount = 'savings' | 'loan';
export type Direction = 'credit' | 'debit';
export type EntryType =
  | 'contribution'
  | 'deduction'
  | 'loan_repayment'
  | 'loan_disbursement'
  | 'loan_interest'
  | 'service_charge'
  | 'reversal'
  | 'correction';

export interface NewEntry {
  cooperativeId: string;
  memberId: string;
  account: LedgerAccount;
  direction: Direction;
  type: Exclude<EntryType, 'reversal'>;
  amount: Money;
  reference: string;
  entryDate: string; // YYYY-MM-DD
  narration?: string;
  paymentEventId?: string | null;
  deductionLineId?: string | null;
  loanId?: string | null;
  createdBy?: string | null;
}

export interface MemberRow {
  id: string;
  cooperative_id: string;
  full_name: string;
  phone: string;
  email: string | null;
  status: string;
}

export class LedgerError extends Error {}

/**
 * Lock member rows (SELECT … FOR UPDATE) in a consistent order (by id) so concurrent
 * postings for the same members serialise and can never deadlock. Must be called inside a transaction
 * before any ledger insert for those members.
 */
export async function lockMembers(c: Client, memberIds: string[]): Promise<Map<string, MemberRow>> {
  const ids = [...new Set(memberIds)].sort();
  if (ids.length === 0) return new Map();
  const { rows } = await c.query<MemberRow>(
    `SELECT id, cooperative_id, full_name, phone, email, status
       FROM members WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [ids],
  );
  if (rows.length !== ids.length) throw new LedgerError('member not found');
  return new Map(rows.map((r) => [r.id, r]));
}

/** Insert one ledger entry. Caller must already hold the member lock (lockMembers) in the same transaction. */
export async function insertEntry(c: Client, e: NewEntry): Promise<string> {
  if (!e.amount.isFinite() || e.amount.lte(0)) throw new LedgerError('ledger amount must be > 0');
  if (e.amount.decimalPlaces() > 4) throw new LedgerError('ledger amount has more than 4 decimal places');
  const { rows } = await c.query<{ id: string }>(
    `INSERT INTO ledger_entries
       (cooperative_id, member_id, account, direction, type, amount, reference, entry_date, narration,
        payment_event_id, deduction_line_id, loan_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     RETURNING id`,
    [
      e.cooperativeId,
      e.memberId,
      e.account,
      e.direction,
      e.type,
      toDb(e.amount),
      e.reference,
      e.entryDate,
      e.narration ?? null,
      e.paymentEventId ?? null,
      e.deductionLineId ?? null,
      e.loanId ?? null,
      e.createdBy ?? null,
    ],
  );
  return rows[0]!.id;
}

/**
 * Reverse an entry with a new, opposite entry. Entries are never updated or deleted.
 * Runs inside the caller's transaction.
 */
export async function reverseEntry(c: Client, actor: Actor, entryId: string, reason: string, entryDate: string): Promise<string> {
  const { rows } = await c.query<{
    id: string; cooperative_id: string; member_id: string; account: LedgerAccount; direction: Direction;
    type: EntryType; amount: string; payment_event_id: string | null; deduction_line_id: string | null; loan_id: string | null;
  }>('SELECT * FROM ledger_entries WHERE id = $1', [entryId]);
  const orig = rows[0];
  if (!orig) throw new LedgerError('entry not found');
  if (orig.type === 'reversal') throw new LedgerError('a reversal cannot itself be reversed; post a correction instead');
  await lockMembers(c, [orig.member_id]);
  const { rows: ins } = await c.query<{ id: string }>(
    `INSERT INTO ledger_entries
       (cooperative_id, member_id, account, direction, type, amount, reference, entry_date, narration,
        payment_event_id, deduction_line_id, loan_id, reverses_entry_id, created_by)
     VALUES ($1,$2,$3,$4,'reversal',$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [
      orig.cooperative_id,
      orig.member_id,
      orig.account,
      orig.direction === 'credit' ? 'debit' : 'credit',
      orig.amount,
      `reversal:${orig.id}`,
      entryDate,
      reason,
      orig.payment_event_id,
      orig.deduction_line_id,
      orig.loan_id,
      orig.id,
      actorUserId(actor),
    ],
  );
  const id = ins[0]!.id;
  await audit(c, actor, 'ledger.reverse', { type: 'ledger_entry', id: orig.id, cooperativeId: orig.cooperative_id }, {
    reversal_entry_id: id,
    reason,
  });
  return id;
}

export interface Balances {
  savings: Money;
  loanOutstanding: Money;
}

/** A member's balance is the sum of their ledger entries — nothing else. */
export async function getBalances(q: Queryable, memberId: string): Promise<Balances> {
  const { rows } = await q.query<{ account: LedgerAccount; net_credit: string }>(
    `SELECT account,
            COALESCE(SUM(CASE WHEN direction = 'credit' THEN amount ELSE -amount END), 0) AS net_credit
       FROM ledger_entries WHERE member_id = $1 GROUP BY account`,
    [memberId],
  );
  let savings = ZERO;
  let loanOutstanding = ZERO;
  for (const r of rows) {
    if (r.account === 'savings') savings = new D(r.net_credit);
    else loanOutstanding = new D(r.net_credit).neg();
  }
  return { savings, loanOutstanding };
}
