import type { Queryable } from './db/pool.js';

export type Actor =
  | { type: 'user'; id: string }
  | { type: 'system'; id: string }        // e.g. 'billing-job', 'reconciliation-job'
  | { type: 'gateway'; id: 'paystack' | 'monnify' };

export const SYSTEM: Actor = { type: 'system', id: 'system' };

export function actorUserId(actor: Actor): string | null {
  return actor.type === 'user' ? actor.id : null;
}

/** Append one row to audit_log. Pass the transaction client so the audit row commits/rolls back with the action. */
export async function audit(
  q: Queryable,
  actor: Actor,
  action: string,
  item: { type: string; id: string | number | null; cooperativeId?: string | null },
  details?: Record<string, unknown>,
): Promise<void> {
  await q.query(
    `INSERT INTO audit_log (actor_type, actor_id, action, item_type, item_id, cooperative_id, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [actor.type, actor.id, action, item.type, item.id === null ? null : String(item.id), item.cooperativeId ?? null, details ?? null],
  );
}

/** Record an operational error outside the failed transaction (use the pool, not the rolled-back client). */
export async function logError(q: Queryable, operation: string, err: unknown, details?: Record<string, unknown>): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  await q.query('INSERT INTO error_log (operation, message, details) VALUES ($1, $2, $3)', [operation, message, details ?? null]);
}

export async function raiseAlert(
  q: Queryable,
  cooperativeId: string | null,
  kind: string,
  message: string,
  details?: Record<string, unknown>,
): Promise<void> {
  await q.query('INSERT INTO alerts (cooperative_id, kind, message, details) VALUES ($1, $2, $3, $4)', [
    cooperativeId,
    kind,
    message,
    details ?? null,
  ]);
}
