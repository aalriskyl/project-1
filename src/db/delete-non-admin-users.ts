import { sql } from 'drizzle-orm';
import { env } from '@/config/env.ts';
import { closeDb, db, type Database } from '@/db/client.ts';
import { logger } from '@/lib/logging/logger.ts';

/**
 * Permanently removes every user with `role <> 'admin'` together with the rows that
 * would otherwise block the delete through ON DELETE RESTRICT foreign keys.
 *
 * Delete order is significant:
 *   payment_transactions -> warranties -> product_reviews -> orders -> users
 * Everything else referencing users/orders is ON DELETE CASCADE (tokens, cart items,
 * addresses, voucher redemptions, order items) or ON DELETE SET NULL (articles,
 * media uploads, voucher/warranty order links), so no manual handling is needed.
 *
 * This script is intentionally NOT wired into db:migrate — it is a one-off,
 * irreversible data operation guarded by an explicit confirmation flag.
 */

const DRY_RUN_FLAG = '--dry-run';
const CONFIRM_FLAG = '--yes';
const CONFIRM_ENV = 'DB_DELETE_NON_ADMINS_CONFIRM';
const PRODUCTION_ALLOW_ENV = 'DB_DELETE_NON_ADMINS_ALLOW_PRODUCTION';

const nonAdminIds = sql`(select id from public.users where role <> 'admin')`;

export interface DeletionImpact {
  readonly users: number;
  readonly productReviews: number;
  readonly warranties: number;
  readonly paymentTransactions: number;
  readonly orders: number;
}

export async function getDeletionImpact(database: Database): Promise<DeletionImpact> {
  const rows = await database.execute(sql`
    SELECT
      (SELECT count(*) FROM public.users WHERE role <> 'admin')::bigint AS users,
      (SELECT count(*) FROM public.product_reviews WHERE user_id IN ${nonAdminIds})::bigint AS product_reviews,
      (SELECT count(*) FROM public.warranties WHERE user_id IN ${nonAdminIds})::bigint AS warranties,
      (SELECT count(*) FROM public.payment_transactions
        WHERE order_id IN (SELECT id FROM public.orders WHERE user_id IN ${nonAdminIds}))::bigint AS payment_transactions,
      (SELECT count(*) FROM public.orders WHERE user_id IN ${nonAdminIds})::bigint AS orders
  `);
  const row = rows[0];
  const asCount = (value: unknown): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  return {
    users: asCount(row?.['users']),
    productReviews: asCount(row?.['product_reviews']),
    warranties: asCount(row?.['warranties']),
    paymentTransactions: asCount(row?.['payment_transactions']),
    orders: asCount(row?.['orders']),
  };
}

export async function deleteNonAdminUsers(database: Database): Promise<number> {
  return database.transaction(async (tx) => {
    // RESTRICT on orders.user_id is enforced through payment_transactions.
    await tx.execute(sql`
      DELETE FROM public.payment_transactions
      WHERE order_id IN (SELECT id FROM public.orders WHERE user_id IN ${nonAdminIds})
    `);
    // RESTRICT on users.id.
    await tx.execute(sql`DELETE FROM public.warranties WHERE user_id IN ${nonAdminIds}`);
    await tx.execute(sql`DELETE FROM public.product_reviews WHERE user_id IN ${nonAdminIds}`);
    await tx.execute(sql`DELETE FROM public.orders WHERE user_id IN ${nonAdminIds}`);

    const deleted = await tx.execute(sql`
      DELETE FROM public.users WHERE role <> 'admin' RETURNING id
    `);
    return deleted.length;
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes(DRY_RUN_FLAG);
  const confirmed = args.includes(CONFIRM_FLAG) || process.env[CONFIRM_ENV] === 'true';

  if (!dryRun && !confirmed) {
    console.error(
      'Aborted: this permanently deletes all non-admin users and their dependent rows.\n' +
        `Preview with: bun run db:delete-non-admins -- --dry-run\n` +
        `Execute with: bun run db:delete-non-admins -- --yes`,
    );
    process.exit(1);
  }

  if (!dryRun && env.NODE_ENV === 'production' && process.env[PRODUCTION_ALLOW_ENV] !== 'true') {
    console.error(`Refusing to delete users in production without ${PRODUCTION_ALLOW_ENV}=true`);
    process.exit(1);
  }

  try {
    const impact = await getDeletionImpact(db);
    console.log('Rows targeted for deletion:');
    console.log(`  users:                ${impact.users}`);
    console.log(`  product_reviews:      ${impact.productReviews}`);
    console.log(`  warranties:           ${impact.warranties}`);
    console.log(`  payment_transactions: ${impact.paymentTransactions}`);
    console.log(`  orders:               ${impact.orders}`);

    if (dryRun) {
      console.log('\nDry run — no rows were deleted.');
      return;
    }
    if (impact.users === 0) {
      console.log('\nNo non-admin users to delete.');
      return;
    }

    const deleted = await deleteNonAdminUsers(db);
    logger.info({ deletedUsers: deleted }, 'Non-admin users deleted');
    console.log(`\nDeleted ${deleted} non-admin user(s).`);
  } finally {
    await closeDb();
  }
}

if (import.meta.main) {
  await main();
}
