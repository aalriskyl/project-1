import { REGION_LEVELS } from '@/db/schema/regions.ts';
import { generateId } from '@/lib/auth/id.ts';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type ValidationIssueDetail,
} from '@/lib/shared/errors.ts';
import {
  MAX_ADDRESSES_PER_USER,
  type CreateUserAddressBody,
  type PublicUserAddress,
  type UpdateUserAddressBody,
} from '@/modules/addresses/addresses.schema.ts';

export { MAX_ADDRESSES_PER_USER };
import type { AddressesRepository, UserAddressWithRegions } from '@/types/addresses.types.ts';
import type { AuthUser } from '@/types/app.ts';
import type { RegionsRepository } from '@/types/regions.types.ts';

export interface ResolvedCheckoutAddress {
  readonly provinceCode: string;
  readonly cityCode: string;
  readonly shippingRecipient: string;
  readonly shippingPhone: string;
  readonly shippingAddress: string;
}

export interface AddressesService {
  listMyAddresses(actor: AuthUser): Promise<readonly PublicUserAddress[]>;
  getMyAddressById(actor: AuthUser, addressId: string): Promise<PublicUserAddress>;
  createMyAddress(actor: AuthUser, input: CreateUserAddressBody): Promise<PublicUserAddress>;
  updateMyAddress(
    actor: AuthUser,
    addressId: string,
    input: UpdateUserAddressBody,
  ): Promise<PublicUserAddress>;
  deleteMyAddress(actor: AuthUser, addressId: string): Promise<void>;
  resolveAddressForCheckout(
    userId: string,
    addressId: string,
  ): Promise<ResolvedCheckoutAddress | null>;
}

export function formatShippingAddress(row: UserAddressWithRegions): string {
  const parts = [
    row.streetAddress.trim(),
    ...(row.villageName !== null ? [row.villageName] : []),
    row.districtName,
    row.cityName,
    row.provinceName,
  ];
  const joined = parts.join(', ');
  return row.postalCode !== null && row.postalCode.length > 0
    ? `${joined} ${row.postalCode}`
    : joined;
}

function serializeAddress(row: UserAddressWithRegions): PublicUserAddress {
  return {
    id: row.id,
    label: row.label,
    recipientName: row.recipientName,
    phone: row.phone,
    provinceCode: row.provinceCode,
    provinceName: row.provinceName,
    cityCode: row.cityCode,
    cityName: row.cityName,
    districtCode: row.districtCode,
    districtName: row.districtName,
    villageCode: row.villageCode,
    villageName: row.villageName,
    streetAddress: row.streetAddress,
    postalCode: row.postalCode,
    notes: row.notes,
    formattedAddress: formatShippingAddress(row),
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createAddressesService(
  addressesRepo: AddressesRepository,
  regionsRepo: Pick<RegionsRepository, 'findByCodes'>,
): AddressesService {
  async function assertValidRegionHierarchy(codes: {
    readonly provinceCode: string;
    readonly cityCode: string;
    readonly districtCode: string;
    readonly villageCode: string | null;
  }): Promise<void> {
    const requested = [
      codes.provinceCode,
      codes.cityCode,
      codes.districtCode,
      ...(codes.villageCode !== null ? [codes.villageCode] : []),
    ];
    const rows = await regionsRepo.findByCodes(requested);
    const byCode = new Map(rows.map((r) => [r.code, r]));

    const issues: ValidationIssueDetail[] = [];
    const province = byCode.get(codes.provinceCode);
    const city = byCode.get(codes.cityCode);
    const district = byCode.get(codes.districtCode);

    if (province === undefined || province.level !== REGION_LEVELS.PROVINCE) {
      issues.push({ field: 'provinceCode', message: 'Province code does not exist' });
    }
    if (city === undefined || city.level !== REGION_LEVELS.REGENCY) {
      issues.push({ field: 'cityCode', message: 'City/regency code does not exist' });
    } else if (province !== undefined && city.parentCode !== province.code) {
      issues.push({
        field: 'cityCode',
        message: 'City/regency does not belong to the selected province',
      });
    }
    if (district === undefined || district.level !== REGION_LEVELS.DISTRICT) {
      issues.push({ field: 'districtCode', message: 'District code does not exist' });
    } else if (city !== undefined && district.parentCode !== city.code) {
      issues.push({
        field: 'districtCode',
        message: 'District does not belong to the selected city/regency',
      });
    }
    if (codes.villageCode !== null) {
      const village = byCode.get(codes.villageCode);
      if (village === undefined || village.level !== REGION_LEVELS.VILLAGE) {
        issues.push({ field: 'villageCode', message: 'Village code does not exist' });
      } else if (district !== undefined && village.parentCode !== district.code) {
        issues.push({
          field: 'villageCode',
          message: 'Village does not belong to the selected district',
        });
      }
    }

    if (issues.length > 0) {
      throw new ValidationError('Invalid Indonesian region hierarchy', issues);
    }
  }

  return {
    async listMyAddresses(actor) {
      const rows = await addressesRepo.listForUser(actor.id);
      return rows.map(serializeAddress);
    },

    async getMyAddressById(actor, addressId) {
      const row = await addressesRepo.findByIdForUser(actor.id, addressId);
      if (row === null) {
        throw new NotFoundError('Address not found', 'ADDRESS_NOT_FOUND');
      }
      return serializeAddress(row);
    },

    async createMyAddress(actor, input) {
      const currentCount = await addressesRepo.countForUser(actor.id);
      if (currentCount >= MAX_ADDRESSES_PER_USER) {
        throw new ConflictError(
          `You can save at most ${MAX_ADDRESSES_PER_USER} shipping addresses`,
          'ADDRESS_LIMIT_EXCEEDED',
        );
      }

      await assertValidRegionHierarchy({
        provinceCode: input.provinceCode,
        cityCode: input.cityCode,
        districtCode: input.districtCode,
        villageCode: input.villageCode ?? null,
      });

      const created = await addressesRepo.createForUser({
        id: generateId(),
        userId: actor.id,
        label: input.label,
        recipientName: input.recipientName,
        phone: input.phone,
        provinceCode: input.provinceCode,
        cityCode: input.cityCode,
        districtCode: input.districtCode,
        villageCode: input.villageCode ?? null,
        streetAddress: input.streetAddress,
        postalCode: input.postalCode ?? null,
        notes: input.notes ?? null,
        isDefault: currentCount === 0 ? true : (input.isDefault ?? false),
      });

      return serializeAddress(created);
    },

    async updateMyAddress(actor, addressId, input) {
      const existing = await addressesRepo.findByIdForUser(actor.id, addressId);
      if (existing === null) {
        throw new NotFoundError('Address not found', 'ADDRESS_NOT_FOUND');
      }

      const regionChanged =
        input.provinceCode !== undefined ||
        input.cityCode !== undefined ||
        input.districtCode !== undefined ||
        input.villageCode !== undefined;

      if (regionChanged) {
        await assertValidRegionHierarchy({
          provinceCode: input.provinceCode ?? existing.provinceCode,
          cityCode: input.cityCode ?? existing.cityCode,
          districtCode: input.districtCode ?? existing.districtCode,
          villageCode: input.villageCode !== undefined ? input.villageCode : existing.villageCode,
        });
      }

      const updated = await addressesRepo.updateForUser(actor.id, addressId, {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.recipientName !== undefined ? { recipientName: input.recipientName } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.provinceCode !== undefined ? { provinceCode: input.provinceCode } : {}),
        ...(input.cityCode !== undefined ? { cityCode: input.cityCode } : {}),
        ...(input.districtCode !== undefined ? { districtCode: input.districtCode } : {}),
        ...(input.villageCode !== undefined ? { villageCode: input.villageCode } : {}),
        ...(input.streetAddress !== undefined ? { streetAddress: input.streetAddress } : {}),
        ...(input.postalCode !== undefined ? { postalCode: input.postalCode } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        ...(input.isDefault !== undefined ? { isDefault: input.isDefault } : {}),
      });

      if (updated === null) {
        throw new NotFoundError('Address not found', 'ADDRESS_NOT_FOUND');
      }
      return serializeAddress(updated);
    },

    async deleteMyAddress(actor, addressId) {
      const deleted = await addressesRepo.deleteForUser(actor.id, addressId);
      if (!deleted) {
        throw new NotFoundError('Address not found', 'ADDRESS_NOT_FOUND');
      }
    },

    async resolveAddressForCheckout(userId, addressId) {
      const row = await addressesRepo.findByIdForUser(userId, addressId);
      if (row === null) return null;
      return {
        provinceCode: row.provinceCode,
        cityCode: row.cityCode,
        shippingRecipient: row.recipientName,
        shippingPhone: row.phone,
        shippingAddress: formatShippingAddress(row),
      };
    },
  };
}
