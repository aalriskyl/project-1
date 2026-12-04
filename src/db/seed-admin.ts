import { env } from '@/config/env.ts';
import { closeDb, db } from '@/db/client.ts';
import { seedAdminUser } from '@/db/seeders/users.seeder.ts';
import { logger } from '@/lib/logging/logger.ts';

const DEFAULT_DEV_ADMIN_EMAIL = 'admin@admin.com';
const DEFAULT_DEV_ADMIN_PASSWORD = 'admin123';

async function main(): Promise<void> {
  if (env.NODE_ENV === 'production' && process.env['SEED_ALLOW_PRODUCTION'] !== 'true') {
    throw new Error(
      'Refusing to run admin seeder in production without SEED_ALLOW_PRODUCTION=true and explicit credentials',
    );
  }

  const email = process.env['SEED_DEV_ADMIN_EMAIL'] ?? DEFAULT_DEV_ADMIN_EMAIL;
  const password = process.env['SEED_DEV_ADMIN_PASSWORD'] ?? DEFAULT_DEV_ADMIN_PASSWORD;

  if (env.NODE_ENV === 'production' && process.env['SEED_DEV_ADMIN_PASSWORD'] === undefined) {
    throw new Error(
      'SEED_DEV_ADMIN_PASSWORD must be explicitly set when running the admin seeder in production',
    );
  }

  try {
    const result = await seedAdminUser(db, {
      email,
      password,
      displayName: 'Admin',
    });
    logger.info(
      { userId: result.id, email: result.email, created: result.created },
      'Admin seed completed',
    );
    console.log(
      result.created
        ? `Seeded admin user: ${result.email} (id: ${result.id})`
        : `Admin user already exists: ${result.email} (id: ${result.id})`,
    );
  } finally {
    await closeDb();
  }
}

if (import.meta.main) {
  await main();
}
