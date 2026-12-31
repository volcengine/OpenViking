import { Button } from '@arco-design/web-react';
import type { RefObject } from 'react';
import type { VikingBotInteractionControlSlotProps } from '../../../components/viking-bot/interaction/field-types.js';
import { useTruncated } from '../../../components/viking-bot/interaction/use-truncated.js';
import { FolderIcon } from '../../../icons/index.js';
import { useI18nRevision } from '../../../shared/locale-context.js';

import ChevronDownIcon from '../../../../../icons/svg/file-browser/search-chevron-down.svg?react';
import CloseIcon from '../../../../../icons/svg/viking-bot/context-close.svg?react';
import { hitlLabels } from './locales.js';
import { SelectionPreview } from './selection-preview.js';
import { SourceSelectionTags } from './source-selection-tags.js';
import type { ConsoleHitlOptions } from './types.js';

export function SelectionTrigger({
  field,
  triggerRef,
  uris,
  displayPath,
  placeholder,
  open,
  onOpen,
  source = false,
  onRemove,
  onClear,
  onOpenUri,
  renderSourceTag,
}: {
  field: VikingBotInteractionControlSlotProps<string>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  uris: readonly string[];
  displayPath?: string;
  placeholder: string;
  open: boolean;
  onOpen: () => void;
  source?: boolean;
  onRemove?: (uri: string) => void;
  onClear?: () => void;
  onOpenUri?: (uri: string) => void;
  renderSourceTag?: NonNullable<ConsoleHitlOptions['slots']>['sourceTag'];
}) {
  useI18nRevision();
  const labels = hitlLabels();
  const selectedSource = source && uris.length > 0;
  const clearable = selectedSource && !field.disabled && !open && !!onClear;
  const { ref: sourceUriRef, truncated } = useTruncated<HTMLButtonElement>(
    selectedSource ? uris[0] : undefined,
  );
  const previewDisabled = open || field.disabled;
  return (
    <SelectionPreview
      uris={uris}
      disabled={
        !uris.length ||
        previewDisabled ||
        (source && (uris.length > 1 || !truncated))
      }
    >
      <div
        data-clearable={clearable || undefined}
        className={
          selectedSource
            ? 'ov-viking-bot__compile-source-selection'
            : 'ov-viking-bot__compile-selection'
        }
      >
        <Button
          {...field.controlProps}
          ref={triggerRef}
          type="outline"
          className="ov-viking-bot__compile-selector"
          data-placeholder={(source && !selectedSource) || undefined}
          aria-label={placeholder}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={field.disabled}
          onClick={onOpen}
        >
          {!selectedSource ? (
            <>
              <FolderIcon width={14} height={14} />
              <span className="ov-viking-bot__compile-selector-path">
                {displayPath ?? uris[0] ?? placeholder}
              </span>
            </>
          ) : null}
          <span className="ov-viking-bot__compile-selector-chevron">
            <ChevronDownIcon width={18} height={18} aria-hidden />
          </span>
        </Button>
        {clearable ? (
          <Button
            type="text"
            iconOnly
            className="ov-viking-bot__compile-source-clear"
            aria-label={labels.clearSources}
            title={labels.clearSources}
            onClick={(event) => {
              event.stopPropagation();
              onClear?.();
              triggerRef.current?.focus();
            }}
          >
            <CloseIcon width={14} height={14} aria-hidden />
          </Button>
        ) : null}
        {selectedSource ? (
          <SourceSelectionTags
            uris={uris}
            uriRef={sourceUriRef}
            disabled={field.disabled}
            pickerOpen={open}
            onOpen={onOpen}
            onRemove={onRemove}
            onOpenUri={onOpenUri}
            renderTag={renderSourceTag}
          />
        ) : null}
      </div>
    </SelectionPreview>
  );
}
