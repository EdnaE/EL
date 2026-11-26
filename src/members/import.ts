import type { AppContext } from '../context.js';
import { withTransaction } from '../db/pool.js';
import { audit, type Actor } from '../audit.js';
import { readTable } from '../lib/spreadsheet.js';
import { isEmail, normaliseNgPhone } from '../lib/phone.js';

export interface ImportRowError { line: number; staffNumber: string; error: string }
export interface ImportResult { created: number; errors: ImportRowError[] }

/**
 * Import members from the coop's register: an .xlsx file (first sheet) or CSV.
 * Required columns: staff_number, full_name, phone. Optional: email, coop_id.
 * All-or-nothing: if any row is invalid, nothing is imported and every problem is reported.
 */
export async function importMembers(ctx: AppContext, actor: Actor, cooperativeId: string, file: string | Buffer): Promise<ImportResult> {
  const { header, records } = await readTable(file);
  for (const col of ['staff_number', 'full_name', 'phone']) {
    if (!header.includes(col)) return { created: 0, errors: [{ line: 1, staffNumber: '', error: `missing column ${col}` }] };
  }
  const errors: ImportRowError[] = [];
  const seenStaff = new Set<string>();
  const seenPhone = new Set<string>();
  const rows = records.map((r, i) => {
    const line = i + 2;
    const staffNumber = (r.staff_number ?? '').toUpperCase();
    const phone = normaliseNgPhone(r.phone ?? '');
    const email = (r.email ?? '').toLowerCase() || null;
    const fullName = (r.full_name ?? '').replace(/\s+/g, ' ');
    if (!staffNumber) errors.push({ line, staffNumber, error: 'staff number is empty' });
    if (!fullName) errors.push({ line, staffNumber, error: 'name is empty' });
    if (!phone) errors.push({ line, staffNumber, error: `invalid phone "${r.phone ?? ''}"` });
    if (email && !isEmail(email)) errors.push({ line, staffNumber, error: `invalid email "${email}"` });
    if (seenStaff.has(staffNumber)) errors.push({ line, staffNumber, error: 'staff number repeated in file' });
    if (phone && seenPhone.has(phone)) errors.push({ line, staffNumber, error: 'phone repeated in file' });
    seenStaff.add(staffNumber);
    if (phone) seenPhone.add(phone);
    return { line, staffNumber, fullName, phone: phone ?? '', email, coopId: r.coop_id || null };
  });
  if (errors.length) return { created: 0, errors };

  return withTransaction(ctx.pool, async (c) => {
    const existing = await c.query<{ staff_number: string; phone: string }>(
      `SELECT staff_number, phone FROM members WHERE cooperative_id = $1 AND (staff_number = ANY($2) OR phone = ANY($3))`,
      [cooperativeId, rows.map((r) => r.staffNumber), rows.map((r) => r.phone)],
    );
    const exStaff = new Set(existing.rows.map((r) => r.staff_number));
    const exPhone = new Set(existing.rows.map((r) => r.phone));
    for (const r of rows) {
      if (exStaff.has(r.staffNumber)) errors.push({ line: r.line, staffNumber: r.staffNumber, error: 'staff number already registered' });
      if (exPhone.has(r.phone)) errors.push({ line: r.line, staffNumber: r.staffNumber, error: 'phone already registered' });
    }
    if (errors.length) return { created: 0, errors };

    for (const r of rows) {
      const m = await c.query<{ id: string }>(
        `INSERT INTO members (cooperative_id, staff_number, full_name, phone, email, coop_id)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [cooperativeId, r.staffNumber, r.fullName, r.phone, r.email, r.coopId],
      );
      const memberId = m.rows[0]!.id;
      const u = await c.query<{ id: string }>(
        `INSERT INTO users (cooperative_id, member_id, full_name, email, phone) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [cooperativeId, memberId, r.fullName, r.email, r.phone],
      );
      await c.query(`INSERT INTO user_roles (user_id, role) VALUES ($1, 'member')`, [u.rows[0]!.id]);
    }
    await audit(c, actor, 'members.import', { type: 'cooperative', id: cooperativeId, cooperativeId }, { count: rows.length });
    return { created: rows.length, errors: [] };
  });
}
