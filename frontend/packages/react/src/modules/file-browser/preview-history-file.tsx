import { formatVikingUriLabel } from '../../shared/path-label.js';
import { writeTextToClipboard } from '../../shared/clipboard.js';
import { PreviewQueryState } from './preview-query-state.js';
import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';

import { useState } from 'react';
import { useMessage } from '../../shared/feedback/use-message.js';
import {
  PreviewHistoryControls,
  PreviewHistoryPath,
} from './preview-history-controls.js';
import { PreviewHistoryList } from './preview-history-list.js';
import { PreviewHistoryRevision } from './preview-history-revision.js';
import { PreviewHistoryRestore } from './preview-history-restore.js';
import { useCopyFeedback } from '../../shared/path-copy-button/use-copy-feedback.js';
import { usePreviewHistory } from './use-preview-history.js';
import type { PreviewHistoryProps } from './preview-history.js';

export function PreviewHistoryFile(props: PreviewHistoryProps) {
  const history = usePreviewHistory(props);
  const [showMessage, toastHolder] = useMessage();
  const [view, setView] = useState<'preview' | 'source'>('preview');
  const text = {
    ...props.text,
    loading: props.loadingText,
    retry: props.retryText,
  };
  const selected = history.selected;
  const copy = useCopyFeedback(JSON.stringify([props.uri, selected?.id]));
  const deleted = history.content.data === null;
  const comparison =
    history.compare && (history.query.data?.length ?? 0) > 1 ? (
      <PreviewHistoryControls
        history={history}
        text={text}
        locale={props.locale}
        comparison
      />
    ) : undefined;
  return (
    <>
      {toastHolder}
      <div
        className={`ov-file-history__body${props.directory ? ' ov-file-history__single-pane ov-file-history__directory' : ''}`}
      >
        {props.directoryHeader}
        {!props.directory ? (
          <PreviewHistoryList
            query={history.query}
            showContent={props.showContent}
            selectedId={selected?.id}
            deletedIds={history.deletedIds}
            compare={history.requestedCompare}
            canCompare={history.canCompare}
            text={text}
            locale={props.locale}
            comparison={comparison}
            onCompare={() => history.setCompare(!history.requestedCompare)}
            onSelect={history.select}
          />
        ) : null}
        {props.showContent ? (
          <PreviewHistoryRevision
            loading={history.query.loading}
            queryState={
              props.directory ? (
                <>
                  <PreviewQueryState
                    query={history.query}
                    text={text}
                    showLoading={false}
                  />
                  {history.query.data?.length === 0 ? (
                    <IllustratedEmpty
                      size="compact"
                      illustration="tray"
                      title={text.historyEmpty}
                    />
                  ) : null}
                </>
              ) : undefined
            }
            controls={
              props.directory ? (
                <>
                  {props.directoryFileSelector}
                  <PreviewHistoryControls
                    history={history}
                    text={text}
                    locale={props.locale}
                  />
                </>
              ) : (
                <PreviewHistoryPath
                  path={props.uri}
                  text={text}
                  onCopy={async () => {
                    await writeTextToClipboard(formatVikingUriLabel(props.uri));
                    return true;
                  }}
                />
              )
            }
            comparison={props.directory ? comparison : undefined}
            locale={props.locale}
            content={history.content}
            current={history.current}
            selectedPath={selected?.path}
            view={view}
            compare={history.compare}
            changes={history.changes}
            addedFile={
              !deleted && (!history.base || history.current.data === null)
            }
            identical={history.identical}
            copyStatus={copy.status}
            text={text}
            setView={setView}
            extraActions={
              // Retain the confirmation and its error scope while versions refresh.
              props.canWrite && props.versioned ? (
                <PreviewHistoryRestore
                  {...props}
                  selected={selected}
                  current={history.query.data?.[0]}
                  disabled={
                    deleted ||
                    history.content.loading ||
                    Boolean(history.content.error)
                  }
                  onRestored={(unchanged) => {
                    showMessage('success', {
                      content: unchanged
                        ? text.rollbackUnchanged
                        : text.rollbackSaved,
                    });
                    history.query.retry();
                    props.onUpdated();
                  }}
                  onConflict={history.query.retry}
                />
              ) : null
            }
            onCopy={() => {
              const body = history.content.data;
              if (typeof body === 'string' && selected)
                void copy.copy(async () => {
                  await writeTextToClipboard(body);
                  return true;
                });
            }}
          />
        ) : null}
      </div>
    </>
  );
}
