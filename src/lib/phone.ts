/** Normalise a Nigerian mobile number to E.164 (+234XXXXXXXXXX). Returns null if it isn't one. */
export function normaliseNgPhone(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, '').replace(/^\+/, '');
  let national: string;
  if (/^234\d{10}$/.test(digits)) national = digits.slice(3);
  else if (/^0\d{10}$/.test(digits)) national = digits.slice(1);
  else if (/^[789]\d{9}$/.test(digits)) national = digits;
  else return null;
  if (!/^[789][01]\d{8}$/.test(national)) return null;
  return `+234${national}`;
}

export function isEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 254;
}
