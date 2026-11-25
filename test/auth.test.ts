import { describe, expect, it } from 'vitest';
import { makeCtx, seedCoop, seedMember, seedExco, count } from './helpers.js';
import * as auth from '../src/auth/auth.js';

const lastCode = (ctx: ReturnType<typeof makeCtx>, channel: 'sms' | 'email') => {
  const list = channel === 'sms' ? ctx.sms.sent : ctx.mailer.sent;
  return /(\d{6})/.exec(list[list.length - 1]!.body)![1]!;
};
const wrong = (code: string) => (code === '000000' ? '111111' : '000000');

describe('auth', () => {
  it('codes are stored hashed, never in plain text', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await auth.memberLoginStart(ctx, coop, m.phone);
    const code = lastCode(ctx, 'sms');
    const { rows } = await ctx.pool.query('SELECT code_hash FROM verification_codes WHERE user_id = $1', [m.userId]);
    expect(rows[0].code_hash).not.toContain(code);
    expect(rows[0].code_hash).toHaveLength(64);
  });

  it('member: phone + SMS code, no email on file → signed in, SMS new-device alert', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await auth.memberLoginStart(ctx, coop, m.phone);
    const r = await auth.memberLoginFinish(ctx, coop, m.phone, lastCode(ctx, 'sms'), 'device-aaaaaaaaaaaaaaaa');
    expect(r.status).toBe('ok');
    const user = await auth.authenticate(ctx, (r as { token: string }).token);
    expect(user?.memberId).toBe(m.memberId);
    expect(user?.roles).toEqual(['member']);
    expect(ctx.sms.sent.at(-1)!.body).toContain('new phone');
  });

  it('member: new device with email → email code required, then alert email', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop, { email: `m${Date.now()}@example.com` });
    await auth.memberLoginStart(ctx, coop, m.phone);
    const r = await auth.memberLoginFinish(ctx, coop, m.phone, lastCode(ctx, 'sms'), 'device-bbbbbbbbbbbbbbbb');
    expect(r.status).toBe('email_code_required');
    const token = await auth.memberConfirmDevice(ctx, coop, m.phone, lastCode(ctx, 'email'), 'device-bbbbbbbbbbbbbbbb');
    expect(await auth.authenticate(ctx, token)).not.toBeNull();
    expect(ctx.mailer.sent.at(-1)!.subject).toContain('New sign-in');
    // same device next time: SMS code only
    await auth.memberLoginStart(ctx, coop, m.phone);
    expect((await auth.memberLoginFinish(ctx, coop, m.phone, lastCode(ctx, 'sms'), 'device-bbbbbbbbbbbbbbbb')).status).toBe('ok');
  });

  it('codes expire after 10 minutes', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await auth.memberLoginStart(ctx, coop, m.phone);
    const code = lastCode(ctx, 'sms');
    ctx.clock.now = new Date(ctx.clock.now.getTime() + 10 * 60 * 1000 + 1);
    await expect(auth.memberLoginFinish(ctx, coop, m.phone, code, 'device-cccccccccccccccc')).rejects.toMatchObject({ code: 'expired' });
  });

  it('a code dies after 5 wrong tries', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    await auth.memberLoginStart(ctx, coop, m.phone);
    const code = lastCode(ctx, 'sms');
    for (let i = 0; i < 5; i++) await expect(auth.verifyCode(ctx, m.userId, 'login', wrong(code))).rejects.toThrow();
    // reset the per-user counter so we test the per-code limit alone
    await ctx.pool.query('UPDATE users SET failed_code_count = 0 WHERE id = $1', [m.userId]);
    await expect(auth.verifyCode(ctx, m.userId, 'login', code)).rejects.toMatchObject({ code: 'invalid' });
  });

  it('6 wrong codes → 15-minute lock + exco alert', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop);
    const sec = await seedExco(ctx, coop, ['secretary']);
    await auth.memberLoginStart(ctx, coop, m.phone);
    let code = lastCode(ctx, 'sms');
    for (let i = 0; i < 5; i++) await expect(auth.verifyCode(ctx, m.userId, 'login', wrong(code))).rejects.toMatchObject({ code: 'invalid' });
    await auth.memberLoginStart(ctx, coop, m.phone);
    code = lastCode(ctx, 'sms');
    await expect(auth.verifyCode(ctx, m.userId, 'login', wrong(code))).rejects.toMatchObject({ code: 'locked' });
    // correct code is refused while locked
    await expect(auth.verifyCode(ctx, m.userId, 'login', code)).rejects.toMatchObject({ code: 'locked' });
    expect(await count(ctx, `SELECT 1 FROM alerts WHERE kind = 'account_locked' AND details->>'user_id' = $1`, [m.userId])).toBe(1);
    expect(ctx.mailer.sent.some((e) => e.to === sec.email && e.subject.includes('locked'))).toBe(true);
    // after 15 minutes a fresh code works
    ctx.clock.now = new Date(ctx.clock.now.getTime() + 15 * 60 * 1000 + 1);
    await auth.memberLoginStart(ctx, coop, m.phone);
    await expect(auth.verifyCode(ctx, m.userId, 'login', lastCode(ctx, 'sms'))).resolves.toBeUndefined();
  });

  it('exco: password + email code every login', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const t = await seedExco(ctx, coop, ['treasurer']);
    await expect(auth.excoLoginStart(ctx, t.email, 'wrong password')).rejects.toMatchObject({ code: 'invalid' });
    await auth.excoLoginStart(ctx, t.email, t.password);
    const token = await auth.excoLoginFinish(ctx, t.email, lastCode(ctx, 'email'));
    expect((await auth.authenticate(ctx, token))?.roles).toEqual(['treasurer']);
    expect(await count(ctx, `SELECT 1 FROM audit_log WHERE action = 'auth.login' AND actor_id = $1`, [t.userId])).toBe(1);
  });

  it('members cannot use the exco login', async () => {
    const ctx = makeCtx();
    const coop = await seedCoop(ctx);
    const m = await seedMember(ctx, coop, { email: `x${Date.now()}@example.com` });
    await expect(auth.excoLoginStart(ctx, `x${Date.now()}@example.com`, 'whatever')).rejects.toThrow();
    void m;
  });
});
