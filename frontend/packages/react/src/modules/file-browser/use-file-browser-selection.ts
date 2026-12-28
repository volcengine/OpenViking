import { useFileBrowserAcl } from './use-file-browser-acl.js';
import { useDashboardHint } from './use-dashboard-metadata.js';
import type { useFsTree } from './use-fs-tree.js';
import type {
  UseFileBrowserOptions,
  FileBrowserActions,
} from './file-browser-state-types.js';
import type { Locale } from '../../shared/locale.js';

export function useFileBrowserSelection(
  activeUri: string | null,
  tree: ReturnType<typeof useFsTree>,
  {
    dashboardKinds,
    refreshGeneration,
    requestOptions,
    acl,
    readOnly,
    locale,
    aclLabels,
    refresh,
  }: Pick<
    UseFileBrowserOptions,
    'dashboardKinds' | 'requestOptions' | 'acl' | 'readOnly' | 'aclLabels'
  > & {
    refreshGeneration: number;
    locale: Locale;
    refresh: FileBrowserActions['refresh'];
  },
) {
  const { identifyUri } = tree;
  const blocked = tree.accessOf(activeUri);
  const resourceType: ReturnType<typeof tree.resourceTypeOf> =
    tree.resourceTypeOf(activeUri);
  const dashboardHint = useDashboardHint({
    uri: blocked ? null : activeUri,
    rows: tree.metadataRows,
    dashboardKinds,
    resourceType,
    generation: refreshGeneration,
    requestOptions,
  });
  const wikiDashboardRequiresWrite =
    typeof acl === 'object' ? acl.wikiDashboardRequiresWrite : undefined;
  const guardedWikiUri = [dashboardHint.canonicalUri, activeUri].find(
    (uri) => uri && wikiDashboardRequiresWrite?.(identifyUri(uri)),
  );
  const permissionUri = guardedWikiUri
    ? identifyUri(guardedWikiUri)
    : activeUri;
  const permissions = useFileBrowserAcl({
    uri: permissionUri,
    acl,
    readOnly,
    locale,
    labels: aclLabels,
    requestOptions,
    refreshGeneration,
    refresh,
  });
  return {
    blocked,
    resourceType,
    dashboardHint,
    wikiDashboardRequiresWrite,
    guardedWikiUri,
    permissions,
  };
}
