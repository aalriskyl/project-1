import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestAuditContext {
  readonly requestId: string;
  readonly ipAddress: string | null;
}

const requestContextStorage = new AsyncLocalStorage<RequestAuditContext>();

export function runWithRequestContext<T>(ctx: RequestAuditContext, fn: () => T): T {
  return requestContextStorage.run(ctx, fn);
}

export function getRequestContext(): RequestAuditContext | undefined {
  return requestContextStorage.getStore();
}
