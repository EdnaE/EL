import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { makeCtx, seedCoop, seedMember, seedExco, count } from './helpers.js';
import { uploadDeductions, postDeductions } from '../src/deductions/deductions.js';
import { applyForLoan, decideLoan, recordDisbursement } from '../src/loans/loans.js';
import { importMembers } from '../src/members/import.js';
import { getBalances } from '../src/ledger/ledger.js';
import { readTable } from '../src/lib/spreadsheet.js';
import { D } from '../src/lib/money.js';

async function xlsx(rows: ExcelJS.CellValue[][]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1');
  for (const r of rows) ws.addRow(r);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('excel files', () => {
  it('reads the first sheet; numbers keep no float noise; formulas use their result', async () => {
    const buf = await xlsx([
      ['Staff Number', 'Amount'],
      [1001, 0.1 + 0.2],
      ['N-2', { formula: 'A1', result: 2500.5 }],
      [],
    ]);
    const t = await readTable(buf);
    expect(t.header).toEqual(['staff_number', 'amount']);
    expect(t.records).toEqual([{ staff_number: '1001', amount: '0.3' }, { staff_number: 'N-2', amount: '2500.5' }]);
  });

  it('refuses old .xls and broken files with a clear message', async () => {
    await expect(readTable(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]))).rejects.toThrow(/\.xls/);
    await expect(readTable(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]))).rejects.toThrow(/could not read/);
  });

  it('imports members from .xlsx, including phones Excel stored as numbers', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const n = Number(String(Date.now()).slice(-7));
    const buf = await xlsx([
      ['Staff Number', 'Full Name', 'Phone', 'Email'],
      ['X1', 'Ada Obi', 8030000000 + n, null],        // leading 0 lost by Excel
      ['X2', 'Musa Bello', `0805${String(n).padStart(7, '0')}`, `musa${n}@example.com`],
    ]);
    const r = await importMembers(ctx, { type: 'system', id: 't' }, coop, buf);
    expect(r).toEqual({ created: 2, errors: [] });
    const { rows } = await ctx.pool.query(`SELECT phone FROM members WHERE cooperative_id = $1 AND staff_number = 'X1'`, [coop]);
    expect(rows[0].phone).toBe(`+234${8030000000 + n}`);
  });
});

describe('salary deductions pay loans first', () => {
  it('pays instalments due by month-end, oldest first; the rest goes to savings', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx, { approvals: 1 });
    const withLoan = await seedMember(ctx, coop);
    const noLoan = await seedMember(ctx, coop);
    const exco = await seedExco(ctx, coop, ['treasurer', 'loan_committee']);
    const actor = { type: 'user' as const, id: exco.userId };

    // ₦60,000 at a flat 5% set on the application → ₦3,000 interest, 6 × ₦10,500, due on the 25th
    const loanId = await applyForLoan(ctx, { type: 'user', id: withLoan.userId }, { memberId: withLoan.memberId, principal: D(60000), flatRatePct: D(5), tenorMonths: 6 });
    await decideLoan(ctx, exco.userId, loanId, 'approve');
    await recordDisbursement(ctx, actor, loanId, { disbursedOn: '2026-09-01', bankReference: 'TRF9', firstDueDate: '2026-10-25' });
    expect((await getBalances(ctx.pool, withLoan.memberId)).loanOutstanding.toFixed(2)).toBe('63000.00');

    // November schedule: Oct (overdue) and Nov 25 (due this month) instalments are paid before savings
    const sheet = await xlsx([['staff_number', 'amount'], [withLoan.staffNumber, 25000], [noLoan.staffNumber, 4000]]);
    const up = await uploadDeductions(ctx, actor, coop, '2026-11-01', sheet, 'nov.xlsx');
    expect(up.matched).toBe(2);
    await postDeductions(ctx, actor, up.uploadId);

    const a = await getBalances(ctx.pool, withLoan.memberId);
    expect(a.loanOutstanding.toFixed(2)).toBe('42000.00'); // 63,000 − 2 × 10,500
    expect(a.savings.toFixed(2)).toBe('4000.00');           // 25,000 − 21,000
    expect((await getBalances(ctx.pool, noLoan.memberId)).savings.toFixed(2)).toBe('4000.00');
    const inst = await ctx.pool.query('SELECT seq, amount_paid FROM loan_instalments WHERE loan_id = $1 ORDER BY seq', [loanId]);
    expect(inst.rows.slice(0, 3)).toEqual([{ seq: 1, amount_paid: '10500.0000' }, { seq: 2, amount_paid: '10500.0000' }, { seq: 3, amount_paid: '0.0000' }]);
    expect(await count(ctx, `SELECT 1 FROM ledger_entries e JOIN deduction_lines l ON l.id = e.deduction_line_id
                              WHERE l.upload_id = $1 AND e.type = 'loan_repayment'`, [up.uploadId])).toBe(1);
    expect(ctx.sms.sent.find((s) => s.to === withLoan.phone)!.body).toContain('Loan ₦21,000.00');
  });

  it('the flat rate is required on the application and capped at 100%', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await expect(applyForLoan(ctx, { type: 'user', id: m.userId }, { memberId: m.memberId, principal: D(1000), flatRatePct: D(150), tenorMonths: 3 })).rejects.toThrow(/flat rate/);
    const id = await applyForLoan(ctx, { type: 'user', id: m.userId }, { memberId: m.memberId, principal: D(1000), flatRatePct: D('7.5'), tenorMonths: 3 });
    const { rows } = await ctx.pool.query('SELECT flat_rate_pct FROM loans WHERE id = $1', [id]);
    expect(rows[0].flat_rate_pct).toBe('7.5000');
  });
});
