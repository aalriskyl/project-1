import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

function resolveMigrationSsl(databaseUrl: string, nodeEnv: string): 'require' | false {
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    if (sslMode === 'disable') {
      return false;
    }
    if (parsed.hostname.endsWith('.railway.internal') || parsed.hostname === 'localhost') {
      return false;
    }
    if (
      sslMode === 'require' ||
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

const connectionUrl = process.env['DIRECT_URL'] ?? process.env['DATABASE_URL'];
if (connectionUrl === undefined || connectionUrl.trim().length === 0) {
  console.error('DIRECT_URL or DATABASE_URL must be set to run migrations');
  process.exit(1);
}

const nodeEnv = process.env['NODE_ENV'] ?? 'development';
const sql = postgres(connectionUrl, {
  max: 1,
  connect_timeout: 15,
  ssl: resolveMigrationSsl(connectionUrl, nodeEnv),
  onnotice: false,
});

const MIGRATION_ADVISORY_LOCK_KEY = 88421091;

try {
  // Serialize concurrent replica startups so only one replica executes pending DDL.
  await sql`select pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_KEY})`;
  try {
    await migrate(drizzle(sql), { migrationsFolder: './src/db/migrations' });
    console.log('Database migrations applied successfully');
  } finally {
    await sql`select pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_KEY})`;
  }
} finally {
  await sql.end({ timeout: 5 });
}
