import { useEffect, useMemo, useRef, useState } from 'react';
import type { FilePreviewLabels } from '../../../components/file-preview/index.js';
import type { FileBrowserApi } from '../file-browser-state-types.js';
import type { FileBrowserPreviewPaneProps } from '../file-browser-detail-types.js';
import { DirectoryEntries, visibleEntries } from './entries.js';
import { directoryLabels } from './labels.js';
import { QuickPreview } from './quick-preview.js';

type Props = Pick<
  FileBrowserPreviewPaneProps,
  'locale' | 'text' | 'requestOptions'
> & {
  uri: string;
  listing: FileBrowserApi['listing'];
  open: (uri: string) => Promise<void>;
  previewLabels?: FilePreviewLabels;
  revision: number;
};

export function DirectoryView(props: Props) {
  const {
    uri,
    listing,
    locale,
    revision,
    open,
    requestOptions,
    text,
    previewLabels,
  } = props;
  const { grid, setGrid } = listing;
  const labels = directoryLabels();
  const rootRef = useRef<HTMLDivElement>(null);
  const [selected, select] = useState<string>();
  const page = listing.dirs[uri];
  const entries = visibleEntries(page?.entries ?? [], listing.filterDenied);
  const folders = entries.filter((entry) => entry.isDir).length;
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }),
    [locale],
  );
  const preview = Boolean(
    selected &&
    entries.some(
      (item) =>
        item.uri === selected &&
        item.access !== 'denied' &&
        item.access !== 'container' &&
        !item.isDir,
    ),
  );

  // useEffect 必要性：快速预览打开期间在窗口级监听 Escape 键以关闭预览，避免在静态 div 上挂载键盘处理器；
  // 焦点可能落在列表按钮或快速预览内部任意控件，单个元素的事件无法覆盖所有焦点位置。
  // 预览关闭或组件卸载时移除监听器。
  useEffect(() => {
    if (!preview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) {
        event.stopPropagation();
        select(undefined);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [preview]);

  return (
    <div ref={rootRef} className="ov-directory">
      <div className="ov-directory__bar">
        <span>
          {page?.ready &&
            !page.error &&
            (page.hasMore
              ? labels.loaded(entries.length)
              : labels.total(folders, entries.length - folders))}
        </span>
        <div role="group" aria-label={labels.tab}>
          <button
            type="button"
            aria-pressed={!grid}
            onClick={() => setGrid(false)}
          >
            {labels.list}
          </button>
          <button
            type="button"
            aria-pressed={grid}
            onClick={() => setGrid(true)}
          >
            {labels.grid}
          </button>
        </div>
      </div>
      <div className="ov-directory__split">
        <div className="ov-directory__scroll">
          {!grid && (
            <div className="ov-directory__head">
              <span>{labels.name}</span>
              <span>{labels.modified}</span>
              <span>{labels.size}</span>
              <span>{labels.kind}</span>
            </div>
          )}
          <DirectoryEntries
            {...props}
            selected={selected}
            select={select}
            date={date}
          />
        </div>
        {preview && selected && (
          <aside className="ov-directory__preview" aria-label={labels.preview}>
            <div className="ov-directory__bar">
              <span>{labels.preview}</span>
              <button type="button" onClick={() => void open(selected)}>
                {labels.open}
              </button>
              <button type="button" onClick={() => select(undefined)}>
                {labels.close}
              </button>
            </div>
            <QuickPreview
              key={JSON.stringify([selected, revision])}
              uri={selected}
              options={requestOptions}
              text={text}
              previewLabels={previewLabels}
            />
          </aside>
        )}
      </div>
    </div>
  );
}
