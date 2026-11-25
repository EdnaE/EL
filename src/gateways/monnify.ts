import { parseNaira } from '../lib/money.js';
import { hmacHex, safeEqual } from '../lib/crypto.js';
import {
  GatewayPayloadError, headerValue,
  type CreatedVirtualAccount, type InboundPayment, type PaymentGateway, type VirtualAccountRequest,
} from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});

/**
 * Monnify Reserved Accounts.
 * Webhook: HMAC-SHA512 of the raw body with the client secret, hex, in `monnify-signature`.
 */
export class MonnifyGateway implements PaymentGateway {
  readonly name = 'monnify' as const;

  constructor(
    private readonly apiKey: string,
    private readonly clientSecret: string,
    private readonly contractCode: string,
    private readonly baseUrl = 'https://sandbox.monnify.com',
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  verifySignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean {
    const sig = headerValue(headers, 'monnify-signature');
    if (!sig || !this.clientSecret) return false;
    return safeEqual(hmacHex('sha512', this.clientSecret, rawBody), sig.toLowerCase());
  }

  parseWebhook(body: unknown): InboundPayment | null {
    const b = obj(body);
    if (b.eventType !== 'SUCCESSFUL_TRANSACTION') return null;
    const d = obj(b.eventData);
    if (d.paymentStatus !== 'PAID') return null;
    if (obj(d.product).type !== 'RESERVED_ACCOUNT') return null;
    if (d.currency !== undefined && d.currency !== 'NGN') throw new GatewayPayloadError(`unsupported currency ${String(d.currency)}`);
    const reference = d.transactionReference;
    if (typeof reference !== 'string' || !reference) throw new GatewayPayloadError('missing transactionReference');
    const accountNumber = obj(d.destinationAccountInformation).accountNumber;
    if (typeof accountNumber !== 'string' || !accountNumber) throw new GatewayPayloadError('missing destination account');
    const paidAt = typeof d.paidOn === 'string' ? new Date(d.paidOn.replace(' ', 'T') + '+01:00') : new Date();
    return {
      gatewayReference: `monnify:${reference}`,
      eventType: 'SUCCESSFUL_TRANSACTION',
      accountNumber,
      amount: parseNaira(d.amountPaid),
      paidAt: Number.isNaN(paidAt.getTime()) ? new Date() : paidAt,
    };
  }

  private async token(): Promise<string> {
    const basic = Buffer.from(`${this.apiKey}:${this.clientSecret}`).toString('base64');
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/auth/login`, { method: 'POST', headers: { Authorization: `Basic ${basic}` } });
    const json = obj(await res.json().catch(() => ({})));
    const token = obj(json.responseBody).accessToken;
    if (!res.ok || typeof token !== 'string') throw new Error('monnify auth failed');
    return token;
  }

  async createVirtualAccount(req: VirtualAccountRequest): Promise<CreatedVirtualAccount> {
    const token = await this.token();
    const res = await this.fetchImpl(`${this.baseUrl}/api/v2/bank-transfer/reserved-accounts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        accountReference: req.memberId,
        accountName: req.fullName,
        currencyCode: 'NGN',
        contractCode: this.contractCode,
        customerEmail: req.email ?? `${req.memberId}@members.evesledger.invalid`,
        customerName: req.fullName,
        getAllAvailableBanks: false,
        // settle 100% into the cooperative's own sub-account; EL never holds funds
        incomeSplitConfig: [{ subAccountCode: req.settlementCode, splitPercentage: 100, feeBearer: true }],
      }),
    });
    const json = obj(await res.json().catch(() => ({})));
    if (!res.ok || json.requestSuccessful !== true) throw new Error(`monnify reserve account failed: ${String(json.responseMessage ?? res.status)}`);
    const rb = obj(json.responseBody);
    const acct = obj((rb.accounts as unknown[] | undefined)?.[0]);
    return {
      accountNumber: String(acct.accountNumber),
      bankName: String(acct.bankName ?? ''),
      accountName: String(acct.accountName ?? rb.accountName ?? ''),
      customerRef: String(rb.accountReference ?? req.memberId),
    };
  }
}
