const DEFAULT_INTERVAL_MS = 60_000;
const DEFAULT_MAX_KEYS = 200;

export type WarnThrottler = (key: string, emit: () => void) => void;

/** Emits at most one warning per key per interval, with a bounded key map. */
export function createWarnThrottler(
  intervalMs: number = DEFAULT_INTERVAL_MS,
  maxKeys: number = DEFAULT_MAX_KEYS,
): WarnThrottler {
  const lastEmittedAt = new Map<string, number>();
  return (key, emit) => {
    const now = Date.now();
    if (now - (lastEmittedAt.get(key) ?? 0) < intervalMs) return;
    if (lastEmittedAt.size > maxKeys) lastEmittedAt.clear();
    lastEmittedAt.set(key, now);
    emit();
  };
}
