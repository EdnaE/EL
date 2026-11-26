import type { AppContext } from '../context.js';
import type { Queryable } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import { audit, raiseAlert } from '../audit.js';
import { hmacHex, randomToken, safeEqual, sixDigitCode, verifyPassword } from '../lib/crypto.js';
import { enqueue, dispatch } from '../notify/outbox.js';

export type Purpose = 'email_verify' | 'sms_verify' | 'login' | 'new_device';
export type Role = 'member' | 'treasurer' | 'secretary' | 'president' | 'loan_committee' | 'el_support';

export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_TRIES_PER_CODE = 5;
export const LOCK_AFTER_WRONG = 6;
export const LOCK_MS = 15 * 60 * 1000;
const EXCO_SESSION_MS = 12 * 60 * 60 * 1000;
const MEMBER_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const EXCO_ROLES: Role[] = ['treasurer', 'secretary', 'president', 'loan_committee', 'el_support'];

export class AuthError extends Error {
  constructor(public readonly code: 'invalid' | 'locked' | 'expired', message: string = code) { super(message); }
}

interface UserRow {
  id: string; cooperative_id: string | null; member_id: string | null; full_name: string;
  email: string | null; phone: string | null; password_hash: string | null; locked_until: Date | null;
  email_verified_at: Date | null; roles: Role[];
}

const USER_SQL = `SELECT u.*, COALESCE(array_agg(r.role) FILTER (WHERE r.role IS NOT NULL), '{}') AS roles
                    FROM users u LEFT JOIN user_roles r ON r.user_id = u.id`;

async function findUser(q: Queryable, where: string, params: unknown[]): Promise<UserRow | null> {
  const { rows } = await q.query<UserRow & { roles: string | Role[] }>(`${USER_SQL} WHERE ${where} GROUP BY u.id`, params);
  const r = rows[0];
  if (!r) return null;
  // pg returns enum[] as a '{a,b}' string
  const raw = r.roles as unknown;
  const roles = Array.isArray(raw) ? (raw as Role[]) : (String(raw).replace(/[{}]/g, '').split(',').filter(Boolean) as Role[]);
  return { ...r, roles };
}

const hashCode = (ctx: AppContext, userId: string, purpose: Purpose, code: string) =>
  hmacHex('sha256', ctx.codePepper, `${userId}:${purpose}:${code}`);
const hashToken = (ctx: AppContext, token: string) => hmacHex('sha256', ctx.codePepper, `session:${token}`);

/** Create a new code (previous unused codes of the same purpose stop working) and queue it for delivery. */
export async function issueCode(ctx: AppContext, user: UserRow, purpose: Purpose, channel: 'sms' | 'email'): Promise<string> {
  const code = sixDigitCode();
  const recipient = channel === 'sms' ? user.phone : user.email;
  if (!recipient) throw new AuthError('invalid', `user has no ${channel}`);
  const id = await withTransaction(ctx.pool, async (c) => {
    await c.query(`UPDATE verification_codes SET consumed_at = now() WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL`, [user.id, purpose]);
    await c.query(`INSERT INTO verification_codes (user_id, purpose, code_hash, expires_at) VALUES ($1,$2,$3,$4)`, [
      user.id, purpose, hashCode(ctx, user.id, purpose, code), new Date(ctx.now().getTime() + CODE_TTL_MS),
    ]);
    return enqueue(c, {
      cooperativeId: user.cooperative_id, channel, recipient, kind: `code_${purpose}`,
      subject: 'Your EvesLedger code',
      body: `Your EvesLedger code is ${code}. It expires in 10 minutes. Never share it with anyone.`,
    });
  });
  await dispatch(ctx, [id]);
  return code;
}

/**
 * Check a code. Wrong codes count per code (5 tries) and per user: the 6th wrong code locks the user for
 * 15 minutes and alerts the coop's excos.
 */
export async function verifyCode(ctx: AppContext, userId: string, purpose: Purpose, code: string): Promise<void> {
  const now = ctx.now();
  const outcome = await withTransaction(ctx.pool, async (c) => {
    const u = await c.query<{ locked_until: Date | null; cooperative_id: string | null; full_name: string }>(
      'SELECT locked_until, cooperative_id, full_name FROM users WHERE id = $1 FOR UPDATE', [userId],
    );
    const user = u.rows[0];
    if (!user) return 'invalid' as const;
    if (user.locked_until && user.locked_until > now) return 'locked' as const;
    const v = await c.query<{ id: string; code_hash: string; expires_at: Date; attempts: number }>(
      `SELECT id, code_hash, expires_at, attempts FROM verification_codes
        WHERE user_id = $1 AND purpose = $2 AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [userId, purpose],
    );
    const row = v.rows[0];
    const good = !!row && row.expires_at > now && row.attempts < MAX_TRIES_PER_CODE &&
      /^\d{6}$/.test(code) && safeEqual(row.code_hash, hashCode(ctx, userId, purpose, code));
    if (good) {
      await c.query('UPDATE verification_codes SET consumed_at = now() WHERE id = $1', [row.id]);
      await c.query('UPDATE users SET failed_code_count = 0 WHERE id = $1', [userId]);
      return 'ok' as const;
    }
    if (row) {
      await c.query(
        `UPDATE verification_codes SET attempts = attempts + 1,
           consumed_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE consumed_at END WHERE id = $1`,
        [row.id, MAX_TRIES_PER_CODE],
      );
    }
    const f = await c.query<{ failed_code_count: number }>(
      'UPDATE users SET failed_code_count = failed_code_count + 1 WHERE id = $1 RETURNING failed_code_count', [userId],
    );
    if (f.rows[0]!.failed_code_count >= LOCK_AFTER_WRONG) {
      await c.query('UPDATE users SET failed_code_count = 0, locked_until = $2 WHERE id = $1', [userId, new Date(now.getTime() + LOCK_MS)]);
      await raiseAlert(c, user.cooperative_id, 'account_locked', `${user.full_name} locked after ${LOCK_AFTER_WRONG} wrong codes`, { user_id: userId });
      await audit(c, { type: 'system', id: 'auth' }, 'auth.locked', { type: 'user', id: userId, cooperativeId: user.cooperative_id });
      // email every exco of the coop
      const excos = await c.query<{ email: string }>(
        `SELECT DISTINCT u.email FROM users u JOIN user_roles r ON r.user_id = u.id
          WHERE u.cooperative_id = $1 AND r.role IN ('treasurer','secretary','president') AND u.email IS NOT NULL`,
        [user.cooperative_id],
      );
      for (const e of excos.rows) {
        await enqueue(c, { cooperativeId: user.cooperative_id, channel: 'email', recipient: e.email, kind: 'lock_alert',
          subject: 'EvesLedger: account locked', body: `${user.full_name}'s account was locked for 15 minutes after ${LOCK_AFTER_WRONG} wrong codes.` });
      }
      return 'now_locked' as const;
    }
    return row && row.expires_at <= now ? ('expired' as const) : ('invalid' as const);
  });
  if (outcome === 'ok') return;
  if (outcome === 'now_locked') {
    await dispatch(ctx).catch(() => undefined);
    throw new AuthError('locked');
  }
  throw new AuthError(outcome);
}

async function createSession(ctx: AppContext, userId: string, ttlMs: number): Promise<string> {
  const token = randomToken();
  await ctx.pool.query('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,$3)', [
    hashToken(ctx, token), userId, new Date(ctx.now().getTime() + ttlMs),
  ]);
  return token;
}

export interface SessionUser { id: string; cooperativeId: string | null; memberId: string | null; roles: Role[] }

export async function authenticate(ctx: AppContext, token: string): Promise<SessionUser | null> {
  const { rows } = await ctx.pool.query<{ user_id: string }>(
    'SELECT user_id FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2', [hashToken(ctx, token), ctx.now()],
  );
  if (!rows[0]) return null;
  const u = await findUser(ctx.pool, 'u.id = $1', [rows[0].user_id]);
  return u ? { id: u.id, cooperativeId: u.cooperative_id, memberId: u.member_id, roles: u.roles } : null;
}

// ---------------------------------------------------------------- exco: password + email code every login

export async function excoLoginStart(ctx: AppContext, email: string, password: string): Promise<{ userId: string }> {
  const user = await findUser(ctx.pool, 'lower(u.email) = lower($1)', [email]);
  const okPw = await verifyPassword(password, user?.password_hash ?? null);
  if (!user || !okPw || !user.roles.some((r) => EXCO_ROLES.includes(r))) throw new AuthError('invalid');
  if (user.locked_until && user.locked_until > ctx.now()) throw new AuthError('locked');
  await issueCode(ctx, user, 'login', 'email');
  return { userId: user.id };
}

export async function excoLoginFinish(ctx: AppContext, email: string, code: string): Promise<string> {
  const user = await findUser(ctx.pool, 'lower(u.email) = lower($1)', [email]);
  if (!user) throw new AuthError('invalid');
  await verifyCode(ctx, user.id, 'login', code);
  await audit(ctx.pool, { type: 'user', id: user.id }, 'auth.login', { type: 'user', id: user.id, cooperativeId: user.cooperative_id });
  return createSession(ctx, user.id, EXCO_SESSION_MS);
}

// ---------------------------------------------------------------- member: phone + SMS code; email code on a new device

export async function memberLoginStart(ctx: AppContext, cooperativeId: string, phone: string): Promise<void> {
  const user = await findUser(ctx.pool, 'u.cooperative_id = $1 AND u.phone = $2 AND u.member_id IS NOT NULL', [cooperativeId, phone]);
  if (!user || (user.locked_until && user.locked_until > ctx.now())) return; // same response either way: no enumeration
  await issueCode(ctx, user, 'login', 'sms');
}

export type MemberLoginResult = { status: 'ok'; token: string } | { status: 'email_code_required' };

export async function memberLoginFinish(ctx: AppContext, cooperativeId: string, phone: string, code: string, deviceId: string): Promise<MemberLoginResult> {
  const user = await findUser(ctx.pool, 'u.cooperative_id = $1 AND u.phone = $2 AND u.member_id IS NOT NULL', [cooperativeId, phone]);
  if (!user) throw new AuthError('invalid');
  await verifyCode(ctx, user.id, 'login', code);
  const deviceHash = hmacHex('sha256', ctx.codePepper, `device:${deviceId}`);
  const known = await ctx.pool.query('SELECT 1 FROM user_devices WHERE user_id = $1 AND device_hash = $2', [user.id, deviceHash]);
  if (!known.rows.length && user.email && user.email_verified_at) {
    await issueCode(ctx, user, 'new_device', 'email');
    return { status: 'email_code_required' };
  }
  return { status: 'ok', token: await finishMemberSession(ctx, user, deviceHash, !known.rows.length) };
}

export async function memberConfirmDevice(ctx: AppContext, cooperativeId: string, phone: string, code: string, deviceId: string): Promise<string> {
  const user = await findUser(ctx.pool, 'u.cooperative_id = $1 AND u.phone = $2 AND u.member_id IS NOT NULL', [cooperativeId, phone]);
  if (!user) throw new AuthError('invalid');
  await verifyCode(ctx, user.id, 'new_device', code);
  return finishMemberSession(ctx, user, hmacHex('sha256', ctx.codePepper, `device:${deviceId}`), true);
}

async function finishMemberSession(ctx: AppContext, user: UserRow, deviceHash: string, newDevice: boolean): Promise<string> {
  if (newDevice) {
    await ctx.pool.query('INSERT INTO user_devices (user_id, device_hash) VALUES ($1,$2) ON CONFLICT DO NOTHING', [user.id, deviceHash]);
    const recipient = user.email ?? user.phone;
    if (recipient) {
      const id = await enqueue(ctx.pool, {
        cooperativeId: user.cooperative_id, channel: user.email ? 'email' : 'sms', recipient, kind: 'new_device_alert',
        subject: 'New sign-in to EvesLedger',
        body: 'Your EvesLedger account was just opened on a new phone or browser. If this was not you, call your cooperative secretary now.',
      });
      await dispatch(ctx, [id]).catch(() => undefined);
    }
  }
  await audit(ctx.pool, { type: 'user', id: user.id }, 'auth.login', { type: 'user', id: user.id, cooperativeId: user.cooperative_id }, { new_device: newDevice });
  return createSession(ctx, user.id, MEMBER_SESSION_MS);
}

// ---------------------------------------------------------------- email verification (sign-up / add email later)

export async function startEmailVerification(ctx: AppContext, userId: string): Promise<void> {
  const user = await findUser(ctx.pool, 'u.id = $1', [userId]);
  if (!user?.email) throw new AuthError('invalid', 'no email on file');
  await issueCode(ctx, user, 'email_verify', 'email');
}

export async function confirmEmail(ctx: AppContext, userId: string, code: string): Promise<void> {
  await verifyCode(ctx, userId, 'email_verify', code);
  await ctx.pool.query('UPDATE users SET email_verified_at = now() WHERE id = $1', [userId]);
  await audit(ctx.pool, { type: 'user', id: userId }, 'auth.email_verified', { type: 'user', id: userId });
}

export async function logout(ctx: AppContext, token: string): Promise<void> {
  await ctx.pool.query('UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [hashToken(ctx, token)]);
}
