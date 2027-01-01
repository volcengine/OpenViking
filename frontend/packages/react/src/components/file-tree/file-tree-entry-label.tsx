import { Tooltip } from '@arco-design/web-react';
import { useEffect, useRef, useState } from 'react';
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
  // 第一次悬停挂载浮层时，这段文字会被换成浮层里的新节点：指针此后离开的是新节
  // 点，浏览器不会再给已经消失的旧节点补一次 mouseleave。快速划过时浮层就一直留
  // 在列表上。滚动也会在指针不动时把行换走，同样收不到离开事件。所以只要指针落到
  // 别处或页面滚动，就主动收起。
  //
  // The first hover swaps this text for the node inside the popover: the pointer
  // then leaves the new node, and the browser never gives the removed one a
  // mouseleave. A quick pass leaves the hint pinned over the list. Scrolling moves
  // a row out from under a stationary pointer the same way. Close it as soon as
  // the pointer lands elsewhere or the page scrolls.
  useEffect(() => {
    if (!open) return;
    const element = ref.current;
    const doc = element?.ownerDocument;
    if (!doc) return;
    const closeIfElsewhere = (event: Event) => {
      if (element?.contains(event.target as globalThis.Node)) return;
      setOpen(false);
    };
    doc.addEventListener('mouseover', closeIfElsewhere, true);
    doc.addEventListener('scroll', closeIfElsewhere, true);
    return () => {
      doc.removeEventListener('mouseover', closeIfElsewhere, true);
      doc.removeEventListener('scroll', closeIfElsewhere, true);
    };
  }, [open]);

  // 名称没被截断就不挂载浮层，省掉每一行的触发器；首次悬停挂载时同步打开。
  // A name that is not clipped gets no popover and no trigger on every row; the
  // first hover mounts it and opens it in the same update.
  const handleFirstHover = () => {
    if (ref.current && isEntryTextClipped(ref.current)) {
      setMounted(true);
      setOpen(true);
    }
  };
  const textNode = (
    <span
      ref={ref}
      className={className}
      onMouseEnter={mounted ? undefined : handleFirstHover}
    >
      {text}
    </span>
  );
  if (!mounted) return textNode;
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
      {textNode}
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
