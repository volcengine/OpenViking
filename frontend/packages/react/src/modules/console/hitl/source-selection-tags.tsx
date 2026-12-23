import { Button } from '@arco-design/web-react';
import type { Ref } from 'react';

import { useI18nRevision } from '../../../shared/locale-context.js';
import CloseIcon from '../../../../../icons/svg/viking-bot/context-close.svg?react';
import { hitlLabels } from './locales.js';
import type { ConsoleHitlOptions } from './types.js';
import { SelectionPreview } from './selection-preview.js';

export function SourceSelectionTags({
  uris,
  uriRef,
  disabled,
  pickerOpen,
  onOpen,
  onRemove,
  onOpenUri,
  renderTag: Tag,
}: {
  uris: readonly string[];
  uriRef: Ref<HTMLButtonElement>;
  disabled: boolean;
  pickerOpen: boolean;
  onOpen: () => void;
  onRemove?: (uri: string) => void;
  onOpenUri?: (uri: string) => void;
  renderTag?: NonNullable<ConsoleHitlOptions['slots']>['sourceTag'];
}) {
  useI18nRevision();
  const labels = hitlLabels();
  const uri = uris[0];
  const path = (
    <button
      ref={uriRef}
      type="button"
      className="ov-viking-bot__compile-source-uri"
      disabled={disabled || !onOpenUri}
      onClick={() => onOpenUri?.(uri)}
    >
      {uri}
    </button>
  );
  const remove =
    !disabled && onRemove
      ? { label: labels.removeDirectory(uri), onRemove: () => onRemove(uri) }
      : undefined;
  return (
    <div className="ov-viking-bot__compile-source-tags">
      {Tag ? (
        <div key={uri} className="ov-viking-bot__compile-source-tag-slot">
          <Tag content={path} remove={remove} />
        </div>
      ) : (
        <span className="ov-viking-bot__compile-source-tag">
          {path}
          {remove ? (
            <Button
              type="text"
              iconOnly
              className="ov-viking-bot__compile-source-remove"
              aria-label={remove.label}
              onClick={remove.onRemove}
            >
              <CloseIcon width={12} height={12} aria-hidden />
            </Button>
          ) : null}
        </span>
      )}
      {uris.length > 1 ? (
        <SelectionPreview uris={uris} disabled={disabled || pickerOpen}>
          <button
            type="button"
            className="ov-viking-bot__compile-source-count"
            aria-label={labels.viewAllSources(uris.length)}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            disabled={disabled}
            onClick={onOpen}
          >
            +{uris.length - 1}
          </button>
        </SelectionPreview>
      ) : null}
    </div>
  );
}
