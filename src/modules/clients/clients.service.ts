import type { ClientRow } from '@/db/schema/clients.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type {
  Client,
  CreateClientBody,
  ListAdminClientsQuery,
  ListPublicClientsQuery,
  UpdateClientBody,
} from '@/modules/clients/clients.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import type { ClientsRepository } from '@/types/clients.types.ts';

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
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createClientsService(
  clientsRepo: ClientsRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
  } = {},
): ClientsService {
  const revalidator = options.revalidator ?? revalidateNotifier;

  return {
    async listPublicClients(query: ListPublicClientsQuery): Promise<Client[]> {
      const rows = await clientsRepo.listPublic(query.limit);
      return rows.map((row) => publicView(serializeClient(row)));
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
      });

      await revalidator.notify(['clients']);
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
      });

      if (updated === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }

      await revalidator.notify(['clients']);
      return serializeClient(updated);
    },

    async deleteClient(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await clientsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Client not found', 'CLIENT_NOT_FOUND');
      }

      await clientsRepo.softDeleteById(id, existing.deletedAt ?? new Date());
      await revalidator.notify(['clients']);
    },
  };
}
