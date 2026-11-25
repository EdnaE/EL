import type { AppContext } from '../context.js';
import { audit, raiseAlert } from '../audit.js';
import { D, type Money, toDb } from '../lib/money.js';

export interface ExternalTotals {
  /** Gross amount the gateway reports as received for this coop's virtual accounts in the period. */
  gatewayGross: Money;
  /** Gateway fees deducted before settlement (charged by the gateway, not EL). */
  gatewayFees: Money;
  /** Credits on the coop's bank statement: gateway settlements + salary-deduction remittances. */
  bankCredits: Money;
}

/**
 * Reconcile EL against the gateway settlement report and the bank statement for [start, end].
 * Check 1: EL gateway-sourced money = gateway gross.
 * Check 2: bank credits = gateway gross − gateway fees + EL deductions.
 * Any difference (to the kobo) raises an alert.
 */
export async function reconcile(ctx: AppContext, cooperativeId: string, start: string, end: string, ext: ExternalTotals) {
  const { rows } = await ctx.pool.query<{ gateway: string; deductions: string }>(
    `SELECT
       COALESCE(SUM(CASE WHEN payment_event_id IS NOT NULL THEN (CASE WHEN direction='credit' THEN amount ELSE -amount END) END), 0) AS gateway,
       COALESCE(SUM(CASE WHEN deduction_line_id IS NOT NULL THEN (CASE WHEN direction='credit' THEN amount ELSE -amount END) END), 0) AS deductions
     FROM ledger_entries WHERE cooperative_id = $1 AND entry_date BETWEEN $2 AND $3`,
    [cooperativeId, start, end],
  );
  const elGateway = new D(rows[0]!.gateway);
  const elDeductions = new D(rows[0]!.deductions);
  const differences: Record<string, string> = {};
  const gwDiff = elGateway.minus(ext.gatewayGross);
  if (!gwDiff.isZero()) differences.el_vs_gateway = toDb(gwDiff);
  const expectedBank = ext.gatewayGross.minus(ext.gatewayFees).plus(elDeductions);
  const bankDiff = ext.bankCredits.minus(expectedBank);
  if (!bankDiff.isZero()) differences.bank_vs_expected = toDb(bankDiff);
  const ok = Object.keys(differences).length === 0;

  await ctx.pool.query(
    `INSERT INTO reconciliation_runs (cooperative_id, period_start, period_end, el_gateway_total, el_deduction_total,
       gateway_gross, gateway_fees, bank_credits, ok, differences) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [cooperativeId, start, end, toDb(elGateway), toDb(elDeductions), toDb(ext.gatewayGross), toDb(ext.gatewayFees), toDb(ext.bankCredits), ok, differences],
  );
  if (!ok) {
    await raiseAlert(ctx.pool, cooperativeId, 'reconciliation_mismatch', `Reconciliation ${start}..${end} does not balance`, differences);
    ctx.log.error({ cooperativeId, start, end, differences }, 'reconciliation mismatch');
  }
  await audit(ctx.pool, { type: 'system', id: 'reconciliation-job' }, 'reconciliation.run', { type: 'cooperative', id: cooperativeId, cooperativeId }, { start, end, ok, differences });
  return { ok, elGateway, elDeductions, differences };
}
