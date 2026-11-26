import type { Client } from '../db/pool.js';
import { D, type Money, ZERO, toDb, formatNaira } from '../lib/money.js';
import { insertEntry, getBalances, type MemberRow } from './ledger.js';
import { enqueue } from '../notify/outbox.js';
import { prettyDate } from '../lib/dates.js';

export interface IncomingMoney {
  member: MemberRow;
  cooperativeName: string;
  amount: Money;
  entryDate: string;
  reference: string;            // base reference; split parts get :loan / :savings suffixes
  paymentEventId?: string | null;
  createdBy?: string | null;
  /** When false, the whole amount goes to savings. */
  applyToLoans: boolean;
  /** Instalments due on or before this date count as overdue. Defaults to entryDate. */
  loansDueBy?: string;
  savingsType: 'contribution' | 'deduction';
  deductionLineId?: string | null;
  sendReceipt: boolean;
}

export interface Allocation {
  toLoan: Money;
  toSavings: Money;
  loanEntryIds: string[];
  savingsEntryId: string | null;
  receiptId: string | null;
}

/**
 * Post money received for one member. Caller holds the member lock and the transaction.
 * Repayment split: overdue (due on or before entryDate) instalments of the member's disbursed loans first,
 * oldest first; the rest to savings. Any failure throws and the caller's transaction rolls everything back.
 */
export async function postIncoming(c: Client, m: IncomingMoney): Promise<Allocation> {
  let remaining = m.amount;
  let toLoan = ZERO;
  const loanEntryIds: string[] = [];

  if (m.applyToLoans) {
    const { rows: due } = await c.query<{ id: string; loan_id: string; amount_due: string; amount_paid: string }>(
      `SELECT i.id, i.loan_id, i.amount_due, i.amount_paid
         FROM loan_instalments i JOIN loans l ON l.id = i.loan_id
        WHERE l.member_id = $1 AND l.status = 'disbursed'
          AND i.due_date <= $2 AND i.amount_paid < i.amount_due
        ORDER BY i.due_date, l.id, i.seq
        FOR UPDATE OF i, l`,
      [m.member.id, m.loansDueBy ?? m.entryDate],
    );
    const perLoan = new Map<string, Money>();
    for (const inst of due) {
      if (remaining.lte(0)) break;
      const outstanding = new D(inst.amount_due).minus(inst.amount_paid);
      const pay = D.min(outstanding, remaining);
      await c.query('UPDATE loan_instalments SET amount_paid = amount_paid + $2 WHERE id = $1', [inst.id, toDb(pay)]);
      perLoan.set(inst.loan_id, (perLoan.get(inst.loan_id) ?? ZERO).plus(pay));
      remaining = remaining.minus(pay);
      toLoan = toLoan.plus(pay);
    }
    for (const [loanId, amount] of perLoan) {
      loanEntryIds.push(
        await insertEntry(c, {
          cooperativeId: m.member.cooperative_id,
          memberId: m.member.id,
          account: 'loan',
          direction: 'credit',
          type: 'loan_repayment',
          amount,
          reference: perLoan.size === 1 ? `${m.reference}:loan` : `${m.reference}:loan:${loanId}`,
          entryDate: m.entryDate,
          narration: 'Loan repayment',
          paymentEventId: m.paymentEventId,
          deductionLineId: m.deductionLineId,
          loanId,
          createdBy: m.createdBy,
        }),
      );
      // close the loan once every instalment is fully paid
      await c.query(
        `UPDATE loans SET status = 'closed', closed_at = now()
          WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM loan_instalments WHERE loan_id = $1 AND amount_paid < amount_due)`,
        [loanId],
      );
    }
  }

  let savingsEntryId: string | null = null;
  if (remaining.gt(0)) {
    savingsEntryId = await insertEntry(c, {
      cooperativeId: m.member.cooperative_id,
      memberId: m.member.id,
      account: 'savings',
      direction: 'credit',
      type: m.savingsType,
      amount: remaining,
      reference: toLoan.gt(0) ? `${m.reference}:savings` : m.reference,
      entryDate: m.entryDate,
      narration: m.savingsType === 'deduction' ? 'Salary deduction' : 'Contribution',
      paymentEventId: m.paymentEventId,
      deductionLineId: m.deductionLineId,
      createdBy: m.createdBy,
    });
  }

  let receiptId: string | null = null;
  if (m.sendReceipt) {
    const bal = await getBalances(c, m.member.id);
    let body = `${m.cooperativeName}: ${formatNaira(m.amount)} received ${prettyDate(m.entryDate)}.`;
    if (toLoan.gt(0)) body += ` Loan ${formatNaira(toLoan)}, savings ${formatNaira(remaining)}.`;
    body += ` Savings bal ${formatNaira(bal.savings)}.`;
    if (bal.loanOutstanding.gt(0)) body += ` Loan bal ${formatNaira(bal.loanOutstanding)}.`;
    receiptId = await enqueue(c, { cooperativeId: m.member.cooperative_id, channel: 'sms', recipient: m.member.phone, body, kind: 'receipt' });
  }

  return { toLoan, toSavings: remaining, loanEntryIds, savingsEntryId, receiptId };
}
