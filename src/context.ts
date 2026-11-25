import type { Pool } from './db/pool.js';
import type { GatewayName, PaymentGateway } from './gateways/types.js';
import type { Mailer, SmsProvider } from './notify/providers.js';

export interface Logger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface AppContext {
  pool: Pool;
  gateways: Partial<Record<GatewayName, PaymentGateway>>;
  sms: SmsProvider;
  mailer: Mailer;
  log: Logger;
  /** Secret used to hash one-time codes and session tokens at rest. */
  codePepper: string;
  now: () => Date;
}

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

/** JSON-lines logger for services (Fastify has its own request logger). */
export const jsonLogger: Logger = {
  info: (obj, msg) => console.log(JSON.stringify({ level: 'info', time: new Date().toISOString(), msg, ...obj })),
  warn: (obj, msg) => console.warn(JSON.stringify({ level: 'warn', time: new Date().toISOString(), msg, ...obj })),
  error: (obj, msg) => console.error(JSON.stringify({ level: 'error', time: new Date().toISOString(), msg, ...obj })),
};
