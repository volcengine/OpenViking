import { useState } from 'react';
import { useOvClient, useOvSignal } from '../../client/provider.js';
import type { ExperienceDataSource } from './experience-data-source.js';
import type { OvRequestOptions } from '../../client/types.js';
/** Prevent transient cross-account content, even when URI and the visible tab coincide. */
export function useExperienceScope(
  uri: string,
  directory: boolean,
  dataSource?: ExperienceDataSource,
  requestOptions?: OvRequestOptions,
) {
  const client = useOvClient('local');
  const signal = useOvSignal();

  const owner = [
    client,
    signal,
    uri,
    directory,
    dataSource?.list,
    dataSource?.effect,
    dataSource?.outcomes,
    dataSource?.trajectories,
    dataSource?.sourceGroups,
    dataSource?.sources,
    dataSource?.trajectoryMessages,
    requestOptions?.baseUrl,
    requestOptions?.accountId,
    requestOptions?.userId,
    requestOptions?.resourceId,
    requestOptions?.apiKey,
    requestOptions?.signal,
  ];
  const [scope, setScope] = useState({ owner, version: 0 });
  if (owner.some((value, index) => !Object.is(value, scope.owner[index])))
    setScope({ owner, version: scope.version + 1 });
  return scope.version;
}
