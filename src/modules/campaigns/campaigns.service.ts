import { z } from '@hono/zod-openapi';
import type { CampaignRow } from '@/db/schema/campaigns.ts';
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
  type Campaign,
  CampaignSchema,
  type CreateCampaignBody,
  type ListAdminCampaignsQuery,
  type ListPublicCampaignsQuery,
  type UpdateCampaignBody,
} from '@/modules/campaigns/campaigns.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { CampaignsRepository } from '@/types/campaigns.types.ts';

const CAMPAIGNS_CACHE_TTL_SEC = 300;
const CachedCampaignListSchema = z.array(CampaignSchema);

export interface CampaignsService {
  listPublicCampaigns(query: ListPublicCampaignsQuery): Promise<Campaign[]>;
  getPublicCampaignById(id: string): Promise<Campaign>;
  listAdminCampaigns(
    actor: AuthUser,
    query: ListAdminCampaignsQuery,
  ): Promise<CursorPage<Campaign>>;
  getAdminCampaignById(actor: AuthUser, id: string): Promise<Campaign>;
  createCampaign(actor: AuthUser, input: CreateCampaignBody): Promise<Campaign>;
  updateCampaign(actor: AuthUser, id: string, input: UpdateCampaignBody): Promise<Campaign>;
  deleteCampaign(actor: AuthUser, id: string): Promise<void>;
}

export function serializeCampaign(row: CampaignRow): Campaign {
  return {
    id: row.id,
    name: row.name,
    imageUrl: row.imageUrl,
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

export function createCampaignsService(
  campaignsRepo: CampaignsRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
    readonly cache?: ResponseCache;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): CampaignsService {
  const revalidator = options.revalidator ?? revalidateNotifier;
  const cache = options.cache ?? noopCache;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;

  return {
    async listPublicCampaigns(query: ListPublicCampaignsQuery): Promise<Campaign[]> {
      const cacheKey = `campaigns:public:limit=${query.limit}`;
      const cached = await cache.getJson(cacheKey, CachedCampaignListSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = ['campaigns'] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const rows = await campaignsRepo.listPublic(query.limit);
      const result = rows.map((row) => publicView(serializeCampaign(row)));
      await cache.setJson(cacheKey, result, CAMPAIGNS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return result;
    },

    async getPublicCampaignById(id: string): Promise<Campaign> {
      const cacheKey = `campaigns:public:detail:${id}`;
      const cached = await cache.getJson(cacheKey, CampaignSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = ['campaigns'] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const found = await campaignsRepo.findActiveById(id);
      if (found === null) {
        throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
      }
      const result = publicView(serializeCampaign(found));
      await cache.setJson(cacheKey, result, CAMPAIGNS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return result;
    },

    async listAdminCampaigns(
      actor: AuthUser,
      query: ListAdminCampaignsQuery,
    ): Promise<CursorPage<Campaign>> {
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
          campaignsRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          campaignsRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeCampaign,
      });
    },

    async getAdminCampaignById(actor: AuthUser, id: string): Promise<Campaign> {
      assertAdminUser(actor);

      const found = await campaignsRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
      }
      return serializeCampaign(found);
    },

    async createCampaign(actor: AuthUser, input: CreateCampaignBody): Promise<Campaign> {
      assertAdminUser(actor);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const created = await campaignsRepo.create({
        id: generateId(),
        name: input.name,
        imageUrl: input.imageUrl,
        sortOrder: input.sortOrder,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await revalidator.notify(['campaigns']);
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'campaigns',
        resourceId: created.id,
        resourceLabel: created.name,
      });
      return serializeCampaign(created);
    },

    async updateCampaign(
      actor: AuthUser,
      id: string,
      input: UpdateCampaignBody,
    ): Promise<Campaign> {
      assertAdminUser(actor);

      const existing = await campaignsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const updated = await campaignsRepo.updateById(id, {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
      }

      await revalidator.notify(['campaigns']);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'campaigns',
        resourceId: updated.id,
        resourceLabel: updated.name,
        changes: computeAuditDiff(existing, updated),
      });
      return serializeCampaign(updated);
    },

    async deleteCampaign(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await campaignsRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Campaign not found', 'CAMPAIGN_NOT_FOUND');
      }

      await campaignsRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['campaigns']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'campaigns',
        resourceId: existing.id,
        resourceLabel: existing.name,
      });
    },
  };
}
