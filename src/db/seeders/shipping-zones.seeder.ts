import type { Database } from '@/db/client.ts';
import { shippingZones } from '@/db/schema/commerce.ts';
import type { SeededShippingZonesResult } from '@/db/seeders/types.ts';
import { generateId } from '@/lib/auth/id.ts';

interface ShippingZoneSeed {
  readonly name: string;
  readonly provinceCode: string;
  readonly baseRateIdr: number;
  readonly perKgRateIdr: number;
  readonly maxInstantWeightKg: string;
}

const DEFAULT_TRUCK_ZONES: readonly ShippingZoneSeed[] = [
  {
    name: 'DKI Jakarta (Armada Tsuzumi)',
    provinceCode: '31',
    baseRateIdr: 150_000,
    perKgRateIdr: 0,
    maxInstantWeightKg: '500.00',
  },
  {
    name: 'Jawa Barat / Bodebek (Armada Tsuzumi)',
    provinceCode: '32',
    baseRateIdr: 250_000,
    perKgRateIdr: 0,
    maxInstantWeightKg: '500.00',
  },
  {
    name: 'Banten / Tangerang (Armada Tsuzumi)',
    provinceCode: '36',
    baseRateIdr: 200_000,
    perKgRateIdr: 0,
    maxInstantWeightKg: '500.00',
  },
];

/**
 * Seeds default Jabodetabek internal truck delivery zones idempotently.
 * Existing province zones are left untouched so admin-configured rates are preserved.
 */
export async function seedShippingZones(db: Database): Promise<SeededShippingZonesResult> {
  for (const zone of DEFAULT_TRUCK_ZONES) {
    await db
      .insert(shippingZones)
      .values({
        id: generateId(),
        name: zone.name,
        provinceCode: zone.provinceCode,
        baseRateIdr: zone.baseRateIdr,
        perKgRateIdr: zone.perKgRateIdr,
        maxInstantWeightKg: zone.maxInstantWeightKg,
        isActive: true,
      })
      .onConflictDoNothing({ target: shippingZones.provinceCode });
  }

  return { count: DEFAULT_TRUCK_ZONES.length };
}
