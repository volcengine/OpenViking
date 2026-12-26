import { useState } from 'react';
import type { OvRequestOptions } from '../../../client/types.js';
import type {
  FilePreviewLabels,
  FilePreviewTab,
} from '../../../components/file-preview/index.js';
import { listingRow } from '../../../shared/directory-tree/rows.js';
import { observedDirectory } from '../../../shared/directory-tree/observed-directory.js';
import { normalizeResourceUri } from '../../../shared/resource-uri.js';
import type { Locale } from '../../../shared/locale.js';
import { FileBrowserFailure } from '../file-browser-failure.js';
import type { ResolvedLabels } from '../file-browser-labels.js';
import type { FileBrowserApi } from '../file-browser-state-types.js';
import type { FsTreeState } from '../tree-types.js';
import { directoryLabels } from './labels.js';
import { DirectoryView } from './view.js';

export function useDirectoryListing(
  tree: FsTreeState,
  filterDenied?: boolean,
): FileBrowserApi['listing'] {
  const [grid, setGrid] = useState(false);
  return {
    dirs: tree.dirs,
    ensurePage: tree.ensurePage,
    loadMore: tree.loadMore,
    retry: tree.retry,
    filterDenied,
    grid,
    setGrid,
  };
}

export function withDirectoryLevel(
  tabs: readonly FilePreviewTab[] | null | undefined,
  {
    browser,
    requestOptions,
    locale,
    text,
    previewLabels,
  }: {
    browser: FileBrowserApi;
    requestOptions?: OvRequestOptions;
    locale: Locale;
    text: ResolvedLabels;
    previewLabels?: FilePreviewLabels;
  },
): FilePreviewTab[] | undefined {
  return tabs?.map((item): FilePreviewTab => {
    if (
      item.kind !== 'directory' ||
      !item.levels.some((level) => level.key === 'l0')
    )
      return item;
    const summaryLevel = (level: (typeof item.levels)[number]) => {
      const detail =
        level.key === 'l0'
          ? browser.summaryErrors?.l0
          : level.key === 'l1'
            ? browser.summaryErrors?.l1
            : undefined;
      return detail === undefined
        ? level
        : {
            ...level,
            body: (
              <FileBrowserFailure
                message={text.error}
                detail={detail}
                retryLabel={text.retry}
                onRetry={() => void browser.actions.refresh()}
              />
            ),
          };
    };
    const dirUri = observedDirectory(
      browser.listing.dirs,
      normalizeResourceUri(item.key),
      browser.identifyUri,
    );
    return {
      ...item,
      levels: [
        summaryLevel(item.levels[0]),
        ...item.levels.slice(1).map(summaryLevel),
        {
          key: 'directory',
          label: directoryLabels().tab,
          source: { path: item.key, fileName: item.levels[0].source.fileName },
          body: (
            <DirectoryView
              key={dirUri}
              uri={dirUri}
              listing={browser.listing}
              open={async (uri) => {
                const row = listingRow(browser.listing.dirs[dirUri], uri);
                if (row) await browser.actions.select(row, dirUri);
              }}
              requestOptions={requestOptions}
              locale={locale}
              text={text}
              previewLabels={previewLabels}
              revision={browser.refreshGeneration}
            />
          ),
        },
      ],
    };
  });
}
