import type { SearchMode } from './search-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

export function FileBrowserSearchModeRow({
  mode,
  count,
  text,
}: {
  mode: SearchMode;
  count: number | null;
  text: ResolvedLabels;
}) {
  return (
    <div className="ov-file-browser-search__summary">
      {count !== null ? (
        <>
          <span>{text.searchResultCount(count)}</span>
          <span aria-hidden="true">・</span>
        </>
      ) : null}
      <span className="ov-file-browser-search__mode-chip">{mode}</span>
      <span>
        {mode === 'find' || mode === 'search'
          ? text.vectorSummaryHints[mode]
          : text.searchModeHints[mode]}
      </span>
    </div>
  );
}
