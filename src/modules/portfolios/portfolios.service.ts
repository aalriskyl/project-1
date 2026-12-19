import { z } from '@hono/zod-openapi';
import type { PortfolioImageRow, PortfolioRow } from '@/db/schema/portfolios.ts';
import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { publicView } from '@/lib/api/response.ts';
import { isRecordActive, resolveActiveStateInput, toRecordStatus } from '@/lib/api/status.ts';
import { generateId } from '@/lib/auth/id.ts';
import { noopCache, type ResponseCache } from '@/lib/cache/cache.ts';
import { type RevalidateNotifier, revalidateNotifier } from '@/lib/integrations/revalidate.ts';
import { computeAuditDiff } from '@/lib/shared/audit-diff.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { sanitizeMarkdown } from '@/lib/shared/markdown.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import {
  type CreatePortfolioBody,
  type ListAdminPortfoliosQuery,
  type ListPublicPortfoliosQuery,
  type Portfolio,
  PortfolioSchema,
  type UpdatePortfolioBody,
} from '@/modules/portfolios/portfolios.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import { type AuditLogRecorder, noopAuditRecorder } from '@/types/audit.types.ts';
import type { PortfoliosRepository } from '@/types/portfolios.types.ts';

const PORTFOLIOS_CACHE_TTL_SEC = 300;
const CachedPortfolioListSchema = z.array(PortfolioSchema);

export interface PortfoliosService {
  listPublicPortfolios(query: ListPublicPortfoliosQuery): Promise<Portfolio[]>;
  getPublicPortfolioById(id: string): Promise<Portfolio>;
  listAdminPortfolios(
    actor: AuthUser,
    query: ListAdminPortfoliosQuery,
  ): Promise<CursorPage<Portfolio>>;
  getAdminPortfolioById(actor: AuthUser, id: string): Promise<Portfolio>;
  createPortfolio(actor: AuthUser, input: CreatePortfolioBody): Promise<Portfolio>;
  updatePortfolio(actor: AuthUser, id: string, input: UpdatePortfolioBody): Promise<Portfolio>;
  deletePortfolio(actor: AuthUser, id: string): Promise<void>;
}

/** Stable ascending sort by `sortOrder` so gallery order is always deterministic. */
function normalizePortfolioImages(images: readonly PortfolioImageRow[]): PortfolioImageRow[] {
  return images
    .map((img, index) => ({ img, index }))
    .sort((a, b) => a.img.sortOrder - b.img.sortOrder || a.index - b.index)
    .map(({ img }) => ({
      url: img.url,
      sortOrder: img.sortOrder,
      ...(img.altText !== undefined ? { altText: img.altText } : {}),
    }));
}

export function serializePortfolio(row: PortfolioRow): Portfolio {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    images: normalizePortfolioImages(row.images),
    sortOrder: row.sortOrder,
    projectDate: row.projectDate ?? null,
    location: row.location ?? null,
    isActive: isRecordActive(row),
    status: toRecordStatus(row),
    deletedAt: row.deletedAt !== null ? row.deletedAt.toISOString() : null,
    createdBy: row.createdBy ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function createPortfoliosService(
  portfoliosRepo: PortfoliosRepository,
  options: {
    readonly revalidator?: RevalidateNotifier;
    readonly cache?: ResponseCache;
    readonly auditRecorder?: AuditLogRecorder;
  } = {},
): PortfoliosService {
  const revalidator = options.revalidator ?? revalidateNotifier;
  const cache = options.cache ?? noopCache;
  const auditRecorder = options.auditRecorder ?? noopAuditRecorder;

  return {
    async listPublicPortfolios(query: ListPublicPortfoliosQuery): Promise<Portfolio[]> {
      // Skip caching free-form search queries so arbitrary `?q=` values cannot flood Redis.
      const cacheKey = query.q === undefined ? `portfolios:public:limit=${query.limit}` : null;
      if (cacheKey !== null) {
        const cached = await cache.getJson(cacheKey, CachedPortfolioListSchema);
        if (cached !== null) {
          return cached;
        }
      }
      const cacheTags = ['portfolios'] as const;
      const tagSnapshot = cacheKey !== null ? await cache.snapshotTags(cacheTags) : null;

      const rows = await portfoliosRepo.listPublic({
        limit: query.limit,
        ...(query.q !== undefined ? { query: query.q } : {}),
      });
      const result = rows.map((row) => publicView(serializePortfolio(row)));
      if (cacheKey !== null) {
        await cache.setJson(cacheKey, result, PORTFOLIOS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      }
      return result;
    },

    async getPublicPortfolioById(id: string): Promise<Portfolio> {
      const cacheKey = `portfolios:public:detail:${id}`;
      const cached = await cache.getJson(cacheKey, PortfolioSchema);
      if (cached !== null) {
        return cached;
      }
      const cacheTags = ['portfolios'] as const;
      const tagSnapshot = await cache.snapshotTags(cacheTags);

      const found = await portfoliosRepo.findActiveById(id);
      if (found === null) {
        throw new NotFoundError('Portfolio not found', 'PORTFOLIO_NOT_FOUND');
      }
      const result = publicView(serializePortfolio(found));
      await cache.setJson(cacheKey, result, PORTFOLIOS_CACHE_TTL_SEC, cacheTags, tagSnapshot);
      return result;
    },

    async listAdminPortfolios(
      actor: AuthUser,
      query: ListAdminPortfoliosQuery,
    ): Promise<CursorPage<Portfolio>> {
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
          portfoliosRepo.listAdminOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          portfoliosRepo.listAdminCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializePortfolio,
      });
    },

    async getAdminPortfolioById(actor: AuthUser, id: string): Promise<Portfolio> {
      assertAdminUser(actor);

      const found = await portfoliosRepo.findById(id);
      if (found === null) {
        throw new NotFoundError('Portfolio not found', 'PORTFOLIO_NOT_FOUND');
      }
      return serializePortfolio(found);
    },

    async createPortfolio(actor: AuthUser, input: CreatePortfolioBody): Promise<Portfolio> {
      assertAdminUser(actor);

      const resolvedActive = resolveActiveStateInput(input) ?? true;
      const created = await portfoliosRepo.create({
        id: generateId(),
        title: input.title,
        description: sanitizeMarkdown(input.description),
        images: normalizePortfolioImages(input.images),
        sortOrder: input.sortOrder,
        projectDate: input.projectDate ?? null,
        location: input.location ?? null,
        isActive: resolvedActive,
        deletedAt: resolvedActive ? null : new Date(),
        createdBy: actor.id,
        updatedBy: actor.id,
      });

      await revalidator.notify(['portfolios']);
      await auditRecorder.record({
        actor,
        action: 'create',
        resource: 'portfolios',
        resourceId: created.id,
        resourceLabel: created.title,
      });
      return serializePortfolio(created);
    },

    async updatePortfolio(
      actor: AuthUser,
      id: string,
      input: UpdatePortfolioBody,
    ): Promise<Portfolio> {
      assertAdminUser(actor);

      const existing = await portfoliosRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Portfolio not found', 'PORTFOLIO_NOT_FOUND');
      }

      const nextActive = resolveActiveStateInput(input);
      const activePatch =
        nextActive !== undefined
          ? {
              isActive: nextActive,
              deletedAt: nextActive ? null : (existing.deletedAt ?? new Date()),
            }
          : {};

      const updated = await portfoliosRepo.updateById(id, {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.description !== undefined
          ? { description: sanitizeMarkdown(input.description) }
          : {}),
        ...(input.images !== undefined ? { images: normalizePortfolioImages(input.images) } : {}),
        ...(input.sortOrder !== undefined ? { sortOrder: input.sortOrder } : {}),
        ...(input.projectDate !== undefined ? { projectDate: input.projectDate } : {}),
        ...(input.location !== undefined ? { location: input.location } : {}),
        ...activePatch,
        updatedBy: actor.id,
      });

      if (updated === null) {
        throw new NotFoundError('Portfolio not found', 'PORTFOLIO_NOT_FOUND');
      }

      await revalidator.notify(['portfolios']);
      await auditRecorder.record({
        actor,
        action: 'update',
        resource: 'portfolios',
        resourceId: updated.id,
        resourceLabel: updated.title,
        changes: computeAuditDiff(existing, updated),
      });
      return serializePortfolio(updated);
    },

    async deletePortfolio(actor: AuthUser, id: string): Promise<void> {
      assertAdminUser(actor);

      const existing = await portfoliosRepo.findById(id);
      if (existing === null) {
        throw new NotFoundError('Portfolio not found', 'PORTFOLIO_NOT_FOUND');
      }

      await portfoliosRepo.softDeleteById(id, existing.deletedAt ?? new Date(), actor.id);
      await revalidator.notify(['portfolios']);
      await auditRecorder.record({
        actor,
        action: 'delete',
        resource: 'portfolios',
        resourceId: existing.id,
        resourceLabel: existing.title,
      });
    },
  };
}
