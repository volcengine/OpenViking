import { Tooltip } from '@arco-design/web-react';
import { useRef, useState } from 'react';
import { resolveInfoCopy } from './file-tree-info-labels.js';
import {
  resolveFileTreeInfoKey,
  showsInlineDescription,
} from './file-tree-info.js';
import type { FileTreeEntryRow, FileTreeInfoLabels } from './types.js';

function isEntryTextClipped(element: HTMLElement) {
  if (element.scrollWidth > element.clientWidth) return true;

  const viewport = element.closest<HTMLElement>('.ov-file-tree__body');
  if (!viewport) return false;
  if (viewport.dataset.trailingPosition !== 'viewport-end-scroll') {
    return element.scrollWidth > viewport.clientWidth;
  }

  const text = element.getBoundingClientRect();
  const viewportLeft =
    viewport.getBoundingClientRect().left + viewport.clientLeft;
  const viewportRight = viewportLeft + viewport.clientWidth;
  const trailing = element
    .closest('.ov-file-tree__row')
    ?.querySelector('.ov-file-tree__trailing:not(:empty)');
  const visibleRight = Math.min(
    viewportRight,
    trailing?.getBoundingClientRect().left ?? viewportRight,
  );
  return text.left < viewportLeft - 0.5 || text.right > visibleRight + 0.5;
}

function EntryText({ text, className }: { text: string; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [mounted, setMounted] = useState(false);
  const [open, setOpen] = useState(false);
  if (!mounted) {
    return (
      <span
        ref={ref}
        className={className}
        onMouseEnter={() => {
          if (ref.current && isEntryTextClipped(ref.current)) {
            setMounted(true);
            setOpen(true);
          }
        }}
      >
        {text}
      </span>
    );
  }
  return (
    <Tooltip
      content={text}
      popupVisible={open}
      onVisibleChange={(visible) => {
        setOpen(
          visible && Boolean(ref.current && isEntryTextClipped(ref.current)),
        );
      }}
    >
      <span ref={ref} className={className}>
        {text}
      </span>
    </Tooltip>
  );
}

export function FileTreeEntryLabel({
  row,
  infoLabels,
  sharedLabel,
  systemLabel,
}: {
  row: FileTreeEntryRow;
  infoLabels?: FileTreeInfoLabels;
  sharedLabel: string;
  systemLabel: string;
}) {
  const infoKey = resolveFileTreeInfoKey(row.uri);
  let rootLabel: string | undefined;
  if (row.type === 'directory' && row.depth === 0) {
    if (infoKey === 'systemRoot') rootLabel = systemLabel;
    if (infoKey === 'agentRoot' || infoKey === 'sharedResources') {
      rootLabel = sharedLabel;
    }
  }
  // Keep explicit host descriptions, including empty strings.
  const description =
    row.description ??
    (infoKey && showsInlineDescription(infoKey)
      ? resolveInfoCopy(infoKey, infoLabels).description
      : undefined);

  return (
    <span
      className="ov-file-tree__label-group"
      data-description={Boolean(description) || undefined}
    >
      <EntryText className="ov-file-tree__label" text={row.name} />
      {rootLabel ? (
        <span className="ov-file-tree__shared">{rootLabel}</span>
      ) : null}
      {description ? (
        <EntryText className="ov-file-tree__description" text={description} />
      ) : null}
    </span>
  );
}
