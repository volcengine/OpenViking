import { IllustratedEmpty } from '../../shared/empty-state/illustrated-empty.js';
import { Tooltip } from '../../shared/primitives/tooltip/index.js';
import { Input } from '@arco-design/web-react';

import { useCallback } from 'react';
import { ScopeOptionList } from './scope-option-list.js';
import { moveScopeFocus } from './scope-keyboard.js';
import CheckIcon from '../../../../icons/svg/scope-switcher/check.svg?react';
import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import { SCOPE_SWITCHER_SEARCH_THRESHOLD } from './types.js';
import type {
  ScopeSelectorSelectableProps,
  ScopeSwitcherLabels,
  ScopeSwitcherOption,
} from './types.js';

export function ScopePanel({
  label,
  selector,
  onSelect,
  labels,
}: {
  label: string;
  selector: ScopeSelectorSelectableProps;
  onSelect: (option: ScopeSwitcherOption) => void;
  labels: Required<ScopeSwitcherLabels>;
}) {
  const { state, slots, onQueryChange, onListScroll } = selector;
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
  // Render the visible subset; fall back to the authoritative set when the host
  // does not filter. Validity of the selection is decided by the caller from
  // `selector.options`, so filtering here never changes the scope.
  const options = selector.visibleOptions ?? selector.options;
  const keyword = selector.query ?? '';
  const hasKeyword = keyword.trim().length > 0;
  // Base the threshold on the authoritative set, not the rendered subset: a host
  // that pages or filters passes a handful of `visibleOptions` while the whole
  // set is well past the threshold, and searching is exactly what it needs.
  const searchVisible =
    onQueryChange &&
    (hasKeyword ||
      Math.max(options.length, selector.options.length, selector.total ?? 0) >
        SCOPE_SWITCHER_SEARCH_THRESHOLD);
  const search = searchVisible ? (
    <Input
      size="small"
      prefix={<SearchIcon className="ov-scope-switcher__search-icon" />}
      type="search"
      className="ov-scope-switcher__search-field"
      value={keyword}
      aria-label={labels.searchPlaceholder}
      placeholder={labels.searchPlaceholder}
      onChange={(value) => onQueryChange?.(value)}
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
        {slots?.emptyFallback == null ? (
          <IllustratedEmpty
            size="compact"
            illustration={hasKeyword ? 'search' : 'tray'}
            title={hasKeyword ? labels.noMatch : labels.empty}
          />
        ) : (
          <div role="status">{slots.emptyFallback}</div>
        )}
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
        query={keyword}
        onSelectionChange={(_, option) => onSelect(option)}
        onScroll={(event) => {
          const { scrollTop, scrollHeight, clientHeight } = event.currentTarget;
          onListScroll?.({ scrollTop, scrollHeight, clientHeight });
        }}
        renderItem={(option, text) => {
          const selected = option.id === selector.selectedKey;
          const content = (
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
          return selector.renderItem
            ? selector.renderItem(option, content)
            : content;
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
        <slots.panel search={search} list={list} />
      ) : (
        <div className="ov-scope-switcher__panel-body">
          {search}
          {list}
        </div>
      )}
    </div>
  );
}
