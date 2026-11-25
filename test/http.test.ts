import { afterAll, describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, seedMember, seedExco, paystackWebhook, count, testPool } from './helpers.js';
import { buildApp } from '../src/http/app.js';
import { getBalances } from '../src/ledger/ledger.js';

const ctx = makeCtx();
const app = buildApp(ctx);
afterAll(async () => {
  await app.close();
  await testPool().end();
});

const lastCode = (list: { body: string }[]) => /(\d{6})/.exec(list[list.length - 1]!.body)![1]!;

async function excoToken(coop: string, roles: string[]) {
  const e = await seedExco(ctx, coop, roles);
  await app.inject({ method: 'POST', url: '/auth/exco/login', payload: { email: e.email, password: e.password } });
  const r = await app.inject({ method: 'POST', url: '/auth/exco/verify', payload: { email: e.email, code: lastCode(ctx.mailer.sent) } });
  return r.json().token as string;
}

describe('http', () => {
  it('webhook endpoint verifies over raw bytes and posts', async () => {
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 1_000_000);
    const res = await app.inject({ method: 'POST', url: '/webhooks/paystack', payload: w.raw, headers: { ...w.headers, 'content-type': 'application/json' } });
    expect(res.statusCode).toBe(200);
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('10000.00');
    const dup = await app.inject({ method: 'POST', url: '/webhooks/paystack', payload: w.raw, headers: { ...w.headers, 'content-type': 'application/json' } });
    expect(dup.statusCode).toBe(200);
    const bad = await app.inject({ method: 'POST', url: '/webhooks/paystack', payload: w.raw, headers: { 'x-paystack-signature': 'nope', 'content-type': 'application/json' } });
    expect(bad.statusCode).toBe(401);
    expect((await getBalances(ctx.pool, m.memberId)).savings.toFixed(2)).toBe('10000.00');
  });

  it('sets CSP and security headers', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('member sees only their own balance', async () => {
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const w = paystackWebhook(m.accountNumber, 250_000);
    await app.inject({ method: 'POST', url: '/webhooks/paystack', payload: w.raw, headers: { ...w.headers, 'content-type': 'application/json' } });
    expect((await app.inject({ method: 'GET', url: '/me/balance' })).statusCode).toBe(401);
    await app.inject({ method: 'POST', url: '/auth/member/start', payload: { cooperativeId: coop, phone: m.phone.replace('+234', '0') } });
    const v = await app.inject({ method: 'POST', url: '/auth/member/verify', payload: { cooperativeId: coop, phone: m.phone, code: lastCode(ctx.sms.sent), deviceId: 'phone-0123456789abcdef' } });
    const token = v.json().token;
    const bal = await app.inject({ method: 'GET', url: '/me/balance', headers: { authorization: `Bearer ${token}` } });
    expect(bal.json()).toMatchObject({ savings: '2500.0000', savingsDisplay: '₦2,500.00' });
  });

  it('secretary imports members from CSV; bad rows reject the whole file', async () => {
    const coop = await seedCoop(ctx);
    const token = await excoToken(coop, ['secretary']);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'text/csv' };
    const n = String(Date.now()).slice(-7);
    const bad = await app.inject({ method: 'POST', url: `/coops/${coop}/members/import`, headers,
      payload: `Staff Number,Full Name,Phone,Email\nN1,Ada Obi,0803${n},ada@example.com\nN2,,12345,\n` });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().errors.length).toBeGreaterThanOrEqual(2);
    expect(await count(ctx, 'SELECT 1 FROM members WHERE cooperative_id = $1', [coop])).toBe(0);

    const ok = await app.inject({ method: 'POST', url: `/coops/${coop}/members/import`, headers,
      payload: `Staff Number,Full Name,Phone,Email\nn1,Ada Obi,0803${n},ada${n}@example.com\nN2,"Bello, Musa",0805${n},\n` });
    expect(ok.json()).toEqual({ created: 2, errors: [] });
    expect(await count(ctx, `SELECT 1 FROM members WHERE cooperative_id = $1 AND staff_number IN ('N1','N2')`, [coop])).toBe(2);
    expect(await count(ctx, `SELECT 1 FROM audit_log WHERE action = 'members.import' AND cooperative_id = $1`, [coop])).toBe(1);

    // another coop's exco cannot import here
    const other = await excoToken(await seedCoop(ctx), ['secretary']);
    const denied = await app.inject({ method: 'POST', url: `/coops/${coop}/members/import`, headers: { ...headers, authorization: `Bearer ${other}` }, payload: 'staff_number,full_name,phone\n' });
    expect(denied.statusCode).toBe(403);
  });

  it('only the treasurer can upload and post deductions', async () => {
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const sec = await excoToken(coop, ['secretary']);
    const tre = await excoToken(coop, ['treasurer']);
    const csv = `staff_number,amount\n${m.staffNumber},3000\n`;
    const denied = await app.inject({ method: 'POST', url: `/coops/${coop}/deductions?period=2026-11-01`, headers: { authorization: `Bearer ${sec}`, 'content-type': 'text/csv' }, payload: csv });
    expect(denied.statusCode).toBe(403);
    const up = await app.inject({ method: 'POST', url: `/coops/${coop}/deductions?period=2026-11-01`, headers: { authorization: `Bearer ${tre}`, 'content-type': 'text/csv' }, payload: csv });
    expect(up.json()).toMatchObject({ matched: 1, matchedTotal: '3000.0000' });
    const post = await app.inject({ method: 'POST', url: `/deductions/${up.json().uploadId}/post`, headers: { authorization: `Bearer ${tre}` } });
    expect(post.json()).toEqual({ posted: 1, total: '3000.0000' });
  });
});
