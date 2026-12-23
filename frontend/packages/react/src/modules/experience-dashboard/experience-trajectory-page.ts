import { OV_PATHS } from '../../client/paths.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import {
  experienceDateQuery,
  EXPERIENCE_PAGE_SIZE,
} from './experience-data.js';
import type { ExperienceTrajectoryPage } from './experience-data.js';
import type { ExperienceTrajectory } from './types.js';

/**
 * 取一页轨迹并校验形状。
 *
 * Fetches one page of trajectories and validates its shape.
 */
export async function readExperienceTrajectoryPage(
  client: OvClient,
  uri: string,
  range: ReturnType<typeof experienceDateQuery>,
  offset: number,
  options: OvRequestOptions,
): Promise<ExperienceTrajectoryPage> {
  const { startDate, endDate } = range;
  const result = await client.request<ExperienceTrajectoryPage>({
    method: 'GET',
    path: OV_PATHS.experienceTrajectories,
    query: {
      experience_uri: uri,
      offset,
      limit: EXPERIENCE_PAGE_SIZE,
      start_date: startDate,
      end_date: endDate,
    },
    options,
  });
  return { ...result, nextOffset: offset + (result?.items?.length ?? 0) };
}

export function validatePage(result: ExperienceTrajectoryPage, offset: number) {
  if (
    !Array.isArray(result?.items) ||
    !Number.isSafeInteger(result.total) ||
    result.total < 0 ||
    typeof result.has_more !== 'boolean' ||
    (result.has_more && !result.items.length) ||
    (result.nextOffset !== undefined &&
      (!Number.isSafeInteger(result.nextOffset) ||
        (result.has_more && result.nextOffset <= offset))) ||
    result.items.some(
      (item: ExperienceTrajectory | null) =>
        !item || typeof item.uri !== 'string' || !item.uri,
    )
  )
    throw new TypeError('Invalid Experience trajectories');
  return {
    ...result,
    items: result.items.map((item: ExperienceTrajectory) => ({
      ...item,
      name: typeof item.name === 'string' ? item.name : '',
    })),
  };
}
