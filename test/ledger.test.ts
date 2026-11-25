import { describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, seedMember, monnifyWebhook, paystackWebhook, count } from './helpers.js';
import { handleWebhook } from '../src/payments/webhook.js';
import { getBalances, reverseEntry } from '../src/ledger/ledger.js';
import { withTransaction } from '../src/db/pool.js';
import { runMonthlyBilling } from '../src/billing/billing.js';

describe('ledger integrity', () => {
  it('ledger entries cannot be updated, deleted or truncated', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 100_00);
    await handleWebhook(ctx, 'paystack', w.raw, w.headers);
    await expect(ctx.pool.query('UPDATE ledger_entries SET amount = 1 WHERE member_id = $1', [m.memberId])).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query('DELETE FROM ledger_entries WHERE member_id = $1', [m.memberId])).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query('TRUNCATE ledger_entries CASCADE')).rejects.toThrow(/append-only/);
  });

  it('audit rows cannot be updated or deleted', async () => {
    const ctx = makeCtx();
    await expect(ctx.pool.query('DELETE FROM audit_log')).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query(`UPDATE audit_log SET action = 'x'`)).rejects.toThrow(/append-only/);
  });

  it('amounts must be positive and NUMERIC', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await expect(ctx.pool.query(
      `INSERT INTO ledger_entries (cooperative_id, member_id, account, direction, type, amount, reference, entry_date)
       VALUES ($1,$2,'savings','credit','contribution',-5,'neg-test','2026-01-01')`, [coop, m.memberId],
    )).rejects.toThrow(/check/);
  });

  it('a mistake is corrected by a reversal entry, once', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 700_000);
    await handleWebhook(ctx, 'paystack', w.raw, w.headers);
    const { rows } = await ctx.pool.query<{ id: string }>('SELECT id FROM ledger_entries WHERE member_id = $1', [m.memberId]);
    const entryId = rows[0]!.id;
    await withTransaction(ctx.pool, (c) => reverseEntry(c, { type: 'user', id: m.userId }, entryId, 'posted to wrong member', '2026-11-26'));
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('0.00');
    expect(await count(ctx, 'SELECT 1 FROM ledger_entries WHERE member_id = $1', [m.memberId])).toBe(2);
    await expect(withTransaction(ctx.pool, (c) => reverseEntry(c, { type: 'user', id: m.userId }, entryId, 'again', '2026-11-26'))).rejects.toThrow();
    expect(await count(ctx, `SELECT 1 FROM audit_log WHERE action = 'ledger.reverse' AND item_id = $1`, [entryId])).toBe(1);
  });

  it('payment to an unknown account is kept, alerted, and not posted', async () => {
    const ctx = makeCtx();
    const w = paystackWebhook('0000000000', 100_000);
    const res = await handleWebhook(ctx, 'paystack', w.raw, w.headers);
    expect(res.status).toBe('unmatched');
    expect(await count(ctx, `SELECT 1 FROM payment_events WHERE gateway_reference = $1 AND NOT processed AND error = 'unknown_account'`, [`paystack:${w.reference}`])).toBe(1);
    expect(await count(ctx, `SELECT 1 FROM alerts WHERE kind = 'unmatched_payment' AND details->>'payment_event_id' = $1`, [(res as { eventId: string }).eventId])).toBe(1);
  });

  it('monnify payments post the same way', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop, { gateway: 'monnify' });
    const w = monnifyWebhook(m.accountNumber, 2500.5);
    expect((await handleWebhook(ctx, 'monnify', w.raw, w.headers)).status).toBe('posted');
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('2500.50');
    // paystack-signed body sent to the monnify endpoint is rejected
    const p = paystackWebhook(m.accountNumber, 100);
    expect((await handleWebhook(ctx, 'monnify', p.raw, p.headers)).status).toBe('rejected');
  });

  it('a receipt SMS failure never rolls back the money', async () => {
    const ctx = makeCtx();
    ctx.sms.fail = true;
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 100_000);
    expect((await handleWebhook(ctx, 'paystack', w.raw, w.headers)).status).toBe('posted');
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('1000.00');
    expect(await count(ctx, `SELECT 1 FROM notifications WHERE recipient = $1 AND status = 'pending' AND error IS NOT NULL`, [m.phone])).toBe(1);
  });
});

describe('billing', () => {
  it('option A: invoice to the coop, no member charges', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx, { billingOption: 'A' });
    for (let i = 0; i < 3; i++) await seedMember(ctx, coop);
    await runMonthlyBilling(ctx, coop, '2026-12-01');
    const inv = await ctx.pool.query('SELECT total, coop_amount, members_amount FROM invoices WHERE cooperative_id = $1', [coop]);
    expect(inv.rows[0]).toEqual({ total: '450.0000', coop_amount: '450.0000', members_amount: '0.0000' });
    expect(await count(ctx, `SELECT 1 FROM ledger_entries WHERE cooperative_id = $1`, [coop])).toBe(0);
  });

  it('option C: members pay their share as one service-charge line each; idempotent', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx, { billingOption: 'C', ratio: '0.5' });
    const a = await seedMember(ctx, coop);
    await seedMember(ctx, coop);
    const exited = await seedMember(ctx, coop);
    await ctx.pool.query(`UPDATE members SET status = 'exited' WHERE id = $1`, [exited.memberId]);
    expect((await runMonthlyBilling(ctx, coop, '2026-12-01')).created).toBe(true);
    expect((await runMonthlyBilling(ctx, coop, '2026-12-01')).created).toBe(false);
    const inv = await ctx.pool.query('SELECT active_members, total, coop_amount, members_amount FROM invoices WHERE cooperative_id = $1', [coop]);
    expect(inv.rows[0]).toEqual({ active_members: 2, total: '300.0000', coop_amount: '150.0000', members_amount: '150.0000' });
    expect(await count(ctx, `SELECT 1 FROM ledger_entries WHERE cooperative_id = $1 AND type = 'service_charge'`, [coop])).toBe(2);
    expect((await getBalances(ctx.pool, a.memberId)).savings.toFixed(2)).toBe('-75.00');
  });
});
