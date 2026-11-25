import type { Money } from '../lib/money.js';

export type GatewayName = 'paystack' | 'monnify';

/** A confirmed inbound transfer into a member's virtual account, normalised across gateways. */
export interface InboundPayment {
  gatewayReference: string;
  eventType: string;
  accountNumber: string;
  amount: Money;       // naira
  paidAt: Date;
}

export interface VirtualAccountRequest {
  memberId: string;
  fullName: string;
  email: string | null;
  phone: string;
  /** Gateway-side code that settles 100% of funds into the cooperative's own bank account. */
  settlementCode: string;
}

export interface CreatedVirtualAccount {
  accountNumber: string;
  bankName: string;
  accountName: string;
  customerRef: string;
}

/**
 * One interface for every gateway so Paystack and Monnify can be swapped.
 * EL never holds money: accounts are created with a split that settles 100% to the cooperative.
 */
export interface PaymentGateway {
  readonly name: GatewayName;
  /** Verify the webhook signature over the exact raw bytes received. Must be constant-time. */
  verifySignature(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  /** Returns the inbound payment, or null if this event is not a successful inbound transfer (ignore it). */
  parseWebhook(body: unknown): InboundPayment | null;
  createVirtualAccount(req: VirtualAccountRequest): Promise<CreatedVirtualAccount>;
}

export class GatewayPayloadError extends Error {}

export function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}
