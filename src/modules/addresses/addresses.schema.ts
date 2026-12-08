import { z } from '@hono/zod-openapi';

export const MAX_ADDRESSES_PER_USER = 3;
import { createSuccessEnvelopeSchema } from '@/lib/api/response.ts';
import {
  CityCodeInputSchema,
  DistrictCodeInputSchema,
  ProvinceCodeInputSchema,
  VillageCodeInputSchema,
} from '@/modules/regions/regions.schema.ts';

export const AddressIdParamSchema = z.object({
  id: z.uuid().openapi({
    param: { name: 'id', in: 'path' },
    example: '01936c8e-7f2a-7000-8000-000000000501',
  }),
});

const PostalCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{5}$/, 'Postal code must be a 5-digit Indonesian kode pos')
  .openapi({ example: '10110' });

const AddressPhoneSchema = z
  .string()
  .trim()
  .min(6)
  .max(24)
  .regex(/^[0-9+()\- ]+$/, 'Phone number may only contain digits and phone punctuation')
  .openapi({ example: '+6281234567890' });

export const UserAddressItemSchema = z
  .object({
    id: z.uuid().openapi({ example: '01936c8e-7f2a-7000-8000-000000000501' }),
    label: z.string().openapi({ example: 'Kantor Pusat' }),
    recipientName: z.string().openapi({ example: 'Budi Santoso' }),
    phone: z.string().openapi({ example: '+6281234567890' }),
    provinceCode: z.string().openapi({ example: '31' }),
    provinceName: z.string().openapi({ example: 'DKI Jakarta' }),
    cityCode: z.string().openapi({ example: '31.71' }),
    cityName: z.string().openapi({ example: 'Kota Adm. Jakarta Pusat' }),
    districtCode: z.string().openapi({ example: '31.71.01' }),
    districtName: z.string().openapi({ example: 'Gambir' }),
    villageCode: z.string().nullable().openapi({ example: '31.71.01.1001' }),
    villageName: z.string().nullable().openapi({ example: 'Gambir' }),
    streetAddress: z.string().openapi({ example: 'Jl. Pangeran Jayakarta No. 129' }),
    postalCode: z.string().nullable().openapi({ example: '10110' }),
    notes: z.string().nullable().openapi({ example: 'Gerbang timur, dekat pos satpam' }),
    formattedAddress: z.string().openapi({
      example:
        'Jl. Pangeran Jayakarta No. 129, Gambir, Gambir, Kota Adm. Jakarta Pusat, DKI Jakarta 10110',
    }),
    isDefault: z.boolean().openapi({ example: true }),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .openapi('UserAddress');

export type PublicUserAddress = z.infer<typeof UserAddressItemSchema>;

export const UserAddressEnvelopeSchema = createSuccessEnvelopeSchema(
  UserAddressItemSchema,
  'UserAddressEnvelope',
);

export const UserAddressListEnvelopeSchema = createSuccessEnvelopeSchema(
  z.array(UserAddressItemSchema),
  'UserAddressListEnvelope',
);

export const CreateUserAddressBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(60).openapi({ example: 'Kantor Pusat' }),
    recipientName: z.string().trim().min(2).max(160).openapi({ example: 'Budi Santoso' }),
    phone: AddressPhoneSchema,
    provinceCode: ProvinceCodeInputSchema.openapi({ example: '31' }),
    cityCode: CityCodeInputSchema.openapi({ example: '3171' }),
    districtCode: DistrictCodeInputSchema.openapi({ example: '317101' }),
    villageCode: VillageCodeInputSchema.nullable().optional().openapi({ example: '3171011001' }),
    streetAddress: z
      .string()
      .trim()
      .min(5)
      .max(500)
      .openapi({ example: 'Jl. Pangeran Jayakarta No. 129' }),
    postalCode: PostalCodeSchema.nullable().optional(),
    notes: z.string().trim().max(255).nullable().optional(),
    isDefault: z.boolean().optional().openapi({ example: true }),
  })
  .openapi('CreateUserAddressBody');

export type CreateUserAddressBody = z.infer<typeof CreateUserAddressBodySchema>;

export const UpdateUserAddressBodySchema = z
  .strictObject({
    label: z.string().trim().min(1).max(60).optional(),
    recipientName: z.string().trim().min(2).max(160).optional(),
    phone: AddressPhoneSchema.optional(),
    provinceCode: ProvinceCodeInputSchema.optional(),
    cityCode: CityCodeInputSchema.optional(),
    districtCode: DistrictCodeInputSchema.optional(),
    villageCode: VillageCodeInputSchema.nullable().optional(),
    streetAddress: z.string().trim().min(5).max(500).optional(),
    postalCode: PostalCodeSchema.nullable().optional(),
    notes: z.string().trim().max(255).nullable().optional(),
    isDefault: z.boolean().optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field must be provided',
  })
  .openapi('UpdateUserAddressBody');

export type UpdateUserAddressBody = z.infer<typeof UpdateUserAddressBodySchema>;
