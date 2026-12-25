import { useEffect } from 'react';
import { nameFromUri } from '../../../shared/directory-tree/rows.js';
import { decodePathLabel } from '../../../shared/path-label.js';
import type { FsEntry } from '../../../shared/directory-tree/types.js';
import type { FileBrowserApi } from '../file-browser-state-types.js';
import type { FileBrowserPreviewPaneProps } from '../file-browser-detail-types.js';
import { directoryIcon, fileTypeIcon } from '../fs-icon.js';
import { MediaThumbnail, useThumbnailQueue } from './thumbnail.js';
import { eligible, segmentFrame } from './media.js';
import { mimeTypeOf } from '../fs-file-kind.js';
import { directoryLabels } from './labels.js';

export function visibleEntries(entries: FsEntry[], filter?: boolean) {
  return filter ? entries.filter((item) => item.access !== 'denied') : entries;
}

function sizeOf(bytes: number | undefined, locale: string) {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—';
  const unit = Math.min(4, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
  return (
    (bytes / 1024 ** unit).toLocaleString(locale, {
      maximumFractionDigits: 1,
    }) +
    ' ' +
    ['B', 'KB', 'MB', 'GB', 'TB'][unit]
  );
}

export type DirectoryEntriesProps = Pick<
  FileBrowserPreviewPaneProps,
  'locale' | 'text' | 'requestOptions'
> & {
  revision: number;
  uri: string;
  listing: FileBrowserApi['listing'];
  open: (uri: string) => Promise<void>;
  selected?: string;
  select: (uri: string) => void;
  date: Intl.DateTimeFormat;
};

export function DirectoryEntries(props: DirectoryEntriesProps) {
  const { listing, uri, open, text, selected, select, date, locale } = props;
  const { dirs, grid, ensurePage } = listing;
  const labels = directoryLabels();
  const page = dirs[uri];
  const entries = visibleEntries(page?.entries ?? [], listing.filterDenied);
  const load = useThumbnailQueue(
    grid,
    uri,
    props.revision,
    props.requestOptions,
  );
  const poster = grid
    ? segmentFrame(entries, !!page?.ready && !page.hasMore)
    : undefined;
  const missing = !page;

  // useEffect 必要性：当目标目录尚未出现在树缓存 dirs 中时，按当前 uri 向服务端拉取首页目录项；
  // 目录可能由外部受控 uri 或面包屑跳转打开，点击事件无法覆盖所有进入路径，渲染函数本身不能发请求。
  // 请求取消与去重由 tree.ensurePage 内部按作用域与最新请求管理，此处无需额外清理。
  useEffect(() => {
    if (missing) void ensurePage(uri);
  }, [missing, ensurePage, uri]);

  return (
    <>
      <div className={grid ? 'ov-directory__tiles' : 'ov-directory__rows'}>
        {entries.map((entry) => {
          const path = entry.uri;
          const name = decodePathLabel(nameFromUri(path));
          const folder = entry.isDir;
          const disabled =
            entry.access === 'denied' || entry.access === 'container';
          const video =
            grid && !folder && mimeTypeOf(path).startsWith('video/');
          const source = video && poster ? poster : entry;
          const icon = folder ? directoryIcon() : fileTypeIcon(name);
          const child =
            path.startsWith(uri.replace(/\/+$/, '') + '/') && path !== uri;
          const modified = entry.modTime ? new Date(entry.modTime) : undefined;
          const type = folder
            ? labels.folder
            : (name.match(/\.([^.]+)$/)?.[1]?.toUpperCase() ?? labels.file);
          return (
            <div key={path}>
              <div
                className="ov-directory__row"
                data-selected={selected === path}
              >
                <div
                  className="ov-directory__name"
                  title={
                    entry.access === 'container' ? text.traverseOnly : undefined
                  }
                >
                  <button
                    type="button"
                    className="ov-directory__entry"
                    title={name}
                    aria-description={
                      entry.access === 'container'
                        ? text.traverseOnly
                        : undefined
                    }
                    disabled={disabled || (folder && !child)}
                    onClick={() => (folder ? void open(path) : select(path))}
                    onDoubleClick={() => {
                      if (!folder) void open(path);
                    }}
                  >
                    {grid ? (
                      <MediaThumbnail
                        uri={
                          !disabled && eligible(source) ? source.uri : undefined
                        }
                        load={load}
                        video={video}
                      >
                        {icon}
                      </MediaThumbnail>
                    ) : (
                      icon
                    )}
                    <span>{name}</span>
                  </button>
                </div>
                {!grid && (
                  <>
                    <span>
                      {modified && Number.isFinite(modified.getTime())
                        ? date.format(modified)
                        : '—'}
                    </span>
                    <span>{folder ? '—' : sizeOf(entry.size, locale)}</span>
                    <span title={type}>{type}</span>
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div className="ov-directory__status">
        {!page || page.loading ? (
          <span role="status">{text.loading}</span>
        ) : page.error ? (
          <button type="button" onClick={() => void listing.retry(uri)}>
            {text.error} · {text.retry}
          </button>
        ) : page.hasMore ? (
          <button type="button" onClick={() => void listing.loadMore(uri)}>
            {labels.more} · {decodePathLabel(nameFromUri(uri))}
          </button>
        ) : !entries.length ? (
          labels.empty
        ) : null}
      </div>
    </>
  );
}
