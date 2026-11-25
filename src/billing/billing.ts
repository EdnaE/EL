import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { audit } from '../audit.js';
import { D, type Money, toDb, toKobo } from '../lib/money.js';
import { isMonthStart } from '../lib/dates.js';
import { insertEntry, lockMembers } from '../ledger/ledger.js';

export class BillingError extends Error {}

/**
 * Monthly EL bill: active members × rate, one invoice to the cooperative.
 * Option A: coop pays all. B: members pay all. C: members pay rate × ratio, coop pays the rest.
 * For B/C one "Service charge" ledger line per active member. ₦0 per transfer, ever.
 * Idempotent: running twice for the same month changes nothing.
 */
export async function runMonthlyBilling(ctx: AppContext, cooperativeId: string, period: string) {
  if (!isMonthStart(period)) throw new BillingError('period must be YYYY-MM-01');
  return withTransaction(ctx.pool, async (c) => {
    const co = await c.query<{ billing_option: 'A' | 'B' | 'C'; billing_rate: string; billing_member_ratio: string | null }>(
      'SELECT billing_option, billing_rate, billing_member_ratio FROM cooperatives WHERE id = $1 FOR UPDATE', [cooperativeId],
    );
    const coop = co.rows[0];
    if (!coop) throw new BillingError('cooperative not found');
    const existing = await c.query('SELECT id FROM invoices WHERE cooperative_id = $1 AND period = $2', [cooperativeId, period]);
    if (existing.rows.length) return { invoiceId: existing.rows[0].id as string, created: false };

    const { rows: active } = await c.query<{ id: string }>(
      `SELECT id FROM members WHERE cooperative_id = $1 AND status = 'active' ORDER BY id`, [cooperativeId],
    );
    const rate = new D(coop.billing_rate);
    const perMember: Money =
      coop.billing_option === 'A' ? new D(0)
      : coop.billing_option === 'B' ? rate
      : toKobo(rate.times(coop.billing_member_ratio ?? '0'));
    const total = rate.times(active.length);
    const membersAmount = perMember.times(active.length);
    const inv = await c.query<{ id: string }>(
      `INSERT INTO invoices (cooperative_id, period, active_members, rate, billing_option, total, coop_amount, members_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [cooperativeId, period, active.length, toDb(rate), coop.billing_option, toDb(total), toDb(total.minus(membersAmount)), toDb(membersAmount)],
    );
    const invoiceId = inv.rows[0]!.id;
    if (perMember.gt(0)) {
      await lockMembers(c, active.map((m) => m.id));
      for (const m of active) {
        await insertEntry(c, {
          cooperativeId, memberId: m.id, account: 'savings', direction: 'debit', type: 'service_charge',
          amount: perMember, reference: `svc:${period}:${m.id}`, entryDate: period, narration: 'Service charge',
        });
      }
    }
    await audit(c, { type: 'system', id: 'billing-job' }, 'billing.invoice', { type: 'invoice', id: invoiceId, cooperativeId }, {
      period, active_members: active.length, total: toDb(total), members_amount: toDb(membersAmount),
    });
    return { invoiceId, created: true };
  });
}
