import type { FilePreviewTab } from '../../components/file-preview/index.js';
import type {
  FileTreeEntryRow,
  FileTreeRow,
} from '../../components/file-tree/index.js';
import {
  isExperienceDirectory,
  isExperienceFile,
} from '../experience-dashboard/experience-data.js';

export interface FileBrowserDashboard {
  kind: 'experience' | 'wiki';
  uri: string;
  pendingConflicts?: boolean;
  isRoot?: boolean;
  targetUri?: string;
}
export const dashboardKey = (uri: string) => `dashboard:${uri}`;
export const within = (uri: string, root: string) =>
  uri === root || uri.startsWith(`${root.replace(/\/+$/, '')}/`);

/** Metadata from the resource wins over a missing/stale configuration registry. */
export function resolveDashboard(
  uri: string,
  rows: readonly FileTreeRow[],
  targets: readonly { to: string; conflicts_num?: number }[],
  indexedConflict?: boolean,
): FileBrowserDashboard | undefined {
  if (isExperienceDirectory(uri) || isExperienceFile(uri))
    return { kind: 'experience', uri };
  const entries = rows.filter(
    (row): row is FileTreeEntryRow & { tags?: readonly string[] } =>
      row.kind === 'entry',
  );
  const row = entries.find((item) => item.uri === uri);
  const hasWiki = entries.some(
    (item) =>
      item.tags?.includes('compile_target=true') && within(uri, item.uri),
  );
  const owner = targets
    .filter((item) => within(uri, item.to))
    .sort((a, b) => b.to.length - a.to.length)[0];
  if (!hasWiki && !owner) return undefined;
  const targetUri = [
    owner?.to,
    ...entries
      .filter(
        (item) =>
          item.tags?.includes('compile_target=true') && within(uri, item.uri),
      )
      .map((item) => item.uri),
  ]
    .filter((value): value is string => Boolean(value))
    .sort((a, b) => b.length - a.length)[0];
  const tagged = row?.tags?.find((tag) => tag.startsWith('has_conflict='));
  const descendantConflict = entries.some(
    (entry) =>
      within(entry.uri, uri) && entry.tags?.includes('has_conflict=true'),
  );
  return {
    kind: 'wiki',
    uri,
    targetUri,
    isRoot: targetUri === uri,
    pendingConflicts: descendantConflict
      ? true
      : (indexedConflict ??
        (tagged
          ? tagged === 'has_conflict=true'
          : owner?.to === uri && owner.conflicts_num !== undefined
            ? owner.conflicts_num > 0
            : undefined)),
  };
}

/** Keep the normal tabs when no board is open, and suppress all detail tabs for blocked resources. */
export function mergeDashboardTab(
  tabs: readonly FilePreviewTab[] | null,
  dashboard: FilePreviewTab | undefined,
  blocked: boolean,
) {
  return blocked ? null : dashboard ? [...(tabs ?? []), dashboard] : tabs;
}

export function dashboardsEqual(
  previous: ReadonlyMap<string, FileBrowserDashboard>,
  next: ReadonlyMap<string, FileBrowserDashboard>,
) {
  if (previous.size !== next.size) return false;
  for (const [key, entry] of next) {
    const prev = previous.get(key);
    if (
      !prev ||
      prev.kind !== entry.kind ||
      prev.uri !== entry.uri ||
      prev.pendingConflicts !== entry.pendingConflicts ||
      prev.isRoot !== entry.isRoot ||
      prev.targetUri !== entry.targetUri
    ) {
      return false;
    }
  }
  return true;
}
