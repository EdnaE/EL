import type { AppContext } from '../context.js';
import { withTransaction, isUniqueViolation } from '../db/pool.js';
import { audit, actorUserId, type Actor } from '../audit.js';
import { readTable } from '../lib/spreadsheet.js';
import { parseNaira, toDb, D, type Money, ZERO } from '../lib/money.js';
import { addMonths, isMonthStart } from '../lib/dates.js';
import { lockMembers } from '../ledger/ledger.js';
import { postIncoming } from '../ledger/incoming.js';
import { dispatch } from '../notify/outbox.js';

export class DeductionError extends Error {}

export interface UploadSummary {
  uploadId: string;
  matched: number;
  matchedTotal: Money;
  flagged: { lineNo: number; staffNumber: string; amount: string; status: string }[];
}

/** Last day of the month that starts on `period` (YYYY-MM-01). */
const monthEnd = (period: string) => {
  const next = addMonths(period, 1);
  const d = new Date(`${next}T00:00:00Z`);
  d.setUTCDate(0);
  return d.toISOString().slice(0, 10);
};

/**
 * Store a monthly salary-deduction schedule (.xlsx or CSV with staff_number and amount columns)
 * and match each line to a member.
 * Unknown staff numbers, bad amounts and repeats are flagged and will never be posted.
 */
export async function uploadDeductions(
  ctx: AppContext, actor: Actor, cooperativeId: string, period: string, file: string | Buffer, fileName?: string,
): Promise<UploadSummary> {
  if (!isMonthStart(period)) throw new DeductionError('period must be the first day of a month (YYYY-MM-01)');
  const { header, records } = await readTable(file);
  if (!header.includes('staff_number') || !header.includes('amount')) throw new DeductionError('the schedule needs staff_number and amount columns');

  return withTransaction(ctx.pool, async (c) => {
    let uploadId: string;
    try {
      const u = await c.query<{ id: string }>(
        `INSERT INTO deduction_uploads (cooperative_id, period, file_name, uploaded_by) VALUES ($1,$2,$3,$4) RETURNING id`,
        [cooperativeId, period, fileName ?? null, actorUserId(actor)],
      );
      uploadId = u.rows[0]!.id;
    } catch (err) {
      if (isUniqueViolation(err, 'deduction_uploads_one_per_period')) throw new DeductionError('a schedule for this month already exists');
      throw err;
    }
    const staffNumbers = records.map((r) => (r.staff_number ?? '').toUpperCase());
    const { rows: members } = await c.query<{ id: string; staff_number: string }>(
      'SELECT id, staff_number FROM members WHERE cooperative_id = $1 AND staff_number = ANY($2)',
      [cooperativeId, staffNumbers],
    );
    const byStaff = new Map(members.map((m) => [m.staff_number, m.id]));
    const seen = new Set<string>();
    const summary: UploadSummary = { uploadId, matched: 0, matchedTotal: ZERO, flagged: [] };

    for (const [i, r] of records.entries()) {
      const lineNo = i + 2;
      const staff = staffNumbers[i]!;
      const amountText = r.amount ?? '';
      let amount: Money | null = null;
      try {
        amount = parseNaira(amountText);
        if (amount.lte(0)) amount = null;
      } catch {
        amount = null;
      }
      const memberId = byStaff.get(staff) ?? null;
      let status: string;
      if (seen.has(staff)) status = 'duplicate';
      else if (!memberId) status = 'unknown_staff';
      else if (!amount) status = 'invalid_amount';
      else status = 'matched';
      seen.add(staff);
      await c.query(
        `INSERT INTO deduction_lines (upload_id, line_no, staff_number, amount_text, amount, member_id, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [uploadId, lineNo, staff, amountText, amount ? toDb(amount) : null, status === 'matched' ? memberId : null, status],
      );
      if (status === 'matched') {
        summary.matched++;
        summary.matchedTotal = summary.matchedTotal.plus(amount!);
      } else summary.flagged.push({ lineNo, staffNumber: staff, amount: amountText, status });
    }
    await audit(c, actor, 'deductions.upload', { type: 'deduction_upload', id: uploadId, cooperativeId }, {
      period, matched: summary.matched, flagged: summary.flagged.length, matched_total: toDb(summary.matchedTotal),
    });
    return summary;
  });
}

/**
 * Post every matched line of a schedule to the ledger in one transaction. Flagged lines are never posted.
 * Each deduction first pays the member's loan instalments due by the end of that month (oldest first);
 * the rest goes to savings.
 */
export async function postDeductions(ctx: AppContext, actor: Actor, uploadId: string): Promise<{ posted: number; total: Money }> {
  let receipts: string[] = [];
  const res = await withTransaction(ctx.pool, async (c) => {
    const up = await c.query<{ cooperative_id: string; period: string; status: string; coop_name: string }>(
      `SELECT u.cooperative_id, to_char(u.period, 'YYYY-MM-DD') AS period, u.status, co.name AS coop_name
         FROM deduction_uploads u JOIN cooperatives co ON co.id = u.cooperative_id WHERE u.id = $1 FOR UPDATE OF u`,
      [uploadId],
    );
    const upload = up.rows[0];
    if (!upload) throw new DeductionError('upload not found');
    if (upload.status !== 'pending') throw new DeductionError(`upload is already ${upload.status}`);

    const { rows: lines } = await c.query<{ id: string; member_id: string; amount: string }>(
      `SELECT id, member_id, amount FROM deduction_lines WHERE upload_id = $1 AND status = 'matched' ORDER BY line_no`,
      [uploadId],
    );
    const members = await lockMembers(c, lines.map((l) => l.member_id)); // consistent order, all at once
    let total = ZERO;
    for (const line of lines) {
      const amount = new D(line.amount);
      const alloc = await postIncoming(c, {
        member: members.get(line.member_id)!,
        cooperativeName: upload.coop_name,
        amount,
        entryDate: upload.period,
        reference: `deduction:${line.id}`,
        deductionLineId: line.id,
        createdBy: actorUserId(actor),
        applyToLoans: true,
        loansDueBy: monthEnd(upload.period),
        savingsType: 'deduction',
        sendReceipt: true,
      });
      if (alloc.receiptId) receipts.push(alloc.receiptId);
      await c.query(`UPDATE deduction_lines SET status = 'posted' WHERE id = $1`, [line.id]);
      total = total.plus(amount);
    }
    await c.query(`UPDATE deduction_uploads SET status = 'posted', posted_by = $2, posted_at = now() WHERE id = $1`, [
      uploadId, actorUserId(actor),
    ]);
    await audit(c, actor, 'deductions.post', { type: 'deduction_upload', id: uploadId, cooperativeId: upload.cooperative_id }, {
      posted: lines.length, total: toDb(total),
    });
    return { posted: lines.length, total };
  }).catch((err) => {
    receipts = [];
    throw err;
  });
  if (receipts.length) await dispatch(ctx, receipts).catch((err) => ctx.log.error({ err }, 'deduction receipts failed'));
  return res;
}
