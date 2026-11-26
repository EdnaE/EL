import type { Queryable } from '../db/pool.js';
import { getBalances } from '../ledger/ledger.js';
import { D, formatNaira, toDb } from '../lib/money.js';

const LABELS: Record<string, string> = {
  contribution: 'Payment received',
  deduction: 'Salary deduction',
  loan_repayment: 'Loan repayment',
  loan_disbursement: 'Loan paid out',
  loan_interest: 'Loan interest',
  service_charge: 'Service charge',
  reversal: 'Correction',
  correction: 'Correction',
};

/** Everything the member home screen needs, for one member only. Amounts are pre-formatted on the server. */
export async function memberSummary(q: Queryable, memberId: string, today: string) {
  const m = await q.query<{ full_name: string; coop_name: string }>(
    `SELECT m.full_name, co.name AS coop_name FROM members m JOIN cooperatives co ON co.id = m.cooperative_id WHERE m.id = $1`,
    [memberId],
  );
  const member = m.rows[0];
  if (!member) throw new Error('member not found');
  const bal = await getBalances(q, memberId);

  const va = await q.query<{ account_number: string; bank_name: string | null; account_name: string | null }>(
    `SELECT account_number, bank_name, account_name FROM virtual_accounts WHERE member_id = $1 AND active`,
    [memberId],
  );
  const next = await q.query<{ due_date: string; remaining: string }>(
    `SELECT to_char(i.due_date, 'YYYY-MM-DD') AS due_date, (i.amount_due - i.amount_paid) AS remaining
       FROM loan_instalments i JOIN loans l ON l.id = i.loan_id
      WHERE l.member_id = $1 AND l.status = 'disbursed' AND i.amount_paid < i.amount_due
      ORDER BY i.due_date, i.seq LIMIT 1`,
    [memberId],
  );
  const overdue = await q.query<{ total: string | null }>(
    `SELECT SUM(i.amount_due - i.amount_paid) AS total
       FROM loan_instalments i JOIN loans l ON l.id = i.loan_id
      WHERE l.member_id = $1 AND l.status = 'disbursed' AND i.due_date < $2`,
    [memberId, today],
  );
  const recent = await q.query<{ id: string; date: string; type: string; account: string; direction: string; amount: string }>(
    `SELECT id, to_char(entry_date, 'YYYY-MM-DD') AS date, type, account, direction, amount
       FROM ledger_entries WHERE member_id = $1 ORDER BY entry_date DESC, id DESC LIMIT 20`,
    [memberId],
  );

  const n = next.rows[0];
  const overdueTotal = new D(overdue.rows[0]?.total ?? 0);
  const account = va.rows[0];
  return {
    name: member.full_name,
    cooperative: member.coop_name,
    savings: { value: toDb(bal.savings), display: formatNaira(bal.savings) },
    loan: bal.loanOutstanding.gt(0)
      ? {
          value: toDb(bal.loanOutstanding),
          display: formatNaira(bal.loanOutstanding),
          next: n ? { dueDate: n.due_date, display: formatNaira(new D(n.remaining)), overdue: n.due_date < today } : null,
          overdueDisplay: overdueTotal.gt(0) ? formatNaira(overdueTotal) : null,
        }
      : null,
    payInto: account ? { accountNumber: account.account_number, bankName: account.bank_name, accountName: account.account_name } : null,
    recent: recent.rows.map((r) => ({
      id: r.id,
      date: r.date,
      label: LABELS[r.type] ?? r.type,
      account: r.account,
      // savings: credit adds, debit takes away. Loan rows are shown neutral.
      sign: r.account === 'savings' ? (r.direction === 'credit' ? '+' : '−') : '',
      display: formatNaira(new D(r.amount)),
    })),
  };
}
