import { getBuiltInLabels } from './built-in-labels.js';
import { Button } from '@arco-design/web-react';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRef } from 'react';
import { useLocale } from '../../shared/locale-context.js';

import { ScopedModal } from '../../shared/feedback/scoped-modal.js';

import { ResourceLink } from '../../shared/resource-link/resource-link.js';
import { FolderIcon } from '../../icons/index.js';
import { renderFileTypeIcon } from '../../shared/file-type-icon.js';
import { PickerTree } from './picker-tree.js';
import type { FileTreeHandle, FileTreeEntryRow } from '../file-tree/types.js';
import { normalizeUri, useContextReveal } from './use-context-reveal.js';
import type { ContextPickerProps } from './types.js';

/** Private panel content for flows that retain one modal across several views. */
export function ContextPickerPanel(props: ContextPickerProps) {
  const {
    rows,
    value,
    onChange,
    onCancel,
    onConfirm,
    multiple = false,
    confirming = false,
    disabled = false,
    slots,
  } = props;
  const locale = useLocale(props.locale);
  const defaults = getBuiltInLabels();
  const text = {
    ...defaults,
    ...Object.fromEntries(
      Object.entries(props.labels ?? {}).filter(
        ([, value]) => value !== undefined,
      ),
    ),
  };
  const tree = useRef<FileTreeHandle>(null);
  const stopReveal = useContextReveal(props, tree);
  const blocked = disabled || confirming;
  const selection = multiple ? value : value.slice(0, 1);
  const selected = new Set(selection.map((entry) => normalizeUri(entry.uri)));
  const select = (row: FileTreeEntryRow) => {
    if (blocked || row.disabled || row.selectable === false) {
      return;
    }
    stopReveal();
    onChange?.(
      multiple
        ? selected.has(normalizeUri(row.uri))
          ? selection.filter(
              (entry) => normalizeUri(entry.uri) !== normalizeUri(row.uri),
            )
          : [...selection, row]
        : [row],
    );
  };
  const invalid = rows.some(
    (row) =>
      row.kind === 'entry' &&
      selected.has(normalizeUri(row.uri)) &&
      (row.disabled || row.selectable === false),
  );
  const confirmButton = (
    <Button
      type="primary"
      loading={confirming}
      disabled={
        blocked ||
        props.isReady === false ||
        props.loading ||
        !onConfirm ||
        props.confirmDisabled ||
        !selection.length ||
        invalid
      }
      onClick={() => onConfirm?.(selection)}
    >
      {text.confirm}
    </Button>
  );
  return (
    <>
      <h2 className="ov-context-picker__title">{props.title ?? text.title}</h2>
      <div
        className="ov-context-picker__content"
        aria-busy={props.loading || confirming || undefined}
      >
        {(props.showSelection ?? !multiple) ? (
          slots?.selection !== undefined ? (
            slots.selection
          ) : (
            <div className="ov-context-picker__selection">
              <span>{text.selected}</span>
              {!selection.length ? <span>{text.unselected}</span> : null}
              {selection.map((entry) => (
                <span
                  key={entry.uri}
                  className="ov-context-picker__selected-entry"
                >
                  {entry.type === 'directory' ? (
                    <FolderIcon width={14} height={14} />
                  ) : (
                    renderFileTypeIcon(
                      entry.name || (entry.uri.split('/').pop() ?? ''),
                      { size: 14 },
                    )
                  )}
                  {props.onOpenEntry ? (
                    <ResourceLink
                      uri={entry.uri}
                      disabled={blocked}
                      onOpenUri={() => props.onOpenEntry?.(entry)}
                    >
                      {entry.uri}
                    </ResourceLink>
                  ) : (
                    <span title={entry.uri}>{entry.uri}</span>
                  )}
                </span>
              ))}
            </div>
          )
        ) : null}
        <PickerTree
          props={props}
          locale={locale}
          selected={selected}
          select={select}
          blocked={blocked}
          stopReveal={stopReveal}
          tree={tree}
          searchLabel={text.search}
          emptyLabel={text.empty}
          clearLabel={text.clearSearch}
        />
        {slots?.content}
        {props.error ? (
          <div className="ov-context-picker__error" role="alert">
            {props.error}
          </div>
        ) : null}
      </div>
      <div className="ov-context-picker__footer">
        <div className="ov-context-picker__footer-start">
          {slots?.footerStart !== undefined
            ? slots.footerStart
            : multiple
              ? text.selectedCount(selection.length)
              : null}
        </div>
        <div className="ov-context-picker__actions">
          <Button disabled={blocked} onClick={onCancel}>
            {text.cancel}
          </Button>
          {slots?.confirm ? slots.confirm(confirmButton) : confirmButton}
        </div>
      </div>
    </>
  );
}

function Picker(props: ContextPickerProps) {
  const locale = useLocale(props.locale);
  const text = getBuiltInLabels();
  const anchor = useRef<HTMLElement>(null);
  return (
    <ScopedModal
      open
      title={props.title ?? props.labels?.title ?? text.title}
      style={{
        width: 'var(--ov-ui-modal-width)',
        maxWidth: 'calc(100vw - 48px)',
      }}
      locale={locale}
      triggerRef={props.triggerRef ?? anchor}
      onClose={props.disabled || props.confirming ? undefined : props.onCancel}
      className={[
        'ov-context-picker',
        props.multiple && 'ov-context-picker--multiple',
        props.className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <ContextPickerPanel {...props} />
    </ScopedModal>
  );
}

/** Closing unmounts presentation state; the host retains all selection and query data. */
function ContextPickerView(props: ContextPickerProps) {
  return props.open ? <Picker {...props} /> : null;
}

export const ContextPicker = withMonitoring(ContextPickerView, 'ContextPicker');
