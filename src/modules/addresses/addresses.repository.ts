import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Database } from '@/db/client.ts';
import { regions } from '@/db/schema/regions.ts';
import { userAddresses } from '@/db/schema/user-addresses.ts';
import { users } from '@/db/schema/users.ts';
import { ConflictError } from '@/lib/shared/errors.ts';
import { MAX_ADDRESSES_PER_USER } from '@/modules/addresses/addresses.schema.ts';
import type { AddressesRepository, UserAddressWithRegions } from '@/types/addresses.types.ts';

export function createAddressesRepository(db: Database): AddressesRepository {
  const provinceRegion = alias(regions, 'province_region');
  const cityRegion = alias(regions, 'city_region');
  const districtRegion = alias(regions, 'district_region');
  const villageRegion = alias(regions, 'village_region');

  const selectColumns = {
    id: userAddresses.id,
    userId: userAddresses.userId,
    label: userAddresses.label,
    recipientName: userAddresses.recipientName,
    phone: userAddresses.phone,
    provinceCode: userAddresses.provinceCode,
    cityCode: userAddresses.cityCode,
    districtCode: userAddresses.districtCode,
    villageCode: userAddresses.villageCode,
    streetAddress: userAddresses.streetAddress,
    postalCode: userAddresses.postalCode,
    notes: userAddresses.notes,
    isDefault: userAddresses.isDefault,
    createdAt: userAddresses.createdAt,
    updatedAt: userAddresses.updatedAt,
    provinceName: provinceRegion.name,
    cityName: cityRegion.name,
    districtName: districtRegion.name,
    villageName: villageRegion.name,
  };

  async function loadOne(
    executor: Pick<Database, 'select'>,
    userId: string,
    addressId: string,
  ): Promise<UserAddressWithRegions | null> {
    const [row] = await executor
      .select(selectColumns)
      .from(userAddresses)
      .innerJoin(provinceRegion, eq(userAddresses.provinceCode, provinceRegion.code))
      .innerJoin(cityRegion, eq(userAddresses.cityCode, cityRegion.code))
      .innerJoin(districtRegion, eq(userAddresses.districtCode, districtRegion.code))
      .leftJoin(villageRegion, eq(userAddresses.villageCode, villageRegion.code))
      .where(and(eq(userAddresses.id, addressId), eq(userAddresses.userId, userId)))
      .limit(1);
    return row ?? null;
  }

  return {
    async listForUser(userId) {
      return db
        .select(selectColumns)
        .from(userAddresses)
        .innerJoin(provinceRegion, eq(userAddresses.provinceCode, provinceRegion.code))
        .innerJoin(cityRegion, eq(userAddresses.cityCode, cityRegion.code))
        .innerJoin(districtRegion, eq(userAddresses.districtCode, districtRegion.code))
        .leftJoin(villageRegion, eq(userAddresses.villageCode, villageRegion.code))
        .where(eq(userAddresses.userId, userId))
        .orderBy(
          desc(userAddresses.isDefault),
          desc(userAddresses.createdAt),
          desc(userAddresses.id),
        );
    },

    async countForUser(userId) {
      const [row] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(userAddresses)
        .where(eq(userAddresses.userId, userId));
      return row?.total ?? 0;
    },

    async findByIdForUser(userId, addressId) {
      return loadOne(db, userId, addressId);
    },

    async createForUser(input) {
      return db.transaction(async (tx) => {
        // Lock the parent user row to serialize default-address changes and cap enforcement.
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, input.userId))
          .limit(1)
          .for('update');

        const [countRow] = await tx
          .select({ total: sql<number>`count(*)::int` })
          .from(userAddresses)
          .where(eq(userAddresses.userId, input.userId));
        const existingCount = countRow?.total ?? 0;
        if (existingCount >= MAX_ADDRESSES_PER_USER) {
          throw new ConflictError(
            `You can save at most ${MAX_ADDRESSES_PER_USER} shipping addresses`,
            'ADDRESS_LIMIT_EXCEEDED',
          );
        }

        const now = new Date();
        const shouldBeDefault = existingCount === 0 ? true : input.isDefault === true;
        if (shouldBeDefault) {
          await tx
            .update(userAddresses)
            .set({ isDefault: false, updatedAt: now })
            .where(and(eq(userAddresses.userId, input.userId), eq(userAddresses.isDefault, true)));
        }

        await tx.insert(userAddresses).values({
          ...input,
          isDefault: shouldBeDefault,
          createdAt: input.createdAt ?? now,
          updatedAt: input.updatedAt ?? now,
        });

        const hydrated = await loadOne(tx, input.userId, input.id);
        if (hydrated === null) {
          throw new Error('Failed to load created user address');
        }
        return hydrated;
      });
    },

    async updateForUser(userId, addressId, patch) {
      return db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .for('update');

        const [existing] = await tx
          .select({ id: userAddresses.id, isDefault: userAddresses.isDefault })
          .from(userAddresses)
          .where(and(eq(userAddresses.id, addressId), eq(userAddresses.userId, userId)))
          .limit(1);
        if (existing === undefined) return null;

        const now = new Date();
        if (patch.isDefault === true) {
          await tx
            .update(userAddresses)
            .set({ isDefault: false, updatedAt: now })
            .where(
              and(
                eq(userAddresses.userId, userId),
                eq(userAddresses.isDefault, true),
                ne(userAddresses.id, addressId),
              ),
            );
        }

        await tx
          .update(userAddresses)
          .set({
            ...(patch.label !== undefined ? { label: patch.label } : {}),
            ...(patch.recipientName !== undefined ? { recipientName: patch.recipientName } : {}),
            ...(patch.phone !== undefined ? { phone: patch.phone } : {}),
            ...(patch.provinceCode !== undefined ? { provinceCode: patch.provinceCode } : {}),
            ...(patch.cityCode !== undefined ? { cityCode: patch.cityCode } : {}),
            ...(patch.districtCode !== undefined ? { districtCode: patch.districtCode } : {}),
            ...(patch.villageCode !== undefined ? { villageCode: patch.villageCode } : {}),
            ...(patch.streetAddress !== undefined ? { streetAddress: patch.streetAddress } : {}),
            ...(patch.postalCode !== undefined ? { postalCode: patch.postalCode } : {}),
            ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
            ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
            updatedAt: now,
          })
          .where(and(eq(userAddresses.id, addressId), eq(userAddresses.userId, userId)));

        if (existing.isDefault && patch.isDefault === false) {
          const [replacement] = await tx
            .select({ id: userAddresses.id })
            .from(userAddresses)
            .where(and(eq(userAddresses.userId, userId), ne(userAddresses.id, addressId)))
            .orderBy(desc(userAddresses.updatedAt), desc(userAddresses.id))
            .limit(1);
          if (replacement !== undefined) {
            await tx
              .update(userAddresses)
              .set({ isDefault: true, updatedAt: now })
              .where(eq(userAddresses.id, replacement.id));
          }
        }

        return loadOne(tx, userId, addressId);
      });
    },

    async deleteForUser(userId, addressId) {
      return db.transaction(async (tx) => {
        await tx
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .for('update');

        const [deleted] = await tx
          .delete(userAddresses)
          .where(and(eq(userAddresses.id, addressId), eq(userAddresses.userId, userId)))
          .returning({ id: userAddresses.id, isDefault: userAddresses.isDefault });
        if (deleted === undefined) return false;

        if (deleted.isDefault) {
          const [replacement] = await tx
            .select({ id: userAddresses.id })
            .from(userAddresses)
            .where(eq(userAddresses.userId, userId))
            .orderBy(desc(userAddresses.updatedAt), desc(userAddresses.id))
            .limit(1);
          if (replacement !== undefined) {
            await tx
              .update(userAddresses)
              .set({ isDefault: true, updatedAt: new Date() })
              .where(eq(userAddresses.id, replacement.id));
          }
        }
        return true;
      });
    },
  };
}
