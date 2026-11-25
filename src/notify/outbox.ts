import type { AppContext } from '../context.js';
import type { Queryable } from '../db/pool.js';

export interface OutboxMessage {
  cooperativeId: string | null;
  channel: 'sms' | 'email';
  recipient: string;
  subject?: string;
  body: string;
  kind: string; // 'receipt', 'login_code', 'new_device_alert', 'lock_alert', ...
}

/**
 * Queue a message. Call inside the money transaction so a receipt exists if and only if the posting committed;
 * delivery happens after commit (dispatch), so a slow/broken SMS provider can never roll back money.
 */
export async function enqueue(q: Queryable, m: OutboxMessage): Promise<string> {
  const { rows } = await q.query<{ id: string }>(
    `INSERT INTO notifications (cooperative_id, channel, recipient, subject, body, kind)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [m.cooperativeId, m.channel, m.recipient, m.subject ?? null, m.body, m.kind],
  );
  return rows[0]!.id;
}

/** Send pending messages (all, or just the given ids). Safe to run concurrently: each row is claimed once. */
export async function dispatch(ctx: AppContext, ids?: string[]): Promise<{ sent: number; failed: number }> {
  const { rows } = await ctx.pool.query<{ id: string; channel: 'sms' | 'email'; recipient: string; subject: string | null; body: string }>(
    `UPDATE notifications SET status = 'sending', attempts = attempts + 1
      WHERE status = 'pending' AND ($1::bigint[] IS NULL OR id = ANY($1::bigint[]))
      RETURNING id, channel, recipient, subject, body`,
    [ids ?? null],
  );
  let sent = 0;
  let failed = 0;
  for (const n of rows) {
    try {
      const r = n.channel === 'sms'
        ? await ctx.sms.send(n.recipient, n.body)
        : await ctx.mailer.send(n.recipient, n.subject ?? 'EvesLedger', n.body);
      await ctx.pool.query(`UPDATE notifications SET status='sent', sent_at=now(), provider_ref=$2 WHERE id=$1`, [n.id, r.providerRef ?? null]);
      sent++;
    } catch (err) {
      // back to pending so the retry job picks it up; give up after 5 attempts
      await ctx.pool.query(
        `UPDATE notifications SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END, error=$2 WHERE id=$1`,
        [n.id, (err as Error).message],
      );
      ctx.log.warn({ notificationId: n.id, err: (err as Error).message }, 'notification send failed');
      failed++;
    }
  }
  return { sent, failed };
}
