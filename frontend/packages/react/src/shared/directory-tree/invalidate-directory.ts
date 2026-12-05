import type { DirectoryQueryObserver } from './directory-query-observer.js';
import type { QueryKey } from '@tanstack/query-core';
import type { QueryRequest } from '../request/use-query-scope.js';

/** Refresh this directory through the query client, including inactive observers. */
export async function invalidateDirectory(
  { queryClient }: QueryRequest,
  { queryKey }: { queryKey: QueryKey },
) {
  await queryClient.invalidateQueries({
    queryKey,
    exact: true,
    refetchType: 'all',
  });
}

export async function refetchObservedDirectories(
  directories: Iterable<{ observer: DirectoryQueryObserver }>,
) {
  await Promise.all(
    [...directories].map(({ observer }) =>
      observer.refetch({ cancelRefetch: false }),
    ),
  );
}
