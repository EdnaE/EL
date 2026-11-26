import { describe, expect, it } from 'vitest';
import { D, formatNaira, koboToNaira, parseNaira } from '../src/lib/money.js';
import { buildSchedule } from '../src/loans/loans.js';
import { addMonths, lagosDate } from '../src/lib/dates.js';
import { normaliseNgPhone } from '../src/lib/phone.js';
import { parseCsv } from '../src/lib/csv.js';
import { PaystackGateway } from '../src/gateways/paystack.js';
import { MonnifyGateway } from '../src/gateways/monnify.js';
import { hashPassword, verifyPassword } from '../src/lib/crypto.js';
import { monnifyWebhook, paystackWebhook, PAYSTACK_SECRET, MONNIFY_SECRET } from './helpers.js';

describe('money', () => {
  it('parses naira without floats', () => {
    expect(parseNaira('10,000.50').toFixed(4)).toBe('10000.5000');
    expect(parseNaira('₦5000').toFixed(2)).toBe('5000.00');
    expect(parseNaira(0.1).plus(parseNaira(0.2)).toString()).toBe('0.3');
    for (const bad of ['', 'abc', '1e5', '1.23456', 'NaN', null, undefined, Infinity]) expect(() => parseNaira(bad)).toThrow();
  });
  it('converts kobo', () => {
    expect(koboToNaira(1_000_000).toFixed(2)).toBe('10000.00');
    expect(koboToNaira('333').toFixed(2)).toBe('3.33');
    expect(() => koboToNaira(10.5)).toThrow();
    expect(() => koboToNaira(-1)).toThrow();
  });
  it('formats', () => {
    expect(formatNaira(D('1234567.891'))).toBe('₦1,234,567.89');
    expect(formatNaira(D(0))).toBe('₦0.00');
  });
});

describe('loan schedule', () => {
  it('sums exactly to principal + interest with kobo rounding', () => {
    const s = buildSchedule(D(10000), D(7), 7, '2026-01-31'); // flat 7% of principal, whole loan
    expect(s.interest.toFixed(2)).toBe('700.00');
    expect(s.instalments[0]!.amount.toFixed(2)).toBe('1528.57');
    expect(s.instalments[6]!.amount.toFixed(2)).toBe('1528.58');
    const sum = s.instalments.reduce((a, i) => a.plus(i.amount), D(0));
    expect(sum.toFixed(4)).toBe(s.total.toFixed(4));
    expect(buildSchedule(D(10000), D(7), 24, '2026-01-31').interest.toFixed(2)).toBe('700.00'); // tenor does not change it
    expect(() => buildSchedule(D(10000), D(101), 7, '2026-01-31')).toThrow();
    expect(s.instalments.map((i) => i.dueDate).slice(0, 3)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
  });
});

describe('dates / phone / csv', () => {
  it('uses Lagos calendar day', () => {
    expect(lagosDate(new Date('2026-11-30T23:30:00Z'))).toBe('2026-12-01');
    expect(addMonths('2026-12-15', 1)).toBe('2027-01-15');
  });
  it('normalises Nigerian numbers', () => {
    expect(normaliseNgPhone('0803 123 4567')).toBe('+2348031234567');
    expect(normaliseNgPhone('+234 803-123-4567')).toBe('+2348031234567');
    expect(normaliseNgPhone('2349031234567')).toBe('+2349031234567');
    expect(normaliseNgPhone('12345')).toBeNull();
  });
  it('parses quoted CSV', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\n\n1,2')).toEqual([['a', 'b'], ['x, y', 'say "hi"'], ['1', '2']]);
  });
});

describe('gateways', () => {
  const ps = new PaystackGateway(PAYSTACK_SECRET);
  const mn = new MonnifyGateway('k', MONNIFY_SECRET, 'c');
  it('paystack: verifies signature and parses DVA transfer', () => {
    const w = paystackWebhook('9900112233', 1_234_500, 'abc');
    expect(ps.verifySignature(w.raw, w.headers)).toBe(true);
    expect(ps.verifySignature(w.raw, { 'x-paystack-signature': w.headers['x-paystack-signature'].slice(0, -1) + '0' })).toBe(false);
    const p = ps.parseWebhook(JSON.parse(w.raw.toString()))!;
    expect(p.gatewayReference).toBe('paystack:abc');
    expect(p.accountNumber).toBe('9900112233');
    expect(p.amount.toFixed(2)).toBe('12345.00');
  });
  it('paystack: ignores non-DVA and non-success events', () => {
    expect(ps.parseWebhook({ event: 'transfer.success', data: {} })).toBeNull();
    expect(ps.parseWebhook({ event: 'charge.success', data: { status: 'success', channel: 'card' } })).toBeNull();
  });
  it('monnify: verifies signature and parses reserved-account payment', () => {
    const w = monnifyWebhook('5000000001', '2500.75', 'MNFY|1');
    expect(mn.verifySignature(w.raw, w.headers)).toBe(true);
    expect(mn.verifySignature(w.raw, { 'monnify-signature': 'x' })).toBe(false);
    const p = mn.parseWebhook(JSON.parse(w.raw.toString()))!;
    expect(p.gatewayReference).toBe('monnify:MNFY|1');
    expect(p.amount.toFixed(2)).toBe('2500.75');
  });
  it('a gateway with no secret configured rejects everything', () => {
    const w = paystackWebhook('1', 100);
    expect(new PaystackGateway('').verifySignature(w.raw, w.headers)).toBe(false);
  });
});

describe('passwords', () => {
  it('hashes with scrypt and verifies', async () => {
    const h = await hashPassword('s3cret pass');
    expect(h.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('s3cret pass', h)).toBe(true);
    expect(await verifyPassword('wrong', h)).toBe(false);
    expect(await verifyPassword('anything', null)).toBe(false);
  });
});
