import { z } from '@hono/zod-openapi';
import type { ClientRow } from '@/db/schema/clients.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { noopCache, type ResponseCache } from '@/lib/cache/cache.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import {
  type Client,
  ClientSchema,
  type CreateClientBody,
  type ListAdminClientsQuery,
  type ListPublicClientsQuery,
  type UpdateClientBody,
} from '@/modules/clients/clients.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { ClientsRepository } from '@/types/clients.types.ts';

const CLIENTS_CACHE_TTL_SEC = 300;
const CachedClientListSchema = z.array(ClientSchema);

export interface ClientsService {
  listPublicClients(query: ListPublicClientsQuery): Promise<Client[]>;
  listAdminClients(actor: AuthUser, query: ListAdminClientsQuery): Promise<CursorPage<Client>>;
  getAdminClientById(actor: AuthUser, id: string): Promise<Client>;
  createClient(actor: AuthUser, input: CreateClientBody): Promise<Client>;
  updateClient(actor: AuthUser, id: string, input: UpdateClientBody): Promise<Client>;
  deleteClient(actor: AuthUser, id: string): Promise<void>;
}

export function serializeClient(row: ClientRow): Client {
  return {
    id: row.id,
    name: row.name,
    bannerImageUrl: row.bannerImageUrl,
    websiteUrl: row.websiteUrl,
    sortOrder: row.sortOrder,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createClientsService(
  clientsRepo: ClientsRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
    readonly cache?: ResponseCache;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): ClientsService {
  const revalidator = options.revalidator ?? revalidateNotifier;
  const cache = options.cache ?? noopCache;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;

  return {
    async listPublicClients(query: ListPublicClientsQuery): Promise<Client[]> {
      const cacheKey = `clients:public:limit=${query.limit}`;
      const cached = await cache.getJson(cacheKey, CachedClientListSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = ['clients'] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const rows = await clientsRepo.listPublic(query.limit);
      const result = rows.map((row) => publicView(serializeClient(row)));
      await cache.setJson(cacheKey, result, CLIENTS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return result;
    },

    async listAdminClients(
      actor: AuthUser,
      query: ListAdminClientsQuery,
    ): Promise<CursorPage<Client>> {
      assertAdminUser(actor);

      const filters = {
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.status !== undefined ? { status: query.status } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) =>
          clientsRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          clientsRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeClient,
      });
    },

    async getAdminClientById(actor: AuthUser, id: string): Promise<Client> {
      assertAdminUser(actor);

      const found = await clientsRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }
      return serializeClient(found);
    },

    async createClient(actor: AuthUser, input: CreateClientBody): Promise<Client> {
      assertAdminUser(actor);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const created = await clientsRepo.create({
        id: generateId(),
        name: input.name,
        bannerImageUrl: input.bannerImageUrl,
        websiteUrl: input.websiteUrl ?? null,
        sortOrder: input.sortOrder,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await revalidator.notify(['clients']);
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'clients',
        resourceId: created.id,
        resourceLabel: created.name,
      });
      return serializeClient(created);
    },

    async updateClient(actor: AuthUser, id: string, input: UpdateClientBody): Promise<Client> {
      assertAdminUser(actor);

      const existing = await clientsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const updated = await clientsRepo.updateById(id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.bannerImageUrl !== undefined ? { bannerImageUrl: input.bannerImageUrl } : {}),
        ...(input.websiteUrl !== undefined ? { websiteUrl: input.websiteUrl } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }

      await revalidator.notify(['clients']);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'clients',
        resourceId: updated.id,
        resourceLabel: updated.name,
        changes: computeAuditDiff(existing, updated),
      });
      return serializeClient(updated);
    },

    async deleteClient(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await clientsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }

      await clientsRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['clients']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'clients',
        resourceId: existing.id,
        resourceLabel: existing.name,
      });
    },
  };
}
