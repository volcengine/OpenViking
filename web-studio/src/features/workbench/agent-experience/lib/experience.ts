import type {
  ExperienceFileItem,
  ExperienceUsage,
  OutcomeCount,
  OutcomeDistribution,
  TimeRange,
  TrajectoryItem,
  TrajectoryOutcome,
  TrajectoryPage,
} from '#/features/workbench/agent-experience/lib/types'

/** Directory (relative to the user space root) that stores experience memories. */
export const EXPERIENCES_DIRECTORY = 'memories/experiences'

export const TRAJECTORY_OUTCOMES: readonly TrajectoryOutcome[] = [
  'success',
  'failure',
  'partial',
  'unknown',
  'unfinished',
]

export const DEFAULT_TRAJECTORY_PAGE_SIZE = 20

/** Build the experiences directory URI for a given user id. */
export function buildExperiencesUri(userId: string): string {
  const normalized = userId.trim() || 'default'
  return `viking://user/${encodeURIComponent(normalized)}/${EXPERIENCES_DIRECTORY}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

export function normalizeExperienceFiles(value: unknown): ExperienceFileItem[] {
  if (!Array.isArray(value)) return []

  return value.flatMap((raw) => {
    const entry = isRecord(raw) ? raw : null
    if (!entry || entry.isDir === true) return []
    const name = readString(entry.name)
    const uri = readString(entry.uri)
    if (!name || !uri || !/\.md$/i.test(name) || name.startsWith('.')) return []
    return [
      {
        name,
        uri,
        modTime: readString(entry.modTime),
        size: typeof entry.size === 'number' ? entry.size : undefined,
      } satisfies ExperienceFileItem,
    ]
  })
}

/** Normalize `GET /api/v1/agent-evolution/experiences/trajectories` result. */
export function normalizeTrajectoryPage(
  value: unknown,
  experienceUri: string,
): TrajectoryPage | null {
  const result = isRecord(value) ? value : null
  if (
    !result ||
    !Array.isArray(result.items) ||
    !Number.isSafeInteger(result.total) ||
    (result.total as number) < 0 ||
    (result.limit !== undefined &&
      (!Number.isSafeInteger(result.limit) || (result.limit as number) < 1)) ||
    (result.offset !== undefined &&
      (!Number.isSafeInteger(result.offset) ||
        (result.offset as number) < 0)) ||
    (result.has_more !== undefined && typeof result.has_more !== 'boolean')
  )
    return null

  const rawItems = result.items
  const items = rawItems.flatMap((raw) => {
    const item = isRecord(raw) ? raw : null
    const uri = item ? readString(item.uri) : undefined
    if (!item || !uri) return []

    return [
      {
        uri,
        name: readString(item.name) ?? uri.split('/').pop() ?? uri,
        description: readString(item.description),
        created_at: readString(item.created_at),
        updated_at: readString(item.updated_at),
        outcome: TRAJECTORY_OUTCOMES.find(
          (outcome) => outcome === item.outcome,
        ),
      } satisfies TrajectoryItem,
    ]
  })

  const total = result.total as number
  const limit =
    typeof result.limit === 'number'
      ? result.limit
      : DEFAULT_TRAJECTORY_PAGE_SIZE
  const offset = typeof result.offset === 'number' ? result.offset : 0

  return {
    experienceUri: readString(result.experience_uri) ?? experienceUri,
    items,
    total,
    limit,
    offset,
    hasMore:
      typeof result.has_more === 'boolean'
        ? result.has_more
        : offset + items.length < total,
  }
}

/** Normalize `GET /api/v1/agent-evolution/experiences/outcomes` result. */
export function normalizeOutcomeDistribution(
  value: unknown,
  experienceUri: string,
): OutcomeDistribution | null {
  const result = isRecord(value) ? value : null
  if (!result || !Array.isArray(result.outcome_distribution)) return null
  const byOutcome = new Map<string, number>()

  for (const raw of result.outcome_distribution) {
    if (
      !isRecord(raw) ||
      !TRAJECTORY_OUTCOMES.includes(raw.outcome as TrajectoryOutcome) ||
      !Number.isSafeInteger(raw.count) ||
      (raw.count as number) < 0 ||
      byOutcome.has(raw.outcome as string)
    )
      return null
    byOutcome.set(raw.outcome as string, raw.count as number)
  }

  // The server always returns the five fixed buckets; fall back to zero for
  // missing entries so the UI renders a stable legend.
  const distribution: OutcomeCount[] = TRAJECTORY_OUTCOMES.map((outcome) => ({
    outcome,
    count: byOutcome.get(outcome) ?? 0,
  }))

  return {
    experienceUri: readString(result.experience_uri) ?? experienceUri,
    distribution,
  }
}

/** The server filters using inclusive UTC dates. Zero means all time. */
export function resolveTimeRange(days: number, now = new Date()): TimeRange {
  if (days <= 0) return {}
  const start = new Date(now)
  start.setUTCDate(start.getUTCDate() - (days - 1))
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: now.toISOString().slice(0, 10),
  }
}

export type SourceTrajectoryLink = {
  uri: string
  reason?: string
}

export function normalizeSourceTrajectoryLinks(
  value: unknown,
): SourceTrajectoryLink[] {
  const result = isRecord(value) ? value : null
  const attrs = result && isRecord(result.attrs) ? result.attrs : null
  const memory = attrs && isRecord(attrs.memory) ? attrs.memory : null
  const links = memory && Array.isArray(memory.links) ? memory.links : []
  const seen = new Set<string>()

  return links.flatMap((raw) => {
    const link = isRecord(raw) ? raw : null
    const uri = link ? readString(link.to_uri) : undefined
    const linkType = link ? readString(link.link_type) : undefined
    if (
      !uri ||
      linkType !== 'derived_from' ||
      !uri.includes('/memories/trajectories/') ||
      seen.has(uri)
    ) {
      return []
    }
    seen.add(uri)
    const reason = readString(link?.description) ?? readString(link?.match_text)
    return [{ uri, reason } satisfies SourceTrajectoryLink]
  })
}

export function normalizeExperienceUsage(value: unknown): ExperienceUsage {
  const result = isRecord(value) ? value : null
  return {
    available: result?.available === true,
    recallCount: Number(result?.recall_count) || 0,
    injectCount: Number(result?.inject_count) || 0,
  }
}
