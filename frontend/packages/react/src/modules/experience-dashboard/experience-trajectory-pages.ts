import type { Workflow } from '../../shared/monitoring/workflow.js';
import type { ExperienceTrajectory } from './types.js';
import type { ExperienceTrajectoryPage } from './experience-data.js';

/** 已加载的页与下一页的请求状态。 The loaded pages and the next page's request state. */
export interface TrajectoryPages {
  monitoring?: Workflow<'file_browser_experience_trajectory_load'>;
  pageItemCount?: number;
  owner: unknown[];
  items: readonly ExperienceTrajectory[];
  total?: number;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: Error | null;
  nextOffset: number;
  failedMode?: 'first' | 'more';
}

/** 空状态：还没加载任何页，或身份已经变化。 Empty: nothing loaded, or a new identity. */
export const emptyTrajectoryPages = (owner: unknown[]): TrajectoryPages => ({
  owner,
  items: [],
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: null,
  nextOffset: 0,
});

/**
 * 开始一页请求：身份变了就丢弃旧页，否则保留已加载的记录只切换等待标记。
 *
 * Starts one page request: a new identity drops the old pages, while the same
 * identity keeps them and only flips the waiting flag.
 */
export function beginTrajectoryPage(
  previous: TrajectoryPages,
  owner: unknown[],
  mode: 'first' | 'more',
): TrajectoryPages {
  const same = previous.owner === owner;
  return {
    ...(same ? previous : emptyTrajectoryPages(owner)),
    owner,
    loading: mode === 'first',
    loadingMore: mode === 'more',
    error: null,
  };
}

/**
 * 一页成功返回：首页替换，后续页追加。
 *
 * A page came back: the first replaces, later ones append.
 */
export function appendTrajectoryPage(
  previous: TrajectoryPages,
  owner: unknown[],
  result: ExperienceTrajectoryPage,
  mode: 'first' | 'more',
): TrajectoryPages {
  const same = previous.owner === owner;
  const rows = new Map<string, ExperienceTrajectory>();
  if (same && mode === 'more')
    for (const item of previous.items) rows.set(item.uri, item);
  for (const item of result.items) rows.set(item.uri, item);
  return {
    owner,
    nextOffset: result.nextOffset ?? 0,
    items: [...rows.values()],
    total: result.total,
    hasMore: result.has_more,
    loading: false,
    loadingMore: false,
    error: null,
  };
}

/**
 * 一页失败：保留已加载的记录，只记录错误。
 *
 * A page failed: keep the loaded rows and only record the error.
 */
export function failTrajectoryPage(
  previous: TrajectoryPages,
  owner: unknown[],
  cause: unknown,
  mode: 'first' | 'more',
): TrajectoryPages {
  return {
    ...(previous.owner === owner ? previous : emptyTrajectoryPages(owner)),
    owner,
    loading: false,
    loadingMore: false,
    failedMode: mode,
    error: cause instanceof Error ? cause : new Error(String(cause)),
  };
}
