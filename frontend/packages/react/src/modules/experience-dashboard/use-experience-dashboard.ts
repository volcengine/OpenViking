import { validOutcomes } from './validate.js';
import { useCallback, useState, useMemo } from 'react';

import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { OV_PATHS } from '../../client/paths.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';
import { useExperienceSources } from './use-experience-sources.js';
import { useExperienceTests } from './use-experience-tests.js';
import type {
  ExperienceListPage,
  ExperienceDataSource,
} from './experience-data-source.js';
import {
  experienceDateQuery,
  EXPERIENCE_PAGE_SIZE,
  readExperiences,
} from './experience-data.js';
import type { ExperienceOutcomeResult } from './experience-data.js';

export function useExperienceDashboard({
  uri,
  requestOptions,
  dataSource,
  enabled = true,
  embedded,
  directory,
  defaultDays = 7,
  refreshGeneration = 0,
}: {
  uri: string;
  requestOptions?: OvRequestOptions;
  dataSource?: ExperienceDataSource;
  enabled?: boolean;
  embedded: boolean;
  directory: boolean;
  defaultDays?: number;
  refreshGeneration?: number;
}) {
  const [state, setState] = useState({
    page: 0,
    days: defaultDays,
    tab: 'impact' as 'impact' | 'source' | 'test',
  });
  let current = state;
  // Revoking Test also expires its saved selection, so restoring it stays on Impact.
  if (current.tab === 'test' && !dataSource?.tests) {
    current = { ...current, tab: 'impact', page: 0 };
    setState(current);
  }
  const { page, days, tab } = current;
  // One UTC interval for the whole batch, including later trajectory pages.
  const range = useMemo(
    () => ({ ...experienceDateQuery(days), generation: refreshGeneration }),
    [days, refreshGeneration],
  );

  const setPage = (value: number) =>
    setState({ ...current, page: Math.max(0, value) });
  const setDays = (value: number) =>
    setState({ ...current, days: value, page: 0 });
  const setTab = (value: 'impact' | 'source' | 'test') =>
    setState({ ...current, tab: value, page: 0 });

  const { list: listSource, outcomes: outcomesSource } = dataSource ?? {};
  const loadList = useCallback(
    async (
      client: OvClient,
      options: OvRequestOptions & { signal: AbortSignal },
    ): Promise<ExperienceListPage> => {
      const custom = await listSource?.({
        uri,
        offset: page * EXPERIENCE_PAGE_SIZE,
        limit: EXPERIENCE_PAGE_SIZE,
        signal: options.signal,
      });
      options.signal.throwIfAborted();
      if (custom === undefined)
        return readExperiences(client, uri, page, options);
      if (
        !Array.isArray(custom?.items) ||
        typeof custom.hasMore !== 'boolean' ||
        (custom.total !== undefined &&
          (!Number.isSafeInteger(custom.total) || custom.total < 0))
      )
        throw new TypeError('Invalid experience directory');
      return custom;
    },
    [uri, page, listSource],
  );
  const loadOutcomes = useCallback(
    async (
      client: OvClient,
      options: OvRequestOptions & { signal: AbortSignal },
    ) => {
      const { startDate, endDate } = range;
      const result = outcomesSource
        ? {
            outcome_distribution: await outcomesSource({
              uri,
              startDate,
              endDate,
              signal: options.signal,
            }),
          }
        : await client.request<ExperienceOutcomeResult>({
            method: 'GET',
            path: OV_PATHS.experienceOutcomes,
            query: {
              experience_uri: uri,
              start_date: startDate,
              end_date: endDate,
            },
            options,
          });
      if (!validOutcomes(result?.outcome_distribution))
        throw new TypeError('Invalid Experience outcomes');
      return result.outcome_distribution;
    },
    [uri, range, outcomesSource],
  );
  const list = useDashboardQuery(
    loadList,
    requestOptions,
    enabled && directory,
    refreshGeneration,
    embedded ? 'file_browser_experience_dashboard_load' : undefined,
    (value) => value.items.length === 0,
    !!listSource,
  );
  const sources = useExperienceSources({
    uri,
    dataSource,
    requestOptions,
    enabled: enabled && !directory && tab === 'source',
    embedded,
    refreshGeneration,
  });
  const outcomes = useDashboardQuery(
    loadOutcomes,
    requestOptions,
    enabled && !directory && tab === 'impact',
    refreshGeneration,
    embedded ? 'file_browser_experience_dashboard_load' : undefined,
    (value) => value.length === 0,
    !!outcomesSource,
  );
  const tests = useExperienceTests({
    uri,
    page,
    loader: dataSource?.tests,
    requestOptions,
    enabled: enabled && !directory && tab === 'test',
    embedded,
    refreshGeneration,
  });
  // A refresh can remove the final page; reset before committing the empty view.
  const pageTotal = directory ? list.data?.total : tests.data?.total;
  if (pageTotal !== undefined) {
    const lastPage = Math.max(
      0,
      Math.ceil(pageTotal / EXPERIENCE_PAGE_SIZE) - 1,
    );
    if (page > lastPage) {
      setPage(lastPage);
    }
  }
  return {
    list,
    sources,
    outcomes,
    tests,
    page,
    setPage,
    days,
    range,
    setDays,
    tab,
    setTab,
  };
}
