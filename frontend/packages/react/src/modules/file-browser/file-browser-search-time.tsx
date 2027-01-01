import { Checkbox, DatePicker, Radio } from '@arco-design/web-react';
import { useId } from 'react';

import type { SearchFilters } from './search-types.js';
import type { FilterAvailability } from './search-types.js';
import type { ResolvedLabels } from './file-browser-labels.js';

/**
 * 高级面板的内容层级与时间两个分区：三级内容的复选，以及按创建 / 更新时间的
 * 单选加起止日期。
 *
 * The content-level and time groups of the advanced panel: three content levels as
 * checkboxes, and a created/updated radio pair with a date range.
 */
export interface FileBrowserSearchTimeProps {
  filters: SearchFilters;
  availability: FilterAvailability;
  /** 当前界面语言，交给日期控件的 `Intl` 格式化。UI language for the date control's `Intl` formatting. */
  text: ResolvedLabels;
  onChange: (filters: SearchFilters) => void;
}

const LEVELS = [0, 1, 2];

export function FileBrowserSearchTime({
  filters,
  availability,
  text,
  onChange,
}: FileBrowserSearchTimeProps) {
  // radio 的 name 必须逐实例唯一：同页面挂两个 FileBrowser 时，写死的 name 会让
  // 两个弹窗里的「按创建时间」互斥，选中一个会取消另一个的选中态。
  //
  // The radios' name must be unique per instance: with two FileBrowser components on one
  // page, a hard-coded name makes "by creation time" in the two dialogs mutually
  // exclusive, and picking one clears the other.
  const timeFieldName = useId();

  const toggleLevel = (level: number) => {
    onChange({
      ...filters,
      levels: filters.levels.includes(level)
        ? filters.levels.filter((item) => item !== level)
        : [...filters.levels, level].sort(),
    });
  };

  return (
    <>
      <section className="ov-file-browser-search__group">
        <h4 className="ov-file-browser-search__group-title">
          {text.searchLevels}
          {!availability.levels ? (
            <span className="ov-file-browser-search__group-note">
              {text.searchFilterUnsupported}
            </span>
          ) : null}
        </h4>
        <div className="ov-file-browser-search__row">
          {LEVELS.map((level) => (
            <Checkbox
              key={level}
              checked={filters.levels.includes(level)}
              disabled={!availability.levels}
              onChange={() => toggleLevel(level)}
            >
              {text.searchLevelLabels[level]}
            </Checkbox>
          ))}
        </div>
      </section>

      <section className="ov-file-browser-search__group">
        <h4 className="ov-file-browser-search__group-title">
          {text.searchTime}
          {!availability.time ? (
            <span className="ov-file-browser-search__group-note">
              {text.searchFilterUnsupported}
            </span>
          ) : null}
        </h4>
        <Radio.Group
          name={timeFieldName}
          value={filters.timeField}
          disabled={!availability.time}
          className="ov-file-browser-search__row"
          onChange={(timeField) =>
            onChange({
              ...filters,
              timeField: timeField as SearchFilters['timeField'],
            })
          }
        >
          <Radio value="created_at">{text.searchCreatedAt}</Radio>
          <Radio value="updated_at">{text.searchUpdatedAt}</Radio>
        </Radio.Group>
        {availability.time && filters.timeField ? (
          <div className="ov-file-browser-search__dates">
            <DatePicker
              format="YYYY-MM-DD"
              allowClear
              unmountOnExit
              inputProps={{ 'aria-label': text.searchSince }}
              placeholder={text.searchSince}
              value={filters.since || undefined}
              disabledDate={
                filters.until
                  ? (current) => current.isAfter(filters.until, 'day')
                  : undefined
              }
              onChange={(next) => onChange({ ...filters, since: next || '' })}
            />
            <DatePicker
              format="YYYY-MM-DD"
              allowClear
              unmountOnExit
              inputProps={{ 'aria-label': text.searchUntil }}
              placeholder={text.searchUntil}
              value={filters.until || undefined}
              disabledDate={
                filters.since
                  ? (current) => current.isBefore(filters.since, 'day')
                  : undefined
              }
              onChange={(next) => onChange({ ...filters, until: next || '' })}
            />
          </div>
        ) : null}
      </section>
    </>
  );
}
