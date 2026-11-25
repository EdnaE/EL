import pg from 'pg';
import { migrate } from '../src/db/migrate.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://el:el@localhost:5432/el_test';

/** Fresh schema once per test run. Tests isolate themselves by creating their own cooperative. */
export default async function setup() {
  if (!/test/.test(TEST_DB)) throw new Error('refusing to reset a database whose name does not contain "test"');
  const pool = new pg.Pool({ connectionString: TEST_DB });
  await pool.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
  await migrate(pool);
  await pool.end();
}
