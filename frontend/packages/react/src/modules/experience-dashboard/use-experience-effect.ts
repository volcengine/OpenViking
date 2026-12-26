import { useCallback } from 'react';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import type { ExperienceDataSource } from './experience-data-source.js';
import { experienceDateQuery } from './experience-data.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';

export function useExperienceEffect({
  uri,
  range,
  loader,
  requestOptions,
  enabled,
  embedded,
  refreshGeneration,
}: {
  uri: string;
  range: ReturnType<typeof experienceDateQuery>;
  loader?: ExperienceDataSource['effect'];
  requestOptions?: OvRequestOptions;
  enabled: boolean;
  embedded: boolean;
  refreshGeneration?: number;
}) {
  const loadEffect = useCallback(
    async (_client: OvClient, { signal }: { signal: AbortSignal }) => {
      if (!loader) return;
      const value = await loader({
        uri,
        startDate: range.startDate,
        endDate: range.endDate,
        signal,
      });
      if (
        !Number.isSafeInteger(value?.injectionCount) ||
        value.injectionCount < 0 ||
        !Number.isSafeInteger(value.recallCount) ||
        value.recallCount < 0 ||
        !Number.isFinite(value.injectionRate) ||
        value.injectionRate < 0 ||
        value.injectionRate > 1
      )
        throw new TypeError('Invalid experience metrics');
      return value;
    },
    [uri, range, loader],
  );
  return useDashboardQuery(
    loadEffect,
    requestOptions,
    enabled && !!loader,
    refreshGeneration,
    embedded ? 'file_browser_experience_dashboard_load' : undefined,
    undefined,
    true,
  );
}
