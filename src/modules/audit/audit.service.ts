import { type CursorPage, paginateAdminList } from '@/lib/api/pagination.ts';
import { generateId } from '@/lib/auth/id.ts';
import { logger } from '@/lib/logging/logger.ts';
import { getRequestContext } from '@/lib/logging/request-context.ts';
import { sanitizeAuditMetadata } from '@/lib/shared/audit-diff.ts';
import { NotFoundError } from '@/lib/shared/errors.ts';
import { assertAdminUser } from '@/middlewares/auth/authorize.ts';
import type { ListAuditLogsQuery, PublicAuditLog } from '@/modules/audit/audit.schema.ts';
import type { AuthUser } from '@/types/app.ts';
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  type AuditAction,
  type AuditLogRecorder,
  type AuditLogRow,
  type AuditLogsRepository,
  type AuditResource,
  type RecordAuditEventInput,
} from '@/types/audit.types.ts';

export interface AuditService extends AuditLogRecorder {
  listAuditLogs(actor: AuthUser, query: ListAuditLogsQuery): Promise<CursorPage<PublicAuditLog>>;
  getAuditLogById(actor: AuthUser, id: string): Promise<PublicAuditLog>;
}

const VALID_RESOURCES: ReadonlySet<string> = new Set(AUDIT_RESOURCES);
const VALID_ACTIONS: ReadonlySet<string> = new Set(AUDIT_ACTIONS);

function normalizeResource(raw: string): AuditResource {
  if (VALID_RESOURCES.has(raw)) return raw as AuditResource;
  logger.warn({ rawResource: raw }, 'unrecognized audit log resource value');
  return 'products';
}

function normalizeAction(raw: string): AuditAction {
  if (VALID_ACTIONS.has(raw)) return raw as AuditAction;
  logger.warn({ rawAction: raw }, 'unrecognized audit log action value');
  return 'update';
}

function serializeAuditLog(row: AuditLogRow): PublicAuditLog {
  return {
    id: row.id,
    actor: {
      id: row.actorId,
      email: row.actorEmail,
      name: row.actorName,
    },
    action: normalizeAction(row.action),
    resource: normalizeResource(row.resource),
    resourceId: row.resourceId,
    resourceLabel: row.resourceLabel,
    changes: row.changes,
    metadata: row.metadata,
    requestId: row.requestId,
    ipAddress: row.ipAddress,
    createdAt: row.createdAt.toISOString(),
  };
}

export function createAuditService(
  repo: AuditLogsRepository,
  options: {
    readonly onRecorded?: (resource: AuditResource) => Promise<void>;
  } = {},
): AuditService {
  const onRecorded = options.onRecorded;
  return {
    async record(input: RecordAuditEventInput): Promise<void> {
      const reqCtx = getRequestContext();
      try {
        const actorName = await repo.findActorDisplayName(input.actor.id);
        const trimmedLabel =
          input.resourceLabel !== undefined && input.resourceLabel !== null
            ? input.resourceLabel.slice(0, 255)
            : null;

        await repo.insert({
          id: generateId(),
          actorId: input.actor.id,
          actorEmail: input.actor.email,
          actorName,
          action: input.action,
          resource: input.resource,
          resourceId: input.resourceId ?? null,
          resourceLabel: trimmedLabel,
          changes: input.changes ?? null,
          metadata:
            input.metadata !== undefined && input.metadata !== null
              ? sanitizeAuditMetadata(input.metadata)
              : null,
          requestId: reqCtx?.requestId ?? null,
          ipAddress: reqCtx?.ipAddress ?? null,
        });
        if (onRecorded !== undefined) {
          await onRecorded(input.resource);
        }
      } catch (err) {
        // Best-effort audit write: never fail or roll back the admin CRUD response.
        logger.error(
          {
            err,
            requestId: reqCtx?.requestId,
            actorId: input.actor.id,
            action: input.action,
            resource: input.resource,
            resourceId: input.resourceId ?? null,
          },
          'failed to persist audit log entry',
        );
      }
    },

    async listAuditLogs(
      actor: AuthUser,
      query: ListAuditLogsQuery,
    ): Promise<CursorPage<PublicAuditLog>> {
      assertAdminUser(actor);

      const filters = {
        ...(query.resource !== undefined ? { resource: query.resource } : {}),
        ...(query.resourceId !== undefined ? { resourceId: query.resourceId } : {}),
        ...(query.action !== undefined ? { action: query.action } : {}),
        ...(query.actorId !== undefined ? { actorId: query.actorId } : {}),
        ...(query.q !== undefined ? { query: query.q } : {}),
        ...(query.createdFrom !== undefined ? { createdFrom: query.createdFrom } : {}),
        ...(query.createdTo !== undefined ? { createdTo: query.createdTo } : {}),
      };

      return paginateAdminList({
        query,
        listOffset: ({ limit, offset }) => repo.listOffset({ limit, offset, ...filters }),
        listCursor: ({ limit, cursor }) =>
          repo.listCursor({
            limit,
            ...(cursor !== undefined ? { cursor } : {}),
            ...filters,
          }),
        serialize: serializeAuditLog,
      });
    },

    async getAuditLogById(actor: AuthUser, id: string): Promise<PublicAuditLog> {
      assertAdminUser(actor);
      const found = await repo.findById(id);
      if (found === null) {
        throw new NotFoundError('Audit log entry not found', 'AUDIT_LOG_NOT_FOUND');
      }
      return serializeAuditLog(found);
    },
  };
}
