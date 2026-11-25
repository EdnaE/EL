import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { audit, type Actor } from '../audit.js';
import type { GatewayName } from '../gateways/types.js';

export class VirtualAccountError extends Error {}

/**
 * Give a member their own account number at the gateway. The account is created with the cooperative's
 * split/sub-account so the gateway settles 100% into the cooperative's bank account. EL never holds funds.
 */
export async function assignVirtualAccount(ctx: AppContext, actor: Actor, memberId: string, gatewayName: GatewayName) {
  const gateway = ctx.gateways[gatewayName];
  if (!gateway) throw new VirtualAccountError(`${gatewayName} is not configured`);
  const { rows } = await ctx.pool.query<{
    full_name: string; email: string | null; phone: string; cooperative_id: string;
    paystack_split_code: string | null; monnify_subaccount_code: string | null; has_active: boolean;
  }>(
    `SELECT m.full_name, m.email, m.phone, m.cooperative_id, co.paystack_split_code, co.monnify_subaccount_code,
            EXISTS (SELECT 1 FROM virtual_accounts v WHERE v.member_id = m.id AND v.active) AS has_active
       FROM members m JOIN cooperatives co ON co.id = m.cooperative_id WHERE m.id = $1`,
    [memberId],
  );
  const m = rows[0];
  if (!m) throw new VirtualAccountError('member not found');
  if (m.has_active) throw new VirtualAccountError('member already has an active account number');
  const settlementCode = gatewayName === 'paystack' ? m.paystack_split_code : m.monnify_subaccount_code;
  if (!settlementCode) throw new VirtualAccountError(`cooperative has no ${gatewayName} settlement code: set it up first so money settles to the coop's bank`);

  const created = await gateway.createVirtualAccount({ memberId, fullName: m.full_name, email: m.email, phone: m.phone, settlementCode });
  return withTransaction(ctx.pool, async (c) => {
    const { rows: ins } = await c.query<{ id: string }>(
      `INSERT INTO virtual_accounts (member_id, gateway, account_number, bank_name, account_name, gateway_customer_ref)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [memberId, gatewayName, created.accountNumber, created.bankName, created.accountName, created.customerRef],
    );
    await audit(c, actor, 'virtual_account.assign', { type: 'member', id: memberId, cooperativeId: m.cooperative_id }, {
      gateway: gatewayName, account_number: created.accountNumber,
    });
    return { id: ins[0]!.id, ...created };
  });
}
