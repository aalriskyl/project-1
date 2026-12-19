import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { withCertificateVerification } from '@/db/ssl.ts';

function resolveMigrationSsl(databaseUrl: string, nodeEnv: string): 'require' | false {
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    if (parsed.hostname.endsWith('.railway.internal') || parsed.hostname === 'localhost') {
      return false;
    }
    if (sslMode === 'disable') {
      return nodeEnv === 'production' ? 'require' : false;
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
  return nodeEnv === 'production' ? 'require' : false;
}

function isSupavisorTransactionPooler(databaseUrl: string): boolean {
  try {
    const parsed = new URL(databaseUrl);
    return parsed.hostname.endsWith('.pooler.supabase.com') && parsed.port === '6543';
  } catch {
    return false;
  }
}

const connectionUrl = process.env['DIRECT_URL'] ?? process.env['DATABASE_URL'];
if (connectionUrl === undefined || connectionUrl.trim().length === 0) {
  console.error('DIRECT_URL or DATABASE_URL must be set to run migrations');
  process.exit(1);
}

if (isSupavisorTransactionPooler(connectionUrl)) {
  console.error(
    'Refusing to run migrations against Supavisor transaction pooler (:6543). Set DIRECT_URL to the session pooler (:5432) or direct Postgres host.',
  );
  process.exit(1);
}

const nodeEnv = process.env['NODE_ENV'] ?? 'development';
const sql = postgres(connectionUrl, {
  max: 1,
  connect_timeout: 15,
  ssl: withCertificateVerification(
    resolveMigrationSsl(connectionUrl, nodeEnv),
    connectionUrl,
    process.env['DATABASE_CA_CERT'],
  ),
  onnotice: false,
  connection: {
    lock_timeout: 10_000,
    statement_timeout: 120_000,
  },
});

const MIGRATION_ADVISORY_LOCK_KEY = 88421091;

try {
  // Serialize concurrent replica startups so only one replica executes pending DDL.
  await sql`select pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY})`;
  try {
    await migrate(drizzle(sql), { migrationsFolder: './src/db/migrations' });
    console.log('Database migrations applied successfully');
  } finally {
    try {
      await sql`select pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY})`;
    } catch {
      // Connection teardown releases session-level advisory locks automatically;
      // do not mask an underlying migration error.
    }
  }
} finally {
  await sql.end({ timeout: 5 });
}
