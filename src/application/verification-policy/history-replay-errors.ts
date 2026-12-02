export type HistoryFailureKind = 'unavailable' | 'invalid' | 'contradiction' | 'unmodelled-history';

export class HistoryReadError extends Error {
  constructor(readonly kind: HistoryFailureKind, message: string) { super(message); }
}

export function reject(kind: HistoryFailureKind, message: string): never {
  throw new HistoryReadError(kind, message);
}

export function instant(value: unknown, label: string): number {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : reject('invalid', `${label} has no valid time`);
}
