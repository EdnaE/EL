import { afterAll, describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, seedMember, paystackWebhook } from './helpers.js';
import { buildApp } from '../src/http/app.js';
import { handleWebhook } from '../src/payments/webhook.js';

const ctx = makeCtx();
const app = buildApp(ctx);
afterAll(async () => { await app.close(); });

const lastCode = () => /(\d{6})/.exec(ctx.sms.sent.at(-1)!.body)![1]!;

async function signIn(coop: string, phone: string) {
  await app.inject({ method: 'POST', url: '/auth/member/start', payload: { cooperativeId: coop, phone } });
  const r = await app.inject({ method: 'POST', url: '/auth/member/verify', payload: { cooperativeId: coop, phone, code: lastCode(), deviceId: 'dev-0123456789abcdef' } });
  return r.json().token as string;
}

describe('member app', () => {
  it('serves the shell with strict CSP, no inline script, and the slug escaped by validation', async () => {
    const res = await app.inject({ method: 'GET', url: '/app/nama' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("script-src 'self'");
    expect(res.body).toContain('data-slug="nama"');
    expect(res.body).not.toMatch(/<script>(?!<\/script>)/);
    expect(res.body).toMatch(/<script src="\/app\/static\/app\.js\?v=[0-9a-f]{10}" defer>/);
    expect((await app.inject({ method: 'GET', url: '/app/%3Cscript%3E' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/app/NAMA' })).statusCode).toBe(404);
  });

  it('serves static files with long caching and the manifest per cooperative', async () => {
    const js = await app.inject({ method: 'GET', url: '/app/static/app.js' });
    expect(js.headers['cache-control']).toContain('immutable');
    expect(js.headers['content-type']).toContain('javascript');
    expect(js.body).not.toContain('innerHTML');
    expect((await app.inject({ method: 'GET', url: '/app/static/../../package.json' })).statusCode).toBe(404);
    const man = await app.inject({ method: 'GET', url: '/app/nama/manifest.webmanifest' });
    expect(man.json()).toMatchObject({ start_url: '/app/nama', theme_color: '#3a0d63' });
    const sw = await app.inject({ method: 'GET', url: '/app/sw.js' });
    expect(sw.body).not.toContain('{{V}}');
  });

  it('looks up a cooperative by slug', async () => {
    const coop = await seedCoop(ctx);
    const slug = `c-${Date.now()}`;
    await ctx.pool.query('UPDATE cooperatives SET slug = $2 WHERE id = $1', [coop, slug]);
    expect((await app.inject({ method: 'GET', url: `/public/coops/${slug}` })).json()).toMatchObject({ id: coop });
    expect((await app.inject({ method: 'GET', url: '/public/coops/none-such' })).statusCode).toBe(404);
  });

  it('summary shows savings, account to pay into, loan and recent activity — own records only', async () => {
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const other = await seedMember(ctx, coop);
    for (const [acct, kobo] of [[m.accountNumber, 1_500_000], [other.accountNumber, 900_000]] as const) {
      const w = paystackWebhook(acct, kobo);
      await handleWebhook(ctx, 'paystack', w.raw, w.headers);
    }
    const token = await signIn(coop, m.phone);
    const s = (await app.inject({ method: 'GET', url: '/me/summary', headers: { authorization: `Bearer ${token}` } })).json();
    expect(s.savings).toEqual({ value: '15000.0000', display: '₦15,000.00' });
    expect(s.payInto.accountNumber).toBe(m.accountNumber);
    expect(s.loan).toBeNull();
    expect(s.recent).toHaveLength(1);
    expect(s.recent[0]).toMatchObject({ label: 'Payment received', sign: '+', display: '₦15,000.00' });
  });

  it('sign out ends the session', async () => {
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const token = await signIn(coop, m.phone);
    const auth = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'GET', url: '/me/summary', headers: auth })).statusCode).toBe(200);
    await app.inject({ method: 'POST', url: '/auth/logout', headers: auth });
    expect((await app.inject({ method: 'GET', url: '/me/summary', headers: auth })).statusCode).toBe(401);
  });
});
