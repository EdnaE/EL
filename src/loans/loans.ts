import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { audit, actorUserId, type Actor } from '../audit.js';
import { D, type Money, toDb, toKobo, ZERO } from '../lib/money.js';
import { addMonths } from '../lib/dates.js';
import { insertEntry, lockMembers } from '../ledger/ledger.js';
import { postIncoming, type Allocation } from '../ledger/incoming.js';
import { dispatch } from '../notify/outbox.js';

export class LoanError extends Error {}

export interface Instalment { seq: number; dueDate: string; amount: Money }

/**
 * Flat-interest schedule: interest = principal × flat rate% (for the whole loan, whatever the tenor),
 * charged up front and spread evenly over the tenor. The rate is set on each application.
 * Rounded to the kobo; the last instalment absorbs the rounding so the total is exact.
 */
export function buildSchedule(principal: Money, flatRatePct: Money, tenorMonths: number, firstDueDate: string) {
  if (flatRatePct.lt(0) || flatRatePct.gt(100)) throw new LoanError('flat rate must be between 0 and 100%');
  const interest = toKobo(principal.times(flatRatePct).div(100));
  const total = principal.plus(interest);
  const each = toKobo(total.div(tenorMonths));
  const instalments: Instalment[] = [];
  let allocated = ZERO;
  for (let i = 1; i <= tenorMonths; i++) {
    const amount = i === tenorMonths ? total.minus(allocated) : each;
    instalments.push({ seq: i, dueDate: addMonths(firstDueDate, i - 1), amount });
    allocated = allocated.plus(amount);
  }
  return { interest, total, instalments };
}

export async function applyForLoan(
  ctx: AppContext, actor: Actor,
  input: { memberId: string; principal: Money; /** flat interest, % of principal for the whole loan */ flatRatePct: Money; tenorMonths: number; purpose?: string; guarantorIds?: string[] },
): Promise<string> {
  if (input.principal.lte(0)) throw new LoanError('principal must be > 0');
  if (input.flatRatePct.lt(0) || input.flatRatePct.gt(100)) throw new LoanError('flat rate must be between 0 and 100%');
  if (!Number.isInteger(input.tenorMonths) || input.tenorMonths < 1 || input.tenorMonths > 120) throw new LoanError('tenor must be 1–120 months');
  return withTransaction(ctx.pool, async (c) => {
    const m = await c.query<{ cooperative_id: string; status: string }>('SELECT cooperative_id, status FROM members WHERE id = $1', [input.memberId]);
    const member = m.rows[0];
    if (!member) throw new LoanError('member not found');
    if (member.status !== 'active') throw new LoanError('only active members can apply');
    const { rows } = await c.query<{ id: string }>(
      `INSERT INTO loans (cooperative_id, member_id, principal, flat_rate_pct, tenor_months, purpose)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [member.cooperative_id, input.memberId, toDb(input.principal), toDb(input.flatRatePct), input.tenorMonths, input.purpose ?? null],
    );
    const loanId = rows[0]!.id;
    for (const g of input.guarantorIds ?? []) {
      if (g === input.memberId) throw new LoanError('a member cannot guarantee their own loan');
      await c.query('INSERT INTO loan_guarantors (loan_id, member_id) VALUES ($1,$2)', [loanId, g]);
    }
    await audit(c, actor, 'loan.apply', { type: 'loan', id: loanId, cooperativeId: member.cooperative_id }, {
      principal: toDb(input.principal), flat_rate_pct: toDb(input.flatRatePct), tenor_months: input.tenorMonths,
    });
    return loanId;
  });
}

const APPROVER_ROLES = ['loan_committee', 'president', 'treasurer'];

/** One approval per approver. The loan is approved once the coop's required number of distinct approvals is reached. */
export async function decideLoan(ctx: AppContext, approverUserId: string, loanId: string, decision: 'approve' | 'reject', note?: string) {
  return withTransaction(ctx.pool, async (c) => {
    const l = await c.query<{ status: string; cooperative_id: string; member_id: string; required: number }>(
      `SELECT l.status, l.cooperative_id, l.member_id, co.loan_approvals_required AS required
         FROM loans l JOIN cooperatives co ON co.id = l.cooperative_id WHERE l.id = $1 FOR UPDATE OF l`,
      [loanId],
    );
    const loan = l.rows[0];
    if (!loan) throw new LoanError('loan not found');
    if (loan.status !== 'applied') throw new LoanError(`loan is ${loan.status}`);
    const u = await c.query<{ member_id: string | null; cooperative_id: string | null; roles: string[] }>(
      `SELECT u.member_id, u.cooperative_id, array_agg(r.role::text) AS roles
         FROM users u JOIN user_roles r ON r.user_id = u.id WHERE u.id = $1 GROUP BY u.id`,
      [approverUserId],
    );
    const approver = u.rows[0];
    if (!approver || approver.cooperative_id !== loan.cooperative_id || !approver.roles.some((r) => APPROVER_ROLES.includes(r))) {
      throw new LoanError('not allowed to approve loans');
    }
    if (approver.member_id === loan.member_id) throw new LoanError('cannot approve your own loan');
    await c.query(
      `INSERT INTO approvals (item_type, item_id, approver_id, decision, note) VALUES ('loan',$1,$2,$3,$4)`,
      [loanId, approverUserId, decision, note ?? null],
    );
    let status = loan.status;
    if (decision === 'reject') status = 'rejected';
    else {
      const n = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM approvals WHERE item_type='loan' AND item_id=$1 AND decision='approve'`, [loanId],
      );
      if (n.rows[0]!.n >= loan.required) status = 'approved';
    }
    if (status !== loan.status) await c.query('UPDATE loans SET status = $2 WHERE id = $1', [loanId, status]);
    await audit(c, { type: 'user', id: approverUserId }, `loan.${decision}`, { type: 'loan', id: loanId, cooperativeId: loan.cooperative_id }, { note, status });
    return status;
  });
}

/**
 * Record that the coop's signatories paid the loan out (outside EL — EL never moves money).
 * Creates the schedule and debits the member's loan account with principal and interest.
 */
export async function recordDisbursement(
  ctx: AppContext, actor: Actor, loanId: string, input: { disbursedOn: string; bankReference: string; firstDueDate: string },
) {
  return withTransaction(ctx.pool, async (c) => {
    const l = await c.query<{ status: string; cooperative_id: string; member_id: string; principal: string; flat_rate_pct: string; tenor_months: number }>(
      'SELECT status, cooperative_id, member_id, principal, flat_rate_pct, tenor_months FROM loans WHERE id = $1 FOR UPDATE',
      [loanId],
    );
    const loan = l.rows[0];
    if (!loan) throw new LoanError('loan not found');
    if (loan.status !== 'approved') throw new LoanError(`loan must be approved first (is ${loan.status})`);
    await lockMembers(c, [loan.member_id]);
    const principal = new D(loan.principal);
    const sched = buildSchedule(principal, new D(loan.flat_rate_pct), loan.tenor_months, input.firstDueDate);
    for (const i of sched.instalments) {
      await c.query('INSERT INTO loan_instalments (loan_id, seq, due_date, amount_due) VALUES ($1,$2,$3,$4)', [loanId, i.seq, i.dueDate, toDb(i.amount)]);
    }
    const base = { cooperativeId: loan.cooperative_id, memberId: loan.member_id, account: 'loan' as const, direction: 'debit' as const, entryDate: input.disbursedOn, loanId, createdBy: actorUserId(actor) };
    await insertEntry(c, { ...base, type: 'loan_disbursement', amount: principal, reference: `loan:${loanId}:disbursement`, narration: `Loan paid out, bank ref ${input.bankReference}` });
    if (sched.interest.gt(0)) {
      await insertEntry(c, { ...base, type: 'loan_interest', amount: sched.interest, reference: `loan:${loanId}:interest`, narration: 'Loan interest (flat)' });
    }
    await c.query(`UPDATE loans SET status='disbursed', disbursed_on=$2, disbursement_ref=$3 WHERE id=$1`, [loanId, input.disbursedOn, input.bankReference]);
    await audit(c, actor, 'loan.disbursement_recorded', { type: 'loan', id: loanId, cooperativeId: loan.cooperative_id }, {
      bank_reference: input.bankReference, total_repayable: toDb(sched.total),
    });
    return sched;
  });
}

/** Record a repayment received outside the virtual account (e.g. cash/bank paid in to the coop and confirmed by the treasurer). */
export async function recordRepayment(
  ctx: AppContext, actor: Actor, input: { memberId: string; amount: Money; entryDate: string; reference: string },
): Promise<Allocation> {
  if (input.amount.lte(0)) throw new LoanError('amount must be > 0');
  let receiptId: string | null = null;
  const alloc = await withTransaction(ctx.pool, async (c) => {
    const members = await lockMembers(c, [input.memberId]);
    const member = members.get(input.memberId)!;
    const co = await c.query<{ name: string }>('SELECT name FROM cooperatives WHERE id = $1', [member.cooperative_id]);
    const a = await postIncoming(c, {
      member, cooperativeName: co.rows[0]!.name, amount: input.amount, entryDate: input.entryDate,
      reference: `manual:${input.reference}`, createdBy: actorUserId(actor), applyToLoans: true, savingsType: 'contribution', sendReceipt: true,
    });
    await audit(c, actor, 'repayment.record', { type: 'member', id: member.id, cooperativeId: member.cooperative_id }, {
      amount: toDb(input.amount), to_loan: toDb(a.toLoan), to_savings: toDb(a.toSavings), reference: input.reference,
    });
    receiptId = a.receiptId;
    return a;
  });
  if (receiptId) await dispatch(ctx, [receiptId]).catch((err) => ctx.log.error({ err }, 'receipt dispatch failed'));
  return alloc;
}
