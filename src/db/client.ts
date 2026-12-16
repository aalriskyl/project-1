import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres, { type Sql } from 'postgres';
import { env } from '@/config/env.ts';
import * as schema from '@/db/schema/index.ts';
import { withCertificateVerification } from '@/db/ssl.ts';

/**
 * Single reusable Postgres connection pool configured for Supabase Supavisor transaction mode:
 * - `prepare: false` is required when connecting through Supavisor transaction pooler (port 6543).
 * - Explicit small pool (`DB_POOL_MAX`) prevents exhausting Supabase connection limits across instances.
 * - SSL is enforced in production; the certificate is verified when `DATABASE_CA_CERT` is set.
 */
function resolveSslMode(databaseUrl: string, nodeEnv: string): 'require' | false {
  if (nodeEnv === 'production') {
    return 'require';
  }
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    if (sslMode === 'disable') {
      return false;
    }
    if (
      sslMode === 'require' ||
      sslMode === 'verify-ca' ||
      sslMode === 'verify-full' ||
      parsed.hostname.endsWith('.supabase.com') ||
      parsed.hostname.endsWith('.supabase.co')
    ) {
      return 'require';
    }
  } catch {
    return false;
  }
  return false;
}

const databaseSsl = withCertificateVerification(
  resolveSslMode(env.DATABASE_URL, env.NODE_ENV),
  env.DATABASE_URL,
  env.DATABASE_CA_CERT,
);

/** False when traffic is encrypted but the server's identity is not checked. */
export const isDbCertificateVerified = typeof databaseSsl === 'object';

const DB_QUERY_TIMEOUT_SEC = Math.max(1, Math.ceil(env.REQUEST_TIMEOUT_MS / 1_000));

export const queryClient: Sql = postgres(env.DATABASE_URL, {
  prepare: false,
  // Supavisor transaction pooler (:6543) does not support PostgreSQL wire-protocol
  // pipelining; postgres@4 defaults to max_pipeline=100, which wedges backend slots
  // in ClientRead under concurrent queries (e.g. Promise.all).
  max_pipeline: 1,
  max: env.DB_POOL_MAX,
  idle_timeout: env.DB_IDLE_TIMEOUT_SEC,
  connect_timeout: env.DB_CONNECT_TIMEOUT_SEC,
  query_timeout: DB_QUERY_TIMEOUT_SEC,
  queue_timeout: DB_QUERY_TIMEOUT_SEC,
  ssl: databaseSsl,
  onnotice: false,
  // Direct/session Postgres connections honor these startup GUCs; Supavisor transaction mode
  // (:6543) drops startup parameters, so configure role-level defaults with docs/supabase-role-hardening.sql.
  connection: {
    statement_timeout: env.REQUEST_TIMEOUT_MS,
    lock_timeout: Math.min(5_000, env.REQUEST_TIMEOUT_MS),
  },
});

export type Database = PostgresJsDatabase<typeof schema>;

export const db: Database = drizzle(queryClient, { schema });

export async function checkDbReadiness(database: Database = db): Promise<boolean> {
  try {
    await database.execute(sql`select 1`);
    return true;
  } catch {
    return false;
  }
}

export async function closeDb(): Promise<void> {
  await queryClient.end({ timeout: 5 });
}
