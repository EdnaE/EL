import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { audit, logError, raiseAlert } from '../audit.js';
import { lockMembers } from '../ledger/ledger.js';
import { postIncoming } from '../ledger/incoming.js';
import { dispatch } from '../notify/outbox.js';
import { sha256Hex } from '../lib/crypto.js';
import { lagosDate } from '../lib/dates.js';
import { toDb } from '../lib/money.js';
import { GatewayPayloadError, type GatewayName } from '../gateways/types.js';

export type WebhookResult =
  | { status: 'rejected'; reason: 'bad_signature' | 'invalid_json' | 'invalid_payload' | 'unknown_gateway' }
  | { status: 'ignored' }
  | { status: 'duplicate' }
  | { status: 'unmatched'; eventId: string }
  | { status: 'posted'; eventId: string; memberId: string };

/**
 * Receive one gateway webhook: verify signature → record event exactly once → post to the ledger.
 * Everything from the event insert to the ledger entries, receipt and audit row is one transaction.
 */
export async function handleWebhook(
  ctx: AppContext,
  gatewayName: string,
  rawBody: Buffer,
  headers: Record<string, string | string[] | undefined>,
  remoteIp?: string,
): Promise<WebhookResult> {
  const reject = async (reason: Extract<WebhookResult, { status: 'rejected' }>['reason']): Promise<WebhookResult> => {
    await ctx.pool.query(
      'INSERT INTO webhook_rejections (gateway, reason, remote_ip, body_sha256) VALUES ($1,$2,$3,$4)',
      [gatewayName.slice(0, 32), reason, remoteIp ?? null, sha256Hex(rawBody)],
    );
    ctx.log.warn({ gateway: gatewayName, reason, remoteIp }, 'webhook rejected');
    return { status: 'rejected', reason };
  };

  const gateway = ctx.gateways[gatewayName as GatewayName];
  if (!gateway) return reject('unknown_gateway');

  // 1. Signature first, over the exact bytes. Nothing else happens before this passes.
  if (!gateway.verifySignature(rawBody, headers)) return reject('bad_signature');

  let body: unknown;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return reject('invalid_json');
  }

  let payment;
  try {
    payment = gateway.parseWebhook(body);
  } catch (err) {
    if (err instanceof GatewayPayloadError) {
      await logError(ctx.pool, 'webhook.parse', err, { gateway: gateway.name });
      return reject('invalid_payload');
    }
    throw err;
  }
  if (!payment) return { status: 'ignored' };
  if (payment.amount.lte(0)) return reject('invalid_payload');

  let notifyIds: string[] = [];
  const result = await withTransaction(ctx.pool, async (c): Promise<WebhookResult> => {
    // 2. Exactly once: the UNIQUE gateway_reference makes a concurrent/duplicate delivery a no-op.
    const ins = await c.query<{ id: string }>(
      `INSERT INTO payment_events (gateway, gateway_reference, event_type, account_number, amount, paid_at, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (gateway_reference) DO NOTHING RETURNING id`,
      [gateway.name, payment.gatewayReference, payment.eventType, payment.accountNumber, toDb(payment.amount), payment.paidAt, body],
    );
    const eventId = ins.rows[0]?.id;
    if (!eventId) return { status: 'duplicate' };

    const va = await c.query<{ member_id: string; cooperative_id: string; coop_name: string }>(
      `SELECT v.member_id, m.cooperative_id, co.name AS coop_name
         FROM virtual_accounts v JOIN members m ON m.id = v.member_id JOIN cooperatives co ON co.id = m.cooperative_id
        WHERE v.account_number = $1 AND v.gateway = $2`,
      [payment.accountNumber, gateway.name],
    );
    const owner = va.rows[0];
    if (!owner) {
      // Money has reached the coop's bank, but we can't tell whose it is. Keep the event, alert, post nothing.
      await c.query(`UPDATE payment_events SET error = 'unknown_account' WHERE id = $1`, [eventId]);
      await raiseAlert(c, null, 'unmatched_payment', `Payment to unknown account ${payment.accountNumber}`, {
        payment_event_id: eventId,
        amount: toDb(payment.amount),
      });
      await audit(c, { type: 'gateway', id: gateway.name }, 'payment.unmatched', { type: 'payment_event', id: eventId }, {
        account_number: payment.accountNumber,
      });
      return { status: 'unmatched', eventId };
    }

    const members = await lockMembers(c, [owner.member_id]);
    const member = members.get(owner.member_id)!;
    const alloc = await postIncoming(c, {
      member,
      cooperativeName: owner.coop_name,
      amount: payment.amount,
      entryDate: lagosDate(payment.paidAt),
      reference: payment.gatewayReference,
      paymentEventId: eventId,
      applyToLoans: true,
      savingsType: 'contribution',
      sendReceipt: true,
    });
    await c.query('UPDATE payment_events SET processed = true, processed_at = now(), member_id = $2 WHERE id = $1', [
      eventId,
      member.id,
    ]);
    await audit(c, { type: 'gateway', id: gateway.name }, 'payment.posted', {
      type: 'payment_event', id: eventId, cooperativeId: member.cooperative_id,
    }, { member_id: member.id, amount: toDb(payment.amount), to_loan: toDb(alloc.toLoan), to_savings: toDb(alloc.toSavings) });
    if (alloc.receiptId) notifyIds = [alloc.receiptId];
    return { status: 'posted', eventId, memberId: member.id };
  }).catch(async (err) => {
    await logError(ctx.pool, 'webhook.post', err, { gateway: gateway.name, reference: payment.gatewayReference });
    throw err; // gateway gets a 5xx and retries; nothing was recorded
  });

  if (result.status === 'duplicate') ctx.log.info({ reference: payment.gatewayReference }, 'duplicate webhook ignored');
  if (notifyIds.length) await dispatch(ctx, notifyIds).catch((err) => ctx.log.error({ err }, 'receipt dispatch failed'));
  return result;
}
