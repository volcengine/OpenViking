import SearchIcon from '../../../../icons/svg/scope-switcher/search.svg?react';
import FilterIcon from '../../../../icons/svg/file-browser/search-filter.svg?react';
import RefreshIcon from '../../../../icons/svg/file-browser/refresh-cw-01.svg?react';

/** 文件浏览器拥有搜索、筛选和刷新。FileBrowser owns search, filtering and refresh. */
export interface FileBrowserToolbarProps {
  /** 刷新是否进行中。Whether a refresh is running. */
  refreshing: boolean;
  /** 刷新是否可用。Whether refresh is available. */
  canRefresh: boolean;
  /** 搜索入口文案。Search entry label. */
  placeholder: string;
  /** 高级筛选按钮的无障碍名称。Accessible name of the advanced-filter button. */
  advancedLabel: string;
  /** 刷新按钮的无障碍名称。Accessible name of the refresh control. */
  refreshLabel: string;
  /** 高级面板当前是否展开。Whether the advanced panel is open. */
  advancedOpen?: boolean;
  onSearch: () => void;
  onAdvanced: () => void;
  onRefresh: () => void;
}

export function FileBrowserToolbar({
  refreshing,
  canRefresh,
  placeholder,
  advancedLabel,
  refreshLabel,
  advancedOpen = false,
  onSearch,
  onAdvanced,
  onRefresh,
}: FileBrowserToolbarProps) {
  return (
    <div className="ov-file-browser__toolbar">
      <div className="ov-file-browser__search-entry">
        <button
          type="button"
          className="ov-file-browser__search-trigger"
          onClick={onSearch}
        >
          <SearchIcon width={14} height={14} aria-hidden="true" />
          <span className="ov-file-browser__search-trigger-label">
            {placeholder}
          </span>
          <kbd className="ov-file-browser__search-kbd">⌘K</kbd>
        </button>
        <button
          type="button"
          className="ov-file-browser__advanced-trigger"
          aria-label={advancedLabel}
          aria-expanded={advancedOpen}
          onClick={onAdvanced}
        >
          <FilterIcon width={14} height={14} aria-hidden="true" />
        </button>
      </div>
      <button
        type="button"
        className="ov-file-browser__refresh"
        aria-label={refreshLabel}
        aria-busy={refreshing}
        disabled={!canRefresh || refreshing}
        onClick={onRefresh}
      >
        <RefreshIcon
          aria-hidden="true"
          className="ov-file-browser__refresh-icon"
        />
      </button>
    </div>
  );
}
