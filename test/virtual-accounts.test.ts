import { describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, count } from './helpers.js';
import { assignVirtualAccount } from '../src/payments/virtual-accounts.js';
import { PaystackGateway } from '../src/gateways/paystack.js';

describe('virtual accounts', () => {
  it('creates a Paystack DVA with the coop split code and stores it', async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ url, body });
      const data = url.endsWith('/customer')
        ? { customer_code: 'CUS_1' }
        : { account_number: `99${String(Date.now()).slice(-8)}`, account_name: 'EL/Ada Obi', bank: { name: 'Wema Bank' } };
      return new Response(JSON.stringify({ status: true, data }), { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx();
    ctx.gateways.paystack = new PaystackGateway('sk_test_x', 'https://api.paystack.test', fakeFetch);
    const coop = await seedCoop(ctx);
    const { rows } = await ctx.pool.query<{ id: string }>(
      `INSERT INTO members (cooperative_id, staff_number, full_name, phone) VALUES ($1,'VA1','Ada Obi','+2348030000001') RETURNING id`, [coop],
    );
    const memberId = rows[0]!.id;

    await expect(assignVirtualAccount(ctx, { type: 'system', id: 't' }, memberId, 'paystack')).rejects.toThrow(/settlement code/);
    await ctx.pool.query(`UPDATE cooperatives SET paystack_split_code = 'SPL_coop' WHERE id = $1`, [coop]);

    const va = await assignVirtualAccount(ctx, { type: 'system', id: 't' }, memberId, 'paystack');
    expect(va.bankName).toBe('Wema Bank');
    expect(calls[1]!.body.split_code).toBe('SPL_coop');
    expect(await count(ctx, 'SELECT 1 FROM virtual_accounts WHERE member_id = $1 AND active', [memberId])).toBe(1);
    await expect(assignVirtualAccount(ctx, { type: 'system', id: 't' }, memberId, 'paystack')).rejects.toThrow(/already/);
  });
});
