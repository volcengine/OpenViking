import { Input, Button } from '@arco-design/web-react';

import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';

import { orderContextRoots } from '../../shared/context-tree-root-order.js';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { SenderProps } from '@openviking/agentic-ui/sender';
import { InternalFileTree } from '../file-tree/file-tree.js';
import type { FileTreeHandle } from '../file-tree/index.js';
import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import type { VikingBotLabels } from './model.js';
import type {
  VikingBotReference,
  VikingBotReferences,
} from './capabilities.js';
import { resolveVikingBotLabels } from './labels.js';
import { useMentionPosition } from './use-mention-position.js';
import { useReferenceNavigation } from './use-reference-navigation.js';

export type MentionConfig = NonNullable<
  NonNullable<SenderProps['richTextAreaProps']>['mentionConfig']
>;
export type MentionEditor = Parameters<
  NonNullable<MentionConfig['render']>
>[0]['editor'];

/** The same host-owned tree serves the toolbar and Sender's mention extension. */
export function ReferencePicker({
  config,
  query: externalQuery,
  editor,
  onSelect,
  labels: overrides,
}: {
  config: VikingBotReferences;
  query?: string;
  editor?: MentionEditor;
  onSelect: (_reference: VikingBotReference) => void;
  labels?: VikingBotLabels;
}) {
  const labels = resolveVikingBotLabels(overrides);
  const [search, setSearch] = useState('');
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const tree = useRef<FileTreeHandle>(null);
  const query = externalQuery ?? search;
  const position = useMentionPosition(editor, query, surface);
  const {
    onOpenChange,
    onQueryChange,
    onExpand,
    onLoadMore,
    onRetry,
    loading,
    error,
  } = config;
  const loadMore = useReferenceAction(onLoadMore);
  const retry = useReferenceAction(onRetry);
  const queryChange = useRef(onQueryChange);
  const remoteSearch = Boolean(onQueryChange);
  const id = useId();
  const rows = useMemo(() => {
    if (!query) {
      return orderContextRoots(config.rows);
    }
    return remoteSearch
      ? config.rows
      : config.rows.filter(
          (row) =>
            row.kind === 'entry' &&
            `${row.name} ${row.uri}`
              .toLowerCase()
              .includes(query.toLowerCase()),
        );
  }, [config.rows, query, remoteSearch]);
  const activeId = useReferenceNavigation({
    config: { ...config, onLoadMore: loadMore, onRetry: retry },
    rows,
    query,
    editor,
    input: searchInput,
    tree,
    onSelect,
  });
  useEffect(() => {
    queryChange.current = onQueryChange;
  }, [onQueryChange]);
  useEffect(() => {
    onOpenChange?.(true);
    return () => onOpenChange?.(false);
  }, [onOpenChange]);
  // Sender reports its query only through render(). Notify the host after commit,
  // rather than updating the host while its editor is rendering.
  useEffect(() => {
    queryChange.current?.(query);
  }, [query, remoteSearch]);
  const treeLabels = useMemo(
    () => ({
      expand: labels.expandReference,
      collapse: labels.collapseReference,
    }),
    [labels.expandReference, labels.collapseReference],
  );
  return (
    <div
      ref={setSurface}
      role="presentation"
      className={`ov-viking-bot__reference-picker${editor ? ' ov-viking-bot__reference-picker--mention' : ''}`}
      style={editor ? position : undefined}
      onMouseDown={editor ? (event) => event.preventDefault() : undefined}
    >
      {editor ? null : (
        <Input
          ref={(control) => {
            searchInput.current = control?.dom ?? null;
          }}
          className="ov-viking-bot__reference-search"
          type="search"
          prefix={<SearchIcon width={14} height={14} />}
          aria-label={labels.searchReferences}
          placeholder={labels.searchReferences}
          aria-controls={id}
          value={search}
          onChange={(value) => setSearch(value)}
        />
      )}
      {error ? (
        <div className="ov-viking-bot__reference-error">
          <span role="alert">{error}</span>
          {retry ? (
            <Button size="mini" onClick={() => void retry(undefined)}>
              {labels.retry}
            </Button>
          ) : null}
        </div>
      ) : (
        <InternalFileTree
          id={id}
          ref={tree}
          className="ov-viking-bot__reference-results"
          aria-label={labels.reference}
          rows={rows}
          rowTrailingPosition="row-end"
          expandOnUnselectableClick
          operations={{
            loadMore: loadMore && ((row) => loadMore(row.parentId)),
            retry: retry && ((row) => retry(row.parentId)),
          }}
          treeLoading={loading}
          selectedKey={activeId}
          onRowSelect={onSelect}
          onToggleExpand={onExpand && ((row) => onExpand(row.uri))}
          getRowAttributes={(row) => ({
            title: '',
            className:
              row.kind !== 'entry' && row.id === activeId
                ? 'ov-viking-bot__reference-active'
                : undefined,
          })}
          slots={{
            rowTooltip: null,
            loadingFallback: <p role="status">{labels.loading}</p>,
            emptyFallback: (
              <IllustratedEmpty
                size="compact"
                illustration="search"
                title={labels.emptyReferences}
              />
            ),
          }}
          labels={treeLabels}
        />
      )}
    </div>
  );
}

// The editor and search field handle Enter outside FileTree. Share the pending
// actions with its buttons so either input path can only start one request.
function useReferenceAction<T>(action?: (_id: T) => unknown) {
  const pending = useRef(new Set<T>());
  const run = useCallback(
    async (id: T) => {
      if (!action || pending.current.has(id)) {
        return;
      }
      pending.current.add(id);
      try {
        await action(id);
      } catch {
        // The host supplies the error state for its action.
      } finally {
        pending.current.delete(id);
      }
    },
    [action],
  );
  return action ? run : undefined;
}
