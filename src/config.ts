import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().min(1),
  CODE_PEPPER: z.string().min(16, 'CODE_PEPPER must be at least 16 characters'),
  PAYSTACK_SECRET_KEY: z.string().default(''),
  PAYSTACK_BASE_URL: z.string().url().default('https://api.paystack.co'),
  MONNIFY_API_KEY: z.string().default(''),
  MONNIFY_CLIENT_SECRET: z.string().default(''),
  MONNIFY_CONTRACT_CODE: z.string().default(''),
  MONNIFY_BASE_URL: z.string().url().default('https://sandbox.monnify.com'),
  SMS_PROVIDER: z.enum(['console', 'termii']).default('console'),
  TERMII_API_KEY: z.string().default(''),
  TERMII_SENDER_ID: z.string().default('EvesLedger'),
  TERMII_BASE_URL: z.string().url().default('https://api.ng.termii.com'),
  EMAIL_PROVIDER: z.enum(['console']).default('console'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Read .env from the project folder if there is one (real environment variables win).
  if (env === process.env) {
    try { process.loadEnvFile(); } catch { /* no .env file: use the environment as it is */ }
  }
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production') {
    if (c.PAYSTACK_SECRET_KEY.startsWith('sk_test_')) throw new Error('production must use live Paystack keys');
    if (c.SMS_PROVIDER === 'console') throw new Error('production needs a real SMS provider');
  }
  return c;
}
