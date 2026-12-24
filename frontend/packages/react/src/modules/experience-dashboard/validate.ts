import type { ExperienceViewData } from './types.js';
type Bucket = NonNullable<ExperienceViewData['outcomes']>[number];
export function validOutcomes(value: unknown): value is readonly Bucket[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  return value.every((entry: Bucket) => {
    if (
      !['success', 'partial', 'unfinished', 'failure', 'unknown'].includes(
        entry?.outcome,
      ) ||
      !Number.isSafeInteger(entry.count) ||
      entry.count < 0 ||
      seen.has(entry.outcome)
    )
      return false;
    seen.add(entry.outcome);
    return true;
  });
}
