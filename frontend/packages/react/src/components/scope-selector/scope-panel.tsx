import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';
import { Tooltip } from '../../shared/primitives/tooltip/index.js';
import { Input } from '@arco-design/web-react';

import { useCallback, useState } from 'react';
import { ScopeOptionList } from './scope-option-list.js';
import { moveScopeFocus } from './scope-keyboard.js';
import CheckIcon from '../../../../icons/svg/scope-switcher/check.svg?react';
import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import { SCOPE_SWITCHER_SEARCH_THRESHOLD } from './types.js';
import type {
  ScopeSelectorSelectableProps,
  ScopeSelectorLabels,
  ScopeSelectorOption,
} from './types.js';

export function ScopePanel({
  label,
  selector,
  onSelect,
  labels,
}: {
  label: string;
  selector: ScopeSelectorSelectableProps;
  onSelect: (option: ScopeSelectorOption) => void;
  labels: Required<ScopeSelectorLabels>;
}) {
  const { state, slots } = selector;
  const focusPanel = useCallback((node: HTMLDivElement | null) => {
    const target =
      node?.querySelector<HTMLElement>('input') ??
      node?.querySelector<HTMLElement>(
        '[role="option"][aria-selected="true"]:not([aria-disabled="true"])',
      ) ??
      node?.querySelector<HTMLElement>(
        '[role="option"]:not([aria-disabled="true"])',
      );
    (target ?? node)?.focus();
  }, []);
  const [keyword, setKeyword] = useState('');
  const needle = keyword.trim().toLowerCase();
  const hasKeyword = needle.length > 0;
  // Only filter the popup. The trigger resolves the current identity against every option.
  const options = hasKeyword
    ? selector.options.filter(({ label, description }) =>
        `${label} ${description ?? ''}`.toLowerCase().includes(needle),
      )
    : selector.options;
  const searchVisible =
    hasKeyword || selector.options.length > SCOPE_SWITCHER_SEARCH_THRESHOLD;
  const search = searchVisible ? (
    <Input
      size="small"
      prefix={<SearchIcon className="ov-scope-switcher__search-icon" />}
      type="search"
      className="ov-scope-switcher__search-field"
      value={keyword}
      aria-label={labels.searchPlaceholder}
      placeholder={labels.searchPlaceholder}
      onChange={setKeyword}
    />
  ) : null;
  let list;
  if (state?.loading) {
    list = (
      <div className="ov-scope-switcher__state" role="status">
        {labels.loading}
      </div>
    );
  } else if (state?.error) {
    list = (
      <div className="ov-scope-switcher__state" role="alert">
        {slots?.errorFallback ?? labels.error}
      </div>
    );
  } else if (!options.length) {
    list = (
      <div className="ov-scope-switcher__state">
        <IllustratedEmpty
          size="compact"
          illustration={hasKeyword ? 'search' : 'tray'}
          title={hasKeyword ? labels.noMatch : labels.empty}
        />
      </div>
    );
  } else {
    list = (
      <ScopeOptionList
        key={keyword}
        className="ov-scope-switcher__list"
        optionClassName="ov-scope-switcher__option"
        aria-label={label}
        options={options}
        selectedKey={selector.selectedKey}
        busy={state?.busy}
        query={keyword.trim()}
        onSelectionChange={(_, option) => onSelect(option)}
        renderItem={(option, text) => {
          const selected = option.id === selector.selectedKey;
          return (
            <>
              {option.icon && (
                <span className="ov-scope-switcher__icon" aria-hidden="true">
                  {option.icon}
                </span>
              )}
              <Tooltip
                content={[option.label, option.description]
                  .filter(Boolean)
                  .join(' · ')}
              >
                <span className="ov-scope-switcher__option-text">
                  <span>{text}</span>
                  {option.description && <small>{option.description}</small>}
                </span>
              </Tooltip>
              {selected && (
                <span className="ov-scope-switcher__check" aria-hidden="true">
                  <CheckIcon />
                </span>
              )}
            </>
          );
        }}
      />
    );
  }
  return (
    <div
      role="group"
      tabIndex={-1}
      ref={focusPanel}
      className="ov-scope-switcher__panel-inner"
      onKeyDownCapture={(event) => {
        if ((event.target as Element).matches('input[type="search"]'))
          moveScopeFocus(event);
      }}
    >
      {slots?.panel ? (
        <slots.panel
          search={search}
          list={list}
          query={keyword}
          onQueryChange={setKeyword}
        />
      ) : (
        <div className="ov-scope-switcher__panel-body">
          {search}
          {list}
        </div>
      )}
    </div>
  );
}
