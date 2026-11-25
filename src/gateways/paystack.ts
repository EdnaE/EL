import { koboToNaira } from '../lib/money.js';
import { hmacHex, safeEqual } from '../lib/crypto.js';
import {
  GatewayPayloadError, headerValue,
  type CreatedVirtualAccount, type InboundPayment, type PaymentGateway, type VirtualAccountRequest,
} from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

/**
 * Paystack Dedicated Virtual Accounts.
 * Webhook: HMAC-SHA512 of the raw body with the secret key, hex, in `x-paystack-signature`.
 */
export class PaystackGateway implements PaymentGateway {
  readonly name = 'paystack' as const;

  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.paystack.co',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  verifySignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    const sig = headerValue(headers, 'x-paystack-signature');
    if (!sig || !this.secretKey) return false;
    return safeEqual(hmacHex('sha512', this.secretKey, rawBody), sig.toLowerCase());
  }

  parseWebhook(body: unknown): InboundPayment | null {
    const b = obj(body);
    if (b.event !== 'charge.success') return null;
    const data = obj(b.data);
    if (data.status !== 'success') return null;
    if (data.channel !== 'dedicated_nuban') return null; // only transfers into virtual accounts
    if (data.currency !== 'NGN') throw new GatewayPayloadError(`unsupported currency ${String(data.currency)}`);
    const reference = data.reference;
    if (typeof reference !== 'string' || !reference) throw new GatewayPayloadError('missing reference');
    const accountNumber =
      obj(data.authorization).receiver_bank_account_number ?? obj(data.metadata).receiver_account_number;
    if (typeof accountNumber !== 'string' || !accountNumber) throw new GatewayPayloadError('missing receiver account number');
    const paidAtRaw = data.paid_at ?? data.paidAt ?? data.created_at;
    const paidAt = typeof paidAtRaw === 'string' ? new Date(paidAtRaw) : new Date();
    return {
      gatewayReference: `paystack:${reference}`,
      eventType: 'charge.success',
      accountNumber,
      amount: koboToNaira(data.amount),
      paidAt: Number.isNaN(paidAt.getTime()) ? new Date() : paidAt,
    };
  }

  private async call(path: string, body: Json): Promise<Json> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.secretKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const json = obj(await res.json().catch(() => ({})));
    if (!res.ok || json.status !== true) throw new Error(`paystack ${path} failed: ${String(json.message ?? res.status)}`);
    return obj(json.data);
  }

  async createVirtualAccount(req: VirtualAccountRequest): Promise<CreatedVirtualAccount> {
    const [first, ...rest] = req.fullName.trim().split(/\s+/);
    const customer = await this.call('/customer', {
      email: req.email ?? `${req.memberId}@members.evesledger.invalid`,
      first_name: first,
      last_name: rest.join(' ') || first,
      phone: req.phone,
      metadata: { el_member_id: req.memberId },
    });
    // split_code routes 100% of every transfer to the cooperative's subaccount.
    const account = await this.call('/dedicated_account', {
      customer: customer.customer_code,
      preferred_bank: 'wema-bank',
      split_code: req.settlementCode,
    });
    return {
      accountNumber: String(account.account_number),
      bankName: String(obj(account.bank).name ?? ''),
      accountName: String(account.account_name ?? ''),
      customerRef: String(customer.customer_code),
    };
  }
}
