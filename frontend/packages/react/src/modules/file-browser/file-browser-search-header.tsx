import type { ComponentPropsWithoutRef, RefObject } from 'react';
import { useLocale } from '../../shared/locale-context.js';

import FilterIcon from '../../../../icons/svg/file-browser/search-filter.svg?react';
import { FileBrowserSearchModeMenu } from './file-browser-search-mode-menu.js';
import type { SearchFilters, SearchMode } from './search-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

/** Search input, mode selector and advanced filter toggle. Modal renders the close button. */
export interface FileBrowserSearchHeaderProps {
  mode: SearchMode;
  draft: string;
  text: ResolvedLabels;
  inputRef: RefObject<HTMLInputElement | null>;
  advancedOpen: boolean;
  filters: SearchFilters;
  inputProps: Pick<
    ComponentPropsWithoutRef<'input'>,
    | 'onKeyDown'
    | 'onCompositionStart'
    | 'onCompositionEnd'
    | 'role'
    | 'aria-controls'
    | 'aria-expanded'
    | 'aria-activedescendant'
    | 'aria-autocomplete'
  >;
  onChange: (value: string) => void;
  onSelectMode: (_mode: SearchMode) => void;
  onToggleAdvanced: () => void;
}

export function FileBrowserSearchHeader({
  mode,
  draft,
  text,
  inputRef,
  advancedOpen,
  filters,
  inputProps,
  onChange,
  onSelectMode,
  onToggleAdvanced,
}: FileBrowserSearchHeaderProps) {
  const locale = useLocale();
  const filterCount =
    filters.scopes.length +
    filters.levels.length +
    Number(Boolean(filters.since)) +
    Number(Boolean(filters.until)) +
    Number(filters.caseInsensitive);
  const formattedCount = new Intl.NumberFormat(locale).format(filterCount);
  return (
    <div className="ov-file-browser-search__header">
      <input
        {...inputProps}
        ref={inputRef}
        type="text"
        className="ov-file-browser-search__input"
        aria-label={text.searchTitle}
        placeholder={text.searchModePlaceholders[mode]}
        value={draft}
        onChange={(event) => onChange(event.target.value)}
      />
      <FileBrowserSearchModeMenu
        value={mode}
        text={text}
        onSelect={onSelectMode}
      />
      <button
        type="button"
        className="ov-file-browser-search__advanced-toggle"
        aria-label={
          filterCount
            ? text.searchAdvancedLabelWithCount(
                text.searchAdvancedLabel,
                formattedCount,
              )
            : text.searchAdvancedLabel
        }
        aria-expanded={advancedOpen}
        onClick={onToggleAdvanced}
      >
        <FilterIcon width={28} height={28} aria-hidden="true" />
        {filterCount > 0 ? (
          <span
            className="ov-file-browser-search__filter-count"
            aria-hidden="true"
          >
            {formattedCount}
          </span>
        ) : null}
      </button>
    </div>
  );
}
