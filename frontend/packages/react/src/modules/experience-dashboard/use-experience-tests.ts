import { useCallback } from 'react';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { ExperienceDataSource } from './experience-data-source.js';
import { EXPERIENCE_PAGE_SIZE } from './experience-data.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';

export function useExperienceTests({
  uri,
  page,
  loader,
  requestOptions,
  enabled,
  embedded,
  refreshGeneration,
}: {
  uri: string;
  page: number;
  loader?: ExperienceDataSource['tests'];
  requestOptions?: OvRequestOptions;
  enabled: boolean;
  embedded: boolean;
  refreshGeneration: number;
}) {
  const loadTests = useCallback(
    async (
      _client: OvClient,
      { signal }: OvRequestOptions & { signal: AbortSignal },
    ) =>
      loader?.({
        uri,
        offset: page * EXPERIENCE_PAGE_SIZE,
        limit: EXPERIENCE_PAGE_SIZE,
        signal,
      }),
    [uri, page, loader],
  );
  return useDashboardQuery(
    loadTests,
    requestOptions,
    enabled && !!loader,
    refreshGeneration,
    embedded ? 'file_browser_experience_dashboard_load' : undefined,
    (value) => value?.items.length === 0,
    true,
  );
}
