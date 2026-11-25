import { loadConfig } from './config.js';
import { createPool } from './db/pool.js';
import { buildApp } from './http/app.js';
import { PaystackGateway } from './gateways/paystack.js';
import { MonnifyGateway } from './gateways/monnify.js';
import { ConsoleMailer, ConsoleSms, TermiiSms } from './notify/providers.js';
import { jsonLogger, type AppContext } from './context.js';
import type { GatewayName, PaymentGateway } from './gateways/types.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);

const gateways: Partial<Record<GatewayName, PaymentGateway>> = {};
if (config.PAYSTACK_SECRET_KEY) gateways.paystack = new PaystackGateway(config.PAYSTACK_SECRET_KEY, config.PAYSTACK_BASE_URL);
if (config.MONNIFY_CLIENT_SECRET) {
  gateways.monnify = new MonnifyGateway(config.MONNIFY_API_KEY, config.MONNIFY_CLIENT_SECRET, config.MONNIFY_CONTRACT_CODE, config.MONNIFY_BASE_URL);
}

const ctx: AppContext = {
  pool,
  gateways,
  sms: config.SMS_PROVIDER === 'termii' ? new TermiiSms(config.TERMII_API_KEY, config.TERMII_SENDER_ID, config.TERMII_BASE_URL) : new ConsoleSms(),
  mailer: new ConsoleMailer(),
  codePepper: config.CODE_PEPPER,
  log: jsonLogger,
  now: () => new Date(),
};

const app = buildApp(ctx, { logger: true });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: config.PORT, host: '0.0.0.0' });
