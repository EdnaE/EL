// Demo data for local/staging: `npm run seed:demo`, then open http://localhost:3000/app/nama-demo
// Sign in as Ada Obi with 0803 123 4567; in dev the SMS code is printed in the server log.
// Never run against production.
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config.js';
import { createPool } from '../db/pool.js';
import { jsonLogger, type AppContext } from '../context.js';
import { PaystackGateway } from '../gateways/paystack.js';
import { ConsoleMailer, ConsoleSms } from '../notify/providers.js';
import { importMembers } from '../members/import.js';
import { handleWebhook } from '../payments/webhook.js';
import { applyForLoan, decideLoan, recordDisbursement } from '../loans/loans.js';
import { postDeductions, uploadDeductions } from '../deductions/deductions.js';
import { hashPassword, hmacHex } from '../lib/crypto.js';
import { D } from '../lib/money.js';

const config = loadConfig();
if (config.NODE_ENV === 'production') throw new Error('seed-demo must never run in production');
const pool = createPool(config.DATABASE_URL);
const secret = 'sk_test_demo_seed_only';
const ctx: AppContext = {
  pool, gateways: { paystack: new PaystackGateway(secret) }, sms: new ConsoleSms(), mailer: new ConsoleMailer(),
  log: jsonLogger, codePepper: config.CODE_PEPPER, now: () => new Date(),
};
const system = { type: 'system' as const, id: 'seed-demo' };

try {
  const exists = await pool.query('SELECT id FROM cooperatives WHERE slug = $1', ['nama-demo']);
  if (exists.rows.length) {
    console.log('demo already seeded: open /app/nama-demo');
  } else {
    const co = await pool.query<{ id: string }>(
      `INSERT INTO cooperatives (name, slug, bank_name, bank_account_number, bank_account_name, paystack_split_code, loan_approvals_required)
       VALUES ('NAMA Staff Cooperative (demo)', 'nama-demo', 'Demo Bank', '0000000000', 'NAMA Staff Coop', 'SPL_demo', 1) RETURNING id`,
    );
    const coopId = co.rows[0]!.id;
    await importMembers(ctx, system, coopId, [
      'staff_number,full_name,phone,email',
      'NAMA-0001,Ada Obi,08031234567,',
      'NAMA-0002,Musa Bello,08051234567,',
      'NAMA-0003,Ngozi Eze,08091234567,',
    ].join('\n'));
    const { rows: members } = await pool.query<{ id: string; staff_number: string }>(
      'SELECT id, staff_number FROM members WHERE cooperative_id = $1 ORDER BY staff_number', [coopId],
    );
    const accounts = ['9930012345', '9930012346', '9930012347'];
    for (const [i, m] of members.entries()) {
      await pool.query(
        `INSERT INTO virtual_accounts (member_id, gateway, account_number, bank_name, account_name) VALUES ($1,'paystack',$2,'Wema Bank',$3)`,
        [m.id, accounts[i], `NAMA COOP/${['ADA OBI', 'MUSA BELLO', 'NGOZI EZE'][i]}`],
      );
    }
    const pay = async (account: string, naira: number, paidAt: string) => {
      const raw = Buffer.from(JSON.stringify({ event: 'charge.success', data: {
        reference: `demo_${randomUUID()}`, amount: naira * 100, currency: 'NGN', status: 'success', channel: 'dedicated_nuban', paid_at: paidAt,
        authorization: { receiver_bank_account_number: account } } }));
      await handleWebhook(ctx, 'paystack', raw, { 'x-paystack-signature': hmacHex('sha512', secret, raw) });
    };
    const [ada] = members;
    await pay(accounts[0]!, 15000, '2026-08-28T10:00:00Z');
    await pay(accounts[0]!, 15000, '2026-09-27T10:00:00Z');
    await pay(accounts[1]!, 20000, '2026-09-27T10:00:00Z');

    const exco = await pool.query<{ id: string }>(
      `INSERT INTO users (cooperative_id, full_name, email, password_hash, email_verified_at) VALUES ($1,'Demo Treasurer','treasurer@demo.invalid',$2,now()) RETURNING id`,
      [coopId, await hashPassword('demo-password-only')],
    );
    const excoId = exco.rows[0]!.id;
    await pool.query(`INSERT INTO user_roles (user_id, role) VALUES ($1,'treasurer'),($1,'loan_committee')`, [excoId]);
    const actor = { type: 'user' as const, id: excoId };

    const loanId = await applyForLoan(ctx, system, { memberId: ada!.id, principal: D(60000), flatRatePct: D(5), tenorMonths: 6, purpose: 'School fees' });
    await decideLoan(ctx, excoId, loanId, 'approve');
    await recordDisbursement(ctx, actor, loanId, { disbursedOn: '2026-09-05', bankReference: 'DEMO-TRF-001', firstDueDate: '2026-10-25' });

    const up = await uploadDeductions(ctx, actor, coopId, '2026-10-01', 'staff_number,amount\nNAMA-0001,20000\nNAMA-0002,15000\nNAMA-0003,12000\n', 'october.csv');
    await postDeductions(ctx, actor, up.uploadId);
    await pay(accounts[0]!, 5000, '2026-11-20T10:00:00Z');
    console.log('demo seeded: open /app/nama-demo and sign in with 0803 123 4567');
  }
} finally {
  await pool.end();
}
