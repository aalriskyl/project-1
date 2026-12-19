import { generateNumericOtp, hashTokenSha256 } from '@/lib/auth/crypto.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { isUniqueViolation } from '@/lib/shared/db-helpers.ts';
import { ConflictError, NotFoundError } from '@/lib/shared/errors.ts';
import { generateId } from '@/lib/auth/id.ts';
import type { BulkDeleteBody, BulkDeleteResult, BulkUpdateResult } from '@/lib/api/bulk.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import type { CursorPage } from '@/lib/api/pagination.ts';
import { paginateAdminList } from '@/lib/api/pagination.ts';
import { encryptInquiryMail } from '@/lib/integrations/mail-outbox-crypto.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { InquiryItemSnapshot, InquiryRow } from '@/db/schema/inquiries.ts';
import {
  type BulkUpdateInquiriesBody,
  type CreateAdminInquiryBody,
  type CreateInquiryBody,
  type Inquiry,
  type InquiryItem,
  InquiryLocationSchema,
  type ListAdminInquiriesQuery,
  InquiryStatusSchema,
  type InquiryReceipt,
  type UpdateAdminInquiryBody,
} from '@/modules/inquiries/inquiries.schema.ts';
import type {
  CreateInquiryRecord,
  InquiriesRepository,
  UpdateInquiryRecord,
} from '@/types/inquiries.types.ts';

import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { ProductsRepository } from '@/types/products.types.ts';

const INQUIRY_MAIL_TTL_MS = 24 * 60 * 60 * 1_000;

export interface InquiriesServiceDependencies {
  readonly inquiriesRepo: InquiriesRepository;
  readonly productsRepo: Pick<ProductsRepository, 'findActiveByIds'>;
  readonly resolveAdminDisplayName?: (actor: AuthUser) => Promise<string | null>;
  readonly notificationEmail?: string;
  readonly mailEncryptionKey?: string;
  readonly auditRecorder?: AuditLogRecorder;
}

export interface InquiriesService {
  submit(body: CreateInquiryBody, idempotencyKey?: string): Promise<InquiryReceipt>;
  createAdmin(
    actor: AuthUser,
    body: CreateAdminInquiryBody,
    idempotencyKey?: string,
  ): Promise<Inquiry>;
  listAdmin(actor: AuthUser, query: ListAdminInquiriesQuery): Promise<CursorPage<Inquiry>>;
  getAdminById(actor: AuthUser, id: string): Promise<Inquiry>;
  updateAdmin(actor: AuthUser, id: string, input: UpdateAdminInquiryBody): Promise<Inquiry>;
  deleteById(actor: AuthUser, id: string): Promise<void>;
  bulkUpdateStatus(actor: AuthUser, input: BulkUpdateInquiriesBody): Promise<BulkUpdateResult>;
  bulkDelete(actor: AuthUser, input: BulkDeleteBody): Promise<BulkDeleteResult>;
}

function serializeInquiryItem(item: InquiryItemSnapshot): InquiryItem {
  return {
    productId: item.productId,
    name: item.name,
    slug: item.slug,
    sku: item.sku,
    quantity: item.quantity,
    unitPriceIdr: item.unitPriceIdr,
    lineTotalIdr: item.lineTotalIdr,
    requiresQuote: item.requiresQuote,
    specs: { ...item.specs },
    customSpecs: item.customSpecs.map((spec) => ({
      label: spec.label,
      value: spec.value,
      ...(spec.unit !== undefined ? { unit: spec.unit } : {}),
    })),
    primaryImageUrl: item.primaryImageUrl,
  };
}

const MAX_INQUIRY_NUMBER_RETRIES = 5;

function formatDateDdmmyyyy(now: Date = new Date()): string {
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const year = String(now.getUTCFullYear());
  return `${day}${month}${year}`;
}

export function normalizeSalesNameToken(raw: string): string {
  const token = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '')
    .slice(0, 18);
  return token.length > 0 ? token : 'SALES';
}

export function generateInquiryNumber(options?: {
  readonly salesName?: string | null | undefined;
  readonly now?: Date | undefined;
}): string {
  const dateStr = formatDateDdmmyyyy(options?.now);
  const digits = generateNumericOtp(8);
  if (options?.salesName !== undefined && options.salesName !== null) {
    const trimmed = options.salesName.trim();
    if (trimmed.length > 0) {
      return `PEN-${normalizeSalesNameToken(trimmed)}-${dateStr}-${digits}`;
    }
  }
  return `PEN-${dateStr}-${digits}`;
}

export function serializeInquiryReceipt(row: InquiryRow): InquiryReceipt {
  const items = (row.items ?? []).map(serializeInquiryItem);
  const estimatedTotalIdr = items.reduce((sum, item) => sum + item.lineTotalIdr, 0);
  const parsedLocation = row.location !== null ? InquiryLocationSchema.parse(row.location) : null;
  return {
    id: row.id,
    inquiryNumber: row.inquiryNumber,
    productId: row.productId,
    items,
    pic: {
      salesName: row.salesName,
      location: parsedLocation,
    },
    estimatedTotalIdr,
    status: InquiryStatusSchema.parse(row.status),
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeInquiry(row: InquiryRow): Inquiry {
  return {
    ...serializeInquiryReceipt(row),
    name: row.name,
    email: row.email,
    phone: row.phone,
    message: row.message,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function formatItemSpecsForMail(item: InquiryItemSnapshot): string {
  const parts: string[] = [];
  for (const [key, val] of Object.entries(item.specs)) {
    parts.push(`${key}: ${String(val)}`);
  }
  for (const spec of item.customSpecs) {
    parts.push(`${spec.label}: ${spec.value}${spec.unit ? ` ${spec.unit}` : ''}`);
  }
  return parts.length > 0 ? parts.join(', ') : '-';
}

export function createInquiriesService(deps: InquiriesServiceDependencies): InquiriesService {
  const auditRecorder = deps.auditRecorder ?? noopAuditRecorder;
  async function buildDelivery(record: CreateInquiryRecord) {
    if (
      deps.notificationEmail === undefined ||
      deps.mailEncryptionKey === undefined ||
      deps.notificationEmail.length === 0
    ) {
      return undefined;
    }

    const firstItem = record.items[0];
    const locationTag = record.location !== null ? `[${record.location.toUpperCase()}] ` : '';
    const subject =
      firstItem === undefined
        ? `${locationTag}RFQ ${record.inquiryNumber}: New request`
        : record.items.length === 1
          ? `${locationTag}RFQ ${record.inquiryNumber}: ${firstItem.name} (x${firstItem.quantity})`
          : `${locationTag}RFQ ${record.inquiryNumber}: ${firstItem.name} + ${record.items.length - 1} more item(s)`;

    const itemsLines =
      record.items.length === 0
        ? ['Products: -']
        : [
            'Products:',
            ...record.items.map((item) => {
              const priceLabel = item.requiresQuote
                ? `Quote required (base Rp ${item.unitPriceIdr.toLocaleString('id-ID')})`
                : `Rp ${item.unitPriceIdr.toLocaleString('id-ID')} x ${item.quantity} = Rp ${item.lineTotalIdr.toLocaleString('id-ID')}`;
              return `- ${item.name}${item.sku ? ` [${item.sku}]` : ''} | Qty: ${item.quantity} | Price: ${priceLabel} | Specs: ${formatItemSpecsForMail(item)}`;
            }),
          ];

    const text = [
      'A new quote request was submitted.',
      '',
      `Inquiry Number: ${record.inquiryNumber}`,
      `Name: ${record.name}`,
      `Email: ${record.email}`,
      `Phone: ${record.phone ?? '-'}`,
      `PIC Sales: ${record.salesName ?? '-'}`,
      `PIC Location: ${record.location ?? '-'}`,
      ...itemsLines,
      '',
      record.message,
    ].join('\n');

    return {
      id: generateId(),
      payload: await encryptInquiryMail(
        {
          to: deps.notificationEmail,
          replyTo: record.email,
          subject,
          text,
        },
        deps.mailEncryptionKey,
      ),
      expiresAt: new Date(Date.now() + INQUIRY_MAIL_TTL_MS),
    };
  }

  async function snapshotRequestedProducts(
    body: Pick<CreateInquiryBody, 'items' | 'productId'>,
  ): Promise<{
    readonly primaryProductId: string | null;
    readonly requestedItems: readonly { readonly productId: string; readonly quantity: number }[];
    readonly itemSnapshots: InquiryItemSnapshot[];
  }> {
    const requestedItems =
      body.items !== undefined && body.items.length > 0
        ? body.items.map((item) => ({ productId: item.productId, quantity: item.quantity }))
        : body.productId !== undefined && body.productId !== null
          ? [{ productId: body.productId, quantity: 1 }]
          : [];

    const primaryProductId = requestedItems[0]?.productId ?? null;
    const itemSnapshots: InquiryItemSnapshot[] = [];

    if (requestedItems.length > 0) {
      const activeProducts = await deps.productsRepo.findActiveByIds(
        requestedItems.map((item) => item.productId),
      );
      const byId = new Map(activeProducts.map((product) => [product.id, product]));
      for (const reqItem of requestedItems) {
        const product = byId.get(reqItem.productId);
        if (product === undefined) {
          throw new NotFoundError('Product not found', 'PRODUCT_NOT_FOUND');
        }
        itemSnapshots.push({
          productId: product.id,
          name: product.name,
          slug: product.slug,
          sku: product.sku,
          quantity: reqItem.quantity,
          unitPriceIdr: product.priceIdr,
          lineTotalIdr: product.priceIdr * reqItem.quantity,
          requiresQuote: product.requiresQuote,
          specs: { ...product.specs },
          customSpecs: product.customSpecs.map((spec) => ({
            label: spec.label,
            value: spec.value,
            ...(spec.unit !== undefined ? { unit: spec.unit } : {}),
          })),
          primaryImageUrl: product.primaryImageUrl,
        });
      }
    }

    return { primaryProductId, requestedItems, itemSnapshots };
  }

  async function persistInquiryWithRetry(params: {
    readonly buildRecord: (inquiryNumber: string) => CreateInquiryRecord;
    readonly salesName: string | null;
    readonly notifySales: boolean;
  }): Promise<InquiryRow> {
    for (let attempt = 0; attempt < MAX_INQUIRY_NUMBER_RETRIES; attempt += 1) {
      const inquiryNumber = generateInquiryNumber({ salesName: params.salesName });
      const record = params.buildRecord(inquiryNumber);
      const delivery = params.notifySales ? await buildDelivery(record) : undefined;
      try {
        return await deps.inquiriesRepo.createWithDelivery(record, delivery);
      } catch (err) {
        // Retry if the 4-digit random inquiryNumber collided; idempotencyKey collisions
        // are already resolved inside createWithDelivery via findByIdempotencyKey.
        if (isUniqueViolation(err)) {
          if (attempt < MAX_INQUIRY_NUMBER_RETRIES - 1) {
            continue;
          }
          throw new ConflictError('Failed to allocate unique inquiry number', 'CONFLICT');
        }
        throw err;
      }
    }
    throw new ConflictError('Failed to allocate unique inquiry number', 'CONFLICT');
  }

  return {
    async submit(body, idempotencyKey) {
      const resolvedKey = idempotencyKey ?? `rfq-${generateId()}`;
      const resolvedMessage =
        body.message !== undefined && body.message.length > 0
          ? body.message
          : 'Permintaan informasi produk dan penawaran harga kepada tim sales.';

      const requestedItems =
        body.items !== undefined && body.items.length > 0
          ? body.items.map((item) => ({ productId: item.productId, quantity: item.quantity }))
          : body.productId !== undefined && body.productId !== null
            ? [{ productId: body.productId, quantity: 1 }]
            : [];

      const primaryProductId = requestedItems[0]?.productId ?? null;

      const picLocation = body.pic?.location ?? null;
      const picSalesName = body.pic?.salesName ?? null;

      const fingerprint = hashTokenSha256(
        JSON.stringify({
          name: body.name,
          email: body.email.toLowerCase(),
          phone: body.phone ?? null,
          location: picLocation,
          salesName: picSalesName,
          message: resolvedMessage,
          productId: primaryProductId,
          items: requestedItems,
        }),
      );
      if (idempotencyKey !== undefined) {
        const existing = await deps.inquiriesRepo.findByIdempotencyKey(resolvedKey);
        if (existing !== null) {
          if (existing.requestFingerprint !== fingerprint) {
            throw new ConflictError(
              'Idempotency-Key was already used with a different request body',
              'CONFLICT',
            );
          }
          return serializeInquiryReceipt(existing);
        }
      }

      const { itemSnapshots } = await snapshotRequestedProducts(body);
      const id = generateId();
      const sanitizedMessage = sanitizeMarkdown(resolvedMessage);
      const normalizedEmail = body.email.toLowerCase();

      const created = await persistInquiryWithRetry({
        salesName: null,
        notifySales: true,
        buildRecord: (inquiryNumber) => ({
          id,
          inquiryNumber,
          productId: primaryProductId,
          items: itemSnapshots,
          name: body.name,
          email: normalizedEmail,
          phone: body.phone,
          location: picLocation,
          salesName: picSalesName,
          message: sanitizedMessage,
          status: 'new',
          idempotencyKey: resolvedKey,
          requestFingerprint: fingerprint,
          createdBy: null,
          updatedBy: null,
        }),
      });
      // A concurrent request with the same key can win the unique index; the
      // repository returns that row, so the fingerprint must be checked here too.
      if (created.requestFingerprint !== fingerprint) {
        throw new ConflictError(
          'Idempotency-Key was already used with a different request body',
          'CONFLICT',
        );
      }
      return serializeInquiryReceipt(created);
    },

    async createAdmin(actor, body, idempotencyKey) {
      assertAdminUser(actor);
      const resolvedSalesName = (
        body.pic?.salesName ??
        body.salesName ??
        (deps.resolveAdminDisplayName !== undefined
          ? await deps.resolveAdminDisplayName(actor)
          : null) ??
        actor.email?.split('@')[0] ??
        'Admin'
      ).trim();
      const resolvedLocation = body.pic?.location ?? body.location ?? null;

      const resolvedKey = idempotencyKey ?? `admin-${generateId()}`;
      const { primaryProductId, requestedItems, itemSnapshots } =
        await snapshotRequestedProducts(body);
      const status = body.status ?? 'new';

      const fingerprint = hashTokenSha256(
        JSON.stringify({
          scope: 'admin',
          salesName: resolvedSalesName,
          status,
          name: body.name,
          email: body.email.toLowerCase(),
          phone: body.phone,
          location: resolvedLocation,
          message: body.message,
          productId: primaryProductId,
          items: requestedItems,
        }),
      );

      if (idempotencyKey !== undefined) {
        const existing = await deps.inquiriesRepo.findByIdempotencyKey(resolvedKey);
        if (existing !== null) {
          if (existing.requestFingerprint !== fingerprint) {
            throw new ConflictError(
              'Idempotency-Key was already used with a different request body',
              'CONFLICT',
            );
          }
          return serializeInquiry(existing);
        }
      }

      const id = generateId();
      const created = await persistInquiryWithRetry({
        salesName: resolvedSalesName,
        notifySales: false,
        buildRecord: (inquiryNumber) => ({
          id,
          inquiryNumber,
          productId: primaryProductId,
          items: itemSnapshots,
          name: body.name,
          email: body.email.toLowerCase(),
          phone: body.phone,
          location: resolvedLocation,
          salesName: resolvedSalesName,
          message: sanitizeMarkdown(body.message),
          status,
          idempotencyKey: resolvedKey,
          requestFingerprint: fingerprint,
          createdBy: actor.id,
          updatedBy: actor.id,
        }),
      });

      if (created.requestFingerprint !== fingerprint) {
        throw new ConflictError(
          'Idempotency-Key was already used with a different request body',
          'CONFLICT',
        );
      }
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'inquiries',
        resourceId: created.id,
        resourceLabel: created.inquiryNumber,
        metadata: {
          status: created.status,
          location: created.location,
          salesName: created.salesName,
        },
      });
      return serializeInquiry(created);
    },

    async listAdmin(actor, query) {
      assertAdminUser(actor);
      const filter = {
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.location !== undefined ? { location: query.location } : {}),
        ...(query.salesName !== undefined ? { salesName: query.salesName } : {}),
        ...(query.productId !== undefined ? { productId: query.productId } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };
      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) => deps.inquiriesRepo.listOffset({ limit, offset, filter }),
        listCursor: ({ limit, cursor }) => deps.inquiriesRepo.listCursor({ limit, cursor, filter }),
        serialize: serializeInquiry,
      });
    },

    async getAdminById(actor, id) {
      assertAdminUser(actor);
      const found = await deps.inquiriesRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Inquiry not found', 'RESOURCE_NOT_FOUND');
      }
      return serializeInquiry(found);
    },

    async updateAdmin(actor, id, input) {
      assertAdminUser(actor);
      const before = await deps.inquiriesRepo.findById(id);
      if (before === null) {
        throw new NotFoundError('Inquiry not found', 'RESOURCE_NOT_FOUND');
      }
      let itemsPatch:
        { readonly productId: string | null; readonly items: InquiryItemSnapshot[] } | undefined;
      if (input.items !== undefined) {
        const snapshotted = await snapshotRequestedProducts({ items: input.items });
        itemsPatch = {
          productId: snapshotted.primaryProductId,
          items: snapshotted.itemSnapshots,
        };
      }

      const patch: UpdateInquiryRecord = {
        ...(itemsPatch !== undefined ? itemsPatch : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.email !== undefined ? { email: input.email.toLowerCase() } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.message !== undefined ? { message: sanitizeMarkdown(input.message) } : {}),
        ...(input.pic === null
          ? { salesName: null, location: null }
          : input.pic !== undefined
            ? {
                ...(input.pic.salesName !== undefined ? { salesName: input.pic.salesName } : {}),
                ...(input.pic.location !== undefined ? { location: input.pic.location } : {}),
              }
            : {}),
        updatedBy: actor.id,
      };

      const updated = await deps.inquiriesRepo.updateById(id, patch, new Date());
      if (updated === null) {
        throw new NotFoundError('Inquiry not found', 'RESOURCE_NOT_FOUND');
      }
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'inquiries',
        resourceId: updated.id,
        resourceLabel: updated.inquiryNumber,
        changes: computeAuditDiff(before, updated),
      });
      return serializeInquiry(updated);
    },

    async deleteById(actor, id) {
      assertAdminUser(actor);
      const before = await deps.inquiriesRepo.findById(id);
      await deps.inquiriesRepo.bulkDeleteByIds([id]);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'inquiries',
        resourceId: id,
        resourceLabel: before?.inquiryNumber ?? null,
      });
    },

    async bulkUpdateStatus(actor, input) {
      assertAdminUser(actor);
      const ids = await deps.inquiriesRepo.bulkUpdateStatus(
        input.ids,
        input.data.status,
        new Date(),
        actor.id,
      );
      await auditRecorder.record({
        actor,
        action: 'bulk_update',
        resource: 'inquiries',
        metadata: { count: ids.length, ids: [...ids], status: input.data.status },
      });
      return {
        updatedCount: ids.length,
        ids: [...ids],
      };
    },

    async bulkDelete(actor, input) {
      assertAdminUser(actor);
      const ids = await deps.inquiriesRepo.bulkDeleteByIds(input.ids);
      await auditRecorder.record({
        actor,
        action: 'bulk_delete',
        resource: 'inquiries',
        metadata: { count: ids.length, ids: [...ids] },
      });
      return {
        deletedCount: ids.length,
        ids: [...ids],
      };
    },
  };
}
