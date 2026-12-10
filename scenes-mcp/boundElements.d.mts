export type BoundDelta = { add: unknown[]; remove: string[] };
export function boundDelta(before: unknown, after: unknown): BoundDelta;
export function applyBound(current: unknown, delta: { add?: unknown[]; remove?: string[] } | null | undefined): unknown[] | null;
