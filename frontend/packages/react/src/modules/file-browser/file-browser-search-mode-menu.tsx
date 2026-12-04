import { Select } from '@arco-design/web-react';

import { SEARCH_MODES } from './search-types.js';
import type { SearchMode } from './search-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

/** The caller owns the current mode, labels and retrieval behavior. */
export function FileBrowserSearchModeMenu({
  value,
  text,
  onSelect,
}: {
  value: SearchMode;
  text: ResolvedLabels;
  onSelect: (_mode: SearchMode) => void;
}) {
  const label = `${text.searchSwitchMode} (${value})`;
  return (
    <Select
      value={value}
      aria-label={label}
      onChange={(value: unknown) => {
        const next = SEARCH_MODES.find((mode) => mode === value);
        if (next) onSelect(next);
      }}
      triggerProps={{
        className: 'ov-file-browser-search__menu',
        position: 'bottom',
        autoAlignPopupWidth: false,
      }}
      triggerElement={
        <button
          type="button"
          aria-label={label}
          className="ov-file-browser-search__switch"
        >
          {label}
        </button>
      }
    >
      {SEARCH_MODES.map((mode) => (
        <Select.Option
          key={mode}
          value={mode}
          className="ov-file-browser-search__menu-item"
        >
          <span className="ov-file-browser-search__menu-text">
            <span className="ov-file-browser-search__menu-name">{mode}</span>
            <span className="ov-file-browser-search__menu-hint">
              {text.searchModeHints[mode]}
            </span>
          </span>
        </Select.Option>
      ))}
    </Select>
  );
}
