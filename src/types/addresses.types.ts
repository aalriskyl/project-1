import type { NewUserAddress, UserAddressRow } from '@/db/schema/user-addresses.ts';

export interface UserAddressWithRegions extends UserAddressRow {
  readonly provinceName: string;
  readonly cityName: string;
  readonly districtName: string;
  readonly villageName: string | null;
}

export interface UpdateUserAddressPatch {
  readonly label?: string;
  readonly recipientName?: string;
  readonly phone?: string;
  readonly provinceCode?: string;
  readonly cityCode?: string;
  readonly districtCode?: string;
  readonly villageCode?: string | null;
  readonly streetAddress?: string;
  readonly postalCode?: string | null;
  readonly notes?: string | null;
  readonly isDefault?: boolean;
}

export interface AddressesRepository {
  listForUser(userId: string): Promise<readonly UserAddressWithRegions[]>;
  countForUser(userId: string): Promise<number>;
  findByIdForUser(userId: string, addressId: string): Promise<UserAddressWithRegions | null>;
  createForUser(input: NewUserAddress): Promise<UserAddressWithRegions>;
  updateForUser(
    userId: string,
    addressId: string,
    patch: UpdateUserAddressPatch,
  ): Promise<UserAddressWithRegions | null>;
  deleteForUser(userId: string, addressId: string): Promise<boolean>;
}
