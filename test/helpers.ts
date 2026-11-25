import { randomUUID } from 'node:crypto';
import { createPool, type Pool } from '../src/db/pool.js';
import { silentLogger, type AppContext } from '../src/context.js';
import { PaystackGateway } from '../src/gateways/paystack.js';
import { MonnifyGateway } from '../src/gateways/monnify.js';
import { MemoryMailer, MemorySms } from '../src/notify/providers.js';
import { hmacHex, hashPassword } from '../src/lib/crypto.js';
import { TEST_DB } from './global-setup.js';

export const PAYSTACK_SECRET = 'sk_test_paystack_secret_for_tests';
export const MONNIFY_SECRET = 'monnify_client_secret_for_tests';

let shared: Pool | null = null;
export function testPool(): Pool {
  shared ??= createPool(TEST_DB);
  return shared;
}

export type TestCtx = AppContext & { sms: MemorySms; mailer: MemoryMailer; clock: { now: Date } };

export function makeCtx(): TestCtx {
  const clock = { now: new Date('2026-11-25T10:00:00Z') };
  return {
    pool: testPool(),
    gateways: {
      paystack: new PaystackGateway(PAYSTACK_SECRET),
      monnify: new MonnifyGateway('key', MONNIFY_SECRET, 'contract'),
    },
    sms: new MemorySms(),
    mailer: new MemoryMailer(),
    log: silentLogger,
    codePepper: 'test-pepper-0123456789',
    clock,
    now: () => clock.now,
  };
}

let counter = 0;
const uniq = () => `${Date.now().toString(36)}${(counter++).toString(36)}${Math.floor(Math.random() * 1e6)}`;
const uniqDigits = (n: number) => String(Math.floor(Math.random() * 10 ** n)).padStart(n, '0');

export async function seedCoop(ctx: AppContext, overrides: { billingOption?: 'A' | 'B' | 'C'; ratio?: string; approvals?: number } = {}) {
  const { rows } = await ctx.pool.query<{ id: string }>(
    `INSERT INTO cooperatives (name, bank_name, bank_account_number, billing_option, billing_member_ratio, loan_approvals_required)
     VALUES ($1, 'Test Bank', '0123456789', $2, $3, $4) RETURNING id`,
    [`Test Coop ${uniq()}`, overrides.billingOption ?? 'A', overrides.ratio ?? null, overrides.approvals ?? 2],
  );
  return rows[0]!.id;
}

export async function seedMember(ctx: AppContext, coopId: string, opts: { gateway?: 'paystack' | 'monnify'; email?: string | null } = {}) {
  const phone = `+23480${uniqDigits(8)}`;
  const staff = `S${uniq()}`.toUpperCase();
  const m = await ctx.pool.query<{ id: string }>(
    `INSERT INTO members (cooperative_id, staff_number, full_name, phone, email) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [coopId, staff, 'Ada Obi', phone, opts.email ?? null],
  );
  const memberId = m.rows[0]!.id;
  const account = uniqDigits(10);
  await ctx.pool.query(`INSERT INTO virtual_accounts (member_id, gateway, account_number) VALUES ($1,$2,$3)`, [memberId, opts.gateway ?? 'paystack', account]);
  const u = await ctx.pool.query<{ id: string }>(
    `INSERT INTO users (cooperative_id, member_id, full_name, phone, email, email_verified_at) VALUES ($1,$2,'Ada Obi',$3,$4,$5) RETURNING id`,
    [coopId, memberId, phone, opts.email ?? null, opts.email ? new Date() : null],
  );
  await ctx.pool.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'member')`, [u.rows[0]!.id]);
  return { memberId, userId: u.rows[0]!.id, phone, staffNumber: staff, accountNumber: account };
}

export async function seedExco(ctx: AppContext, coopId: string | null, roles: string[], password = 'correct horse battery') {
  const email = `exco-${uniq()}@example.com`;
  const u = await ctx.pool.query<{ id: string }>(
    `INSERT INTO users (cooperative_id, full_name, email, password_hash, email_verified_at) VALUES ($1,'Exco Person',$2,$3,now()) RETURNING id`,
    [coopId, email, await hashPassword(password)],
  );
  for (const r of roles) await ctx.pool.query('INSERT INTO user_roles (user_id, role) VALUES ($1,$2)', [u.rows[0]!.id, r]);
  return { userId: u.rows[0]!.id, email, password };
}

export function paystackWebhook(accountNumber: string, amountKobo: number, reference = `ref_${randomUUID()}`, paidAt = '2026-11-25T09:00:00.000Z') {
  const body = JSON.stringify({
    event: 'charge.success',
    data: {
      reference, amount: amountKobo, currency: 'NGN', status: 'success', channel: 'dedicated_nuban', paid_at: paidAt,
      authorization: { receiver_bank_account_number: accountNumber, receiver_bank: 'Wema Bank' },
      customer: { customer_code: 'CUS_test' },
    },
  });
  const raw = Buffer.from(body);
  return { raw, reference, headers: { 'x-paystack-signature': hmacHex('sha512', PAYSTACK_SECRET, raw) } };
}

export function monnifyWebhook(accountNumber: string, amountNaira: number | string, reference = `MNFY|${randomUUID()}`) {
  const raw = Buffer.from(JSON.stringify({
    eventType: 'SUCCESSFUL_TRANSACTION',
    eventData: {
      transactionReference: reference, paymentReference: reference, amountPaid: amountNaira, currency: 'NGN',
      paymentStatus: 'PAID', paidOn: '2026-11-25 10:15:00.000', product: { type: 'RESERVED_ACCOUNT', reference: 'x' },
      destinationAccountInformation: { accountNumber, bankName: 'Moniepoint' },
    },
  }));
  return { raw, reference, headers: { 'monnify-signature': hmacHex('sha512', MONNIFY_SECRET, raw) } };
}

export async function count(ctx: AppContext, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await ctx.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM (${sql}) x`, params);
  return rows[0]!.n;
}
