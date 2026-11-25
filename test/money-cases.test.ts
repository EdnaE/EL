// The money test cases from CLAUDE.md. These must always pass.
import { describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, seedMember, seedExco, paystackWebhook, count } from './helpers.js';
import { handleWebhook } from '../src/payments/webhook.js';
import { getBalances } from '../src/ledger/ledger.js';
import { recordRepayment, applyForLoan, decideLoan, recordDisbursement } from '../src/loans/loans.js';
import { uploadDeductions, postDeductions } from '../src/deductions/deductions.js';
import { reconcile } from '../src/reconcile/reconcile.js';
import { D } from '../src/lib/money.js';

describe('money cases (must always pass)', () => {
  it('member pays ₦10,000 → one ledger entry, balance +₦10,000, receipt sent, audit row', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 1_000_000);

    const res = await handleWebhook(ctx, 'paystack', w.raw, w.headers);

    expect(res.status).toBe('posted');
    expect(await count(ctx, 'SELECT 1 FROM ledger_entries WHERE member_id = $1', [m.memberId])).toBe(1);
    const bal = await getBalances(ctx.pool, m.memberId);
    expect(bal.savings.toFixed(4)).toBe('10000.0000');
    expect(ctx.sms.sent).toHaveLength(1);
    expect(ctx.sms.sent[0]!.to).toBe(m.phone);
    expect(ctx.sms.sent[0]!.body).toContain('₦10,000.00');
    expect(await count(ctx, `SELECT 1 FROM audit_log WHERE action = 'payment.posted' AND cooperative_id = $1`, [coop])).toBe(1);
  });

  it('same webhook twice → second rejected, balance changes once', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 500_000);

    expect((await handleWebhook(ctx, 'paystack', w.raw, w.headers)).status).toBe('posted');
    expect((await handleWebhook(ctx, 'paystack', w.raw, w.headers)).status).toBe('duplicate');

    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('5000.00');
    expect(await count(ctx, 'SELECT 1 FROM ledger_entries WHERE member_id = $1', [m.memberId])).toBe(1);
    expect(ctx.sms.sent).toHaveLength(1);
  });

  it('same webhook delivered concurrently → credited exactly once', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 250_000);
    const results = await Promise.all(Array.from({ length: 5 }, () => handleWebhook(ctx, 'paystack', w.raw, w.headers)));
    expect(results.filter((r) => r.status === 'posted')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'duplicate')).toHaveLength(4);
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('2500.00');
  });

  it('failure halfway through a repayment split → full rollback, balance unchanged, error logged', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx, { approvals: 1 });
    const m = await seedMember(ctx, coop);
    const approver = await seedExco(ctx, coop, ['loan_committee']);
    const loanId = await applyForLoan(ctx, { type: 'user', id: m.userId }, { memberId: m.memberId, principal: D(12000), interestRatePct: D(0), tenorMonths: 12 });
    await decideLoan(ctx, approver.userId, loanId, 'approve');
    await recordDisbursement(ctx, { type: 'user', id: approver.userId }, loanId, { disbursedOn: '2026-09-01', bankReference: 'TRF1', firstDueDate: '2026-10-01' });
    const before = await getBalances(ctx.pool, m.memberId);
    const instBefore = await ctx.pool.query('SELECT seq, amount_paid FROM loan_instalments WHERE loan_id = $1 ORDER BY seq', [loanId]);

    // ₦3,000 against 2 overdue ₦1,000 instalments: loan part ₦2,000 succeeds, then the savings part fails
    // (its reference already exists), so everything must roll back.
    const w = paystackWebhook(m.accountNumber, 300_000);
    const ref = `paystack:${w.reference}`;
    await ctx.pool.query(
      `INSERT INTO ledger_entries (cooperative_id, member_id, account, direction, type, amount, reference, entry_date)
       VALUES ($1,$2,'savings','credit','contribution',1,$3,'2026-01-01')`,
      [coop, m.memberId, `${ref}:savings`],
    );
    const afterSeed = await getBalances(ctx.pool, m.memberId);

    await expect(handleWebhook(ctx, 'paystack', w.raw, w.headers)).rejects.toThrow();

    const after = await getBalances(ctx.pool, m.memberId);
    expect(after.savings.toFixed(4)).toBe(afterSeed.savings.toFixed(4));
    expect(after.loanOutstanding.toFixed(4)).toBe(before.loanOutstanding.toFixed(4));
    const instAfter = await ctx.pool.query('SELECT seq, amount_paid FROM loan_instalments WHERE loan_id = $1 ORDER BY seq', [loanId]);
    expect(instAfter.rows).toEqual(instBefore.rows);
    expect(await count(ctx, 'SELECT 1 FROM payment_events WHERE gateway_reference = $1', [ref])).toBe(0);
    expect(await count(ctx, `SELECT 1 FROM ledger_entries WHERE reference = $1`, [`${ref}:loan`])).toBe(0);
    expect(await count(ctx, `SELECT 1 FROM error_log WHERE operation = 'webhook.post' AND details->>'reference' = $1`, [ref])).toBe(1);
    expect(ctx.sms.sent).toHaveLength(0);
  });

  it('repayment split: overdue instalment first, rest to savings', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx, { approvals: 1 });
    const m = await seedMember(ctx, coop);
    const approver = await seedExco(ctx, coop, ['president']);
    const loanId = await applyForLoan(ctx, { type: 'user', id: m.userId }, { memberId: m.memberId, principal: D(12000), interestRatePct: D(10), tenorMonths: 12 });
    await decideLoan(ctx, approver.userId, loanId, 'approve');
    // flat 10% p.a. over 12 months: interest ₦1,200, 12 × ₦1,100
    await recordDisbursement(ctx, { type: 'user', id: approver.userId }, loanId, { disbursedOn: '2026-10-01', bankReference: 'TRF2', firstDueDate: '2026-11-01' });
    expect((await getBalances(ctx.pool, m.memberId)).loanOutstanding.toFixed(2)).toBe('13200.00');

    const alloc = await recordRepayment(ctx, { type: 'user', id: approver.userId }, { memberId: m.memberId, amount: D(5000), entryDate: '2026-11-25', reference: 'cash-1' });

    expect(alloc.toLoan.toFixed(2)).toBe('1100.00'); // only Nov instalment is overdue
    expect(alloc.toSavings.toFixed(2)).toBe('3900.00');
    const bal = await getBalances(ctx.pool, m.memberId);
    expect(bal.loanOutstanding.toFixed(2)).toBe('12100.00');
    expect(bal.savings.toFixed(2)).toBe('3900.00');
  });

  it('two payments for one member at the same moment → both recorded, balance correct', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const payments = Array.from({ length: 10 }, (_, i) => paystackWebhook(m.accountNumber, 100_000 + i)); // ₦1,000.00 … ₦1,000.09
    const results = await Promise.all(payments.map((w) => handleWebhook(ctx, 'paystack', w.raw, w.headers)));
    expect(results.every((r) => r.status === 'posted')).toBe(true);
    expect(await count(ctx, 'SELECT 1 FROM ledger_entries WHERE member_id = $1', [m.memberId])).toBe(10);
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('10000.45');
  });

  it('webhook with bad signature → rejected and logged, nothing recorded', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 1_000_000);
    const rejectionsBefore = await count(ctx, 'SELECT 1 FROM webhook_rejections');

    const tampered = Buffer.from(w.raw.toString().replace('1000000', '9000000'));
    expect(await handleWebhook(ctx, 'paystack', tampered, w.headers)).toEqual({ status: 'rejected', reason: 'bad_signature' });
    expect(await handleWebhook(ctx, 'paystack', w.raw, {})).toEqual({ status: 'rejected', reason: 'bad_signature' });
    expect(await handleWebhook(ctx, 'paystack', w.raw, { 'x-paystack-signature': 'ab'.repeat(64) })).toEqual({ status: 'rejected', reason: 'bad_signature' });

    expect(await count(ctx, 'SELECT 1 FROM webhook_rejections')).toBe(rejectionsBefore + 3);
    expect(await count(ctx, 'SELECT 1 FROM payment_events WHERE account_number = $1', [m.accountNumber])).toBe(0);
    expect(await count(ctx, 'SELECT 1 FROM ledger_entries WHERE member_id = $1', [m.memberId])).toBe(0);
  });

  it('deduction schedule with unknown staff number → flagged, nothing posted for it', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const a = await seedMember(ctx, coop);
    const b = await seedMember(ctx, coop);
    const treasurer = await seedExco(ctx, coop, ['treasurer']);
    const csv = `staff_number,amount\n${a.staffNumber},"5,000.00"\nNOPE-999,7000\n${b.staffNumber},2500\n${a.staffNumber},100\n${b.staffNumber}x,abc\n`;

    const up = await uploadDeductions(ctx, { type: 'user', id: treasurer.userId }, coop, '2026-11-01', csv, 'nov.csv');
    expect(up.matched).toBe(2);
    expect(up.matchedTotal.toFixed(2)).toBe('7500.00');
    expect(up.flagged.map((f) => f.status).sort()).toEqual(['duplicate', 'unknown_staff', 'unknown_staff']);

    const posted = await postDeductions(ctx, { type: 'user', id: treasurer.userId }, up.uploadId);
    expect(posted.posted).toBe(2);
    expect((await getBalances(ctx.pool, a.memberId)).savings.toFixed(2)).toBe('5000.00');
    expect((await getBalances(ctx.pool, b.memberId)).savings.toFixed(2)).toBe('2500.00');
    expect(await count(ctx, `SELECT 1 FROM deduction_lines WHERE upload_id = $1 AND status = 'posted'`, [up.uploadId])).toBe(2);
    expect(await count(ctx, `SELECT 1 FROM ledger_entries e JOIN deduction_lines l ON l.id = e.deduction_line_id
                              WHERE l.upload_id = $1 AND l.status <> 'posted'`, [up.uploadId])).toBe(0);
    // posting twice is refused
    await expect(postDeductions(ctx, { type: 'user', id: treasurer.userId }, up.uploadId)).rejects.toThrow(/already posted/);
    expect((await getBalances(ctx.pool, a.memberId)).savings.toFixed(2)).toBe('5000.00');
  });

  it('month-end → EL total = gateway settlement + deductions, to the kobo', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const a = await seedMember(ctx, coop);
    const b = await seedMember(ctx, coop);
    const treasurer = await seedExco(ctx, coop, ['treasurer']);
    for (const [acct, kobo] of [[a.accountNumber, 1_234_567], [b.accountNumber, 333], [a.accountNumber, 50_000]] as const) {
      const w = paystackWebhook(acct, kobo, undefined, '2026-11-10T12:00:00Z');
      await handleWebhook(ctx, 'paystack', w.raw, w.headers);
    }
    const up = await uploadDeductions(ctx, { type: 'user', id: treasurer.userId }, coop, '2026-11-01', `staff_number,amount\n${a.staffNumber},4000.10\n${b.staffNumber},3999.90\n`);
    await postDeductions(ctx, { type: 'user', id: treasurer.userId }, up.uploadId);

    const gross = D('12849.00'); // 12,345.67 + 3.33 + 500.00
    const fees = D('225.00');
    const ok = await reconcile(ctx, coop, '2026-11-01', '2026-11-30', { gatewayGross: gross, gatewayFees: fees, bankCredits: gross.minus(fees).plus(8000) });
    expect(ok.ok).toBe(true);
    expect(ok.elGateway.toFixed(4)).toBe('12849.0000');
    expect(ok.elDeductions.toFixed(4)).toBe('8000.0000');

    // one kobo off → alert
    const bad = await reconcile(ctx, coop, '2026-11-01', '2026-11-30', { gatewayGross: gross.plus('0.01'), gatewayFees: fees, bankCredits: gross.minus(fees).plus(8000) });
    expect(bad.ok).toBe(false);
    expect(bad.differences.el_vs_gateway).toBe('-0.0100');
    expect(await count(ctx, `SELECT 1 FROM alerts WHERE cooperative_id = $1 AND kind = 'reconciliation_mismatch'`, [coop])).toBe(1);
  });
});
