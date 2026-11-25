import { Decimal } from 'decimal.js';

// Money is always a Decimal in code and NUMERIC(19,4) in the DB. Never a JS float.
export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Money = InstanceType<typeof D>;

export const ZERO: Money = new D(0);

const AMOUNT_RE = /^-?\d{1,15}(\.\d{1,4})?$/;

/** Parse a naira amount from a string (or a number from JSON, via its string form). Rejects junk. */
export function parseNaira(value: unknown): Money {
  let s: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new MoneyError(`invalid amount: ${value}`);
    s = String(value);
  } else if (typeof value === 'string') {
    s = value.trim().replace(/,/g, '').replace(/^₦/, '');
  } else {
    throw new MoneyError('amount missing');
  }
  if (!AMOUNT_RE.test(s)) throw new MoneyError(`invalid amount: ${String(value)}`);
  return new D(s);
}

/** Paystack sends amounts in kobo as integers. */
export function koboToNaira(value: unknown): Money {
  const s = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  if (!/^\d{1,17}$/.test(s)) throw new MoneyError(`invalid kobo amount: ${String(value)}`);
  return new D(s).div(100);
}

export function money(value: Decimal.Value | Money): Money {
  return new D(value as Decimal.Value);
}

/** Value to pass as a query parameter for a NUMERIC(19,4) column. */
export function toDb(m: Money): string {
  return m.toFixed(4);
}

/** Round to the kobo (2 dp) — used when splitting amounts into instalments. */
export function toKobo(m: Money): Money {
  return m.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

export function formatNaira(m: Money): string {
  const neg = m.isNegative();
  const [whole, frac] = m.abs().toFixed(2).split('.') as [string, string];
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}₦${grouped}.${frac}`;
}

export class MoneyError extends Error {}
