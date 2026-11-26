import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { handleWebhook } from '../payments/webhook.js';
import * as auth from '../auth/auth.js';
import { AuthError, type Role, type SessionUser } from '../auth/auth.js';
import { getBalances } from '../ledger/ledger.js';
import { importMembers } from '../members/import.js';
import { SpreadsheetError } from '../lib/spreadsheet.js';
import { DeductionError, postDeductions, uploadDeductions } from '../deductions/deductions.js';
import { normaliseNgPhone } from '../lib/phone.js';
import { memberSummary } from '../members/summary.js';
import { registerMemberApp } from './member-app.js';
import { lagosDate } from '../lib/dates.js';
import { formatNaira, toDb } from '../lib/money.js';

declare module 'fastify' {
  interface FastifyRequest { user?: SessionUser }
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const isFile = (b: unknown): b is string | Buffer => typeof b === 'string' || Buffer.isBuffer(b);

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'cache-control': 'no-store',
};

export function buildApp(ctx: AppContext, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024, trustProxy: true });

  app.addHook('onSend', async (_req, reply) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
      if (k === 'cache-control' && reply.hasHeader(k)) continue; // static files set their own caching
      reply.header(k, v);
    }
  });
  app.addContentTypeParser(['text/csv', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => done(null, body));
  app.addContentTypeParser([XLSX_MIME, 'application/octet-stream'], { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AuthError) return reply.code(err.code === 'locked' ? 423 : 401).send({ error: err.code });
    if (err instanceof DeductionError || err instanceof SpreadsheetError) return reply.code(400).send({ error: err.message });
    if (err instanceof z.ZodError) return reply.code(400).send({ error: 'invalid request', issues: err.issues.map((i) => i.path.join('.') + ': ' + i.message) });
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: e.message });
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'internal error' });
  });

  app.get('/healthz', async () => {
    await ctx.pool.query('SELECT 1');
    return { ok: true };
  });

  // ---------------------------------------------------------------- webhooks (raw body for signature check)
  app.register(async (hooks) => {
    hooks.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    hooks.removeContentTypeParser('application/json');
    hooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
    hooks.post<{ Params: { gateway: string } }>('/webhooks/:gateway', async (req, reply) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const result = await handleWebhook(ctx, req.params.gateway, raw, req.headers, req.ip);
      if (result.status === 'rejected') return reply.code(result.reason === 'bad_signature' ? 401 : 400).send({ ok: false });
      return reply.code(200).send({ ok: true });
    });
  });

  // ---------------------------------------------------------------- auth
  const requireUser = (roles?: Role[]) => async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers.authorization;
    const token = h?.startsWith('Bearer ') ? h.slice(7) : undefined;
    const user = token ? await auth.authenticate(ctx, token) : null;
    if (!user) return reply.code(401).send({ error: 'sign in required' });
    if (roles && !user.roles.some((r) => roles.includes(r))) return reply.code(403).send({ error: 'not allowed' });
    req.user = user;
  };
  /** Excos only see their own cooperative (el_support may see any). */
  const sameCoop = (req: FastifyRequest, coopId: string) => req.user!.roles.includes('el_support') || req.user!.cooperativeId === coopId;

  const phoneSchema = z.string().transform((s, c) => {
    const p = normaliseNgPhone(s);
    if (!p) c.addIssue({ code: 'custom', message: 'invalid Nigerian phone number' });
    return p ?? '';
  });

  app.post('/auth/exco/login', async (req) => {
    const b = z.object({ email: z.string().email(), password: z.string().min(1).max(200) }).parse(req.body);
    await auth.excoLoginStart(ctx, b.email, b.password);
    return { status: 'code_sent' };
  });
  app.post('/auth/exco/verify', async (req) => {
    const b = z.object({ email: z.string().email(), code: z.string() }).parse(req.body);
    return { token: await auth.excoLoginFinish(ctx, b.email, b.code) };
  });
  app.post('/auth/member/start', async (req) => {
    const b = z.object({ cooperativeId: z.string().uuid(), phone: phoneSchema }).parse(req.body);
    await auth.memberLoginStart(ctx, b.cooperativeId, b.phone);
    return { status: 'if_registered_code_sent' };
  });
  app.post('/auth/member/verify', async (req) => {
    const b = z.object({ cooperativeId: z.string().uuid(), phone: phoneSchema, code: z.string(), deviceId: z.string().min(16).max(200) }).parse(req.body);
    return auth.memberLoginFinish(ctx, b.cooperativeId, b.phone, b.code, b.deviceId);
  });
  app.post('/auth/member/confirm-device', async (req) => {
    const b = z.object({ cooperativeId: z.string().uuid(), phone: phoneSchema, code: z.string(), deviceId: z.string().min(16).max(200) }).parse(req.body);
    return { status: 'ok', token: await auth.memberConfirmDevice(ctx, b.cooperativeId, b.phone, b.code, b.deviceId) };
  });
  app.post('/auth/email/start', { preHandler: requireUser() }, async (req) => {
    await auth.startEmailVerification(ctx, req.user!.id);
    return { status: 'code_sent' };
  });
  app.post('/auth/email/verify', { preHandler: requireUser() }, async (req) => {
    const b = z.object({ code: z.string() }).parse(req.body);
    await auth.confirmEmail(ctx, req.user!.id, b.code);
    return { status: 'verified' };
  });

  registerMemberApp(app);

  app.get<{ Params: { slug: string } }>('/public/coops/:slug', async (req, reply) => {
    const { rows } = await ctx.pool.query<{ id: string; name: string }>('SELECT id, name FROM cooperatives WHERE slug = $1', [req.params.slug]);
    if (!rows[0]) return reply.code(404).send({ error: 'not found' });
    return rows[0];
  });

  app.post('/auth/logout', async (req) => {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) await auth.logout(ctx, h.slice(7));
    return { status: 'signed_out' };
  });

  // ---------------------------------------------------------------- member: own records only
  app.get('/me/summary', { preHandler: requireUser(['member']) }, async (req) =>
    memberSummary(ctx.pool, req.user!.memberId!, lagosDate(ctx.now())),
  );

  app.get('/me/balance', { preHandler: requireUser(['member']) }, async (req) => {
    const memberId = req.user!.memberId!;
    const bal = await getBalances(ctx.pool, memberId);
    const { rows } = await ctx.pool.query(
      `SELECT to_char(entry_date,'YYYY-MM-DD') AS date, type, account, direction, amount, narration
         FROM ledger_entries WHERE member_id = $1 ORDER BY entry_date DESC, id DESC LIMIT 20`,
      [memberId],
    );
    return {
      savings: toDb(bal.savings), savingsDisplay: formatNaira(bal.savings),
      loanOutstanding: toDb(bal.loanOutstanding), loanOutstandingDisplay: formatNaira(bal.loanOutstanding),
      recent: rows,
    };
  });

  // ---------------------------------------------------------------- exco
  app.post<{ Params: { coopId: string } }>('/coops/:coopId/members/import',
    { preHandler: requireUser(['secretary', 'treasurer', 'el_support']) }, async (req, reply) => {
      if (!sameCoop(req, req.params.coopId)) return reply.code(403).send({ error: 'not allowed' });
      if (!isFile(req.body)) return reply.code(415).send({ error: 'send the register as .xlsx or text/csv' });
      const result = await importMembers(ctx, { type: 'user', id: req.user!.id }, req.params.coopId, req.body);
      return reply.code(result.errors.length ? 422 : 200).send(result);
    });

  app.post<{ Params: { coopId: string }; Querystring: { period?: string; fileName?: string } }>('/coops/:coopId/deductions',
    { preHandler: requireUser(['treasurer']) }, async (req, reply) => {
      if (!sameCoop(req, req.params.coopId)) return reply.code(403).send({ error: 'not allowed' });
      if (!isFile(req.body)) return reply.code(415).send({ error: 'send the schedule as .xlsx or text/csv' });
      const s = await uploadDeductions(ctx, { type: 'user', id: req.user!.id }, req.params.coopId, req.query.period ?? '', req.body, req.query.fileName);
      return { ...s, matchedTotal: toDb(s.matchedTotal) };
    });

  app.post<{ Params: { uploadId: string } }>('/deductions/:uploadId/post', { preHandler: requireUser(['treasurer']) }, async (req, reply) => {
    const up = await ctx.pool.query<{ cooperative_id: string }>('SELECT cooperative_id FROM deduction_uploads WHERE id = $1', [req.params.uploadId]);
    if (!up.rows[0] || !sameCoop(req, up.rows[0].cooperative_id)) return reply.code(404).send({ error: 'not found' });
    const r = await postDeductions(ctx, { type: 'user', id: req.user!.id }, req.params.uploadId);
    return { posted: r.posted, total: toDb(r.total) };
  });

  return app;
}
