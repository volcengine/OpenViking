import { Tooltip } from '@arco-design/web-react';
import { useRef, useState } from 'react';

import { resolveInfoCopy } from './file-tree-info-labels.js';
import {
  resolveFileTreeInfoKey,
  showsInlineDescription,
} from './file-tree-info.js';
import type { FileTreeEntryRow, FileTreeInfoLabels } from './types.js';

function EntryText({ text, className }: { text: string; className: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  return (
    <Tooltip
      content={text}
      popupVisible={visible}
      onVisibleChange={(next) => {
        const element = ref.current;
        setVisible(
          next && Boolean(element && element.scrollWidth > element.clientWidth),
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
