import type {
  ExperienceViewData,
  ExperienceItem,
  ExperienceSourceGroup,
  ExperienceTrajectoryMessages,
  ExperienceTrajectory,
} from './types.js';

interface ExperienceRequest {
  uri: string;
  signal: AbortSignal;
}

interface ExperienceDateRange {
  /** UTC dates in YYYY-MM-DD form. Both are omitted for all time. */
  startDate?: string;
  endDate?: string;
}

interface ExperiencePageRequest {
  offset: number;
  limit: number;
}

export interface ExperienceListPage {
  items: readonly ExperienceItem[];
  hasMore: boolean;
  total?: number;
}

/**
 * Custom loaders for the built-in experience board.
 * Keep the callback references stable and pass the signal to the underlying request.
 */
export interface ExperienceDataSource {
  /** Resolve to undefined to use the default listing for this URI. */
  list?: (
    request: ExperienceRequest & ExperiencePageRequest,
  ) => Promise<ExperienceListPage | undefined>;
  /** Loads summary metrics for an experience. Omit to show unavailable metrics. */
  effect?: (
    request: ExperienceRequest & ExperienceDateRange,
  ) => Promise<NonNullable<ExperienceViewData['effect']>>;
  outcomes?: (
    request: ExperienceRequest & ExperienceDateRange,
  ) => Promise<NonNullable<ExperienceViewData['outcomes']>>;
  trajectories?: (
    request: ExperienceRequest & ExperienceDateRange & ExperiencePageRequest,
  ) => Promise<{
    items: readonly ExperienceTrajectory[];
    hasMore: boolean;
    /** 原生短页提供实际下一偏移，网关默认按整页递增。Next offset for a short page. */
    nextOffset?: number;
    total: number;
  }>;
  /** Provides paged test materials for a single experience. Omit to hide the Test tab. */
  tests?: (request: ExperienceRequest & ExperiencePageRequest) => Promise<{
    items: NonNullable<ExperienceViewData['testMaterials']>;
    total: number;
  }>;
  /** Return update groups newest first. Takes precedence over the flat sources loader. */
  sourceGroups?: (
    request: ExperienceRequest,
  ) => Promise<readonly ExperienceSourceGroup[]>;
  /** Load archived messages for a trajectory URI when its details are opened. */
  trajectoryMessages?: (
    request: ExperienceRequest,
  ) => Promise<ExperienceTrajectoryMessages>;
  sources?: (
    request: ExperienceRequest,
  ) => Promise<readonly ExperienceTrajectory[]>;
}
